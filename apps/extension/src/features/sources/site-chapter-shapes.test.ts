import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga, type StoredArchProfile } from "../../core/db/database"
import { incomingArchProfileRow, putArchProfile, wouldDowngradeArchProfile } from "../../core/repositories/sources"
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
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { exportDatabase, importDatabase } = await import("../../core/repositories/backups")

const HOST = "reader-h.example"
const ID = "seed-h"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

const base = { normalizedTitle: "x", authors: [], status: "unknown" as const, addedAt: 1 }

function pulled(slug: string, updatedAt: number): LibraryManga {
    const mangaUrl = `https://${HOST}/manga/${slug}`
    return {
        ...base,
        id: `${ID}:manga:${slug}`,
        title: slug,
        sourceId: ID,
        sourceMangaId: slug,
        sourceUrl: mangaUrl,
        mangaUrl,
        updatedAt
    } as LibraryManga
}

function seriesOnlyRow(): SiteProfile {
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
        match: { manga: "^/manga/([^/]+)/?$" },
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

describe("a site whose titles use two chapter shapes", () => {
    it("a site whose titles use two chapter shapes still recognises the first title's chapters after the second is read", async () => {
        await setUp()
        await visit(DEMO_4)
        expect(isChapter(DEMO_5)).toBe(true)
        await visit(OTHER_3)
        expect(isChapter(OTHER_4)).toBe(true)
        expect(isChapter(DEMO_5)).toBe(true)
    })

    it("alternating between two titles does not rewrite the site row on every visit", async () => {
        await setUp()
        const puts = vi.spyOn(db.archProfiles, "put")
        for (let i = 0; i < 3; i++) {
            await visit(DEMO_4)
            await visit(OTHER_3)
        }
        const writes = puts.mock.calls.length
        puts.mockRestore()
        expect(writes).toBeLessThanOrEqual(2)
    }, 30000)

    it("the first title's chapter list read on its series page is still recorded after the other title was read", async () => {
        await setUp()
        await visit(DEMO_4)
        await visit(OTHER_3)
        const result = (await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: `https://${HOST}/manga/demo-title`,
                mangaId: `${ID}:manga:demo-title`,
                items: [
                    { url: DEMO_4, text: "Chapter 4" },
                    { url: DEMO_5, text: "Chapter 5" }
                ]
            },
            fromPopup
        )) as { recorded: number }
        expect(result.recorded).toBeGreaterThan(0)
    })
})

describe("recording and tracking with learned chapter shapes", () => {
    it("the same chapter list is recorded when the other title was not read", async () => {
        await setUp()
        await visit(DEMO_4)
        const result = (await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: `https://${HOST}/manga/demo-title`,
                mangaId: `${ID}:manga:demo-title`,
                items: [
                    { url: DEMO_4, text: "Chapter 4" },
                    { url: DEMO_5, text: "Chapter 5" }
                ]
            },
            fromPopup
        )) as { recorded: number }
        expect(result.recorded).toBeGreaterThan(0)
    })

    it("two tabs on chapters of two titles with different shapes both track when learning at once", async () => {
        await setUp()
        const [one, two] = await Promise.all([
            readerHandlers["chapter:track"]!({ type: "chapter:track", url: DEMO_4 }, fromPopup),
            readerHandlers["chapter:track"]!({ type: "chapter:track", url: OTHER_3 }, fromPopup)
        ])
        expect(one).toMatchObject({ supported: true })
        expect(two).toMatchObject({ supported: true })
    })
})

describe("a site row removed while a visit learns", () => {
    it("a site row removed while a visit is learning is not brought back", async () => {
        await setUp()
        let release: (() => void) | undefined
        const held = new Promise<void>(resolve => (release = resolve))
        permissions.contains.mockImplementationOnce(async () => {
            await held
            return true
        })
        const track = readerHandlers["chapter:track"]!({ type: "chapter:track", url: DEMO_4 }, fromPopup)
        await new Promise(resolve => setTimeout(resolve, 20))
        await db.archProfiles.delete(ID)
        await resyncStoredArchProfiles()
        release!()
        await track
        expect(await db.archProfiles.get(ID)).toBeUndefined()
        expect(findSource(new URL(DEMO_5))?.manifest.id).not.toBe(ID)
    })
})

describe("learned chapter shapes across backups", () => {
    it("a backup round trip keeps the learned mark, so a later chapter page can still replace it", async () => {
        await setUp()
        await visit(OTHER_3)
        expect((await db.archProfiles.get(ID))?.learnedChapter).toBe(true)
        const envelope = await exportDatabase()
        await db.archProfiles.clear()
        await importDatabase(envelope as never)
        await resyncStoredArchProfiles()
        expect((await db.archProfiles.get(ID))?.learnedChapter).toBe(true)
    })

    it("merging an older backup whose site row has no chapter address keeps the learned one", async () => {
        await setUp()
        const older = await exportDatabase()
        await visit(DEMO_4)
        expect(isChapter(DEMO_5)).toBe(true)
        await importDatabase(older as never)
        await resyncStoredArchProfiles()
        expect((await db.archProfiles.get(ID))?.profile).toMatchObject({ match: { chapter: expect.any(String) } })
        expect(isChapter(DEMO_5)).toBe(true)
    })
})

