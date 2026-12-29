import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"
import { press, stubDocument } from "./test-support/mounted-page"

// The three Caught up buttons and the status menu of the full page, pressed on a real library behind the real request
// handlers.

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
vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage,
        onMessage: event,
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
class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {}
}
vi.stubGlobal("HTMLMediaElement", class {})
vi.stubGlobal("MutationObserver", Observer)
vi.stubGlobal("IntersectionObserver", Observer)
vi.stubGlobal("__BUILD_ID__", "test")
vi.stubGlobal("requestIdleCallback", () => 0)
vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16))
vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer))
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
Object.defineProperty(document, "visibilityState", { value: "visible" })
Object.assign(window, {
    location: { search: "", pathname: "/app.html", href: "chrome-extension://storyhoard/app.html" }
})

type Request = { type: string; mangaId?: string }
const WRITES = ["library:numbers", "library:hold", "library:status"]
type Numbers = { read?: number; latest?: number; status?: "paused" | "dropped"; onHold?: true }
const id = (name: string) => `reader.example:manga:${name}`
const row = (name: string, { read, latest, status, onHold }: Numbers) => ({
    ...{ id: id(name), title: `Title ${name}`, normalizedTitle: `title ${name}`, authors: [], status: "unknown" },
    ...{ sourceId: "reader.example", sourceUrl: `https://reader.example/manga/${name}/1`, addedAt: 1, updatedAt: 1 },
    ...(status === undefined ? {} : { readingStatus: status }),
    ...(onHold === undefined ? {} : { onHold }),
    ...(read === undefined ? {} : { lastReadChapterNumber: read }),
    ...(latest === undefined ? {} : { latestChapterNumber: latest })
})

let writes: Promise<unknown>[]

async function wait(ms: number) {
    const { flushSync } = await import("svelte")
    await vi.advanceTimersByTimeAsync(ms)
    flushSync()
}

// Every write asked for has been answered, those a selection sends one after another too.
async function untilWritten() {
    for (let seen = -1; seen !== writes.length; ) {
        seen = writes.length
        await Promise.all(writes)
        await wait(10)
    }
}

async function loadPages() {
    await import("../entrypoints/app/sections/LibrarySection.svelte")
    await import("../entrypoints/app/sections/TitleDrawer.svelte")
    return (await import("../entrypoints/app/App.svelte")).default
}

