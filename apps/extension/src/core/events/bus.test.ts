import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CHANGE_WINDOW_MS, createChangeBus, mergeChanges } from "./bus"
import type { ChangeBatch } from "./types"

beforeEach(() => {
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
})

describe("mergeChanges", () => {
    it("keeps the union of ids per table", () => {
        expect(
            mergeChanges([
                { table: "manga", ids: ["a"] },
                { table: "manga", ids: ["b", "a"] }
            ])
        ).toEqual([{ table: "manga", ids: ["a", "b"] }])
    })

    it("keeps a broad event broad whichever order it arrives in", () => {
        expect(mergeChanges([{ table: "manga", ids: ["a"] }, { table: "manga" }])).toEqual([{ table: "manga" }])
        expect(mergeChanges([{ table: "manga" }, { table: "manga", ids: ["a"] }])).toEqual([{ table: "manga" }])
    })

    it("merges titleIds and fields the same way", () => {
        expect(
            mergeChanges([
                { table: "chapters", ids: ["c1"], titleIds: ["t1"], fields: ["title"] },
                { table: "chapters", ids: ["c2"], titleIds: ["t2"], fields: ["url"] }
            ])
        ).toEqual([{ table: "chapters", ids: ["c1", "c2"], titleIds: ["t1", "t2"], fields: ["title", "url"] }])
        expect(
            mergeChanges([
                { table: "chapters", ids: ["c1"], titleIds: ["t1"], fields: ["title"] },
                { table: "chapters", ids: ["c2"] }
            ])
        ).toEqual([{ table: "chapters", ids: ["c1", "c2"] }])
    })

    it("keeps every table, in the order each was first touched", () => {
        expect(
            mergeChanges([
                { table: "progress", ids: ["p"] },
                { table: "manga", ids: ["a"] },
                { table: "progress", ids: ["q"] },
                { table: "chapters" }
            ]).map(event => event.table)
        ).toEqual(["progress", "manga", "chapters"])
    })

    it("drops events that name no rows or no fields", () => {
        expect(
            mergeChanges([
                { table: "manga", ids: [] },
                { table: "chapters", fields: [] }
            ])
        ).toEqual([])
    })
})

describe("createChangeBus", () => {
    it("delivers a burst once, after the window, with id sets kept", () => {
        const bus = createChangeBus()
        const batches: ChangeBatch[] = []
        bus.subscribe(batch => batches.push(batch))

        bus.emit({ table: "manga", ids: ["a"] })
        bus.emit({ table: "manga", ids: ["b"] })
        expect(batches).toEqual([])

        vi.advanceTimersByTime(CHANGE_WINDOW_MS)
        expect(batches).toEqual([[{ table: "manga", ids: ["a", "b"] }]])
    })

    it("keeps a broad event broad across a burst", () => {
        const bus = createChangeBus()
        const batches: ChangeBatch[] = []
        bus.subscribe(batch => batches.push(batch))

        bus.emit({ table: "manga", ids: ["a"] })
        bus.emit({ table: "manga" })
        bus.emit({ table: "manga", ids: ["b"] })
        bus.flush()

        expect(batches).toEqual([[{ table: "manga" }]])
    })

    it("delivers every table touched in a burst, not only the last", () => {
        const bus = createChangeBus()
        const batches: ChangeBatch[] = []
        bus.subscribe(batch => batches.push(batch))

        bus.emit([
            { table: "manga", ids: ["a"] },
            { table: "chapters", ids: ["c"], titleIds: ["a"] }
        ])
        bus.emit({ table: "progress", ids: ["c"], titleIds: ["a"] })
        bus.flush()

        expect(batches).toHaveLength(1)
        expect(batches[0]!.map(event => event.table)).toEqual(["manga", "chapters", "progress"])
    })

    it("emits nothing for an empty or no-op emit", () => {
        const bus = createChangeBus()
        const listener = vi.fn()
        bus.subscribe(listener)

        bus.emit([])
        bus.emit({ table: "manga", ids: [] })
        vi.advanceTimersByTime(CHANGE_WINDOW_MS * 4)
        bus.flush()

        expect(listener).not.toHaveBeenCalled()
    })

    it("gives a table-filtered subscriber only its tables and skips batches without them", () => {
        const bus = createChangeBus()
        const chapters = vi.fn()
        bus.subscribe(chapters, ["chapters"])

        bus.emit({ table: "manga", ids: ["a"] })
        bus.flush()
        bus.emit([{ table: "manga", ids: ["a"] }, { table: "chapters" }])
        bus.flush()

        expect(chapters).toHaveBeenCalledTimes(1)
        expect(chapters).toHaveBeenCalledWith([{ table: "chapters" }])
    })

    it("delivers separate bursts as separate batches, in order", () => {
        const bus = createChangeBus()
        const batches: ChangeBatch[] = []
        bus.subscribe(batch => batches.push(batch))

        bus.emit({ table: "manga", ids: ["a"] })
        vi.advanceTimersByTime(CHANGE_WINDOW_MS)
        bus.emit({ table: "manga", ids: ["b"] })
        vi.advanceTimersByTime(CHANGE_WINDOW_MS)

        expect(batches).toEqual([[{ table: "manga", ids: ["a"] }], [{ table: "manga", ids: ["b"] }]])
    })

    it("queues an emit made by a listener for the next batch", () => {
        const bus = createChangeBus()
        const batches: ChangeBatch[] = []
        bus.subscribe(batch => {
            batches.push(batch)
            if (batches.length === 1) bus.emit({ table: "chapters", ids: ["c"] })
        })

        bus.emit({ table: "manga", ids: ["a"] })
        bus.flush()
        expect(batches).toHaveLength(1)
        vi.advanceTimersByTime(CHANGE_WINDOW_MS)
        expect(batches).toEqual([[{ table: "manga", ids: ["a"] }], [{ table: "chapters", ids: ["c"] }]])
    })

    it("keeps delivering to other listeners when one throws", () => {
        const bus = createChangeBus()
        const error = vi.spyOn(console, "error").mockImplementation(() => {})
        const second = vi.fn()
        bus.subscribe(() => {
            throw new Error("boom")
        })
        bus.subscribe(second)

        bus.emit({ table: "manga", ids: ["a"] })
        bus.flush()

        expect(second).toHaveBeenCalledTimes(1)
        expect(error).toHaveBeenCalled()
        error.mockRestore()
    })

    it("stops delivering after unsubscribe", () => {
        const bus = createChangeBus()
        const listener = vi.fn()
        const unsubscribe = bus.subscribe(listener)
        unsubscribe()

        bus.emit({ table: "manga", ids: ["a"] })
        bus.flush()

        expect(listener).not.toHaveBeenCalled()
    })
})
