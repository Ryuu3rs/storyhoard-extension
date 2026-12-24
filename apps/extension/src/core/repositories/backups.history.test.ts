import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"
import { db, type HistoryEvent, type LibraryManga } from "../db/database"
import { importDatabase } from "./backups"

// Which readings of a file the library already has, when it keeps their chapters under other ids than the file.

const MANGA = "reader.example:manga:demo"
const title: LibraryManga = {
    id: MANGA,
    title: "Demo Title",
    normalizedTitle: "demo title",
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "reader.example",
    sourceUrl: "https://reader.example/manga/demo/chapter-11",
    mangaUrl: "https://reader.example/manga/demo"
}
type Kept = { id: string; ending?: string; number?: number; at: number; type?: HistoryEvent["type"] }
const chaptersOf = (kept: Kept[]) =>
    kept.flatMap(({ id, ending, number }) =>
        ending === undefined
            ? []
            : [
                  {
                      id,
                      mangaId: MANGA,
                      sourceId: "reader.example",
                      title: "Chapter",
                      url: `https://${ending.startsWith("www ") ? "www." : ""}reader.example/manga/demo/${ending.replace("www ", "")}`,
                      sortKey: number ?? Number.POSITIVE_INFINITY
                  }
              ]
    )
const eventsOf = (kept: Kept[]) =>
    kept.map(({ id, at, type = "completed" }) => ({ mangaId: MANGA, chapterId: id, type, occurredAt: at }))

const row = (id: string, ending: string, number: number | undefined, at = 5): Kept => ({
    id,
    ending,
    at,
    ...(number === undefined ? {} : { number })
})
const CASES: [name: string, library: Kept[], file: Kept[], events: number][] = [
    ["the same row", [row("a", "chapter-11", 11)], [row("a", "chapter-11", 11)], 1],
    [
        "a date once read as decimals",
        [row("a", "chapter-11-2024-01-11", 11)],
        [row("b", "chapter-11-2024-01-11", 11.2024)],
        1
    ],
    [
        "a half once filed as the whole one",
        [row("a", "chapter-11-5.html", 11.5)],
        [row("b", "chapter-11-5.html", 11)],
        1
    ],
    ["the www address", [row("a", "chapter-11-5-vf", 11.5)], [row("b", "www chapter-11-5-vf/", 11)], 1],
    ["another address with the same number", [row("a", "chapter-11-home", 11)], [row("b", "chapter-11", 11)], 1],
    ["a page that had no number", [row("a", "read/987", 11)], [row("b", "read/987", undefined)], 1],
    ["another time", [row("a", "chapter-11", 11)], [row("b", "chapter-11", 11, 6)], 2],
    ["the start of it", [row("a", "chapter-11", 11)], [{ ...row("b", "chapter-11", 11), type: "started" }], 2],
    ["another chapter at the same moment", [row("a", "chapter-11", 11)], [row("b", "chapter-12", 12)], 2],
    ["another page without a number", [row("a", "read/987", undefined)], [row("b", "read/988", undefined)], 2],
    [
        "two chapters at one moment, both moved since",
        [row("a", "chapter-11-2024-01-11", 11), row("b", "chapter-12-2024-01-12", 12)],
        [row("c", "chapter-11-2024-01-11", 11.2024), row("d", "chapter-12-2024-01-12", 12.2024)],
        2
    ],
    [
        "two chapters at one moment, one of them read here",
        [row("a", "chapter-11", 11)],
        [row("a", "chapter-11", 11), row("b", "chapter-12", 12)],
        2
    ],
    ["the same id with no row", [{ id: "gone", at: 5 }], [{ id: "gone", at: 5 }], 1],
    ["another id with no row in the library", [{ id: "gone", at: 5 }], [row("b", "chapter-11", 11)], 2],
    ["another id with no row in the file", [row("a", "chapter-11", 11)], [{ id: "gone", at: 5 }], 2]
]

describe("a reading in an imported file", () => {
    beforeEach(async () => {
        await Promise.all(db.tables.map(table => table.clear()))
    })

    it.each(CASES)("beside %s", async (_, library, file, events) => {
        await db.manga.put(title)
        await db.chapters.bulkPut(chaptersOf(library))
        await db.historyEvents.bulkAdd(eventsOf(library))
        const envelope = {
            format: "all-mangas-reader",
            version: 1,
            data: {
                manga: [title],
                sourceLinks: [],
                chapters: chaptersOf(file),
                progress: [],
                historyEvents: eventsOf(file)
            }
        }
        for (const time of ["first", "second"]) {
            await importDatabase(JSON.parse(JSON.stringify(envelope)))
            expect(await db.historyEvents.count(), time).toBe(events)
        }
    })
})
