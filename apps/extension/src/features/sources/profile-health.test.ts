import { describe, expect, it } from "vitest"
import {
    inSlowLane,
    nextProfileHealth,
    profileHealthNeedsRollBack,
    sanitizeProfileHealth,
    type ProfileHealth,
    type ProfileRunObservation
} from "./profile-health"

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse("2026-01-01T12:00:00Z")

const run = (checked: number, empty = 0, short = 0) => ({ checked, empty, short })

function after(observations: ProfileRunObservation[], start?: ProfileHealth, step = 60_000) {
    let record = start
    let now = T0
    for (const observation of observations) {
        now += step
        record = nextProfileHealth(record, observation, now)
    }
    return record
}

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

describe("a site whose lists end early while the addresses it names for them do not answer", () => {
    // A check that read `whole` lists that need no address, on a site of twelve titles unless said otherwise.
    const check = (behind: number, isAsked: boolean, whole = 0, of = 12): ProfileRunObservation => ({
        ...run(whole),
        behind: { ids: Array.from({ length: behind }, (_, i) => `title-${i}`), of, isAsked }
    })
    const HOUR = DAY / 24

    it.each<[string, Array<[number, ProfileRunObservation]>, Partial<ProfileHealth>]>([
        [
            "asked again after a day, with whole lists read every hour between",
            [
                [0, check(2, true, 5)],
                ...[1, 2, 9, 20].map(at => [at, check(2, false, 5)] as [number, ProfileRunObservation]),
                [28, check(2, true, 5)]
            ],
            { state: "degraded", badRuns: 2 }
        ],
        [
            "asked twice in the time it can be away for",
            [
                [0, check(2, true)],
                [5, check(2, true, 5)]
            ],
            { state: "healthy", badRuns: 1 }
        ],
        [
            "asked twice a day",
            [
                [0, check(2, true, 5)],
                [12, check(2, true, 5)]
            ],
            { state: "degraded" }
        ],
        [
            "asked a day apart, the second time beside whole lists",
            [
                [0, check(2, true)],
                [24, check(2, true, 5)]
            ],
            { state: "degraded" }
        ],
        ["never asked", [0, 24, 48].map(at => [at, check(5, false, 3)]), { state: "healthy", badRuns: 0 }],
        [
            "one title of twelve behind",
            [0, 24, 48].map(at => [at, check(1, true, 11)]),
            { state: "healthy", badRuns: 0 }
        ],
        [
            "one title of twelve behind, read by itself",
            [0, 24, 48].map(at => [at, check(1, true)]),
            { state: "healthy", badRuns: 0 }
        ],
        ["the only title behind", [0, 24].map(at => [at, check(1, true, 0, 1)]), { state: "degraded" }],
        [
            "an answer between",
            [
                [0, check(2, true)],
                [24, check(0, true, 1)],
                [48, check(2, true)]
            ],
            { state: "healthy", badRuns: 1 }
        ],
        [
            "a clock that was a week ahead",
            [
                [7 * 24, check(2, true)],
                [0, check(2, true)]
            ],
            { state: "degraded" }
        ]
    ])("%s", (_, checks, expected) => {
        let record: ProfileHealth | undefined
        for (const [at, observation] of checks) record = nextProfileHealth(record, observation, T0 + at * HOUR)
        expect(record).toMatchObject(expected)
        const { ids } = checks.at(-1)![1].behind!
        expect(record!.behind).toEqual(ids.length ? ids : undefined)
    })

    it("keeps a site that is taken for broken to one read a day, also when nothing is asked in it", () => {
        const start: ProfileHealth = { state: "degraded", badRuns: 2, lastRunAt: T0, degradedSince: T0 }
        const record = nextProfileHealth(start, check(2, false, 5), T0 + DAY)
        expect(record).toMatchObject({ state: "degraded", degradedSince: T0, lastRunAt: T0 + DAY })
        expect(nextProfileHealth(record, check(2, true), T0 + 7 * DAY)).toMatchObject({ state: "broken" })
        expect(nextProfileHealth(record, check(0, true, 5), T0 + 7 * DAY)).toMatchObject({ state: "healthy" })
    })

    it("forgets who was behind once the site shows no list at all any more", () => {
        const start = nextProfileHealth(undefined, check(2, true), T0)
        const read = (titles: number, empty: number) =>
            nextProfileHealth(start, { ...check(2, false, titles), empty }, T0 + DAY)
        expect(read(5, 5)).toMatchObject({ state: "degraded" })
        expect(read(5, 5)).not.toHaveProperty("behind")
        expect(read(5, 4)).toHaveProperty("behind")
        // One empty page in a check of one title says that of nobody else.
        expect(read(1, 1)).toHaveProperty("behind")
    })

    it("makes no record of a site none of whose titles was read", () => {
        expect(nextProfileHealth(undefined, check(0, true), T0)).toBeUndefined()
    })
})

