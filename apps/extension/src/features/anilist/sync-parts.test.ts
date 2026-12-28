import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"
import { FakeAniList, refused, type AniListRequest, type Entry } from "../../test-support/fake-anilist"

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
// What AniList answers when it is asked for a title that has no AniList id yet. Without it, that it has none.
let lookup: ((search: string) => Response) | undefined
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(START)
    fakeBrowser.reset()
    allowed = true
    lookups = []
    lookup = undefined
    // The fake fires an alarm that has no delay at once, a browser after one whole period.
    const alarms = {
        ...fakeBrowser.alarms,
        create: (name: string, info: { delayInMinutes?: number; periodInMinutes?: number }) =>
            fakeBrowser.alarms.create(name, { delayInMinutes: info.periodInMinutes!, ...info })
    }
    vi.stubGlobal("browser", { ...fakeBrowser, alarms, permissions: { contains: async () => allowed } })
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
            const { search } = (JSON.parse(String(init?.body)) as { variables: { search: string } }).variables
            lookups.push(search)
            return lookup?.(search) ?? new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })
        }
        return aniList.answer(init)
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

const unread = ({ lastReadChapterNumber: _number, ...rest }: LibraryManga): LibraryManga => rest as LibraryManga

// A background as the browser starts it: nothing of the one before is left but what was stored.
async function startBackground() {
    vi.resetModules()
    const { db } = await import("../../core/db/database")
    const { abortAniListSync, anilistHandlers, runAniListSync, runDueAniListSync } = await import("./handlers")
    const { libraryHandlers } = await import("../library/handlers")
    const { configureAniListAlarm } = await import("../../background/alarms")
    const titles = await import("../../core/repositories/titles")
    const { getAniListConfig } = await import("./anilist")
    const ask = async (type: string, extra: object = {}): Promise<Record<string, unknown>> =>
        (await { ...anilistHandlers, ...libraryHandlers }[type]!({ type, ...extra } as never, {} as never)) as never
    return {
        ask,
        db,
        titles,
        runAniListSync,
        runDueAniListSync,
        abortAniListSync,
        configureAniListAlarm,
        getAniListConfig
    }
}
type Background = Awaited<ReturnType<typeof startBackground>>

const config = (background: Background, patch: object) => background.ask("anilist:config", { config: patch })

