import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"

// A title that 0.35.3 counted by the ids in its chapter addresses, and a list that does not simply hold them all.

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const { applyUpdateCheckResult } = await import("./library")
const { saveProgress } = await import("./progress")
const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")

const SITE = "ids.example"
const ID = `${SITE}:manga:quiet-garden`
const SERIES = `https://${SITE}/manga/quiet-garden`
const chapter = (n: number, path: string | number): ChapterRecord => ({
    id: `${SITE}:chapter:quiet-garden:${n}`,
    mangaId: ID,
    sourceId: SITE,
    title: `Ch.${n}`,
    url: `${SERIES}/chapter/${path}`,
    sortKey: n
})
const byId = (id: number) => chapter(id, id)
const visited = (id: number) => ({ ...byId(id), id: `${ID}:ext:ch-${id}` })
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
const idOf = (n: number) => 57000 + n
const listOf = (numbers: number[]) => numbers.map(n => chapter(n, idOf(n)))
const readMark = (chapterId: string, updatedAt: number) =>
    ({ chapterId, mangaId: ID, pageIndex: 0, pageCount: 1, completed: true, updatedAt }) as never

const seed = async (rows: ChapterRecord[], read: ChapterRecord, latest: ChapterRecord, marked = [read]) => {
    await db.manga.put({
        ...{ id: ID, title: "Quiet Garden", normalizedTitle: "quiet garden", authors: [], status: "ongoing" },
        ...{ sourceId: SITE, sourceMangaId: "quiet-garden", sourceUrl: SERIES, mangaUrl: SERIES },
        ...{ lastReadChapterNumber: read.sortKey, lastReadChapterId: read.id, lastReadAt: 50 },
        ...{ latestChapterNumber: latest.sortKey, latestChapterId: latest.id, addedAt: 1, updatedAt: 1 }
    })
    await db.chapters.bulkPut([...rows, read])
    await db.progress.bulkPut(marked.map(row => readMark(row.id, 50)))
}
const title = async () => (await db.manga.get(ID))!
const check = async (chapters: ChapterRecord[], profileListed: boolean) => {
    const before = await title()
    const { advanced, stoppedShort } = await applyUpdateCheckResult({
        ...{ mangaId: ID, chapters, latest: chapters.at(-1), profileListed },
        previousLatestChapterId: before.latestChapterId,
        previousLatestChapterNumber: before.latestChapterNumber
    })
    const { lastReadChapterNumber: read, latestChapterNumber: latest } = await title()
    return { read, latest, advanced, stoppedShort }
}

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
})

describe.each([true, false])("a check of a title counted by ids, on an added site: %s", added => {
    it("ids that went past ten thousand while it was read: it stands at the furthest chapter, at no id", async () => {
        const id = (n: number) => 9900 + n * 5
        const rows = upTo(40).map(n => byId(id(n)))
        await seed(rows, byId(id(30)), byId(id(40)), [10, 18, 30].map(id).map(byId))
        const list = upTo(40).map(n => chapter(n, id(n)))
        expect(await check(list, added)).toMatchObject({ read: 30, latest: 40, advanced: false })
    })

    it("an early chapter put up last: the chapters above it are not news", async () => {
        const id = (n: number) => (n === 50 ? 57900 : idOf(n))
        await seed(
            upTo(116).map(n => byId(id(n))),
            byId(id(110)),
            byId(id(50))
        )
        const list = upTo(116).map(n => chapter(n, id(n)))
        expect(await check(list, added)).toMatchObject({ read: 110, latest: 116, advanced: false })
    })

    it("the latest at a new address and one more behind it: that is told", async () => {
        await seed(listOf([]).concat(upTo(116).map(n => byId(idOf(n)))), byId(idOf(110)), byId(idOf(116)))
        const list = [...listOf(upTo(115)), chapter(116, 57200), chapter(117, 57201)]
        expect(await check(list, added)).toMatchObject({ read: 110, latest: 117, advanced: true })
        expect(await check(list, added)).toMatchObject({ latest: 117, advanced: false })
    })

    it("a list cut short, then the whole one: nothing is told, and the next chapter is", async () => {
        await seed(
            upTo(116).map(n => byId(idOf(n))),
            byId(idOf(110)),
            byId(idOf(116))
        )
        expect(await check(listOf(upTo(60)), added)).toMatchObject({ advanced: false })
        expect(await check(listOf(upTo(116)), added)).toMatchObject({ read: 110, latest: 116, advanced: false })
        expect(await check(listOf(upTo(117)), added)).toMatchObject({ read: 110, latest: 117, advanced: true })
    })

    it.each([
        ["listed", byId],
        ["opened", visited]
    ])("the chapter it was read to is gone, once %s: new ones are told, and reading goes on", async (_, rowAt) => {
        const numbers = upTo(116).filter(n => n < 50 || n > 52)
        await seed(
            [...numbers, 50, 51].map(n => byId(idOf(n))),
            rowAt(idOf(52)),
            byId(idOf(116))
        )
        // Which chapter it was, nothing says for sure.
        const kept = { read: idOf(52), stoppedShort: false }
        expect(await check(listOf(numbers), added)).toMatchObject({ ...kept, latest: 116, advanced: false })
        const list = listOf([...numbers, 117])
        expect(await check(list, added)).toMatchObject({ ...kept, latest: 117, advanced: true })
        await saveProgress(readMark(chapter(49, 0).id, Date.now()))
        expect(await check(list, added)).toMatchObject(kept)
        await saveProgress(readMark(chapter(53, 0).id, Date.now()))
        expect(await check(list, added)).toMatchObject({ read: 53, latest: 117, advanced: false })
    })

    it("a series that really has so many chapters, its list cut short: the numbers stay", async () => {
        const at = (n: number) => chapter(n, `chapter-${n}-${80000 + n}`)
        await seed([11998, 11999, 12000].map(at), at(11999), at(12000))
        await check(upTo(60).map(at), added)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 11999 })
        if (added) expect(await title()).toMatchObject({ latestChapterNumber: 12000 })
    })
})

it("a page that shows a few other chapters, then one that shows all: nothing is told", async () => {
    await seed(
        upTo(116).map(n => byId(idOf(n))),
        byId(idOf(110)),
        byId(idOf(116))
    )
    await recordObservedChapters({ mangaId: ID, chapters: listOf([101, 102, 103, 104]) })
    await recordObservedChapters({ mangaId: ID, chapters: listOf(upTo(116)) })
    const { latestChapterAt, latestChapterNumber: latest, lastReadChapterNumber: read } = await title()
    expect({ latestChapterAt, latest, read }).toEqual({ latestChapterAt: undefined, latest: 116, read: 110 })
})
