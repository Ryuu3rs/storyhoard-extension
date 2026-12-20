import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../../core/db/database"

const mocks = vi.hoisted(() => ({
    findSource: vi.fn(),
    resolveChapterUrl: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn(),
    settings: { autoAdd: true, markReadOnVisit: true }
}))

vi.mock("../sources/sources", () => ({
    findSource: mocks.findSource,
    resolveChapterUrl: mocks.resolveChapterUrl,
    resolveMangaMetadata: mocks.resolveMangaMetadata,
    resolveCoverFor: mocks.resolveCoverFor
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ ...mocks.settings }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))

const { repairSiteWideStubs } = await import("./capture")

const ORIGIN = "https://reader.example"
const SOURCE_ID = "reader"
const REAL = `${SOURCE_ID}:manga:real-title`
const uuid = (n: number) => `d4de9439-f8b7-44f2-9d50-8dc6ecc5${String(n).padStart(4, "0")}`
const pageUrl = (chapter: number, page: number) => `${ORIGIN}/chapter/${uuid(chapter)}/${page}`

let canonical = (url: string) => url

function resolved(url: string) {
    const id = new URL(url).pathname.split("/")[2]!
    return {
        manga: {
            sourceId: SOURCE_ID,
            sourceMangaId: "real-title",
            url: `${ORIGIN}/title/real-title`,
            manga: {
                id: REAL,
                title: "Real Title",
                normalizedTitle: "real title",
                sourceId: SOURCE_ID,
                authors: [],
                status: "unknown" as const,
                addedAt: 1,
                updatedAt: 1
            }
        },
        chapter: {
            id: `${SOURCE_ID}:chapter:${id}`,
            mangaId: REAL,
            sourceId: SOURCE_ID,
            title: "Chapter 5",
            url: canonical(url),
            sortKey: 5
        },
        pages: []
    }
}

function stubManga(overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: `${SOURCE_ID}:manga:/chapter/${uuid(900)}/1`,
        title: "reader.example",
        normalizedTitle: "reader.example",
        sourceId: SOURCE_ID,
        sourceUrl: `${ORIGIN}/chapter/${uuid(900)}/1`,
        mangaUrl: ORIGIN,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

function realTitle(overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: REAL,
        title: "Real Title",
        normalizedTitle: "real title",
        sourceId: SOURCE_ID,
        sourceMangaId: "real-title",
        sourceUrl: `${ORIGIN}/title/real-title`,
        mangaUrl: `${ORIGIN}/title/real-title`,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1000,
        ...overrides
    }
}

// Pages read at times 1..pages, long before anything the tests do on the real title (1000+).
async function seedReadStub(manga: LibraryManga, chapter: number, pages: number) {
    await db.manga.put(manga)
    for (let page = 1; page <= pages; page += 1) {
        const id = `${manga.id}:ext:${page}`
        await db.chapters.put({
            id,
            mangaId: manga.id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: pageUrl(chapter, page),
            sortKey: Number.POSITIVE_INFINITY
        })
        await db.historyEvents.add({ mangaId: manga.id, chapterId: id, type: "completed", occurredAt: page })
        await db.progress.put({
            mangaId: manga.id,
            chapterId: id,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: page
        })
    }
}

async function seedUnreadStub(manga: LibraryManga, chapter: number) {
    await db.manga.put(manga)
    await db.chapters.put({
        id: `${manga.id}:ext:1`,
        mangaId: manga.id,
        sourceId: SOURCE_ID,
        title: "External chapter",
        url: pageUrl(chapter, 1),
        sortKey: Number.POSITIVE_INFINITY
    })
}

const storage = new Map<string, unknown>()

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    canonical = url => url
    mocks.settings = { autoAdd: true, markReadOnVisit: true }
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        storage: {
            local: {
                get: async (keys: string | string[]) =>
                    Object.fromEntries(
                        [keys].flat().flatMap(key => (storage.has(key) ? [[key, storage.get(key)]] : []))
                    ),
                set: async (items: Record<string, unknown>) => {
                    for (const [key, value] of Object.entries(items)) storage.set(key, value)
                }
            }
        }
    })
    await Promise.all(db.tables.map(table => table.clear()))
    mocks.findSource.mockReturnValue({
        manifest: { id: SOURCE_ID, name: "Reader" },
        match: () => "chapter",
        parseMangaUrl: () => null
    })
    mocks.resolveChapterUrl.mockImplementation(async (url: string) => resolved(url))
})

