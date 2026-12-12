import type { LibraryManga } from "../../core/db/database"

// A deterministic library for the CPU micro-benches: titles, alt names, read progress and statuses spread
// the way a real library spreads them. Hosts are fake (example.invalid).

const WORDS = (
    "the of return tower river crown blade night shadow moon star heaven lord young master hunter guild " +
    "academy knight dragon sky emperor peak reader second life ranker abyss garden winter ember tide"
).split(" ")
const GENRES = ["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Romance", "Mystery", "Horror", "Sports"]
const STATUSES = ["ongoing", "completed", "unknown", "hiatus"] as const
const READING = ["paused", "dropped", "planning"] as const
export const BENCH_NOW = Date.UTC(2026, 11, 1)

export function seededRandom(seed: number): () => number {
    let state = seed >>> 0
    return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32
}

export type BenchTitle = LibraryManga & { altTitles?: string[] }

export function benchLibrary(size: number, seed = 1): BenchTitle[] {
    const random = seededRandom(seed)
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!
    const library: BenchTitle[] = []
    for (let index = 0; index < size; index += 1) {
        const words = Array.from({ length: 2 + Math.floor(random() * 5) }, () => pick(WORDS))
        const title = `${words.map(word => word[0]!.toUpperCase() + word.slice(1)).join(" ")} ${index}`
        const latest = Math.floor(random() * 300)
        const read = random() < 0.15 ? undefined : Math.floor(latest * (0.7 + random() * 0.3))
        const host = `reader-${index % 12}.example.invalid`
        const slug = title.toLowerCase().replace(/\W+/g, "-")
        library.push({
            id: `${host}:${slug}`,
            title,
            normalizedTitle: title.toLowerCase(),
            authors: [],
            status: pick(STATUSES),
            addedAt: BENCH_NOW - Math.floor(random() * 3e10),
            updatedAt: BENCH_NOW - Math.floor(random() * 1e9),
            sourceId: host,
            sourceUrl: `https://${host}/series/${slug}`,
            mangaUrl: `https://${host}/series/${slug}`,
            sourceMangaId: slug,
            latestChapterNumber: latest,
            latestChapterId: `c${latest}`,
            latestChapterAt: BENCH_NOW - Math.floor(random() * 1e9),
            ...(read !== undefined
                ? {
                      lastReadChapterNumber: read,
                      lastReadChapterId: `c${read}`,
                      lastReadAt: BENCH_NOW - Math.floor(random() * 2e10)
                  }
                : {}),
            genres: Array.from({ length: 2 + Math.floor(random() * 4) }, () => pick(GENRES)),
            ...(random() < 0.5 ? { categories: [pick(["fav", "later", "weekly"])] } : {}),
            ...(random() < 0.6 ? { altTitles: [[...words].reverse().join(" "), `Alt ${index} ${pick(WORDS)}`] } : {}),
            ...(random() < 0.1 ? { readingStatus: pick(READING) } : {}),
            ...(random() < 0.05 ? { manualTracking: true } : {}),
            rating: Math.floor(random() * 5) + 1
        })
    }
    return library
}
