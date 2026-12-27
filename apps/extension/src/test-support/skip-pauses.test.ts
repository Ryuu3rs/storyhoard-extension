import "fake-indexeddb/auto"
import { beforeAll, describe, expect, it } from "vitest"
import { db } from "../core/db/database"
import { databaseQuiet, skipPauses } from "./skip-pauses"

const HOUR_MS = 3_600_000
skipPauses(HOUR_MS)
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

describe("skipped pauses", () => {
    it("end in the order they fall due, with the clock moved on by the longest", async () => {
        const ended: number[] = []
        const from = Date.now()
        await Promise.all([3, 1, 2].map(n => pause((n * HOUR_MS) / 4).then(() => ended.push(n))))
        expect(ended).toEqual([1, 2, 3])
        expect(Date.now() - from).toBeGreaterThanOrEqual((3 * HOUR_MS) / 4)
        expect(Date.now() - from).toBeLessThan(HOUR_MS)
    })

    it("wait for the database work under way", async () => {
        await db.logs.clear()
        const writes = (async () => {
            for (let i = 0; i < 50; i++) await db.logs.add({ ts: i, level: "info", scope: "test", message: "x" })
        })()
        await pause(HOUR_MS)
        expect(await db.logs.count()).toBe(50)
        await writes
    })

    it("never end once cleared", async () => {
        let ended = false
        clearTimeout(setTimeout(() => (ended = true), HOUR_MS / 2))
        await pause(HOUR_MS)
        await databaseQuiet()
        expect(ended).toBe(false)
    })

    it("let an interval tick on the way, until it is cleared", async () => {
        let ticks = 0
        const interval = setInterval(() => ticks++, HOUR_MS / 2)
        await pause(HOUR_MS / 4)
        expect(ticks).toBe(0)
        for (let quarters = 0; quarters < 4; quarters++) await pause(HOUR_MS / 4)
        expect(ticks).toBe(2)
        clearInterval(interval)
        await pause(HOUR_MS)
        expect(ticks).toBe(2)
    })

    it("leave a longer timer alone", async () => {
        let ended = false
        const limit = setTimeout(() => (ended = true), HOUR_MS + 1)
        await pause(HOUR_MS)
        await pause(HOUR_MS)
        expect(ended).toBe(false)
        clearTimeout(limit)
    })
})

const LONGEST_PAUSE_MS = 60
const LIMIT_MS = 100

// The computer gives this process no time for longer than the limit.
function computerIsBusy(): void {
    const until = performance.now() + 2 * LIMIT_MS
    while (performance.now() < until);
}

describe("a time limit on work, on a computer that is busy with something else", () => {
    beforeAll(() => skipPauses(LONGEST_PAUSE_MS))

    it("does not end work that goes on", async () => {
        const ended = await new Promise<string>(resolve => {
            const limit = setTimeout(() => resolve("the limit"), LIMIT_MS)
            computerIsBusy()
            let steps = 20
            const step = () => {
                if (steps-- > 0) return void setImmediate(step)
                clearTimeout(limit)
                resolve("the work")
            }
            setImmediate(step)
        })
        expect(ended).toBe("the work")
    })

    it("ends work that hangs, and nothing once it was taken away", async () => {
        const ran: string[] = []
        clearTimeout(setTimeout(() => ran.push("taken away"), LIMIT_MS))
        await new Promise<void>(resolve =>
            setTimeout(
                word => {
                    ran.push(word)
                    resolve()
                },
                LIMIT_MS,
                "hangs"
            )
        )
        expect(ran).toEqual(["hangs"])
    })
})