describe("what the repair's re-recorded read does to the real title", () => {
    it("a status the reader set on the real title after the placeholder read stays", async () => {
        await db.manga.put(realTitle({ readingStatus: "dropped", readingStatusUpdatedAt: 1000 }))
        await seedReadStub(stubManga(), 80, 2)

        await repairSiteWideStubs()

        const real = await db.manga.get(REAL)
        expect(real?.readingStatus, "the repair cleared a status set after the read it re-recorded").toBe("dropped")
    })

    it("a progress reset on the real title newer than the placeholder read wins", async () => {
        await db.manga.put(realTitle({ progressResetAt: 1000 }))
        await seedReadStub(stubManga(), 81, 2)

        await repairSiteWideStubs()

        const real = await db.manga.get(REAL)
        expect(real?.lastReadChapterNumber, "an old read raised progress over a newer reset").toBeUndefined()
    })

    it("with mark-read-on-visit off, a status set on the real title after the placeholder read stays", async () => {
        mocks.settings = { autoAdd: true, markReadOnVisit: false }
        await db.manga.put(realTitle({ readingStatus: "dropped", readingStatusUpdatedAt: 1000 }))
        await seedReadStub(stubManga(), 86, 2)

        await repairSiteWideStubs()

        expect((await db.manga.get(REAL))?.readingStatus).toBe("dropped")
    })

    it("with mark-read-on-visit off, a newer progress reset on the real title wins", async () => {
        mocks.settings = { autoAdd: true, markReadOnVisit: false }
        await db.manga.put(realTitle({ progressResetAt: 1000 }))
        await seedReadStub(stubManga(), 87, 2)

        await repairSiteWideStubs()

        expect((await db.manga.get(REAL))?.lastReadChapterNumber).toBeUndefined()
    })

    it("the re-recorded read keeps its own time, not the repair's", async () => {
        await db.manga.put(realTitle({ lastReadChapterNumber: 5, lastReadAt: 1000 }))
        await seedReadStub(stubManga(), 82, 2)

        await repairSiteWideStubs()

        const real = await db.manga.get(REAL)
        expect(real?.lastReadAt, "last read moved to the repair's run time").toBe(1000)
    })

    it("a chapter the placeholder held unread is not marked read on the real title", async () => {
        await seedUnreadStub(stubManga(), 83)

        await repairSiteWideStubs()

        const progress = await db.progress.where("mangaId").equals(REAL).toArray()
        expect(
            progress.some(row => row.completed),
            "an unread placeholder chapter became read on the real title"
        ).toBe(false)
    })

    it("a chapter whose real address is written differently does not keep the placeholder forever", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
            canonical = url => `${url}/`
            await seedReadStub(stubManga(), 84, 2)

            await repairSiteWideStubs()
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()

            expect(mocks.resolveChapterUrl.mock.calls.length, "site asked on every retry").toBeLessThanOrEqual(1)
            expect(await db.manga.get(stubManga().id), "placeholder kept forever").toBeUndefined()
        } finally {
            vi.useRealTimers()
        }
    })

    it("a chapter whose real address is written differently is not read again, so a newer status stays", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
            canonical = url => `${url}/`
            await seedReadStub(stubManga(), 85, 2)
            await repairSiteWideStubs()
            const firstReadAt = (await db.manga.get(REAL))?.lastReadAt
            vi.setSystemTime(Date.now() + 60 * 60_000)
            await db.manga.update(REAL, { readingStatus: "paused", readingStatusUpdatedAt: Date.now() })
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()

            const real = await db.manga.get(REAL)
            expect({ readAt: real?.lastReadAt, status: real?.readingStatus }).toEqual({
                readAt: firstReadAt,
                status: "paused"
            })
        } finally {
            vi.useRealTimers()
        }
    })
})
