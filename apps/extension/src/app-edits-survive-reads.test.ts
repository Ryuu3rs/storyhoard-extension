import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { changedTags } from "./core/tags"
import { defaultSettings, withSearch } from "./settings"
import { stubDocument } from "./test-support/mounted-page"

stubDocument()
// linkedom's select has no value setter, which the title drawer needs.
Object.defineProperty(Object.getPrototypeOf(document.createElement("select")), "value", {
    configurable: true,
    get: () => "",
    set: () => undefined
})

vi.mock("./core/views/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("./core/views/covers")>()),
    savedCoversFor: async () => new Map()
}))

const sendMessage = vi.fn()
const event = { addListener: () => undefined, removeListener: () => undefined }
let hear: Array<(message: unknown, sender: unknown) => void> = []
vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage,
        onMessage: { ...event, addListener: (listener: (typeof hear)[number]) => hear.push(listener) },
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions: {
        getAll: async () => ({ origins: [] }),
        contains: async () => false,
        onAdded: event,
        onRemoved: event
    },
    storage: { local: { get: async () => ({}), set: async () => undefined }, onChanged: event },
    tabs: { query: async () => [], create: async () => undefined }
})
vi.stubGlobal("HTMLMediaElement", class {})
vi.stubGlobal("__BUILD_ID__", "test")
vi.stubGlobal("confirm", () => true)
vi.stubGlobal("requestIdleCallback", () => 0)
vi.stubGlobal("cancelIdleCallback", () => undefined)
vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16))
vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer))
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
vi.stubGlobal(
    "MutationObserver",
    class {
        observe() {}
        disconnect() {}
        takeRecords() {}
    }
)
Object.defineProperty(document, "visibilityState", { value: "visible" })

type Row = {
    id: string
    title: string
    sourceId: string
    updatedAt: number
    lastReadChapterNumber?: number
    latestChapterNumber?: number
    categories?: string[]
    notes?: string
    rating?: number
    readingStatus?: string
    onHold?: boolean
}
type Request = {
    type: string
    ids?: string[]
    mangaId?: string
    add?: string[]
    remove?: string[]
    note?: string
    rating?: number
    status?: string | null
    onHold?: boolean
    lastReadChapterNumber?: number | null
    primaryId?: string
    loserIds?: string[]
    sourceId?: string
    on?: boolean
}

const realImmediate = setImmediate
// One real turn of the event loop. The page's own imports are loaded before it opens, so a turn is all they need.
const turn = () => new Promise<void>(resolve => realImmediate(resolve))

const NAMES = ["a", "b", "c", "d"]
const SITES = ["one.example", "two.example", "three.example"]
const id = (name: string) => `reader.example:manga:${name}`

