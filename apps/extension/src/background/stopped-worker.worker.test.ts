import Dexie from "dexie"
import { expect, it } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { startWorker } from "../test-support/whole-worker"

const ENTRY = () => import("../../entrypoints/background")
const web = { page: () => undefined }

// A check that a test leaves waiting for a page that hangs would go on when its time limit is over, long after the next
// worker has started. Like the real code, this asks for `browser` anew at each call.
it("a worker the browser stopped does nothing more once the next one has started", async () => {
    await startWorker(ENTRY, web)
    const went: string[] = []
    const goOn = async (after: string) => {
        went.push(after)
        await browser.storage.local.set({ [after]: true })
        await browser.storage.session.set({ [after]: true })
        await browser.alarms.create(after, { delayInMinutes: 1 })
        went.push(`${after} wrote`)
    }
    const own = new Dexie("own")
    own.version(1).stores({ rows: "id" })
    await own.open()
    const underWay = async () => {
        for (let id = 0; id < 50; id++) await own.table("rows").put({ id })
        await goOn("work under way")
    }
    setTimeout(() => void goOn("a limit"), 4_500)
    setTimeout(() => void goOn("a pause"), 3_900)
    setInterval(() => void goOn("an interval"), 4_200)
    void underWay()

    await startWorker(ENTRY, web)
    await new Promise(resolve => setTimeout(resolve, 5_500))
    expect(went.filter(what => what.endsWith("wrote"))).toEqual([])
    for (const what of ["a limit", "a pause", "an interval", "work under way"]) {
        expect(await fakeBrowser.storage.local.get(what)).toEqual({})
        expect(await fakeBrowser.storage.session.get(what)).toEqual({})
        expect(await fakeBrowser.alarms.get(what)).toBeUndefined()
    }
    await browser.storage.local.set({ mine: "second" })
    expect(await fakeBrowser.storage.local.get("mine")).toEqual({ mine: "second" })
}, 180_000)
