import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { changeBus, type ChangeBatch } from "../events"
import { db, type LibraryManga } from "../db/database"
import { trackRowWrites, watchRowWrites } from "./row-changes"

const A = "src-a:manga:a"
const B = "src-a:manga:b"

function title(id: string): LibraryManga {
    return {
        id,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "src-a",
        sourceUrl: `https://source-a.test/${id}`
    }
}

function chapter(n: number, mangaId = A): ChapterRecord {
    return {
        id: `${mangaId}:chapter:${n}`,
        mangaId,
        sourceId: "src-a",
        title: `Chapter ${n}`,
        url: `https://source-a.test/${mangaId}/${n}`,
        sortKey: n
    }
}

let batches: ChangeBatch[] = []
let stop: () => void = () => {}

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
    await db.manga.bulkPut([title(A), title(B)])
    await db.chapters.bulkPut([chapter(1), chapter(2)])
    changeBus.flush()
    batches = []
    stop = changeBus.subscribe(batch => batches.push(batch))
})

afterEach(() => {
    changeBus.flush()
    stop()
})

function emitted() {
    changeBus.flush()
    return batches.flat()
}

describe("trackRowWrites", () => {
    it("reports a title's changed rows with the title they belong to", async () => {
        await trackRowWrites([{ table: db.chapters, titles: [A] }], () =>
            db.chapters.bulkPut([chapter(1), { ...chapter(2), title: "Renamed" }, chapter(3)])
        )
        const [event, ...rest] = emitted()
        expect(rest).toEqual([])
        expect(event).toMatchObject({ table: "chapters", ids: [chapter(2).id, chapter(3).id], titleIds: [A] })
        expect(event?.fields).toEqual(expect.arrayContaining(["title", "id", "mangaId", "sortKey"]))
    })

    it("reports nothing when the rows are written back unchanged", async () => {
        await trackRowWrites([{ table: db.chapters, titles: [A] }], () => db.chapters.bulkPut([chapter(1), chapter(2)]))
        expect(emitted()).toEqual([])
    })

    it("names both titles for a row that moved from one to the other", async () => {
        await db.progress.put({
            mangaId: A,
            chapterId: "c1",
            pageIndex: 0,
            pageCount: 1,
            completed: false,
            updatedAt: 1
        })
        changeBus.flush()
        batches = []
        await trackRowWrites([{ table: db.progress, titles: [A, B] }], () =>
            db.progress.where("mangaId").equals(A).modify({ mangaId: B })
        )
        expect(emitted()).toEqual([{ table: "progress", ids: ["c1"], titleIds: [A, B], fields: ["mangaId"] }])
    })

    it("watches a store keyed by title through its primary key", async () => {
        await trackRowWrites([{ table: db.sourceLinks, titles: [A] }], () =>
            db.sourceLinks.put({
                mangaId: A,
                sourceId: "src-a",
                url: "https://source-a.test/a",
                addedAt: 1,
                updatedAt: 1
            })
        )
        const [event] = emitted()
        expect(event).toMatchObject({ table: "sourceLinks", ids: [A], titleIds: [A] })
    })

    it("reports each store on its own, in one batch", async () => {
        await trackRowWrites(
            [
                { table: db.manga, keys: [A] },
                { table: db.chapters, titles: [A] }
            ],
            () =>
                db.transaction("rw", db.manga, db.chapters, async () => {
                    await db.manga.update(A, { rating: 2 })
                    await db.chapters.delete(chapter(1).id)
                })
        )
        expect(emitted().map(event => [event.table, event.ids])).toEqual([
            ["manga", [A]],
            ["chapters", [chapter(1).id]]
        ])
    })

    it("lets a whole-store track cover nested tracks of that store only", async () => {
        await db.transaction("rw", db.manga, db.chapters, () =>
            trackRowWrites([{ table: db.chapters, all: true }], async () => {
                await trackRowWrites([{ table: db.chapters, titles: [A] }], () => db.chapters.clear())
                await trackRowWrites([{ table: db.chapters, titles: [A] }], () =>
                    db.chapters.bulkPut([chapter(1), chapter(2)])
                )
                await trackRowWrites([{ table: db.manga, keys: [B] }], () => db.manga.update(B, { rating: 1 }))
            })
        )
        expect(emitted()).toEqual([{ table: "manga", ids: [B], fields: ["rating"] }])
    })

    it("reports a broad watch as broadly changed, and lets it cover nested tracks of that store", async () => {
        await db.transaction("rw", db.chapters, () =>
            trackRowWrites([{ table: db.chapters, broad: true }], async () => {
                await trackRowWrites([{ table: db.chapters, titles: [A] }], () => db.chapters.clear())
            })
        )
        expect(emitted()).toEqual([{ table: "chapters" }])
    })

    it("skips a store the surrounding transaction cannot write", async () => {
        let ran = false
        await db.transaction("rw", db.manga, () =>
            trackRowWrites([{ table: db.chapters, titles: [A] }], async () => {
                ran = true
            })
        )
        expect(ran).toBe(true)
        expect(emitted()).toEqual([])
    })
})

describe("watchRowWrites", () => {
    afterEach(() => watchRowWrites(undefined))

    it("is told of the writes of one transaction in their order, by one listener for all of them", async () => {
        const told: unknown[] = []
        watchRowWrites(([write]) => void told.push((write?.after.get(A) as LibraryManga | undefined)?.rating))
        let listeners = 0
        await db.transaction("rw", db.manga, async tx => {
            for (const rating of [1, 2, 3, 4, 5]) {
                await trackRowWrites([{ table: db.manga, keys: [A] }], () => db.manga.update(A, { rating }))
            }
            const { complete } = tx.on as unknown as { complete: { subscribers: unknown[] } }
            listeners = complete.subscribers.length
            expect(told).toEqual([])
        })
        expect(told).toEqual([1, 2, 3, 4, 5])
        // One for each change notice, and one for the watcher.
        expect(listeners).toBe(6)
    })

    it("is told nothing of a transaction that was rolled back, and cannot fail one", async () => {
        let times = 0
        watchRowWrites(() => {
            times += 1
            throw new Error("log broken")
        })
        const write = () => trackRowWrites([{ table: db.manga, keys: [A] }], () => db.manga.update(A, { rating: 1 }))
        const undone = db.transaction("rw", db.manga, async () => {
            await write()
            throw new Error("rolled back")
        })
        await expect(undone).rejects.toThrow("rolled back")
        expect(times).toBe(0)

        const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        await db.transaction("rw", db.manga, write)
        expect(times).toBe(1)
        expect((await db.manga.get(A))?.rating).toBe(1)
        expect(emitted()).toHaveLength(1)
        warned.mockRestore()
    })
})
