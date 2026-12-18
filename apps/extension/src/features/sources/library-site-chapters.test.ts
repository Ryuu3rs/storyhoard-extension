import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { createAdapterFromProfile, parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// An install whose titles arrived by account sync holds only their series addresses. Turning such a site on from
// the fix-it page wrote a recognition-only row with no chapter address in it, so no chapter page of the site was
// ever recognised: the popup offered to add the site again and "Add chapter by URL" refused every chapter.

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
const { detectSource } = await import("./add-source-handlers")
const { librarySiteProfile, saveLibrarySiteProfile } = await import("./library-site")
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const A_HOST = "www.reader-a.example"
const B_HOST = "reader-b.example"
const A_ID = "seed-a"
const B_ID = "seed-b"
const LONG_SLUG =
    "i-am-an-overworked-demo-clerk-but-after-being-hugged-by-a-demo-dragon-i-started-streaming-my-pet-life-with-a-tiny-dragon-and-demo-monsters-on-a-demo-farm"

const A_CHAPTER = `https://${A_HOST}/reader/en/3xve-national-demo-farm-chapter-23-eng-li/`
const B_CHAPTER = `https://${B_HOST}/chapter/${LONG_SLUG}/chapter-19.1`

const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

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

async function siteA(): Promise<void> {
    await db.manga.bulkPut([
        pulled("a1", A_ID, `https://${A_HOST}/manga/solo-demo-tower/`, {
            updatedAt: 5,
            lastReadChapterNumber: 156,
            lastReadChapterUrl: `https://${A_HOST}/reader/en/solo-demo-tower-chapter-156-eng-li/`
        }),
        pulled("a2", A_ID, `https://${A_HOST}/manga/3xve-national-demo-farm/`, { updatedAt: 9 })
    ])
}

async function siteB(): Promise<void> {
    await db.manga.bulkPut([
        pulled("b1", B_ID, `https://${B_HOST}/manga/${LONG_SLUG}`, { updatedAt: 9 }),
        pulled("b2", B_ID, `https://${B_HOST}/manga/other-demo-title`, {
            updatedAt: 4,
            lastReadChapterNumber: 7,
            lastReadChapterUrl: `https://${B_HOST}/chapter/other-demo-title/chapter-7`
        })
    ])
}

// The row the fix-it page wrote for a site whose titles name only series pages: no chapter address at all.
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

async function turnedOn(id: string, host: string): Promise<void> {
    await putArchProfile(id, seriesOnlyRow(id, host), "seed")
    await resyncStoredArchProfiles()
}

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(A_ID)
    sourceRegistry.unregister(B_ID)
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

describe("the profile the fix-it page derives for a site whose titles were pulled by sync", () => {
    it("recognises a flat chapter address with a prefix before the title and a language suffix", async () => {
        await siteA()
        const profile = (await librarySiteProfile(A_ID))!
        const adapter = createAdapterFromProfile(profile)
        expect(adapter.match(new URL(A_CHAPTER))).toBe("chapter")
        expect(adapter.parseMangaUrl?.(new URL(A_CHAPTER))?.sourceMangaId).toBe("3xve-national-demo-farm")
        expect(adapter.match(new URL(`https://${A_HOST}/manga/solo-demo-tower/`))).toBe("manga")
    })

    it("recognises a decimal chapter under a very long title", async () => {
        await siteB()
        const profile = (await librarySiteProfile(B_ID))!
        const adapter = createAdapterFromProfile(profile)
        expect(adapter.match(new URL(B_CHAPTER))).toBe("chapter")
        expect(adapter.parseMangaUrl?.(new URL(B_CHAPTER))).toEqual({
            sourceMangaId: LONG_SLUG,
            mangaUrl: `https://${B_HOST}/manga/${LONG_SLUG}`
        })
    })
})

describe("a site turned on before its chapter addresses were known", () => {
    it("tracks a decimal chapter pasted into Add chapter by URL under the existing source", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const result = (await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: B_CHAPTER },
            fromPopup
        )) as {
            supported: boolean
            tracked?: boolean
            mangaId?: string
        }

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect((await db.manga.get(result.mangaId!))?.sourceId).toBe(B_ID)
        expect(findSource(new URL(B_CHAPTER))?.manifest.id).toBe(B_ID)
    })

    it("tracks a flat chapter address with a prefix and a suffix", async () => {
        await siteA()
        await turnedOn(A_ID, A_HOST)

        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: A_CHAPTER }, fromPopup)

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(findSource(new URL(A_CHAPTER))?.match(new URL(A_CHAPTER))).toBe("chapter")
    })

    it("shows the popup the site as already known, never as a site to add", async () => {
        await siteA()
        await turnedOn(A_ID, A_HOST)
        tabs.get.mockResolvedValue({ id: 7, url: A_CHAPTER })
        tabs.query.mockResolvedValue([{ id: 7, url: A_CHAPTER }])
        // The site's chapter page links its series page and home, and lists its chapters in a dropdown, so its
        // links back no chapter list.
        captureTabSignalsMock.mockResolvedValue({
            url: A_CHAPTER,
            links: [
                { href: "/manga/3xve-national-demo-farm/", text: "National Demo Farm" },
                { href: "/", text: "Home" }
            ],
            images: [],
            largeImages: 5,
            readerContainer: true
        })

        const detected = await detectSource({ url: A_CHAPTER, tabId: 7 })
        const page = await readerHandlers["page:current"]!({ type: "page:current" }, fromPopup)

        expect(detected).toMatchObject({ status: "known" })
        expect(page).toMatchObject({ supported: true, pageType: "chapter" })
    })

    it("learns the chapter address from a visit, so the page is tracked on its own", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        await handleTabUpdated(7, { url: B_CHAPTER }, { url: B_CHAPTER })

        expect(findSource(new URL(B_CHAPTER))?.match(new URL(B_CHAPTER))).toBe("chapter")
        const stored = (await db.archProfiles.get(B_ID))!
        expect(stored.origin).toBe("seed")
        expect((stored.profile as SiteProfile).domains).toEqual([B_HOST])
    })

    it("learns nothing from the site's series page", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        const before = (await db.archProfiles.get(B_ID))!.profile

        await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/manga/${LONG_SLUG}` },
            fromPopup
        )

        expect((await db.archProfiles.get(B_ID))!.profile).toEqual(before)
    })

    it("says a series page is a series page, and leaves other refusals unlabelled", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const series = await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/manga/${LONG_SLUG}` },
            fromPopup
        )
        const other = await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/search?q=demo` },
            fromPopup
        )

        expect(series).toEqual({ supported: false, seriesPage: true })
        expect(other).toEqual({ supported: false })
    })
})

describe("a site already turned on with a chapter address", () => {
    it("is written with that address once and keeps it", async () => {
        await siteB()
        const derived = (await librarySiteProfile(B_ID))!
        await saveLibrarySiteProfile(derived)
        await resyncStoredArchProfiles()

        expect(findSource(new URL(B_CHAPTER))?.match(new URL(B_CHAPTER))).toBe("chapter")
    })
})
