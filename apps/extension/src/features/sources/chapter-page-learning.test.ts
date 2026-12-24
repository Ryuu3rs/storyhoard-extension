import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga, type StoredArchProfile } from "../../core/db/database"
import { isSoundChapterShape, putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { skipPauses } from "../../test-support/skip-pauses"

// An address change nothing recognises waits 1.2 s for the page to settle before anything is offered.
skipPauses(2000)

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

const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const base = { normalizedTitle: "x", authors: [], status: "unknown" as const, addedAt: 1 }
function pulled(id: string, sourceId: string, mangaUrl: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return { ...base, id, title: id, sourceId, sourceUrl: mangaUrl, mangaUrl, updatedAt: 1, ...extra } as LibraryManga
}

function recognition(id: string, host: string, match: Record<string, string>, series: Record<string, string>) {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: host,
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match,
        series: { titlePattern: 'property="og:title" content="(?<title>[^"]+)"', ...series }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

const IDS = ["seed-r1", "seed-r2", "seed-r3", "seed-r4"]
beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const id of IDS) sourceRegistry.unregister(id)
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

const HOST = "reader-r1.example"
const ID = "seed-r1"
async function turnOn(match: Record<string, string>, series: Record<string, string>, learned?: string[]) {
    await putArchProfile(ID, recognition(ID, HOST, match, series), "seed", learned)
    await resyncStoredArchProfiles()
}

describe("learning from pages beside the series pages", () => {
    it("a series page of another series whose slug starts with a library title's slug teaches nothing", async () => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}/manga/demo-chapter-2`
        await handleTabUpdated(7, { url: page }, { url: page })
        expect((await db.archProfiles.get(ID))?.learnedChapters).toBeUndefined()
        expect(findSource(new URL(page))?.match(new URL(page))).toBe("manga")
    })

    it("a chapter of a not-in-library series (slug extends a library slug) teaches nothing", async () => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}/manga/demo-title-chapter-2`
        await handleTabUpdated(7, { url: page }, { url: page })
        expect((await db.archProfiles.get(ID))?.learnedChapters).toBeUndefined()
    })

    // Wanted, not built: a chapter beside the series pages is learned once learning is confirmed.
    it.fails("after learning, a library title whose slug ends in a chapter word keeps its series page", async () => {
        await db.manga.bulkPut([
            pulled("d1", ID, `https://${HOST}/manga/demo-title`),
            pulled("d2", ID, `https://${HOST}/manga/other-chapter-3`)
        ])
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const chapter = `https://${HOST}/manga/demo-title-chapter-5`
        await handleTabUpdated(7, { url: chapter }, { url: chapter })
        expect(findSource(new URL(chapter))?.match(new URL(chapter))).toBe("chapter")
        const series = new URL(`https://${HOST}/manga/other-chapter-3`)
        expect(findSource(series)?.match(series)).toBe("manga")
    })

    it("a titled chapter beside a comments page: chapter-4-comments.html not learned", async () => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo-title`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}/manga/demo-title/chapter-4-comments.html`
        await handleTabUpdated(7, { url: page }, { url: page })
        expect((await db.archProfiles.get(ID))?.learnedChapters).toBeUndefined()
    })

    it("learned from a titled chapter, the comments page of chapter 4 is not a chapter page", async () => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo-title`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}/manga/demo-title/chapter-4-the-big-fight`
        await handleTabUpdated(7, { url: page }, { url: page })
        expect(findSource(new URL(page))?.match(new URL(page))).toBe("chapter")
        const comments = new URL(`https://${HOST}/manga/demo-title/chapter-4-comments`)
        expect(findSource(comments)?.match(comments)).not.toBe("chapter")
    })
})