// Runs a sync until it ends by itself or the browser stops the background, in the middle of a request.
function runPart(
    background: Background,
    lifeMs = LIFE_MS,
    run: () => Promise<unknown> = background.runAniListSync
): Promise<"ended" | "stopped"> {
    const end = Date.now() + lifeMs
    const before = aniList.before
    return new Promise((resolve, reject) => {
        aniList.before = request => {
            if (Date.now() < end) return before?.(request)
            aniList.before = before
            resolve("stopped")
            return new Promise(() => undefined)
        }
        run().then(() => {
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
    await runPart(background, lifeMs, background.runDueAniListSync)
    return background
}

// The alarms go on until every title was done.
async function toTheEnd(background: Background): Promise<Background> {
    let last = background
    for (let part = 0; (await last.getAniListConfig()).round; part++) {
        expect(part, "a sync ends").toBeLessThan(40)
        const next = await wake()
        expect(next, "an alarm goes on with it").toBeDefined()
        last = next!
    }
    return last
}

const BOTH = { statusPush: true, statusPull: true }

// An account that is linked, with what is in the library and, for two days, on its AniList list.
async function given(
    settings: object,
    rows: LibraryManga[],
    entries: [mediaId: number, progress: number, status?: string][]
) {
    const background = await startBackground()
    const { setProtected } = await import("../../core/protected-store")
    const linked = { token: "reader", viewerName: "reader", autoSync: true, syncMembership: false }
    await setProtected("anilistConfig", { ...linked, ...settings })
    await background.db.manga.bulkPut(rows)
    const list = aniList.account("reader")
    for (const [mediaId, progress, status = "CURRENT"] of entries) {
        aniList.change(list, mediaId, { progress, status })
        list.get(mediaId)!.updatedAt = (START - 48 * HOUR) / 1000
    }
    const nextSync = async () => {
        pass(3 * HOUR)
        await background.runAniListSync()
    }
    return { background, list, nextSync }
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
        ["an earlier title", "entry", 1],
        ["this title", "entry", 2]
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
        const answer = aniList.answer.bind(aniList)
        await new Promise<void>(stopped => {
            aniList.answer = async init => {
                const response = await answer(init)
                if (aniList.saved.at(-1) !== 2) return response
                // AniList took the change, and nobody is left to hear it.
                stopped()
                return new Promise(() => undefined)
            }
            void background.runAniListSync()
        })
        aniList.answer = answer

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

    it("does no title twice in one round but the one read since, when the library changed in between", async () => {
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
        expect(aniList.saved.filter((id, i) => aniList.saved.indexOf(id) !== i)).toEqual([2])
        // What was added goes out too before it says that it synced.
        expect([list.has(98), list.has(99), list.get(2)?.progress]).toEqual([true, true, 500])

        await wake(10 * HOUR)
        expect([list.get(98)?.progress, list.get(99)?.progress]).toEqual([108, 109])
        expect((await last.db.manga.toArray()).filter(m => m.readingStatus)).toEqual([])
    })

    it("a title that moves to another source before its turn is there when it says that it synced", async () => {
        const { background, list } = await linked({ autoSync: false })
        await runPart(background)
        const next = await startBackground()
        await next.db.manga.delete(title(38).id)
        await next.db.manga.put(title(38, { id: "zz:manga:t038", sourceId: "zz" }))
        await runPart(next, 10 * HOUR)
        expect({ round: await roundOf(next), there: list.get(38)?.progress }).toEqual({ round: undefined, there: 48 })
    })

    describe("a switch turned on while a sync is halfway is done for every title before it says that it synced", () => {
        type Switch = {
            rows: (n: number) => LibraryManga
            there?: string
            done: (b: Background, list: Map<number, { status: string }>) => Promise<unknown[]>
        }
        const SWITCHES: Record<string, Switch> = {
            statusPush: {
                rows: n => title(n, { readingStatus: "paused", readingStatusUpdatedAt: START - HOUR }),
                done: async (_b, list) => [...list.values()].map(e => e.status === "PAUSED")
            },
            statusPull: {
                rows: n => title(n),
                there: "DROPPED",
                done: async b => (await b.db.manga.toArray()).map(m => m.readingStatus === "dropped")
            },
            syncMembership: {
                rows: n => (n % 2 ? title(n) : unread(title(n))),
                done: async (b, list) => (await b.db.manga.toArray()).map(m => list.has(m.anilistId!))
            }
        }
        const WHEN = ["between two parts", "during one", "as its last title is done", "off and on again"] as const
        it.each(Object.entries(SWITCHES).flatMap(([name, how]) => WHEN.map(when => ({ name, when, ...how }))))(
            "$name, $when",
            async ({ name, when, rows, there, done }) => {
                const again = when === "off and on again"
                const { background, list } = await linked({ autoSync: false, [name]: again }, 0)
                await background.db.manga.bulkPut(Array.from({ length: COUNT }, (_, i) => rows(i + 1)))
                for (let n = 1; there && n <= COUNT; n++) aniList.change(list, n, { progress: 1, status: there })

                let last = background
                if (when === "during one" || when === "as its last title is done") {
                    let turned = false
                    aniList.before = async request => {
                        if (turned || request.kind !== "save") return
                        if (when !== "during one" && request.mediaId! < COUNT - 1) return
                        turned = true
                        await config(background, { [name]: true })
                    }
                    await runPart(background, 10 * HOUR)
                    expect(turned).toBe(true)
                } else {
                    const partOf = async (b: Background) => {
                        await runPart(b, LIFE_MS / 3)
                        expect(await roundOf(b)).toBeDefined()
                    }
                    await partOf(background)
                    if (again) {
                        last = await startBackground()
                        await config(last, { [name]: false })
                        await partOf(last)
                    }
                    last = await startBackground()
                    await config(last, { [name]: true })
                    await runPart(last, 10 * HOUR)
                }

                expect(await roundOf(last)).toBeUndefined()
                expect((await done(last, list)).filter(it => !it)).toEqual([])
            }
        )
    })

    it.each(["between two parts", "during one"])(
        "a chapter read %s, after the title's turn, goes out before it says that it synced",
        async when => {
            const { background, list } = await linked({ autoSync: false, statusPush: true })
            const read = async (b: Background) => {
                pass(1000)
                await b.titles.setChapterNumbers(title(1).id, { lastReadChapterNumber: 500 })
                await b.ask("library:status", { mangaId: title(2).id, status: "paused" })
            }
            let last = background
            if (when === "during one") {
                let done = false
                aniList.before = async request => {
                    if (done || request.mediaId !== 5) return
                    done = true
                    await read(background)
                }
                await runPart(background, 10 * HOUR)
            } else {
                await runPart(background)
                pass(24 * HOUR)
                last = await startBackground()
                await read(last)
                // Sync now, pressed the next day.
                await runPart(last, 10 * HOUR)
            }

            const { round, lastSyncAt } = await status(last)
            expect(round).toBeUndefined()
            expect(lastSyncAt).toBeGreaterThan(Date.now() - 10 * HOUR)
            expect(list.get(1)?.progress).toBe(500)
            expect(list.get(2)?.status).toBe("PAUSED")
            expect(aniList.saved.length).toBe(COUNT + 2)
        }
    )

    it("a read stamped by a clock that runs ahead does not keep it busy for ever", async () => {
        const { background, list } = await linked({}, 3)
        await background.db.manga.update(title(1).id, { lastReadAt: START + 90 * 24 * HOUR })
        await background.runAniListSync()
        expect(await roundOf(background)).toBeUndefined()
        expect(list.size).toBe(3)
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

        const offline = () => {
            throw new TypeError("Failed to fetch")
        }

        it.each([
            ["titles AniList knows", {}],
            ["titles that have no AniList id yet", { anilistId: undefined }]
        ])("a computer without network for hours gives up none of the %s", async (_what, extra) => {
            const { background } = await linked({}, 0)
            await background.db.manga.bulkPut([1, 2, 3].map(n => title(n, extra as never)))
            aniList.before = offline
            lookup = offline
            await background.runAniListSync()
            for (let press = 0; press < 5; press++) await background.runAniListSync()
            let last = background
            while (Date.now() < START + 5 * HOUR) last = (await wake())!
            expect(await status(last)).toMatchObject({
                round: { done: 0, total: 3 },
                problem: "offline",
                lastSyncAt: LONG_AGO
            })

            aniList.before = undefined
            lookup = undefined
            const { missed, lastSyncAt } = await status(await toTheEnd(last))
            expect(missed).toBeUndefined()
            expect(lastSyncAt).toBeGreaterThan(START)
        })

        it.each([
            ["is over its limit", () => refused(429, "Too Many Requests.", { "Retry-After": "95" })],
            ["is down", () => refused(503, "Service Unavailable")]
        ])("does not look up title after title while AniList %s", async (what, answer) => {
            const { background } = await linked({}, 0)
            await background.db.manga.bulkPut([1, 2, 3, 4, 5, 6].map(n => title(n, { anilistId: undefined } as never)))
            lookup = search => (search === "Title 3" ? answer() : new Response('{"data":{"Page":{"media":[]}}}'))
            await background.runAniListSync()
            expect(lookups).toEqual(["Title 1", "Title 2", "Title 3"])
            expect(await status(background)).toMatchObject({ round: { done: 2, total: 6 }, lastSyncAt: LONG_AGO })
            const { scheduledTime } = (await fakeBrowser.alarms.get(ALARM))!
            expect(scheduledTime - Date.now()).toBeGreaterThanOrEqual(what === "is down" ? 10 * MINUTE : 95_000)

            lookup = undefined
            const last = await toTheEnd(background)
            expect(lookups.slice(3)).toEqual(["Title 3", "Title 4", "Title 5", "Title 6"])
            expect((await status(last))["missed"]).toBeUndefined()
        })

        it("never says it synced when AniList took nothing", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {})
            const { background } = await linked({}, 3)
            aniList.before = request => (request.mediaId ? refused(404, "Not Found.") : undefined)
            await background.runAniListSync()
            expect(await status(background)).toMatchObject({ missed: 3, lastSyncAt: LONG_AGO })
            // The next one is due in three hours all the same.
            expect(((await fakeBrowser.alarms.get(ALARM))!.scheduledTime - Date.now()) / MINUTE).toBeGreaterThan(170)
        })

        it("asks for a list it never gets once, not in every part", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => {})
            const { background, list } = await linked({ syncMembership: true }, 60)
            aniList.before = request => (request.kind === "list" ? refused(500, "Internal Server Error") : undefined)
            await runPart(background)
            await toTheEnd(background)
            expect(aniList.requests.filter(r => r.kind === "list").length).toBe(3)
            expect(list.size).toBe(60)
        })

        // The browser stops the background while it waits, and nobody is left to see an error.
        it.each(["progress", "list"] as const)("a %s request that is never answered holds up nothing", async kind => {
            vi.spyOn(console, "warn").mockImplementation(() => {})
            const { background, list } = await linked({ syncMembership: kind === "list" }, 6)
            const part = (b: Background, run: () => Promise<unknown>) =>
                new Promise<void>((resolve, reject) => {
                    aniList.before = request => {
                        if (request.kind !== kind || (kind === "progress" && request.mediaId !== 3)) return
                        resolve()
                        return new Promise(() => undefined)
                    }
                    run().then(() => resolve(), reject)
                })
            await part(background, background.runAniListSync)
            let last = background
            for (let parts = 0; parts < 10 && (await roundOf(last)); parts++) {
                vi.setSystemTime((await fakeBrowser.alarms.get(ALARM))!.scheduledTime)
                last = await startBackground()
                await part(last, last.runDueAniListSync)
            }
            expect(await roundOf(last)).toBeUndefined()
            expect(list.size).toBe(kind === "list" ? 6 : 5)
        })

        it.each([
            ["the name of the account", { syncMembership: true }],
            ["the list", { syncMembership: true, viewerName: "reader" }],
            ["a title", { viewerName: "reader" }]
        ])("an hour without any answer, from the request for %s on, costs no title", async (_what, settings) => {
            const { background, list } = await linked(settings, 6)
            let last = background
            let run: () => Promise<unknown> = background.runAniListSync
            while (Date.now() < START + HOUR) {
                await new Promise<void>((resolve, reject) => {
                    aniList.before = () => {
                        resolve()
                        return new Promise(() => undefined)
                    }
                    run().then(() => resolve(), reject)
                })
                vi.setSystemTime((await fakeBrowser.alarms.get(ALARM))!.scheduledTime)
                last = await startBackground()
                run = last.runDueAniListSync
            }
            aniList.before = undefined
            const { missed } = await status(await toTheEnd(last))
            expect(missed).toBeUndefined()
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
            const alarm = await fakeBrowser.alarms.get(ALARM)
            await wake()
            expect(aniList.requests).toEqual([])
            expect(await fakeBrowser.alarms.get(ALARM), "not every minute from now on").toEqual(alarm)
            expect(await status(background)).toMatchObject({ problem: "permission", lastSyncAt: LONG_AGO })

            allowed = true
            expect((await status(background))["problem"]).toBeUndefined()
        })

        it("taken back while a sync runs, not one more title goes out", async () => {
            const { background } = await linked()
            aniList.before = request => {
                if (request.kind === "save" && request.mediaId === 3) allowed = false
            }
            await background.runAniListSync()
            expect(aniList.saved).toEqual([1, 2, 3])
            expect(await status(background)).toMatchObject({ problem: "permission", round: { done: 3, total: COUNT } })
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

    it.each([
        ["never ended a sync", LONG_AGO],
        ["synced yesterday", START - 24 * HOUR]
    ])("Firefox, which forgets its alarms: two hours a day are enough for one that %s", async (_who, lastSyncAt) => {
        const { background } = await linked({ lastSyncAt }, 3)
        let last = background
        const synced: number[] = []
        for (let day = 0; day < 3; day++) {
            const opened = START + day * 24 * HOUR
            vi.setSystemTime(opened)
            await fakeBrowser.alarms.clear(ALARM)
            last = await startBackground()
            await last.configureAniListAlarm()
            for (;;) {
                const { scheduledTime } = (await fakeBrowser.alarms.get(ALARM))!
                if (scheduledTime > opened + 2 * HOUR) break
                last = (await wake())!
            }
            synced.push(Math.floor(((await status(last))["lastSyncAt"] as number) / (24 * HOUR)))
        }
        expect(synced).toEqual([0, 1, 2].map(day => Math.floor(START / (24 * HOUR)) + day))
    })

    it("a browser started again an hour after a sync waits for what is left of the three hours", async () => {
        const { background } = await linked({}, 3)
        await background.runAniListSync()
        const { lastSyncAt } = await status(background)
        pass(HOUR)
        await fakeBrowser.alarms.clear(ALARM)
        await (await startBackground()).configureAniListAlarm()
        const { scheduledTime } = (await fakeBrowser.alarms.get(ALARM))!
        expect(Math.round((scheduledTime - (lastSyncAt as number)) / HOUR)).toBe(3)
    })

    it.each([true, false])("the alarm of a last part starts no new sync (auto-sync %s)", async autoSync => {
        const { background } = await linked({ autoSync }, 3)
        await background.runAniListSync()
        const requests = aniList.requests.length
        // The background was stopped right after the last title, before it could set the alarm back.
        await fakeBrowser.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: 1 })
        await wake()
        expect(aniList.requests.length).toBe(requests)
        expect((await fakeBrowser.alarms.get(ALARM))?.periodInMinutes).toBe(autoSync ? 180 : undefined)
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

describe("a title the reader takes off their AniList list", () => {
    const TITLES = [1, 2, 3, 4, 5, 6, 7]
    const TAKEN_OFF = title(5).id

    const KINDS = {
        "a title being read": { row: title(5), after: "dropped" },
        "one that was dropped here": {
            row: title(5, { readingStatus: "dropped", readingStatusUpdatedAt: START - HOUR }),
            after: "dropped"
        },
        "an unread one": { row: unread(title(5)), after: undefined }
    }
    type Given = Awaited<ReturnType<typeof given>>
    // Runs a part that ends after the title of this AniList id.
    const partUpTo = async ({ background }: Given, mediaId: number) => {
        aniList.before = request => {
            if (request.mediaId === mediaId) background.abortAniListSync()
        }
        await background.runAniListSync()
        aniList.before = undefined
        expect((await background.getAniListConfig()).round?.done).toBe(mediaId)
    }
    const MOMENTS: Record<string, (it: Given) => Promise<void>> = {
        "between two syncs": async ({ list }) => void list.delete(5),
        "during a sync, before its turn": async ({ background, list }) => {
            aniList.before = request => {
                if (request.mediaId === 2) list.delete(5)
            }
            await background.runAniListSync()
            aniList.before = undefined
        },
        "between two parts, before its turn": async it => {
            await partUpTo(it, 2)
            it.list.delete(5)
            await toTheEnd(it.background)
        },
        "between two parts, after its turn, and the sync goes on the next day": async it => {
            await partUpTo(it, 5)
            it.list.delete(5)
            pass(14 * HOUR)
            await toTheEnd(it.background)
        }
    }
    const cases = Object.entries(KINDS).flatMap(([what, kind]) =>
        Object.entries(MOMENTS).flatMap(([when, takeOff]) =>
            [{ syncMembership: true }, { syncMembership: true, ...BOTH }].map(settings => ({
                what,
                when,
                statuses: "statusPull" in settings,
                takeOff,
                settings,
                ...kind
            }))
        )
    )

    it.each(cases)(
        "$what: stays off it, taken off $when (statuses $statuses)",
        async ({ settings, row, after, takeOff }) => {
            const it = await given(
                settings,
                TITLES.map(n => (n === 5 ? row : title(n))),
                TITLES.map(n => [n, 5])
            )
            const { background, list, nextSync } = it
            await background.runAniListSync()
            expect(list.has(5)).toBe(true)
            pass(3 * HOUR)

            await takeOff(it)
            for (let i = 0; i < 3; i++) {
                await nextSync()
                expect(list.has(5), `sync ${i + 1} after it`).toBe(false)
            }

            const marked = (await background.db.manga.toArray()).filter(m => m.readingStatus)
            expect(marked.map(m => [m.id, m.readingStatus])).toEqual(after ? [[TAKEN_OFF, after]] : [])
            expect([...list.keys()].sort()).toEqual([1, 2, 3, 4, 6, 7])

            // Read here again, it is a title like any other.
            await background.titles.setChapterNumbers(TAKEN_OFF, { lastReadChapterNumber: 40 })
            for (let i = 0; i < 2; i++) await nextSync()
            expect(list.get(5)).toMatchObject({ progress: 40, status: "CURRENT" })
            expect((await background.db.manga.get(TAKEN_OFF))?.readingStatus).toBeUndefined()
        }
    )

    it("a series kept twice: removing one copy leaves the entry, taking it off drops both", async () => {
        const copy = title(5, { id: "zz:manga:t005", sourceId: "zz", lastReadChapterNumber: 30 })
        const { background, list, nextSync } = await given(
            { syncMembership: true },
            [title(1), title(5), copy, title(6, { id: "zz:manga:t005b", sourceId: "zy", anilistId: 5 })],
            [
                [1, 5],
                [5, 5]
            ]
        )
        await background.runAniListSync()
        const { id: entryId } = list.get(5)!

        await background.ask("library:remove", { mangaId: "zz:manga:t005b" })
        for (let i = 0; i < 2; i++) await nextSync()
        expect(aniList.requests.filter(r => r.kind === "delete")).toEqual([])
        expect(list.get(5)).toMatchObject({ id: entryId, progress: 30 })

        list.delete(5)
        for (let i = 0; i < 2; i++) await nextSync()
        expect(list.has(5)).toBe(false)
        const statuses = (await background.db.manga.toArray()).map(m => [m.id, m.readingStatus])
        expect(statuses).toEqual([
            [title(1).id, undefined],
            [TAKEN_OFF, "dropped"],
            [copy.id, "dropped"]
        ])
    })

    it("on an account whose list was still empty at the first sync, it stays off too", async () => {
        const { background, list, nextSync } = await given(
            { syncMembership: true },
            [1, 2, 3].map(n => title(n)),
            []
        )
        await background.runAniListSync()
        expect([...list.keys()]).toEqual([1, 2, 3])
        pass(HOUR)
        list.delete(2)
        for (let i = 0; i < 2; i++) await nextSync()
        expect([...list.keys()]).toEqual([1, 3])
        expect((await background.db.manga.toArray()).map(m => m.readingStatus)).toEqual([
            undefined,
            "dropped",
            undefined
        ])
    })

    it("an import from AniList since the last sync does not keep it on the list", async () => {
        const { background, list, nextSync } = await given(
            { syncMembership: true },
            [title(1)],
            [
                [1, 5],
                [5, 5]
            ]
        )
        await background.runAniListSync()
        pass(HOUR)
        await background.ask("anilist:import")
        pass(HOUR)
        list.delete(5)
        for (let i = 0; i < 2; i++) await nextSync()
        expect(list.has(5)).toBe(false)
        expect((await background.db.manga.get("anilist:manga:5"))?.readingStatus).toBe("dropped")
    })

    it("an entry AniList gives without a number is not taken for one", async () => {
        const { background, list, nextSync } = await given(
            { syncMembership: true },
            [title(1), title(2)],
            [
                [1, 5],
                [2, 5]
            ]
        )
        await background.runAniListSync()
        aniList.before = request =>
            request.kind === "progress" && request.mediaId === 2
                ? new Response('{"data":{"Media":{"mediaListEntry":{"progress":null}}}}')
                : undefined
        await nextSync()
        expect((await background.db.manga.get(title(2).id))?.readingStatus).toBeUndefined()
        expect(list.has(2)).toBe(true)
    })

    it.each(["between two syncs", "while a sync still has titles to do"])(
        "one removed here and added again from another site %s is not taken for that",
        async when => {
            const it = await given(
                { syncMembership: true },
                TITLES.map(n => title(n)),
                TITLES.map(n => [n, 5])
            )
            const { background, list, nextSync } = it
            await background.runAniListSync()
            pass(3 * HOUR)
            if (when !== "between two syncs") await partUpTo(it, 2)

            await background.ask("library:remove", { mangaId: TAKEN_OFF })
            await vi.waitFor(() => expect(list.has(5)).toBe(false))
            await new Promise(resolve => setImmediate(resolve))
            pass(MINUTE)
            const again = title(5, { id: "zz:manga:t005", sourceId: "zz", lastReadChapterNumber: 33 })
            await background.db.manga.put({ ...again, lastReadAt: Date.now() })
            await toTheEnd(background)
            for (let i = 0; i < 2; i++) await nextSync()

            expect((await background.db.manga.get(again.id))?.readingStatus).toBeUndefined()
            expect(list.get(5)).toMatchObject({ progress: 33, status: "CURRENT" })
        }
    )
})

describe("with statuses going both ways, the side changed last wins and stays", () => {
    const ID = title(1).id
    const finished = title(1, { status: "completed", lastReadChapterNumber: 50, latestChapterNumber: 50 })

    it.each(["paused", "dropped"] as const)("%s here, then taken back", async put => {
        const RESUME = {
            "with Reading": (b: Background) => b.ask("library:status", { mangaId: ID, status: null }),
            "by reading on": (b: Background) => b.titles.setChapterNumbers(ID, { lastReadChapterNumber: 12 }, true)
        }
        for (const [how, resume] of Object.entries(RESUME)) {
            const { background, list, nextSync } = await given(BOTH, [title(1)], [[1, 5]])
            await background.ask("library:status", { mangaId: ID, status: put })
            await nextSync()
            expect(list.get(1)?.status, how).toBe(put.toUpperCase())

            pass(20 * HOUR)
            await resume(background)
            for (let i = 0; i < 3; i++) {
                await nextSync()
                const { readingStatus } = (await background.db.manga.get(ID))!
                expect({ how, here: readingStatus, there: list.get(1)?.status }).toEqual({
                    how,
                    here: undefined,
                    there: "CURRENT"
                })
            }
        }
    })

    const SET_THERE: [what: string, row: LibraryManga, status: string, here: string | undefined][] = [
        ["Rereading, on a finished title", finished, "REPEATING", undefined],
        ["Reading, on a finished title", finished, "CURRENT", undefined],
        ["Planning, on a title with read chapters", title(1), "PLANNING", "planning"],
        ["Paused", title(1), "PAUSED", "paused"],
        ["Dropped, over a pause set here before", title(1, { readingStatus: "paused" }), "DROPPED", "dropped"]
    ]
    it.each(SET_THERE.flatMap(([...set]) => [BOTH, { statusPull: true }].map(to => [...set, to] as const)))(
        "set on AniList: %s (%#)",
        async (_what, row, status, here, directions) => {
            const { background, list, nextSync } = await given(directions, [row], [[1, row.lastReadChapterNumber!]])
            aniList.totals.set(1, 50)
            aniList.change(list, 1, { status: row === finished ? "COMPLETED" : "CURRENT" })
            await background.runAniListSync()
            pass(20 * HOUR)
            aniList.change(list, 1, { status })

            await nextSync()
            const taken = await background.db.manga.get(ID)
            expect(taken?.readingStatus).toBe(here)
            for (let i = 0; i < 3; i++) {
                await nextSync()
                expect(list.get(1)?.status, `sync ${i + 2} after it`).toBe(status)
            }
            // Nothing changed since, so the title was not written: it would beat a later change of another device.
            expect(await background.db.manga.get(ID)).toEqual(taken)

            pass(HOUR)
            await background.ask("library:status", { mangaId: ID, status: "dropped" })
            await nextSync()
            expect(list.get(1)?.status).toBe("statusPush" in directions ? "DROPPED" : status)
        }
    )

    it.each(["paused", "dropped"] as const)("%s and sent, then a title that was read is set to Planning", async put => {
        const { background, list, nextSync } = await given(BOTH, [title(1)], [[1, 11]])
        await background.runAniListSync()
        for (const status of [put, "planning"]) {
            pass(HOUR)
            await background.ask("library:status", { mangaId: ID, status })
            await nextSync()
        }
        for (let i = 0; i < 2; i++) {
            await nextSync()
            expect(list.get(1)?.status).toBe("CURRENT")
            expect((await background.db.manga.get(ID))?.readingStatus).toBe("planning")
        }
    })

    // AniList only says when an entry was changed, not what: that shows in the rest of it. A device that saw Reading
    // before and sees it again after a pause here may not have seen what was there in between.
    describe("what was changed on AniList after a change here that was not sent yet", () => {
        type Change = (list: Map<number, Entry>) => void
        const LAST_SYNC: [what: string, there: [progress: number, status: string], row: LibraryManga][] = [
            ["changed nothing", [11, "CURRENT"], title(1)],
            ["sent the number", [5, "CURRENT"], title(1)],
            ["sent Reading", [11, "PAUSED"], title(1, { readingStatusUpdatedAt: START - 8 * HOUR })]
        ]
        const THERE: [what: string, change: Change, stays: "there" | "here"][] = [
            [
                "the status, set to another one and back",
                list => ["DROPPED", "CURRENT"].forEach(status => aniList.change(list, 1, { status })),
                "there"
            ],
            ["a score", list => aniList.change(list, 1, { score: 8 }), "here"],
            ["a number", list => aniList.change(list, 1, { progress: 15 }), "here"],
            ["nothing", () => undefined, "here"]
        ]
        const cases = LAST_SYNC.flatMap(([last, there, row]) =>
            THERE.flatMap(([what, change, stays]) =>
                (["paused", "dropped"] as const).map(put => ({ last, there, row, what, change, stays, put }))
            )
        )
        it.each(cases)("$put here, $what there, the last sync $last", async ({ there, row, change, stays, put }) => {
            const { background, list, nextSync } = await given(BOTH, [row], [[1, ...there]])
            await background.runAniListSync()
            expect(list.get(1)).toMatchObject({ progress: 11, status: "CURRENT" })
            pass(HOUR)
            await background.ask("library:status", { mangaId: ID, status: put })
            pass(HOUR)
            change(list)

            for (let i = 0; i < 3; i++) {
                await nextSync()
                const { readingStatus } = (await background.db.manga.get(ID))!
                expect({ here: readingStatus, there: list.get(1)?.status }, `sync ${i + 1} after it`).toEqual(
                    stays === "there" ? { here: undefined, there: "CURRENT" } : { here: put, there: put.toUpperCase() }
                )
            }
        })
    })

    // An entry has one time for all that is in it, and every number sent there moves it. None of these may be taken for
    // a status the reader chose there after what they did here.
    describe("a number that was sent is no status chosen there", () => {
        const HERE: [what: string, row: Partial<LibraryManga>, there: string, becomes: string][] = [
            ["a finished title", finished, "CURRENT", "COMPLETED"],
            ["a finished title, planned there", finished, "PLANNING", "COMPLETED"],
            ["a title being read, planned there", {}, "PLANNING", "CURRENT"],
            ["a paused title", { readingStatus: "paused" }, "CURRENT", "PAUSED"],
            ["a dropped title, planned there", { readingStatus: "dropped" }, "PLANNING", "DROPPED"]
        ]
        const rowOf = (row: Partial<LibraryManga>, readAt = START - 2 * HOUR): LibraryManga =>
            title(1, {
                ...row,
                lastReadChapterNumber: 50,
                lastReadAt: readAt,
                ...(row.readingStatus ? { readingStatusUpdatedAt: readAt + HOUR } : {})
            })
        const others = [2, 3, 4].map(n => title(n))
        // Each ends with a number that went out after everything the reader did here, and with both switches on.
        const SENT: Record<string, (row: Partial<LibraryManga>, there: string) => ReturnType<typeof given>> = {
            "by a sync before the switches were on": async (row, there) => {
                const it = await given({}, [rowOf(row), ...others], [[1, 5, there]])
                await it.background.runAniListSync()
                await config(it.background, BOTH)
                return it
            },
            "by a sync during which they were turned on": async (row, there) => {
                const it = await given({}, [rowOf(row), ...others], [[1, 5, there]])
                aniList.before = async request => {
                    if (request.mediaId !== 3) return
                    aniList.before = undefined
                    await config(it.background, BOTH)
                }
                await it.background.runAniListSync()
                return it
            },
            "by the version before": async (row, there) => {
                const it = await given({ ...BOTH, lastSyncAt: START - HOUR }, [rowOf(row), ...others], [[1, 50, there]])
                it.list.get(1)!.updatedAt = START / 1000 - 60
                return it
            },
            "by another device, which sends numbers only": async (row, there) => {
                const it = await given(BOTH, [title(1, { lastReadChapterNumber: 5 }), ...others], [[1, 5, there]])
                await it.background.runAniListSync()
                pass(5 * HOUR)
                await it.background.db.manga.put(rowOf(row, Date.now() - 3 * HOUR))
                aniList.change(it.list, 1, { progress: 50 })
                return it
            }
        }
        const cases = Object.entries(SENT).flatMap(([how, send]) =>
            HERE.map(([what, row, there, becomes]) => ({ how, send, what, row, there, becomes }))
        )
        it.each(cases)("$what, sent $how, becomes $becomes there", async ({ send, row, there, becomes }) => {
            const { background, list, nextSync } = await send(row, there)
            for (let i = 0; i < 3; i++) {
                await nextSync()
                expect(list.get(1), `sync ${i + 1}`).toMatchObject({ progress: 50, status: becomes })
                expect((await background.db.manga.get(ID))?.readingStatus).toBe(row.readingStatus)
            }
        })

        it.each([
            ["Rereading, on a finished title", finished, "REPEATING", undefined],
            ["Reading, on a finished title", finished, "CURRENT", undefined],
            ["Planning, on a title with read chapters", title(1), "PLANNING", "planning"],
            ["Paused", title(1), "PAUSED", "paused"]
        ])("one chosen there stays, whatever numbers are sent after it: %s", async (_what, row, status, here) => {
            const { background, list, nextSync } = await given(BOTH, [row], [[1, 5]])
            await background.runAniListSync()
            pass(HOUR)
            aniList.change(list, 1, { status })
            for (let i = 0; i < 4; i++) {
                // The number another device sends after its own sync.
                aniList.change(list, 1, { progress: row.lastReadChapterNumber! })
                await nextSync()
                expect(list.get(1)?.status, `sync ${i + 1}`).toBe(status)
                expect((await background.db.manga.get(ID))?.readingStatus).toBe(here)
            }
        })
    })

    it.each([
        ["its number", {}],
        ["its pause", { readingStatus: "paused" as const, readingStatusUpdatedAt: START - HOUR }]
    ])("a status set here while %s is on its way to AniList stays", async (_what, row) => {
        const { background, list, nextSync } = await given(BOTH, [title(1, row)], [[1, 5]])
        aniList.before = async request => {
            if (request.kind !== "save") return
            aniList.before = undefined
            await background.ask("library:status", { mangaId: ID, status: "dropped" })
            pass(2000)
        }
        await background.runAniListSync()
        for (let i = 0; i < 2; i++) await nextSync()
        expect((await background.db.manga.get(ID))?.readingStatus).toBe("dropped")
        expect(list.get(1)?.status).toBe("DROPPED")
    })

    it("a series whose end becomes known only after its last chapter was sent becomes completed there", async () => {
        const row = title(1, { lastReadChapterNumber: 49, latestChapterNumber: 50 })
        const { background, list, nextSync } = await given(BOTH, [row], [[1, 49]])
        // An answer takes a second, so what is sent is later there than the start of the sync that sent it.
        aniList.before = () => {
            pass(1000)
        }
        await background.runAniListSync()
        pass(3 * HOUR)
        await background.titles.setChapterNumbers(ID, { lastReadChapterNumber: 50 })
        pass(MINUTE)
        await background.runAniListSync()
        expect(list.get(1)).toMatchObject({ progress: 50, status: "CURRENT" })
        pass(HOUR)
        await background.db.manga.update(ID, { status: "completed" })
        await nextSync()
        expect(list.get(1)?.status).toBe("COMPLETED")
    })

    describe.each([
        ["both ways", BOTH],
        ["sent only", { statusPush: true }]
    ])("a series that ends after it was taken up again in one step becomes completed there (%s)", (_ways, ways) => {
        const RESUME = {
            "with Caught up": (b: Background) => b.titles.setChapterNumbers(ID, { lastReadChapterNumber: 50 }, true),
            "with Reading, after its last chapter": async (b: Background) => {
                await b.db.manga.update(ID, { lastReadChapterNumber: 50, lastReadAt: Date.now() })
                pass(MINUTE)
                await b.ask("library:status", { mangaId: ID, status: null })
            }
        }
        const holds = ["paused", "dropped"] as const
        it.each(holds.flatMap(hold => Object.entries(RESUME).map(([how, resume]) => ({ hold, how, resume }))))(
            "$hold, $how",
            async ({ hold, resume }) => {
                const row = title(1, { lastReadChapterNumber: 49, latestChapterNumber: 50 })
                const { background, list, nextSync } = await given(ways, [row], [[1, 49]])
                await background.ask("library:status", { mangaId: ID, status: hold })
                await nextSync()
                expect(list.get(1)?.status).toBe(hold.toUpperCase())
                pass(20 * HOUR)
                await resume(background)
                for (let i = 0; i < 2; i++) await nextSync()
                expect(list.get(1)).toMatchObject({ progress: 50, status: "CURRENT" })

                await background.db.manga.update(ID, { status: "completed" })
                for (let i = 0; i < 2; i++) await nextSync()
                expect(list.get(1)?.status).toBe("COMPLETED")
                expect((await background.db.manga.get(ID))?.readingStatus).toBeUndefined()
            }
        )
    })

    // The version before did not keep which statuses it saw, only when its last whole sync ended.
    describe("the first sync after the update, of a title that was paused or dropped here before the last one", () => {
        const holds = ["paused", "dropped"] as const
        const updated = (hold: (typeof holds)[number], there: string) =>
            given(
                { ...BOTH, lastSyncAt: START - 3 * HOUR },
                [title(1, { readingStatus: hold, readingStatusUpdatedAt: START - 5 * HOUR })],
                [[1, 11, there]]
            )

        it.each(holds.flatMap(hold => ["CURRENT", "PLANNING", "REPEATING"].map(there => ({ hold, there }))))(
            "$hold, and set to $there on AniList since: that stays",
            async ({ hold, there }) => {
                const { background, list, nextSync } = await updated(hold, there)
                list.get(1)!.updatedAt = (START - HOUR) / 1000
                for (let i = 0; i < 3; i++) {
                    await nextSync()
                    expect(list.get(1)?.status, `sync ${i + 1}`).toBe(there)
                    expect((await background.db.manga.get(ID))?.readingStatus).toBe(
                        there === "PLANNING" ? "planning" : undefined
                    )
                }
            }
        )

        it.each(holds)("%s, and never sent as the switches were off then: it goes to AniList", async hold => {
            const { background, list, nextSync } = await updated(hold, "CURRENT")
            // When that sync sent the number.
            list.get(1)!.updatedAt = (START - 4 * HOUR) / 1000
            for (let i = 0; i < 2; i++) await nextSync()
            expect(list.get(1)?.status).toBe(hold.toUpperCase())
            expect((await background.db.manga.get(ID))?.readingStatus).toBe(hold)
        })
    })

    it("a clock that is ten minutes slow does not make it ask for the same title over and over", async () => {
        const { background, list } = await given(BOTH, [finished], [[1, 50, "COMPLETED"]])
        aniList.totals.set(1, 50)
        await background.runAniListSync()
        pass(3 * HOUR)
        aniList.change(list, 1, { status: "REPEATING" })
        list.get(1)!.updatedAt += 600
        const before = aniList.requests.length
        aniList.before = () => {
            if (aniList.requests.length > before + 100) throw new Error("AniList: enough")
        }
        await background.runAniListSync()
        expect(aniList.requests.length - before).toBeLessThan(6)
        expect(list.get(1)?.status).toBe("REPEATING")
    })

    it("a series that ends after its last chapter was read becomes completed there too", async () => {
        const { background, list, nextSync } = await given(BOTH, [title(1, { lastReadChapterNumber: 50 })], [[1, 5]])
        await background.runAniListSync()
        expect(list.get(1)).toMatchObject({ progress: 50, status: "CURRENT" })
        await nextSync()

        await background.db.manga.put({
            ...(await background.db.manga.get(ID))!,
            ...finished,
            lastReadAt: START - HOUR
        })
        await nextSync()
        expect(list.get(1)?.status).toBe("COMPLETED")
    })
})

// The reader added the same series from two sites and did not merge them: two titles here, one entry on AniList.
describe("a series that is here twice has the status there that its copies would have as one title", () => {
    const COPIES = [title(1), title(2, { anilistId: 1 })] as const
    const MODES = [
        { ways: "only sent", settings: { statusPush: true } },
        { ways: "going both ways", settings: BOTH }
    ]
    type Status = LibraryManga["readingStatus"]
    const thereAs = (status: Status) => status?.toUpperCase() ?? "CURRENT"
    const set = (background: Background, { id }: LibraryManga, status: Status) =>
        background.ask("library:status", { mangaId: id, status: status ?? null })

    const CHANGES: [both: Status, then: Status][] = [
        ["paused", undefined],
        ["dropped", undefined],
        ["paused", "dropped"],
        ["dropped", "paused"],
        [undefined, "paused"]
    ]
    const cases = MODES.flatMap(mode =>
        CHANGES.flatMap(([both, then]) =>
            COPIES.map(copy => ({
                ...mode,
                what: `both ${both ?? "reading"}, then ${copy.title} ${then ?? "reading"}`,
                both,
                then,
                copy
            }))
        )
    )
    it.each(cases)("$what, statuses $ways", async ({ settings, both, then, copy }) => {
        const { background, list, nextSync } = await given(settings, [...COPIES], [[1, 12]])
        for (const each of COPIES) await set(background, each, both)
        await nextSync()
        await set(background, copy, then)

        const before = aniList.saved.length
        for (let i = 1; i <= 5; i++) {
            await nextSync()
            expect(list.get(1)?.status, `sync ${i} after it`).toBe(thereAs(then))
        }
        expect(aniList.saved.length - before, "one change is sent, and nothing after it").toBe(1)
    })
    it.each(
        MODES.flatMap(mode =>
            (["paused", "dropped"] as const).flatMap(put =>
                [true, false].map(sent => ({ ...mode, put, sent, when: sent ? "after" : "before" }))
            )
        )
    )(
        "one $put, then the other read on $when that was sent: Reading, statuses $ways",
        async ({ settings, put, sent }) => {
            const { background, list, nextSync } = await given(settings, [...COPIES], [[1, 12]])
            await set(background, COPIES[0], put)
            if (sent) await nextSync()
            expect(list.get(1)?.status).toBe(sent ? thereAs(put) : "CURRENT")
            pass(HOUR)
            await background.titles.setChapterNumbers(COPIES[1].id, { lastReadChapterNumber: 15 }, true)
            for (let i = 1; i <= 4; i++) {
                await nextSync()
                expect(list.get(1), `sync ${i} after it`).toMatchObject({ status: "CURRENT", progress: 15 })
            }

            await set(background, COPIES[0], put)
            for (let i = 1; i <= 4; i++) {
                await nextSync()
                expect(list.get(1), `sync ${i} after it was ${put} again`).toMatchObject({ status: thereAs(put) })
            }
        }
    )

    it.each(MODES)("a plan to read one says nothing once the other was read, statuses $ways", async ({ settings }) => {
        const ended = { status: "completed", lastReadChapterNumber: 50, latestChapterNumber: 50 } as const
        for (const [read, there] of [
            [title(1, ended), "COMPLETED"],
            [title(1), "CURRENT"]
        ] as const) {
            const planned = unread(title(2, { anilistId: 1, lastReadAt: undefined as never }))
            const { background, list, nextSync } = await given(settings, [read, planned], [[1, 50, there]])
            await set(background, planned, "planning")
            const before = aniList.saved.length
            for (let i = 1; i <= 4; i++) {
                await nextSync()
                expect(list.get(1)?.status, `sync ${i} after it`).toBe(there)
            }
            expect(aniList.saved.length).toBe(before)
        }
    })

    it.each(["PAUSED", "DROPPED"])("%s set on AniList stays, although both were read since", async there => {
        for (const settings of [{ statusPush: true }, BOTH]) {
            const { list, nextSync } = await given(settings, [...COPIES], [[1, 12, there]])
            for (let i = 1; i <= 4; i++) {
                await nextSync()
                expect(list.get(1)?.status, `sync ${i}`).toBe(there)
            }
        }
    })
    const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1)
    it.each(MODES.flatMap(mode => SEEDS.map(seed => ({ ...mode, seed }))))(
        "whatever is changed on either, and whenever it syncs, statuses $ways (seed $seed)",
        async ({ settings, seed }) => {
            let state = seed * 7919
            const random = (below: number) => (state = (state * 48_271) % 2_147_483_647) % below
            const { background, list, nextSync } = await given(settings, [...COPIES], [[1, 12]])
            let last: Status
            for (let i = 0; i < 12; i++) {
                pass((1 + random(50)) * MINUTE)
                if (random(3) === 0) await nextSync()
                const copy = COPIES[random(2)]!
                if (random(4) === 0) {
                    last = undefined
                    await background.titles.setChapterNumbers(copy.id, { lastReadChapterNumber: 20 + i }, true)
                } else {
                    last = ([undefined, "paused", "dropped"] as const)[random(3)]
                    await set(background, copy, last)
                }
            }
            await nextSync()
            const saved = aniList.saved.length
            for (let i = 0; i < 4; i++) {
                expect(list.get(1)?.status, `sync ${i + 1} after it`).toBe(thereAs(last))
                await nextSync()
            }
            expect(aniList.saved.length, "nothing more is sent").toBe(saved)
        }
    )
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

    it.each(["entry", "save"] as const)(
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

            // The drop taken over from the first account stays here, and a dropped title is not put on a list.
            const dropped = kind === "save"
            await background.runAniListSync()
            expect(await statuses(background)).toEqual([undefined, dropped ? "dropped" : undefined, undefined])
            expect([1, 2, 3].map(n => second.get(n)?.progress)).toEqual([11, dropped ? undefined : 12, 13])
        }
    )

    it("a token AniList is too busy to check is saved, not called wrong", async () => {
        const background = await startBackground()
        aniList.before = () => refused(429, "Too Many Requests.")
        expect(await config(background, { token: "first" })).toMatchObject({ hasToken: true })
    })
})
