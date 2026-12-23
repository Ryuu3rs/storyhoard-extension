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

// Learning a site's chapter address while other visits, tracking and registration passes run at the same time.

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
const { resyncStoredArchProfiles, registerStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const B_HOST = "reader-b.example"
const B_ID = "seed-b"
const LONG_SLUG =
    "i-am-an-overworked-demo-clerk-but-after-being-hugged-by-a-demo-dragon-i-started-streaming-my-pet-life-with-a-tiny-dragon-and-demo-monsters-on-a-demo-farm"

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

describe("learning a site's chapter address across visits and passes", () => {
    it("a first visit to a deeper page of a chapter still lets the site's other chapters be recognised", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        const deep = `https://${B_HOST}/chapter/other-demo-title/chapter-7/2`

        await handleTabUpdated(7, { url: deep }, { url: deep })
        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: B_CHAPTER }, fromPopup)

        expect((await db.archProfiles.get(B_ID))!.profile).toMatchObject({ match: { manga: "^/manga/([^/]+)/?$" } })
        expect(result).toMatchObject({ supported: true, tracked: true })
    })

    it("a chapter tracked after learning is filed under the title already in the library", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const result = (await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/chapter/other-demo-title/chapter-8` },
            fromPopup
        )) as { supported: boolean; tracked?: boolean; mangaId?: string; created?: boolean }

        expect(result).toMatchObject({ supported: true, tracked: true, created: false })
        expect(result.mangaId).toBe("b2")
        expect(await db.manga.count()).toBe(2)
        expect((await db.manga.get("b2"))?.lastReadChapterNumber).toBe(8)
    })

    it("two tabs on two different chapters of the site learning at once both track", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const [one, two] = await Promise.all([
            readerHandlers["chapter:track"]!(
                { type: "chapter:track", url: `https://${B_HOST}/chapter/other-demo-title/chapter-8` },
                fromPopup
            ),
            readerHandlers["chapter:track"]!({ type: "chapter:track", url: B_CHAPTER }, fromPopup)
        ])

        expect(one).toMatchObject({ supported: true })
        expect(two).toMatchObject({ supported: true })
    })

    it("tab-updated, page:current and detectSource on the same visit learn once and all see the chapter", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        tabs.query.mockResolvedValue([{ id: 7, url: B_CHAPTER }])
        tabs.get.mockResolvedValue({ id: 7, url: B_CHAPTER })
        const puts = vi.spyOn(db.archProfiles, "put")

        const [, page, detected] = await Promise.all([
            handleTabUpdated(7, { url: B_CHAPTER }, { url: B_CHAPTER }),
            readerHandlers["page:current"]!({ type: "page:current" }, fromPopup),
            detectSource({ url: B_CHAPTER, tabId: 7 })
        ])

        expect(page).toMatchObject({ supported: true, pageType: "chapter" })
        expect(detected).toMatchObject({ status: "found", upgrade: true })
        expect(puts).toHaveBeenCalledTimes(1)
        puts.mockRestore()
    })

    it("a registration pass running while a visit learns does not put back the profile without the chapter address", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        let release: (() => void) | undefined
        const held = new Promise<void>(resolve => (release = resolve))
        permissions.contains.mockImplementationOnce(async () => {
            await held
            return true
        })

        const pass = registerStoredArchProfiles({ onlyUnresolved: true })
        await new Promise(resolve => setTimeout(resolve, 20))
        const first = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: B_CHAPTER }, fromPopup)
        release!()
        await pass
        const later = await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/chapter/other-demo-title/chapter-8` },
            fromPopup
        )

        expect(first).toMatchObject({ supported: true })
        expect(later).toMatchObject({ supported: true })
    })

    it("the visit that teaches the address is itself recorded on the title already in the library", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        const visit = `https://${B_HOST}/chapter/other-demo-title/chapter-8`

        await handleTabUpdated(7, { url: visit }, { url: visit })

        await vi.waitFor(async () => expect((await db.manga.get("b2"))?.lastReadChapterNumber).toBe(8), {
            timeout: 3000
        })
        expect(await db.manga.count()).toBe(2)
    })
})
