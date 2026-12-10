import "fake-indexeddb/auto"
import Dexie, { type Table } from "dexie"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { afterCommit } from "./after-commit"
import type { ChangeBus } from "./bus"
import type { ChangeEvent } from "./types"

type Row = { id: string; value: number }

class TestDb extends Dexie {
    rows!: Table<Row, string>
    constructor() {
        super("core-events-after-commit")
        this.version(1).stores({ rows: "id" })
    }
}

const testDb = new TestDb()

// Records each emit together with what a fresh read saw at that moment, so a test can tell
// whether the emit happened before or after the write was visible.
function recordingBus(log: string[]) {
    const emits: ChangeEvent[][] = []
    const bus: ChangeBus = {
        emit(events) {
            const list = "table" in events ? [events] : [...events]
            emits.push(list)
            log.push("emit")
        },
        subscribe: () => () => {},
        flush: () => {}
    }
    return { bus, emits }
}

beforeEach(async () => {
    await testDb.rows.clear()
})

afterAll(async () => {
    testDb.close()
    await Dexie.delete("core-events-after-commit")
})

describe("afterCommit", () => {
    it("emits once, after the transaction commits", async () => {
        const log: string[] = []
        const { bus, emits } = recordingBus(log)

        await afterCommit(
            record =>
                testDb.transaction("rw", testDb.rows, async () => {
                    await testDb.rows.put({ id: "a", value: 1 })
                    record({ table: "manga", ids: ["a"] })
                    await testDb.rows.put({ id: "b", value: 2 })
                    record({ table: "manga", ids: ["b"] })
                    log.push("body done")
                }),
            bus
        )

        expect(log).toEqual(["body done", "emit"])
        expect(emits).toEqual([
            [
                { table: "manga", ids: ["a"] },
                { table: "manga", ids: ["b"] }
            ]
        ])
        expect(await testDb.rows.count()).toBe(2)
    })

    it("emits nothing when the transaction rolls back", async () => {
        const { bus, emits } = recordingBus([])

        await expect(
            afterCommit(
                record =>
                    testDb.transaction("rw", testDb.rows, async () => {
                        await testDb.rows.put({ id: "a", value: 1 })
                        record({ table: "manga", ids: ["a"] })
                        throw new Error("rolled back")
                    }),
                bus
            )
        ).rejects.toThrow("rolled back")

        expect(emits).toEqual([])
        expect(await testDb.rows.count()).toBe(0)
    })

    it("emits nothing when the write recorded nothing", async () => {
        const { bus, emits } = recordingBus([])

        const result = await afterCommit(async () => {
            const missing = await testDb.rows.update("nope", { value: 1 })
            return missing
        }, bus)

        expect(result).toBe(0)
        expect(emits).toEqual([])
    })

    it("returns the write's result", async () => {
        const { bus } = recordingBus([])
        const result = await afterCommit(async record => {
            await testDb.rows.put({ id: "a", value: 1 })
            record({ table: "manga", ids: ["a"] })
            return "done"
        }, bus)
        expect(result).toBe("done")
    })

    it("inside an outer transaction, waits for the outer commit", async () => {
        const log: string[] = []
        const { bus, emits } = recordingBus(log)

        await testDb.transaction("rw", testDb.rows, async () => {
            await afterCommit(async record => {
                await testDb.rows.put({ id: "a", value: 1 })
                record({ table: "manga", ids: ["a"] })
            }, bus)
            log.push("inner done")
            await testDb.rows.put({ id: "b", value: 2 })
            log.push("outer body done")
        })

        expect(log).toEqual(["inner done", "outer body done", "emit"])
        expect(emits).toEqual([[{ table: "manga", ids: ["a"] }]])
    })

    it("inside an outer transaction that rolls back, emits nothing", async () => {
        const { bus, emits } = recordingBus([])

        await expect(
            testDb.transaction("rw", testDb.rows, async () => {
                await afterCommit(async record => {
                    await testDb.rows.put({ id: "a", value: 1 })
                    record({ table: "manga", ids: ["a"] })
                }, bus)
                throw new Error("outer failed")
            })
        ).rejects.toThrow("outer failed")

        expect(emits).toEqual([])
        expect(await testDb.rows.count()).toBe(0)
    })

    it("inside a nested sub-transaction, waits for the outermost commit", async () => {
        const log: string[] = []
        const { bus, emits } = recordingBus(log)

        await testDb.transaction("rw", testDb.rows, async () => {
            await testDb.transaction("rw", testDb.rows, async () => {
                await afterCommit(async record => {
                    await testDb.rows.put({ id: "a", value: 1 })
                    record({ table: "manga", ids: ["a"] })
                }, bus)
            })
            log.push("sub-transaction done")
        })

        expect(log).toEqual(["sub-transaction done", "emit"])
        expect(emits).toHaveLength(1)
    })

    it("nested in another afterCommit inside a transaction, keeps the transaction open after it returns", async () => {
        const { bus, emits } = recordingBus([])

        await testDb.transaction("rw", testDb.rows, () =>
            afterCommit(async record => {
                await testDb.rows.get("a")
                await afterCommit(async inner => {
                    await testDb.rows.get("b")
                    await testDb.rows.put({ id: "b", value: 2 })
                    inner({ table: "manga", ids: ["b"] })
                }, bus)
                await testDb.rows.put({ id: "a", value: 1 })
                record({ table: "manga", ids: ["a"] })
            }, bus)
        )

        expect(await testDb.rows.count()).toBe(2)
        expect(
            emits
                .flat()
                .flatMap(event => event.ids)
                .sort()
        ).toEqual(["a", "b"])
    })
})
