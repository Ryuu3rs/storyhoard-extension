import { describe, expect, it } from "vitest"
import {
    nextProfileHealth,
    profileHealthNeedsRollBack,
    sanitizeProfileHealth,
    wasJustBad,
    type ProfileHealth
} from "./profile-health"

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse("2026-01-01T12:00:00Z")

const run = (checked: number, empty = 0, short = 0) => ({ checked, empty, short })

function after(observations: Array<ReturnType<typeof run>>, start?: ProfileHealth, step = 60_000) {
    let record = start
    let now = T0
    for (const observation of observations) {
        now += step
        record = nextProfileHealth(record, observation, now)
    }
    return record
}

describe("wasJustBad", () => {
    it.each([
        ["an hour after a bad run", 1, 1, true],
        ["at the next of two checks a day", 1, 12, false],
        ["an hour after a good run", 0, 1, false],
        ["with a clock that was a week ahead", 1, -7 * 24, false]
    ])("%s", (_, badRuns, hours, expected) => {
        const record: ProfileHealth = { state: "healthy", badRuns, lastRunAt: T0 }
        expect(wasJustBad(record, T0 + (hours * DAY) / 24)).toBe(expected)
    })

    it("is not said of a site that was never read", () => {
        expect(wasJustBad(undefined, T0)).toBe(false)
    })
})

describe("nextProfileHealth", () => {
    it("stays healthy on a clean run", () => {
        expect(after([run(5)])).toMatchObject({ state: "healthy", badRuns: 0 })
    })

    it("one bad run is not enough", () => {
        expect(after([run(5, 2)])).toMatchObject({ state: "healthy", badRuns: 1 })
    })

    it("two bad runs in a row mark it degraded, from the second run", () => {
        const record = after([run(5, 2), run(5, 1, 1)])
        expect(record).toMatchObject({ state: "degraded", badRuns: 2, degradedSince: T0 + 120_000 })
    })

    it("one empty title among many is not a bad run", () => {
        expect(after([run(5, 1), run(5, 1)])).toMatchObject({ state: "healthy", badRuns: 0 })
    })

    it("a site with a single title is bad when that title is empty or short", () => {
        expect(after([run(1, 1), run(1, 0, 1)])).toMatchObject({ state: "degraded" })
    })

    it("a run that checked nothing leaves the record as it was", () => {
        const record = after([run(5, 2)])
        expect(nextProfileHealth(record, run(0), T0 + DAY)).toBe(record)
        expect(nextProfileHealth(undefined, run(0), T0)).toBeUndefined()
    })

    it("a clean run in between resets the count", () => {
        expect(after([run(3, 2), run(3), run(3, 2)])).toMatchObject({ state: "healthy", badRuns: 1 })
    })

    it("turns broken after seven days degraded, and keeps when it started", () => {
        const record = after([run(2, 2), run(2, 2), run(2, 2)], undefined, 7 * DAY)
        expect(record).toMatchObject({ state: "broken", degradedSince: T0 + 14 * DAY })
        expect(after([run(2, 2), run(2, 2), run(2, 2)], undefined, DAY)).toMatchObject({ state: "degraded" })
    })

    it("recovers on one clean run", () => {
        const broken = after([run(2, 2), run(2, 2), run(2, 2)], undefined, 7 * DAY)
        expect(broken?.state).toBe("broken")
        const record = nextProfileHealth(broken, run(2), T0 + 30 * DAY)
        expect(record).toMatchObject({ state: "healthy", badRuns: 0, lastRunAt: T0 + 30 * DAY })
        expect(record).not.toHaveProperty("degradedSince")
    })

    it("does not trust a sentinel count", () => {
        expect(after([run(Number.NaN, 2), run(Infinity, Infinity)])).toBeUndefined()
        expect(after([run(3, Number.NaN, 0), run(3, Infinity)])).toMatchObject({ state: "healthy", badRuns: 0 })
    })

    it("counts the runs after a heal, and stops counting past the rollback window", () => {
        const healed: ProfileHealth = { state: "healthy", badRuns: 0, lastRunAt: T0, healedAt: T0, runsSinceHeal: 0 }
        expect(after([run(2)], healed)).toMatchObject({ runsSinceHeal: 1 })
        expect(after([run(2), run(2), run(2)], healed)).toMatchObject({ runsSinceHeal: 3 })
        expect(after([run(2), run(2), run(2), run(2)], healed)).not.toHaveProperty("runsSinceHeal")
    })
})

describe("profileHealthNeedsRollBack", () => {
    const healed: ProfileHealth = {
        state: "healthy",
        badRuns: 0,
        lastRunAt: T0,
        healedAt: T0,
        runsSinceHeal: 0,
        heal: { at: T0, ok: true }
    }

    it("rolls back a recipe that degrades within three runs of its heal", () => {
        const one = after([run(2, 2)], healed)
        const two = nextProfileHealth(one, run(2, 2), T0 + DAY)
        expect(profileHealthNeedsRollBack(one, two)).toBe(true)
    })

    it("not once the window has passed", () => {
        const settled = after([run(2), run(2), run(2), run(2, 2)], healed)
        const degraded = nextProfileHealth(settled, run(2, 2), T0 + DAY)
        expect(degraded?.state).toBe("degraded")
        expect(profileHealthNeedsRollBack(settled, degraded)).toBe(false)
    })

    it("not for a source that was never healed", () => {
        const one = after([run(2, 2)])
        expect(profileHealthNeedsRollBack(one, nextProfileHealth(one, run(2, 2), T0 + DAY))).toBe(false)
    })
})

describe("sanitizeProfileHealth", () => {
    it("keeps only well formed records", () => {
        const kept = sanitizeProfileHealth({
            good: {
                state: "degraded",
                badRuns: 2,
                lastRunAt: 5,
                degradedSince: 4,
                heal: { at: 3, ok: false, message: "x" }
            },
            badState: { state: "on-fire", badRuns: 0, lastRunAt: 1 },
            badNumber: { state: "healthy", badRuns: Number.NaN, lastRunAt: 1 },
            junk: "nonsense",
            badHeal: { state: "healthy", badRuns: 0, lastRunAt: 1, heal: { at: "soon", ok: true } }
        })
        expect(Object.keys(kept).sort()).toEqual(["badHeal", "good"])
        expect(kept["good"]).toMatchObject({ state: "degraded", heal: { ok: false, message: "x" } })
        expect(kept["badHeal"]).not.toHaveProperty("heal")
        expect(sanitizeProfileHealth("nonsense")).toEqual({})
    })
})
