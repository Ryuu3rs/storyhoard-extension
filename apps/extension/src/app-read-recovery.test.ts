import { parseHTML } from "linkedom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"

const dom = parseHTML("<!doctype html><html><head></head><body></body></html>")
for (const name of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Text", "Comment", "Event"])
    vi.stubGlobal(name, (dom as unknown as Record<string, unknown>)[name])
// Svelte reads firstChild and nextSibling through the getters on Node.prototype; linkedom answers them only on
// its subclasses, so the base getters are pointed there.
for (const key of ["firstChild", "nextSibling"]) {
    Object.defineProperty(dom.Node.prototype, key, {
        configurable: true,
        get(this: object) {
            for (let proto = Object.getPrototypeOf(this); proto && proto !== dom.Node.prototype; ) {
                const getter = Object.getOwnPropertyDescriptor(proto, key)?.get
                if (getter) return getter.call(this)
                proto = Object.getPrototypeOf(proto)
            }
            return null
        }
    })
}

vi.mock("./core/views/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("./core/views/covers")>()),
    savedCoversFor: async () => new Map()
}))

const sendMessage = vi.fn()
const event = { addListener: () => undefined, removeListener: () => undefined }
let hear: Array<(message: unknown, sender: unknown) => void> = []
let hearStorage: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = []
// The usage notice is answered already, so it does not read the settings itself. It is only there in a build with the
// server settings.
const noticeAnswered = async () => ({ usageNoticeDone: true })
let getStored: (key: string) => Promise<Record<string, unknown>> = noticeAnswered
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
    storage: {
        local: { get: (key: string) => getStored(key), set: async () => undefined },
        onChanged: { ...event, addListener: (listener: (typeof hearStorage)[number]) => hearStorage.push(listener) }
    },
    tabs: { query: async () => [], create: async () => undefined }
})
vi.stubGlobal("HTMLMediaElement", class {})
vi.stubGlobal("__BUILD_ID__", "test")
vi.stubGlobal(
    "MutationObserver",
    class {
        observe() {}
        disconnect() {}
        takeRecords() {}
    }
)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
vi.stubGlobal("requestIdleCallback", () => 0)
Object.defineProperty(dom.document, "visibilityState", { value: "visible" })
Object.assign(dom.window, {
    location: { search: "", pathname: "/app.html", href: "chrome-extension://storyhoard/app.html" }
})

type Request = { type: string; ids?: string[]; settings?: Record<string, unknown> }
const DB_DOWN = { ok: false, error: { code: "REQUEST_FAILED", message: "Internal error opening backing store" } }
const MINUTE = 60_000
const titles = ["a", "b", "c"].map((id, i) => ({
    id: `reader.example:manga:${id}`,
    title: `Title ${id}`,
    normalizedTitle: `title ${id}`,
    sourceId: "reader.example",
    sourceUrl: `https://reader.example/manga/${id}/chapter-1`,
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 9 - i
}))
const sourceList = ["one.example", "two.example"].map((id, i) => ({
    id,
    label: id,
    position: i + 1,
    official: false,
    domains: [id],
    capabilities: [],
    canSearch: true
}))

let failing: Set<string>

function answer(request: Request): unknown {
    if (failing.has(request.type)) return DB_DOWN
    if (request.type === "library:list") return { ok: true, data: titles }
    if (request.type === "library:rows")
        return { ok: true, data: titles.filter(title => request.ids!.includes(title.id)) }
    if (request.type === "settings:get")
        return { ok: true, data: { ...defaultSettings, searchDisabledSourceIds: ["two.example"] } }
    if (request.type === "settings:update") return { ok: true, data: { ...defaultSettings, ...request.settings } }
    if (request.type === "sources:list") return { ok: true, data: sourceList }
    if (request.type === "health:ping") return { ok: true, data: true }
    if (request.type === "source:permission:check") return { ok: true, data: false }
    return { ok: true, data: [] }
}

const asked = (type: string) => sendMessage.mock.calls.map(([r]) => r as Request).filter(r => r.type === type)

async function wait(ms: number) {
    const { flushSync } = await import("svelte")
    await vi.advanceTimersByTimeAsync(ms)
    flushSync()
}

