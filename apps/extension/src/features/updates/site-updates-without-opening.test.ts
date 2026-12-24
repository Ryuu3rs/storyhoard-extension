import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

skipPauses(1000)

const captured = vi.fn()
vi.mock("../sources/arch-sources", async original => ({
    ...(await original<typeof import("../sources/arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captured(...args)
}))
vi.mock("../../settings", async original => ({
    ...(await original<typeof import("../../settings")>()),
    getSettings: async () => ({
        language: "en",
        autoAdd: true,
        markReadOnVisit: true,
        updateIntervalMinutes: 720,
        autoPauseDays: 0
    })
}))
vi.mock("./notifications", () => ({ notifyNewChapters: vi.fn() }))
const viaTab = vi.fn()
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: (...args: unknown[]) => viaTab(...args) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const store = new Map<string, unknown>()
const tabs = { get: vi.fn(), query: vi.fn(), create: vi.fn() }
vi.stubGlobal("browser", {
    permissions: {
        getAll: async () => ({ origins: ["https://reader.example/*", "https://www.reader.example/*"] }),
        contains: async () => true,
        request: async () => true,
        remove: async () => true
    },
    tabs,
    alarms: { create: vi.fn(), clear: vi.fn() },
    runtime: {
        id: "x",
        getManifest: () => ({ version: "0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://extension-id/${path}`
    },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
    storage: {
        local: {
            get: async (key?: string | string[]) => {
                const keys = key === undefined ? [...store.keys()] : ([] as string[]).concat(key)
                return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))]))
            },
            set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v))
            },
            remove: async (key: string | string[]) => {
                for (const k of ([] as string[]).concat(key)) store.delete(k)
            }
        }
    }
})

const { addSourceHandlers, deriveSeedListOnVisit } = await import("../sources/add-source-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { checkScheduledUpdates } = await import("./handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const ORIGIN = "https://reader.example"
const SITE = "reader.example"
const TITLE = "reader.example:manga:lantern"
const HOUR = 3_600_000
let now = Date.parse("2026-12-01T00:00:00Z")

const chapterPath = (n: number) => `/manga/lantern/chapter-${n}`
const listPage = (from: number, to: number, lang = "en") =>
    `<html lang="${lang}"><head><title>Lantern</title><meta property="og:title" content="Lantern"></head><body>` +
    Array.from({ length: to - from + 1 }, (_, i) => `<a href="${chapterPath(to - i)}">Chapter ${to - i}</a>`).join("") +
    "</body></html>"

let plainPage = ""
let renderedPage: string | undefined
let browserKeepsPagesFor = 0
const browserCache = new Map<string, { body: string; until: number }>()

const signals = (path: string, lang: string) => ({
    url: ORIGIN + path,
    ogTitle: "Lantern",
    ogSiteName: "Reader Example",
    links: [],
    images: [],
    largeImages: 5,
    readerContainer: true,
    lang
})

async function addSiteFrom(path: string, lang = "en") {
    const tab = { id: 7, url: ORIGIN + path }
    captured.mockResolvedValue(signals(path, lang))
    tabs.get.mockResolvedValue(tab)
    tabs.query.mockResolvedValue([tab])
    const popup = { sender: { url: "chrome-extension://extension-id/popup.html" } } as never
    return addSourceHandlers["source:add-from-tab"]!({ type: "source:add-from-tab", url: tab.url, tabId: 7 }, popup)
}

async function openChapter(path: string, lang = "en") {
    captured.mockResolvedValue(signals(path, lang))
    await captureChapter(ORIGIN + path)
    await readerHandlers["chapter:track"]!({ type: "chapter:track", url: ORIGIN + path }, {
        sender: { tab: { url: ORIGIN + path }, url: ORIGIN + path }
    } as unknown as HandlerContext)
    await deriveSeedListOnVisit(7, ORIGIN + path)
}

async function checkLater(hours = 13) {
    now += hours * HOUR
    await checkScheduledUpdates()
}

const latest = async (id = TITLE) => (await db.manga.get(id))?.latestChapterNumber

beforeEach(async () => {
    vi.spyOn(Date, "now").mockImplementation(() => (now += 10))
    now += 30 * 24 * HOUR
    store.clear()
    browserCache.clear()
    browserKeepsPagesFor = 0
    renderedPage = undefined
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SITE)
    await Promise.all(db.tables.map(table => table.clear()))
    viaTab.mockReset().mockImplementation(async () => {
        if (renderedPage === undefined) throw new Error("the tab did not load")
        return renderedPage
    })
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init?: RequestInit) => {
            const url = String(input)
            const kept = browserCache.get(url)
            const fromCache = (init?.cache ?? "default") === "default" && kept !== undefined && kept.until > now
            const body = fromCache ? kept.body : plainPage
            if (!fromCache) browserCache.set(url, { body, until: now + browserKeepsPagesFor })
            return Object.defineProperty(new Response(body), "url", { value: url })
        })
    )
})

describe("new chapters of a site the reader does not open", () => {
    it("are found when the site lets the browser keep its title page", async () => {
        browserKeepsPagesFor = 30 * 24 * HOUR
        plainPage = listPage(1, 10)
        expect(await addSiteFrom(chapterPath(10))).toMatchObject({ ok: true, tier: "fetch" })
        await openChapter(chapterPath(10))
        await checkLater()

        plainPage = listPage(1, 11)
        await checkLater()

        expect(await latest()).toBe(11)
    })

    it("are found in the site's language when a chapter of another source is in the reader's", async () => {
        plainPage = listPage(1, 10, "id")
        await addSiteFrom(chapterPath(10), "id")
        await openChapter(chapterPath(10), "id")
        await checkLater()
        await db.chapters.put({
            id: "other.example:lantern:5",
            mangaId: TITLE,
            sourceId: "other.example",
            title: "Chapter 5",
            url: "https://other.example/manga/lantern/chapter-5",
            sortKey: 5,
            language: "en"
        })

        plainPage = listPage(1, 11, "id")
        await checkLater()

        expect(await latest()).toBe(11)
    })
})
