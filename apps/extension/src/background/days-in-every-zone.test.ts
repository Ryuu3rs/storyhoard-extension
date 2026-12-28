import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../core/db/database"
import { invalidateAllViews } from "../core/views/keyed-view"
import { whenText } from "../features/data-sync/data-safety"
import { getActivityCalendar, getLocalStats } from "../features/stats"
import { configureOfficialSitesAlarm, noteJobRun, officialSitesAlarmName } from "./alarms"

// A day is the reader's own, from midnight to midnight where they are, and has 23 or 25 hours when the clock changes.

const MIN = 60_000
const HOUR = 60 * MIN

// Fixed ones, and ones around both changes of the clock. In Havana it is midnight itself that is left out.
const ZONES: [zone: string, year: number, month: number, day: number][] = [
    ["Etc/GMT+8", 2026, 12, 28],
    ["Pacific/Tongatapu", 2026, 12, 28],
    ["America/Los_Angeles", 2026, 3, 8],
    ["America/Los_Angeles", 2026, 11, 1],
    ["Pacific/Auckland", 2026, 9, 27],
    ["Pacific/Auckland", 2026, 4, 5],
    ["Europe/London", 2026, 3, 29],
    ["Europe/London", 2026, 10, 25],
    ["America/Havana", 2026, 3, 8]
]

const name = (at: Date) =>
    [at.getFullYear(), at.getMonth() + 1, at.getDate()].map(part => String(part).padStart(2, "0")).join("-")

let chapters = 0
const read = (...times: Date[]) =>
    db.historyEvents.bulkAdd(
        times.map(at => ({ mangaId: "m", chapterId: `c${++chapters}`, type: "completed", occurredAt: at.getTime() }))
    )

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
})

describe.each(ZONES)("in %s around %i-%i-%i", (zone, year, month, day) => {
    // The day `n` days from the one in the middle, at a time of the reader's clock.
    const on = (n: number, hour: number, minute = 0) => new Date(year, month - 1, day + n, hour, minute)

    beforeEach(async () => {
        vi.stubEnv("TZ", zone)
        expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone)
        vi.useFakeTimers({ toFake: ["Date"] })
        fakeBrowser.reset()
        await db.historyEvents.clear()
        invalidateAllViews()
    })

    it("counts every day once, read just after midnight or just before", async () => {
        const days = [-4, -3, -2, -1, 0, 1, 2, 3, 4]
        await read(...days.map(n => (n % 2 === 0 ? on(n, 23, 55) : on(n, 1, 5))))
        for (const now of [on(4, 23, 58), on(5, 1, 1), on(5, 23, 58)]) {
            vi.setSystemTime(now)
            expect(await getLocalStats(), String(now)).toMatchObject({
                readingDays: 9,
                currentStreak: 9,
                longestStreak: 9,
                chaptersToday: name(now) === name(on(4, 12)) ? 1 : 0
            })
        }
        vi.setSystemTime(on(6, 1, 1))
        expect(await getLocalStats()).toMatchObject({ currentStreak: 0, longestStreak: 9 })
    })

    it("ends a streak with one day left out, also the day the clock changes", async () => {
        await read(...[-3, -2, -1, 1, 2].map(n => on(n, 12)))
        vi.setSystemTime(on(2, 13))
        expect(await getLocalStats()).toMatchObject({ readingDays: 5, currentStreak: 2, longestStreak: 3 })
    })

    it("shows each day once in the calendar, with what was read on it", async () => {
        const days = Array.from({ length: 11 }, (_, i) => i - 5)
        await read(...days.flatMap(n => [on(n, 0, 30), on(n, 12), on(n, 23, 59)]))
        for (const now of [on(5, 0, 1), on(5, 12), on(5, 23, 59)]) {
            vi.setSystemTime(now)
            expect(await getActivityCalendar(11), String(now)).toEqual(
                days.map(n => ({ date: name(on(n, 12)), count: 3 }))
            )
        }
    })

    it("says today and yesterday by the reader's clock", () => {
        const words = (at: Date, now: Date) => whenText(at.getTime(), now.getTime()).split(/,| ago/)[0]
        for (const n of [-1, 0, 1, 2]) {
            const late = on(n, 23, 50)
            const early = on(n, 1, 5)
            expect(words(early, late)).toBe("today")
            for (const now of [early, late]) {
                expect(words(on(n - 1, 1, 5), now)).toBe("yesterday")
                expect(words(on(n - 1, 23, 55), now)).toBe("yesterday")
                expect(words(on(n - 2, 23, 55), now)).toBe("2 days")
            }
        }
    })

    it("runs a daily job at least every other day, never twice in a day, for a reader of an hour each evening", async () => {
        let delay = Infinity
        const create = async (_name: string, info: { delayInMinutes?: number; periodInMinutes: number }) =>
            void (delay = info.delayInMinutes ?? info.periodInMinutes)
        vi.stubGlobal("browser", { ...fakeBrowser, alarms: { get: async () => undefined, create } })
        const ran: Date[] = []
        for (let n = -6; n <= 6; n++) {
            vi.setSystemTime(on(n, 21))
            await configureOfficialSitesAlarm()
            if (delay > 60) continue
            const at = new Date(on(n, 21).getTime() + delay * MIN)
            ran.push(at)
            await noteJobRun(officialSitesAlarmName, at.getTime())
        }
        expect(new Set(ran.map(name)).size).toBe(ran.length)
        const gaps = ran.slice(1).map((at, i) => at.getTime() - ran[i]!.getTime())
        expect(Math.max(...gaps)).toBeLessThanOrEqual(50 * HOUR)
        expect(ran.length).toBeGreaterThanOrEqual(12)
    })
})
