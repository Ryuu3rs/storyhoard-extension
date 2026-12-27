import { expect, it } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { quiet, startWorker } from "../test-support/whole-worker"

const ENTRY = () => import("../../entrypoints/background")
const web = { page: () => undefined }

// A check a test leaves waiting for a page that hangs goes on when its time limit is over, long after the next worker
// has started.
it("a worker the browser stopped writes nothing into the storage of the next one", async () => {
    await startWorker(ENTRY, web)
    const { storage, alarms } = browser
    await storage.local.set({ mine: "first" })
    await startWorker(ENTRY, web)
    const late = [
        storage.local.set({ updateStatus: "late" }),
        storage.local.remove("mine"),
        storage.session.set({ late: true }),
        alarms.create("late", { delayInMinutes: 1 })
    ]
    let went = 0
    for (const write of late) void Promise.resolve(write).then(() => went++)
    await quiet()
    expect(went).toBe(0)
    expect(await fakeBrowser.storage.local.get("updateStatus")).toEqual({})
    expect(await fakeBrowser.storage.session.get("late")).toEqual({})
    expect(await fakeBrowser.alarms.get("late")).toBeUndefined()
    await browser.storage.local.set({ mine: "second" })
    expect(await fakeBrowser.storage.local.get("mine")).toEqual({ mine: "second" })
}, 180_000)
