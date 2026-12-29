import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"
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
Object.assign(window, {
    location: { search: "", pathname: "/app.html", href: "chrome-extension://storyhoard/app.html" }
})

type Row = { id: string; title: string; sourceId: string; updatedAt: number; lastReadChapterNumber?: number }
type Request = { type: string; ids?: string[] }

// Longer than the pages wait after a change before they read again.
const LIST_MS = 1_000
const id = (name: string) => `reader.example:manga:${name}`
const row = (name: string, updatedAt: number, read?: number): Row => ({
    ...{ normalizedTitle: name, sourceUrl: `https://reader.example/manga/${name}/1`, authors: [], status: "unknown" },
    ...{ id: id(name), title: `Title ${name}`, sourceId: "reader.example", addedAt: 1, updatedAt },
    ...(read === undefined ? {} : { lastReadChapterNumber: read })
})
const preview = {
    candidate: { sourceId: "other.example", sourceMangaId: "a", mangaUrl: "https://other.example/manga/a" },
    currentLabel: "Source 1",
    newLabel: "Source 2",
    chapterCount: 7,
    latestChapterNumber: 7,
    currentLatestChapterNumber: 7,
    readChapterNumber: 7,
    progressMapped: true,
    behindProgress: false
}

let stored: Row[]
let listTakes: number
let writes: Record<string, () => void>

const later = <T>(ms: number, value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), ms))

function announce(...names: string[]) {
    const message = { type: "core:changes", batch: [{ table: "manga", ids: names.map(id) }] }
    for (const listener of hear) listener(message, { url: "chrome-extension://storyhoard/background.js" })
}

async function answer(request: Request): Promise<unknown> {
    const rows = stored
    const write = writes[request.type]
    if (write) {
        write()
        announce("a", "b")
        return { ok: true, data: { backupId: 1 } }
    }
    if (request.type === "library:list") return later(listTakes, { ok: true, data: rows })
    if (request.type === "library:rows") return { ok: true, data: rows.filter(r => request.ids!.includes(r.id)) }
    if (request.type === "settings:get") return { ok: true, data: defaultSettings }
    if (request.type === "title:sources") return { ok: true, data: { rows: [], needsRelink: false } }
    if (request.type === "anilist:link") return { ok: true, data: null }
    if (request.type === "title:source-preview") return { ok: true, data: preview }
    if (request.type === "health:ping") return { ok: true, data: true }
    if (request.type === "source:permission:check") return { ok: true, data: false }
    return { ok: true, data: [] }
}

async function wait(ms: number) {
    const { flushSync } = await import("svelte")
    await vi.advanceTimersByTimeAsync(ms)
    flushSync()
}

// Svelte ignores a click linkedom dispatches, so the handler it keeps on the button is called instead.
function press(button: HTMLElement) {
    const events = Object.getOwnPropertySymbols(button).find(key => key.description === "events")!
    ;(button as unknown as Record<symbol, { click: () => void }>)[events]!.click()
}

async function openTitleA() {
    const { mount } = await import("svelte")
    const { nav } = await import("./ui/stores/nav.svelte")
    const { libraryStore } = await import("./ui/stores/library.svelte")
    // Loaded up front, so a page's own lazy import does not outlive the fake clock.
    await import("../entrypoints/app/sections/LibrarySection.svelte")
    await import("../entrypoints/app/sections/TitleDrawer.svelte")
    const { default: App } = await import("../entrypoints/app/App.svelte")
    nav.section = "Library"
    const target = document.createElement("div")
    document.body.append(target)
    mount(App, { target })
    await wait(0)
    nav.openTitle(id("a"))
    await wait(3_000)
    await vi.dynamicImportSettled()
    await wait(0)
    const buttons = (text: string, inside = "") =>
        [...target.querySelectorAll<HTMLElement>(`${inside} button`)].filter(b =>
            b.textContent?.trim().startsWith(text)
        )
    const click = async (text: string, inside?: string) => {
        const [button] = buttons(text, inside)
        if (!button) throw new Error(`no button "${text}"`)
        press(button)
        await wait(0)
    }
    listTakes = LIST_MS
    return { libraryStore, click, offersReset: () => buttons("Reset progress").length > 0 }
}

async function addTag(click: (text: string, inside?: string) => Promise<void>, tag: string) {
    const input = document.querySelector<HTMLInputElement>(".tag-add input[type=text]")!
    input.value = tag
    input.dispatchEvent(new Event("input"))
    await wait(0)
    await click("Add", ".detail-two .tag-add")
}

