import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, describe, expect, it } from "vitest"

const db = new Dexie("fast-copies")
db.version(1).stores({ rows: "id, group" })
const rows = db.table("rows")

afterEach(async () => {
    await rows.clear()
})

const ROW = {
    id: "a",
    group: 1,
    list: [1, "two", null, undefined, { deep: [true] }],
    empty: undefined,
    when: new Date(5),
    names: new Map([["x", new Set([1])]]),
    bytes: new Uint8Array([1, 2]),
    huge: Infinity
}

describe("the test database hands out rows as the real one does", () => {
    it("gives back every kind of value it was given", async () => {
        await rows.put(ROW)
        expect(await rows.get("a")).toStrictEqual(ROW)
        expect(await rows.toArray()).toStrictEqual([ROW])
        expect(await rows.where("group").equals(1).toArray()).toStrictEqual([ROW])
    })

    it("keeps a list with holes and a field named __proto__", async () => {
        const holes = Array.from({ length: 1 })
        holes.length = 3
        const odd = JSON.parse('{ "id": "b", "field": { "__proto__": { "x": 1 } } }')
        await rows.bulkPut([{ id: "a", holes }, odd])
        expect((await rows.get("a")).holes).toHaveLength(3)
        expect(1 in (await rows.get("a")).holes).toBe(false)
        expect(Object.keys((await rows.get("b")).field)).toEqual(["__proto__"])
    })

    it("hands out copies, so changing one changes nothing stored", async () => {
        await rows.put({ id: "a", list: [{ n: 1 }] })
        for (const read of [() => rows.get("a"), async () => (await rows.toArray())[0]]) {
            ;(await read()).list[0].n = 2
            expect((await read()).list[0].n).toBe(1)
        }
    })

    it("still refuses to store what the real database refuses", async () => {
        await expect(rows.put({ id: "a", run: () => 1 })).rejects.toThrow()
        await expect(rows.put({ id: "a", state: new Proxy({}, {}) })).rejects.toThrow()
    })

    it("stops at the number of rows asked for", async () => {
        await rows.bulkPut([1, 2, 3].map(n => ({ id: `r${n}` })))
        expect((await rows.limit(2).toArray()).map(row => row.id)).toEqual(["r1", "r2"])
    })
})
