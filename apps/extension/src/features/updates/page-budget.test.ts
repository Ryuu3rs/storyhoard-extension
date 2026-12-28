import { beforeEach, describe, expect, it, vi } from "vitest"
import {
    changeState,
    hasRested,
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

// Weeks of hourly checks take a busy computer more than the usual half minute.
vi.setConfig({ testTimeout: 180_000 })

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
async function run(all: string[], days: number, brought: (key: string) => PageBrought = () => "more", every = HOUR) {
    const sharing = new Set(all)
    const opened = new Map(all.map(key => [key, [] as number[]]))
    const pages: { site: string; at: number }[] = []
    let most = 0
    let mostOfASite = 0
    const end = now + days * DAY
    for (; now < end; now += every) {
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
    return {
        most,
        mostOfASite,
        opened: (within: number) => pages.filter(({ at }) => at < START + within).length,
        since: (from: number) => all.map(key => opened.get(key)!.find(at => at >= from) ?? Infinity),
        wait: (keys: string[]) => Math.max(...keys.map(longestWait))
    }
}

describe("the address of a list that brought nothing", () => {
    it.each([
        ["did not answer", { failed: true }, [0, 4, 23, 47, 95, 191, 383, 383]],
        ["had no more chapters", {}, [0, 23, 47]]
    ])("%s: how many hours it rests after each time in a row", (_, kind, hours) => {
        const rests = hours.map((_, misses) => {
            for (let hour = 0; ; hour++) if (hasRested({ at: now - hour * HOUR, misses, ...kind })) return hour
        })
        expect(rests).toEqual(hours)
    })
})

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

    it.each([
        [40, 1, 50],
        [40, 1, 72],
        [100, 1, 7 * 24],
        [40, 1, 45 * 24],
        [80, 4, 72],
        [200, 10, 7 * 24]
    ])(
        "reaches every one of %i titles on %i sites in turn when a check comes only every %i hours",
        async (count, sites, hours) => {
            const all = Array.from({ length: sites }, (_, site) => titles(`site-${site}`, count / sites)).flat()
            const rounds = Math.ceil(count / Math.min(PAGES_PER_DAY, sites * PAGES_PER_SITE))
            const { wait } = await run(all, (4 * rounds * hours) / 24, () => "more", hours * HOUR)
            expect(wait(all)).toBeLessThanOrEqual((rounds * hours) / 24)
        }
    )

    it.each<[PageBrought, number, number]>([
        ["nothing", 20, 1],
        ["nothing", 40, 2],
        ["failed", 40, 2],
        ["nothing", 60, 3]
    ])(
        "reads a site again soon after no page of it brought a list for four days: %s, %i titles",
        async (brought, count, days) => {
            const all = titles("one", count)
            const back = START + 7.5 * DAY
            const isDown = () => now >= START + 3.5 * DAY && now < back
            const { since } = await run(all, 20, () => (isDown() ? brought : "more"), 12 * HOUR)
            expect(Math.max(...since(back)) - back).toBeLessThanOrEqual(days * DAY)
        }
    )

    it("lets the reader who asks for a title or its site have the page of one that brought nothing", async () => {
        const all = titles("one", 6)
        const sharing = new Set(all)
        for (const brought of ["more", "nothing", "nothing", "nothing"] as const) {
            for (const key of all) expect(await open(key, { sharing, isAskedFor: true }, brought)).toBe(true)
            now += DAY
        }
        now -= DAY - HOUR
        expect(await open(all[0]!, { sharing })).toBe(false)
        for (const key of all) expect(await open(key, { sharing, isAskedFor: true })).toBe(true)
        // One that worked is no older for it.
        now += HOUR
        expect(await open(all[0]!, { sharing, isAskedFor: true })).toBe(false)
    })

    it("counts only the titles that are checked and have asked for a page lately", async () => {
        const mine = titleKey("one", "mine")
        const others = titles("one", 24)
        const askedAt = async (asked: number) => {
            stored = { [KEY]: { ...Object.fromEntries(others.map(key => [key, now - DAY])), [mine]: now - 5 * HOUR } }
            await changeState(({ looks }) => {
                for (const key of others) looks[key]!.asked = asked
                return true
            })
        }
        await askedAt(now - HOUR)
        expect(await open(mine, { sharing: new Set([...others, mine]) })).toBe(false)
        expect(await open(mine, { sharing: new Set([mine]) })).toBe(true)
        await askedAt(now - 2 * DAY)
        expect(await open(mine, { sharing: new Set([...others, mine]) })).toBe(true)
    })

    it.each([
        [12, 1],
        [60, 3],
        [100, 5]
    ])(
        "uses the whole budget from the first day after the update, for %i titles read before it",
        async (count, days) => {
            const all = titles("one", count)
            stored = { [KEY]: Object.fromEntries(all.map(key => [key, now - 2 * HOUR])) }
            const { wait, opened } = await run(all, 14)
            expect(opened(DAY)).toBe(PAGES_PER_SITE)
            expect(wait(all)).toBeLessThanOrEqual(days)
        }
    )

    it("does not let 5 titles of a site wait for 100 of another one", async () => {
        const [big, small] = [titles("big", 100), titles("small", 5)]
        const { most, wait } = await run([...big, ...small], 6)
        expect(most).toBeLessThanOrEqual(PAGES_PER_DAY)
        expect(wait(small)).toBeLessThanOrEqual(0.5)
    })

    it.each([
        [12, 0.1],
        [24, 0.1],
        [12, 0.2]
    ])("goes on reading %i titles of which %d of the pages do not load, whichever", async (count, part) => {
        let seed = 11
        const fails = () => (seed = (seed * 16807) % 2147483647) / 2147483647 < part
        const all = titles("one", count)
        const { wait } = await run(all, 60, () => (fails() ? "failed" : "more"))
        expect(wait(all)).toBeLessThanOrEqual(5)
    })

    it("tries a title that worked again after four hours, and then once a day", async () => {
        const [key] = titles("one", 1) as [string]
        expect(await open(key, {})).toBe(true)
        const opened: number[] = []
        for (now += 4 * HOUR; now < START + 4 * DAY; now += HOUR) if (await open(key, {}, "failed")) opened.push(now)
        expect(opened.map(at => (at - START) / HOUR)).toEqual([4, 8, 31, 54, 77])
        expect((await readState()).pages.every(({ cost }) => cost === 1)).toBe(true)
    })

    it("gives a page back that the browser did not open", async () => {
        const [key] = titles("one", 1) as [string]
        await open(key, {})
        now += 5 * HOUR
        const before = await readState()
        expect(await open(key, {}, "unopened")).toBe(true)
        const { looks, pages } = await readState()
        expect([looks[key]!.page, pages]).toEqual([before.looks[key]!.page, before.pages])
        expect(await open(key, {})).toBe(true)
    })

    it("opens one page every four hours on a site that shows a bot check, but none past the 48 of a day", async () => {
        const all = titles("one", 30)
        const sharing = new Set([...all, ...titles("two", 24)])
        for (const key of all) await open(key, { sharing })
        now += 4 * HOUR
        const blocked = async () => {
            const opened = []
            for (const key of all) if (await open(key, { sharing, isBlocked: true }, "blocked")) opened.push(key)
            return opened.length
        }
        expect([await blocked(), await blocked()]).toEqual([1, 0])
        for (const key of titles("two", 24)) await open(key, { sharing })
        now += 4 * HOUR
        expect(await blocked()).toBe(0)
    })

    it("lets nobody wait for a time written while the clock was a month ahead", async () => {
        const [first, second, third] = titles("one", 3) as [string, string, string]
        const sharing = new Set(titles("one", 30))
        now += 30 * DAY
        for (const key of titles("one", 24)) expect(await open(key, { sharing })).toBe(true)
        expect(await open(titles("one", 25)[24]!, { sharing })).toBe(false)
        await changeState(({ looks, short }) => {
            looks[third]!.address = { at: now, misses: 4 }
            short["one"] = { page: now }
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
        now += HOUR / 3
        expect(await open(key, {})).toBe(false)
        expect((await readState()).looks[key]!.page).toMatchObject({ misses: 1 })
    })

    it("lets a title ask again half an hour after the browser was closed while its page was read, but only once", async () => {
        const turn = { sharing: new Set(["a:1"]) }
        const opens = async () => (await takePage("a:1", turn)) !== undefined
        expect(await opens()).toBe(true)
        now += HOUR / 3
        expect(await opens()).toBe(false)
        now += HOUR / 3
        expect(await opens()).toBe(true)
        now += 5 * HOUR
        expect(await opens()).toBe(false)
        now += DAY
        expect(await opens()).toBe(true)
        expect((await readState()).pages).toHaveLength(1)
    })

    it("counts a page that was read to its end as before after one that was cut off", async () => {
        const turn = { sharing: new Set(["a:1"]) }
        await takePage("a:1", turn)
        now += HOUR
        expect(await open("a:1", turn, "nothing")).toBe(true)
        now += HOUR
        expect(await open("a:1", turn)).toBe(false)
        now += DAY
        expect(await open("a:1", turn)).toBe(true)
        now += HOUR
        expect(await open("a:1", turn)).toBe(false)
        now += 4 * HOUR
        expect(await open("a:1", turn)).toBe(true)
    })

    it("waits 1, 2, 4, 8 and then 16 days for a page that brings nothing", async () => {
        const [key] = titles("one", 1) as [string]
        const opened: number[] = []
        for (; now < START + 50 * DAY; now += HOUR) if (await open(key, {}, "nothing")) opened.push(now)
        const waits = opened.slice(1).map((at, i) => (at - opened[i]! + HOUR) / DAY)
        expect(waits).toEqual([1, 2, 4, 8, 16, 16])
    })

    it("lets a title ask again half an hour after a bot check stood in the way", async () => {
        const [key] = titles("one", 1) as [string]
        expect(await open(key, {}, "blocked")).toBe(true)
        now += HOUR / 3
        expect(await open(key, {}, "blocked")).toBe(false)
        now += HOUR / 3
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