// The answer of the read the action asked for, while others of an update check keep the page reading again.
async function untilTheActionIsRead(changes: number) {
    for (let i = 0; i < changes; i++) {
        await wait(400)
        announce("c")
    }
    await wait(changes === 0 ? LIST_MS : 0)
}

beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    hear = []
    listTakes = 0
    writes = {}
    stored = [row("a", 9, 7), row("b", 8), row("c", 7)]
    sendMessage.mockReset()
    sendMessage.mockImplementation(answer)
    document.body.innerHTML = ""
})
afterEach(() => vi.useRealTimers())

describe.each([
    ["with nothing else going on", 0],
    ["while an update check keeps changing other titles", 25]
])("a title page action on a library that is slow to read, %s", { timeout: 30_000 }, (_, changes) => {
    it("shows no progress after Reset progress", async () => {
        const { libraryStore, click, offersReset } = await openTitleA()
        expect(offersReset()).toBe(true)
        writes["library:numbers"] = () => (stored = [row("a", 10), row("b", 8), row("c", 7)])
        await click("Reset progress")
        await untilTheActionIsRead(changes)
        expect(libraryStore.rows.find(r => r.id === id("a"))!.lastReadChapterNumber).toBeUndefined()
        expect(offersReset()).toBe(false)
    })

    it("shows the row the new source brought after Change source", async () => {
        const { libraryStore, click, offersReset } = await openTitleA()
        writes["title:source-change"] = () =>
            (stored = [{ ...row("a", 10), sourceId: "other.example" }, row("b", 8), row("c", 7)])
        const dialog = '[aria-label="Change source for Title a"]'
        await click("Change source")
        const address = document.querySelector<HTMLInputElement>(`${dialog} input`)!
        address.value = "https://other.example/manga/a"
        address.dispatchEvent(new Event("input"))
        await wait(0)
        await click("Preview", dialog)
        await click("Change source", dialog)
        await untilTheActionIsRead(changes)
        expect(libraryStore.rows.find(r => r.id === id("a"))!.sourceId).toBe("other.example")
        expect(offersReset()).toBe(false)
    })

    it("opens the kept title with the moved progress after Merge into", async () => {
        const { libraryStore, click, offersReset } = await openTitleA()
        writes["library:merge"] = () => (stored = [row("b", 10, 7), row("c", 7)])
        await click("Merge into")
        await click("Title b", ".merge-into")
        await untilTheActionIsRead(changes)
        expect(libraryStore.rows.map(r => r.id)).toEqual([id("b"), id("c")])
        expect(offersReset()).toBe(true)
    })
})

describe("a page whose library is slow to read, with titles changing all the time", { timeout: 30_000 }, () => {
    it("does the work beside the library once, not once for each change", async () => {
        await openTitleA()
        sendMessage.mockClear()
        // One change without names starts a full read, and each change during it another.
        for (const listener of hear)
            listener(
                { type: "core:changes", batch: [{ table: "manga" }] },
                { url: "chrome-extension://storyhoard/background.js" }
            )
        await wait(300)
        for (let i = 0; i < 25; i++) {
            announce("c")
            await wait(400)
        }
        await wait(20_000)
        const asked = (type: string) => sendMessage.mock.calls.filter(([r]) => (r as Request).type === type).length
        expect(asked("library:list")).toBeGreaterThan(1)
        for (const type of ["sources:list", "updates:get", "extension-update:check"])
            expect(asked(type), type).toBeLessThanOrEqual(3)
    })

    it("saves both tags added right after each other", async () => {
        const { click } = await openTitleA()
        const saved: string[][] = []
        const plain = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (request: Request & { add?: string[] }) => {
            if (request.type !== "library:categories") return plain(request)
            saved.push(request.add!)
            return later(200, { ok: true, data: null })
        })
        await addTag(click, "first")
        await addTag(click, "second")
        await wait(1_000)
        expect(saved).toEqual([["first"], ["second"]])
    })

    it("saves the tags of other titles after a save that is never answered", async () => {
        const { click } = await openTitleA()
        const { nav } = await import("./ui/stores/nav.svelte")
        const saved: string[] = []
        const plain = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (request: Request & { mangaId?: string; add?: string[] }) => {
            if (request.type !== "library:categories") return plain(request)
            saved.push(`${request.mangaId}: ${request.add}`)
            return saved.length === 1 ? new Promise(() => undefined) : later(200, { ok: true, data: null })
        })
        await addTag(click, "stuck")
        nav.openTitle(id("b"))
        await wait(500)
        await addTag(click, "first")
        await addTag(click, "second")
        await wait(60_000)
        expect(saved).toEqual([`${id("a")}: stuck`, `${id("b")}: first`, `${id("b")}: second`])
    })
})
