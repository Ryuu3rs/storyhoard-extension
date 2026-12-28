import "fake-indexeddb/auto"
import Dexie from "dexie"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga, VersionRecord, WorkOverride } from "../db/database"

vi.stubGlobal("browser", fakeBrowser)

const database = await import("../db/database")
const backups = await import("./backups")
const { db } = database
const { rekeyManga, mergeMangaRecords } = await import("./library")
const { saveResolvedChapter } = await import("./chapters")
const { applyLatest, captureTitle, keepIdsWithTheirNumbers, mergeRelinkedTitle, mergeTitleRows, recordRead } =
    await import("./titles")
const { libraryMangaSchema } = await import("../validate")
const { workKeyOf } = await import("../work-identity")
const intents = await import("./titles")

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
    const envelope = await backups.exportDatabase()
    await db.manga.clear()
    await db.manga.put(live)
    await backups.importDatabase(envelope)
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

describe("merging a copy on no site with one that has a site", () => {
    const onSite = (extra: Partial<LibraryManga> = {}) =>
        title("s", { sourceMangaId: "night-walker", mangaUrl: `${HOST}/series/night-walker`, ...extra })
    const nowhere = (sourceId: string, extra: Partial<LibraryManga> = {}) =>
        title("c", { sourceId, sourceUrl: `https://${sourceId}/1`, manualTracking: true, ...extra })
    const { sourceId, sourceUrl, sourceMangaId, mangaUrl } = onSite()
    const site = { sourceId, sourceUrl, sourceMangaId, mangaUrl }

    it.each(["anilist.co", "import", "weeb.ltd"])("from %s keeps the site and is still checked, either way", from => {
        for (const [primary, other] of [
            [nowhere(from), onSite()],
            [onSite(), nowhere(from)]
        ] as const) {
            const merged = mergeTitleRows(primary, other, { sameSource: false })
            expect(merged).toMatchObject({ ...site, id: primary.id })
            expect(merged.manualTracking).toBeUndefined()
        }
    })

    it("keeps manual tracking the reader set on the copy with the site", () => {
        const merged = mergeTitleRows(nowhere("import"), onSite({ manualTracking: true }), { sameSource: false })
        expect(merged.manualTracking).toBe(true)
    })

    it.each([
        [9, 3],
        [3, 9]
    ])("keeps the further of chapters %i and %i", (mine, theirs) => {
        const merged = mergeTitleRows(
            onSite({ lastReadChapterNumber: mine }),
            nowhere("import", { lastReadChapterNumber: theirs }),
            { sameSource: false }
        )
        expect(merged.lastReadChapterNumber).toBe(9)
    })

    it("leaves two copies on different sites as they were", () => {
        const other = title("o", { sourceId: "other", manualTracking: true, lastReadChapterNumber: 9 })
        const merged = mergeTitleRows(onSite({ lastReadChapterNumber: 3 }), other, { sameSource: false })
        expect(merged).toMatchObject({ ...site, manualTracking: true, lastReadChapterNumber: 3 })
    })

    it("moves the chapters, the reading and the source link along, also past a copy on another site", async () => {
        await db.manga.bulkPut([
            nowhere("anilist.co", { lastReadChapterNumber: 1 }),
            onSite({ lastReadChapterNumber: 2 }),
            title("o", { sourceId: "other", lastReadChapterNumber: 50, latestChapterNumber: 60 })
        ])
        await db.sourceLinks.put(link("s"))
        await db.chapters.bulkPut([chapter("s", 1), chapter("s", 2)])
        await db.progress.put({
            chapterId: "s:chapter:2",
            mangaId: "s",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 5
        })
        await mergeMangaRecords("c", ["s", "o"])
        expect(await db.manga.toArray()).toMatchObject([{ id: "c", ...site, lastReadChapterNumber: 2 }])
        expect(await db.sourceLinks.toArray()).toEqual([{ ...link("s"), mangaId: "c" }])
        expect((await db.chapters.toArray()).map(row => [row.id, row.mangaId])).toEqual([
            ["s:chapter:1", "c"],
            ["s:chapter:2", "c"]
        ])
        expect(await db.progress.toArray()).toMatchObject([{ chapterId: "s:chapter:2", mangaId: "c" }])
    })

    it("lets a library file bring a title its site back", async () => {
        const file = await backups.exportDatabase()
        await db.manga.put(nowhere("anilist.co", { rating: 4 }))
        await backups.importDatabase({ ...file, data: { ...file.data, manga: [{ ...onSite(), id: "c" }] } })
        const merged = (await db.manga.get("c"))!
        expect(merged).toMatchObject({ ...site, rating: 4 })
        expect(merged.manualTracking).toBeUndefined()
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

    it("a planning nobody chose yields to what the other copy says, whichever is the primary", () => {
        const opened = title("o", { readingStatus: "planning" })
        const set: Array<Partial<LibraryManga>> = [
            { readingStatus: "dropped", readingStatusUpdatedAt: 800 },
            { readingStatus: "paused" },
            { readingStatusUpdatedAt: 800 }
        ]
        for (const status of set) {
            const mine = title("m", status)
            for (const [primary, other] of [
                [opened, mine],
                [mine, opened]
            ] as const) {
                const merged = mergeTitleRows(primary, other, { sameSource: true })
                expect([merged.readingStatus, merged.readingStatusUpdatedAt]).toEqual([
                    status.readingStatus,
                    status.readingStatusUpdatedAt
                ])
            }
        }
        expect(mergeTitleRows(title("p"), opened, { sameSource: true }).readingStatus).toBe("planning")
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

    // Sync's own rule: a newer reset wins outright. Telling a capture made after the reset apart from a latest
    // from before it needs latest high-water + latest clock (follow-up PR).
    it("a newer lowering on the other copy wins over a latest captured since, as in sync", () => {
        const lowered = title("p", {
            latestChapterNumber: 48,
            latestChapterId: "p:chapter:48",
            latestChapterAt: 500,
            latestResetAt: 1000
        })
        const visited = captureTitle(undefined, {
            manga: {
                id: "l",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 2000,
                updatedAt: 2000
            },
            chapter: chapter("l", 55),
            sourceLink: link("l")
        })
        expect(visited.latestChapterAt).toBeUndefined()
        expect(mergeTitleRows(lowered, visited, { sameSource: true }).latestChapterNumber).toBe(48)
        expect(mergeTitleRows(visited, lowered, { sameSource: true }).latestChapterNumber).toBe(48)
    })

    it("a latest with no detection time, on a row last written before the other copy's lowering, stays out", () => {
        const lowered = title("p", {
            latestChapterNumber: 40,
            latestChapterId: "p:chapter:40",
            latestResetAt: 3000,
            updatedAt: 3000
        })
        const olderCopy = title("l", { latestChapterNumber: 60, updatedAt: 1000 })
        expect(mergeTitleRows(lowered, olderCopy, { sameSource: true }).latestChapterNumber).toBe(40)
        expect(mergeTitleRows(olderCopy, lowered, { sameSource: true }).latestChapterNumber).toBe(40)
    })

    it("a latest with a detection time from before the other copy's lowering stays out, in either order", () => {
        const lowered = title("p", { latestChapterNumber: 40, latestResetAt: 3000 })
        const older = title("l", { latestChapterNumber: 60, latestChapterAt: 2000 })
        expect(mergeTitleRows(lowered, older, { sameSource: true }).latestChapterNumber).toBe(40)
        expect(mergeTitleRows(older, lowered, { sameSource: true }).latestChapterNumber).toBe(40)
    })

    it("an older backup does not bring back a latest the live title lowered on purpose", async () => {
        const after = await restoreOver(
            title("t", {
                latestChapterNumber: 40,
                latestChapterId: "t:chapter:40",
                latestChapterAt: 500,
                latestResetAt: 3000,
                updatedAt: 3000
            }),
            title("t", { latestChapterNumber: 60, latestChapterId: "t:chapter:60", updatedAt: 2000 })
        )
        expect(after?.latestChapterNumber).toBe(40)
    })

    it("a read before the other copy's reset stays out and one after it counts, in either order", () => {
        const reset = title("p", { lastReadChapterNumber: 3, lastReadAt: 1000, progressResetAt: 1000 })
        const before = title("l", { lastReadChapterNumber: 10, lastReadAt: 900 })
        const after = title("l", { lastReadChapterNumber: 10, lastReadAt: 1500 })
        for (const [p, o, want] of [
            [reset, before, 3],
            [before, reset, 3],
            [reset, after, 10],
            [after, reset, 10]
        ] as const) {
            expect(mergeTitleRows(p, o, { sameSource: true }).lastReadChapterNumber).toBe(want)
        }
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

    it("a file from before a Change source keeps the live source's lower read: the numbers do not compare", async () => {
        const after = await restoreOver(
            title("t", { sourceId: "other", lastReadChapterNumber: 5, lastReadAt: 3000, updatedAt: 3000 }),
            title("t", { lastReadChapterNumber: 40, lastReadAt: 2000, updatedAt: 2000 })
        )
        expect(after).toMatchObject({ sourceId: "other", lastReadChapterNumber: 5, lastReadAt: 3000 })
    })

    it("a same-source file with a further read raises the live one", async () => {
        const after = await restoreOver(
            title("t", { lastReadChapterNumber: 5, lastReadAt: 3000, updatedAt: 3000, notes: "Same" }),
            title("t", { lastReadChapterNumber: 40, lastReadAt: 2000, updatedAt: 2000, notes: "Same" })
        )
        expect({ n: after?.lastReadChapterNumber, notes: after?.notes }).toEqual({ n: 40, notes: "Same" })
    })

    it("a file's note the live title lacks is joined, not dropped", async () => {
        const after = await restoreOver(
            title("t", { notes: "Live note", updatedAt: 2000 }),
            title("t", { notes: "Note written on the other profile", updatedAt: 1500 })
        )
        expect(after?.notes).toBe("Live note\n\nNote written on the other profile")
    })

    it("a file's note the live note already holds is not repeated", async () => {
        const after = await restoreOver(
            title("t", { notes: "Good art\n\nSlow middle arc" }),
            title("t", { notes: "Good art" })
        )
        expect(after?.notes).toBe("Good art\n\nSlow middle arc")
    })

    it("restoring a file with another note twice does not grow the note", async () => {
        await db.manga.put(title("t", { notes: "From the file" }))
        const envelope = await backups.exportDatabase()
        await db.manga.put(title("t", { notes: "Live note" }))
        await backups.importDatabase(envelope)
        const once = (await db.manga.get("t"))?.notes
        await backups.importDatabase(envelope)
        expect(once).toBe("Live note\n\nFrom the file")
        expect((await db.manga.get("t"))?.notes).toBe(once)
    })

    it("a file's note fills a title with none, and restoring it again does not grow it", async () => {
        await db.manga.put(title("t", { notes: "From the file" }))
        const envelope = await backups.exportDatabase()
        await db.manga.put(title("t"))
        await backups.importDatabase(envelope)
        await backups.importDatabase(envelope)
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

describe("addedAt", () => {
    it("two rows with addedAt merge to the earlier in either order", () => {
        const a = title("a", { addedAt: 50 })
        const b = title("b", { addedAt: 70 })
        expect(mergeTitleRows(a, b, { sameSource: true }).addedAt).toBe(50)
        expect(mergeTitleRows(b, a, { sameSource: true }).addedAt).toBe(50)
    })
})

describe("addedAt across a capture and a legacy merge", () => {
    it("a capture over a stored row keeps its add time, so a removal after it is not read as a re-add", async () => {
        await db.manga.put(title("t", { addedAt: 1000, updatedAt: 1000 }))
        await saveResolvedChapter({
            manga: {
                id: "t",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 9000,
                updatedAt: 9000
            },
            chapter: chapter("t", 3),
            sourceLink: link("t")
        })
        expect((await db.manga.get("t"))?.addedAt).toBe(1000)
    })

    it("a legacy copy with no addedAt dates a merge from its own clock", () => {
        const legacy = title("l", { updatedAt: 1000 })
        delete (legacy as Partial<LibraryManga>).addedAt
        expect(
            mergeTitleRows(title("p", { addedAt: 2000, updatedAt: 2000 }), legacy, { sameSource: true }).addedAt
        ).toBe(1000)
    })
})

describe("mergeRelinkedTitle", () => {
    it("takes the later read whole with its own time; a read from before the copy's reset stays out", () => {
        const atNewId = title("n", { lastReadChapterNumber: 10, lastReadAt: 1000, lastReadChapterId: "n:chapter:10" })
        const movingLater = title("n", { lastReadChapterNumber: 12, lastReadAt: 2000 })
        const later = mergeRelinkedTitle(movingLater, atNewId)
        expect({ n: later.lastReadChapterNumber, at: later.lastReadAt, id: later.lastReadChapterId }).toEqual({
            n: 12,
            at: 2000,
            id: undefined
        })
        const reset = title("n", { lastReadChapterNumber: 2, lastReadAt: 3000, progressResetAt: 3000 })
        expect(mergeRelinkedTitle(movingLater, reset).lastReadChapterNumber).toBe(2)
    })
})

describe("an old stored row without addedAt", () => {
    const stored = (id: string) => {
        const row = title(id, { updatedAt: 50 })
        delete (row as Partial<LibraryManga>).addedAt
        return row
    }

    it("a capture over it takes the stored row's clock, not the capture time, and never NaN", () => {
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
        // The stored row's own clock proves the title existed by then, so the capture's time is not taken: a
        // removal made elsewhere between the two must still count as a removal, not a re-add.
        expect(captured.addedAt).toBe(50)
        expect(libraryMangaSchema.safeParse(captured).success).toBe(true)
    })

    it("a merge with it takes the earlier of its clock and the other copy's add time", () => {
        expect(mergeTitleRows(title("p", { addedAt: 70 }), stored("l"), { sameSource: true }).addedAt).toBe(50)
    })

    it("a merge with it takes the other copy's time", () => {
        expect(mergeTitleRows(title("p", { addedAt: 7 }), stored("l"), { sameSource: true }).addedAt).toBe(7)
    })

    it("a merge of two such rows falls back to the earlier row clock", () => {
        const other = { ...stored("l"), updatedAt: 40 }
        expect(mergeTitleRows(stored("p"), other, { sameSource: true }).addedAt).toBe(40)
    })
})

describe("captureTitle", () => {
    const visit = (stored: LibraryManga, visited: ChapterRecord) =>
        captureTitle(stored, {
            manga: {
                id: "t",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 5000,
                updatedAt: 5000
            },
            chapter: visited,
            sourceLink: link("t")
        })

    it("an unnumbered or earlier chapter keeps the latest group and addedAt", () => {
        const stored = title("t", {
            latestChapterNumber: 20,
            latestChapterId: "t:chapter:20",
            latestChapterAt: 2000,
            addedAt: 100
        })
        for (const sortKey of [Number.POSITIVE_INFINITY, Number.NaN, 3]) {
            expect(visit(stored, { ...chapter("t", 3), id: "t:chapter:x", sortKey })).toMatchObject({
                latestChapterNumber: 20,
                latestChapterId: "t:chapter:20",
                latestChapterAt: 2000,
                addedAt: 100
            })
        }
    })

    it("an old row without stamps or a chapter link keeps them unset", () => {
        const captured = visit(title("t", { lastReadChapterNumber: 9, readingStatus: "paused" }), chapter("t", 12))
        expect(captured.readingStatus).toBe("paused")
        expect(captured).not.toHaveProperty("readingStatusUpdatedAt")
        expect(captured).not.toHaveProperty("lastReadChapterUrl")
        expect(captured.lastReadChapterNumber).toBe(9)
    })

    it("a stored capture never moves addedAt forward or touches the status stamp", async () => {
        await db.manga.put(title("t", { addedAt: 100, readingStatus: "paused", readingStatusUpdatedAt: 700 }))
        await saveResolvedChapter({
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
        expect(await db.manga.get("t")).toMatchObject({
            addedAt: 100,
            readingStatus: "paused",
            readingStatusUpdatedAt: 700
        })
    })
})

describe("applyLatest", () => {
    it("with no number moves only the id; a lower number stamps a reset", () => {
        expect(applyLatest(20, { chapterId: "x", number: undefined }, 7, { isNew: false })).toEqual({
            latestChapterId: "x"
        })
        expect(applyLatest(20, { chapterId: "x", number: 18 }, 7, { isNew: false })).toEqual({
            latestChapterId: "x",
            latestChapterNumber: 18,
            latestResetAt: 7
        })
    })
})

describe("mergeTitleRows: the read group", () => {
    it("a further same-source copy with a decimal chapter gives its read group whole, with the later time", () => {
        const merged = mergeTitleRows(
            title("p", {
                lastReadChapterNumber: 9,
                lastReadChapterId: "p9",
                lastReadChapterUrl: "u9",
                lastReadAt: 900
            }),
            title("l", { lastReadChapterNumber: 10.5, lastReadChapterId: "o10.5", lastReadAt: 500 }),
            { sameSource: true }
        )
        expect(merged).toMatchObject({ lastReadChapterNumber: 10.5, lastReadChapterId: "o10.5", lastReadAt: 900 })
        expect(merged).not.toHaveProperty("lastReadChapterUrl")
    })
})

describe("merges and reads that must not loop or go back", () => {
    it("a late progress report older than a dropped status leaves the status and its clock", () => {
        const before = title("t", { readingStatus: "dropped", readingStatusUpdatedAt: 3000 })
        const patch = recordRead(before, { chapterId: "c", number: 4, url: undefined, at: 2000 })
        expect("readingStatus" in patch || "readingStatusUpdatedAt" in patch).toBe(false)
    })

    it("a merge takes the later status stamp whole in either order, so a later clear wins", () => {
        const paused = title("p", { readingStatus: "paused", readingStatusUpdatedAt: 500 })
        const clearedLater = title("l", { readingStatusUpdatedAt: 900 })
        for (const [p, o] of [
            [paused, clearedLater],
            [clearedLater, paused]
        ] as const) {
            const merged = mergeTitleRows(p, o, { sameSource: true })
            expect({ s: merged.readingStatus, at: merged.readingStatusUpdatedAt }).toEqual({ s: undefined, at: 900 })
        }
    })

    it("merging the merged row again with either copy changes nothing", () => {
        const a = title("t", {
            lastReadChapterNumber: 9,
            lastReadAt: 900,
            readingStatus: "paused",
            readingStatusUpdatedAt: 700,
            progressResetAt: 600,
            notes: "A"
        })
        const b = title("t", { lastReadChapterNumber: 12, lastReadAt: 1200, readingStatusUpdatedAt: 800, notes: "B" })
        const once = mergeTitleRows(a, b, { sameSource: true })
        expect(mergeTitleRows(once, a, { sameSource: true })).toEqual(once)
        expect(mergeTitleRows(once, b, { sameSource: true })).toEqual(once)
    })
})

describe("the reader's own title edits", () => {
    const AT = 9_000
    const stored = async (extra: Partial<LibraryManga> = {}) => {
        await db.manga.put(title("t", { updatedAt: 100, ...extra }))
    }
    const row = async () => (await db.manga.get("t"))!

    beforeEach(() => {
        vi.spyOn(Date, "now").mockReturnValue(AT)
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("setRating sets the rating with the row clock, and 0 clears it", async () => {
        await stored()
        await intents.setRating("t", 4)
        expect(await row()).toMatchObject({ rating: 4, updatedAt: AT })
        await intents.setRating("t", 0)
        expect(await row()).not.toHaveProperty("rating")
    })

    it("setManualTracking, setOnHold and setNsfw store true or nothing, with the row clock", async () => {
        await stored()
        await intents.setManualTracking("t", true)
        await intents.setOnHold("t", true)
        await intents.setNsfw("t", true)
        expect(await row()).toMatchObject({ manualTracking: true, onHold: true, nsfw: true, updatedAt: AT })
        await intents.setManualTracking("t", false)
        await intents.setOnHold("t", false)
        await intents.setNsfw("t", false)
        const cleared = await row()
        for (const field of ["manualTracking", "onHold", "nsfw"]) expect(cleared).not.toHaveProperty(field)
    })

    it("setCategories trims, drops blanks and repeats, and clears when none are left", async () => {
        await stored({ categories: ["old"] })
        await intents.setCategories("t", [" fav ", "fav", "", "later"])
        expect(await row()).toMatchObject({ categories: ["fav", "later"], updatedAt: AT })
        await intents.setCategories("t", ["  "])
        expect(await row()).not.toHaveProperty("categories")
    })

    it("changeCategories builds on the stored tags, and leaves the clock alone when none of them change", async () => {
        await stored({ categories: ["old"] })
        await intents.changeCategories("t", { remove: ["other"] })
        await intents.changeCategories("t", { add: ["old"] })
        expect((await row()).updatedAt).toBe(100)
        await Promise.all([
            intents.changeCategories("t", { add: ["one"] }),
            intents.changeCategories("t", { add: ["two"] }),
            intents.changeCategories("t", { remove: ["old"] })
        ])
        expect(await row()).toMatchObject({ categories: ["one", "two"], updatedAt: AT })
        await intents.changeCategories("t", { remove: ["one", "two"] })
        expect(await row()).not.toHaveProperty("categories")
    })

    it("changeCategories refuses more tags than an account takes, and still takes tags away", async () => {
        const many = Array.from({ length: 105 }, (_, i) => `tag ${i}`)
        await stored({ categories: many.slice(0, 100) })
        await expect(intents.changeCategories("t", { add: ["one more"] })).rejects.toThrow(
            "A title can have up to 100 tags."
        )
        expect((await row()).categories).toHaveLength(100)
        await stored({ categories: many })
        await intents.changeCategories("t", { remove: ["tag 0"] })
        expect((await row()).categories).toHaveLength(104)
    })

    it("setReadingPrefs changes only the preferences named, and naming none writes nothing", async () => {
        await stored({ pageFit: "width", readerTheme: "dark" })
        await intents.setReadingPrefs("t", {})
        expect((await row()).updatedAt).toBe(100)
        await intents.setReadingPrefs("t", { readingDirection: "rtl", pageFit: undefined })
        const after = await row()
        expect(after).toMatchObject({ readingDirection: "rtl", readerTheme: "dark", updatedAt: AT })
        expect(after).not.toHaveProperty("pageFit")
    })

    it("setReadingStatus writes the status with its own stamp, and a clear keeps the stamp", async () => {
        await stored({ readingStatus: "paused", readingStatusUpdatedAt: 50 })
        await intents.setReadingStatus("t", "dropped")
        expect(await row()).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: AT, updatedAt: AT })
        vi.spyOn(Date, "now").mockReturnValue(AT + 1)
        await intents.setReadingStatus("t", undefined)
        const cleared = await row()
        expect(cleared).not.toHaveProperty("readingStatus")
        expect(cleared).toMatchObject({ readingStatusUpdatedAt: AT + 1, updatedAt: AT + 1 })
    })

    it("setReadingStatus at a given time leaves a status stamped after it as it is", async () => {
        await stored({ readingStatus: "paused", readingStatusUpdatedAt: AT + 10, updatedAt: AT + 10 })
        await intents.setReadingStatus("t", "dropped", AT)
        expect(await row()).toMatchObject({
            readingStatus: "paused",
            readingStatusUpdatedAt: AT + 10,
            updatedAt: AT + 10
        })
    })

    it("setReadingStatus at a given time never moves the row clock back", async () => {
        await stored({ readingStatus: "paused", readingStatusUpdatedAt: 50, updatedAt: AT + 10 })
        await intents.setReadingStatus("t", "dropped", AT)
        expect(await row()).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: AT, updatedAt: AT + 10 })
    })

    it("setReadingStatus at a given time over a status with no stamp replaces it and keeps the row clock", async () => {
        await stored({ readingStatus: "paused", updatedAt: AT + 10 })
        await intents.setReadingStatus("t", "dropped", AT)
        expect(await row()).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: AT, updatedAt: AT + 10 })
    })

    it("setReadingStatus at a given time on a title that is gone creates nothing", async () => {
        await intents.setReadingStatus("t", "paused", AT)
        expect(await db.manga.count()).toBe(0)
    })

    it("moveToManualSource keeps the title as tracked by hand without moving the row clock", async () => {
        await stored({ sourceId: "broken.example.invalid" })
        await intents.moveToManualSource("t")
        expect(await row()).toMatchObject({ sourceId: "manual", manualTracking: true, updatedAt: 100 })
    })

    it("an edit to a title that is gone creates nothing", async () => {
        await intents.setRating("t", 3)
        await intents.setReadingStatus("t", "paused")
        expect(await db.manga.count()).toBe(0)
    })
})

describe("setChapterNumbers", () => {
    const AT = 9_000
    const ID = "demo:manga:t"
    const row = async () => (await db.manga.get(ID))!

    beforeEach(() => {
        vi.spyOn(Date, "now").mockReturnValue(AT)
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("a read typed forward takes its chapter's id and time, and clears a pause with the same stamp", async () => {
        await db.manga.put(
            title(ID, {
                lastReadChapterNumber: 3,
                lastReadChapterId: `${ID}:chapter:3`,
                lastReadAt: 300,
                readingStatus: "paused",
                readingStatusUpdatedAt: 200
            })
        )
        await db.chapters.bulkPut([chapter(ID, 3), chapter(ID, 7)])
        await intents.setChapterNumbers(ID, { lastReadChapterNumber: 7 })
        const after = await row()
        expect(after).toMatchObject({
            lastReadChapterNumber: 7,
            lastReadChapterId: `${ID}:chapter:7`,
            lastReadAt: AT,
            readingStatusUpdatedAt: AT,
            updatedAt: AT
        })
        expect(after).not.toHaveProperty("readingStatus")
        expect(after).not.toHaveProperty("progressResetAt")
    })

    it("a read or latest typed lower carries its reset stamp", async () => {
        await db.manga.put(title(ID, { lastReadChapterNumber: 9, lastReadAt: 900, latestChapterNumber: 20 }))
        await intents.setChapterNumbers(ID, { lastReadChapterNumber: 4, latestChapterNumber: 10 })
        expect(await row()).toMatchObject({
            lastReadChapterNumber: 4,
            progressResetAt: AT,
            latestChapterNumber: 10,
            latestResetAt: AT
        })
    })

    it("blanking the read clears its number, id and time, stamped as a reset", async () => {
        await db.manga.put(
            title(ID, { lastReadChapterNumber: 9, lastReadChapterId: `${ID}:chapter:9`, lastReadAt: 900 })
        )
        await intents.setChapterNumbers(ID, { lastReadChapterNumber: null })
        const after = await row()
        for (const field of ["lastReadChapterNumber", "lastReadChapterId", "lastReadAt"]) {
            expect(after).not.toHaveProperty(field)
        }
        expect(after).toMatchObject({ progressResetAt: AT, updatedAt: AT })
    })

    it("forward: a title already read further is left whole, and says so", async () => {
        const ahead = title(ID, { lastReadChapterNumber: 9, lastReadAt: 900 })
        await db.manga.put(ahead)
        expect(await intents.setChapterNumbers(ID, { lastReadChapterNumber: 4 }, true)).toBe(false)
        expect(await row()).toEqual(ahead)
        expect(await intents.setChapterNumbers(ID, { lastReadChapterNumber: 12 }, true)).toBe(true)
        expect(await row()).toMatchObject({ lastReadChapterNumber: 12, lastReadAt: AT })
        expect(await intents.setChapterNumbers("demo:manga:gone", { lastReadChapterNumber: 2 }, true)).toBe(false)
    })

    it.each(["paused", "dropped"] as const)(
        "forward: a %s title read further loses only that status, at its own chapter and read time",
        async readingStatus => {
            const place = { lastReadChapterNumber: 9.5, lastReadChapterId: `${ID}:chapter:9.5`, progressResetAt: 50 }
            const link = `${HOST}/night-walker/9-5`
            const ahead = title(ID, { ...place, lastReadChapterUrl: link, latestChapterNumber: 4, lastReadAt: 900 })
            await db.manga.put({ ...ahead, readingStatus, readingStatusUpdatedAt: 200 })
            const typed = { lastReadChapterNumber: 4, lastReadChapterId: `${ID}:chapter:4` }
            expect(await intents.setChapterNumbers(ID, typed, true)).toBe("status")
            expect(await row()).toEqual({ ...ahead, readingStatusUpdatedAt: AT, updatedAt: AT })
        }
    )

    it("forward: a further read landing between the check and the write is never undone", async () => {
        await db.manga.put(title(ID, { lastReadChapterNumber: 3 }))
        const get = db.manga.get.bind(db.manga)
        let furtherRead: PromiseLike<unknown> | undefined
        vi.spyOn(db.manga, "get").mockImplementationOnce(((id: string) =>
            get(id).then(stored => {
                furtherRead = Dexie.ignoreTransaction(() => db.manga.update(ID, { lastReadChapterNumber: 9 }))
                return stored
            })) as never)
        const typed = { lastReadChapterNumber: 7, lastReadChapterId: `${ID}:chapter:7` }
        expect(await intents.setChapterNumbers(ID, typed, true)).toBe(true)
        expect(furtherRead).toBeDefined()
        await furtherRead
        expect((await row()).lastReadChapterNumber).toBe(9)
    })

    it("nothing typed writes nothing, and a title that is gone is not created", async () => {
        await db.manga.put(title(ID, { updatedAt: 100 }))
        await intents.setChapterNumbers(ID, {})
        expect((await row()).updatedAt).toBe(100)
        await intents.setChapterNumbers("demo:manga:gone", { lastReadChapterNumber: 2 })
        expect(await db.manga.get("demo:manga:gone")).toBeUndefined()
    })
})

describe("series fields the extension fills in", () => {
    const row = async () => (await db.manga.get("t"))!

    it("setCover replaces the cover address and nothing else", async () => {
        await db.manga.put(title("t", { coverUrl: "https://covers.example.invalid/old.jpg" }))
        await intents.setCover("t", "https://covers.example.invalid/new.jpg")
        expect(await row()).toEqual(title("t", { coverUrl: "https://covers.example.invalid/new.jpg" }))
    })

    it("fillCover writes a cover only to a title without one, and leaves its clock", async () => {
        const found = "https://covers.example.invalid/found.jpg"
        await db.manga.put(title("t"))
        expect(await intents.fillCover("t", found)).toBe(true)
        expect(await row()).toEqual(title("t", { coverUrl: found }))
        expect(await intents.fillCover("t", "https://covers.example.invalid/other.jpg")).toBe(false)
        expect(await row()).toEqual(title("t", { coverUrl: found }))
        expect(await intents.fillCover("gone", found)).toBe(false)
        expect(await db.manga.get("gone")).toBeUndefined()
    })

    it("setSeriesDetails writes the name with its match key, and the cover, only as given", async () => {
        await db.manga.put(title("t", { title: "night-walker", normalizedTitle: "night-walker" }))
        await intents.setSeriesDetails("t", { name: { title: "Night Walker", normalizedTitle: "night walker" } })
        expect(await row()).toEqual(title("t"))
        await intents.setSeriesDetails("t", { coverUrl: "https://covers.example.invalid/n.jpg" })
        expect(await row()).toEqual(title("t", { coverUrl: "https://covers.example.invalid/n.jpg" }))
    })

    it("dropPlaceholderChapter forgets the placeholder's id and points the title at its series page", async () => {
        await db.manga.put(title("t", { latestChapterId: "t:pending", sourceUrl: `${HOST}/series/night-walker/x` }))
        await intents.dropPlaceholderChapter("t", `${HOST}/series/night-walker`)
        const after = await row()
        expect(after).not.toHaveProperty("latestChapterId")
        expect(after.sourceUrl).toBe(`${HOST}/series/night-walker`)
        expect(after.updatedAt).toBe(1)
    })
})

describe("what AniList gives a title", () => {
    const row = async () => (await db.manga.get("t"))!

    it("setAnilistId stores the id alone, without stamping the metadata pass", async () => {
        await db.manga.put(title("t"))
        await intents.setAnilistId("t", 4242)
        expect(await row()).toEqual(title("t", { anilistId: 4242 }))
    })

    it("dropRemovedFromAniList drops the title with the status's own stamp and keeps the row clock", async () => {
        await db.manga.put(title("t", { readingStatus: "paused", readingStatusUpdatedAt: 10 }))
        expect(await intents.dropRemovedFromAniList("t", 5000)).toBe(true)
        expect(await row()).toEqual(title("t", { readingStatus: "dropped", readingStatusUpdatedAt: 5000 }))
    })

    it("dropRemovedFromAniList on a title that is gone creates nothing", async () => {
        expect(await intents.dropRemovedFromAniList("t", 5000)).toBe(false)
        expect(await db.manga.count()).toBe(0)
    })

    it("markCompletedFromAniList with AniList's older time does not move the latest's own time back", async () => {
        await db.manga.put(title("t", { latestChapterNumber: 12, latestChapterAt: 6000 }))
        await intents.markCompletedFromAniList("t", 50, 5000)
        expect(await row()).toMatchObject({ latestChapterNumber: 50, latestChapterAt: 6000 })
    })

    it.each([
        ["no reset", undefined, 50],
        ["a reset at 0", 0, 50],
        ["a reset at the completion's time", 5000, 50],
        ["a reset one ms after it", 5001, 10]
    ] as const)("markCompletedFromAniList raises the read over %s as expected", async (_name, resetAt, read) => {
        await db.manga.put(
            title("t", {
                lastReadChapterNumber: 10,
                latestChapterNumber: 12,
                ...(resetAt !== undefined ? { progressResetAt: resetAt } : {})
            })
        )
        await intents.markCompletedFromAniList("t", 50, 5000)
        expect((await row()).lastReadChapterNumber).toBe(read)
    })

    // AniList says "completed" on every sync, also long after the reader set the title back here.
    it.each([
        ["after the entry was completed", 4000, 10],
        ["before the entry was completed", 2999, 50]
    ] as const)("weighs a reset %s against the entry, not against the sync", async (_name, resetAt, read) => {
        await db.manga.put(title("t", { lastReadChapterNumber: 10, latestChapterNumber: 50, progressResetAt: resetAt }))
        await intents.markCompletedFromAniList("t", 50, 5000, 3000)
        expect((await row()).lastReadChapterNumber).toBe(read)
    })

    it("markCompletedFromAniList does not write a title that already is what AniList says", async () => {
        const finished = title("t", { status: "completed", lastReadChapterNumber: 50, latestChapterNumber: 50 })
        for (const stored of [finished, { ...finished, lastReadChapterNumber: 10, progressResetAt: 4000 }]) {
            await db.manga.put(stored)
            await intents.markCompletedFromAniList("t", 50, 5000, 3000)
            expect(await row()).toEqual(stored)
        }
    })

    it("dropRemovedFromAniList leaves a status set after its time as it is", async () => {
        const stored = title("t", { readingStatus: "paused", readingStatusUpdatedAt: 5010 })
        await db.manga.put(stored)
        expect(await intents.dropRemovedFromAniList("t", 5000)).toBe(false)
        expect(await row()).toEqual(stored)
    })
})

describe("what the metadata pass gives a title", () => {
    const row = async () => (await db.manga.get("t"))!

    it("setGenres stores the genres alone", async () => {
        await db.manga.put(title("t"))
        await intents.setGenres("t", ["Action", "Drama"])
        expect(await row()).toEqual(title("t", { genres: ["Action", "Drama"] }))
    })

    it("recordMetadataLookup stamps the lookup and writes only what was found", async () => {
        await db.manga.put(title("t", { status: "unknown", anilistId: 7 }))
        await intents.recordMetadataLookup("t", { status: "completed", genres: ["Drama"] }, 4000)
        expect(await row()).toEqual(
            title("t", { status: "completed", genres: ["Drama"], anilistId: 7, metadataUpdatedAt: 4000 })
        )
    })

    it("a lookup that found nothing still stamps its time", async () => {
        await db.manga.put(title("t"))
        await intents.recordMetadataLookup("t", {}, 4000)
        expect(await row()).toEqual(title("t", { metadataUpdatedAt: 4000 }))
    })
})

describe("a title that gets its real name back (takeCleanName)", () => {
    const SAVED = "[Manga]: Manga Night Walker Read"
    const saved = (id = "demo:manga:a", more: Partial<LibraryManga> = {}) =>
        title(id, { title: SAVED, normalizedTitle: SAVED.toLowerCase(), ...more })
    const real = { title: "Night Walker", normalizedTitle: "night walker" }
    const OLD = "title:manga manga night walker read"
    const NEW = "title:night walker"
    const site = (sourceId: string, workKey: string): VersionRecord => ({
        id: `${sourceId}:x`,
        workKey,
        sourceId,
        sourceMangaId: "x",
        url: `https://${sourceId}.example.invalid/x`,
        languages: ["en"],
        health: "unknown",
        numberingKind: "chapter",
        lastSeenAt: 1,
        observedVia: "mirror-check"
    })
    const pin = (workKey: string, preferredSourceId: string): WorkOverride => ({
        id: `prefer:${workKey}`,
        type: "merge",
        members: [workKey],
        preferredSourceId,
        updatedAt: 5
    })
    const filed = async () => ({
        sites: (await db.versions.toArray()).map(row => [row.sourceId, row.workKey]).sort(),
        pins: await db.workOverrides.toArray()
    })
    const clean = (id = "demo:manga:a") => intents.takeCleanName(id, { title: SAVED }, real)

    beforeEach(() => db.workOverrides.clear())

    it("keeps its other sites and the one its reader prefers", async () => {
        await db.manga.put(saved())
        await db.versions.bulkPut([site("second", OLD), site("third", OLD), site("other", "title:tide singer")])
        await db.workOverrides.bulkPut([pin(OLD, "second"), pin("title:tide singer", "other")])
        expect(workKeyOf(saved())).toBe(OLD)
        expect(await clean()).toBe(true)
        expect(await filed()).toEqual({
            sites: [
                ["other", "title:tide singer"],
                ["second", NEW],
                ["third", NEW]
            ],
            pins: [pin(NEW, "second"), pin("title:tide singer", "other")]
        })
        expect(await db.manga.get("demo:manga:a")).toEqual({ ...saved(), ...real, pageName: "Night Walker" })
    })

    it("also what was filed under its name before its AniList number was known", async () => {
        await db.manga.put(saved(undefined, { anilistId: 7 }))
        await db.versions.bulkPut([site("second", OLD), site("third", "anilist:7")])
        await db.workOverrides.put(pin(OLD, "second"))
        await clean()
        expect(await filed()).toEqual({
            sites: [
                ["second", NEW],
                ["third", "anilist:7"]
            ],
            pins: [pin(NEW, "second")]
        })
    })

    it("takes the place of the name the account made out of the old one, and leaves the account's cover", async () => {
        const shown = { displayTitle: "[Manga] Night Walker" }
        const cover = { displayCoverUrl: `${HOST}/fixed.jpg` }
        await db.manga.put(saved(undefined, { ...shown, ...cover }))
        expect(await intents.takeCleanName("demo:manga:a", { title: SAVED, ...shown }, real)).toBe(true)
        const row = await db.manga.get("demo:manga:a")
        expect(row).toEqual({ ...saved(), ...real, ...cover, pageName: "Night Walker" })
    })

    it("does not trade the site already preferred under the real name", async () => {
        await db.manga.bulkPut([saved(), title("demo:manga:b")])
        await db.versions.put(site("second", OLD))
        await db.workOverrides.bulkPut([pin(OLD, "second"), pin(NEW, "third")])
        await clean()
        expect(await filed()).toEqual({ sites: [["second", NEW]], pins: [pin(OLD, "second"), pin(NEW, "third")] })
    })

    it("leaves them where they are until the last title under the old name has the new one", async () => {
        await db.manga.bulkPut([saved(), saved("demo:manga:b")])
        await db.versions.put(site("second", OLD))
        await db.workOverrides.put(pin(OLD, "second"))
        await clean()
        expect(await filed()).toEqual({ sites: [["second", OLD]], pins: [pin(OLD, "second")] })
        await clean("demo:manga:b")
        expect(await filed()).toEqual({ sites: [["second", NEW]], pins: [pin(NEW, "second")] })
    })

    it.each([
        ["the account has a name for by now", saved(undefined, { displayTitle: "My Walker" })],
        ["that has another name by now", title("demo:manga:a", { title: "Walker of Nights" })],
        ["that is gone", undefined]
    ])("writes nothing for a title %s", async (_, row) => {
        if (row) await db.manga.put(row)
        await db.workOverrides.put(pin(OLD, "second"))
        expect(await clean()).toBe(false)
        expect(await db.manga.toArray()).toEqual(row ? [row] : [])
        expect((await filed()).pins).toEqual([pin(OLD, "second")])
    })
})
