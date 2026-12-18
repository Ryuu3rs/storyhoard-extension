import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { createAdapterFromProfile, parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga, type StoredArchProfile } from "../../core/db/database"
import { putArchProfile, wouldDowngradeArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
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
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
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
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles, learnSiteChapterAddress } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const { librarySiteProfile } = await import("./library-site")

const HOST = "reader-h.example"
const ID = "seed-h"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const base = { normalizedTitle: "x", authors: [], status: "unknown" as const, addedAt: 1 }

function pulled(slug: string, updatedAt: number, extra: Partial<LibraryManga> = {}): LibraryManga {
    const mangaUrl = `https://${HOST}/manga/${slug}`
    return {
        ...base,
        id: `${ID}:manga:${slug}`,
        title: slug,
        sourceId: ID,
        sourceMangaId: slug,
        sourceUrl: mangaUrl,
        mangaUrl,
        updatedAt,
        ...extra
    } as LibraryManga
}

function seriesOnlyRow(chapter?: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: ID,
        name: HOST,
        engine: "generic",
        origin: `https://${HOST}`,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`],
        match: { manga: "^/manga/([^/]+)/?$", ...(chapter ? { chapter } : {}) },
        series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function setUp(): Promise<void> {
    await db.manga.bulkPut([pulled("demo-title", 5), pulled("other-title", 4)])
    await putArchProfile(ID, seriesOnlyRow(), "seed")
    await resyncStoredArchProfiles()
}

async function visit(url: string): Promise<void> {
    await handleTabUpdated(7, { url }, { url })
}

const isChapter = (url: string): boolean => findSource(new URL(url))?.match(new URL(url)) === "chapter"

const DEMO_4 = `https://${HOST}/manga/demo-title/chapter-4`
const DEMO_5 = `https://${HOST}/manga/demo-title/chapter-5`
const OTHER_3 = `https://${HOST}/manga/other-title/episode-3`
const OTHER_4 = `https://${HOST}/manga/other-title/episode-4`

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(ID)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    await resyncStoredArchProfiles()
    permissions.contains.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    permissions.request.mockResolvedValue(true)
    captureTabSignalsMock.mockResolvedValue(undefined)
})

const row = (profile: unknown, extra: Record<string, unknown> = {}): StoredArchProfile =>
    ({ id: ID, profile, importedAt: 1, origin: "seed" as const, ...extra }) as StoredArchProfile

const SHAPE_CHAPTER = "^/manga/([^/]+)/chapter-([0-9]+)/?$"
const SHAPE_EP = "^/manga/([^/]+)/ep-([0-9]+)/?$"
const SHAPE_ISSUE = "^/manga/([^/]+)/issue-([0-9]+)/?$"

describe("a site row arriving from a backup or another device", () => {
    it("takes a pulled seed row that gained a chapter list even when it learned fewer shapes", () => {
        const current = row(seriesOnlyRow(SHAPE_EP), {
            learnedChapter: true,
            learnedChapters: [SHAPE_CHAPTER, SHAPE_ISSUE, SHAPE_EP]
        })
        const incoming = row(seriesOnlyRow(SHAPE_EP), {
            learnedChapter: true,
            learnedChapters: [SHAPE_EP],
            derivedList: { list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/ep-(?<chapterNumber>[0-9]+))"' } }
        })
        expect(wouldDowngradeArchProfile(current, incoming)).toBe(false)
    })

    it("an older device's unflagged chapter row does not wipe learned shapes or stop learning", async () => {
        await setUp()
        await visit(DEMO_4)
        await visit(OTHER_3)
        expect(isChapter(OTHER_4)).toBe(true)
        const learned = (await db.archProfiles.get(ID))!
        const demoShape = (learned.learnedChapters as string[])[0]!
        const envelope = (await exportDatabase()) as unknown as { data: { archProfiles: StoredArchProfile[] } }
        envelope.data.archProfiles = [row(seriesOnlyRow(demoShape))]
        await importDatabase(envelope as never)
        await resyncStoredArchProfiles()
        await visit(OTHER_3)
        expect(isChapter(OTHER_4)).toBe(true)
    })

    it("a pulled row with as many but other shapes keeps the shapes this device learned", async () => {
        await setUp()
        await visit(DEMO_4)
        await visit(OTHER_3)
        const envelope = (await exportDatabase()) as unknown as { data: { archProfiles: StoredArchProfile[] } }
        envelope.data.archProfiles = [
            row(seriesOnlyRow(SHAPE_ISSUE), { learnedChapter: true, learnedChapters: [SHAPE_EP, SHAPE_ISSUE] })
        ]
        await importDatabase(envelope as never)
        await resyncStoredArchProfiles()
        expect(isChapter(DEMO_5)).toBe(true)
        expect(isChapter(OTHER_4)).toBe(true)
    })
})

describe("a site row that already holds a chapter address", () => {
    it("a site turned on by an earlier build from one chapter address still learns a second shape", async () => {
        await db.manga.bulkPut([pulled("demo-title", 5), pulled("other-title", 4)])
        await putArchProfile(ID, seriesOnlyRow("^/manga/([^/]+)/chapter-([0-9]+)/?$"), "seed")
        await resyncStoredArchProfiles()
        expect(isChapter(DEMO_5)).toBe(true)
        await visit(OTHER_3)
        expect(isChapter(OTHER_4)).toBe(true)
    })
})