describe("the titles whose list was bad", () => {
    const lists = (isBad: Record<string, boolean>): ProfileRunObservation => {
        const all = Object.values(isBad)
        return { checked: all.length, empty: all.filter(Boolean).length, short: 0, isBad }
    }

    it("are kept by name over bad runs, until their list is read well or a run speaks for the site", () => {
        const first = nextProfileHealth(undefined, lists({ a: true, b: true, c: false }), T0)
        expect(first).toMatchObject({ state: "healthy", bad: ["a", "b"] })
        const second = nextProfileHealth(first, lists({ a: false, d: true, e: true }), T0 + DAY)
        expect(second).toMatchObject({ state: "degraded", bad: ["b", "d", "e"] })
        const third = nextProfileHealth(second, lists({ c: false }), T0 + 2 * DAY)
        expect(third).toMatchObject({ state: "healthy" })
        expect(third).not.toHaveProperty("bad")
    })

    it("are named when one title was checked by itself", () => {
        const record = after([lists({ a: true }), lists({ a: true })])
        expect(record).toMatchObject({ state: "degraded", bad: ["a"] })
    })
})

describe("the titles a scheduled run leaves alone", () => {
    const HOUR = DAY / 24
    // The site was last read an hour ago, the title before that.
    it.each<[string, Partial<ProfileHealth> | undefined, string, number | undefined, boolean]>([
        ["none of a site without a record", undefined, "a", 1, false],
        ["none of a healthy site, whoever is behind", { state: "healthy", behind: ["a", "b"] }, "a", 1, false],
        ["any of a site marked for other reasons", {}, "a", 30, true],
        ["any of a site with one behind", { behind: ["a"] }, "b", 30, true],
        ["one behind that was read today", { behind: ["a", "b"] }, "a", 22.9, true],
        ["not one behind that was read yesterday", { behind: ["a", "b"] }, "a", 23.1, false],
        ["not one behind that was never read", { behind: ["a", "b"] }, "a", undefined, false],
        ["not one behind that was read by a clock ahead", { behind: ["a", "b"] }, "a", -2, false],
        ["not the others", { behind: ["a", "b"] }, "c", 1, false],
        ["one with a bad list that was read today", { bad: ["a"] }, "a", 22.9, true],
        ["not one with a bad list that was read yesterday", { bad: ["a"] }, "a", 23.1, false],
        ["not the others of a site with one bad list", { bad: ["a"], behind: ["b"] }, "c", 1, false],
        ["not the others of a broken site", { state: "broken", behind: ["a", "b"] }, "c", 1, false]
    ])("%s", (_, change, id, hoursAgo, expected) => {
        const record = change && { state: "degraded" as const, badRuns: 2, lastRunAt: T0 - HOUR, ...change }
        expect(inSlowLane(record, T0, id, hoursAgo === undefined ? undefined : T0 - hoursAgo * HOUR)).toBe(expected)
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
                behind: ["a", 7, "b"],
                bad: ["c", null],
                heal: { at: 3, ok: false, message: "x" }
            },
            badState: { state: "on-fire", badRuns: 0, lastRunAt: 1 },
            badNumber: { state: "healthy", badRuns: Number.NaN, lastRunAt: 1 },
            junk: "nonsense",
            badHeal: { state: "healthy", badRuns: 0, lastRunAt: 1, heal: { at: "soon", ok: true } }
        })
        expect(Object.keys(kept).sort()).toEqual(["badHeal", "good"])
        expect(kept["good"]).toMatchObject({
            state: "degraded",
            behind: ["a", "b"],
            bad: ["c"],
            heal: { ok: false, message: "x" }
        })
        expect(kept["badHeal"]).not.toHaveProperty("heal")
        expect(sanitizeProfileHealth("nonsense")).toEqual({})
    })
})
