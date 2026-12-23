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
import { skipPauses } from "../../test-support/skip-pauses"

// An address change nothing recognises waits 1.2 s for the page to settle before anything is offered.
skipPauses(2000)

// A recognition-only site with no chapter address learns one from a visited page. An address alone proves
// nothing: a paged title list, a comments page or a second page of a chapter must never become the site's
// chapter address, file a title, or keep a real chapter from being recognised later.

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
    }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

// Imported first: imported after library-site, add-source-handlers bound the unmocked capture.
await import("./add-source-handlers")
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const C_HOST = "reader-c.example"
const C_ID = "seed-c"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

function seriesOnlyRow(id: string, host: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: host.replace(/^www\./, ""),
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match: { manga: "^/manga/([^/]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function turnedOn(): Promise<void> {
    await db.manga.put({
        normalizedTitle: "x",
        authors: [],
        status: "unknown",
        addedAt: 1,
        id: "c1",
        title: "c1",
        sourceId: C_ID,
        sourceUrl: `https://${C_HOST}/manga/demo-title`,
        mangaUrl: `https://${C_HOST}/manga/demo-title`,
        updatedAt: 1
    } as LibraryManga)
    await putArchProfile(C_ID, seriesOnlyRow(C_ID, C_HOST), "seed")
    await resyncStoredArchProfiles()
}

const visit = (url: string) => handleTabUpdated(7, { url }, { url })
const pageType = (url: string) => findSource(new URL(url))?.match(new URL(url))
const REAL_CHAPTER = `https://${C_HOST}/manga/demo-title/chapter-5`

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(C_ID)
    await Promise.all([db.archProfiles.clear(), db.manga.clear(), db.chapters.clear(), db.progress.clear()])
    await resyncStoredArchProfiles()
    permissions.contains.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    permissions.request.mockResolvedValue(true)
    captureTabSignalsMock.mockResolvedValue(undefined)
})

describe("learning a site's chapter address from a page that is not a chapter", () => {
    it("a visit to the site's title-list pagination does not become its chapter address", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        expect(pageType(`https://${C_HOST}/manga/page/3/`)).not.toBe("chapter")
    })

    it("after browsing the title list first, the site's real chapter pages are still recognised", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        const tracked = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: REAL_CHAPTER }, fromPopup)
        expect(tracked).toMatchObject({ supported: true })
    })

    it("a chapter's comments page does not pin the chapter address to comment pages", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/chapter-4/comments`)
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
    })

    it("a title's own paged chapter list does not pin the chapter address to one title", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/page/2`)
        expect(pageType(`https://${C_HOST}/manga/demo-title/page/3`)).not.toBe("chapter")
        await visit(REAL_CHAPTER)
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
    })

    it("a deeper page of a chapter teaches nothing", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://${C_HOST}/manga/demo-title/chapter-4/2`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("a chapter address naming no title in the library teaches nothing", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://${C_HOST}/manga/unknown-title/chapter-5`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })
})

describe("replacing a learned chapter address", () => {
    it("a chapter page of a known title that the learned address misses replaces it", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/episode-3`)
        expect(pageType(REAL_CHAPTER)).not.toBe("chapter")
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
        expect((await db.archProfiles.get(C_ID))!.learnedChapter).toBe(true)
    })

    it("a chapter address the site was saved with stays beside a newly learned one", async () => {
        await db.manga.put({
            normalizedTitle: "x",
            authors: [],
            status: "unknown",
            addedAt: 1,
            id: "c1",
            title: "c1",
            sourceId: C_ID,
            sourceUrl: `https://${C_HOST}/manga/demo-title`,
            mangaUrl: `https://${C_HOST}/manga/demo-title`,
            updatedAt: 1
        } as LibraryManga)
        const saved = parseProfile({
            ...seriesOnlyRow(C_ID, C_HOST),
            match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/episode-([0-9]+)/?$" }
        })
        if (!saved.ok) throw new Error(saved.error)
        await putArchProfile(C_ID, saved.profile, "seed")
        await resyncStoredArchProfiles()
        await visit(REAL_CHAPTER)
        const stored = (await db.archProfiles.get(C_ID))!
        expect(stored.learnedChapters).toHaveLength(2)
        expect((stored.learnedChapters as string[])[0]).toBe(saved.profile.match.chapter)
    })
})

describe("filing while learning", () => {
    it("browsing the site's title list never files a title in the library", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        await visit(`https://${C_HOST}/manga/page/3/`)
        await new Promise(resolve => setTimeout(resolve, 500))
        const rows = await db.manga.toArray()
        expect(rows.map(row => row.mangaUrl)).toEqual([`https://${C_HOST}/manga/demo-title`])
    })
})

describe("learning on a switched-off site", () => {
    it("a site whose access was taken back learns nothing from a visit", async () => {
        await turnedOn()
        permissions.contains.mockResolvedValue(false)
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(REAL_CHAPTER)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })
})

describe("learning from a real chapter", () => {
    it("the real chapter alone is learned and recognised", async () => {
        await turnedOn()
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
    })
})

describe("what learning never changes", () => {
    it("a user-made row never learns", async () => {
        await putArchProfile(C_ID, seriesOnlyRow(C_ID, C_HOST), "user")
        await resyncStoredArchProfiles()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(REAL_CHAPTER)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("a subdomain, lookalike or other host never teaches the row", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://cdn.${C_HOST}/manga/demo-title/chapter-5`)
        await visit(`https://${C_HOST}.evil.example/manga/demo-title/chapter-5`)
        await visit(`https://reader-c-example.test/manga/demo-title/chapter-5`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("learning never widens domains or origins", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile as SiteProfile
        await visit(REAL_CHAPTER)
        const after = (await db.archProfiles.get(C_ID))!.profile as SiteProfile
        expect(after.domains).toEqual(before.domains)
        expect(after.origins).toEqual(before.origins)
        expect(after.match.manga).toEqual(before.match.manga)
    })
})
