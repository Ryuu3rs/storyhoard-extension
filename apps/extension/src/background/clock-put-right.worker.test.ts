import { describe, expect, it } from "vitest"
import { addedFrom, DAY, HOUR, latestOf, siteOf, type Rest, type Shown } from "../test-support/script-lists"
import { startWorker, type SavedDevice } from "../test-support/whole-worker"

// A computer whose clock ran ahead for a while (an empty battery on the board, the wrong year set by hand) and was then
// put right has times of the future in all that StoryHoard keeps. Its titles are still checked as often as before, and
// each new chapter is announced once.

const load = () => import("../../entrypoints/background")
const NAME = "lantern"
const RESTS: [string, Rest | undefined][] = [
    ["among the links", undefined],
    ["in the data of the page", "data"],
    ["at an address the page names", "address"],
    ["on the opened page only", "page"]
]
const CLOCKS: [string, number][] = [
    ["more than a year ahead", 400 * DAY],
    ["some hours ahead", 5 * HOUR],
    ["more than a year behind", -400 * DAY]
]
const CASES = RESTS.flatMap(([where, rest]) => CLOCKS.map(([clock, off]) => [where, clock, rest, off] as const))

describe("a title whose chapters stand", { timeout: 120_000 }, () => {
    it.each(CASES)("%s is checked as before once a clock %s is put right", async (_where, _clock, rest, off) => {
        const lantern: Shown = { out: 10, linked: 10, ...(rest ? { linked: 4, rest } : {}) }
        const { web } = siteOf({ [NAME]: lantern })
        const goesTo = (out: number) => Object.assign(lantern, { out, ...(rest ? {} : { linked: out }) })
        // The checks on the schedule of a day and a half, after the browser was closed for a while.
        const from = async (device: SavedDevice, at: number) => {
            const worker = await startWorker(load, web, { ...device, at })
            for (const hour of [12, 24, 36]) await worker.checkOnSchedule(at + hour * HOUR)
            const after = await worker.save()
            return { after, latest: latestOf(after)[NAME], told: worker.notices.length }
        }

        const first = await startWorker(load, web)
        await addedFrom(first, NAME, 10)
        await first.check()
        const before = await first.save()
        expect(latestOf(before)[NAME]).toBe(10)

        goesTo(11)
        const wrong = await from(before, before.at + off)
        expect(wrong).toMatchObject({ latest: 11, told: 1 })
        goesTo(12)
        const right = await from(wrong.after, before.at + 2 * DAY)
        expect(right).toMatchObject({ latest: 12, told: 1 })
        goesTo(13)
        expect(await from(right.after, before.at + 5 * DAY)).toMatchObject({ latest: 13, told: 1 })
    })
})
