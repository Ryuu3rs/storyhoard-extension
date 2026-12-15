import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { db, trackTitles, type LibraryManga } from "../../core/db/database"
import { saveProgress } from "../../core/repositories/progress"
import { getActivityCalendar, getLocalStats } from "./stats"
import { recordChanges } from "../../test-support/change-recorder"

const changes = recordChanges()

beforeEach(async () => {
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.downloads.clear()
    ])
    // The stores are seeded and cleared directly, with no change events, so the views start from scratch.
    invalidateAllViews()
    changes.clear()
})

function title(id: string, over: Partial<LibraryManga> = {}): LibraryManga {
    const base: LibraryManga = {
        id,
        title: id,
        normalizedTitle: id,
        sourceId: "s",
        sourceUrl: `https://a/${id}`,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1
    }
    return { ...base, ...over }
}

describe("getLocalStats", () => {
    it("computes streaks from history days", async () => {
        const day = 86_400_000
        const base = Date.parse("2026-06-10T12:00:00Z")
        await db.historyEvents.bulkAdd([
            { mangaId: "m1", chapterId: "c1", type: "completed", occurredAt: base },
            { mangaId: "m1", chapterId: "c2", type: "completed", occurredAt: base + day },
            { mangaId: "m1", chapterId: "c3", type: "completed", occurredAt: base + 2 * day }
        ])
        const stats = await getLocalStats()
        expect(stats.readingDays).toBe(3)
        expect(stats.longestStreak).toBe(3)
    })

    it("offers no offline achievement while downloads are off, and keeps one already earned", async () => {
        const offline = async () => (await getLocalStats()).achievements.filter(a => a.category === "Offline")
        expect(await offline()).toEqual([])
        await db.downloads.bulkAdd(
            [1, 2, 3, 4, 5].map(n => ({
                chapterId: `c${n}`,
                mangaId: "m1",
                pageCount: 1,
                pageBlobs: [],
                downloadedAt: n
            }))
        )
        expect((await offline()).map(a => [a.id, a.unlocked])).toEqual([["offline-5", true]])
    })

    it("counts a logical chapter once even across duplicate/placeholder completed rows (S6)", async () => {
        await db.chapters.bulkPut([
            {
                id: "asurascans:chapter:foo-chapter-12",
                mangaId: "m1",
                sourceId: "asurascans",
                title: "Chapter 12",
                url: "https://a/comics/foo/chapter/12",
                sortKey: 12
            },
            {
                id: "m1:ext:ch-12",
                mangaId: "m1",
                sourceId: "asurascans",
                title: "External chapter",
                url: "https://a/comics/foo/chapter/12",
                sortKey: 12
            }
        ])
        await db.progress.bulkAdd([
            {
                mangaId: "m1",
                chapterId: "asurascans:chapter:foo-chapter-12",
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 1
            },
            { mangaId: "m1", chapterId: "m1:ext:ch-12", pageIndex: 0, pageCount: 1, completed: true, updatedAt: 2 }
        ])
        const stats = await getLocalStats()
        expect(stats.completedChapters).toBe(1)
    })

    it("reads history by its type index and fetches only the chapters completed progress points at", async () => {
        await db.chapters.bulkPut([
            { id: "m1:c1", mangaId: "m1", sourceId: "s", title: "1", url: "https://a/1", sortKey: 1 },
            { id: "m1:c2", mangaId: "m1", sourceId: "s", title: "2", url: "https://a/2", sortKey: 2 },
            { id: "m1:c3", mangaId: "m1", sourceId: "s", title: "3", url: "https://a/3", sortKey: 3 }
        ])
        await db.progress.bulkAdd([
            { mangaId: "m1", chapterId: "m1:c1", pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 },
            { mangaId: "m1", chapterId: "m1:c2", pageIndex: 0, pageCount: 4, completed: false, updatedAt: 2 }
        ])
        const chaptersToArray = vi.spyOn(db.chapters, "toArray")
        const chaptersBulkGet = vi.spyOn(db.chapters, "bulkGet")
        const historyOrderBy = vi.spyOn(db.historyEvents, "orderBy")
        onTestFinished(() => {
            vi.restoreAllMocks()
        })

        const stats = await getLocalStats()

        expect(stats.completedChapters).toBe(1)
        expect(chaptersToArray).not.toHaveBeenCalled()
        expect(chaptersBulkGet).toHaveBeenCalledTimes(1)
        expect(chaptersBulkGet).toHaveBeenCalledWith(["m1:c1"])
        expect(historyOrderBy).not.toHaveBeenCalled()
    })

    it("counts only completed events toward reading days and streaks, not bare 'started' (S5)", async () => {
        const day = 86_400_000
        const base = Date.parse("2026-06-10T12:00:00Z")
        await db.historyEvents.bulkAdd([
            { mangaId: "m1", chapterId: "c1", type: "completed", occurredAt: base },
            // A merely-opened chapter on a different day must NOT manufacture a reading day.
            { mangaId: "m1", chapterId: "c2", type: "started", occurredAt: base + day }
        ])
        const stats = await getLocalStats()
        expect(stats.readingDays).toBe(1)
        expect(stats.longestStreak).toBe(1)
    })

    it("buckets reading days on the same local-day boundary as the activity calendar", async () => {
        // getLocalStats and getActivityCalendar must agree on which day an event
        // falls in; the streak stats previously used UTC days while the heatmap uses
        // local days, so a non-UTC user saw the two disagree near midnight. Assert the
        // invariant directly: the number of distinct reading days equals the number of
        // calendar days with any activity, for the same event set.
        const localMidday = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0).getTime()
        await db.historyEvents.bulkAdd([
            { mangaId: "m1", chapterId: "c1", type: "completed", occurredAt: localMidday(2026, 6, 10) },
            { mangaId: "m1", chapterId: "c2", type: "completed", occurredAt: localMidday(2026, 6, 10) },
            { mangaId: "m1", chapterId: "c3", type: "completed", occurredAt: localMidday(2026, 6, 11) }
        ])

        const stats = await getLocalStats()
        const calendar = await getActivityCalendar(365)
        const activeDays = calendar.filter(entry => entry.count > 0).length

        expect(stats.readingDays).toBe(activeDays)
        expect(stats.readingDays).toBe(2)
    })
})