// linkedom calls Svelte's one shared click listener with the button as its element, which Svelte ignores, so the
// handler it keeps on the button is called instead.
function press(button: HTMLElement) {
    const kept = Object.getOwnPropertySymbols(button).map(
        key => (button as unknown as Record<symbol, { click?: () => void } | undefined>)[key]?.click
    )
    const handler = kept.find(click => click !== undefined)
    if (!handler) throw new Error("the button has no click handler")
    handler.call(button)
}

async function openApp(section: "Library" | "Sources" = "Library") {
    const { mount } = await import("svelte")
    const { nav } = await import("./ui/stores/nav.svelte")
    nav.section = section
    // Loaded up front, so a page's own lazy import does not outlive the fake clock.
    await import("../entrypoints/app/sections/LibrarySection.svelte")
    await import("../entrypoints/app/sections/SourcesSection.svelte")
    const { default: App } = await import("../entrypoints/app/App.svelte")
    const { libraryStore } = await import("./ui/stores/library.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    mount(App, { target })
    await wait(0)
    await vi.dynamicImportSettled()
    await wait(0)
    const switchFor = (id: string) =>
        [...target.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === `Search ${id}`)!
    return { target, libraryStore, switchFor }
}

beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    failing = new Set()
    hear = []
    hearStorage = []
    getStored = noticeAnswered
    sendMessage.mockReset()
    sendMessage.mockImplementation(async (request: Request) => answer(request))
    document.body.innerHTML = ""
})
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe("the full page when its first library read fails", { timeout: 30_000 }, () => {
    it("reads the library itself once the database opens again, and finishes opening", async () => {
        failing = new Set(["library:list", "library:rows", "health:ping"])
        const { target, libraryStore } = await openApp()
        expect(libraryStore.failed).toBe(true)

        await wait(10 * MINUTE)
        expect(asked("library:list")).toHaveLength(1)
        expect(asked("source:permission:check")).toHaveLength(0)

        failing.clear()
        await wait(MINUTE)

        expect(libraryStore.rows.map(row => row.title)).toEqual(["Title a", "Title b", "Title c"])
        expect(target.textContent).toContain("Title c")
        expect(target.textContent).not.toContain("could not read your library")
        expect(asked("library:list")).toHaveLength(2)
        expect(asked("source:permission:check").length).toBeGreaterThan(0)
    })

    it("still applies the stored settings", async () => {
        failing = new Set(["library:list"])
        await openApp()
        const { settingsStore } = await import("./ui/stores/settings.svelte")
        expect(settingsStore.value?.searchDisabledSourceIds).toEqual(["two.example"])
    })

    it("stops asking when the background answers but the list keeps failing", async () => {
        failing = new Set(["library:list"])
        await openApp()
        await wait(60 * MINUTE)
        const reads = asked("library:list").length
        expect(reads).toBeLessThanOrEqual(7)
        await wait(60 * MINUTE)
        expect(asked("library:list")).toHaveLength(reads)
    })
})

