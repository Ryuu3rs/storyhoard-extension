import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"
import { FakeAniList, refused, type AniListRequest } from "../../test-support/fake-anilist"

// The AniList sync against an AniList that keeps a list per account, through the real handlers, settings store, title
// writes and alarms. The browser stops the background about half a minute after it woke, wherever the sync is then;
// a new one is only woken by an alarm.

const START = Date.UTC(2026, 11, 20, 12)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const LIFE_MS = 30_000
const ANSWER_MS = 300
const ALARM = "anilist-sync"

let aniList: FakeAniList
let allowed: boolean
let lookups: string[]
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(START)
    fakeBrowser.reset()
    allowed = true
    lookups = []
    vi.stubGlobal("browser", { ...fakeBrowser, permissions: { contains: async () => allowed } })
    // A pause is over at once, but its time passes.
    vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => {
        pass(ms)
        run()
        return 0
    })
    aniList = new FakeAniList()
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
        pass(ANSWER_MS)
        if (!new Headers(init?.headers).has("Authorization")) {
            // The lookup of a title that has no AniList id yet, which finds nothing.
            lookups.push((JSON.parse(String(init?.body)) as { variables: { search: string } }).variables.search)
            return new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })
        }
        return aniList.fetch(init)
    })
    const { _resetProtectedStoreForTests } = await import("../../core/protected-store")
    await _resetProtectedStoreForTests()
    const { db } = await import("../../core/db/database")
    await Promise.all([db.manga.clear(), db.chapters.clear()])
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

const title = (n: number, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `demo:manga:t${String(n).padStart(3, "0")}`,
    title: `Title ${n}`,
    normalizedTitle: `title ${n}`,
    authors: [],
    status: "ongoing",
    addedAt: START - 9 * HOUR,
    updatedAt: START - 9 * HOUR,
    sourceId: "demo",
    sourceUrl: `https://demo.example/manga/t${n}`,
    anilistId: n,
    lastReadChapterNumber: 10 + n,
    lastReadAt: START - 8 * HOUR - n * MINUTE,
    ...extra
})

// A background as the browser starts it: nothing of the one before is left but what was stored.
async function startBackground() {
    vi.resetModules()
    const { db } = await import("../../core/db/database")
    const { abortAniListSync, anilistHandlers, runAniListSync } = await import("./handlers")
    const { libraryHandlers } = await import("../library/handlers")
    const { configureAniListAlarm } = await import("../../background/alarms")
    const titles = await import("../../core/repositories/titles")
    const { getAniListConfig, setAniListConfig } = await import("./anilist")
    const ask = async (type: string, extra: object = {}): Promise<Record<string, unknown>> =>
        (await { ...anilistHandlers, ...libraryHandlers }[type]!({ type, ...extra } as never, {} as never)) as never
    return {
        ask,
        db,
        titles,
        runAniListSync,
        abortAniListSync,
        configureAniListAlarm,
        getAniListConfig,
        setAniListConfig
    }
}
type Background = Awaited<ReturnType<typeof startBackground>>

const config = (background: Background, patch: object) => background.ask("anilist:config", { config: patch })

// Runs a sync until it ends by itself or the browser stops the background, in the middle of a request.
function runPart(background: Background, lifeMs = LIFE_MS): Promise<"ended" | "stopped"> {
    const end = Date.now() + lifeMs
    const before = aniList.before
    return new Promise((resolve, reject) => {
        aniList.before = request => {
            if (Date.now() < end) return before?.(request)
            aniList.before = before
            resolve("stopped")
            return new Promise(() => undefined)
        }
        background.runAniListSync().then(() => {
            aniList.before = before
            resolve("ended")
        }, reject)
    })
}

// The next alarm wakes a new background. Undefined when there is none, and nothing would ever go on.
async function wake(lifeMs = LIFE_MS): Promise<Background | undefined> {
    const alarm = await fakeBrowser.alarms.get(ALARM)
    if (!alarm) return undefined
    vi.setSystemTime(Math.max(Date.now(), alarm.scheduledTime))
    const background = await startBackground()
    await runPart(background, lifeMs)
    return background
}

