import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clampTimestamp, db, type LibraryManga } from "../../core/db/database"
import { saveProgress } from "../../core/repositories/progress"

const mocks = vi.hoisted(() => ({
    findSource: vi.fn(),
    resolveChapterUrl: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn(),
    duringBackup: undefined as (() => Promise<void>) | undefined
}))

vi.mock("../sources/sources", () => ({
    findSource: mocks.findSource,
    resolveChapterUrl: mocks.resolveChapterUrl,
    resolveMangaMetadata: mocks.resolveMangaMetadata,
    resolveCoverFor: mocks.resolveCoverFor
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ autoAdd: true, markReadOnVisit: true }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))
vi.mock("../../core/repositories/backups", async importOriginal => {
    const original = await importOriginal<typeof import("../../core/repositories/backups")>()
    return {
        ...original,
        createBackup: vi.fn(async (reason: Parameters<typeof original.createBackup>[0]) => {
            const during = mocks.duringBackup
            mocks.duringBackup = undefined
            await during?.()
            return original.createBackup(reason)
        })
    }
})

const { repairSiteWideStubs } = await import("./capture")

const ORIGIN = "https://reader.example"
const SOURCE_ID = "reader"
const REAL = `${SOURCE_ID}:manga:real-title`
const uuid = (n: number) => `d4de9439-f8b7-44f2-9d50-8dc6ecc5${String(n).padStart(4, "0")}`
const pageUrl = (chapter: number, page: number) => `${ORIGIN}/chapter/${uuid(chapter)}/${page}`
const chapterUrl = (chapter: number) => `${ORIGIN}/chapter/${uuid(chapter)}`
const STUB_ID = `${SOURCE_ID}:manga:/chapter/${uuid(900)}/1`

