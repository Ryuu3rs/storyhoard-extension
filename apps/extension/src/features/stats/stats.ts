import type { ChapterRecord } from "@amr/contracts"
import { OFFLINE_DOWNLOADS_ENABLED } from "../../core/config"
import { KeyedView, ViewSummary, titleKeys } from "../../core/views/keyed-view"
import { db, type HistoryEvent } from "../../core/db/database"
import { titleRows } from "../../core/views/title-rows"

// A title's completed chapters, each keyed so the same logical chapter counts once: by (title, chapter number)
// when the number is known, else by the chapter URL, so a leftover placeholder row or a re-slugged duplicate
// does not count twice.
const completedReads = new KeyedView<string[]>({
    tables: ["progress", "chapters"],
    keysOf: event => titleKeys(event),
    loadAll: async () => completedKeysByTitle(await db.progress.toArray()),
    load: async ids =>
        completedKeysByTitle(
            await db.progress
                .where("mangaId")
                .anyOf([...ids])
                .toArray()
        )
})

async function completedKeysByTitle(
    progress: ReadonlyArray<{ mangaId: string; chapterId: string; completed?: boolean }>
): Promise<Map<string, string[]>> {
    const completed = progress.filter(item => item.completed)
    const chapterIds = [...new Set(completed.map(item => item.chapterId))]
    const chapters = await db.chapters.bulkGet(chapterIds)
    const chapterById = new Map<string, ChapterRecord | undefined>(chapterIds.map((id, i) => [id, chapters[i]]))
    const byTitle = new Map<string, string[]>()
    for (const item of completed) {
        const ch = chapterById.get(item.chapterId)
        const key =
            ch && Number.isFinite(ch.sortKey) ? `${item.mangaId}:${ch.sortKey}` : `url:${ch?.url ?? item.chapterId}`
        const keys = byTitle.get(item.mangaId)
        if (keys) keys.push(key)
        else byTitle.set(item.mangaId, [key])
    }
    return byTitle
}

type CompletedRead = { occurredAt: number; day: string; chapterId: string }

// Each title's completed history, with the local day each read fell on.
const completedHistory = new KeyedView<CompletedRead[]>({
    tables: ["historyEvents"],
    keysOf: event => titleKeys(event),
    loadAll: async () => historyByTitle(await db.historyEvents.where("type").equals("completed").toArray()),
    load: async ids =>
        historyByTitle(
            await db.historyEvents
                .where("mangaId")
                .anyOf([...ids])
                .filter(event => event.type === "completed")
                .toArray()
        )
})

function historyByTitle(events: readonly HistoryEvent[]): Map<string, CompletedRead[]> {
    const byTitle = new Map<string, CompletedRead[]>()
    for (const event of events) {
        const read = {
            occurredAt: event.occurredAt,
            day: localDayKey(new Date(event.occurredAt)),
            chapterId: event.chapterId
        }
        const reads = byTitle.get(event.mangaId)
        if (reads) reads.push(read)
        else byTitle.set(event.mangaId, [read])
    }
    return byTitle
}

const libraryTotals = new ViewSummary([titleRows], async () => {
    const manga = [...(await titleRows.read()).values()]
    return {
        mangaCount: manga.length,
        ratedCount: manga.filter(m => m.rating !== undefined).length,
        categoriesCount: new Set(manga.flatMap(m => m.categories ?? [])).size,
        sourcesUsed: new Set(manga.map(m => m.sourceId)).size,
        manualCount: manga.filter(m => m.manualTracking === true).length,
        completedSeries: manga.filter(
            m =>
                m.latestChapterNumber !== undefined &&
                m.lastReadChapterNumber !== undefined &&
                m.lastReadChapterNumber >= m.latestChapterNumber
        ).length
    }
})

const completedChapterCount = new ViewSummary([completedReads], async () => {
    const keys = new Set<string>()
    for (const titleKeys of (await completedReads.read()).values()) for (const key of titleKeys) keys.add(key)
    return keys.size
})

// Every completed read, and the days with one, sorted.
const readingHistory = new ViewSummary([completedHistory], async () => {
    const reads = [...(await completedHistory.read()).values()].flat()
    return { reads, dayKeys: [...new Set(reads.map(read => read.day))].sort() }
})