const timesAsked = (kind: AniListRequest["kind"]) => {
    const times = new Map<number, number>()
    for (const { kind: k, mediaId } of aniList.requests) {
        if (k === kind && mediaId !== undefined) times.set(mediaId, (times.get(mediaId) ?? 0) + 1)
    }
    return times
}

describe("a sync decides from the title as it is when AniList has answered", () => {
    const ID = title(2).id
    // Title 2 was paused here an hour ago at chapter 20. AniList has it as being read, at chapter 5, for two days.
    const PAUSED = { readingStatus: "paused" as const, readingStatusUpdatedAt: START - HOUR, lastReadChapterNumber: 20 }
    const settle = async (background: Background, settings: object) => {
        const list = aniList.account("reader")
        for (const id of [1, 2]) {
            aniList.change(list, id, { progress: 5, status: "CURRENT" })
            list.get(id)!.updatedAt = (START - 48 * HOUR) / 1000
        }
        await background.db.manga.bulkPut([title(1), title(2, PAUSED)])
        await config(background, { token: "reader", ...settings })
        return list
    }
    // While AniList answers the request of this kind for this title, the reader does something.
    const during = (kind: AniListRequest["kind"], mediaId: number, act: () => Promise<unknown>) => {
        let done = false
        aniList.before = async request => {
            if (done || request.kind !== kind || request.mediaId !== mediaId) return
            done = true
            await act()
            pass(100)
        }
    }

    type Change = {
        act: (background: Background) => Promise<unknown>
        there: { progress: number; status: string }
        here: { status: string | undefined; number: number } | undefined
    }
    const CHANGES: Record<string, Change> = {
        "another status is set": {
            act: b => b.titles.setReadingStatus(ID, "dropped"),
            there: { progress: 20, status: "DROPPED" },
            here: { status: "dropped", number: 20 }
        },
        "the number is lowered": {
            act: b => b.titles.setChapterNumbers(ID, { lastReadChapterNumber: 3 }),
            there: { progress: 5, status: "CURRENT" },
            here: { status: undefined, number: 3 }
        },
        "the next chapters are read": {
            act: b => b.titles.setChapterNumbers(ID, { lastReadChapterNumber: 30 }),
            there: { progress: 30, status: "CURRENT" },
            here: { status: undefined, number: 30 }
        },
        "the title is put on hold": {
            act: b => b.ask("library:hold", { mangaId: ID, onHold: true }),
            there: { progress: 5, status: "CURRENT" },
            here: { status: "paused", number: 20 }
        },
        "the title is removed": {
            act: b => b.ask("library:remove", { mangaId: ID }),
            there: { progress: 5, status: "CURRENT" },
            here: undefined
        }
    }
    const MOMENTS = [
        ["an earlier title", "progress", 1],
        ["this title's number", "progress", 2],
        ["this title's entry", "entry", 2]
    ] as const
    const cases = Object.entries(CHANGES).flatMap(([what, change]) =>
        MOMENTS.flatMap(([where, kind, mediaId]) =>
            [false, true].map(pull => ({ what, where, kind, mediaId, pull, ...change }))
        )
    )

    it.each(cases)(
        "$what while AniList is asked for $where (pull $pull)",
        async ({ kind, mediaId, pull, act, there, here }) => {
            const background = await startBackground()
            const list = await settle(background, { statusPush: true, statusPull: pull })
            during(kind, mediaId, () => act(background))

            await background.runAniListSync()

            expect(list.get(2)).toMatchObject(there)
            const row = await background.db.manga.get(ID)
            expect(row && { status: row.readingStatus, number: row.lastReadChapterNumber }).toEqual(here)
        }
    )

    it("a title put on hold after it was found off the AniList list is not marked dropped", async () => {
        const background = await startBackground()
        const list = await settle(background, { syncMembership: true })
        await background.runAniListSync()
        list.delete(2)
        during("progress", 1, () => background.ask("library:hold", { mangaId: ID, onHold: true }))

        await background.runAniListSync()

        expect(await background.db.manga.get(ID)).toMatchObject({ onHold: true, readingStatus: "paused" })
        expect(list.has(2)).toBe(false)
    })

    it("a title that is back on the AniList list by the time it is its turn is not marked dropped", async () => {
        const background = await startBackground()
        const list = await settle(background, { syncMembership: true })
        await background.runAniListSync()
        list.delete(2)
        during("progress", 1, async () => aniList.change(list, 2, { progress: 5, status: "CURRENT" }))

        await background.runAniListSync()

        expect(await background.db.manga.get(ID)).toMatchObject({ readingStatus: "paused" })
        expect(list.get(2)).toMatchObject({ progress: 20 })
    })

    // Sent on its own, the number made AniList's entry the newest of the two, and the pause here was taken back.
    it("sending the number does not make AniList's older status win over the one set here", async () => {
        const background = await startBackground()
        const list = await settle(background, { statusPush: true, statusPull: true })

        await background.runAniListSync()

        expect(list.get(2)).toMatchObject({ progress: 20, status: "PAUSED" })
        expect(await background.db.manga.get(ID)).toMatchObject(PAUSED)
    })

    it("nor when the background is stopped before AniList has answered", async () => {
        const background = await startBackground()
        const list = await settle(background, { statusPush: true, statusPull: true })
        const answer = aniList.fetch.bind(aniList)
        await new Promise<void>(stopped => {
            aniList.fetch = async init => {
                const response = await answer(init)
                if (aniList.saved.at(-1) !== 2) return response
                // AniList took the change, and nobody is left to hear it.
                stopped()
                return new Promise(() => undefined)
            }
            void background.runAniListSync()
        })
        aniList.fetch = answer

        await (await startBackground()).runAniListSync()

        expect(list.get(2)).toMatchObject({ progress: 20, status: "PAUSED" })
        expect(await background.db.manga.get(ID)).toMatchObject(PAUSED)
    })

    it("a title set back to an earlier chapter stays there, however often AniList says it was finished", async () => {
        const background = await startBackground()
        const list = await settle(background, { statusPush: true, statusPull: true })
        aniList.totals.set(1, 50)
        aniList.change(list, 1, { progress: 50, status: "COMPLETED" })
        await background.db.manga.put(title(1, { lastReadChapterNumber: 45, latestChapterNumber: 50 }))
        await background.runAniListSync()
        expect(await background.db.manga.get(title(1).id)).toMatchObject({ lastReadChapterNumber: 50 })

        pass(HOUR)
        await background.titles.setChapterNumbers(title(1).id, { lastReadChapterNumber: 10 })
        const reset = await background.db.manga.get(title(1).id)
        for (let round = 0; round < 3; round++) {
            pass(3 * HOUR)
            await background.runAniListSync()
        }

        // Nothing AniList said was new, so the title was not written either: it would sort as just updated.
        expect(await background.db.manga.get(title(1).id)).toEqual(reset)
        expect(list.get(1)).toMatchObject({ progress: 50, status: "COMPLETED" })

        // Finished again on AniList after the reset.
        pass(HOUR)
        aniList.change(list, 1, { progress: 50, status: "COMPLETED" })
        await background.runAniListSync()
        expect(await background.db.manga.get(title(1).id)).toMatchObject({ lastReadChapterNumber: 50 })
    })
})

