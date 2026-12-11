import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"
import { MAX_CHAPTER_LINK, isChapterLink } from "./core/chapter-link"
import { db, type LibraryManga } from "./core/db/database"
import { exportDatabase, importDatabase } from "./core/repositories/backups"
import { saveProgress } from "./core/repositories/progress"

// The read chapter's address belongs to the read number. Every write path keeps the pair true: a read stores
// the chapter's address, and any change of the number that names no address clears the old one.

const ID = "demo:manga:night-walker"
const title = (extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: ID,
    title: "Night Walker",
    normalizedTitle: "night walker",
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceUrl: "https://demo.test/series/night-walker",
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
const chapter = (n: number, url = `https://demo.test/night-walker/${n}`) => ({
    id: `demo:chapter:${n}`,
    mangaId: ID,
    sourceId: "demo",
    title: `Chapter ${n}`,
    url,
    sortKey: n
})
const read = (n: number, at: number) =>
    saveProgress({
        mangaId: ID,
        chapterId: `demo:chapter:${n}`,
        pageIndex: 0,
        pageCount: 1,
        completed: true,
        updatedAt: at
    })
const stored = async () => (await db.manga.get(ID))!

beforeEach(async () => {
    await db.manga.clear()
    await db.chapters.clear()
    await db.progress.clear()
})

describe("isChapterLink", () => {
    it("takes only web addresses up to the length the account stores", () => {
        expect(isChapterLink("https://demo.test/c1")).toBe(true)
        expect(isChapterLink("HTTP://demo.test/c1")).toBe(true)
        expect(isChapterLink("javascript:alert(1)")).toBe(false)
        expect(isChapterLink("data:text/html,x")).toBe(false)
        expect(isChapterLink(`https://demo.test/${"a".repeat(MAX_CHAPTER_LINK)}`)).toBe(false)
        expect(isChapterLink(null)).toBe(false)
        expect(isChapterLink("https://")).toBe(false)
        expect(isChapterLink("https://exa mple.test/c1")).toBe(false)
    })
})

describe("the read chapter's link on a library row", () => {
    it("is the address of the chapter a read moves the title to", async () => {
        await db.manga.put(title())
        await db.chapters.bulkPut([chapter(4), chapter(5)])
        await read(5, 100)
        expect(await stored()).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url })
    })

    it("stays when an earlier chapter is read again", async () => {
        await db.manga.put(title())
        await db.chapters.bulkPut([chapter(4), chapter(5)])
        await read(5, 100)
        await read(4, 200)
        expect(await stored()).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url })
    })

    it("moves to another site's address for the same chapter read later", async () => {
        await db.manga.put(title())
        await db.chapters.bulkPut([chapter(5), { ...chapter(5, "https://mirror.test/nw/5"), id: "demo:chapter:5b" }])
        await read(5, 100)
        await saveProgress({
            mangaId: ID,
            chapterId: "demo:chapter:5b",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 200
        })
        expect((await stored()).lastReadChapterUrl).toBe("https://mirror.test/nw/5")
    })

    it("is cleared by a read of a chapter whose address is not a web address", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await db.chapters.put(chapter(6, "blob:demo/6"))
        await read(6, 100)
        const row = await stored()
        expect(row.lastReadChapterNumber).toBe(6)
        expect(row.lastReadChapterUrl).toBeUndefined()
    })

    it("is cleared when the read number changes without one", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await db.manga.update(ID, { lastReadChapterNumber: 9 })
        expect((await stored()).lastReadChapterUrl).toBeUndefined()
    })

    it("is cleared when the read number is cleared", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await db.manga.update(ID, { lastReadChapterNumber: undefined } as unknown as Partial<LibraryManga>)
        expect((await stored()).lastReadChapterUrl).toBeUndefined()
    })

    it("is cleared when a whole row is written back with another number", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        const { lastReadChapterUrl: _link, ...rest } = await stored()
        await db.manga.put({ ...rest, ...(_link ? { lastReadChapterUrl: _link } : {}), lastReadChapterNumber: 7 })
        expect((await stored()).lastReadChapterUrl).toBeUndefined()
    })

    it("stays through writes that leave the number alone", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await db.manga.update(ID, { rating: 4, lastReadChapterNumber: 5 })
        expect((await stored()).lastReadChapterUrl).toBe(chapter(5).url)
    })

    it("stays when an id-sized number is refused and the read number does not move", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await db.manga.update(ID, { lastReadChapterNumber: 664275 })
        expect(await stored()).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url })
    })

    it("is never stored without a number, or when it is not a web address", async () => {
        await db.manga.put(title({ lastReadChapterUrl: chapter(5).url }))
        expect((await stored()).lastReadChapterUrl).toBeUndefined()
        await db.manga.put(title({ id: "b", lastReadChapterNumber: 5, lastReadChapterUrl: "javascript:alert(1)" }))
        expect((await db.manga.get("b"))?.lastReadChapterUrl).toBeUndefined()
        await db.manga.put(title({ lastReadChapterNumber: 5 }))
        await db.manga.update(ID, { lastReadChapterUrl: "javascript:alert(1)" })
        expect((await stored()).lastReadChapterUrl).toBeUndefined()
    })
})

describe("importing a backup over a title", () => {
    const envelope = (m: LibraryManga) => ({ format: "all-mangas-reader", version: 1, data: { manga: [m] } })

    it("takes the link from the copy whose read number wins", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await importDatabase(envelope(title({ lastReadChapterNumber: 9, lastReadChapterUrl: chapter(9).url })))
        expect(await stored()).toMatchObject({ lastReadChapterNumber: 9, lastReadChapterUrl: chapter(9).url })
    })

    it("keeps the link here when this copy is further on", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 9, lastReadChapterUrl: chapter(9).url }))
        await importDatabase(envelope(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url })))
        expect(await stored()).toMatchObject({ lastReadChapterNumber: 9, lastReadChapterUrl: chapter(9).url })
    })

    it("drops the link here when a further copy has none", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        await importDatabase(envelope(title({ lastReadChapterNumber: 9 })))
        const row = await stored()
        expect(row.lastReadChapterNumber).toBe(9)
        expect(row.lastReadChapterUrl).toBeUndefined()
    })

    it("survives an export and a restore into an empty library", async () => {
        await db.manga.put(title({ lastReadChapterNumber: 5, lastReadChapterUrl: chapter(5).url }))
        const file = await exportDatabase()
        await db.manga.clear()
        await importDatabase(JSON.parse(JSON.stringify(file)))
        expect((await stored()).lastReadChapterUrl).toBe(chapter(5).url)
    })
})
