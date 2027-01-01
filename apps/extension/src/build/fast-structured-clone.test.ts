import "fake-indexeddb/auto"
import { describe, expect, it } from "vitest"

// The stand-in for the database (test-support/fast-fake-indexeddb.mjs) copies plain values itself. These hold it to what
// the real copy does.
describe("copying a value the way the database does", () => {
    it("keeps plain values and shares nothing with them", () => {
        const row = { id: "a", none: undefined, nothing: null, list: [1, { deep: ["x"] }], big: 5n }
        const copy = structuredClone(row)
        expect(copy).toStrictEqual(row)
        expect(copy.list).not.toBe(row.list)
        expect(copy.list[1]).not.toBe(row.list[1])
    })

    it("keeps dates, maps, bytes, lists with gaps and values that contain themselves", () => {
        const gaps = [1, , 3]
        const self: { me?: unknown } = {}
        self.me = self
        expect(
            structuredClone({ at: new Date(5), map: new Map([[1, 2]]), bytes: new Uint8Array([1, 2]) })
        ).toStrictEqual({
            at: new Date(5),
            map: new Map([[1, 2]]),
            bytes: new Uint8Array([1, 2])
        })
        expect(1 in structuredClone(gaps)).toBe(false)
        const copy = structuredClone(self)
        expect(copy.me).toBe(copy)
        expect(copy).not.toBe(self)
    })

    it("refuses what cannot be stored", () => {
        for (const value of [
            () => 1,
            Symbol("s"),
            { run: () => 1 },
            [Symbol("s")],
            { live: new Proxy({}, {}) },
            new Proxy([1], {})
        ]) {
            expect(() => structuredClone(value)).toThrow(expect.objectContaining({ name: "DataCloneError" }))
        }
    })

    it("ends a signal with the usual error", () => {
        const plain = new AbortController()
        plain.abort()
        expect(plain.signal.reason).toBeInstanceOf(DOMException)
        expect(plain.signal.reason).toMatchObject({
            name: "AbortError",
            message: "This operation was aborted",
            code: 20
        })
        const own = new AbortController()
        own.abort("mine")
        expect(own.signal.reason).toBe("mine")
        expect(Error.stackTraceLimit).toBeGreaterThan(0)
    })
})