// Opens the Library on the shown rows; the stored ones may be newer.
async function openLibrary(
    shown: Record<string, Numbers>,
    stored: Record<string, Numbers>,
    failing: string[] = [],
    updateStatus: unknown = null
) {
    const { mount } = await import("svelte")
    const { db } = await import("./core/db/database")
    const { libraryHandlers } = await import("./features/library/handlers")
    const { safeParseRuntimeRequest } = await import("./runtime")
    const { nav } = await import("./ui/stores/nav.svelte")
    const { libraryStore } = await import("./ui/stores/library.svelte")
    const { libraryPage } = await import("./ui/stores/library-page.svelte")
    await db.manga.clear()
    await db.manga.bulkPut(Object.entries(stored).map(([name, numbers]) => row(name, numbers)) as never)
    const list = Object.entries(shown).map(([name, numbers]) => row(name, numbers))
    sendMessage.mockImplementation(async (request: Request) => {
        if (request.type === "library:list") return { ok: true, data: list }
        if (WRITES.includes(request.type)) {
            if (failing.includes(request.mangaId!)) return { ok: false, error: { code: "REQUEST_FAILED", message: "" } }
            const write = libraryHandlers[request.type as "library:numbers"]!(
                safeParseRuntimeRequest(request).data as never,
                {} as never
            )
            writes.push(Promise.resolve(write))
            return { ok: true, data: await write }
        }
        if (request.type === "updates:get" && updateStatus) return { ok: true, data: updateStatus }
        if (request.type === "settings:get") return { ok: true, data: defaultSettings }
        if (request.type === "title:sources") return { ok: true, data: { rows: [], needsRelink: false } }
        if (request.type === "anilist:link") return { ok: true, data: null }
        if (request.type === "health:ping") return { ok: true, data: true }
        if (request.type === "source:permission:check") return { ok: true, data: false }
        return { ok: true, data: [] }
    })
    // Loaded up front, so a page's own lazy import does not outlive the fake clock.
    const App = await loadPages()
    nav.section = "Library"
    const target = document.createElement("div")
    document.body.append(target)
    mount(App, { target })
    await wait(0)
    const click = async (text: string | RegExp) => {
        const label = (button: HTMLElement) => button.textContent?.trim() ?? ""
        const button = [...target.querySelectorAll<HTMLElement>("button")].find(found =>
            typeof text === "string" ? label(found) === text : text.test(label(found))
        )
        if (!button) throw new Error(`no button "${text}"`)
        press(button)
        await wait(100)
        await untilWritten()
    }
    await click(/^All\b/)
    return {
        click,
        text: () => target.textContent!.replace(/\s+/g, " "),
        libraryPage,
        setStatus: async (choice: string) => {
            libraryPage.selectMode = true
            await wait(100)
            await click(/^Select all/)
            const menu = target.querySelector<HTMLElement>('[aria-label="Set status for selected"]')!
            Object.defineProperty(menu, "value", { value: choice, writable: true, configurable: true })
            press(menu, "change")
            await wait(100)
            await untilWritten()
        },
        statuses: async () => {
            const { effectiveReadingStatus } = await import("./features/library/reading-status")
            const of = (rows: Parameters<typeof effectiveReadingStatus>[0][]) =>
                rows.map(r => effectiveReadingStatus(r, { autoPauseDays: 0, now: Date.now() }))
            return { stored: of(await db.manga.toArray()), shown: of(libraryStore.rows) }
        },
        openTitle: async (name: string) => {
            nav.openTitle(id(name))
            await wait(3_000)
            await vi.dynamicImportSettled()
            await wait(0)
        },
        storedStatus: async () => (await db.manga.get(id("a")))!.readingStatus,
        shownRead: () => Object.fromEntries(libraryStore.rows.map(r => [r.title.slice(-1), r.lastReadChapterNumber])),
        storedRead: async () =>
            Object.fromEntries(
                (await db.manga.toArray()).map(r => [r.title.slice(-1), [r.lastReadChapterNumber, r.progressResetAt]])
            )
    }
}

// The first load compiles every page, which on a busy computer takes longer than one test may.
beforeAll(async () => void (await loadPages()), 180_000)
beforeEach(() => {
    vi.resetModules()
    // The database runs on setImmediate, which stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    writes = []
    sendMessage.mockReset()
    document.body.innerHTML = ""
})
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

const AHEAD = { read: 45, latest: 40 }
const BEHIND = { read: 38, latest: 40 }

