import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../db/database"

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const { importDatabase } = await import("./backups")

// A chapter of a file takes the row the library has at its page, but only when that is the very same chapter.
const SITE = "reader.example"
const ID = `${SITE}:manga:tower`
const at = (path: string) => `https://${SITE}/tower/${path}`
type Read = { lastReadChapterId?: string; lastReadChapterNumber?: number }

const titleOf = (read: Read = {}): LibraryManga => ({
    ...{ id: ID, title: "Tower", normalizedTitle: "tower", authors: [], status: "unknown", addedAt: 1, updatedAt: 1 },
    ...{ sourceId: SITE, sourceMangaId: "tower", sourceUrl: at("chapter-1"), mangaUrl: `https://${SITE}/tower` },
    ...read
})
const chapter = (id: string, sortKey: number, url: string, sourceId = SITE): ChapterRecord => ({
    ...{ id, mangaId: ID, sourceId, title: `Chapter ${sortKey}`, url, sortKey }
})
const listed = (number: number, path: string) => chapter(`${SITE}:chapter:tower:${number}`, number, at(path))
const opened = (key: string, number: number, path: string) => chapter(`${ID}:ext:${key}`, number, at(path))

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
})

async function hold(chapters: ChapterRecord[], read?: Read) {
    await db.manga.put(titleOf(read))
    await db.archProfiles.put({ id: SITE, profile: {}, importedAt: 1 })
    await db.chapters.bulkPut(chapters)
}
// Imports a file in which these chapters were read, the last one last, and says what the library has then.
async function importRead(chapters: ChapterRecord[], read: ChapterRecord[]) {
    const last = read.at(-1)!
    const marks = read.map(({ id }, i) => ({ mangaId: ID, chapterId: id, updatedAt: 100 + i }))
    const envelope = {
        ...{ format: "all-mangas-reader", version: 1, exportedAt: 1000 },
        data: {
            manga: [titleOf({ lastReadChapterId: last.id, lastReadChapterNumber: last.sortKey })],
            chapters,
            progress: marks.map(mark => ({ ...mark, pageIndex: 0, pageCount: 1, completed: true })),
            historyEvents: marks.map(({ updatedAt, ...mark }) => ({
                ...mark,
                type: "completed",
                occurredAt: updatedAt
            })),
            pageBookmarks: marks.map(({ mangaId, chapterId }) => ({
                ...{ id: `${chapterId}:3`, mangaId, chapterId, pageIndex: 3, addedAt: 1 },
                ...{ mangaTitle: "Tower", chapterTitle: "", chapterUrl: "" }
            }))
        }
    }
    const state = async () => {
        const { lastReadChapterId, lastReadChapterNumber } = (await db.manga.get(ID))!
        return {
            position: [lastReadChapterNumber, lastReadChapterId],
            rows: (await db.chapters.toArray()).map(row => row.id).sort(),
            read: (await db.progress.toArray()).map(row => row.chapterId).sort(),
            history: (await db.historyEvents.toArray()).map(row => row.chapterId).sort(),
            marks: (await db.pageBookmarks.toArray()).map(row => row.id).sort()
        }
    }
    await importDatabase(JSON.parse(JSON.stringify(envelope)))
    const once = await state()
    await importDatabase(JSON.parse(JSON.stringify(envelope)))
    expect(await state()).toEqual(once)
    return once
}
const allOn = (ids: string[]) => ({ read: ids, history: ids, marks: ids.map(id => `${id}:3`).sort() })

it("keeps the number of a chapter that was opened here without one", async () => {
    await hold([opened("3f2a", Infinity, "read/3f2a")])
    const chapter = opened("ch-10", 10, "read/3f2a")
    expect(await importRead([chapter], [chapter])).toEqual({
        position: [10, chapter.id],
        rows: [chapter.id],
        ...allOn([chapter.id])
    })
})

it("moves what was read here without a number onto the number the file has for its page", async () => {
    const [bare, ninth, tenth] = [opened("3f2a", Infinity, "read/3f2a"), opened("ch-9", 9, "read/9b1c")].concat(
        opened("ch-10", 10, "read/3f2a")
    )
    await hold([bare!], { lastReadChapterId: bare!.id })
    const mark = { mangaId: ID, chapterId: bare!.id }
    await db.progress.put({ ...mark, pageIndex: 4, pageCount: 9, completed: true, updatedAt: 500 })
    await db.historyEvents.put({ ...mark, type: "completed", occurredAt: 500 })
    const names = { mangaTitle: "Tower", chapterTitle: "", chapterUrl: "" }
    await db.pageBookmarks.put({ ...mark, ...names, id: `${bare!.id}:3`, pageIndex: 3, addedAt: 1 })
    expect(await importRead([ninth!, tenth!], [ninth!])).toEqual({
        position: [10, tenth!.id],
        rows: [tenth!.id, ninth!.id],
        ...allOn([tenth!.id, ninth!.id])
    })
    expect(await db.progress.get(tenth!.id)).toMatchObject({ pageIndex: 4, pageCount: 9, updatedAt: 500 })
})

it("gives no number to a page that has several chapters in the file", async () => {
    const [bare, first, second] = [opened("read", Infinity, "read"), opened("ch-1", 1, "read")].concat(
        opened("ch-2", 2, "read")
    )
    await hold([bare!])
    expect(await importRead([first!, second!], [first!, second!])).toMatchObject({
        position: [2, second!.id],
        rows: [first!.id, second!.id, bare!.id]
    })
})

it("leaves a title that is read further where it is", async () => {
    const [bare, later] = [opened("3f2a", Infinity, "read/3f2a"), opened("ch-12", 12, "read/12")]
    await hold([bare, later], { lastReadChapterId: later.id, lastReadChapterNumber: 12 })
    const tenth = opened("ch-10", 10, "read/3f2a")
    expect(await importRead([tenth], [tenth])).toEqual({
        position: [12, later.id],
        rows: [tenth.id, later.id],
        ...allOn([tenth.id])
    })
})

it("puts the mark on the chapter with the very address when the library has two at one page", async () => {
    const [en, fr] = [listed(5, "chapter-5?lang=en"), chapter(`${SITE}:chapter:tower:fr-5`, 5, at("chapter-5?lang=fr"))]
    await hold([en, fr])
    const read = opened("ch-5", 5, "chapter-5?lang=en")
    expect(await importRead([read], [read])).toEqual({
        position: [5, en.id],
        rows: [en.id, fr.id],
        ...allOn([en.id])
    })
})

it("leaves the next part of a chapter at its page beside it", async () => {
    const [whole, part] = [listed(5, "p/9470050"), listed(5.5, "p/9470050#part-2")]
    await hold([whole], { lastReadChapterId: whole.id, lastReadChapterNumber: 5 })
    expect(await importRead([whole, part], [whole, part])).toEqual({
        position: [5.5, part.id],
        rows: [whole.id, part.id],
        ...allOn([whole.id, part.id])
    })
})

it("leaves a chapter of the site a title left where it is", async () => {
    const left = chapter("old.example:chapter:tower:5", 5, "https://old.example/tower/chapter-5", "old.example")
    await hold([left, listed(4, "chapter-4")])
    const read = opened("ch-5", 5, "chapter-5")
    expect(await importRead([read], [read])).toMatchObject({
        position: [5, read.id],
        rows: [left.id, listed(4, "").id, read.id],
        ...allOn([read.id])
    })
})
