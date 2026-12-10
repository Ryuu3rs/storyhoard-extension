import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga } from "../../database"

vi.stubGlobal("browser", fakeBrowser)

const database = await import("../../database")
const { db, rekeyManga, mergeMangaRecords, saveResolvedChapter } = database
const { captureTitle, keepIdsWithTheirNumbers, mergeTitleRows, recordRead } = await import("./titles")
const { libraryMangaSchema } = await import("../../schema")

const HOST = "https://reader.example.invalid"

const title = (id: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: "Night Walker",
    normalizedTitle: "night walker",
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceUrl: `${HOST}/series/night-walker`,
    addedAt: 1,
    updatedAt: 1,
    ...extra
})

const chapter = (mangaId: string, n: number): ChapterRecord => ({
    id: `${mangaId}:chapter:${n}`,
    mangaId,
    sourceId: "demo",
    title: `Chapter ${n}`,
    url: `${HOST}/night-walker/${n}`,
    sortKey: n
})

const link = (mangaId: string): SourceLinkRecord => ({
    mangaId,
    sourceId: "demo",
    url: `${HOST}/series/night-walker`,
    addedAt: 1,
    updatedAt: 1
})

const clocks = {
    readingStatusUpdatedAt: 700,
    progressResetAt: 600,
    latestResetAt: 650,
    displayTitle: "Shown Name",
    displayCoverUrl: "https://covers.example.invalid/c.jpg"
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.sourceLinks.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.backups.clear(),
        db.versions.clear()
    ])
})

// The library holds `live`; a backup file holding `file` is restored over it.
async function restoreOver(live: LibraryManga, file: LibraryManga): Promise<LibraryManga | undefined> {
    await db.manga.put(file)
    const envelope = await database.exportDatabase()
    await db.manga.clear()
    await db.manga.put(live)
    await database.importDatabase(envelope)
    return db.manga.get(live.id)
}

describe("chapter capture (saveResolvedChapter)", () => {
    const capture = (n: number) =>
        saveResolvedChapter({
            manga: {
                id: "t",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 1,
                updatedAt: 2
            },
            chapter: chapter("t", n),
            sourceLink: link("t")
        })

    it("does not lower the latest chapter number when an earlier chapter is revisited", async () => {
        await db.manga.put(title("t", { latestChapterNumber: 10, latestChapterId: "t:chapter:10" }))
        await capture(3)
        expect(await db.manga.get("t")).toMatchObject({ latestChapterNumber: 10, latestChapterId: "t:chapter:10" })
    })

    it("keeps the sync clocks and the account's display overrides", async () => {
        await db.manga.put(title("t", { readingStatus: "dropped", ...clocks }))
        await capture(3)
        expect(await db.manga.get("t")).toMatchObject({ readingStatus: "dropped", ...clocks })
    })
})

describe("rekeyManga merging into a row that already exists", () => {
    it("keeps readingStatus together with its stamp and the display overrides", async () => {
        await db.manga.put(title("demo:manga:new", { readingStatus: "paused", ...clocks }))
        await db.manga.put(title("demo:manga:old"))
        const old = (await db.manga.get("demo:manga:old"))!
        await rekeyManga("demo:manga:old", { ...old, id: "demo:manga:new" }, link("demo:manga:new"))
        expect(await db.manga.get("demo:manga:new")).toMatchObject({ readingStatus: "paused", ...clocks })
    })
})

describe("mergeMangaRecords", () => {
    it("adopts the loser's reading status together with its stamp", async () => {
        await db.manga.put(title("p"))
        await db.manga.put(title("l", { readingStatus: "dropped", readingStatusUpdatedAt: 700 }))
        const merged = await mergeMangaRecords("p", ["l"])
        expect(merged).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: 700 })
    })

    it("takes the loser's status when it was set after the primary's", async () => {
        await db.manga.bulkPut([
            title("p", { readingStatus: "planning", readingStatusUpdatedAt: 100 }),
            title("l", { readingStatus: "paused", readingStatusUpdatedAt: 900 })
        ])
        const merged = await mergeMangaRecords("p", ["l"])
        expect(merged).toMatchObject({ readingStatus: "paused", readingStatusUpdatedAt: 900 })
    })

    it("does not bring back a status the primary cleared later", async () => {
        await db.manga.bulkPut([
            title("p", { readingStatusUpdatedAt: 900 }),
            title("l", { readingStatus: "dropped", readingStatusUpdatedAt: 100 })
        ])
        const merged = await mergeMangaRecords("p", ["l"])
        expect(merged?.readingStatus).toBeUndefined()
        expect(merged?.readingStatusUpdatedAt).toBe(900)
    })
})

