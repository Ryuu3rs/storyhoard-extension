import "fake-indexeddb/auto"
import { parseHTML } from "linkedom"
import { parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../sources/official-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/official-sources")>()),
    getCachedOfficialSites: async () => []
}))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))

const { injectPanelForTab, renewOpenPanels } = await import("./panel-injection")
const { registerProfile } = await import("../sources/arch-sources")

// The panel's own script runs in a real document. After an update the new script has a world of its own: what the old
// one kept on globalThis is out of reach, while its elements are still in the page.

const ADDED = "https://reader.example/manga/demo-title/chapter-2"
const RECOGNISED = "https://unknown.example/manga/demo-title/chapter-2"
type Tab = { id: number; url: string; status: string; discarded?: boolean }

let tabs: Tab[]
let document: Document
const sent = vi.fn(async (_message: { type: string }) => ({ ok: false }))
const executeScript = vi.fn(async ({ func, args = [], world }: Injection) =>
    world === "MAIN" ? [{ result: undefined }] : [{ result: func(...args) }]
)
type Injection = { func: (...args: unknown[]) => unknown; args?: unknown[]; world?: string }

const newWorld = () => {
    for (const key of Object.keys(globalThis)) if (key.startsWith("__amrPanel")) Reflect.deleteProperty(globalThis, key)
}
const panels = () => [...document.querySelectorAll("[data-amr-mode]")]
const layers = () => [...document.querySelectorAll("style[id^='__amr-layer-']")].map(({ id }) => id)

function openPage(url: string): void {
    const page = parseHTML(
        "<!doctype html><html><head><title>Demo</title></head><body><div class='reading-content'></div></body></html>"
    )
    document = page.document as unknown as Document
    tabs = [{ id: 7, url, status: "complete" }]
    Object.assign(document, { elementFromPoint: () => null })
    const location = { href: url, origin: new URL(url).origin }
    vi.stubGlobal("window", {
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        innerHeight: 800,
        innerWidth: 1200,
        scrollY: 0,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        open: () => null,
        location
    })
    vi.stubGlobal("document", document)
    vi.stubGlobal("location", location)
    vi.stubGlobal("navigator", { userActivation: { isActive: false } })
    vi.stubGlobal("HTMLAnchorElement", page.HTMLAnchorElement)
    vi.stubGlobal("HTMLOptionElement", page.HTMLOptionElement)
    vi.stubGlobal("Event", page.Event)
    vi.stubGlobal("getComputedStyle", () => ({
        backgroundColor: "rgb(250, 250, 250)",
        position: "static",
        opacity: "1"
    }))
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0))
    vi.stubGlobal("browser", {
        scripting: { executeScript },
        tabs: { query: async () => tabs },
        runtime: { sendMessage: sent, getURL: (path: string) => `chrome-extension://storyhoard/${path}` }
    })
}

beforeEach(() => {
    vi.useFakeTimers()
    executeScript.mockClear()
    const parsed = parseProfile({
        profileFormat: 2,
        id: "reader.example",
        name: "Example Reader",
        engine: "generic",
        origin: "https://reader.example",
        domains: ["reader.example"],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: ["https://reader.example/*"],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    registerProfile(parsed.profile)
})

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    newWorld()
    sourceRegistry.unregister("reader.example")
})

describe("the pages that are open when an update goes in", () => {
    it("show one panel on an added site, the new one, also after the site changes the address", async () => {
        openPage(ADDED)
        await injectPanelForTab(7, ADDED)
        const [old] = panels()
        const styled = layers()
        expect(styled.length).toBeGreaterThan(0)
        newWorld()

        await renewOpenPanels()
        expect(panels()).toHaveLength(1)
        expect(panels()[0]).not.toBe(old)
        expect(panels()[0]!.getAttribute("data-amr-mode")).toBe("followed")
        expect(layers()).toEqual(styled)

        location.href = ADDED.replace("chapter-2", "chapter-3")
        await vi.advanceTimersByTimeAsync(3000)
        expect(panels()).toHaveLength(1)
    })

    it("lose the dead panel on a site that was only recognised, and record nothing", async () => {
        openPage(RECOGNISED)
        await injectPanelForTab(7, RECOGNISED, "detected")
        expect(panels()).toHaveLength(1)
        newWorld()
        sent.mockClear()

        await renewOpenPanels()
        await vi.advanceTimersByTimeAsync(100)
        expect(panels()).toEqual([])
        expect(sent.mock.calls.filter(([{ type }]) => type.startsWith("work:"))).toEqual([])
    })

    it("keep a panel this version put up already", async () => {
        openPage(RECOGNISED)
        await injectPanelForTab(7, RECOGNISED, "detected")
        const before = panels()
        await renewOpenPanels()
        expect(panels()).toEqual(before)
    })

    it("get no panel where none stood", async () => {
        openPage(ADDED)
        await renewOpenPanels()
        expect(panels()).toEqual([])
    })

    it("are left alone while they load, or until they are shown again", async () => {
        openPage(ADDED)
        tabs = [
            { id: 7, url: ADDED, status: "loading" },
            { id: 8, url: ADDED, status: "complete", discarded: true }
        ]
        await renewOpenPanels()
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("one page that takes no script does not keep the others from their panel", async () => {
        openPage(ADDED)
        await injectPanelForTab(7, ADDED)
        const [old] = panels()
        newWorld()
        tabs = [{ id: 6, url: "https://closed.example/", status: "complete" }, ...tabs]
        executeScript.mockRejectedValueOnce(new Error("no access"))

        await renewOpenPanels()
        expect(panels()).toHaveLength(1)
        expect(panels()[0]).not.toBe(old)
    })
})