describe("Caught up on a title read past the newest chapter the site lists", { timeout: 30_000 }, () => {
    type Page = Awaited<ReturnType<typeof openLibrary>>
    const select = async (page: Page) => {
        page.libraryPage.selectMode = true
        await wait(100)
        await page.click(/^Select all/)
        await page.click("Mark caught up")
    }
    const inList = async (page: Page) => {
        await page.click("List")
        await page.click("Caught up")
    }
    const inDrawer = async (page: Page) => {
        await page.openTitle("a")
        await page.click(/^✓ Read up to latest/)
    }

    it.each([
        ["a selection", "shows it", AHEAD, select],
        ["a selection", "shows an older number", BEHIND, select],
        ["the list row", "shows it", AHEAD, inList],
        ["the list row", "shows an older number", BEHIND, inList],
        ["the title page", "shows an older number", BEHIND, inDrawer]
    ])("%s of a page that %s leaves the title at its chapter", async (_, __, shown, use) => {
        const page = await openLibrary({ a: shown }, { a: AHEAD })
        await use(page)
        expect(writes).toHaveLength(1)
        expect(await page.storedRead()).toEqual({ a: [45, undefined] })
        expect(page.shownRead()).toEqual({ a: shown.read })
    })

    it.each([
        ["a selection", select],
        ["the list row", inList],
        ["the title page", inDrawer]
    ])("%s still moves a title that is behind", async (_, use) => {
        const page = await openLibrary({ a: BEHIND }, { a: BEHIND })
        await use(page)
        expect(await page.storedRead()).toEqual({ a: [40, undefined] })
        expect(page.shownRead()).toEqual({ a: 40 })
    })

    it.each([
        ["a selection", select],
        ["the list row", inList],
        ["the title page", inDrawer]
    ])("%s brings a dropped title back to reading at its chapter", async (_, use) => {
        const page = await openLibrary({ a: BEHIND }, { a: { ...AHEAD, status: "dropped" } })
        await use(page)
        expect(await page.storedStatus()).toBeUndefined()
        expect(await page.storedRead()).toEqual({ a: [45, undefined] })
        expect(page.shownRead()).toEqual({ a: 38 })
    })

    it("counts a paused title a selection brought back", async () => {
        const library = { a: { ...AHEAD, status: "paused" as const }, b: AHEAD, c: BEHIND }
        const page = await openLibrary(library, library, [id("c")])
        await select(page)
        expect(page.libraryPage.bulkMessage).toBe("Marked 1 caught up. 1 failed - still selected, try again.")
        expect(page.shownRead()).toEqual({ a: 45, b: 45, c: 38 })
    })

    it("counts only the titles a selection moved, and keeps only the failed ones selected", async () => {
        const library = { a: AHEAD, b: BEHIND, c: BEHIND, d: { read: 3 } }
        const page = await openLibrary(library, library, [id("c")])
        await select(page)
        expect(page.libraryPage.bulkMessage).toBe("Marked 1 caught up. 1 failed - still selected, try again.")
        expect([...page.libraryPage.selectedIds]).toEqual([id("c")])
        expect(page.shownRead()).toEqual({ a: 45, b: 40, c: 38, d: 3 })
    })

    it("says nothing failed when the whole selection was already past", async () => {
        const page = await openLibrary({ a: AHEAD }, { a: AHEAD })
        await select(page)
        expect(page.libraryPage.bulkMessage).toBe("")
        expect(page.libraryPage.selectedIds.size).toBe(0)
    })
})

describe("the page of a title whose list ended below its latest chapter in the last check", { timeout: 30_000 }, () => {
    const status = (row: object) => ({
        ...{ checked: 1, updated: 0, failed: 0, checkedAt: 1, shortLists: { "reader.example": 1 } },
        listTitles: [{ mangaId: id("a"), sourceId: "reader.example", kind: "short", ...row }]
    })
    const open = async (numbers: Numbers, row: object) => {
        const page = await openLibrary({ a: numbers }, { a: numbers }, [], status(row))
        await page.openTitle("a")
        return page
    }

    it("says which two numbers differ, that the site shows more when opened, and offers the site's number", async () => {
        const page = await open({ read: 60, latest: 100 }, { listed: 63, saved: 100 })
        expect(page.text()).toContain("The last check found chapters up to 63, but 100 is saved. If 100 is wrong: Use")
        expect(page.text()).toContain("newer chapters are picked up when you open this title there.")
        await page.click("Use the site's number")
        expect(sendMessage).toHaveBeenCalledWith({ type: "updates:use-listed-number", mangaId: id("a") })
    })

    it("offers no number below what was read, and says nothing for a check of an older version", async () => {
        const read = await open({ read: 80, latest: 80 }, { listed: 63 })
        expect(read.text()).toContain("The last check found chapters up to 63. Newer chapters are picked up when")
        expect(read.text()).not.toContain("Use the site's number")
        document.body.innerHTML = ""
        const older = await open({ read: 80, latest: 80 }, {})
        expect(older.text()).not.toContain("The last check found chapters")
    })
})

describe("a status set for several titles at once", { timeout: 30_000 }, () => {
    it.each(["on-hold", "dropped", "planning", "reading"])("shows %s whatever they had before", async choice => {
        const library: Record<string, Numbers> = {
            a: {},
            b: { onHold: true },
            c: { status: "dropped" },
            d: { status: "paused" },
            e: { status: "dropped", onHold: true }
        }
        const page = await openLibrary(library, library)
        await page.setStatus(choice)
        const wanted = Array.from({ length: 5 }, () => (choice === "reading" ? "unread" : choice))
        expect(await page.statuses()).toEqual({ stored: wanted, shown: wanted })
    })
})
