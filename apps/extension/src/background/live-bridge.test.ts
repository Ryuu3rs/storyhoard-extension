import "fake-indexeddb/auto"
import { describe, expect, it, vi } from "vitest"
import { CHANGE_TABLES, createChangeBus } from "../core/events"
import { db } from "../database"
import { bridgeChangesToLive, liveFromBatch, TABLE_SCOPES } from "./live-bridge"

describe("live bridge", () => {
    it("names every database table as a change table", () => {
        const missing = db.tables
            .map(table => table.name)
            .filter(name => !(CHANGE_TABLES as readonly string[]).includes(name))
        expect(missing).toEqual([])
    })

    it("maps every change table to scopes", () => {
        expect(Object.keys(TABLE_SCOPES).sort()).toEqual([...CHANGE_TABLES].sort())
    })

    it("publishes the title ids of a manga change", () => {
        expect(liveFromBatch([{ table: "manga", ids: ["a", "b"], fields: ["notes"] }])).toEqual({
            scopes: ["library"],
            mangaIds: ["a", "b"]
        })
    })

    it("takes title ids from titleIds for stores keyed by something else", () => {
        expect(
            liveFromBatch([
                { table: "chapters", ids: ["c1", "c2"], titleIds: ["a"] },
                { table: "progress", ids: ["c1"], titleIds: ["a"] }
            ])
        ).toEqual({ scopes: ["chapters", "progress"], mangaIds: ["a"] })
    })

    it("publishes broad when any part is broad", () => {
        expect(
            liveFromBatch([
                { table: "manga", ids: ["a"] },
                { table: "chapters", ids: ["c1"] }
            ])
        ).toEqual({ scopes: ["library", "chapters"] })
        expect(liveFromBatch([{ table: "manga" }])).toEqual({ scopes: ["library"] })
    })

    it("ignores stores no live page reads, ids included", () => {
        expect(liveFromBatch([{ table: "settings" }])).toBeNull()
        expect(liveFromBatch([{ table: "logs" }, { table: "manga", ids: ["a"] }])).toEqual({
            scopes: ["library"],
            mangaIds: ["a"]
        })
    })

    it("publishes site session changes on their own scope", () => {
        expect(liveFromBatch([{ table: "siteSessions" }])).toEqual({ scopes: ["siteSessions"] })
    })

    it("feeds each bus batch into one live publish", () => {
        const bus = createChangeBus()
        const publish = vi.fn()
        bridgeChangesToLive(bus, publish)

        bus.emit({ table: "manga", ids: ["a"] })
        bus.emit({ table: "chapters", ids: ["c"], titleIds: ["b"] })
        bus.emit({ table: "settings" })
        bus.flush()
        bus.emit({ table: "settings" })
        bus.flush()

        expect(publish).toHaveBeenCalledTimes(1)
        expect(publish).toHaveBeenCalledWith(["library", "chapters"], ["a", "b"])
    })
})
