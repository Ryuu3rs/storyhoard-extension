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

function profileOn(id: string, host: string, match: { manga: string; chapter?: string }, seed = false): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: host,
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: seed ? ["manga"] : ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match,
        series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' },
        ...(seed
            ? {}
            : { list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' } })
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function seedWithTitle(id: string): Promise<void> {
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
}

describe("learning a site's chapter address from its www twin", () => {
    it("does not learn on the twin while the seed's own access is revoked", async () => {
        const id = "seed-reader"
        await seedWithTitle(id)
        permissions.contains.mockImplementation(async ({ origins }: { origins: string[] }) =>
            origins.every(o => !o.includes("//reader.example"))
        )
        await resyncStoredArchProfiles()
        await visit("https://www.reader.example/manga/demo-title/chapter-4")
        const row = await db.archProfiles.get(id)
        expect((row?.profile as SiteProfile).match.chapter).toBeUndefined()
    })

    it("does not learn on the twin when another source is registered on the page's host", async () => {
        const id = "seed-reader"
        await seedWithTitle(id)
        await putArchProfile(
            HOST,
            profileOn(HOST, `www.${HOST}`, {
                manga: "^/series/([^/]+)/?$",
                chapter: "^/series/([^/]+)/ch-([0-9]+)/?$"
            }),
            "user"
        )
        await resyncStoredArchProfiles()
        expect(sourceRegistry.get(HOST)).toBeDefined()
        await visit("https://www.reader.example/manga/demo-title/chapter-4")
        const row = await db.archProfiles.get(id)
        expect((row?.profile as SiteProfile).match.chapter).toBeUndefined()
    })
})

describe("a page turn on the www twin of an added site", () => {
    const match = {
        manga: "^/manga/([a-z-]+)/?$",
        chapter: "^/manga/([a-z-]+)/chapter/([0-9a-f]{16,})/?$"
    }
    it("control: a page turn on the site's own host is recorded", async () => {
        await addUserSite(match)
        const r = await captureChapter(`https://${HOST}/manga/demo-title/chapter/0123456789abcdef/2`)
        expect(r).toMatchObject({ supported: true })
    })
    it("a page turn on the www twin is recorded under the site too", async () => {
        await addUserSite(match)
        const r = await captureChapter(`https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef/2`)
        expect(r).toMatchObject({ supported: true })
    })
})

describe("a page turn on the www twin, as the detected panel reports it", () => {
    it("is still kept, under the site or as a detected title", async () => {
        await addUserSite({ manga: "^/manga/([a-z-]+)/?$", chapter: "^/manga/([a-z-]+)/chapter/([0-9a-f]{16,})/?$" })
        const raw = `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef/2`
        const stripped = `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef`
        await captureChapter(raw).catch(() => undefined)
        await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: stripped, label: "Chapter 7" },
            fromPage(raw)
        ).catch(() => undefined)
        expect((await db.manga.toArray()).length).toBeGreaterThan(0)
    })
})

describe("the panel on a www twin page with a port", () => {
    it("prev/next stay on the page's own host and port", async () => {
        await addUserSite({ manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" })
        const twin = "https://www.reader.example:8443/manga/demo-title/chapter-3"
        await visit(twin)
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: twin,
                items: [
                    { url: "https://www.reader.example:8443/manga/demo-title/chapter-2", text: "Chapter 2" },
                    { url: "https://www.reader.example:8443/manga/demo-title/chapter-4", text: "Chapter 4" }
                ]
            },
            fromPage(twin)
        )
        const s = (await readerHandlers["chapter:siblings"]!(
            { type: "chapter:siblings", url: twin },
            fromPage(twin)
        )) as {
            prevUrl: string | null
            nextUrl: string | null
            mangaId: string | null
        }
        expect(s).toMatchObject({ mangaId: "reader.example:manga:demo-title" })
        expect([s.prevUrl, s.nextUrl]).toEqual([
            "https://www.reader.example:8443/manga/demo-title/chapter-2",
            "https://www.reader.example:8443/manga/demo-title/chapter-4"
        ])
    })
})