describe("a chapter shape that claims series pages", () => {
    const row: StoredArchProfile = {
        id: ID,
        origin: "seed",
        importedAt: 1,
        profile: recognition(ID, HOST, { manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
    }
    it.each([
        ["every series slug of 11+ chars", "^/manga/([^/]{11,})/?$"],
        ["every series slug of three words", "^/manga/([^/]+-[^/]+)-([^/]+)/?$"],
        ["every series slug with a digit and letters", "^/manga/([a-z]+-[a-z]+-[a-z0-9]+)/?$"],
        ["every series slug starting with b-z", "^/manga/([b-z][^/]*)/?$"],
        ["series page with a query-like suffix", "^/manga/([^/]+)/?(?:index)?$"]
    ])("rejects a shape that claims %s", (_why, shape) => {
        expect(isSoundChapterShape(shape!, row)).toBe(false)
    })
    it("stays cheap with a huge counted repeat in a pulled row's series pattern", () => {
        const big: StoredArchProfile = {
            ...row,
            profile: { ...(row.profile as object), match: { manga: "^/manga/([^/]{30000000})/?$" } }
        }
        const t = cpuMs()
        isSoundChapterShape("^/manga/([^/]+)/chapter-([0-9]+)/?$", big)
        expect(cpuMs() - t).toBeLessThan(500)
    })
})

describe("the cost of the chapter shape check", () => {
    it("stays cheap over a thousand checks", () => {
        const row: StoredArchProfile = {
            id: ID,
            origin: "seed",
            importedAt: 1,
            profile: recognition(ID, HOST, { manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        }
        const t = cpuMs()
        for (let i = 0; i < 1000; i++) isSoundChapterShape("^/manga/([^/]+)/chapter-([0-9]+)/?$", row)
        expect(cpuMs() - t).toBeLessThan(2000)
    })
})

describe("a series page whose slug starts with a library title's slug", () => {
    it("visiting another series' page never records progress on the library title", async () => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}/manga/demo-chapter-2`
        await handleTabUpdated(7, { url: page }, { url: page })
        await handleTabUpdated(8, { url: page }, { url: page })
        await new Promise(r => setTimeout(r, 200))
        const progress = await db.progress.toArray()
        const history = await db.historyEvents.toArray()
        expect(progress.filter(p => JSON.stringify(p).includes("d1"))).toEqual([])
        expect(history).toEqual([])
    })
})

describe("a site whose every chapter address ends in a first-page marker", () => {
    it.each([
        "/manga/demo-title/chapter-12",
        "/manga/demo-title/chapter-12-page-1",
        "/manga/demo-title/chapter-12-p1",
        "/manga/demo-title/chapter-12-Page-1"
    ])("learns the chapter address from %s", async path => {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo-title`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        const page = `https://${HOST}${path}`
        await handleTabUpdated(7, { url: page }, { url: page })
        const sibling = new URL(`https://${HOST}${path.replace("demo-title", "other-title").replace("12", "13")}`)
        expect(findSource(sibling)?.match(sibling)).toBe("chapter")
    })
})

describe("a site that mixes first-page markers and plain chapter addresses", { timeout: 60000 }, () => {
    async function visit(path: string) {
        const page = `https://${HOST}${path}`
        await handleTabUpdated(7, { url: page }, { url: page })
    }
    const isChapter = (path: string) => {
        const url = new URL(`https://${HOST}${path}`)
        return findSource(url)?.match(url)
    }
    async function library() {
        await db.manga.put(pulled("d1", ID, `https://${HOST}/manga/demo-title`))
        await turnOn({ manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
    }

    it("recognises both kinds after visiting one of each", async () => {
        await library()
        await visit("/manga/demo-title/chapter-12-page-1")
        await visit("/manga/demo-title/chapter-13")
        expect(isChapter("/manga/other-title/chapter-20-page-1")).toBe("chapter")
        expect(isChapter("/manga/other-title/chapter-21")).toBe("chapter")
        expect(isChapter("/manga/other-title/chapter-21-page-2")).not.toBe("chapter")
        expect(isChapter("/manga/other-title/chapter-21-p2")).not.toBe("chapter")
    })

    it("recognises both kinds after the plain address first", async () => {
        await library()
        await visit("/manga/demo-title/chapter-13")
        await visit("/manga/demo-title/chapter-12-page-1")
        expect(isChapter("/manga/other-title/chapter-20-page-1")).toBe("chapter")
        expect(isChapter("/manga/other-title/chapter-21")).toBe("chapter")
    })

    it("never learns a later page with a marker-like ending", async () => {
        await library()
        for (const p of [
            "/manga/demo-title/chapter-12-page-1-of-20",
            "/manga/demo-title/chapter-12-page-10",
            "/manga/demo-title/chapter-12-p-11",
            "/manga/demo-title/chapter-12-page-1/comments",
            "/manga/demo-title/chapter-12-page-1/2"
        ])
            await visit(p)
        const row = (await db.archProfiles.get(ID)) as StoredArchProfile
        expect(row.learnedChapters ?? []).toEqual([])
    })

    it("learns one shape for every spelling of the first-page marker", async () => {
        await library()
        for (const p of [
            "/manga/demo-title/chapter-13",
            "/manga/demo-title/chapter-12-page-1",
            "/manga/demo-title/chapter-12-p1",
            "/manga/demo-title/chapter-12-pg-1",
            "/manga/demo-title/chapter-12-page-01"
        ])
            await visit(p)
        const row = (await db.archProfiles.get(ID)) as StoredArchProfile
        expect(row.learnedChapters).toHaveLength(2)
        expect(isChapter("/manga/other-title/chapter-21")).toBe("chapter")
        expect(isChapter("/manga/other-title/chapter-21-p1")).toBe("chapter")
    })

    it("learns from a read chapter whose title holds a page-like word", async () => {
        await library()
        await visit("/manga/demo-title/chapter-30-share-house")
        expect(isChapter("/manga/other-title/chapter-31-a-quiet-day")).toBe("chapter")
    })
})
