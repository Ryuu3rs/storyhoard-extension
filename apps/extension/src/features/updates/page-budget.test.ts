import { beforeEach, describe, expect, it, vi } from "vitest"
import {
    changeState,
    PAGES_PER_DAY,
    PAGES_PER_SITE,
    readState,
    takePage,
    titleKey,
    type PageBrought,
    type PageTurn
} from "./page-budget"

// The budget of the pages opened in background tabs, through its stored record: only the clock and the storage are
// faked. Titles are "site:number".

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const START = 400 * DAY
const KEY = "tabListRenderedAt"
let now = START
let stored: Record<string, unknown> = {}
let writes = 0
let isFull = false

beforeEach(() => {
    now = START
    stored = {}
    writes = 0
    isFull = false
    vi.spyOn(Date, "now").mockImplementation(() => now)
    vi.stubGlobal("browser", {
        storage: {
            local: {
                get: async () => structuredClone(stored),
                set: async (items: Record<string, unknown>) => {
                    if (isFull) throw new Error("quota")
                    writes++
                    stored = structuredClone({ ...stored, ...items })
                }
            }
        }
    })
})

const titles = (site: string, count: number) => Array.from({ length: count }, (_, i) => titleKey(site, `${i}`))
const open = async (key: string, turn: PageTurn, brought: PageBrought = "more") => {
    const came = await takePage(key, turn)
    await came?.(brought)
    return came !== undefined
}

// Every title asks at every check, one check each hour. Answers when the pages of each were opened.
async function run(all: string[], days: number, brought: (key: string) => PageBrought = () => "more") {
    const sharing = new Set(all)
    const opened = new Map(all.map(key => [key, [] as number[]]))
    const pages: { site: string; at: number }[] = []
    let most = 0
    let mostOfASite = 0
    const end = now + days * DAY
    for (; now < end; now += HOUR) {
        for (const key of all) {
            if (!(await open(key, { sharing }, brought(key)))) continue
            opened.get(key)!.push(now)
            pages.push({ site: key.split(":")[0]!, at: now })
        }
        const day = pages.filter(({ at }) => at > now - DAY)
        most = Math.max(most, day.length)
        for (const site of new Set(day.map(({ site }) => site)))
            mostOfASite = Math.max(mostOfASite, day.filter(page => page.site === site).length)
    }
    const longestWait = (key: string) => {
        const times = [START, ...opened.get(key)!, end]
        return Math.max(...times.slice(1).map((at, i) => at - times[i]!)) / DAY
    }
    return { most, mostOfASite, wait: (keys: string[]) => Math.max(...keys.map(longestWait)) }
}

