import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import { db } from "../../core/db/database"
import { foldVisitRows, trackExternalChapter } from "../../core/repositories/chapters"

// A chapter opened at an address without a number goes to the chapter the list has at that very page, with all that
// hangs on it, and to no other one.
const ID = "reader.example:manga:tower"
const at = (path: string) => `https://reader.example/manga/tower/${path}`
const listed = (number: number, url: string, id = `${number}`): ChapterRecord =>
    ({ id, mangaId: ID, sourceId: "reader.example", title: `Chapter ${number}`, url, sortKey: number }) as ChapterRecord

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
})

const track = (url: string) =>
    trackExternalChapter({
        url,
        sourceId: "reader.example",
        mangaInfo: { sourceMangaId: "tower", mangaUrl: "https://reader.example/manga/tower" }
    })

async function fold(chapters: ChapterRecord[]) {
    const stored = await db.chapters.toArray()
    const title = (await db.manga.get(ID))!
    await db.chapters.bulkPut(chapters)
    await db.transaction("rw", db.tables, async () => await foldVisitRows(title, stored, chapters))
}

const two = listed(6, at("chapter/9470060"))
const cases: [string, string, ChapterRecord[], string | undefined][] = [
    ["the same address", "chapter/9470050", [listed(5, at("chapter/9470050")), two], "5"],
    ["an address with a page number", "chapter/9470050?page=3", [listed(5, at("chapter/9470050")), two], "5"],
    [
        "one of two languages at one page",
        "chapter/9470050?lang=en",
        [listed(5, at("chapter/9470050?lang=en"), "en"), listed(5, at("chapter/9470050?lang=fr"), "fr")],
        "en"
    ],
    [
        "a chapter with its next part further down the page",
        "chapter/9470050",
        [listed(5, at("chapter/9470050")), listed(5.5, at("chapter/9470050#part-2"))],
        "5"
    ],
    [
        "a chapter with a part of its own address",
        "chapter/9470050",
        [listed(5, at("chapter/9470050")), listed(5.5, at("chapter/9470050?part=2"))],
        "5"
    ],
    ["a folder above it", "chapter/9470050", [listed(5, at("chapter"))], undefined],
    ["an entry without a number", "prologue", [listed(Infinity, at("prologue"), "prologue")], undefined]
]
it.each(cases)(
    "goes to its own chapter or to none, with its mark, bookmark and time: %s",
    async (_, path, list, expected) => {
        await track(at(path))
        const [row] = await db.chapters.toArray()
        expect(row!.sortKey).toBe(Infinity)
        const [mark] = await db.progress.toArray()
        await db.pageBookmarks.put({
            id: `${row!.id}:7`,
            mangaId: ID,
            chapterId: row!.id,
            pageIndex: 7,
            mangaTitle: "Tower",
            chapterTitle: row!.title,
            chapterUrl: row!.url,
            addedAt: 1
        })
        await fold(list)
        const id = expected ?? row!.id
        expect(await db.progress.toArray()).toEqual([{ ...mark, chapterId: id }])
        expect((await db.pageBookmarks.toArray()).map(({ chapterId, pageIndex }) => [chapterId, pageIndex])).toEqual([
            [id, 7]
        ])
        expect((await db.historyEvents.toArray()).every(({ chapterId }) => chapterId === id)).toBe(true)
        const read = expected === undefined ? undefined : 5
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterId: id })
        expect((await db.manga.get(ID))!.lastReadChapterNumber).toBe(read)
        expect(await db.chapters.count()).toBe(list.length + (expected === undefined ? 1 : 0))
    }
)