// Library and reading totals for the Stats page. The stores are read again only for the titles a change named;
// what depends on today is worked out on each call.
export async function getLocalStats() {
    const [totals, completedChapters, history, downloadedChapters] = await Promise.all([
        libraryTotals.read(),
        completedChapterCount.read(),
        readingHistory.read(),
        db.downloads.count()
    ])
    const { mangaCount, ratedCount, categoriesCount, sourcesUsed, manualCount, completedSeries } = totals
    // Count only COMPLETED reads toward reading-days and streaks, matching the activity
    // calendar and pace metrics (which already filter to "completed"). A bare "started"
    // event from merely opening a chapter must not manufacture a streak day the heatmap
    // shows as empty.
    const { dayKeys } = history
    const readingDays = dayKeys.length

    const dayMs = 86_400_000
    const asDay = (key: string) => Date.parse(`${key}T00:00:00Z`)
    let longestStreak = 0
    let run = 0
    let prev: number | null = null
    for (const key of dayKeys) {
        const t = asDay(key)
        run = prev !== null && t - prev === dayMs ? run + 1 : 1
        longestStreak = Math.max(longestStreak, run)
        prev = t
    }
    // Current streak: consecutive days ending today or yesterday.
    let currentStreak = 0
    const todayKey = localDayKey(new Date())
    let cursor = asDay(todayKey)
    const daySet = new Set(dayKeys.map(asDay))
    if (!daySet.has(cursor) && daySet.has(cursor - dayMs)) cursor -= dayMs
    while (daySet.has(cursor)) {
        currentStreak += 1
        cursor -= dayMs
    }
    const weekAgo = Date.now() - 7 * dayMs
    const chaptersThisWeek = history.reads.filter(read => read.occurredAt >= weekAgo).length
    const chaptersToday = history.reads.filter(read => read.day === todayKey).length

    const ACHIEVEMENT_DEFS: Array<{
        id: string
        title: string
        description: string
        category: string
        metric: number
        target: number
    }> = [
        {
            id: "first-chapter",
            title: "First Chapter",
            description: "Complete one chapter",
            category: "Chapters",
            metric: completedChapters,
            target: 1
        },
        {
            id: "chapters-10",
            title: "Just Warming Up",
            description: "Complete ten chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 10
        },
        {
            id: "chapters-50",
            title: "Bookworm",
            description: "Complete 50 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 50
        },
        {
            id: "chapters-100",
            title: "Page Turner",
            description: "Complete 100 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 100
        },
        {
            id: "chapters-250",
            title: "Voracious",
            description: "Complete 250 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 250
        },
        {
            id: "chapters-500",
            title: "Marathon",
            description: "Complete 500 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 500
        },
        {
            id: "chapters-1000",
            title: "Living Library",
            description: "Complete 1000 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 1000
        },
        {
            id: "manga-1",
            title: "First Title",
            description: "Save your first manga",
            category: "Library",
            metric: mangaCount,
            target: 1
        },
        {
            id: "manga-5",
            title: "Shelf Starter",
            description: "Save five manga",
            category: "Library",
            metric: mangaCount,
            target: 5
        },
        {
            id: "manga-10",
            title: "Collector",
            description: "Save ten manga",
            category: "Library",
            metric: mangaCount,
            target: 10
        },
        {
            id: "manga-25",
            title: "Curator",
            description: "Save 25 manga",
            category: "Library",
            metric: mangaCount,
            target: 25
        },
        {
            id: "manga-50",
            title: "Archivist",
            description: "Save 50 manga",
            category: "Library",
            metric: mangaCount,
            target: 50
        },
        {
            id: "manga-100",
            title: "Hoarder",
            description: "Save 100 manga",
            category: "Library",
            metric: mangaCount,
            target: 100
        },
        {
            id: "streak-3",
            title: "Consistent",
            description: "Keep a three-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 3
        },
        {
            id: "streak-7",
            title: "Dedicated",
            description: "Reach a seven-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 7
        },
        {
            id: "streak-14",
            title: "Committed",
            description: "Reach a fourteen-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 14
        },
        {
            id: "streak-30",
            title: "Unstoppable",
            description: "Reach a thirty-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 30
        },
        {
            id: "streak-60",
            title: "Relentless",
            description: "Reach a sixty-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 60
        },
        {
            id: "streak-100",
            title: "Centurion",
            description: "Reach a hundred-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 100
        },
        {
            id: "active-days-7",
            title: "Explorer",
            description: "Read on seven different days",
            category: "Activity",
            metric: readingDays,
            target: 7
        },
        {
            id: "active-days-30",
            title: "Regular",
            description: "Read on 30 different days",
            category: "Activity",
            metric: readingDays,
            target: 30
        },
        {
            id: "active-days-100",
            title: "Veteran",
            description: "Read on 100 different days",
            category: "Activity",
            metric: readingDays,
            target: 100
        },
        {
            id: "weekly-reader",
            title: "Weekly Reader",
            description: "Complete ten chapters in a week",
            category: "Pace",
            metric: chaptersThisWeek,
            target: 10
        },
        {
            id: "binge-week",
            title: "Binge Week",
            description: "Complete 30 chapters in a week",
            category: "Pace",
            metric: chaptersThisWeek,
            target: 30
        },
        {
            id: "day-blitz",
            title: "Day Blitz",
            description: "Complete ten chapters in a single day",
            category: "Pace",
            metric: chaptersToday,
            target: 10
        },
        {
            id: "rate-5",
            title: "Critic",
            description: "Rate five titles",
            category: "Curation",
            metric: ratedCount,
            target: 5
        },
        {
            id: "rate-25",
            title: "Reviewer",
            description: "Rate 25 titles",
            category: "Curation",
            metric: ratedCount,
            target: 25
        },
        {
            id: "categories-3",
            title: "Organizer",
            description: "Create three categories",
            category: "Curation",
            metric: categoriesCount,
            target: 3
        },
        {
            id: "manual-1",
            title: "Hands On",
            description: "Mark a title for manual tracking",
            category: "Curation",
            metric: manualCount,
            target: 1
        },
        {
            id: "complete-series-1",
            title: "The End",
            description: "Catch up to the latest chapter of a series",
            category: "Curation",
            metric: completedSeries,
            target: 1
        },
        {
            id: "complete-series-5",
            title: "Caught Up",
            description: "Catch up on five full series",
            category: "Curation",
            metric: completedSeries,
            target: 5
        },
        {
            id: "offline-5",
            title: "Going Offline",
            description: "Download five chapters for offline reading",
            category: "Offline",
            metric: downloadedChapters,
            target: 5
        },
        {
            id: "offline-25",
            title: "Stocked Up",
            description: "Download 25 chapters for offline reading",
            category: "Offline",
            metric: downloadedChapters,
            target: 25
        },
        {
            id: "sources-3",
            title: "Source Hopper",
            description: "Read from three distinct sources",
            category: "Sources",
            metric: sourcesUsed,
            target: 3
        },
        {
            id: "sources-5",
            title: "Source Connoisseur",
            description: "Read from five distinct sources",
            category: "Sources",
            metric: sourcesUsed,
            target: 5
        }
    ]

    return {
        mangaCount,
        completedChapters,
        readingDays,
        currentStreak,
        longestStreak,
        chaptersThisWeek,
        chaptersToday,
        ratedCount,
        categoriesCount,
        downloadedChapters,
        sourcesUsed,
        completedSeries,
        estimatedMinutes: completedChapters * 5,
        minutesThisWeek: chaptersThisWeek * 5,
        achievements: ACHIEVEMENT_DEFS.filter(
            def => OFFLINE_DOWNLOADS_ENABLED || def.category !== "Offline" || def.metric >= def.target
        ).map(def => ({
            id: def.id,
            title: def.title,
            description: def.description,
            category: def.category,
            target: def.target,
            progress: Math.min(def.metric, def.target),
            unlocked: def.metric >= def.target
        }))
    }
}

function localDayKey(d: Date): string {
    const year = d.getFullYear()
    const month = `${d.getMonth() + 1}`.padStart(2, "0")
    const day = `${d.getDate()}`.padStart(2, "0")
    return `${year}-${month}-${day}`
}

export async function getActivityCalendar(days = 120): Promise<Array<{ date: string; count: number }>> {
    const perDay = new Map<string, Set<string>>()
    for (const read of (await readingHistory.read()).reads) {
        const seen = perDay.get(read.day)
        if (seen) seen.add(read.chapterId)
        else perDay.set(read.day, new Set([read.chapterId]))
    }
    const result: Array<{ date: string; count: number }> = []
    const cursor = new Date()
    cursor.setHours(0, 0, 0, 0)
    cursor.setDate(cursor.getDate() - (days - 1))
    for (let i = 0; i < days; i += 1) {
        const key = localDayKey(cursor)
        result.push({ date: key, count: perDay.get(key)?.size ?? 0 })
        cursor.setDate(cursor.getDate() + 1)
    }
    return result
}