function random(seed: number) {
    let a = seed
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

// A background that writes in the order it is asked, reads whatever is stored at some moment on the way, and tells
// the page about each change a little later.
function background(next: () => number, failRate: number) {
    let clock = 100
    let lastAnswer = 0
    const world = {
        rows: new Map<string, Row>(),
        switchedOff: [] as string[],
        failing: failRate,
        // Writes not answered yet.
        writing: 0
    }
    for (const [i, name] of NAMES.entries())
        world.rows.set(id(name), {
            ...{ normalizedTitle: name, sourceUrl: `https://reader.example/manga/${name}/1`, authors: [] },
            ...{ id: id(name), title: `Title ${name}`, sourceId: "reader.example", status: "unknown", addedAt: 1 },
            ...{ updatedAt: 9 - i, latestChapterNumber: 9, ...(name === "a" ? { lastReadChapterNumber: 7 } : {}) }
        })
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
    const upTo = (ms: number) => Math.floor(next() * ms)

    function tell(ids?: string[]) {
        const message = { type: "core:changes", batch: [{ table: "manga", ...(ids ? { ids } : {}) }] }
        setTimeout(() => {
            for (const listener of hear) listener(message, { url: "chrome-extension://storyhoard/background.js" })
        }, upTo(60))
    }
    function write(rowId: string, change: { [K in keyof Row]?: Row[K] | undefined }) {
        const row = world.rows.get(rowId)
        if (!row) return
        world.rows.set(rowId, { ...row, ...change, updatedAt: ++clock } as Row)
        tell([rowId])
    }
    async function written(data: unknown = null) {
        world.writing += 1
        lastAnswer = Math.max(lastAnswer + 1, Date.now() + upTo(80))
        await sleep(lastAnswer - Date.now())
        world.writing -= 1
        return { ok: true, data }
    }
    async function read<T>(ms: number, take: () => T) {
        const before = upTo(ms)
        await sleep(before)
        const data = take()
        const fails = next() < world.failing
        await sleep(upTo(ms - before))
        return fails ? { ok: false, error: { code: "REQUEST_FAILED", message: "database busy" } } : { ok: true, data }
    }
    const list = () => [...world.rows.values()].sort((x, y) => y.updatedAt - x.updatedAt || (x.id < y.id ? 1 : -1))

    async function answer(request: Request): Promise<unknown> {
        const rowId = request.mangaId!
        switch (request.type) {
            case "library:list":
                return read(3_000, list)
            case "library:rows":
                return read(300, () => list().filter(row => request.ids!.includes(row.id)))
            case "settings:get":
                return read(600, () => ({ ...defaultSettings, searchDisabledSourceIds: world.switchedOff }))
            case "settings:search":
                world.switchedOff = withSearch(
                    { ...defaultSettings, searchDisabledSourceIds: world.switchedOff },
                    request.ids!,
                    request.on!
                ).searchDisabledSourceIds
                return written({ ...defaultSettings, searchDisabledSourceIds: world.switchedOff })
            case "library:categories":
                write(rowId, { categories: changedTags(world.rows.get(rowId)?.categories, request) })
                return written()
            case "library:note":
                write(rowId, { notes: request.note! })
                return written()
            case "library:rate":
                write(rowId, { rating: request.rating || undefined })
                return written()
            case "library:status":
                write(rowId, { readingStatus: request.status ?? undefined })
                return written()
            case "library:hold":
                write(rowId, { onHold: request.onHold! })
                return written()
            case "library:numbers":
                write(rowId, { lastReadChapterNumber: request.lastReadChapterNumber ?? undefined })
                return written()
            case "title:source-change":
                write(rowId, { sourceId: request.sourceId! })
                return written({ backupId: 1 })
            case "library:merge":
                for (const loser of request.loserIds!) world.rows.delete(loser)
                write(request.primaryId!, { lastReadChapterNumber: 7 })
                tell(request.loserIds)
                return written()
            case "title:source-preview":
                return {
                    ok: true,
                    data: {
                        candidate: {
                            sourceId: "other.example",
                            sourceMangaId: "a",
                            mangaUrl: "https://other.example/a"
                        },
                        ...{ currentLabel: "Source 1", newLabel: "Source 2", chapterCount: 7, latestChapterNumber: 7 },
                        ...{ currentLatestChapterNumber: 7, readChapterNumber: 7 },
                        ...{ progressMapped: true, behindProgress: false }
                    }
                }
            case "title:sources":
                return { ok: true, data: { rows: [], needsRelink: false } }
            case "anilist:link":
                return { ok: true, data: null }
            case "sources:list":
                return {
                    ok: true,
                    data: SITES.map((site, i) => ({
                        ...{ id: site, label: site, position: i + 1, official: false, domains: [site] },
                        ...{ capabilities: [], canSearch: true }
                    }))
                }
            case "health:ping":
                return { ok: true, data: true }
            case "source:permission:check":
                return { ok: true, data: false }
            default:
                return { ok: true, data: [] }
        }
    }
    return { world, answer, tell, write, upTo, list }
}

async function wait(ms: number) {
    const { flushSync } = await import("svelte")
    await vi.advanceTimersByTimeAsync(ms)
    flushSync()
}

// Svelte ignores a click linkedom dispatches, so the handler it keeps on the element is called instead.
function fire(element: Element, name: "click" | "blur") {
    const events = Object.getOwnPropertySymbols(element).find(key => key.description === "events")
    const kept = events && (element as unknown as Record<symbol, Record<string, () => void>>)[events]?.[name]
    if (kept) kept.call(element)
    else element.dispatchEvent(new Event(name))
}

function type(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
    field.value = text
    field.dispatchEvent(new Event("input"))
}

// Random edits, page actions and changes from elsewhere, at random moments. Everything the reader did is kept in
// `wanted`, and each difference from what is stored or shown is reported.
async function shuffledRun(seed: number, { linked = false, failRate = 0 } = {}): Promise<string[]> {
    const next = random(seed)
    const { world, answer, tell, write, upTo, list } = background(next, failRate)
    sendMessage.mockImplementation(answer)
    Object.assign(window, {
        location: {
            search: linked ? `?open=${encodeURIComponent(id("a"))}` : "",
            pathname: "/app.html",
            href: "chrome-extension://storyhoard/app.html"
        },
        history: { replaceState: () => undefined }
    })
    const { mount, unmount } = await import("svelte")
    const { nav } = await import("./ui/stores/nav.svelte")
    const { libraryStore } = await import("./ui/stores/library.svelte")
    // Loaded up front, so a page's own lazy import does not outlive the fake clock.
    await import("../entrypoints/app/sections/LibrarySection.svelte")
    await import("../entrypoints/app/sections/SourcesSection.svelte")
    await import("../entrypoints/app/sections/TitleDrawer.svelte")
    const { default: App } = await import("../entrypoints/app/App.svelte")
    nav.section = "Sources"
    const target = document.createElement("div")
    document.body.append(target)
    const page = mount(App, { target })
    await wait(0)
    await vi.dynamicImportSettled()
    for (let i = 0; i < 2_400 && !target.querySelector("textarea"); i++) {
        if (!linked && libraryStore.loaded) nav.openTitle(id("a"))
        await wait(50)
        await turn()
    }

    const problems: string[] = []
    let open = id("a")
    const wanted = { tags: [] as string[], note: "", rating: 0, off: [] as string[] }
    const find = <T extends Element>(selector: string) => target.querySelector<T>(selector)
    const button = (text: string, inside = "") =>
        [...target.querySelectorAll<HTMLButtonElement>(`${inside} button`)].find(b =>
            b.textContent?.trim().startsWith(text)
        )
    const switchFor = (site: string) => find<HTMLButtonElement>(`[aria-label="Search ${site}"]`)
    const shown = () => ({
        tags: [...target.querySelectorAll(".tag-chip-label")].map(chip => chip.textContent!),
        note: find<HTMLTextAreaElement>("textarea")?.value ?? "",
        rating: target.querySelectorAll(".star.filled").length,
        off: SITES.filter(site => switchFor(site)?.getAttribute("aria-checked") === "false")
    })
    const kept = () => {
        const row = world.rows.get(open)
        return {
            tags: row?.categories ?? [],
            note: row?.notes ?? "",
            rating: row?.rating ?? 0,
            off: SITES.filter(site => world.switchedOff.includes(site))
        }
    }
    const compare = (where: string, found: typeof wanted) => {
        for (const part of ["tags", "note", "rating", "off"] as const)
            if (JSON.stringify(found[part]) !== JSON.stringify(wanted[part]))
                problems.push(`seed ${seed}: ${part} ${where}: ${JSON.stringify(found[part])}`)
    }
    // While a write waits for its answer the page may still show what was there before it.
    const look = (when: string) => {
        if (world.writing > 0) return
        compare(`stored ${when}`, kept())
        compare(`shown ${when}`, shown())
    }

    let lastAction = 0
    const steps: Array<() => void | Promise<void>> = [
        () => {
            const tag = `t${upTo(1_000_000)}`
            wanted.tags = [...wanted.tags, tag]
            type(find<HTMLInputElement>(".tag-add input[type=text]")!, tag)
            fire(button("Add", ".detail-two .tag-add")!, "click")
        },
        () => {
            const crosses = [...target.querySelectorAll(".tag-x")]
            const cross = crosses[upTo(crosses.length)]
            if (!cross) return
            const tag = cross.getAttribute("aria-label")!.replace("Remove ", "")
            wanted.tags = wanted.tags.filter(t => t !== tag)
            fire(cross, "click")
        },
        () => {
            const field = find<HTMLTextAreaElement>("textarea")!
            wanted.note = `note ${upTo(1_000_000)}`
            type(field, wanted.note)
            fire(field, "blur")
        },
        () => {
            const star = 1 + upTo(5)
            wanted.rating = shown().rating === star ? 0 : star
            fire(find(`[aria-label="${star} star"]`)!, "click")
        },
        () => {
            const site = SITES[upTo(SITES.length)]!
            const pressed = switchFor(site)
            if (!pressed || pressed.hasAttribute("disabled")) return
            const off = pressed.getAttribute("aria-checked") === "false"
            wanted.off = SITES.filter(s => (s === site ? !off : wanted.off.includes(s)))
            fire(pressed, "click")
        },
        () => {
            const text = ["Reading", "On Hold", "Dropped"][upTo(3)]!
            fire(
                [...target.querySelectorAll("button[aria-pressed]")].find(b => b.textContent!.trim() === text)!,
                "click"
            )
            lastAction = Date.now()
        },
        () => {
            const reset = button("Reset progress")
            if (!reset) return
            fire(reset, "click")
            lastAction = Date.now()
        },
        () => write(open, { lastReadChapterNumber: 1 + upTo(8) }),
        () => write(open, { latestChapterNumber: 10 + upTo(90) }),
        () => write(id("d"), { latestChapterNumber: 10 + upTo(90) }),
        () => write(id("d"), { latestChapterNumber: 10 + upTo(90) }),
        () => tell(),
        async () => {
            // An action whose read lands during a merge moves the page to its own title, so they are kept apart. A
            // merge the page cannot read back is called failed.
            const settled = failRate === 0 && Date.now() - lastAction > 10_000
            if (open !== id("a") || !libraryStore.loaded || world.writing > 0 || !settled) return
            fire(button("Merge into")!, "click")
            await wait(0)
            type(find<HTMLInputElement>(".merge-into input")!, "Title b")
            await wait(0)
            fire(button("Title b", ".merge-into")!, "click")
            // The page moves on to the kept title, which has none of the first one's edits.
            const opened = () => [...target.querySelectorAll("h2")].some(h => h.textContent === "Title b")
            for (let i = 0; i < 400 && !opened(); i++) await wait(50)
            if (!opened()) problems.push(`seed ${seed}: the kept title did not open`)
            open = id("b")
            wanted.tags = []
            wanted.note = ""
            wanted.rating = 0
        },
        async () => {
            const dialog = `[aria-label^="Change source for"]`
            const change = button("Change source", ".title-sources")
            // A page that cannot read the library after a source change only logs it.
            if (!change || failRate > 0) return
            fire(change, "click")
            await wait(0)
            type(find<HTMLInputElement>(`${dialog} input`)!, "https://other.example/a")
            await wait(0)
            fire(button("Preview", dialog)!, "click")
            await wait(0)
            fire(button("Change source", dialog)!, "click")
            for (let i = 0; i < 20 && !button("Done", dialog); i++) await wait(50)
            fire(button("Done", dialog)!, "click")
            lastAction = Date.now()
        }
    ]
    for (let step = 0; step < 30; step++) {
        if (!find("textarea")) {
            problems.push(`seed ${seed}: the title page closed`)
            break
        }
        await steps[upTo(steps.length)]!()
        // Often right after each other, sometimes with time for a slow read to land.
        const rest = next() < 0.4 ? upTo(60) : upTo(1_500)
        for (let waited = 0; waited < rest; waited += 50) {
            await wait(50)
            look(`after step ${step}`)
        }
    }
    world.failing = 0
    await wait(5 * 60_000)
    look("at the end")
    const [stored, onScreen] = [list(), libraryStore.rows].map(rows =>
        JSON.stringify(
            rows.map(row =>
                Object.fromEntries(
                    Object.entries(row)
                        .filter(([, v]) => v !== undefined)
                        .sort()
                )
            )
        )
    )
    if (stored !== onScreen) problems.push(`seed ${seed}: rows at the end: ${onScreen} instead of ${stored}`)
    await unmount(page)
    return [...new Set(problems)]
}

beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    hear = []
    sendMessage.mockReset()
    document.body.innerHTML = ""
})
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

const SEEDS = 8
const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1)

describe("what the reader saved on a page whose library is slow to read", { timeout: 60_000 }, () => {
    it.each(seeds)("stays stored and shown, whatever order reads and changes come in (%i)", async seed => {
        expect(await shuffledRun(seed)).toEqual([])
    })

    it.each(seeds)("stays so when some reads fail (%i)", async seed => {
        expect(await shuffledRun(1_000 + seed, { failRate: 0.2 })).toEqual([])
    })

    it.each(seeds)("stays so on a title a link opened before the library was read (%i)", async seed => {
        expect(await shuffledRun(2_000 + seed, { linked: true })).toEqual([])
    })
})
