import { describe, expect, it } from "vitest"
import { answersInARow, askOrder, noteRefusal, type AskOrder, type Refused } from "./ask-order"

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = 1_000_000_000_000

type Title = { id: string; site: string }
const titles = (...ids: string[]): Title[] => ids.map(id => ({ id, site: id[0]! }))
const ask = (items: Title[], order: Partial<AskOrder<Title>> = {}) =>
    askOrder(items, { lastChecked: {}, now: NOW, siteOf: item => item.site, ...order }).map(item => item.id)
const answering = () => ({ steady: true, lastAnswer: 50 })

describe("askOrder", () => {
    it("asks for the title read longest ago first, one never read or read in the future before all", () => {
        const lastChecked = { a1: 30, a2: 10, a4: NOW + 5 }
        expect(ask(titles("a1", "a2", "a3", "a4"), { lastChecked })).toEqual(["a3", "a4", "a2", "a1"])
    })

    it("puts a title refused as the first of its site second, behind the next one not refused since", () => {
        const lastChecked = { a1: 1, a2: 2, a3: 3, a4: 4 }
        const refused: Refused = { a1: { at: 60, tries: 0, givenUp: 0 }, a2: { at: 70, tries: 0, givenUp: 0 } }
        expect(ask(titles("a1", "a2", "a3", "a4"), { lastChecked, refused, site: answering })).toEqual([
            "a3",
            "a1",
            "a2",
            "a4"
        ])
    })

    it("keeps it first at a site that never answers two in a row", () => {
        const refused: Refused = { a1: { at: 60, tries: 0, givenUp: 0 } }
        const site = () => ({ steady: false, lastAnswer: 50 })
        expect(ask(titles("a1", "a2"), { lastChecked: { a1: 1, a2: 2 }, refused, site })).toEqual(["a1", "a2"])
    })

    it("puts one that was given up behind all others, and changes nothing for another site", () => {
        const lastChecked = { a1: 1, b1: 2, a2: 3, b2: 4 }
        const refused: Refused = { a1: { at: 60, tries: 0, givenUp: 1, own: 60 } }
        expect(ask(titles("a1", "b1", "a2", "b2"), { lastChecked, refused, site: answering })).toEqual([
            "b1",
            "a2",
            "b2",
            "a1"
        ])
    })
})

describe("noteRefusal", () => {
    const note = (refused: Refused, answered: number, extra = {}) => {
        noteRefusal(refused, "a", NOW, { answered, steady: true, lastAnswer: NOW - HOUR, ...extra })
        return refused["a"]
    }

    it("holds nothing against a title refused after others were answered", () => {
        expect(note({}, 1)).toBeUndefined()
        expect(note({}, 65)).toBeUndefined()
    })

    it("gives a title up when it is refused first, and then again right behind an answered one", () => {
        const refused: Refused = {}
        expect(note(refused, 0)).toEqual({ at: NOW, tries: 0, givenUp: 0 })
        expect(note(refused, 1)).toEqual({ at: NOW, tries: 0, givenUp: 1, own: NOW })
        expect(note(refused, 0), "its next turn starts anew").toEqual({ at: NOW, tries: 0, givenUp: 1 })
    })

    it("gives a title up when the site answered nothing for 6 hours", () => {
        expect(note({}, 0, { steady: false, lastAnswer: NOW - 5 * HOUR })).not.toHaveProperty("own")
        expect(note({}, 0, { steady: false, lastAnswer: NOW - 6 * HOUR })).toHaveProperty("own", NOW)
    })
})

it("takes only answers less than a minute apart, among the latest four, for two in a row", () => {
    expect(answersInARow([5 * MIN, 0, 5 * MIN + 3000])).toBe(true)
    expect(answersInARow([0, MIN, 2 * MIN])).toBe(false)
    expect(answersInARow([0, 3000, 10 * MIN, 20 * MIN, 30 * MIN, 40 * MIN])).toBe(false)
})

type Case = {
    count: number
    answers: number
    window: number
    limit: "fixed" | "clock" | "sliding"
    every: number
    pause: number | undefined
    how: "manual" | "scheduled" | "mixed"
    alwaysRefused: boolean
}

