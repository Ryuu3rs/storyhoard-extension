import { afterEach, describe, expect, it, vi } from "vitest"
import { beginUserSourcesInit, userSourcesReady, userSourcesRegistered } from "./user-sources-ready"

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe("user-sources-ready gate", () => {
    it("stays closed until registration finishes, then opens", async () => {
        let finish!: () => void
        const registration = new Promise<void>(resolve => {
            finish = resolve
        })
        let opened = false
        beginUserSourcesInit(() => registration)
        void userSourcesReady().then(() => (opened = true))

        await Promise.resolve()
        await Promise.resolve()
        expect(opened).toBe(false)

        finish()
        await userSourcesReady()
        expect(opened).toBe(true)
    })

    it("opens (and logs) when registration fails, so handlers are never wedged", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
        await beginUserSourcesInit(() => Promise.reject(new Error("db unavailable")))
        await expect(userSourcesReady()).resolves.toBeUndefined()
        expect(error).toHaveBeenCalled()
    })

    it("opens after a timeout when registration never settles", async () => {
        vi.useFakeTimers()
        beginUserSourcesInit(() => new Promise<void>(() => undefined))
        let opened = false
        void userSourcesReady().then(() => (opened = true))

        await vi.advanceTimersByTimeAsync(4000)
        expect(opened).toBe(false)
        await vi.advanceTimersByTimeAsync(2000)
        expect(opened).toBe(true)
    })
})

describe("whether the added sources registered", () => {
    it("is false before any registration starts", async () => {
        vi.resetModules()
        const fresh = await import("./user-sources-ready")
        await expect(fresh.userSourcesRegistered()).resolves.toBe(false)
    })

    it("is true once registration succeeds", async () => {
        await beginUserSourcesInit(async () => undefined)
        await expect(userSourcesRegistered()).resolves.toBe(true)
    })

    it("is false when registration fails or reports it did not register", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined)
        await beginUserSourcesInit(() => Promise.reject(new Error("db unavailable")))
        await expect(userSourcesRegistered()).resolves.toBe(false)
        await beginUserSourcesInit(async () => false)
        await expect(userSourcesRegistered()).resolves.toBe(false)
    })

    it("is false when the gate opens on the timeout", async () => {
        vi.useFakeTimers()
        beginUserSourcesInit(() => new Promise<void>(() => undefined))
        const registered = userSourcesRegistered()
        await vi.advanceTimersByTimeAsync(6000)
        await expect(registered).resolves.toBe(false)
    })
})