describe("the full page opened before the background is registered", { timeout: 30_000 }, () => {
    let there: boolean
    const reload = vi.fn()
    const replaceState = vi.fn()
    const openAt = async (search: string) => {
        const location = {
            search,
            pathname: "/app.html",
            href: `chrome-extension://storyhoard/app.html${search}`,
            reload
        }
        Object.assign(dom.window, { location, history: { replaceState } })
        vi.stubGlobal("location", location)
        const { target } = await openApp()
        return target
    }
    const notice = (target: Element) => target.querySelector("[data-background-down]")

    beforeEach(() => {
        there = false
        reload.mockReset()
        replaceState.mockReset()
        sendMessage.mockImplementation(async (request: Request) => {
            if (!there) throw new Error("Could not establish connection. Receiving end does not exist.")
            if (request.type === "handoff:pending") return { ok: true, data: { handle: "demo-reader" } }
            return answer(request)
        })
    })
    afterEach(() => {
        expect(reload).not.toHaveBeenCalled()
        vi.stubGlobal("location", undefined)
        Object.assign(dom.window, { location: { search: "", pathname: "/app.html", href: "" } })
    })

    it("shows the titles without ever a notice when the background is there half a second later", async () => {
        const target = await openAt("")
        for (let i = 0; i < 5; i++) {
            expect(notice(target)).toBeNull()
            expect(target.textContent).not.toContain("Your library is empty")
            expect(target.textContent).not.toContain("could not read your library")
            await wait(100)
        }
        there = true
        await wait(500)
        expect(target.textContent).toContain("Title c")
        expect(notice(target)).toBeNull()
    })

    it("shows the titles without a notice when its first messages are lost without a word", async () => {
        const lost: string[] = []
        sendMessage.mockImplementation((request: Request) => {
            if (there) return Promise.resolve(answer(request))
            lost.push(request.type)
            return new Promise(() => undefined)
        })
        const target = await openAt("")
        expect(lost).toContain("library:list")
        there = true
        for (let i = 0; i < 30; i++) {
            await wait(100)
            expect(notice(target)).toBeNull()
            expect(target.textContent).not.toContain("Your library is empty")
        }
        expect(target.textContent).toContain("Title c")
        const { settingsStore } = await import("./ui/stores/settings.svelte")
        expect(settingsStore.value?.searchDisabledSourceIds).toEqual(["two.example"])
        expect(asked("library:list")).toHaveLength(2)
    })

    it("replaces the notice by the titles, the settings and the rest when the background comes late", async () => {
        const target = await openAt("")
        await wait(20_000)
        expect(notice(target)).not.toBeNull()
        there = true
        await wait(MINUTE)
        expect(notice(target)).toBeNull()
        expect(target.textContent).toContain("Title c")
        const { settingsStore } = await import("./ui/stores/settings.svelte")
        expect(settingsStore.value?.searchDisabledSourceIds).toEqual(["two.example"])
        for (const type of ["source:tracking-only", "title:unresolved", "sources:list", "source:permission:check"])
            expect(asked(type).length).toBeGreaterThan(0)
    })

    it("still opens the title its address names, and clears the address only then", async () => {
        const opened = new Set<string>()
        vi.doMock("../entrypoints/app/sections/TitleDrawer.svelte", () => ({
            default: (_anchor: unknown, props: { detailManga: { title: string } }) =>
                opened.add(props.detailManga.title)
        }))
        await openAt(`?open=${encodeURIComponent(titles[1]!.id)}`)
        await wait(20_000)
        expect(replaceState).not.toHaveBeenCalled()
        there = true
        await wait(MINUTE)
        await vi.dynamicImportSettled()
        await wait(0)
        expect([...opened]).toEqual(["Title b"])
        expect(replaceState).toHaveBeenCalledOnce()
        vi.doUnmock("../entrypoints/app/sections/TitleDrawer.svelte")
    })

    it("still asks the reader to confirm a link the welcome page handed over", async () => {
        const target = await openAt("?confirmLink=1")
        await wait(20_000)
        expect(target.textContent).not.toContain("demo-reader")
        there = true
        await wait(MINUTE)
        expect(target.textContent).toContain("demo-reader")
    })
})

describe("a title changed while the first library read is slow", { timeout: 30_000 }, () => {
    it("is not put back to how it was when that read answers last", async () => {
        const lists: Array<(rows: unknown) => void> = []
        sendMessage.mockImplementation(async (request: Request) =>
            request.type === "library:list" ? new Promise(resolve => lists.push(resolve)) : answer(request)
        )
        const { libraryStore } = await openApp()
        const message = { type: "core:changes", batch: [{ table: "manga", ids: [titles[0]!.id] }] }
        for (const listener of hear) listener(message, { url: "chrome-extension://storyhoard/background.js" })
        await wait(1_000)
        expect(lists).toHaveLength(2)

        lists[1]!({ ok: true, data: [{ ...titles[0]!, title: "New name" }, titles[1], titles[2]] })
        await wait(0)
        lists[0]!({ ok: true, data: titles })
        await wait(0)

        expect(libraryStore.rows[0]!.title).toBe("New name")
    })
})