function stubManga(overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: STUB_ID,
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

// The placeholder's rows of each chapter, read (finished progress and a finished history event) or only opened
// (with a started event, or with no history at all). One row is the chapter's own address; more are page turns.
async function seedStub(
    manga: LibraryManga,
    chapters: readonly number[],
    { read = true, history = true, pages = 1 } = {}
) {
    await db.manga.put(manga)
    for (const chapter of chapters) {
        for (let page = 1; page <= pages; page += 1) {
            const id = `${manga.id}:ext:${chapter}:${page}`
            await db.chapters.put({
                id,
                mangaId: manga.id,
                sourceId: SOURCE_ID,
                title: "External chapter",
                url: pages === 1 ? chapterUrl(chapter) : pageUrl(chapter, page),
                sortKey: Number.POSITIVE_INFINITY
            })
            if (history) {
                await db.historyEvents.add({
                    mangaId: manga.id,
                    chapterId: id,
                    type: read ? "completed" : "started",
                    occurredAt: page
                })
            }
            await db.progress.put({
                mangaId: manga.id,
                chapterId: id,
                pageIndex: 0,
                pageCount: 1,
                completed: read,
                updatedAt: page
            })
        }
    }
}

// The real title holding the chapters, finished where `read` says, at a page and time the repair must not touch.
async function seedReal(
    chapters: readonly number[],
    {
        read = true,
        manga = realTitle(),
        url = chapterUrl
    }: { read?: boolean; manga?: LibraryManga; url?: (n: number) => string } = {}
) {
    if (!(await db.manga.get(manga.id))) await db.manga.put(manga)
    for (const chapter of chapters) {
        const id = `${manga.id}:chapter:${chapter}`
        await db.chapters.put({
            id,
            mangaId: manga.id,
            sourceId: manga.sourceId,
            title: `Chapter ${chapter}`,
            url: url(chapter),
            sortKey: chapter
        })
        await db.progress.put({
            mangaId: manga.id,
            chapterId: id,
            pageIndex: 7,
            pageCount: 20,
            completed: read,
            updatedAt: 5000
        })
    }
}

async function snapshotOf(mangaId: string) {
    return {
        manga: await db.manga.get(mangaId),
        chapters: await db.chapters.where("mangaId").equals(mangaId).sortBy("id"),
        progress: await db.progress.where("mangaId").equals(mangaId).sortBy("chapterId"),
        history: await db.historyEvents.where("mangaId").equals(mangaId).sortBy("id")
    }
}

const storage = new Map<string, unknown>()
const fetchMock = vi.fn<typeof fetch>()

beforeEach(async () => {
    vi.clearAllMocks()
    vi.useRealTimers()
    storage.clear()
    mocks.duringBackup = undefined
    vi.stubGlobal("fetch", fetchMock)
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
})

afterEach(() => {
    expect(fetchMock, "the repair asked the network").not.toHaveBeenCalled()
    expect(mocks.resolveChapterUrl, "the repair opened a chapter page").not.toHaveBeenCalled()
})

describe("the startup placeholder repair only looks, and writes nothing to the real title", () => {
    it("removes a placeholder whose every chapter the real title already has read, and leaves the real title as it was", async () => {
        await seedReal([10, 11])
        const before = await snapshotOf(REAL)
        await seedStub(stubManga(), [10, 11])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
        expect(await db.chapters.where("mangaId").equals(STUB_ID).count()).toBe(0)
        expect(await db.historyEvents.where("mangaId").equals(STUB_ID).count()).toBe(0)
        expect(await snapshotOf(REAL)).toEqual(before)
        expect(await db.backups.where("reason").equals("pre-cleanup").count()).toBe(1)
        expect(storage.get("siteWideStubRepairDone1")).toBe(true)
    })

    it.each([
        { written: "with www", url: (n: number) => `https://www.reader.example/chapter/${uuid(n)}` },
        { written: "with a trailing slash", url: (n: number) => `${chapterUrl(n)}/` },
        { written: "with tracking parameters", url: (n: number) => `${chapterUrl(n)}?utm_source=x&fbclid=y` }
    ])("finds the chapter on the real title written $written", async ({ url }) => {
        await seedReal([12], { url })
        await seedStub(stubManga(), [12])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
    })

    it.each([
        { written: "with a page in it", url: (n: number) => `${chapterUrl(n)}/4` },
        { written: "with a query of its own", url: (n: number) => `${chapterUrl(n)}?lang=en` },
        { written: "with a hash route", url: (n: number) => `${chapterUrl(n)}#/page/2` },
        { written: "with a plain hash", url: (n: number) => `${chapterUrl(n)}#top` },
        { written: "under another scheme", url: (n: number) => `http://reader.example/chapter/${uuid(n)}` },
        // The address index is read by exact case, so a host stored in capitals is not found and the placeholder stays.
        { written: "with a capital host", url: (n: number) => `HTTPS://Reader.Example/chapter/${uuid(n)}` }
    ])("does not take the real title's address written $written for the placeholder's", async ({ url }) => {
        await seedReal([24], { url })
        await seedStub(stubManga(), [24])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("keeps a placeholder of a reader that put the page in its addresses: no real title lists the page turns", async () => {
        await seedReal([25])
        await seedStub(stubManga(), [25], { pages: 3 })

        await repairSiteWideStubs()

        expect(await db.chapters.where("mangaId").equals(STUB_ID).count()).toBe(3)
    })

    it("keeps a placeholder whose chapters are not all on another title, and asks nothing", async () => {
        await seedReal([13])
        await seedStub(stubManga(), [13, 14])
        const before = await snapshotOf(STUB_ID)

        await repairSiteWideStubs()

        expect(await snapshotOf(STUB_ID)).toEqual(before)
        expect(await db.backups.count()).toBe(0)
        expect(storage.get("siteWideStubRepairDone1")).toBeUndefined()
        expect(storage.get("siteWideStubRepairKept1")).toEqual([STUB_ID])
    })

    it("keeps a placeholder whose read chapter the real title has but not as read", async () => {
        await seedReal([15], { read: false })
        const real = await snapshotOf(REAL)
        await seedStub(stubManga(), [15])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
        expect(await snapshotOf(REAL)).toEqual(real)
    })

    it("counts the placeholder's last read chapter as read even with no finished progress", async () => {
        await seedReal([16], { read: false })
        await seedStub(stubManga({ lastReadChapterId: `${STUB_ID}:ext:16:1`, lastReadAt: 3 }), [16], {
            read: false,
            history: false
        })

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("counts a finished history event alone as read on the placeholder", async () => {
        await seedReal([17], { read: false })
        await seedStub(stubManga(), [17], { read: false, history: false })
        await db.historyEvents.add({
            mangaId: STUB_ID,
            chapterId: `${STUB_ID}:ext:17:1`,
            type: "completed",
            occurredAt: 9
        })

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("a placeholder chapter only opened, at its first page with no history, is removed without touching the real title's status or read time", async () => {
        await seedReal([18], {
            read: false,
            manga: realTitle({
                readingStatus: "dropped",
                readingStatusUpdatedAt: 1000,
                lastReadChapterNumber: 3,
                lastReadAt: 900
            })
        })
        const before = await snapshotOf(REAL)
        await seedStub(stubManga(), [18], { read: false, history: false })

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
        expect(await snapshotOf(REAL)).toEqual(before)
    })

    it("a placeholder chapter with a started event keeps the placeholder while the real title has it unread", async () => {
        await seedReal([26], { read: false })
        await seedStub(stubManga(), [26], { read: false })

        await repairSiteWideStubs()

        expect(await db.historyEvents.where("mangaId").equals(STUB_ID).count()).toBe(1)
    })

    it("a placeholder chapter left part way through keeps the placeholder", async () => {
        await seedReal([27])
        await seedStub(stubManga(), [27], { read: false, history: false })
        await db.progress.update(`${STUB_ID}:ext:27:1`, { pageIndex: 9, pageCount: 20 })

        await repairSiteWideStubs()

        expect((await db.progress.get(`${STUB_ID}:ext:27:1`))?.pageIndex).toBe(9)
    })

    it("a page bookmark on the placeholder keeps it", async () => {
        await seedReal([28])
        await seedStub(stubManga(), [28])
        await db.pageBookmarks.put({
            id: "mark",
            mangaId: STUB_ID,
            chapterId: `${STUB_ID}:ext:28:1`,
            pageIndex: 4,
            mangaTitle: "reader.example",
            chapterTitle: "External chapter",
            chapterUrl: chapterUrl(28),
            addedAt: 9
        })

        await repairSiteWideStubs()

        expect(await db.pageBookmarks.get("mark")).toBeDefined()
    })

    it.each([
        { link: "a catalogue entry", values: { anilistId: 4242 } },
        { link: "a shared work", values: { workId: "work-1" } }
    ])("a placeholder linked to $link is kept", async ({ values }) => {
        await seedReal([29])
        await seedStub(stubManga(values), [29])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toMatchObject(values)
    })

    it("a read time with no chapter of the placeholder behind it keeps the placeholder", async () => {
        await seedReal([34])
        await seedStub(stubManga({ lastReadAt: 50 }), [34])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("an old placeholder read leaves the real title's newer progress time and page alone", async () => {
        await seedReal([19])
        const before = await snapshotOf(REAL)
        await seedStub(stubManga(), [19])

        await repairSiteWideStubs()

        const progress = await db.progress.get(`${REAL}:chapter:19`)
        expect({ updatedAt: progress?.updatedAt, pageIndex: progress?.pageIndex }).toEqual({
            updatedAt: 5000,
            pageIndex: 7
        })
        expect(await snapshotOf(REAL)).toEqual(before)
    })

    it("a title moved to another site with none of the placeholder's chapters keeps the placeholder, unchanged, on every start", async () => {
        const moved = realTitle({
            sourceId: "other",
            mangaUrl: "https://other-reader.example/title/real-title",
            sourceUrl: "https://other-reader.example/title/real-title"
        })
        await db.manga.put(moved)
        await seedStub(stubManga(), [20], { read: false })
        const before = { stub: await snapshotOf(STUB_ID), real: await snapshotOf(REAL) }

        for (let start = 0; start < 3; start += 1) await repairSiteWideStubs()

        expect({ stub: await snapshotOf(STUB_ID), real: await snapshotOf(REAL) }).toEqual(before)
        expect(await db.backups.count()).toBe(0)
    })

    it("removes a placeholder with more chapters than any one capture ever recorded in a single start", async () => {
        const chapters = Array.from({ length: 13 }, (_, i) => 30 + i)
        await seedReal(chapters)
        await seedStub(stubManga(), chapters)

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
    })

    it("keeps a kept placeholder until a later start finds its chapters elsewhere", async () => {
        await seedStub(stubManga(), [21])

        await repairSiteWideStubs()
        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
        expect(storage.get("siteWideStubRepairKept1")).toEqual([STUB_ID])

        await seedReal([21])
        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
        expect(storage.get("siteWideStubRepairDone1")).toBe(true)
    })

    it("two placeholders listing the same chapter and no real title: the reading stays on at least one", async () => {
        const first = stubManga()
        const second = stubManga({ id: `${SOURCE_ID}:manga:/chapter/${uuid(901)}/1` })
        await seedStub(first, [22])
        await seedStub(second, [22])

        await repairSiteWideStubs()

        const left = (await db.manga.bulkGet([first.id, second.id])).filter(row => row !== undefined)
        expect(left.length).toBeGreaterThanOrEqual(1)
        const read = await db.progress
            .where("mangaId")
            .anyOf(left.map(row => row.id))
            .filter(row => row.completed)
            .count()
        expect(read).toBeGreaterThan(0)
    })

    it("does not flash the added badge or count a capture", async () => {
        await seedReal([23])
        await seedStub(stubManga(), [23])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
        expect(browser.action.setBadgeText).not.toHaveBeenCalled()
        expect(await db.analyticsEvents.count()).toBe(0)
    })
})

describe("the startup placeholder repair leaves the reader's own values alone", () => {
    it.each([
        { edit: "rated", values: { rating: 4 } },
        { edit: "noted", values: { notes: "my note" } },
        { edit: "given a status", values: { readingStatus: "paused" as const, readingStatusUpdatedAt: 5 } },
        { edit: "labelled", values: { categories: ["Later"] } },
        { edit: "put on hold", values: { onHold: true } },
        { edit: "flagged adult", values: { nsfw: true } },
        { edit: "given its own reader theme", values: { readerTheme: "dark" as const } },
        { edit: "set back to an earlier chapter", values: { progressResetAt: 5 } },
        { edit: "given a read chapter number", values: { lastReadChapterNumber: 12, lastReadAt: 3 } },
        { edit: "given a latest chapter number", values: { latestChapterNumber: 40, latestChapterAt: 3 } }
    ])("a placeholder the reader has $edit is kept with its values", async ({ values }) => {
        await seedReal([40])
        await seedStub(stubManga(values), [40])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toMatchObject(values)
        expect(await db.chapters.where("mangaId").equals(STUB_ID).count()).toBe(1)
        expect(storage.get("siteWideStubRepairDone1")).toBe(true)
    })

    it("a placeholder whose status is the default one opening gives is still removed", async () => {
        await seedReal([41])
        await seedStub(stubManga({ readingStatus: "planning" }), [41])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
    })
})

describe("the startup placeholder repair re-checks inside the delete", () => {
    async function duringBackup(change: () => Promise<unknown>) {
        mocks.duringBackup = async () => {
            await change()
        }
        await repairSiteWideStubs()
    }

    it("a rename pulled while the backup is taken keeps the placeholder", async () => {
        await seedReal([50])
        await seedStub(stubManga(), [50])

        await duringBackup(() =>
            db.manga.update(STUB_ID, { title: "My kept series", normalizedTitle: "my kept series", updatedAt: 9 })
        )

        expect((await db.manga.get(STUB_ID))?.title).toBe("My kept series")
    })

    it("a rating pulled without moving the row's clock keeps the placeholder", async () => {
        await seedReal([51])
        await seedStub(stubManga(), [51])

        await duringBackup(() => db.manga.update(STUB_ID, { rating: 4 }))

        expect((await db.manga.get(STUB_ID))?.rating).toBe(4)
    })

    it("a chapter added to the placeholder meanwhile keeps it", async () => {
        await seedReal([52])
        await seedStub(stubManga(), [52])

        await duringBackup(() =>
            db.chapters.put({
                id: `${STUB_ID}:ext:late`,
                mangaId: STUB_ID,
                sourceId: SOURCE_ID,
                title: "External chapter",
                url: pageUrl(53, 1),
                sortKey: Number.POSITIVE_INFINITY
            })
        )

        expect(await db.chapters.get(`${STUB_ID}:ext:late`)).toBeDefined()
    })

    it("a chapter read on the placeholder meanwhile, unread on the real title, keeps it", async () => {
        await seedReal([54], { read: false })
        await seedStub(stubManga(), [54], { read: false, history: false })

        await duringBackup(() => db.progress.update(`${STUB_ID}:ext:54:1`, { completed: true, updatedAt: 9 }))

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("the real title removed meanwhile keeps the placeholder", async () => {
        await seedReal([55])
        await seedStub(stubManga(), [55])

        await duringBackup(async () => {
            await db.manga.delete(REAL)
            await db.chapters.where("mangaId").equals(REAL).delete()
            await db.progress.where("mangaId").equals(REAL).delete()
        })

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("the real title's chapter set back to unread meanwhile keeps the placeholder", async () => {
        await seedReal([56])
        await seedStub(stubManga(), [56])

        await duringBackup(() => db.progress.update(`${REAL}:chapter:56`, { completed: false }))

        expect(await db.manga.get(STUB_ID)).toBeDefined()
    })

    it("a failed backup keeps every placeholder", async () => {
        await seedReal([57])
        await seedStub(stubManga(), [57])

        await duringBackup(() => Promise.reject(new Error("quota")))

        expect(await db.manga.get(STUB_ID)).toBeDefined()
        expect(storage.get("siteWideStubRepairKept1")).toEqual([STUB_ID])
    })

    it("a delete that fails is tried again on the next start", async () => {
        await seedReal([58])
        await seedStub(stubManga(), [58])
        const spy = vi.spyOn(db.manga, "delete").mockRejectedValueOnce(new Error("aborted"))

        await repairSiteWideStubs()
        spy.mockRestore()

        expect(await db.manga.get(STUB_ID)).toBeDefined()
        expect(storage.get("siteWideStubRepairKept1")).toEqual([STUB_ID])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
        expect(storage.get("siteWideStubRepairDone1")).toBe(true)
    })

    it("a malformed kept list does not stall the repair", async () => {
        await seedReal([59])
        await seedStub(stubManga(), [59])
        storage.set("siteWideStubRepairKept1", [STUB_ID, null, 7])

        await repairSiteWideStubs()

        expect(await db.manga.get(STUB_ID)).toBeUndefined()
    })
})

// The read-time plumbing a previous version of this repair added to recordRead is gone; these keep it gone.
describe("a read recorded on a title", () => {
    async function seedNumbered(mangaId: string, number: number) {
        const id = `${mangaId}:c${number}`
        await db.chapters.put({
            id,
            mangaId,
            sourceId: SOURCE_ID,
            title: `Chapter ${number}`,
            url: `${ORIGIN}/c/${number}`,
            sortKey: number
        })
        return id
    }

    it("moves the read position even right after a reset pulled from a device whose clock runs ahead", async () => {
        const now = Date.now()
        const pulledReset = clampTimestamp(now + 30_000, now)!
        await db.manga.put(realTitle({ lastReadChapterNumber: 1, progressResetAt: pulledReset, updatedAt: now }))
        const ch2 = await seedNumbered(REAL, 2)

        await saveProgress({
            mangaId: REAL,
            chapterId: ch2,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: Date.now()
        })

        const real = await db.manga.get(REAL)
        expect({ number: real?.lastReadChapterNumber, id: real?.lastReadChapterId }).toEqual({ number: 2, id: ch2 })
    })

    it("brings a last-read time left in the future back to the read's time", async () => {
        const now = Date.now()
        await db.manga.put(realTitle({ lastReadChapterNumber: 1, lastReadAt: now + 30 * 86_400_000, updatedAt: now }))
        const ch2 = await seedNumbered(REAL, 2)

        await saveProgress({
            mangaId: REAL,
            chapterId: ch2,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: now
        })

        expect((await db.manga.get(REAL))?.lastReadAt).toBeLessThanOrEqual(Date.now())
    })
})
