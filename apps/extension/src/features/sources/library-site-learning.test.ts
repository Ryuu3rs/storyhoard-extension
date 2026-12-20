import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Sites turned on from titles that arrived by account sync, which name only their series pages: the series pattern
// read from one title has to recognise every title of the site, and a chapter page of any of them has to teach the
// site its chapter address.

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: vi.fn(async () => undefined)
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
    }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

const { librarySiteProfile, saveLibrarySiteProfile } = await import("./library-site")
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const base = { normalizedTitle: "x", authors: [], status: "unknown" as const, addedAt: 1 }

// A title as an account pull writes it: the series page is both its source and its series address.
function pulled(id: string, sourceId: string, mangaUrl: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        ...base,
        id,
        title: id,
        sourceId,
        sourceUrl: mangaUrl,
        mangaUrl,
        updatedAt: 1,
        ...extra
    } as LibraryManga
}

const D_HOST = "reader-d.example"
const D_ID = "seed-d"

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(D_ID)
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
})

describe("a site whose series addresses carry a per-series id before the slug", () => {
    async function turnedOnFromSyncedTitles(): Promise<void> {
        await db.manga.bulkPut([
            pulled("d1", D_ID, `https://${D_HOST}/series/111/alpha-tale`, { updatedAt: 9 }),
            pulled("d2", D_ID, `https://${D_HOST}/series/222/beta-tale`, { updatedAt: 4 })
        ])
        const profile = (await librarySiteProfile(D_ID))!
        await saveLibrarySiteProfile(profile)
        await resyncStoredArchProfiles()
    }

    it("recognises and learns chapter pages of every synced title, not only the one the row was read from", async () => {
        await turnedOnFromSyncedTitles()

        const otherSeries = `https://${D_HOST}/series/222/beta-tale`
        const otherChapter = `${otherSeries}/chapter-3`
        await handleTabUpdated(7, { url: otherChapter }, { url: otherChapter })

        expect(findSource(new URL(otherChapter))?.match(new URL(otherChapter))).toBe("chapter")
        expect(findSource(new URL(otherSeries))?.match(new URL(otherSeries))).toBe("manga")
        expect(findSource(new URL(otherChapter))?.parseMangaUrl?.(new URL(otherChapter))).toEqual({
            sourceMangaId: "beta-tale",
            mangaUrl: otherSeries
        })
    })

    it("builds no series template that would give every title the first title's id", async () => {
        await db.manga.put(pulled("d1", D_ID, `https://${D_HOST}/series/111/alpha-tale`))
        const profile = (await librarySiteProfile(D_ID))!
        expect(profile.series.urlTemplate).toBeUndefined()
        expect(profile.match.manga).not.toContain("111")
    })

    it.each([
        "/",
        "/series",
        "/series/",
        "/series/111",
        "/search",
        "/series/page/2",
        "/series/1234567890123/alpha-tale",
        "/series/111/alpha-tale/9f8e7d6c5b4a39281706f5e4d3c2b1a0",
        "/read/9f8e7d6c5b4a39281706f5e4d3c2b1a0"
    ])("never reads %s as a series page", async pathname => {
        await db.manga.put(pulled("d1", D_ID, `https://${D_HOST}/series/111/alpha-tale`))
        const profile = (await librarySiteProfile(D_ID))!
        expect(new RegExp(profile.match.manga).test(pathname)).toBe(false)
    })

    it("keeps a series address with nothing but ids in front of the slug literal", async () => {
        await db.manga.put(pulled("d1", D_ID, `https://${D_HOST}/111/alpha-tale`))
        const profile = (await librarySiteProfile(D_ID))!
        expect(new RegExp(profile.match.manga).test("/111/alpha-tale")).toBe(true)
        expect(new RegExp(profile.match.manga).test("/2024/archive")).toBe(false)
        expect(profile.series.urlTemplate).toBe("/111/{slug}")
    })
})

