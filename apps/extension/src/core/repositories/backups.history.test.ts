import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"
import { db, type HistoryEvent, type LibraryManga } from "../db/database"
import { createBackup, importDatabase, restoreBackup } from "./backups"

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
// Nothing was read at a moment of 0.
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
    kept
        .filter(({ at }) => at > 0)
        .map(({ id, at, type = "completed" }) => ({ mangaId: MANGA, chapterId: id, type, occurredAt: at }))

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
    [
        "the other of two chapters with one number",
        [row("a", "vol-1/chapter-1", 1)],
        [row("b", "vol-2/chapter-1", 1), row("a", "vol-1/chapter-1", 1)],
        2
    ],
    [
        "two chapters with one number, both moved since",
        [row("a", "vol-1/chapter-1", 1), row("b", "vol-2/chapter-1", 1)],
        [row("c", "vol-1/chapter-1", 1), row("d", "vol-2/chapter-1", 1)],
        2
    ],
    [
        "one chapter that two of the file look like",
        [row("a", "chapter-11", 11)],
        [row("b", "chapter-11", 11), row("c", "chapter-11-home", 11)],
        2
    ],
    ["nothing, with its double by number", [], [row("a", "vol-1/chapter-1", 1), row("b", "vol-2/chapter-1", 1)], 2],
    ["nothing, with its double by page", [], [row("a", "chapter-11-5-vf", 11), row("b", "chapter-11-5-vf", 11.5)], 2],
    [
        "a row that the file gives to another chapter",
        [row("a", "chapter-11", 11)],
        [row("a", "chapter-5", 5, 0), row("b", "chapter-5", 5)],
        2
    ],
    ["the same id with no row", [{ id: "gone", at: 5 }], [{ id: "gone", at: 5 }], 1],
    // A chapter without a row was read before a change of source.
    ["another id with no row in the library", [{ id: "gone", at: 5 }], [row("b", "chapter-11", 11)], 1],
    ["another id with no row in the file", [row("a", "chapter-11", 11)], [{ id: "gone", at: 5 }], 1],
    ["another id with no row in either", [{ id: "gone", at: 5 }], [{ id: "lost", at: 5 }], 1],
    ["another time, with no row", [row("a", "chapter-11", 11)], [{ id: "gone", at: 6 }], 2],
    ["the start of it, with no row", [row("a", "chapter-11", 11)], [{ id: "gone", at: 5, type: "started" }], 2],
    [
        "its own double with no row",
        [row("a", "chapter-11", 11)],
        [{ id: "gone", at: 5 }, row("a", "chapter-11", 11)],
        1
    ],
    [
        "itself, when the library has its double with no row",
        [{ id: "gone", at: 5 }, row("a", "chapter-11", 11)],
        [row("a", "chapter-11", 11)],
        1
    ],
    [
        "both of one moment, one of them with no row",
        [{ id: "gone", at: 5 }, row("a", "chapter-11", 11)],
        [{ id: "gone", at: 5 }, row("a", "chapter-11", 11)],
        2
    ],
    ["nothing, with another with no row", [], [{ id: "gone", at: 5 }, row("a", "chapter-11", 11)], 2],
    [
        "another of its site with no row",
        [row("a", "chapter-11", 11)],
        [{ id: "reader.example:gone", at: 5 }, row("a", "chapter-11", 11)],
        2
    ],
    [
        "itself, when the library has another of its site with no row",
        [{ id: "reader.example:gone", at: 5 }, row("a", "chapter-11", 11)],
        [row("a", "chapter-11", 11)],
        2
    ],
    [
        "two of one moment with no row in the file, and a third",
        [row("a", "chapter-11", 11), row("b", "chapter-12", 12)],
        [
            { id: "gone", at: 5 },
            { id: "lost", at: 5 },
            { id: "left", at: 5 }
        ],
        3
    ],
    [
        "two of one moment with no row in the library, and a third",
        [
            { id: "gone", at: 5 },
            { id: "lost", at: 5 }
        ],
        [row("a", "chapter-11", 11), row("b", "chapter-12", 12), row("c", "chapter-13", 13)],
        3
    ],
    [
        "the same chapter, when each side lists only the row of the other",
        [{ id: "a", at: 5 }, row("b", "chapter-11", 11, 0)],
        [{ id: "b", at: 5 }, row("a", "read/987", 11, 0)],
        1
    ],
    [
        "another chapter, when each side lists only the row of the other",
        [{ id: "a", at: 5 }, row("b", "chapter-11", 11, 0)],
        [{ id: "b", at: 5 }, row("a", "read/987", 12, 0)],
        2
    ],
    [
        "two of one moment, one with no row on each side",
        [{ id: "gone", at: 5 }, row("b", "chapter-12", 12)],
        [{ id: "lost", at: 5 }, row("a", "chapter-11", 11)],
        2
    ]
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

    it("comes back from a backup of the app beside one of the same number and moment", async () => {
        const pair = [row("a", "vol-1/chapter-1", 1), row("b", "vol-2/chapter-1", 1)]
        await db.manga.put(title)
        await db.chapters.bulkPut(chaptersOf(pair))
        await db.historyEvents.bulkAdd(eventsOf(pair))
        await createBackup("auto")
        await restoreBackup((await db.backups.toArray())[0]!.id!)
        expect((await db.historyEvents.toArray()).map(event => event.chapterId)).toEqual(["a", "b"])
    })

    it("is the one of that moment here when the file's chapter cannot be read", async () => {
        const unread = (id: string) => chaptersOf([row(id, "", undefined)]).map(chapter => ({ ...chapter, url: "" }))
        await db.manga.put(title)
        await db.chapters.bulkPut(unread("a"))
        await db.historyEvents.bulkAdd(eventsOf([row("a", "", undefined)]))
        await importDatabase({
            format: "all-mangas-reader",
            version: 1,
            data: {
                manga: [title],
                sourceLinks: [],
                chapters: unread("b"),
                progress: [],
                historyEvents: eventsOf([row("b", "", undefined)])
            }
        })
        expect((await db.historyEvents.toArray()).map(event => event.chapterId)).toEqual(["a"])
    })
})