describe("how many chapter shapes a site keeps", () => {
    it("keeps the four newest shapes it learned and drops the oldest", async () => {
        await setUp()
        for (const shape of ["chapter", "episode", "ep", "ch", "issue"])
            await visit(`https://${HOST}/manga/demo-title/${shape}-2`)

        const row = (await db.archProfiles.get(ID))!
        expect(row.learnedChapters).toHaveLength(4)
        expect(isChapter(`https://${HOST}/manga/other-title/chapter-9`)).toBe(false)
        for (const shape of ["episode", "ep", "ch", "issue"]) {
            expect(isChapter(`https://${HOST}/manga/other-title/${shape}-9`)).toBe(true)
        }
    }, 30000)

    it("never takes a shape the row lists unless it is a valid chapter pattern of the site", async () => {
        await setUp()
        await visit(DEMO_4)
        const row = (await db.archProfiles.get(ID))!
        await db.archProfiles.put({ ...row, learnedChapters: ["(a+)+$", 7, ...(row.learnedChapters as string[])] })
        await resyncStoredArchProfiles()

        expect(isChapter(DEMO_5)).toBe(true)
        expect(isChapter(`https://${HOST}/aaaa`)).toBe(false)
    })
})

describe("an incoming copy of a site row with fewer chapter addresses", () => {
    const row = (profile: unknown, extra: Record<string, unknown> = {}): StoredArchProfile =>
        ({ id: ID, profile, importedAt: 1, origin: "seed" as const, ...extra }) as StoredArchProfile
    const CHAPTER = "^/manga/([^/]+)/chapter-([0-9]+)/?$"
    const EP = "^/manga/([^/]+)/ep-([0-9]+)/?$"
    const ISSUE = "^/manga/([^/]+)/issue-([0-9]+)/?$"
    const withChapter = (chapter: string) => ({ ...seriesOnlyRow(), match: { ...seriesOnlyRow().match, chapter } })
    const chapterOf = (stored: StoredArchProfile | undefined) =>
        (stored?.profile as { match: { chapter?: string } }).match.chapter

    it("keeps a learned chapter address when the arriving row has none", () => {
        const current = row(withChapter(CHAPTER), { learnedChapter: true, learnedChapters: [CHAPTER] })
        const merged = incomingArchProfileRow(current, row(seriesOnlyRow()))
        expect(chapterOf(merged)).toBe(CHAPTER)
        expect(merged?.learnedChapters).toEqual([CHAPTER])
    })

    it("two devices that learned different shapes both end up with every shape", () => {
        const here = row(withChapter(EP), { learnedChapter: true, learnedChapters: [CHAPTER, EP] })
        const there = row(withChapter(ISSUE), { learnedChapter: true, learnedChapters: [ISSUE] })
        const onHere = incomingArchProfileRow(here, there)
        const onThere = incomingArchProfileRow(there, here)
        expect(onHere?.learnedChapters).toEqual([CHAPTER, EP, ISSUE])
        expect(new Set(onThere?.learnedChapters as string[])).toEqual(new Set([CHAPTER, EP, ISSUE]))
    })

    it("counts an unflagged chapter address on either side as a learned shape", () => {
        const older = row(withChapter(CHAPTER))
        const newer = row(withChapter(EP), { learnedChapter: true, learnedChapters: [EP] })
        expect(incomingArchProfileRow(newer, older)?.learnedChapters).toEqual([EP, CHAPTER])
        expect(incomingArchProfileRow(older, newer)?.learnedChapters).toEqual([CHAPTER, EP])
    })

    it("takes a derived list from either side, the arriving one when both have one", () => {
        const mine = { list: { itemPattern: "mine" } }
        const theirs = { list: { itemPattern: "theirs" } }
        expect(
            incomingArchProfileRow(row(seriesOnlyRow(), { derivedList: mine }), row(seriesOnlyRow()))?.derivedList
        ).toEqual(mine)
        expect(
            incomingArchProfileRow(
                row(seriesOnlyRow(), { derivedList: mine }),
                row(seriesOnlyRow(), { derivedList: theirs })
            )?.derivedList
        ).toEqual(theirs)
    })

    it("keeps each side's own chapter address and the newest others when both are full", () => {
        const shape = (word: string) => `^/manga/([^/]+)/${word}-([0-9]+)/?$`
        const here = row(withChapter(shape("a4")), {
            learnedChapter: true,
            learnedChapters: [shape("a1"), shape("a2"), shape("a3"), shape("a4")]
        })
        const there = row(withChapter(shape("b4")), {
            learnedChapter: true,
            learnedChapters: [shape("b1"), shape("b2"), shape("b3"), shape("b4")]
        })
        const merged = incomingArchProfileRow(here, there)!
        expect(merged.learnedChapters).toEqual([shape("a2"), shape("a3"), shape("a4"), shape("b4")])
        expect(chapterOf(merged)).toBe(shape("b4"))
        expect(incomingArchProfileRow(merged, there)).toEqual(merged)
    })

    it("still never lets a seed row replace a site the user added", () => {
        const added = { ...row(seriesOnlyRow()), origin: "user" as const }
        expect(incomingArchProfileRow(added, row(withChapter(CHAPTER)))).toBeUndefined()
        expect(wouldDowngradeArchProfile(added, row(withChapter(CHAPTER)))).toBe(true)
    })
})

describe("a registration pass while the site row changes", () => {
    it("keeps the site registered when its origins changed during the access check", async () => {
        await setUp()
        await visit(DEMO_4)
        let release: (() => void) | undefined
        const held = new Promise<void>(resolve => (release = resolve))
        permissions.contains.mockImplementationOnce(async () => {
            await held
            return true
        })

        const pass = resyncStoredArchProfiles()
        await new Promise(resolve => setTimeout(resolve, 20))
        const moved = {
            ...seriesOnlyRow(),
            origin: "https://reader-h2.example",
            domains: ["reader-h2.example"],
            origins: ["https://reader-h2.example/*"]
        }
        await putArchProfile(ID, moved, "seed")
        release!()
        await pass

        expect(findSource(new URL(DEMO_5))?.manifest.id).toBe(ID)
    })
})