describe("a known chapter shape read again on the www twin", () => {
    const EP = "^/manga/([^/]+)/ep-([0-9]+)/?$"
    const ISSUE = "^/manga/([^/]+)/issue-([0-9]+)/?$"
    const PART = "^/manga/([^/]+)/part-([0-9]+)/?$"
    async function seedKnowingFourShapes(id: string): Promise<string> {
        await seedWithTitle(id)
        await resyncStoredArchProfiles()
        await visit(`https://${HOST}/manga/demo-title/chapter-4`)
        const learned = (await db.archProfiles.get(id))!
        const own = (learned.profile as SiteProfile).match.chapter!
        expect(own).toBeDefined()
        await db.archProfiles.put({ ...learned, learnedChapters: [EP, ISSUE, PART, own] })
        await resyncStoredArchProfiles()
        return own
    }
    it("control: a chapter of a known shape on the site's own host leaves the learned shapes alone", async () => {
        const id = "seed-reader"
        const own = await seedKnowingFourShapes(id)
        await visit(`https://${HOST}/manga/demo-title/chapter-5`)
        expect((await db.archProfiles.get(id))!.learnedChapters).toEqual([EP, ISSUE, PART, own])
    })
    it("a chapter of a known shape on the www twin leaves the learned shapes alone", async () => {
        const id = "seed-reader"
        const own = await seedKnowingFourShapes(id)
        await visit(`https://www.${HOST}/manga/demo-title/chapter-5`)
        expect((await db.archProfiles.get(id))!.learnedChapters).toEqual([EP, ISSUE, PART, own])
    })
    it("a chapter of a known shape on the www twin does not rewrite the row", async () => {
        const id = "seed-reader"
        await seedKnowingFourShapes(id)
        const before = await db.archProfiles.get(id)
        await visit(`https://www.${HOST}/manga/demo-title/chapter-6`)
        expect(await db.archProfiles.get(id)).toEqual(before)
    })
})

describe("every chapter read on the www twin of an added site is kept", () => {
    const match = { manga: "^/manga/([a-z-]+)/?$", chapter: "^/manga/([a-z-]+)/chapter/([0-9a-f]{16,})/?$" }
    const twinPages = [
        `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef`,
        `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef/2`,
        `https://www.${HOST}/manga/demo-title/chapter-7`,
        `https://www.${HOST}/manga/demo-title/episode-3/2`,
        `https://www.${HOST}/manga/demo-title-chapter-9`
    ]

    for (const raw of twinPages) {
        it(`under the site or as a detected title: ${new URL(raw).pathname}`, async () => {
            await addUserSite(match)
            const { chapterUrlWithoutPage } = await import("../../core/chapter-urls")
            const chapterUrl = chapterUrlWithoutPage(raw)
            await captureChapter(raw).catch(() => undefined)
            await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, fromPage(raw)).catch(
                () => undefined
            )
            await readerHandlers["work:track-detected"]!(
                { type: "work:track-detected", url: chapterUrl, label: "Chapter 7" },
                fromPage(raw)
            ).catch(() => undefined)
            const rows = await db.manga.toArray()
            const underSite = rows.filter(row => row.sourceId === HOST)
            const detected = rows.filter(row => row.sourceId.startsWith("detected:"))
            expect(underSite.length + detected.length).toBeGreaterThan(0)
        })
    }

    it("a page turn on the twin gets the site's own panel", async () => {
        await addUserSite(match)
        expect(await injectPanelForTab(7, `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef/2`)).toBe(true)
        expect(
            await injectPanelForTab(7, `https://www.${HOST}/manga/demo-title/chapter/0123456789abcdef/2`, "detected")
        ).toBe(false)
    })
})
