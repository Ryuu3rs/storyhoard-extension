import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")

const DAY = 86_400_000
const HOUR = 3_600_000
const PRUNED_AT = "analyticsPrunedAt"

// Only storage is real. Every other browser API accepts any call and answers with nothing, which is enough
// for the real worker entry point to start.
const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : inert),
    apply: () => Promise.resolve(undefined)
})
vi.stubGlobal(
    "browser",
    new Proxy(
        {},
        { get: (_target, key) => (key === "storage" ? { local: fakeBrowser.storage.local, onChanged: inert } : inert) }
    )
)
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

// Runs the real entry point with fresh modules, as a browser does each time it starts the worker.
async function startWorker() {
    vi.resetModules()
    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    main()
    return (await import("../core/db/database")).db
}

const prunedAt = async () => (await fakeBrowser.storage.local.get(PRUNED_AT))[PRUNED_AT] as number | undefined

let clock = 0

beforeEach(async () => {
    vi.restoreAllMocks()
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    fakeBrowser.reset()
    const { db } = await import("../core/db/database")
    await db.analyticsEvents.clear()
    clock = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => clock)
})

const addOldEvent = async () => {
    const { db } = await import("../core/db/database")
    await db.analyticsEvents.bulkAdd([
        { event: "capture_ok", ts: clock - 100 * DAY },
        { event: "reader_opened", ts: clock }
    ])
}

describe("pruning local analytics events at worker start", { timeout: 60_000 }, () => {
    it("drops old events in a session too short for the 6 h alarm to fire", async () => {
        await addOldEvent()

        const db = await startWorker()

        await vi.waitFor(async () => {
            expect((await db.analyticsEvents.toArray()).map(row => row.event)).toEqual(["reader_opened"])
        })
        await vi.waitFor(async () => expect(await prunedAt()).toBe(clock))
    })

    it("does not prune again on a restart within a day, and does once a day has passed", async () => {
        await startWorker()
        await vi.waitFor(async () => expect(await prunedAt()).toBe(clock))
        const first = clock

        clock += 4 * HOUR
        await addOldEvent()
        const db = await startWorker()
        await new Promise(resolve => setTimeout(resolve, 300))
        expect(await db.analyticsEvents.count()).toBe(2)
        expect(await prunedAt()).toBe(first)

        clock += 20 * HOUR
        await startWorker()
        await vi.waitFor(async () => expect(await db.analyticsEvents.count()).toBe(1))
        // The stamp is written just after the rows are gone.
        await vi.waitFor(async () => expect(await prunedAt()).toBe(clock))
    })

    it("prunes when the last prune is stamped in the future by a clock that ran ahead", async () => {
        await fakeBrowser.storage.local.set({ [PRUNED_AT]: clock + 400 * DAY })
        await addOldEvent()

        const db = await startWorker()

        await vi.waitFor(async () => expect(await db.analyticsEvents.count()).toBe(1))
        await vi.waitFor(async () => expect(await prunedAt()).toBe(clock))
    })
})