describe("getLocalStats as views kept current by change events", () => {
    const seed = async () => {
        await db.manga.bulkPut([title("m1", { rating: 4 }), title("m2"), title("m3", { sourceId: "t" })])
        await db.chapters.bulkPut(
            ["m1", "m2", "m3"].flatMap(mangaId =>
                [1, 2].map(n => ({
                    id: `${mangaId}:c${n}`,
                    mangaId,
                    sourceId: "s",
                    title: `${n}`,
                    url: `https://a/${mangaId}/${n}`,
                    sortKey: n
                }))
            )
        )
        await db.progress.bulkAdd([
            { mangaId: "m1", chapterId: "m1:c1", pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 },
            { mangaId: "m3", chapterId: "m3:c1", pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 }
        ])
        await db.historyEvents.bulkAdd([
            { mangaId: "m1", chapterId: "m1:c1", type: "completed", occurredAt: Date.now() - 60_000 },
            { mangaId: "m3", chapterId: "m3:c1", type: "completed", occurredAt: Date.now() - 60_000 }
        ])
    }
    const scans = () => {
        const spies = [
            vi.spyOn(db.manga, "toArray"),
            vi.spyOn(db.progress, "toArray"),
            vi.spyOn(db.historyEvents, "where"),
            vi.spyOn(db.chapters, "toArray")
        ] as const
        onTestFinished(() => {
            vi.restoreAllMocks()
        })
        return spies
    }

    it("reads again only the title a read names, never the whole library", async () => {
        await seed()
        const before = await getLocalStats()
        expect(before).toMatchObject({ mangaCount: 3, completedChapters: 2, chaptersToday: 2, ratedCount: 1 })

        await saveProgress({
            mangaId: "m2",
            chapterId: "m2:c1",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: Date.now()
        })
        const [mangaScan, progressScan, historyWhere, chapterScan] = scans()
        const progressWhere = vi.spyOn(db.progress, "where")
        const titleReads = vi.spyOn(db.manga, "bulkGet")

        const after = await getLocalStats()
        expect(after).toMatchObject({ mangaCount: 3, completedChapters: 3, chaptersToday: 3, ratedCount: 1 })
        for (const scan of [mangaScan, progressScan, chapterScan]) expect(scan).not.toHaveBeenCalled()
        expect(titleReads.mock.calls).toEqual([[["m2"]]])
        expect(progressWhere.mock.calls).toEqual([["mangaId"]])
        expect(historyWhere.mock.calls).toEqual([["mangaId"]])
    })

    it("reports nothing and reads nothing again for a write that changes nothing", async () => {
        await seed()
        const before = await getLocalStats()
        await trackTitles(["m1"], () => db.manga.update("m1", { rating: 4 }))
        expect(changes.events()).toEqual([])
        const reads = [...scans(), vi.spyOn(db.manga, "bulkGet"), vi.spyOn(db.progress, "where")]

        expect(await getLocalStats()).toEqual(before)
        for (const read of reads) expect(read).not.toHaveBeenCalled()
    })

    it("works out what depends on today on every call, from the views it already holds", async () => {
        const now = Date.parse("2026-06-12T12:00:00")
        vi.useFakeTimers({ now, toFake: ["Date"] })
        onTestFinished(() => {
            vi.useRealTimers()
        })
        await db.manga.put(title("m1"))
        await db.historyEvents.bulkAdd([
            { mangaId: "m1", chapterId: "c1", type: "completed", occurredAt: now - 86_400_000 },
            { mangaId: "m1", chapterId: "c2", type: "completed", occurredAt: now }
        ])
        expect(await getLocalStats()).toMatchObject({ chaptersToday: 1, currentStreak: 2 })
        const historyWhere = scans()[2]

        vi.setSystemTime(now + 2 * 86_400_000)

        expect(await getLocalStats()).toMatchObject({ chaptersToday: 0, currentStreak: 0, readingDays: 2 })
        expect(historyWhere).not.toHaveBeenCalled()
    })
})

describe("a chapter finished in the reader", () => {
    it("counts in the stats without a full read", async () => {
        await db.manga.put(title("r1"))
        await db.chapters.put({
            id: "r1:c1",
            mangaId: "r1",
            sourceId: "s",
            url: "https://a/r1/ch-1",
            title: "Chapter 1",
            sortKey: 1
        })
        invalidateAllViews()
        const before = await getLocalStats()
        expect([before.completedChapters, before.readingDays]).toEqual([0, 0])
        const progressScan = vi.spyOn(db.progress, "toArray")
        onTestFinished(() => {
            vi.restoreAllMocks()
        })

        await saveProgress({
            mangaId: "r1",
            chapterId: "r1:c1",
            pageIndex: 9,
            pageCount: 10,
            completed: true,
            updatedAt: Date.now()
        })

        const after = await getLocalStats()
        expect([after.completedChapters, after.readingDays, after.completedSeries]).toEqual([1, 1, 0])
        expect(progressScan).not.toHaveBeenCalled()
    })
})
