import { beforeEach, expect, it, vi } from "vitest"
import { takePage, titleKey } from "./page-budget"

// A site that answers with bot checks gets one page every few hours, which shows whether the check still stands. Every
// blocked site has its own, also for a title whose last page brought nothing.

const HOUR = 60 * 60 * 1000
let now = 400 * 24 * HOUR
let stored: Record<string, unknown> = {}

beforeEach(() => {
    stored = {}
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const get = async () => structuredClone(stored)
    const set = async (items: object) => void (stored = structuredClone({ ...stored, ...items }))
    vi.stubGlobal("browser", { storage: { local: { get, set } } })
})

it("looks at one blocked site although another was just looked at", async () => {
    const [one, two] = [titleKey("one", "a"), titleKey("two", "b")]
    const sharing = new Set([one, two])
    const opens = async (key: string) => {
        const came = await takePage(key, { sharing, isBlocked: true })
        await came?.("nothing")
        return came !== undefined
    }
    expect([await opens(one), await opens(two)]).toEqual([true, true])
    now += 5 * HOUR
    expect([await opens(one), await opens(two)]).toEqual([true, true])
    now += 5 * HOUR
    expect([await opens(one), await opens(two)]).toEqual([true, true])
    now += HOUR
    expect([await opens(one), await opens(two)]).toEqual([false, false])
})