describe("mergeTitleRows: the status group", () => {
    it("keeps a later clear on the primary over an older status on the other copy", () => {
        const merged = mergeTitleRows(
            title("p", { readingStatusUpdatedAt: 5000 }),
            title("l", { readingStatus: "dropped", readingStatusUpdatedAt: 3000 }),
            { sameSource: true }
        )
        expect(merged.readingStatus).toBeUndefined()
        expect(merged.readingStatusUpdatedAt).toBe(5000)
    })

    it("keeps the primary's status whole when it has no stamp to compare", () => {
        const merged = mergeTitleRows(
            title("p", { readingStatus: "paused" }),
            title("l", { readingStatus: "dropped", readingStatusUpdatedAt: 800 }),
            { sameSource: true }
        )
        expect(merged.readingStatus).toBe("paused")
        expect(merged).not.toHaveProperty("readingStatusUpdatedAt")
    })

    it("a restored backup does not bring back a status cleared since", async () => {
        const after = await restoreOver(
            title("t", { readingStatusUpdatedAt: 5000 }),
            title("t", { readingStatus: "dropped", readingStatusUpdatedAt: 3000 })
        )
        expect(after?.readingStatus).toBeUndefined()
    })
})

describe("recordRead", () => {
    it("does not clear a status set after the read, so its clock never goes back", () => {
        const current = title("t", {
            lastReadChapterNumber: 9,
            lastReadAt: 900,
            readingStatus: "paused",
            readingStatusUpdatedAt: 5000
        })
        const patch = recordRead(current, { chapterId: "c3", number: 3, url: undefined, at: 4000 })
        expect(patch).not.toHaveProperty("readingStatus")
        expect(patch).not.toHaveProperty("readingStatusUpdatedAt")
    })

    it("re-reading an earlier chapter keeps the position and its time", () => {
        const current = title("t", { lastReadChapterNumber: 9, lastReadChapterId: "c9", lastReadAt: 900 })
        expect(recordRead(current, { chapterId: "c3", number: 3, url: "u3", at: 4000 })).toEqual({})
    })
})

describe("mergeTitleRows: reset stamps and positions", () => {
    it("a same-source merge does not undo a progress reset with a position read before it", () => {
        const merged = mergeTitleRows(
            title("p", { progressResetAt: 5000 }),
            title("l", {
                lastReadChapterNumber: 50,
                lastReadChapterId: "l:chapter:50",
                lastReadChapterUrl: `${HOST}/night-walker/50`,
                lastReadAt: 1000
            }),
            { sameSource: true }
        )
        expect({ reset: merged.progressResetAt, read: merged.lastReadChapterNumber }).toEqual({
            reset: 5000,
            read: undefined
        })
        expect(merged).not.toHaveProperty("lastReadChapterId")
    })

    it("a same-source merge does not undo a latest lowering with a latest detected before it", () => {
        const merged = mergeTitleRows(
            title("p", { latestChapterNumber: 10, latestResetAt: 5000 }),
            title("l", { latestChapterNumber: 80, latestChapterId: "l:chapter:80", latestChapterAt: 1000 }),
            { sameSource: true }
        )
        expect({ reset: merged.latestResetAt, latest: merged.latestChapterNumber }).toEqual({ reset: 5000, latest: 10 })
        expect(merged).not.toHaveProperty("latestChapterId")
    })

    it("a chapter read after the other copy's reset still counts", () => {
        const merged = mergeTitleRows(
            title("p", { progressResetAt: 5000 }),
            title("l", { lastReadChapterNumber: 3, lastReadChapterId: "l:chapter:3", lastReadAt: 6000 }),
            { sameSource: true }
        )
        expect(merged).toMatchObject({ lastReadChapterNumber: 3, lastReadChapterId: "l:chapter:3", lastReadAt: 6000 })
    })
})

