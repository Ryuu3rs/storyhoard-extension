import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("./tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn(async () => Promise.reject(new Error("no tab")))
}))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
const scripting = { executeScript: vi.fn(async () => []) }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    scripting,
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

await import("./add-source-handlers")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { injectPanelForTab } = await import("../on-page/panel-injection")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const HOST = "reader.example"
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext

function userProfile(id: string, match: { manga: string; chapter: string }): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: "Added Site",
        engine: "generic",
        origin: `https://${HOST}`,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`],
        match,
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

function seriesOnlySeed(id: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: HOST,
        engine: "generic",
        origin: `https://${HOST}`,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`],
        match: { manga: "^/manga/([^/]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function visit(url: string): Promise<void> {
    await captureChapter(url).catch(() => undefined)
    await readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPage(url)).catch(() => undefined)
    await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url }, fromPage(url)).catch(
        () => undefined
    )
}

async function anyReadOf(number: number): Promise<LibraryManga[]> {
    return (await db.manga.toArray()).filter(row => row.lastReadChapterNumber === number)
}

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const adapter of sourceRegistry.list()) {
        if (adapter.manifest.id === HOST || adapter.manifest.id.startsWith("seed-")) {
            sourceRegistry.unregister(adapter.manifest.id)
        }
    }
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear(),
        db.sourcePrefs.clear(),
        db.versions.clear()
    ])
    await resyncStoredArchProfiles()
    tabs.query.mockResolvedValue([])
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
})

async function addUserSite(match: { manga: string; chapter: string }): Promise<void> {
    await putArchProfile(HOST, userProfile(HOST, match), "user")
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(HOST)).toBeDefined()
}

describe("a twin chapter page the added site reads only as a series page", () => {
    it("is still recorded (nested shape, embedded-title chapter on www)", async () => {
        await addUserSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" })
        await visit("https://www.reader.example/manga/demo-title-chapter-7")
        expect((await anyReadOf(7)).length).toBeGreaterThan(0)
    })

    it("is still recorded (flat site, other chapter keyword on www)", async () => {
        await addUserSite({ manga: "^/([^/]+)/?$", chapter: "^/([^/\"'<>]+?)[-_]chapter-([0-9.]+)/?$" })
        await visit("https://www.reader.example/demo-title-ep-7")
        expect((await anyReadOf(7)).length).toBeGreaterThan(0)
    })
})

describe("a site turned on from synced titles, with no chapter address yet, read on its www twin", () => {
    it("files the read under the site and makes no detected copy of a title already in the library", async () => {
        const id = "seed-reader"
        const mangaUrl = `https://${HOST}/manga/demo-title`
        await db.manga.put({
            id: `${id}:manga:demo-title`,
            title: "demo-title",
            normalizedTitle: "demo-title",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            sourceId: id,
            sourceMangaId: "demo-title",
            sourceUrl: mangaUrl,
            mangaUrl
        } as unknown as LibraryManga)
        await putArchProfile(id, seriesOnlySeed(id), "seed")
        await resyncStoredArchProfiles()
        expect(sourceRegistry.get(id)).toBeDefined()

        await visit("https://www.reader.example/manga/demo-title/chapter-4")

        const rows = await db.manga.toArray()
        expect(rows.filter(row => row.sourceId.startsWith("detected:")).map(row => row.id)).toEqual([])
        expect(rows.find(row => row.id === `${id}:manga:demo-title`)?.lastReadChapterNumber).toBe(4)
    })
})

describe("twin pages, controls", () => {
    it("a plain unknown host gets detected tracking", async () => {
        await visit("https://other.example/manga/demo-title/chapter-2")
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            ["detected:other.example:manga:demo-title", 2]
        ])
    })

    it("a known shape on the www twin is recorded under the site", async () => {
        await addUserSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" })
        await visit("https://www.reader.example/manga/demo-title/chapter-3")
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            ["reader.example:manga:demo-title", 3]
        ])
    })
})

describe("detected tracking on hosts the add flow refuses", () => {
    it("an underscore host still gets detected tracking", async () => {
        await visit("https://reader_x.example/manga/demo-title/chapter-2")
        expect((await anyReadOf(2)).length).toBeGreaterThan(0)
    })
})

describe("a chapter on the www twin of an added site", () => {
    it("injects the followed or the detected panel", async () => {
        await addUserSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" })
        const twin = "https://www.reader.example/manga/demo-title/chapter-3"
        const followed = await injectPanelForTab(7, twin)
        const detected = await injectPanelForTab(7, twin, "detected")
        expect(followed || detected).toBe(true)
    })

    it("gets the followed panel, whose later requests are answered under the site's own address", async () => {
        await addUserSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" })
        const twin = "https://www.reader.example/manga/demo-title/chapter-3"
        expect(await injectPanelForTab(7, twin)).toBe(true)
        await visit(twin)
        const mode = await readerHandlers["panel:resolve-mode"]!(
            { type: "panel:resolve-mode", url: twin },
            fromPage(twin)
        )
        expect(mode).toMatchObject({ mode: "followed" })
        const recorded = (await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: twin,
                items: [
                    { url: "https://www.reader.example/manga/demo-title/chapter-2", text: "Chapter 2" },
                    { url: "https://www.reader.example/manga/demo-title/chapter-4", text: "Chapter 4" }
                ]
            },
            fromPage(twin)
        )) as { recorded: number }
        expect(recorded.recorded).toBeGreaterThan(0)
        const siblings = (await readerHandlers["chapter:siblings"]!(
            { type: "chapter:siblings", url: twin },
            fromPage(twin)
        )) as {
            mangaId: string | null
            prevUrl: string | null
            nextUrl: string | null
        }
        expect(siblings).toMatchObject({
            mangaId: "reader.example:manga:demo-title",
            prevUrl: "https://www.reader.example/manga/demo-title/chapter-2",
            nextUrl: "https://www.reader.example/manga/demo-title/chapter-4"
        })
        const list = (await readerHandlers["work:chapter-list"]!(
            { type: "work:chapter-list", url: twin },
            fromPage(twin)
        )) as {
            url: string
        }[]
        expect(list.map(chapter => chapter.url)).toContain(twin)
        expect((await db.manga.toArray()).map(row => row.id)).toEqual(["reader.example:manga:demo-title"])
    })
})
