import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { changeBus, type ChangeBatch } from "../events"
import { db, trackAllTitles, trackTitles, type LibraryManga } from "../db/database"
import { updateManga } from "./library"
import { changeEventFor, changedFields } from "./row-changes"

const A = "src-a:manga:a"
const B = "src-a:manga:b"

function title(id: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "src-a",
        sourceUrl: `https://source-a.test/${id}`,
        ...extra
    }
}

let batches: ChangeBatch[] = []
let stop: () => void = () => {}

beforeEach(async () => {
    await db.manga.clear()
    await db.manga.bulkPut([title(A), title(B)])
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

describe("changedFields", () => {
    it("names only the fields whose value moved", () => {
        expect(changedFields(title(A), title(A))).toEqual([])
        expect(changedFields(title(A), title(A, { rating: 3, updatedAt: 2 })).sort()).toEqual(
            ["rating", "updatedAt"].sort()
        )
        expect(changedFields(title(A, { categories: ["x"] }), title(A, { categories: ["x"] }))).toEqual([])
        expect(changedFields(title(A, { notes: "n" }), title(A))).toEqual(["notes"])
    })

    it("counts every field of a row that appeared or went away", () => {
        expect(changedFields(undefined, title(A)).sort()).toEqual(Object.keys(title(A)).sort())
        expect(changedFields(title(A), undefined).sort()).toEqual(Object.keys(title(A)).sort())
        expect(changedFields(undefined, undefined)).toEqual([])
    })

    it("builds no event when no row changed", () => {
        expect(changeEventFor("manga", new Map([[A, title(A)]]), new Map([[A, title(A)]]))).toBeNull()
    })
})

describe("trackTitles", () => {
    it("reports the changed row and fields once the write commits", async () => {
        await trackTitles([A, B], () => db.manga.update(A, { rating: 4 }))
        expect(emitted()).toEqual([{ table: "manga", ids: [A], fields: ["rating"] }])
    })

    it("reports nothing when the write changed nothing", async () => {
        await trackTitles([A], () => db.manga.update(A, { title: A }))
        await trackTitles(["src-a:manga:gone"], () => db.manga.update("src-a:manga:gone", { rating: 1 }))
        expect(emitted()).toEqual([])
    })

    it("reports nothing when the write throws", async () => {
        await expect(
            trackTitles([A], async () => {
                await db.manga.update(A, { rating: 4 })
                throw new Error("failed after the write")
            })
        ).rejects.toThrow()
        expect(emitted()).toEqual([])
    })

    it("waits for the outer transaction and reports nothing when it rolls back", async () => {
        await expect(
            db.transaction("rw", db.manga, async () => {
                await trackTitles([A], () => db.manga.update(A, { rating: 4 }))
                expect(emitted()).toEqual([])
                throw new Error("rolled back")
            })
        ).rejects.toThrow("rolled back")
        expect(emitted()).toEqual([])

        await db.transaction("rw", db.manga, () => trackTitles([A], () => db.manga.update(A, { rating: 5 })))
        expect(emitted()).toEqual([{ table: "manga", ids: [A], fields: ["rating"] }])
    })

    it("runs the write without reading titles inside a transaction that cannot hold them", async () => {
        let ran = false
        await db.transaction("rw", db.chapters, () =>
            trackTitles([A], async () => {
                ran = true
            })
        )
        expect(ran).toBe(true)
        expect(emitted()).toEqual([])
    })

    it("names both ids when a row moves to a new key", async () => {
        const C = "src-a:manga:c"
        await trackTitles([A, C], () =>
            db.transaction("rw", db.manga, async () => {
                await db.manga.delete(A)
                await db.manga.put(title(C))
            })
        )
        const [event] = emitted()
        expect(event?.ids).toEqual([A, C])
    })
})

describe("trackAllTitles", () => {
    it("reports only the rows a bulk write changed", async () => {
        await trackAllTitles(() => db.manga.bulkPut([title(A), title(B, { rating: 2 })]))
        expect(emitted()).toEqual([{ table: "manga", ids: [B], fields: ["rating"] }])
    })

    it("reports a cleared table as every row it held", async () => {
        await trackAllTitles(() => db.manga.clear())
        expect(emitted()[0]?.ids?.slice().sort()).toEqual([A, B].sort())
    })

    it("inside a transaction, stands in for nested tracked writes and reports only the end state", async () => {
        await db.transaction("rw", db.manga, () =>
            trackAllTitles(async () => {
                await trackTitles([A, B], () => db.manga.clear())
                await trackTitles([A, B], () => db.manga.bulkPut([title(A), title(B, { rating: 2 })]))
            })
        )
        expect(emitted()).toEqual([{ table: "manga", ids: [B], fields: ["rating"] }])

        await trackTitles([A], () => db.manga.update(A, { rating: 1 }))
        expect(emitted()).toEqual([
            { table: "manga", ids: [B], fields: ["rating"] },
            { table: "manga", ids: [A], fields: ["rating"] }
        ])
    })

    it("reports nothing for a bulk write that changed nothing", async () => {
        await trackAllTitles(() => db.manga.bulkPut([title(A), title(B)]))
        expect(emitted()).toEqual([])
    })
})

describe("a tracked write inside a transaction that aborts", () => {
    it("reports nothing", async () => {
        await expect(
            db.transaction("rw", db.manga, db.sourceLinks, async () => {
                await trackTitles([A], () => db.manga.update(A, { title: "renamed" }))
                await updateManga(A, { notes: "x" } as Partial<LibraryManga>)
                throw new Error("abort")
            })
        ).rejects.toThrow("abort")
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(emitted()).toEqual([])
        expect((await db.manga.get(A))?.title).toBe(A)
    })
})
