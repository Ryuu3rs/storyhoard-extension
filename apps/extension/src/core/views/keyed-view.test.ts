import { describe, expect, it, vi } from "vitest"
import { createChangeBus } from "../events"
import { KeyedView, ViewSummary, rowKeys, titleKeys, type KeyedViewSource } from "./keyed-view"

function fakeStore(initial: Record<string, number>) {
    const rows = new Map(Object.entries(initial))
    const source: KeyedViewSource<number> = {
        tables: ["manga"],
        keysOf: event => titleKeys(event),
        loadAll: vi.fn(async () => new Map(rows)),
        load: vi.fn(async (keys: readonly string[]) => {
            const found = new Map<string, number>()
            for (const key of keys) if (rows.has(key)) found.set(key, rows.get(key)!)
            return found
        })
    }
    return { rows, source }
}

describe("KeyedView", () => {
    it("reads nothing until asked, then everything once", async () => {
        const bus = createChangeBus()
        const { source } = fakeStore({ a: 1, b: 2 })
        const view = new KeyedView(source, bus)
        expect(source.loadAll).not.toHaveBeenCalled()

        expect([...(await view.read())]).toEqual([
            ["a", 1],
            ["b", 2]
        ])
        await view.read()
        expect(source.loadAll).toHaveBeenCalledTimes(1)
        expect(source.load).not.toHaveBeenCalled()
    })

    it("reads only the key an event names, and drops a key that is gone", async () => {
        const bus = createChangeBus()
        const { rows, source } = fakeStore({ a: 1, b: 2 })
        const view = new KeyedView(source, bus)
        await view.read()

        rows.set("a", 10)
        rows.delete("b")
        bus.emit([
            { table: "manga", ids: ["a"] },
            { table: "manga", ids: ["b"] }
        ])

        expect(Object.fromEntries(await view.read())).toEqual({ a: 10 })
        expect(source.loadAll).toHaveBeenCalledTimes(1)
        expect(source.load).toHaveBeenCalledWith(["a", "b"])
    })

    it("sees an event still waiting in the bus window", async () => {
        const bus = createChangeBus(10_000)
        const { rows, source } = fakeStore({ a: 1 })
        const view = new KeyedView(source, bus)
        await view.read()

        rows.set("a", 2)
        bus.emit({ table: "manga", ids: ["a"] })

        expect((await view.read()).get("a")).toBe(2)
    })

    it("reads everything again after a broad event or an invalidate", async () => {
        const bus = createChangeBus()
        const { rows, source } = fakeStore({ a: 1 })
        const view = new KeyedView(source, bus)
        await view.read()

        rows.set("c", 3)
        bus.emit({ table: "manga" })
        expect(Object.fromEntries(await view.read())).toEqual({ a: 1, c: 3 })

        view.invalidate()
        await view.read()
        expect(source.loadAll).toHaveBeenCalledTimes(3)
        expect(source.load).not.toHaveBeenCalled()
    })

    it("does no work for an event that touches none of the fields it reads", async () => {
        const bus = createChangeBus()
        const { source } = fakeStore({ a: 1 })
        source.keysOf = event => titleKeys(event, new Set(["title"]))
        const view = new KeyedView(source, bus)
        await view.read()
        const version = view.version

        bus.emit({ table: "manga", ids: ["a"], fields: ["listBaselinePending"] })
        await view.read()

        expect(source.load).not.toHaveBeenCalled()
        expect(view.version).toBe(version)
    })

    it("catches a change made while the first build was reading", async () => {
        const bus = createChangeBus()
        const { rows, source } = fakeStore({ a: 1 })
        const realLoadAll = source.loadAll
        source.loadAll = vi.fn(async () => {
            const read = await realLoadAll()
            rows.set("a", 2)
            bus.emit({ table: "manga", ids: ["a"] })
            return read
        })
        const view = new KeyedView(source, bus)

        expect((await view.read()).get("a")).toBe(2)
    })

    it("shares one build between readers that ask at once", async () => {
        const bus = createChangeBus()
        const { source } = fakeStore({ a: 1 })
        const view = new KeyedView(source, bus)

        await Promise.all([view.read(), view.read(), view.read()])

        expect(source.loadAll).toHaveBeenCalledTimes(1)
    })

    it("tries again on the next read when a load fails", async () => {
        const bus = createChangeBus()
        const { rows, source } = fakeStore({ a: 1 })
        const view = new KeyedView(source, bus)
        await view.read()
        vi.mocked(source.load).mockRejectedValueOnce(new Error("busy"))

        rows.set("a", 5)
        bus.emit({ table: "manga", ids: ["a"] })
        await expect(view.read()).rejects.toThrow("busy")

        expect((await view.read()).get("a")).toBe(5)
    })

    it("stops listening once disposed", async () => {
        const bus = createChangeBus()
        const { source } = fakeStore({ a: 1 })
        const view = new KeyedView(source, bus)
        await view.read()
        view.dispose()

        bus.emit({ table: "manga", ids: ["a"] })
        await view.read()

        expect(source.load).not.toHaveBeenCalled()
    })
})

