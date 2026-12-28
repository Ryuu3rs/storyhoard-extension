import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../db/database"

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const { importDatabase } = await import("./backups")

// A file and the library can each know a chapter by another address of its page or without its number. After the import
// it is there once, read, and the title stands at its number.
const SITE = "reader.example"
const ID = `${SITE}:manga:tower`
const at = (path: string) => `https://${SITE}/tower/${path}`

const titleOf = (last?: ChapterRecord): LibraryManga => ({
    ...{ id: ID, title: "Tower", normalizedTitle: "tower", authors: [], status: "unknown", addedAt: 1, updatedAt: 1 },
    ...{ sourceId: SITE, sourceMangaId: "tower", sourceUrl: at("chapter-1"), mangaUrl: `https://${SITE}/tower` },
    ...(last && { lastReadChapterId: last.id, lastReadAt: 100 }),
    ...(last && Number.isFinite(last.sortKey) && { lastReadChapterNumber: last.sortKey })
})
const chapter = (id: string, sortKey: number, url: string, sourceId = SITE): ChapterRecord => ({
    ...{ id, mangaId: ID, sourceId, title: `Chapter ${sortKey}`, url, sortKey }
})
const listed = (number: number, path: string) => chapter(`${SITE}:chapter:tower:${number}`, number, at(path))
const opened = (key: string, number: number, url: string) => chapter(`${ID}:ext:${key}`, number, url)
const markOf = ({ id }: ChapterRecord) => ({
    ...{ mangaId: ID, chapterId: id, updatedAt: 100, pageIndex: 0, pageCount: 1, completed: true }
})
const bookmarkOf = ({ id, url }: ChapterRecord, pageIndex: number) => ({
    ...{ id: `${id}:${pageIndex}`, mangaId: ID, chapterId: id, pageIndex, addedAt: 1 },
    ...{ mangaTitle: "Tower", chapterTitle: "", chapterUrl: url }
})

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
    await db.archProfiles.put({ id: SITE, profile: {}, importedAt: 1 })
})

async function hold(chapters: ChapterRecord[], read?: ChapterRecord) {
    await db.manga.put(titleOf(read))
    await db.chapters.bulkPut(chapters)
    if (!read) return
    await db.progress.put(markOf(read))
    await db.pageBookmarks.put(bookmarkOf(read, 7))
}
async function importFile(chapters: ChapterRecord[], read: ChapterRecord) {
    const data = {
        manga: [titleOf(read)],
        chapters,
        progress: [markOf(read)],
        historyEvents: [],
        pageBookmarks: [bookmarkOf(read, 3)]
    }
    const file = { format: "all-mangas-reader", version: 1, exportedAt: 1000, data }
    await importDatabase(JSON.parse(JSON.stringify(file)))
}
const state = async () => {
    const title = (await db.manga.get(ID))!
    return {
        position: [title.lastReadChapterNumber, title.lastReadChapterId],
        rows: (await db.chapters.toArray()).map(row => row.id).sort(),
        read: (await db.progress.toArray()).map(row => row.chapterId).sort(),
        marks: (await db.pageBookmarks.toArray()).map(row => row.id).sort()
    }
}

it.each(["read/3f2a", "read/3f2a?page=2"])(
    "has a chapter once that was opened here without a number: %s",
    async path => {
        const here = opened("3f2a", Infinity, at(path))
        const inFile = opened("ch-10", 10, at("read/3f2a"))
        await hold([here], here)
        const once = {
            position: [10, inFile.id],
            rows: [inFile.id],
            read: [inFile.id],
            marks: [`${inFile.id}:3`, `${inFile.id}:7`]
        }
        await importFile([inFile], inFile)
        expect(await state()).toEqual(once)
        await importFile([inFile], inFile)
        expect(await state()).toEqual(once)
    }
)

it("has it once after a file without the number and one with it, in either order", async () => {
    const [without, numbered] = [opened("3f2a", Infinity, at("read/3f2a")), opened("ch-10", 10, at("read/3f2a"))]
    for (const files of [
        [without, numbered],
        [numbered, without]
    ]) {
        await Promise.all([db.manga, db.chapters, db.progress, db.pageBookmarks].map(table => table.clear()))
        for (const file of files) await importFile([file], file)
        expect(await state()).toMatchObject({ position: [10, numbered.id], rows: [numbered.id], read: [numbered.id] })
    }
})

const OTHER_WAYS = {
    "a slash at the end": at("read/9470050/"),
    "a page of it": at("read/9470050?page=3"),
    "the www address": "https://www.reader.example/tower/read/9470050"
}
it.each(Object.entries(OTHER_WAYS))(
    "takes no id for a number when the file has the chapter twice: %s",
    async (_, url) => {
        const real = listed(5, "read/9470050")
        const misread = opened("ch-9470050", 9_470_050, url)
        await hold([real])
        await importFile([real, misread], misread)
        expect(await state()).toMatchObject({ position: [5, real.id], rows: [real.id], read: [real.id] })
    }
)

// The visits of a followed site go onto its list after this.
it("leaves a part of a chapter that was opened at its page beside it on a site that is not followed", async () => {
    await db.archProfiles.clear()
    const [whole, part] = [listed(5, "read/9470050"), opened("ch-5.5", 5.5, at("read/9470050#part-2"))]
    await hold([whole])
    await importFile([whole, part], part)
    expect(await state()).toMatchObject({ position: [5.5, part.id], rows: [whole.id, part.id], read: [part.id] })
})

it("puts what a file brings on the list of a title that was moved here", async () => {
    const left = [1, 2, 4].map(n =>
        chapter(`old.example:chapter:tower:${n}`, n, `https://old.example/tower/${n}`, "old.example")
    )
    const own = [listed(3, "chapter-3"), listed(4, "chapter-4")]
    await hold([...left, ...own])
    const read = opened("ch-4", 4, at("4-the-gate"))
    await importFile([read], read)
    expect(await state()).toMatchObject({
        position: [4, own[1]!.id],
        rows: [...left, ...own].map(row => row.id).sort(),
        read: [own[1]!.id]
    })
})