describe("keepIdsWithTheirNumbers", () => {
    it("treats 10 and 10.0 alike and keeps a matching id", () => {
        const local = title("t", { lastReadChapterNumber: 9, lastReadChapterId: "x" })
        const patch: Record<string, unknown> = { lastReadChapterNumber: JSON.parse("10.0") }
        keepIdsWithTheirNumbers(local, patch, () => 10)
        expect("lastReadChapterId" in patch).toBe(false)
    })

    it("keeps an id whose chapter has the decimal number and drops a mismatched one", () => {
        const local = title("t", {
            lastReadChapterNumber: 9,
            lastReadChapterId: "r",
            latestChapterNumber: 20,
            latestChapterId: "l"
        })
        const numbers = new Map([
            ["r", 10.5],
            ["l", Number.POSITIVE_INFINITY]
        ])
        const patch: Record<string, unknown> = { lastReadChapterNumber: 10.5, latestChapterNumber: 21 }
        keepIdsWithTheirNumbers(local, patch, id => numbers.get(id))
        expect("lastReadChapterId" in patch).toBe(false)
        expect(patch).toHaveProperty("latestChapterId", undefined)
    })

    it("drops the id when the number is cleared, whether or not its chapter is stored", () => {
        const local = title("t", { lastReadChapterNumber: 1, lastReadChapterId: "quick-add:read" })
        for (const cleared of [undefined, null]) {
            const patch: Record<string, unknown> = { lastReadChapterNumber: cleared }
            keepIdsWithTheirNumbers(local, patch, () => undefined)
            expect(patch).toHaveProperty("lastReadChapterId", undefined)
        }
    })
})

describe("restoring a backup file over the library (importDatabase)", () => {
    it("the file's position from before a source change does not replace the live source's", async () => {
        // library:switch keeps the id and moves the title to another source.
        const live = title("t", {
            sourceId: "other",
            latestChapterNumber: 22,
            latestChapterId: "other:chapter:22",
            lastReadChapterNumber: 9,
            lastReadChapterId: "other:chapter:9",
            chapterNumberingUnreliable: true
        })
        // The old source numbered its chapters another way.
        const file = title("t", {
            latestChapterNumber: 150,
            latestChapterId: "t:chapter:150",
            lastReadChapterNumber: 140,
            lastReadChapterId: "t:chapter:140",
            lastReadChapterUrl: `${HOST}/night-walker/140`
        })
        const after = (await restoreOver(live, file))!
        expect(after).toMatchObject({
            sourceId: "other",
            latestChapterNumber: 22,
            latestChapterId: "other:chapter:22",
            lastReadChapterNumber: 9,
            lastReadChapterId: "other:chapter:9"
        })
    })

    it("an older file does not append the stale version of an edited note", async () => {
        const after = await restoreOver(
            title("t", { notes: "Good art, great ending" }),
            title("t", { notes: "Good art" })
        )
        expect(after?.notes).toBe("Good art, great ending")
    })

    it("a file's note fills a title with none, and restoring it again does not grow it", async () => {
        await db.manga.put(title("t", { notes: "From the file" }))
        const envelope = await database.exportDatabase()
        await db.manga.put(title("t"))
        await database.importDatabase(envelope)
        await database.importDatabase(envelope)
        expect((await db.manga.get("t"))?.notes).toBe("From the file")
    })
})

describe("mergeTitleRows: notes and categories", () => {
    it("joins both copies' notes and unites their categories", () => {
        const merged = mergeTitleRows(
            title("p", { notes: "mine", categories: ["a"] }),
            title("l", { notes: "theirs", categories: ["b"] }),
            { sameSource: true }
        )
        expect(merged.notes).toBe("mine\n\ntheirs")
        expect(merged.categories).toEqual(["a", "b"])
    })

    it("does not repeat the primary's note when the other copy's already holds it", () => {
        const merged = mergeTitleRows(
            title("p", { notes: "Good art" }),
            title("l", { notes: "Good art\n\nSlow middle arc" }),
            { sameSource: true }
        )
        expect(merged.notes).toBe("Good art\n\nSlow middle arc")
    })
})

describe("an old stored row without addedAt", () => {
    const stored = (id: string) => {
        const row = title(id, { updatedAt: 50 })
        delete (row as Partial<LibraryManga>).addedAt
        return row
    }

    it("a capture over it stores a time, not NaN", () => {
        const captured = captureTitle(stored("t"), {
            manga: {
                id: "t",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 5000,
                updatedAt: 5000
            },
            chapter: chapter("t", 3),
            sourceLink: link("t")
        })
        expect(captured.addedAt).toBe(5000)
        expect(libraryMangaSchema.safeParse(captured).success).toBe(true)
    })

    it("a merge with it takes the other copy's time", () => {
        expect(mergeTitleRows(title("p", { addedAt: 7 }), stored("l"), { sameSource: true }).addedAt).toBe(7)
    })

    it("a merge of two such rows falls back to the earlier row clock", () => {
        const other = { ...stored("l"), updatedAt: 40 }
        expect(mergeTitleRows(stored("p"), other, { sameSource: true }).addedAt).toBe(40)
    })
})
