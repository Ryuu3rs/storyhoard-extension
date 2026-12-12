import { describe, expect, it, vi } from "vitest"

// Counts every z.object built, so the test can see which request schemas exist at each point.
const built = vi.hoisted(() => ({ objects: 0, unions: 0 }))
vi.mock("zod", async importOriginal => {
    const actual = await importOriginal<typeof import("zod")>()
    const z = {
        ...actual.z,
        object: ((...args: Parameters<typeof actual.z.object>) => {
            built.objects++
            return actual.z.object(...args)
        }) as typeof actual.z.object,
        discriminatedUnion: ((...args: Parameters<typeof actual.z.discriminatedUnion>) => {
            built.unions++
            return actual.z.discriminatedUnion(...args)
        }) as typeof actual.z.discriminatedUnion
    }
    return { ...actual, z }
})

const { RUNTIME_REQUEST_TYPES, parseRuntimeRequest } = await import("./runtime")

describe("request schemas are built on first use", () => {
    it("builds none at load, one per new type, and nothing for a type already seen", () => {
        expect(built.unions).toBe(0)
        expect(built.objects).toBeLessThan(RUNTIME_REQUEST_TYPES.length)

        const atLoad = built.objects
        parseRuntimeRequest({ type: "library:get", mangaId: "m1" })
        expect(built.objects).toBe(atLoad + 1)
        parseRuntimeRequest({ type: "library:get", mangaId: "m2" })
        parseRuntimeRequest({ type: "library:list" })
        expect(built.objects).toBe(atLoad + 2)
        expect(built.unions).toBe(0)
    })

    it("builds the whole union only to reject a message no type matches", () => {
        expect(() => parseRuntimeRequest({ type: "nope" })).toThrow()
        expect(built.unions).toBe(1)
        expect(() => parseRuntimeRequest({ type: "nope" })).toThrow()
        expect(built.unions).toBe(1)
    })
})