describe("a sync that is cut off goes on where it stopped", () => {
    const COUNT = 40
    const LONG_AGO = START - 90 * 24 * HOUR
    const status = (background: Background) => background.ask("anilist:status")
    // What a member of 0.35.3 has stored: a token, the settings and the time of a sync of months ago.
    const linked = async (settings: object = {}, count = COUNT) => {
        const background = await startBackground()
        const { setProtected } = await import("../../core/protected-store")
        await setProtected("anilistConfig", {
            token: "reader",
            autoSync: true,
            syncMembership: false,
            lastSyncAt: LONG_AGO,
            ...settings
        })
        await background.db.manga.bulkPut(Array.from({ length: count }, (_, i) => title(i + 1)))
        return { background, list: aniList.account("reader") }
    }
    const roundOf = async (background: Background) =>
        (await status(background))["round"] as { done: number; total: number }

    it("reaches the end of a big library in parts, says how far it is, and only then that it synced", async () => {
        const { background, list } = await linked()
        expect(await runPart(background)).toBe("stopped")

        const seen: number[] = []
        let last = background
        for (let part = 0; part < 20 && (await roundOf(last)); part++) {
            const { round, lastSyncAt } = (await status(last)) as {
                round: { done: number; total: number }
                lastSyncAt: number
            }
            expect(round.total).toBe(COUNT)
            expect(lastSyncAt).toBe(LONG_AGO)
            seen.push(round.done)
            const next = await wake()
            expect(next, "an alarm goes on with it").toBeDefined()
            last = next!
        }

        expect(seen.length).toBeGreaterThan(1)
        expect(seen).toEqual([...seen].sort((a, b) => a - b))
        expect(seen[0]).toBeGreaterThan(0)
        const finished = await status(last)
        expect(finished["round"]).toBeUndefined()
        expect(finished["lastSyncAt"]).toBeGreaterThan(START)
        expect([...list].map(([id, { progress }]) => [id, progress]).sort(([a], [b]) => a! - b!)).toEqual(
            Array.from({ length: COUNT }, (_, i) => [i + 1, 11 + i])
        )
        // Every title once: only the one a stop fell on is asked about again.
        expect(new Set(aniList.saved).size).toBe(aniList.saved.length)
        const twice = [...timesAsked("progress")].filter(([, times]) => times > 1)
        expect(twice.length).toBeLessThanOrEqual(seen.length)
    })

    it("does nothing to the library or AniList before the first sync after the update", async () => {
        const { background } = await linked()
        await background.configureAniListAlarm()
        expect(aniList.requests).toEqual([])
        expect(await status(background)).toMatchObject({ hasToken: true, lastSyncAt: LONG_AGO })
        expect(await roundOf(background)).toBeUndefined()
    })

    it("goes on after a restart of the browser that lost the alarm, and with auto-sync off", async () => {
        const { background } = await linked({ autoSync: false })
        await runPart(background)
        const { done } = await roundOf(background)
        await fakeBrowser.alarms.clear(ALARM)

        await (await startBackground()).configureAniListAlarm()
        const next = await wake()

        const round = await roundOf(next!)
        expect(round ? round.done : COUNT).toBeGreaterThan(done)
        while (await roundOf(next!)) await wake()
        expect(await fakeBrowser.alarms.get(ALARM), "done, and nothing runs by itself").toBeUndefined()
    })

    it("an automatic sync waits three hours again once every title is done", async () => {
        const { background } = await linked({}, 3)
        expect(await runPart(background)).toBe("ended")
        expect(await fakeBrowser.alarms.get(ALARM)).toMatchObject({ periodInMinutes: 180 })
    })

    it("never does a title twice in one round when the library changed in between", async () => {
        const { background } = await linked({ syncMembership: true })
        await runPart(background)
        const { done } = await roundOf(background)
        const next = await startBackground()
        // One that was done moves to another source, one to come is removed, one is added, and one done is read.
        await next.db.manga.delete(title(1).id)
        await next.db.manga.put(title(1, { id: "zz:manga:t001", sourceId: "zz" }))
        await next.db.manga.delete(title(COUNT).id)
        await next.db.manga.bulkPut([title(98, { id: "aa:manga:t098" }), title(99, { id: "zz:manga:t099" })])
        await next.titles.setChapterNumbers(title(2).id, { lastReadChapterNumber: 500 })

        let last = next
        for (let part = 0; part < 20 && (await roundOf(last)); part++) last = (await wake())!

        expect(done).toBeGreaterThan(2)
        const list = aniList.account("reader")
        expect(list.has(COUNT), "removed before its turn").toBe(false)
        expect(new Set(aniList.saved).size).toBe(aniList.saved.length)
        expect([list.has(98), list.has(99), list.get(2)?.progress]).toEqual([false, false, 12])

        await wake(10 * HOUR)
        expect([list.get(98)?.progress, list.get(99)?.progress, list.get(2)?.progress]).toEqual([108, 109, 500])
        expect((await last.db.manga.toArray()).filter(m => m.readingStatus)).toEqual([])
    })

    it("a title taken off the AniList list is marked dropped also when a later part gets to it", async () => {
        const { background, list } = await linked({ syncMembership: true })
        aniList.change(list, 900, { progress: 1 })
        await runPart(background, 10 * HOUR)
        list.delete(35)
        await wake()
        expect((await background.db.manga.get(title(35).id))?.readingStatus).toBeUndefined()

        let last = background
        for (let part = 0; part < 20 && (await roundOf(last)); part++) last = (await wake())!

        expect(await background.db.manga.get(title(35).id)).toMatchObject({ readingStatus: "dropped" })
        expect(list.has(35)).toBe(false)
        expect((await background.db.manga.toArray()).filter(m => m.readingStatus).length).toBe(1)
    })

    it("stops for a waiting update and goes on from there", async () => {
        const { background } = await linked()
        aniList.before = request => {
            if (request.kind === "progress" && request.mediaId === 5) background.abortAniListSync()
        }
        await background.runAniListSync()
        expect(await roundOf(background)).toMatchObject({ done: 5, total: COUNT })
        aniList.before = undefined

        await wake(10 * HOUR)
        expect(timesAsked("progress").get(5)).toBe(1)
        expect(new Set(aniList.saved).size).toBe(COUNT)
    })

    it("a second start does not run beside the first", async () => {
        const { background } = await linked({}, 5)
        await Promise.all([background.runAniListSync(), background.runAniListSync()])
        expect(aniList.saved.length).toBe(5)
    })

    describe("AniList's request limit", () => {
        it("waits as long as AniList asks, then goes on with the same title", async () => {
            const { background, list } = await linked({}, 6)
            let busyUntil = 0
            aniList.before = request => {
                if (request.kind === "save" && request.mediaId === 3 && busyUntil === 0) busyUntil = Date.now() + 95_000
                if (Date.now() < busyUntil) return refused(429, "Too Many Requests.", { "Retry-After": "95" })
            }
            await background.runAniListSync()
            const refusedAt = Date.now()
            const requests = aniList.requests.length
            expect(await status(background)).toMatchObject({ round: { done: 2, total: 6 }, lastSyncAt: LONG_AGO })

            // Sync now, pressed while AniList asked to be left alone.
            await background.runAniListSync()
            expect(aniList.requests.length).toBe(requests)

            const next = await wake()
            expect(aniList.requests[requests]!.at - refusedAt).toBeGreaterThanOrEqual(95_000)
            expect(await roundOf(next!)).toBeUndefined()
            expect(list.size).toBe(6)
        })

        it("waits a minute when AniList does not say how long, and says it is not done", async () => {
            const { background } = await linked({}, 6)
            aniList.before = () => refused(429, "Too Many Requests.")
            await background.runAniListSync()
            const { scheduledTime } = (await fakeBrowser.alarms.get(ALARM))!
            expect(scheduledTime - Date.now()).toBeGreaterThanOrEqual(MINUTE)
            expect(scheduledTime - Date.now()).toBeLessThanOrEqual(2 * MINUTE)
            expect(await roundOf(background)).toMatchObject({ done: 0, total: 6 })
        })

        it("a wrong clock does not make it wait for ever", async () => {
            const { background } = await linked({}, 6)
            aniList.before = () => refused(429, "Too Many Requests.")
            await background.runAniListSync()
            aniList.before = undefined
            vi.setSystemTime(START - 400 * 24 * HOUR)
            const next = await startBackground()
            await next.configureAniListAlarm()
            for (let part = 0; part < 3; part++) await wake()
            expect(await roundOf(next)).toBeUndefined()
        })
    })

    describe("an AniList that does not answer", () => {
        it("keeps the place through an outage and never says it is done", async () => {
            const { background, list } = await linked({}, 6)
            let down = true
            aniList.before = request => {
                if (down && request.mediaId === 4) return refused(503, "Service Unavailable")
            }
            await background.runAniListSync()
            expect(await status(background)).toMatchObject({
                round: { done: 3, total: 6 },
                problem: "offline",
                lastSyncAt: LONG_AGO
            })
            down = false
            const next = await wake()
            expect(await status(next!)).not.toMatchObject({ problem: "offline" })
            expect(await roundOf(next!)).toBeUndefined()
            expect(list.size).toBe(6)
        })

        it("one title AniList refuses is passed over, counted, and holds up none of the others", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {})
            const { background, list } = await linked({}, 6)
            aniList.before = request => (request.mediaId === 4 ? refused(404, "Not Found.") : undefined)
            await background.runAniListSync()
            expect(await status(background)).toMatchObject({ missed: 1 })
            expect(await roundOf(background)).toBeUndefined()
            expect([...list.keys()].sort()).toEqual([1, 2, 3, 5, 6])

            aniList.before = undefined
            await background.runAniListSync()
            expect((await status(background))["missed"]).toBeUndefined()
        })

        it("one title AniList always fails on is passed over after three tries", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {})
            const { background, list } = await linked({}, 6)
            aniList.before = request => (request.mediaId === 4 ? refused(500, "Internal Server Error") : undefined)
            await background.runAniListSync()
            let last = background
            let parts = 1
            for (; parts < 20 && (await roundOf(last)); parts++) last = (await wake())!
            expect(parts).toBe(3)
            expect(await status(last)).toMatchObject({ missed: 1 })
            expect(list.size).toBe(5)
        })

        it("a refused sign-in is said, and connecting the same account again goes on", async () => {
            const { background, list } = await linked({}, 6)
            aniList.before = request => (request.mediaId === 4 ? refused(400, "Invalid token") : undefined)
            await background.runAniListSync()
            expect(await status(background)).toMatchObject({ round: { done: 3, total: 6 }, problem: "token" })

            aniList.before = undefined
            aniList.account("new token", "reader")
            await config(background, { token: "" })
            const connected = await config(background, { token: "new token" })
            expect(connected).toMatchObject({
                round: { done: 3, total: 6 },
                viewerName: "reader",
                lastSyncAt: LONG_AGO
            })
            expect(connected["problem"]).toBeUndefined()
            await wake()
            expect(list.size).toBe(6)
            expect(timesAsked("progress").get(1)).toBe(1)
        })
    })

    describe("Firefox's data permission", () => {
        beforeEach(() => vi.stubEnv("BROWSER", "firefox"))

        it("an automatic sync without it sends nothing and says so", async () => {
            const { background } = await linked({}, 6)
            allowed = false
            await background.configureAniListAlarm()
            await wake()
            expect(aniList.requests).toEqual([])
            expect(await status(background)).toMatchObject({ problem: "permission", lastSyncAt: LONG_AGO })

            allowed = true
            expect((await status(background))["problem"]).toBeUndefined()
        })

        it("taken back halfway it stops the sync, which goes on once it is given again", async () => {
            const { background } = await linked()
            await runPart(background)
            const { done } = await roundOf(background)
            const requests = aniList.requests.length
            allowed = false
            const next = await wake()
            expect(aniList.requests.length).toBe(requests)
            expect(await status(next!)).toMatchObject({ problem: "permission", round: { done, total: COUNT } })
            // Not every minute for as long as the reader leaves it like this.
            expect((await fakeBrowser.alarms.get(ALARM))!.scheduledTime - Date.now()).toBeGreaterThan(30 * MINUTE)

            allowed = true
            await wake(10 * HOUR)
            expect(new Set(aniList.saved).size).toBe(COUNT)
        })
    })

    it("a title without an AniList entry is looked up and is no reason to say it is not done", async () => {
        const { background } = await linked({}, 0)
        await background.db.manga.put(title(1, { anilistId: undefined } as never))
        await background.runAniListSync()
        expect(lookups).toEqual(["Title 1"])
        expect((await status(background))["missed"]).toBeUndefined()
        expect((await status(background))["lastSyncAt"]).toBeGreaterThan(START)
    })
})