describe("learned chapter shapes on read and at once", () => {
    it("a row listing thousands of shapes registers quickly", async () => {
        await setUp()
        await visit(DEMO_4)
        const current = (await db.archProfiles.get(ID))!
        const many = Array.from({ length: 3000 }, (_, i) => `^/manga/([^/]+)/c${i}x-([0-9]+)/?$`)
        await db.archProfiles.put({ ...current, learnedChapters: [...many, ...(current.learnedChapters as string[])] })
        const started = performance.now()
        await resyncStoredArchProfiles()
        const took = performance.now() - started
        expect(isChapter(DEMO_5)).toBe(true)
        expect(took).toBeLessThan(500)
    }, 60000)

    it("two pages of one shape learned at once store the shape once", async () => {
        await setUp()
        await Promise.all([learnSiteChapterAddress(new URL(DEMO_4)), learnSiteChapterAddress(new URL(DEMO_5))])
        const stored = (await db.archProfiles.get(ID))!
        expect(stored.learnedChapters).toHaveLength(1)
    })

    it("three titles of three shapes learned at once all end up recognised", async () => {
        await db.manga.bulkPut([pulled("demo-title", 5), pulled("other-title", 4), pulled("third-title", 3)])
        await putArchProfile(ID, seriesOnlyRow(), "seed")
        await resyncStoredArchProfiles()
        const third = `https://${HOST}/manga/third-title/issue-2`
        await Promise.all([
            learnSiteChapterAddress(new URL(DEMO_4)),
            learnSiteChapterAddress(new URL(OTHER_3)),
            learnSiteChapterAddress(new URL(third))
        ])
        expect(isChapter(DEMO_5)).toBe(true)
        expect(isChapter(OTHER_4)).toBe(true)
        expect(isChapter(`https://${HOST}/manga/third-title/issue-3`)).toBe(true)
    })
})

describe("a site recognised by several chapter shapes", () => {
    it("tracks a chapter of the older shape under its own known title", async () => {
        await setUp()
        await visit(DEMO_4)
        await visit(OTHER_3)
        const result = (await readerHandlers["chapter:track"]!({ type: "chapter:track", url: DEMO_5 }, fromPopup)) as {
            supported: boolean
            mangaId?: string
        }
        expect(result).toMatchObject({ supported: true })
        expect(result.mangaId).toBe(`${ID}:manga:demo-title`)
        const adapter = findSource(new URL(DEMO_5))!
        expect(adapter.parseMangaUrl?.(new URL(DEMO_5))?.sourceMangaId).toBe("demo-title")
    })
})

describe("overlapping registration passes", () => {
    it("a stale pass that finishes last does not put back a site's old domains", async () => {
        await setUp()
        let release: (() => void) | undefined
        const held = new Promise<void>(resolve => (release = resolve))
        let holdOnce = true
        permissions.contains.mockImplementation(async (arg: { origins?: string[] }) => {
            if (holdOnce && JSON.stringify(arg).includes("reader-h.example")) {
                holdOnce = false
                await held
            }
            return true
        })
        const stale = resyncStoredArchProfiles()
        await new Promise(resolve => setTimeout(resolve, 20))
        const moved = {
            ...seriesOnlyRow(),
            origin: "https://reader-h2.example",
            domains: ["reader-h2.example"],
            origins: ["https://reader-h2.example/*"]
        }
        await putArchProfile(ID, moved, "seed")
        await resyncStoredArchProfiles()
        expect(findSource(new URL("https://reader-h2.example/manga/demo-title"))?.manifest.id).toBe(ID)
        release!()
        await stale
        expect(findSource(new URL("https://reader-h2.example/manga/demo-title"))?.manifest.id).toBe(ID)
    })
})

describe("turning a site on from a read chapter", () => {
    it("a row whose read chapter ends in a fixed segment still gives the site a chapter address", async () => {
        await db.manga.bulkPut([
            pulled("demo-title", 5, { sourceUrl: `https://${HOST}/manga/demo-title/chapter-4/all` })
        ])
        const profile = (await librarySiteProfile(ID))!
        const adapter = createAdapterFromProfile(profile)
        expect(adapter.match(new URL(`https://${HOST}/manga/demo-title/chapter-5/all`))).toBe("chapter")
    })
})

describe("learning one shape after another", () => {
    it("learns three shapes one after another", async () => {
        await db.manga.bulkPut([pulled("demo-title", 5), pulled("other-title", 4), pulled("third-title", 3)])
        await putArchProfile(ID, seriesOnlyRow(), "seed")
        await resyncStoredArchProfiles()
        const third = `https://${HOST}/manga/third-title/issue-2`
        const r1 = await learnSiteChapterAddress(new URL(DEMO_4))
        const r2 = await learnSiteChapterAddress(new URL(OTHER_3))
        const r3 = await learnSiteChapterAddress(new URL(third))
        expect([r1, r2, r3]).toEqual([true, true, true])
        expect(isChapter(`https://${HOST}/manga/third-title/issue-3`)).toBe(true)
    })

    it("a moved row registers on a plain pass", async () => {
        await setUp()
        const moved = {
            ...seriesOnlyRow(),
            origin: "https://reader-h2.example",
            domains: ["reader-h2.example"],
            origins: ["https://reader-h2.example/*"]
        }
        await putArchProfile(ID, moved, "seed")
        await resyncStoredArchProfiles()
        expect(findSource(new URL("https://reader-h2.example/manga/demo-title"))?.manifest.id).toBe(ID)
    })
})
