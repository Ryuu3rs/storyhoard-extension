import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")

const { db } = await import("../../core/db/database")
const { ANALYTICS_MAX, ANALYTICS_MAX_AGE_MS, pruneAnalyticsEvents, recordAnalyticsEvent } =
    await import("../../core/repositories/analytics")
const { analyticsAlarmName, configureAnalyticsAlarm } = await import("../../background/alarms")
const { runAnalyticsAlarm } = await import("./analytics-flush")

const DAY = 86_400_000

beforeEach(async () => {
    vi.restoreAllMocks()
    await db.analyticsEvents.clear()
})

// A worker that has just started: its module state is gone, the stored events are not.
async function startWorker() {
    vi.resetModules()
    const { db } = await import("../../core/db/database")
    return { db, ...(await import("../../core/repositories/analytics")) }
}

const fill = (rows: number) => {
    const now = Date.now()
    return db.analyticsEvents.bulkAdd(
        Array.from({ length: rows }, (_, i) => ({ event: "capture_ok", ts: now - 60_000 + i }))
    )
}

describe("analytics table cap", { timeout: 60_000 }, () => {
    it("holds on every event of a full table, keeps the newest, and does not count each time", async () => {
        await fill(ANALYTICS_MAX)
        const worker = await startWorker()
        const count = vi.spyOn(worker.db.analyticsEvents, "count")

        for (let i = 0; i < 20; i++) {
            await worker.recordAnalyticsEvent({ event: "reader_opened", ts: Date.now() })
            expect(await db.analyticsEvents.count()).toBeLessThanOrEqual(ANALYTICS_MAX)
        }

        expect(count).toHaveBeenCalledTimes(1)
        expect(await db.analyticsEvents.where("event").equals("reader_opened").count()).toBe(20)
        expect(await db.analyticsEvents.count()).toBeGreaterThan(ANALYTICS_MAX - 1000)
    })

    it("holds when the worker restarts every few events, so no one worker sees the table fill", async () => {
        await fill(ANALYTICS_MAX - 3)
        for (let restart = 0; restart < 4; restart++) {
            const worker = await startWorker()
            for (let i = 0; i < 2; i++) await worker.recordAnalyticsEvent({ event: "reader_opened", ts: Date.now() })
            expect(await db.analyticsEvents.count()).toBeLessThanOrEqual(ANALYTICS_MAX)
        }
        expect(await db.analyticsEvents.where("event").equals("reader_opened").count()).toBe(8)
    })

    it("holds when events arrive together, and keeps all of them", async () => {
        await fill(ANALYTICS_MAX - 5)
        const worker = await startWorker()
        await Promise.all(
            Array.from({ length: 40 }, () => worker.recordAnalyticsEvent({ event: "reader_opened", ts: Date.now() }))
        )
        expect(await db.analyticsEvents.count()).toBeLessThanOrEqual(ANALYTICS_MAX)
        expect(await db.analyticsEvents.where("event").equals("reader_opened").count()).toBe(40)
    })
})

describe("analytics pruning", () => {
    it("after a worker's first event, recording only adds, with no count or range delete", async () => {
        await recordAnalyticsEvent({ event: "install", ts: Date.now() })
        await db.analyticsEvents.clear()
        const count = vi.spyOn(db.analyticsEvents, "count")
        const where = vi.spyOn(db.analyticsEvents, "where")
        const orderBy = vi.spyOn(db.analyticsEvents, "orderBy")
        const now = Date.now()
        await db.analyticsEvents.add({ event: "capture_ok", ts: now - ANALYTICS_MAX_AGE_MS - DAY })

        await recordAnalyticsEvent({ event: "reader_opened", ts: now })

        expect(count).not.toHaveBeenCalled()
        expect(where).not.toHaveBeenCalled()
        expect(orderBy).not.toHaveBeenCalled()
        expect(await db.analyticsEvents.count()).toBe(2)
    })

    it("drops events older than 90 days and keeps the rest", async () => {
        const now = Date.now()
        await db.analyticsEvents.bulkAdd([
            { event: "capture_ok", ts: now - ANALYTICS_MAX_AGE_MS - 1 },
            { event: "capture_ok", ts: now - ANALYTICS_MAX_AGE_MS + DAY },
            { event: "reader_opened", ts: now }
        ])

        await pruneAnalyticsEvents(now)

        expect((await db.analyticsEvents.toArray()).map(row => row.ts)).toEqual([now - ANALYTICS_MAX_AGE_MS + DAY, now])
    })

    it("the 6 h alarm prunes even in a build with no analytics endpoint", async () => {
        const now = Date.now()
        await db.analyticsEvents.bulkAdd([
            { event: "capture_ok", ts: now - ANALYTICS_MAX_AGE_MS - DAY },
            { event: "reader_opened", ts: now }
        ])

        await runAnalyticsAlarm()

        expect((await db.analyticsEvents.toArray()).map(row => row.event)).toEqual(["reader_opened"])
    })

    it("the alarm is kept in every build, since it also bounds the local table", async () => {
        const create = vi.fn(async () => undefined)
        const clear = vi.fn(async () => true)
        vi.stubGlobal("browser", { alarms: { get: async () => undefined, create, clear } })

        await configureAnalyticsAlarm()

        expect(create).toHaveBeenCalledWith(analyticsAlarmName, { periodInMinutes: 6 * 60 })
        expect(clear).not.toHaveBeenCalled()
        vi.unstubAllGlobals()
    })
})
