import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { deriveChapterShape, parseProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga, type StoredArchProfile } from "../../core/db/database"
import { incomingArchProfileRow, isSoundChapterShape, putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { canonical } from "./seed-profiles"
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

describe("a per-series-id site row written by the previous build (literal id and template)", () => {
    const HOST = "reader-r1.example"
    const ID = "seed-r1"

    it("never files another series' chapter page under the first title's id", async () => {
        await db.manga.bulkPut([
            pulled("a", ID, `https://${HOST}/series/111/alpha-tale`, { updatedAt: 9 }),
            pulled("b", ID, `https://${HOST}/series/222/beta-tale`, { updatedAt: 4 })
        ])
        // What saveLibrarySiteProfile wrote on origin/main for this library (literal id in pattern and template).
        await putArchProfile(
            ID,
            recognition(ID, HOST, { manga: "^/series/111/([^/]+)/?$" }, { urlTemplate: "/series/111/{slug}" }),
            "seed"
        )
        await resyncStoredArchProfiles()

        const ownChapter = `https://${HOST}/series/111/alpha-tale/chapter-3`
        await handleTabUpdated(7, { url: ownChapter }, { url: ownChapter })

        const other = new URL(`https://${HOST}/series/222/beta-tale/chapter-1`)
        const parsed = findSource(other)?.parseMangaUrl?.(other)
        const fresh = new URL(`https://${HOST}/series/333/gamma-tale/chapter-1`)
        await handleTabUpdated(8, { url: fresh.href }, { url: fresh.href })
        expect(
            parsed === null || parsed === undefined || parsed.mangaUrl === `https://${HOST}/series/222/beta-tale`
        ).toBe(true)
    })
})

describe("learning on a row whose own chapter address is unsound", () => {
    const HOST = "reader-r2.example"
    const ID = "seed-r2"
    const UNSOUND = "^/manga/([^/]+)/?([0-9]*)/?$"

    it("does not carry the unsound shape into the learned list it stores", async () => {
        await db.manga.put(pulled("e1", ID, `https://${HOST}/manga/demo-tale`))
        await putArchProfile(
            ID,
            recognition(ID, HOST, { manga: "^/manga/([^/]+)/?$", chapter: UNSOUND }, { urlTemplate: "/manga/{slug}" }),
            "seed",
            [UNSOUND]
        )
        await resyncStoredArchProfiles()
        const chapter = `https://${HOST}/manga/demo-tale/chapter-5`
        await handleTabUpdated(7, { url: chapter }, { url: chapter })
        const row = await db.archProfiles.get(ID)
        expect(findSource(new URL(chapter))?.match(new URL(chapter))).toBe("chapter")
        expect(row?.learnedChapters).not.toContain(UNSOUND)
    })
})

describe("a fresh device that pulls a row whose own chapter address is unsound but which learned a sound one", () => {
    const HOST = "reader-r2.example"
    const ID = "seed-r2"
    const UNSOUND = "^/manga/([^/]+)/?([0-9]*)/?$"
    const SOUND = "^/manga/([^/]+)/chapter-([0-9]{1,6})/?$"

    it("keeps recognising the sound learned shape", async () => {
        const incoming: StoredArchProfile = {
            id: ID,
            origin: "seed",
            importedAt: 1,
            profile: recognition(
                ID,
                HOST,
                { manga: "^/manga/([^/]+)/?$", chapter: UNSOUND },
                { urlTemplate: "/manga/{slug}" }
            ),
            learnedChapter: true,
            learnedChapters: [SOUND, UNSOUND]
        }
        const written = incomingArchProfileRow(undefined, incoming)!
        await db.archProfiles.put(written)
        await resyncStoredArchProfiles()
        const chapter = new URL(`https://${HOST}/manga/demo-tale/chapter-5`)
        const series = new URL(`https://${HOST}/manga/demo-tale`)
        expect(findSource(series)?.match(series)).toBe("manga")
        expect(findSource(chapter)?.match(chapter)).toBe("chapter")
    })
})

describe("a row with no series template", () => {
    const HOST = "reader-r3.example"
    const ID = "seed-r3"
    const MANGA = "^/series/[0-9]{1,12}/([^/]+)/?$"
    const CLAIMS_SERIES = "^/series/[0-9]{1,12}/([^/]+)/?([0-9]*)/?$"

    it("rejects a shape that claims its series pages", () => {
        const row: StoredArchProfile = {
            id: ID,
            origin: "seed",
            importedAt: 1,
            profile: recognition(ID, HOST, { manga: MANGA, chapter: CLAIMS_SERIES }, {})
        }
        expect(isSoundChapterShape(CLAIMS_SERIES, row)).toBe(false)
    })

    it("a pulled row carrying it never files series pages as chapters", async () => {
        await putArchProfile(ID, recognition(ID, HOST, { manga: MANGA, chapter: CLAIMS_SERIES }, {}), "seed", [
            CLAIMS_SERIES
        ])
        await resyncStoredArchProfiles()
        const series = new URL(`https://${HOST}/series/111/alpha-tale`)
        expect(findSource(series)?.match(series)).toBe("manga")
    })
})

describe("the series page check", () => {
    const HOST = "reader-r4.example"
    const ID = "seed-r4"
    const DODGES = "^/manga/((?!demo-title)[^/]+)/?([0-9]*)/?$"

    const row: StoredArchProfile = {
        id: ID,
        origin: "seed",
        importedAt: 1,
        profile: recognition(ID, HOST, { manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
    }

    it.each([
        "^/manga/((?!demo-title|alpha)[^/]+)/?([0-9]*)/?$",
        "^/manga/([a-z-]+[0-9]+)/?([0-9]*)/?$",
        "^/manga/([0-9]+)/?([0-9]*)/?$"
    ])("rejects %s, which claims series pages of other names", shape => {
        expect(isSoundChapterShape(shape, row)).toBe(false)
    })

    it("judges a chapter address that names no series sound", () => {
        expect(isSoundChapterShape("^/chapters/[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}(?:/.*)?$", row)).toBe(true)
    })

    it("rejects a shape that claims every series page but the sample's", () => {
        const row: StoredArchProfile = {
            id: ID,
            origin: "seed",
            importedAt: 1,
            profile: recognition(ID, HOST, { manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" })
        }
        expect(isSoundChapterShape(DODGES, row)).toBe(false)
    })
})

describe("a merge where neither side has a chapter address", () => {
    const HOST = "reader-r5.example"
    const UNSOUND = "^/manga/([^/]+)/?([0-9]*)/?$"
    const row = (learned?: string[]): StoredArchProfile => ({
        id: "seed-r5",
        origin: "seed",
        importedAt: 1,
        profile: recognition("seed-r5", HOST, { manga: "^/manga/([^/]+)/?$" }, { urlTemplate: "/manga/{slug}" }),
        ...(learned ? { learnedChapter: true, learnedChapters: learned } : {})
    })

    it("drops an unsound learned list that arrives", () => {
        const merged = incomingArchProfileRow(row(), row([UNSOUND]))
        expect(merged?.learnedChapters ?? []).not.toContain(UNSOUND)
    })
})

describe("merges with an unsound shape in play", () => {
    const HOST = "reader-r6.example"
    const SOUND_A = "^/manga/([^/]+)/chapter-([0-9]{1,6})/?$"
    const SOUND_C = "^/manga/([^/]+)/ep-([0-9]{1,6})/?$"
    const UNSOUND = "^/manga/([^/]+)/?([0-9]*)/?$"
    const row = (chapter: string | undefined, learned: string[] | undefined, at: number): StoredArchProfile => ({
        id: "seed-r6",
        origin: "seed",
        importedAt: at,
        profile: recognition(
            "seed-r6",
            HOST,
            chapter ? { manga: "^/manga/([^/]+)/?$", chapter } : { manga: "^/manga/([^/]+)/?$" },
            { urlTemplate: "/manga/{slug}" }
        ),
        ...(learned ? { learnedChapter: true, learnedChapters: learned } : {})
    })
    const strip = (r: StoredArchProfile | undefined) => {
        if (!r) return r
        const { importedAt: _i, ...rest } = r
        return canonical(rest)
    }

    it("pulling the same unsound row twice changes nothing the second time", () => {
        const a = row(SOUND_A, [SOUND_A], 1)
        const b = row(UNSOUND, [UNSOUND], 2)
        const once = incomingArchProfileRow(a, b)!
        const twice = incomingArchProfileRow(once, b)!
        expect(canonical(twice)).toBe(canonical(once))
        const none = incomingArchProfileRow(row(undefined, undefined, 1), b)!
        expect(canonical(incomingArchProfileRow(none, b))).toBe(canonical(none))
    })

    it("order of two pulls (one sound, one unsound) does not change the sound shapes kept", () => {
        const a = row(SOUND_A, [SOUND_A], 1)
        const b = row(UNSOUND, [UNSOUND], 2)
        const c = row(SOUND_C, [SOUND_C], 3)
        const bc = incomingArchProfileRow(incomingArchProfileRow(a, b)!, c)!
        const cb = incomingArchProfileRow(incomingArchProfileRow(a, c)!, b)!
        expect(new Set(bc.learnedChapters as string[])).toEqual(new Set(cb.learnedChapters as string[]))
        expect(strip(bc)).toBeDefined()
    })

    it("a real derived shape is sound against its own row (flat, id, bare-number, c-number)", () => {
        for (const [path, template, manga] of [
            ["/manga/demo-title-chapter-5", "/manga/{slug}", "^/manga/([^/]+)/?$"],
            ["/series/111/alpha-tale/chapter-3", "/series/111/{slug}", "^/series/111/([^/]+)/?$"],
            ["/manga/alpha-tale/42", "/manga/{slug}", "^/manga/([^/]+)/?$"],
            ["/read/alpha-tale/c12", "/read/{slug}", "^/read/([^/]+)/?$"],
            ["/alpha-tale-chapter-5", "/{slug}", "^/([^/]+)/?$"],
            ["/manga/alpha-tale/vol-2/chapter-5", "/manga/{slug}", "^/manga/([^/]+)/?$"],
            ["/manga/alpha-tale/chapter-12-the-big-fight", "/manga/{slug}", "^/manga/([^/]+)/?$"],
            ["/read1_alpha_tale_12", "/manga/{slug}", "^/manga/([^/]+)/?$"]
        ] as const) {
            const shape = deriveChapterShape(path)
            if (!shape) {
                continue
            }
            const r: StoredArchProfile = {
                id: "seed-r6",
                origin: "seed",
                importedAt: 1,
                profile: recognition("seed-r6", HOST, { manga }, { urlTemplate: template })
            }
            expect([path, isSoundChapterShape(shape.chapterMatch, r)]).toEqual([path, true])
        }
    })
})
