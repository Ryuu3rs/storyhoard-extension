import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"

const create = vi.fn(async (_id: string, _notice: { message: string }) => {})
const full = () => new DOMException("The disk is full", "QuotaExceededError")
const named = (name: string, message = "", inner?: unknown) =>
    Object.assign(new Error(message), { name }, inner === undefined ? {} : { inner })
// A background that was started again keeps nothing but the browser's storage.
const newWorker = async () => {
    vi.resetModules()
    return import("./unstored-visit")
}

beforeEach(() => {
    fakeBrowser.reset()
    create.mockClear()
    vi.stubGlobal("browser", {
        storage: fakeBrowser.storage,
        runtime: { getURL: (path: string) => path },
        notifications: { create }
    })
})
afterEach(() => vi.unstubAllGlobals())

describe("a visit that storage would not take", () => {
    it.each([
        ["a full database", full()],
        ["a write the browser took back", named("AbortError", "Transaction aborted", full())],
        ["a write the browser took back without saying why", named("AbortError", "Transaction aborted", null)],
        ["a full storage.local in Firefox", new Error("QuotaExceededError: storage.local API call exceeded its quota")],
        ["a full disk under storage.local in Chromium", new Error("IO error: 000003.log: FILE_ERROR_NO_SPACE")],
        ["a closed database", named("DatabaseClosedError", "Database has been closed")],
        ["a database that does not open", named("OpenFailedError", "Internal error opening backing store")]
    ])("is told for %s", async (_what, error) => {
        await (await newWorker()).visitNotStored(error)
        expect(create.mock.calls.map(([, { message }]) => message)).toEqual([
            "StoryHoard could not save the chapter you opened: your storage is full, or the browser cannot write to it. Free some space, then open the chapter again."
        ])
    })

    it.each([
        ["a site that does not answer", new TypeError("Failed to fetch")],
        ["a request that took too long", new DOMException("The operation was aborted.", "AbortError")],
        ["a site that refuses", named("SourceRequestError", "The source answered 403")],
        ["nothing", undefined]
    ])("is not told for %s", async (_what, error) => {
        await (await newWorker()).visitNotStored(error)
        expect(create).not.toHaveBeenCalled()
    })

    it("is told once, by this background and the next, until one is stored", async () => {
        const first = await newWorker()
        await Promise.all([first.visitNotStored(full()), first.visitNotStored(full())])
        const second = await newWorker()
        await second.visitNotStored(full())
        expect(create).toHaveBeenCalledTimes(1)

        await (await newWorker()).visitStored()
        await second.visitStored()
        await second.visitNotStored(full())
        expect(create).toHaveBeenCalledTimes(2)
    })

    it("takes the place of the notice before when nothing can be kept", async () => {
        vi.spyOn(fakeBrowser.storage.session, "get").mockRejectedValue(new Error("no storage"))
        const worker = await newWorker()
        await worker.visitNotStored(full())
        await worker.visitNotStored(full())
        expect(create).toHaveBeenCalledTimes(1)
        await (await newWorker()).visitNotStored(full())
        expect(new Set(create.mock.calls.map(([id]) => id)).size).toBe(1)
    })
})