describe("an update check that ends while the page is still loading", { timeout: 30_000 }, () => {
    const status = (checkedAt: number) => ({
        checkedAt,
        checked: 3,
        updated: 0,
        failed: checkedAt ? 2 : 0,
        errors: [],
        ...(checkedAt ? { failuresBySource: { "one.example": 2 } } : {})
    })
    const progress = (running: boolean) => ({ running, done: running ? 1 : 3, total: 3, startedAt: Date.now() })
    let stored = status(0)
    beforeEach(() => (stored = status(0)))
    const ended = async () => {
        stored = status(5)
        const changes = {
            updateProgress: { oldValue: progress(true), newValue: progress(false) },
            updateStatus: { newValue: stored }
        }
        for (const listener of hearStorage) listener(changes, "local")
        await wait(0)
    }
    const heldBack = (type: string) => {
        const held: Array<() => void> = []
        sendMessage.mockImplementation(async (request: Request) => {
            const said = request.type === "updates:get" ? { ok: true, data: stored } : answer(request)
            return request.type === type ? new Promise(resolve => held.push(() => resolve(said))) : said
        })
        return held
    }
    async function openFixUpdates() {
        const { target } = await openApp("Sources")
        press([...target.querySelectorAll("button")].find(b => b.textContent.trim().startsWith("Fix updates"))!)
        await wait(0)
        return target
    }
    const lastCheck = (target: HTMLElement) => target.querySelector("[data-fix-last-check]")?.textContent

    it("shows while the account is still being read", async () => {
        const held = heldBack("source:permission:check")
        const target = await openFixUpdates()
        expect(held).toHaveLength(1)
        expect(lastCheck(target)).toContain("No update check has run yet")
        await ended()
        expect(lastCheck(target)).toContain("Last checked")
    })

    it("is not replaced by an older answer that arrives after it", async () => {
        const held = heldBack("updates:get")
        const target = await openFixUpdates()
        await ended()
        held[0]!()
        await wait(0)
        expect(lastCheck(target)).toContain("Last checked")
    })

    it("does not leave Check all on Checking when its running state is read late", async () => {
        const late: Array<() => void> = []
        getStored = async key => {
            if (key !== "updateProgress") return {}
            const running = { updateProgress: progress(true) }
            return new Promise(resolve => late.push(() => resolve(running)))
        }
        const { target } = await openApp()
        const { nav } = await import("./ui/stores/nav.svelte")
        nav.section = "Activity"
        await import("../entrypoints/app/sections/ActivitySection.svelte")
        await wait(0)
        await vi.dynamicImportSettled()
        await wait(0)
        const labels = () => [...target.querySelectorAll("button")].map(button => button.textContent.trim())
        expect(late).toHaveLength(1)
        await ended()
        late[0]!()
        await wait(0)
        expect(labels()).toContain("Check all")
        expect(labels()).not.toContain("Checking...")
    })

    const broken = { "one.example": { state: "broken", badRuns: 9, lastRunAt: 5 } }
    const hidden = { "broken|one.example": true }
    for (const [key, before, heard, toFix] of [
        ["profileHealth", {}, broken, "1"],
        ["fixitHidden", { profileHealth: broken }, hidden, "0"]
    ] as const)
        it(`keeps the ${key} it brought when an older answer arrives after it`, async () => {
            const late: Array<() => void> = []
            const saved: Record<string, unknown> = before
            getStored = async asked =>
                asked === key ? new Promise(resolve => late.push(() => resolve({}))) : { [asked]: saved[asked] }
            const { target } = await openApp("Sources")
            expect(late.length).toBeGreaterThan(0)
            for (const listener of hearStorage) listener({ [key]: { newValue: heard } }, "local")
            for (const answered of late) answered()
            await wait(0)
            const fix = [...target.querySelectorAll("button")].find(b =>
                b.textContent.trim().startsWith("Fix updates")
            )!
            expect(fix.textContent.replace(/\D/g, "") || "0").toBe(toFix)
        })

    for (const last of [0, 1])
        it(`shows the rows read after it, also when list ${last + 1} answers last`, async () => {
            const lists: Array<(rows: unknown) => void> = []
            sendMessage.mockImplementation(async (request: Request) =>
                request.type === "library:list" ? new Promise(resolve => lists.push(resolve)) : answer(request)
            )
            const { libraryStore } = await openApp()
            await ended()
            expect(lists).toHaveLength(2)
            const rows = [titles, [{ ...titles[0]!, title: "New name" }, titles[1], titles[2]]]
            for (const index of [1 - last, last]) {
                lists[index]!({ ok: true, data: rows[index] })
                await wait(0)
            }
            expect(libraryStore.rows[0]!.title).toBe("New name")
            expect(libraryStore.whole).toBe(true)
        })
})

describe("the full page when every read answers", { timeout: 30_000 }, () => {
    it("reads the library once", async () => {
        const { target } = await openApp()
        await wait(10 * MINUTE)
        expect(target.textContent).toContain("Title a")
        expect(asked("library:list")).toHaveLength(1)
        expect(asked("settings:get").length).toBeLessThanOrEqual(2)
    })
})

