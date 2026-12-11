import type { ChapterRecord, ReadingProgress, SourceLinkRecord } from "@amr/contracts"
import { normalizeTitle } from "@amr/normalize"
import {
    db,
    TITLE_STORES,
    trackAllTitles,
    type HistoryEvent,
    type LibraryManga,
    type VersionRecord
} from "../../core/db/database"
import { updateSettings } from "../../settings"

// A deterministic library at reference scale for the perf harness, written through the real Dexie schema.
// At 1000 titles: about 50k chapters, 15.5k progress rows, 31k history events, 1000 versions and 1000
// cover blobs. Sites are fake hosts under example.invalid, which never resolve.

export type FixtureOptions = { titles: number; seed?: number }

export type FixtureCounts = {
    manga: number
    sourceLinks: number
    chapters: number
    progress: number
    historyEvents: number
    versions: number
    covers: number
}

const BASE_TIME = Date.UTC(2026, 0, 1)
const DAY = 86_400_000
const HOSTS = ["a", "b", "c", "d", "e", "f", "g", "h"].map(letter => `reader-${letter}.example.invalid`)
const GENRES = ["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Mystery", "Romance", "Slice of Life"]
const STATUSES = ["ongoing", "completed", "hiatus", "unknown"] as const
const DISTINCT_COVERS = 50
const BATCH = 5000

function mulberry32(seed: number): () => number {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6d2b79f5) >>> 0
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

async function coverBlobs(random: () => number): Promise<Blob[]> {
    const blobs: Blob[] = []
    for (let index = 0; index < DISTINCT_COVERS; index += 1) {
        const canvas = new OffscreenCanvas(120, 180)
        const context = canvas.getContext("2d")!
        for (let y = 0; y < 180; y += 6) {
            for (let x = 0; x < 120; x += 6) {
                const r = Math.floor(random() * 256)
                const g = Math.floor(random() * 256)
                const b = Math.floor(random() * 256)
                context.fillStyle = `rgb(${r},${g},${b})`
                context.fillRect(x, y, 6, 6)
            }
        }
        blobs.push(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 }))
    }
    return blobs
}

async function putInBatches<T>(rows: T[], put: (batch: T[]) => Promise<unknown>): Promise<void> {
    for (let start = 0; start < rows.length; start += BATCH) await put(rows.slice(start, start + BATCH))
}

export async function seedFixture({ titles, seed = 1 }: FixtureOptions): Promise<FixtureCounts> {
    const random = mulberry32(seed)
    const manga: LibraryManga[] = []
    const sourceLinks: SourceLinkRecord[] = []
    const chapters: ChapterRecord[] = []
    const progress: ReadingProgress[] = []
    const historyEvents: HistoryEvent[] = []
    const versions: VersionRecord[] = []

    for (let index = 0; index < titles; index += 1) {
        const host = HOSTS[index % HOSTS.length]!
        const slug = `perf-series-${String(index + 1).padStart(4, "0")}`
        const id = `${host}:${slug}`
        const seriesUrl = `https://${host}/series/${slug}`
        const chapterCount = 10 + Math.floor(random() * 81)
        const readCount = Math.round(chapterCount * (random() < 0.1 ? 1 : 0.15 + random() * 0.16))
        const addedAt = BASE_TIME - Math.floor(random() * 365) * DAY
        const latestChapterAt = BASE_TIME - Math.floor(random() * 60) * DAY
        const lastReadAt = BASE_TIME - Math.floor(random() * 90) * DAY
        const title = `Perf Fixture Title ${index + 1}`
        const chapterId = (number: number) => `${id}/chapter-${number}`

        for (let number = 1; number <= chapterCount; number += 1) {
            chapters.push({
                id: chapterId(number),
                mangaId: id,
                sourceId: host,
                title: `Chapter ${number}`,
                url: `${seriesUrl}/chapter-${number}`,
                sortKey: number,
                chapterNumber: number,
                language: "en",
                publishedAt: latestChapterAt - (chapterCount - number) * 7 * DAY,
                fetchedAt: latestChapterAt
            })
        }
        for (let number = 1; number <= readCount; number += 1) {
            const at = lastReadAt - (readCount - number) * DAY
            progress.push({
                mangaId: id,
                chapterId: chapterId(number),
                pageIndex: 19,
                pageCount: 20,
                completed: true,
                updatedAt: at
            })
            historyEvents.push({ mangaId: id, chapterId: chapterId(number), type: "started", occurredAt: at - 600_000 })
            historyEvents.push({ mangaId: id, chapterId: chapterId(number), type: "completed", occurredAt: at })
        }

        manga.push({
            id,
            title,
            normalizedTitle: normalizeTitle(title),
            coverUrl: `https://${host}/covers/${slug}.jpg`,
            authors: [`Fixture Author ${(index % 97) + 1}`],
            status: STATUSES[index % STATUSES.length]!,
            addedAt,
            updatedAt: Math.max(addedAt, latestChapterAt, lastReadAt),
            sourceId: host,
            sourceUrl: seriesUrl,
            sourceMangaId: slug,
            mangaUrl: seriesUrl,
            latestChapterId: chapterId(chapterCount),
            latestChapterNumber: chapterCount,
            latestChapterAt,
            ...(readCount > 0
                ? { lastReadChapterId: chapterId(readCount), lastReadChapterNumber: readCount, lastReadAt }
                : {}),
            genres: [GENRES[index % GENRES.length]!, GENRES[(index * 3 + 1) % GENRES.length]!],
            ...(index % 5 === 0 ? { categories: [`Shelf ${(index % 3) + 1}`] } : {})
        })
        sourceLinks.push({
            mangaId: id,
            sourceId: host,
            url: seriesUrl,
            sourceMangaId: slug,
            title,
            addedAt,
            updatedAt: addedAt
        })
        versions.push({
            id,
            workKey: normalizeTitle(title),
            sourceId: host,
            sourceMangaId: slug,
            url: seriesUrl,
            languages: ["en"],
            latestChapterNumber: chapterCount,
            latestChapterAt,
            isOfficialAtObservation: false,
            health: "unknown",
            numberingKind: "chapter",
            lastSeenAt: BASE_TIME,
            observedVia: "own-source"
        })
    }

    const blobs = await coverBlobs(random)
    const covers = manga.map((row, index) => ({
        mangaId: row.id,
        blob: blobs[index % blobs.length]!,
        cachedAt: BASE_TIME
    }))

    await trackAllTitles(async () => {
        await putInBatches(manga, batch => db.manga.bulkPut(batch))
        await putInBatches(sourceLinks, batch => db.sourceLinks.bulkPut(batch))
        await putInBatches(chapters, batch => db.chapters.bulkPut(batch))
        await putInBatches(progress, batch => db.progress.bulkPut(batch))
        await putInBatches(historyEvents, batch => db.historyEvents.bulkAdd(batch))
        await putInBatches(versions, batch => db.versions.bulkPut(batch))
        await putInBatches(covers, batch => db.covers.bulkPut(batch))
    }, [...TITLE_STORES, "versions"])
    await updateSettings({ startPage: "library" })
    // A settled library: the app's cover backfill pass (once per 8 hours) has just run.
    await browser.storage.local.set({ lastCoverBackfillAt: Date.now() })

    return fixtureCounts()
}

export async function fixtureCounts(): Promise<FixtureCounts> {
    return {
        manga: await db.manga.count(),
        sourceLinks: await db.sourceLinks.count(),
        chapters: await db.chapters.count(),
        progress: await db.progress.count(),
        historyEvents: await db.historyEvents.count(),
        versions: await db.versions.count(),
        covers: await db.covers.count()
    }
}
