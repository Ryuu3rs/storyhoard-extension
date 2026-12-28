import "fake-indexeddb/auto"
import Dexie from "dexie"
import { IDBObjectStore } from "fake-indexeddb"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AmrDatabase } from "./database"

// The tables the places are read from, as version 0.35.3 has them.
const LIBRARY = "all-mangas-reader"
const RELEASED = {
    manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
    progress: "chapterId, mangaId, updatedAt, completed",
    historyEvents: "++id, mangaId, chapterId, type, occurredAt"
}

async function released(rows: { manga: object[]; progress?: object[]; historyEvents?: object[] }) {
    const db = new Dexie(LIBRARY)
    db.version(15).stores(RELEASED)
    await db.table("manga").bulkAdd(rows.manga)
    await db.table("progress").bulkAdd(rows.progress ?? [])
    await db.table("historyEvents").bulkAdd(rows.historyEvents ?? [])
    db.close()
}

const title = (id: string, sourceId: string, more = {}) => ({
    id,
    title: id,
    sourceId,
    updatedAt: 5,
    notes: "mine",
    ...more
})

beforeEach(() => Dexie.delete(LIBRARY))

describe("updating a library of version 0.35.3", () => {
    it("knows a moved title by what was read of it elsewhere, and leaves every other row alone", async () => {
        const moved = title("one.example:manga:garden", "three.example")
        const others = [
            title("two.example:manga:harbor", "two.example"),
            title("unread.example:manga:lantern", "two.example"),
            { id: "kept", title: "a row with nothing in it" }
        ]
        await released({
            manga: [moved, ...others],
            progress: [
                { chapterId: "two.example:chapter:garden-2:4", mangaId: moved.id },
                { chapterId: "two.example:chapter:harbor:4", mangaId: others[0]!.id }
            ],
            historyEvents: [
                { chapterId: "detected:read.two.example:manga:garden:ext:ch-5", mangaId: moved.id },
                { chapterId: "gone", mangaId: "removed" }
            ]
        })
        const db = new AmrDatabase()
        const formerIds = ["two.example:manga:garden-2", "detected:read.two.example:manga:garden"]
        expect(await db.manga.orderBy("id").toArray()).toEqual(
            [{ ...moved, formerIds }, ...others].sort((a, b) => (a.id < b.id ? -1 : 1))
        )
        expect(await db.manga.where("formerIds").equals(formerIds[0]!).primaryKeys()).toEqual([moved.id])
        db.close()
    })

    it("asks for every table once and writes only what moved, however large the library", async () => {
        const ids = Array.from({ length: 3_000 }, (_, n) => `one.example:manga:series-${n}`)
        const isMoved = (n: number) => n % 100 === 0
        await released({
            manga: ids.map((id, n) => title(id, isMoved(n) ? "two.example" : "one.example")),
            progress: ids.flatMap((mangaId, n) =>
                [1, 2, 3].map(k => ({
                    mangaId,
                    chapterId: `${isMoved(n) ? "old" : "one"}.example:chapter:series-${n}:${k}`
                }))
            )
        })
        const calls = ["get", "getAll", "openCursor", "put"] as const
        const asked = calls.map(name => vi.spyOn(IDBObjectStore.prototype, name))
        const db = new AmrDatabase()
        await db.open()
        const [get, getAll, openCursor, put] = asked.map(({ mock }) => mock.calls.length)
        expect({ openCursor, put }).toEqual({ openCursor: 0, put: 30 })
        expect(get).toBeLessThanOrEqual(30)
        expect(getAll).toBeLessThanOrEqual(6)
        expect(await db.manga.where("formerIds").startsWith("old.example:").count()).toBe(30)
        db.close()
        vi.restoreAllMocks()
    })

    it("finds the same places in a library with many chapters read, without reading them all", async () => {
        const series = Array.from({ length: 40 }, (_, n) => n)
        const places = (n: number): string[] => {
            const site = "one.example"
            if (n % 4 === 0) return [`${site}:manga:tale-${n}`]
            if (n % 4 === 1) return [`old.example:manga:tale-${n}`]
            if (n % 4 === 2) return [`detected:old.example:manga:tale-${n}`, `older.example:manga:tale-${n}`]
            return [`${site}:manga:tale-${n}`, `later.example:manga:tale-${n}`]
        }
        const chapter = (place: string, k: number) =>
            place.startsWith("detected:") ? `${place}:ext:ch-${k}` : `${place.replace(":manga:", ":chapter:")}:${k}`
        const read = series.flatMap(n =>
            places(n).flatMap(place =>
                Array.from({ length: 30 }, (_, k) => ({ mangaId: `t:manga:${n}`, chapterId: chapter(place, k), place }))
            )
        )
        const isMarked = ({ place }: { place: string }) => !place.startsWith("later")
        const bare = Array.from({ length: 30 }, (_, k) => ({
            mangaId: "t:manga:1",
            chapterId: `old.example:chapter:${k}`
        }))
        await released({
            manga: series.map(n => title(`t:manga:${n}`, "one.example", { sourceMangaId: `tale-${n}` })),
            progress: [...read.filter(isMarked), ...bare].map(({ mangaId, chapterId }) => ({ mangaId, chapterId })),
            historyEvents: read.map(({ mangaId, chapterId }) => ({ mangaId, chapterId }))
        })
        const db = new AmrDatabase()
        const found = Object.fromEntries((await db.manga.toArray()).map(({ id, formerIds }) => [id, formerIds]))
        for (const n of series) {
            const wanted = places(n).filter(place => !place.startsWith("one."))
            expect(found[`t:manga:${n}`] ?? [], String(n)).toEqual(wanted)
        }
        db.close()
    })
})
