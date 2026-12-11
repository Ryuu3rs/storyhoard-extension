import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")

const { db } = await import("../../core/db/database")
const { ANALYTICS_MAX_AGE_MS, pruneAnalyticsEvents, recordAnalyticsEvent } =
    await import("../../core/repositories/analytics")
const { analyticsAlarmName, configureAnalyticsAlarm } = await import("../../background/alarms")
const { runAnalyticsAlarm } = await import("./analytics-flush")

const DAY = 86_400_000

beforeEach(async () => {
    vi.restoreAllMocks()
    await db.analyticsEvents.clear()
})

describe("analytics pruning", () => {
    it("recording an event only adds it, with no count or range delete", async () => {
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