describe("the budget of pages opened in the background", () => {
    it.each([
        [12, 1],
        [100, 5.5]
    ])("opens at most 24 a day on a site with %i titles, and each waits at most %d days", async (count, days) => {
        const all = titles("one", count)
        const { mostOfASite, wait } = await run(all, 14)
        expect(mostOfASite).toBeLessThanOrEqual(PAGES_PER_SITE)
        expect(wait(all)).toBeLessThanOrEqual(days)
    })

    it("opens at most 48 a day on all sites together, and every title gets its turn", async () => {
        const all = Array.from({ length: 10 }, (_, site) => titles(`site-${site}`, 10)).flat()
        const { most, wait } = await run(all, 10)
        expect(most).toBeLessThanOrEqual(PAGES_PER_DAY)
        expect(wait(all)).toBeLessThanOrEqual(4)
    })

    it.each<[PageBrought, number]>([
        ["nothing", 6],
        ["failed", 6]
    ])("does not let 20 titles wait for 20 others whose page brought %s", async (brought, days) => {
        const good = titles("one", 20)
        const bad = titles("one", 40).slice(20)
        const { mostOfASite, wait } = await run([...bad, ...good], 20, key => (bad.includes(key) ? brought : "more"))
        expect(mostOfASite).toBeLessThanOrEqual(PAGES_PER_SITE)
        expect(wait(good)).toBeLessThanOrEqual(days)
    })

    it("counts only the titles the library still has", async () => {
        const five = titles("one", 5)
        const at = now
        stored = { [KEY]: Object.fromEntries(titles("one", 500).map(key => [key, at])) }
        now += 6 * HOUR
        expect(await open(five[0]!, { sharing: new Set(titles("one", 500)) })).toBe(false)
        expect(await open(five[0]!, { sharing: new Set(five) })).toBe(true)
    })

    it("lets nobody wait for a time written while the clock was a month ahead", async () => {
        const [first, second, third] = titles("one", 3) as [string, string, string]
        const sharing = new Set(titles("one", 30))
        now += 30 * DAY
        for (const key of titles("one", 24)) expect(await open(key, { sharing })).toBe(true)
        expect(await open(titles("one", 25)[24]!, { sharing })).toBe(false)
        await changeState(({ looks, short }) => {
            looks[third]!.address = { at: now, misses: 4 }
            short["one"] = now
            return true
        })
        now -= 30 * DAY
        expect(await open(first, { sharing })).toBe(true)
        expect(await open(second, { sharing })).toBe(true)
        expect(await readState()).toMatchObject({ looks: { [third]: {} }, short: {} })
        now += HOUR
        expect(await open(first, { sharing })).toBe(false)
    })

    it("opens the page of a title the reader opened before it has any chapter, once, while the day is spent", async () => {
        const sharing = new Set(titles("one", 30))
        for (const key of titles("one", 24)) await open(key, { sharing })
        const added = titleKey("one", "added")
        expect(await open(added, { sharing })).toBe(false)
        expect(await open(added, { isFirstList: true }, "nothing")).toBe(true)
        expect(await open(added, { isFirstList: true })).toBe(false)
        now += DAY
        expect(await open(added, { isFirstList: true })).toBe(true)
    })

    it("writes the page down before it is opened, as one that brought nothing", async () => {
        const [key] = titles("one", 1) as [string]
        expect(await takePage(key, {})).toBeDefined()
        // The background is stopped here: nothing is said of what the page brought.
        now += 5 * HOUR
        expect(await open(key, {})).toBe(false)
        now += DAY
        expect(await open(key, {})).toBe(true)
    })

    it("waits 1, 2, 4, 8 and then 16 days for a page that brings nothing", async () => {
        const [key] = titles("one", 1) as [string]
        const opened: number[] = []
        for (; now < START + 50 * DAY; now += HOUR) if (await open(key, {}, "nothing")) opened.push(now)
        expect(opened.slice(1).map((at, i) => (at - opened[i]!) / DAY)).toEqual([1, 2, 4, 8, 16, 16])
    })

    it("lets a title without a list ask again the same day when a bot check stood in the way", async () => {
        const [key] = titles("one", 1) as [string]
        expect(await open(key, {}, "blocked")).toBe(true)
        now += 3 * HOUR
        expect(await open(key, {}, "blocked")).toBe(false)
        now += HOUR
        expect(await open(key, {}, "nothing")).toBe(true)
        now += 4 * HOUR
        expect(await open(key, {})).toBe(false)
    })

    it("opens nothing by itself when it cannot write", async () => {
        isFull = true
        const [key] = titles("one", 1) as [string]
        expect(await open(key, {})).toBe(false)
        expect(await open(key, { isFirstList: true })).toBe(true)
    })

    it("takes the times 0.35.3 kept as pages that worked, and writes nothing for a title that only waits", async () => {
        const [read, other] = titles("one", 2) as [string, string]
        stored = { [KEY]: { [read]: now - HOUR, [other]: now - 5 * HOUR } }
        expect(await open(read, {})).toBe(false)
        expect(writes).toBe(0)
        expect(await open(other, {})).toBe(true)
        expect((await readState()).looks[read]).toEqual({ page: { at: now - HOUR, misses: 0 } })
    })
})