describe("a site whose chapter pages sit beside its series pages", () => {
    const E_HOST = "reader-e.example"
    const E_ID = "seed-e"

    // The row the fix-it page writes for a site whose titles name only series pages: no chapter address at all.
    async function turnedOn(): Promise<void> {
        const parsed = parseProfile({
            profileFormat: 2,
            id: E_ID,
            name: E_HOST,
            engine: "generic",
            origin: `https://${E_HOST}`,
            domains: [E_HOST],
            languages: ["en"],
            capabilities: ["manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${E_HOST}/*`],
            match: { manga: "^/manga/([^/]+)/?$" },
            series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        await putArchProfile(E_ID, parsed.profile, "seed")
        await resyncStoredArchProfiles()
    }

    beforeEach(() => {
        sourceRegistry.unregister(E_ID)
    })

    it("learns /manga/<slug>-chapter-<n> from a title in the library", async () => {
        await db.manga.put(pulled("e1", E_ID, `https://${E_HOST}/manga/demo-title`))
        await turnedOn()

        const chapter = `https://${E_HOST}/manga/demo-title-chapter-5`
        await handleTabUpdated(7, { url: chapter }, { url: chapter })

        expect(findSource(new URL(chapter))?.match(new URL(chapter))).toBe("chapter")
        expect(findSource(new URL(chapter))?.match(new URL(`https://${E_HOST}/manga/demo-title`))).toBe("manga")
    })

    it("learns nothing from the series page of a library title whose name ends in a chapter word", async () => {
        await db.manga.bulkPut([
            pulled("e1", E_ID, `https://${E_HOST}/manga/demo-title`),
            pulled("e2", E_ID, `https://${E_HOST}/manga/demo-title-episode-2`)
        ])
        await turnedOn()

        const series = `https://${E_HOST}/manga/demo-title-episode-2`
        await handleTabUpdated(7, { url: series }, { url: series })

        expect(findSource(new URL(series))?.match(new URL(series))).toBe("manga")
        expect((await db.archProfiles.get(E_ID))?.learnedChapters).toBeUndefined()
    })

    it("learns nothing from a page whose slug names no title in the library", async () => {
        await db.manga.put(pulled("e1", E_ID, `https://${E_HOST}/manga/demo-title`))
        await turnedOn()

        const other = `https://${E_HOST}/manga/unknown-title-chapter-5`
        await handleTabUpdated(7, { url: other }, { url: other })

        expect(findSource(new URL(other))?.match(new URL(other))).toBe("manga")
    })
})

describe("a chapter address that arrived on a row from another device", () => {
    const F_HOST = "reader-f.example"
    const F_ID = "seed-f"

    beforeEach(() => {
        sourceRegistry.unregister(F_ID)
    })

    it.each([
        ["claims the series pages", "^/manga/([^/]+)/?([0-9]*)/?$"],
        ["claims every page", "^/([^/]*)(.*)$"]
    ])("is never registered when it %s", async (_why, chapter) => {
        const parsed = parseProfile({
            profileFormat: 2,
            id: F_ID,
            name: F_HOST,
            engine: "generic",
            origin: `https://${F_HOST}`,
            domains: [F_HOST],
            languages: ["en"],
            capabilities: ["manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${F_HOST}/*`],
            match: { manga: "^/manga/([^/]+)/?$", chapter },
            series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        await putArchProfile(F_ID, parsed.profile, "seed", [chapter!])
        await resyncStoredArchProfiles()

        const series = new URL(`https://${F_HOST}/manga/demo-title`)
        const chapterPage = new URL(`https://${F_HOST}/manga/demo-title/chapter-3`)
        expect(findSource(series)?.match(series)).toBe("manga")
        expect(findSource(chapterPage)?.match(chapterPage)).not.toBe("chapter")
    })
})

describe("a site whose chapter addresses carry only the chapter's own id", () => {
    const G_HOST = "id-chapter-demo.example"
    const G_ID = "seed-g"
    const ULID = "[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}"

    beforeEach(() => {
        sourceRegistry.unregister(G_ID)
    })

    it("keeps its written chapter address, whose series comes from the page", async () => {
        const parsed = parseProfile({
            profileFormat: 2,
            id: G_ID,
            name: "Id Chapter Demo",
            engine: "generic",
            origin: `https://${G_HOST}`,
            domains: [G_HOST],
            languages: ["en"],
            capabilities: ["manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${G_HOST}/*`],
            match: { manga: `^/series/(${ULID})(?:/[^/]*)?/?$`, chapter: `^/chapters/${ULID}(?:/.*)?$` },
            series: { urlTemplate: "/series/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        await putArchProfile(G_ID, parsed.profile, "seed")
        await resyncStoredArchProfiles()

        const chapter = new URL(`https://${G_HOST}/chapters/01HV3K9MXNP2Q4R6S8T0V2W4Z2`)
        const series = new URL(`https://${G_HOST}/series/01HV3K9MXNP2Q4R6S8T0V2W4Y6/demo-series`)
        expect(findSource(chapter)?.match(chapter)).toBe("chapter")
        expect(findSource(series)?.match(series)).toBe("manga")
    })
})