describe("linking another AniList account", () => {
    const library = [1, 2, 3].map(n => title(n))
    const statuses = async (background: Background) => (await background.db.manga.toArray()).map(m => m.readingStatus)
    const start = async (settings: object = { syncMembership: true, statusPush: true, statusPull: true }) => {
        const background = await startBackground()
        const first = aniList.account("first")
        for (const n of [1, 2, 3]) aniList.change(first, n, { progress: 5, status: "CURRENT" })
        const second = aniList.account("second")
        aniList.change(second, 99, { progress: 5, status: "CURRENT" })
        await background.db.manga.bulkPut(library)
        await config(background, { token: "first", ...settings })
        return { background, first, second }
    }

    it("does not mark the library dropped because the new account has an empty list", async () => {
        const { background, second } = await start()
        await background.runAniListSync()
        await config(background, { token: "" })
        const connected = await config(background, { token: "second" })
        expect(connected["lastSyncAt"], "the new account was never synced").toBeUndefined()

        await background.runAniListSync()

        expect(await statuses(background)).toEqual([undefined, undefined, undefined])
        expect([1, 2, 3].map(n => second.get(n)?.progress)).toEqual([11, 12, 13])
    })

    it("does not drop either when AniList could not say whose token it is", async () => {
        const { background } = await start()
        await background.runAniListSync()
        aniList.before = request => (request.kind === "viewer" ? refused(503, "Service Unavailable") : undefined)
        await config(background, { token: "second" })
        aniList.before = undefined
        await background.runAniListSync()
        expect(await statuses(background)).toEqual([undefined, undefined, undefined])
    })

    it("connecting the same account again keeps what is known of it", async () => {
        const { background, first } = await start()
        await background.runAniListSync()
        const { lastSyncAt } = await background.ask("anilist:status")
        await config(background, { token: "" })
        first.delete(2)
        aniList.account("first again", "first")
        expect(await config(background, { token: "first again" })).toMatchObject({ lastSyncAt, viewerName: "first" })
        await background.runAniListSync()
        expect(await statuses(background)).toEqual([undefined, "dropped", undefined])
    })

    it.each(["progress", "entry", "save"] as const)(
        "a sync that runs while the account changes (at a %s request) ends there",
        async kind => {
            const { background, first, second } = await start()
            aniList.change(first, 2, { progress: 5, status: "DROPPED" })
            let changed = false
            aniList.before = async request => {
                if (changed || request.kind !== kind || request.mediaId !== 2) return
                changed = true
                await config(background, { token: "second" })
            }
            await background.runAniListSync()
            const later = aniList.requests.slice(aniList.requests.findIndex(r => r.token === "second"))
            expect(changed).toBe(true)
            expect(later.filter(r => r.token === "first" && r.kind === "save")).toEqual([])
            expect(first.get(3)?.progress).toBe(5)
            const { round, lastSyncAt } = await background.ask("anilist:status")
            expect({ round, lastSyncAt }).toEqual({ round: undefined, lastSyncAt: undefined })
            expect((await background.getAniListConfig()).token).toBe("second")

            await background.runAniListSync()
            expect(await statuses(background)).toEqual([undefined, kind === "save" ? "dropped" : undefined, undefined])
            expect([1, 2, 3].map(n => second.get(n)?.progress)).toEqual([11, 12, 13])
        }
    )

    it("a token AniList is too busy to check is saved, not called wrong", async () => {
        const background = await startBackground()
        aniList.before = () => refused(429, "Too Many Requests.")
        expect(await config(background, { token: "first" })).toMatchObject({ hasToken: true })
    })
})
