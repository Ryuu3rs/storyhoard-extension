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

// A site that puts a short code in front of some series names: a code never files a chapter under another title
// or moves a title's address.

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
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const A_HOST = "www.reader-a.example"
const B_HOST = "reader-b.example"
const A_ID = "seed-a"
const B_ID = "seed-b"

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

const coded = (slug: string, n: number) => `https://${A_HOST}/reader/en/${slug}-chapter-${n}-eng-li/`
const track = async (url: string) =>
    (await readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPopup)) as {
        supported: boolean
        tracked?: boolean
        mangaId?: string
    }
async function learned(titles: LibraryManga[]): Promise<void> {
    await db.manga.bulkPut([
        pulled("a1", A_ID, `https://${A_HOST}/manga/solo-demo-tower/`, { updatedAt: 5 }),
        ...titles
    ])
    await turnedOn(A_ID, A_HOST)
    await handleTabUpdated(7, { url: coded("solo-demo-tower", 157) }, { url: coded("solo-demo-tower", 157) })
}

describe("a series name with a short code in front", () => {
    it("never files a chapter of a series whose name starts with a level tag under the plain series", async () => {
        await learned([pulled("a5", A_ID, `https://${A_HOST}/manga/hero-demo-returns/`)])

        const linkBefore = await db.sourceLinks.get("a5")
        const result = await track(coded("lv99-hero-demo-returns", 1))

        const a5 = (await db.manga.get("a5"))!
        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(result.mangaId).not.toBe("a5")
        expect(a5.mangaUrl).toBe(`https://${A_HOST}/manga/hero-demo-returns/`)
        expect(a5.sourceMangaId).toBeUndefined()
        expect(await db.sourceLinks.get("a5")).toEqual(linkBefore)
    })

    it("keeps a coded title's address when another code with the same rest is visited", async () => {
        await learned([pulled("a6", A_ID, `https://${A_HOST}/manga/ab12-demo-title/`)])

        const seen: Array<string | undefined> = []
        for (const [slug, n] of [
            ["cd34-demo-title", 1],
            ["ab12-demo-title", 5],
            ["cd34-demo-title", 2],
            ["ab12-demo-title", 6]
        ] as const) {
            await track(coded(slug, n))
            seen.push((await db.manga.get("a6"))!.mangaUrl)
        }

        // Its own chapter may fill in the id an older row lacks, which writes the series address in the site's
        // own form (no trailing slash); it never moves the title to the other code.
        expect(seen.map(url => url?.replace(/\/$/, ""))).toEqual(
            Array(4).fill(`https://${A_HOST}/manga/ab12-demo-title`)
        )
        expect((await db.manga.get("a6"))!.sourceMangaId ?? "ab12-demo-title").toBe("ab12-demo-title")
    })

    it("never files a coded chapter under a namesake title of another site", async () => {
        await learned([])
        await db.manga.put(pulled("b9", B_ID, `https://${B_HOST}/manga/hero-demo-returns`))

        const result = await track(coded("lv99-hero-demo-returns", 1))

        expect(result.mangaId).not.toBe("b9")
    })

    it("files nothing under either of two titles that share the rest", async () => {
        await learned([
            pulled("a7", A_ID, `https://${A_HOST}/manga/demo-title/`),
            pulled("a8", A_ID, `https://${A_HOST}/manga/x10a-demo-title/`)
        ])

        const result = await track(coded("cd34-demo-title", 1))

        expect(["a7", "a8"]).not.toContain(result.mangaId)
        expect((await db.manga.get("a7"))!.mangaUrl).toBe(`https://${A_HOST}/manga/demo-title/`)
        expect((await db.manga.get("a8"))!.mangaUrl).toBe(`https://${A_HOST}/manga/x10a-demo-title/`)
    })

    it("files a coded chapter of a known title as its own title and leaves the known one untouched", async () => {
        await learned([pulled("a9", A_ID, `https://${A_HOST}/manga/quiet-demo-garden/`)])
        const result = await track(coded("7kqz-quiet-demo-garden", 12))
        const after = (await db.manga.get("a9"))!
        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(result.mangaId).not.toBe("a9")
        expect(after.mangaUrl).toBe(`https://${A_HOST}/manga/quiet-demo-garden/`)
        expect(after.sourceMangaId).toBeUndefined()
        expect(await db.manga.count()).toBe(3)
    })

    it("browsing a level-tag series never rewrites the plain title's address", async () => {
        await learned([
            pulled("a5", A_ID, `https://${A_HOST}/manga/hero-demo-returns/`, {
                lastReadChapterNumber: 40,
                lastReadChapterUrl: `https://${A_HOST}/reader/en/hero-demo-returns-chapter-40-eng-li/`
            })
        ])
        const visit = coded("lv99-hero-demo-returns", 2)
        await handleTabUpdated(8, { url: visit }, { url: visit })

        const a5 = (await db.manga.get("a5"))!
        expect({ url: a5.mangaUrl, sid: a5.sourceMangaId, titles: await db.manga.count() }).toEqual({
            url: `https://${A_HOST}/manga/hero-demo-returns/`,
            sid: undefined,
            titles: 3
        })
    })
})