describe("titleKeys", () => {
    it("names titles by id for the titles and their links, by titleIds for other stores", () => {
        expect(titleKeys({ table: "manga", ids: ["a"] })).toEqual(["a"])
        expect(titleKeys({ table: "sourceLinks", ids: ["a"], titleIds: ["a"] })).toEqual(["a"])
        expect(titleKeys({ table: "progress", ids: ["p1"], titleIds: ["a"] })).toEqual(["a"])
    })

    it("is broad when an event does not say which titles", () => {
        expect(titleKeys({ table: "manga" })).toBe("all")
        expect(titleKeys({ table: "progress", ids: ["p1"] })).toBe("all")
    })

    it("touches nothing when none of the read fields changed", () => {
        expect(titleKeys({ table: "manga", ids: ["a"], fields: ["notes"] }, new Set(["title"]))).toEqual([])
        expect(titleKeys({ table: "manga", ids: ["a"], fields: ["notes", "title"] }, new Set(["title"]))).toEqual(["a"])
        expect(titleKeys({ table: "manga", fields: ["notes"] }, new Set(["title"]))).toEqual([])
    })
})

describe("ViewSummary", () => {
    it("builds again only when a view it reads changed", async () => {
        const bus = createChangeBus()
        const { rows, source } = fakeStore({ a: 1, b: 2 })
        const view = new KeyedView(source, bus)
        const build = vi.fn(async () => [...(await view.read()).values()].reduce((sum, n) => sum + n, 0))
        const total = new ViewSummary([view], build)

        expect(await total.read()).toBe(3)
        expect(await total.read()).toBe(3)
        expect(build).toHaveBeenCalledTimes(1)

        bus.emit({ table: "manga", ids: ["a"], fields: ["notes"] })
        rows.set("a", 1)
        expect(await total.read()).toBe(3)

        rows.set("b", 5)
        bus.emit({ table: "manga", ids: ["b"] })
        expect(await total.read()).toBe(6)
        expect(build).toHaveBeenCalledTimes(3)

        total.invalidate()
        await total.read()
        expect(build).toHaveBeenCalledTimes(4)
    })
})

describe("ViewSummary.invalidate during a build", () => {
    it("builds again after an outside input changed mid-build", async () => {
        const bus = createChangeBus()
        const view = new KeyedView<number>(
            {
                tables: ["manga"],
                keysOf: rowKeys,
                loadAll: async () => new Map([["a", 1]]),
                load: async () => new Map()
            },
            bus
        )
        let input = "before"
        let release!: () => void
        const held = new Promise<void>(resolve => (release = resolve))
        let building!: () => void
        const started = new Promise<void>(resolve => (building = resolve))
        let first = true
        const summary = new ViewSummary([view], async () => {
            const seen = input
            if (first) {
                first = false
                building()
                await held
            }
            return seen
        })

        const inFlight = summary.read()
        await started
        // The outside input changes and its owner says so, as siteAccessChanged() does.
        input = "after"
        summary.invalidate()
        release()
        expect(await inFlight).toBe("before")

        // The invalidate was for a change the in-flight build never saw.
        expect(await summary.read()).toBe("after")
        view.dispose()
    })
})