// One site and its titles through many runs. Gives the most runs in a row that a title was due and not read while the
// site would have answered, not counting the title it always refuses.
function longestWait(c: Case, most: number): number {
    const items = Array.from({ length: c.count }, (_, i) => ({ id: `t${String(i).padStart(3, "0")}` }))
    const bad = c.alwaysRefused ? items[Math.floor(c.count / 2)]!.id : undefined
    const lastChecked: Record<string, number> = {}
    const refused: Refused = {}
    const waited = new Map<string, number>()
    const budget = Math.min(Math.max(c.every / 2, 1.5 * MIN), 14 * MIN)
    let [now, pausedUntil, step, windowStart, longest] = [NOW, 0, 0, -Infinity, 0]
    let answered: number[] = []
    const answersNow = (id: string) => {
        if (c.limit === "sliding") answered = answered.filter(at => now - at < c.window)
        else {
            const start = c.limit === "clock" ? now - (now % c.window) : windowStart
            if (now - start >= c.window || start !== windowStart) {
                windowStart = c.limit === "clock" ? start : now
                answered = []
            }
        }
        if (id === bad || answered.length >= c.answers) return false
        answered.push(now)
        return true
    }
    for (let run = 0, asked = 0; asked < most * 3 && run < most * 24; run++, now += c.every) {
        if (now < pausedUntil) continue
        const start = now
        const manual = c.how === "manual" || (c.how === "mixed" && run % 3 === 0)
        const due = manual ? items : items.filter(({ id }) => now - (lastChecked[id] ?? 0) >= c.every)
        const lastAnswer = Math.max(-Infinity, ...Object.values(lastChecked))
        const site = () => ({ steady: answersInARow(Object.values(lastChecked)), lastAnswer })
        const list = askOrder(due, { lastChecked, now, refused, site })
        const read = new Set<string>()
        for (const { id } of list) {
            if (!manual && now - start >= budget) break
            now += 1000
            if (!answersNow(id)) {
                noteRefusal(refused, id, now, { ...site(), answered: read.size })
                pausedUntil = now + Math.min(c.pause ?? 30 * MIN * 2 ** step++, 6 * HOUR)
                break
            }
            read.add(id)
            step = 0
            lastChecked[id] = now
            delete refused[id]
            now += 2000
        }
        asked += list.length > 0 ? 1 : 0
        if (read.size > 0 || list[0]?.id === bad)
            for (const { id } of due) {
                waited.set(id, read.has(id) ? 0 : (waited.get(id) ?? 0) + 1)
                if (id !== bad) longest = Math.max(longest, waited.get(id)!)
            }
        now = Math.max(start, now - c.every)
    }
    return longest
}

// The bound: with a fixed window, as many runs as reading all titles takes at one less than the site answers, since a
// title that only shows whether the site answers may take one place. A title that is always refused adds 8 runs, and the
// runs that fit in 6 quiet hours. A sliding window frees places one by one, so a run is only sure to read one title, and
// beside an always refused title it can refuse a good one for up to 4 rounds.
function bound({ count, answers, limit, every, pause = 30 * MIN, how, alwaysRefused }: Case): number {
    const budget = how === "manual" ? Infinity : Math.floor(Math.min(Math.max(every / 2, 1.5 * MIN), 14 * MIN) / 3000)
    const places = limit === "sliding" ? 1 : Math.max(1, Math.min(answers, budget) - 1)
    const quiet = Math.ceil((6 * HOUR) / Math.max(every, pause)) + 1
    const rounds = limit === "sliding" && alwaysRefused ? 4 : 1
    return rounds * Math.ceil(count / places) + (alwaysRefused ? quiet + 8 : 0)
}

function randomNumbers(seed: number) {
    let state = seed
    return () => {
        state = (state + 0x6d2b79f5) | 0
        let r = Math.imul(state ^ (state >>> 15), 1 | state)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 2 ** 32
    }
}

const CASES = Number(process.env["ASK_ORDER_CASES"] ?? 150)

it("reads every title within a bounded number of runs, whatever the site's limit and the schedule", () => {
    const over: string[] = []
    for (let seed = 1; seed <= CASES; seed++) {
        const random = randomNumbers(seed)
        const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
        const c: Case = {
            count: 1 + Math.floor(random() * 100),
            answers: random() < 0.4 ? pick([1, 2, 3]) : 1 + Math.floor(random() * 100),
            window: pick([1, 10, 30, 60, 90, 120, 360]) * MIN,
            limit: pick(["fixed", "clock", "sliding"]),
            every: pick([5, 10, 15, 30, 45, 60, 180, 360, 720, 1440]) * MIN,
            pause: pick([undefined, 1, 10, 60, 120, 360].map(minutes => minutes && minutes * MIN)),
            how: pick(["manual", "scheduled", "mixed"]),
            alwaysRefused: random() < 0.5
        }
        const most = bound(c)
        const longest = longestWait(c, most)
        if (longest > most) over.push(`seed ${seed}: ${longest} runs, not ${most}, ${JSON.stringify(c)}`)
    }
    expect(over).toEqual([])
}, 900_000)
