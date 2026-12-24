import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { createAdapterFromProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Turning a site on from library rows: the chapter address a title was read at gives the site its chapter pages.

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
const { librarySiteProfile } = await import("./library-site")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const B_HOST = "reader-b.example"
const B_ID = "seed-b"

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

// A title tracked from a chapter page whose address ends in a word that still shows the chapter turns its site on
// with chapter pages; one ending in a page number or a page about the chapter does not.
const turnedOnFrom = async (word: string) => {
    const chapterUrl = `https://${B_HOST}/manga/demo-title/chapter-4/${word}`
    await db.manga.bulkPut([
        pulled("v1", B_ID, `https://${B_HOST}/manga/demo-title`, { sourceUrl: chapterUrl, updatedAt: 9 })
    ])
    return (await librarySiteProfile(B_ID))!
}

describe("turning a site on from a chapter address that ends in a word", () => {
    it.each(["viewer", "english", "en-us", "EN", "pt-br", "webtoon", "vertical", "reader", "ja", "zh-hans", "all"])(
        "turns the site on with chapter pages for /chapter-4/%s",
        async word => {
            const profile = await turnedOnFrom(word)
            expect(profile.match.chapter).toBeDefined()
            const adapter = createAdapterFromProfile(profile)
            expect(adapter.match(new URL(`https://${B_HOST}/manga/other-title/chapter-9/${word}`))).toBe("chapter")
        }
    )

    it("turns the site on with chapter pages for the first page of a chapter, and not for its second", async () => {
        const adapter = createAdapterFromProfile(await turnedOnFrom("1"))
        const kindOf = (page: number) => adapter.match(new URL(`https://${B_HOST}/manga/other-title/chapter-9/${page}`))
        expect(kindOf(1)).toBe("chapter")
        expect(kindOf(2)).toBe("none")
    })

    it.each(["download", "report", "print", "share", "comments", "discuss", "replies", "dl", "2", "raw/1"])(
        "turns the site on without chapter pages for /chapter-4/%s",
        async word => {
            expect((await turnedOnFrom(word)).match.chapter).toBeUndefined()
        }
    )
})