describe("the full page when only some of its first reads fail", { timeout: 30_000 }, () => {
    const change = (id: string) => {
        const message = { type: "core:changes", batch: [{ table: "manga", ids: [id] }] }
        for (const listener of hear) listener(message, { url: "chrome-extension://storyhoard/background.js" })
    }
    const storedSwitches = async () => {
        const { settingsStore } = await import("./ui/stores/settings.svelte")
        return settingsStore.value?.searchDisabledSourceIds
    }

    it("reads the settings again, and not the library", async () => {
        failing = new Set(["settings:get"])
        await openApp()
        failing.clear()
        await wait(10 * MINUTE)
        expect(await storedSwitches()).toEqual(["two.example"])
        expect(asked("settings:get")).toHaveLength(2)
        expect(asked("library:list")).toHaveLength(1)
    })

    it("never reads the whole library again while the settings stay unreadable and titles change", async () => {
        failing = new Set(["settings:get"])
        const { target } = await openApp()
        for (let i = 0; i < 3; i++) {
            change(titles[0]!.id)
            await wait(10 * MINUTE)
        }
        expect(target.textContent).toContain("Title a")
        expect(asked("library:rows")).toHaveLength(3)
        expect(asked("library:list")).toHaveLength(1)
    })

    it("reads the library again, and not the settings", async () => {
        failing = new Set(["library:list"])
        const { libraryStore } = await openApp()
        failing.clear()
        await wait(10 * MINUTE)
        expect(libraryStore.rows).toHaveLength(3)
        expect(asked("library:list")).toHaveLength(2)
        expect(asked("settings:get")).toHaveLength(1)
    })

    it("applies the settings once they can be read, while the library still fails", async () => {
        failing = new Set(["library:list", "settings:get"])
        const { libraryStore } = await openApp()
        expect(await storedSwitches()).toBeUndefined()
        failing.delete("settings:get")
        await wait(MINUTE)
        expect(libraryStore.failed).toBe(true)
        expect(await storedSwitches()).toEqual(["two.example"])
    })

    it("applies settings that a change brought, while the library still fails", async () => {
        failing = new Set(["library:list", "settings:get"])
        await openApp()
        await wait(20 * MINUTE)
        failing.delete("settings:get")
        change(titles[0]!.id)
        await wait(1_000)
        expect(await storedSwitches()).toEqual(["two.example"])
    })

    it("waits for a full read a change started instead of starting another", async () => {
        failing = new Set(["library:list"])
        const { target } = await openApp()
        sendMessage.mockImplementation(async (request: Request) => {
            if (request.type === "library:list") await new Promise(resolve => setTimeout(resolve, 5_000))
            return answer(request)
        })
        failing.clear()
        change(titles[0]!.id)
        await wait(MINUTE)
        expect(target.textContent).toContain("Title a")
        expect(asked("library:list")).toHaveLength(2)
    })

    it("asks for everything else an opened library shows once it recovered", async () => {
        const beside = ["title:unresolved", "updates:get", "extension-update:check", "sources:list", "sources:labels"]
        await openApp()
        const whenHealthy = beside.filter(type => asked(type).length > 0)
        sendMessage.mockClear()
        document.body.innerHTML = ""
        vi.resetModules()

        failing = new Set(["library:list"])
        await openApp()
        expect(asked("title:unresolved")).toHaveLength(0)
        failing.clear()
        await wait(MINUTE)
        expect(beside.filter(type => asked(type).length > 0)).toEqual(whenHealthy)
        expect(asked("title:unresolved")).toHaveLength(1)
    })
})

describe("the title search switches when the settings could not be read", { timeout: 30_000 }, () => {
    it("save nothing built on the defaults, and keep the stored choices once the settings are read", async () => {
        failing = new Set(["settings:get"])
        const { switchFor } = await openApp("Sources")
        const { sources } = await import("./ui/stores/sources.svelte")
        await sources.loadList()
        await wait(0)
        expect(switchFor("one.example")).toBeDefined()
        press(switchFor("one.example"))
        await wait(0)
        expect(asked("settings:search")).toEqual([])

        failing.clear()
        await wait(MINUTE)
        expect(switchFor("two.example").getAttribute("aria-checked")).toBe("false")
        press(switchFor("one.example"))
        await wait(0)
        expect(asked("settings:search")).toEqual([{ type: "settings:search", ids: ["one.example"], on: false }])
        expect(asked("settings:update")).toEqual([])
    })
})
