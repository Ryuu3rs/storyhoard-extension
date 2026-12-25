import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { FakeAniList, refused, type AniListRequest, type Entry } from "../test-support/fake-anilist"
import { moveClockTo } from "../test-support/skip-pauses"
import { quiet, rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// With "Sync library membership" on, removing a title here also deletes its entry on AniList. The reader's other
// devices take an entry that is gone for one the reader took off there, and mark the title dropped, so the entry may
// only go once the account can tell them of the removal. Run on the real background, with a fake account and AniList.

const load = () => import("../../entrypoints/background")
const HOUR = 60 * 60_000
const ACCOUNT_ALARM = "account-sync"
const ANSWER_MS = 150

let account: FakeAccount
let accountIs: "up" | "down" | "silent" | "refusing"
// How many account syncs ran: each asks for the status once.
let syncs: number
let aniList: FakeAniList
let list: Map<number, Entry>
// Which removals the account heard of and which entries went from AniList, in the order it happened.
let happened: string[]

const web = {
    page: () => undefined,
    api: (url: URL, init: RequestInit | undefined) =>
        accountIs === "up" ? accountAnswer(account, url, init) : undefined
}

beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    account = new FakeAccount()
    accountIs = "up"
    syncs = 0
    aniList = new FakeAniList()
    list = aniList.account("reader")
    happened = []
})

const idOf = (n: number) => `demo:manga:t${n}`
const title = (n: number): LibraryManga => ({
    id: idOf(n),
    title: `Title ${n}`,
    normalizedTitle: `title ${n}`,
    authors: [],
    status: "ongoing",
    addedAt: Date.now() - 9 * HOUR,
    updatedAt: Date.now() - 9 * HOUR,
    sourceId: "demo",
    sourceMangaId: `t${n}`,
    sourceUrl: `https://demo.example/manga/t${n}`,
    mangaUrl: `https://demo.example/manga/t${n}`,
    anilistId: n,
    lastReadChapterNumber: 10,
    lastReadAt: Date.now() - 8 * HOUR
})

async function start(device?: SavedDevice, apis: Record<string, unknown> = {}): Promise<WholeWorker> {
    const worker = await startWorker(load, web, device, apis)
    const others = globalThis.fetch
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.hostname === "graphql.anilist.co") {
            await new Promise(resolve => setTimeout(resolve, ANSWER_MS))
            const before = [...list.keys()]
            const answer = await aniList.answer(init)
            happened.push(...before.filter(id => !list.has(id)).map(id => `AniList lost ${id}`))
            return answer
        }
        if (!url.pathname.startsWith("/api/sync")) return others(input as string, init)
        if (accountIs === "silent") return new Promise(() => {})
        if (accountIs === "refusing") return new Response("{}", { status: 401 })
        if (url.pathname === "/api/sync/status") syncs++
        const gone = () => new Set([...account.rows.values()].flatMap(row => (row.deleted ? [row.clientId] : [])))
        const before = gone()
        const answer = await others(input as string, init)
        happened.push(...[...gone()].filter(id => !before.has(id)).map(id => `account heard ${id.split(":t")[1]}`))
        return answer
    })
    return worker
}

// A device whose titles are on the account and on the reader's AniList list. The AniList sync is started by hand.
async function linked(titles: number, { withAccount = true } = {}): Promise<SavedDevice> {
    const worker = await start()
    const { db } = await import("../core/db/database")
    await db.manga.bulkPut(Array.from({ length: titles }, (_, i) => title(i + 1)))
    for (let n = 1; n <= titles; n++) aniList.change(list, n, { progress: 10, status: "CURRENT" })
    if (withAccount) await worker.ask({ type: "account:link", token: "weeb_test_token_1234567890" })
    await worker.ask({ type: "anilist:config", config: { token: "reader", syncMembership: true } })
    const device = await worker.save()
    syncs = 0
    aniList.requests.length = 0
    return device
}

const remove = (worker: WholeWorker, n: number) => worker.ask({ type: "library:remove", mangaId: idOf(n) })
const accountAlarm = (worker: WholeWorker) => worker.tell("alarms.onAlarm", { name: ACCOUNT_ALARM })
const aniListByHand = async (worker: WholeWorker) => {
    await worker.ask({ type: "anilist:sync" })
    await quiet()
}
const IN_ORDER = ["account heard 1", "AniList lost 1"]

describe("a title removed here, with its AniList entry", { timeout: 60_000 }, () => {
    it("is gone from the library at once, however long the account and AniList take", async () => {
        const worker = await start(await linked(2))
        accountIs = "silent"
        aniList.before = () => new Promise(() => {})
        await remove(worker, 1)
        expect(rowsOf<LibraryManga>(await worker.copy(), "manga").map(m => m.id)).toEqual([idOf(2)])
    })

    it("leaves AniList only after the account heard of it, both without waiting for an alarm", async () => {
        const worker = await start(await linked(2))
        await remove(worker, 1)
        await quiet()
        expect(happened).toEqual(IN_ORDER)
    })

    it("leaves AniList after the next account sync when one that already runs has sent its removals", async () => {
        const worker = await start(await linked(2))
        const { db } = await import("../core/db/database")
        await db.manga
            .where("id")
            .equals(idOf(2))
            .modify(row => void delete row.anilistId)
        await remove(worker, 2)
        const others = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
            const answer = await others(input as string, init)
            if (happened.length === 1) await remove(worker, 1)
            return answer
        })
        await accountAlarm(worker)
        await quiet()
        expect(happened).toEqual(["account heard 2", ...IN_ORDER])
        expect([...list.keys()]).toEqual([2])
    })

    type Trouble = { begins: () => void; stopped?: boolean; hears?: boolean }
    const unanswered = () => new Promise<never>(() => {})
    const TROUBLE: Record<string, Trouble> = {
        "the account server is down": { begins: () => (accountIs = "down") },
        "the browser stops the background while the account server does not answer": {
            begins: () => (accountIs = "silent"),
            stopped: true
        },
        "the browser stops the background before AniList answers": {
            begins: () => (aniList.before = unanswered),
            stopped: true,
            hears: true
        },
        "AniList is busy": { begins: () => (aniList.before = () => refused(429, "Too Many Requests.")), hears: true },
        "AniList is down": {
            begins: () =>
                (aniList.before = () => {
                    throw new TypeError("Failed to fetch")
                }),
            hears: true
        }
    }
    const cases = Object.entries(TROUBLE).flatMap(([what, trouble]) => [
        { what, ...trouble, next: "account sync", sync: accountAlarm },
        ...(trouble.hears ? [{ what, ...trouble, next: "AniList sync", sync: aniListByHand }] : [])
    ])
    it.each(cases)("goes with the next $next when $what", async ({ begins, stopped, hears, sync }) => {
        let worker = await start(await linked(2))
        begins()
        await remove(worker, 1)
        await quiet()
        expect(happened).toEqual(hears ? IN_ORDER.slice(0, 1) : [])
        const left = await worker.copy()
        accountIs = "up"
        aniList.before = undefined
        if (stopped) worker = await start(left)
        await sync(worker)
        await quiet()
        expect(happened).toEqual(IN_ORDER)
        expect([...list.keys()]).toEqual([2])
    })

    it("sixty at once ask the account twice at most, and AniList no faster than it allows", async () => {
        const COUNT = 60
        const worker = await start(await linked(COUNT))
        // They are all removed here before the account has answered the first request.
        const others = globalThis.fetch
        let answers = () => {}
        const removed = new Promise<void>(resolve => (answers = resolve))
        vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
            await removed
            return await others(input as string, init)
        })
        for (let n = 1; n <= COUNT; n++) await remove(worker, n)
        answers()
        for (let looks = 0; list.size > 0; looks++) {
            expect(looks, "every entry goes").toBeLessThan(100)
            await quiet()
        }
        for (let n = 1; n <= COUNT; n++) {
            const at = [`account heard ${n}`, `AniList lost ${n}`].map(what => happened.indexOf(what))
            expect(at[0], `title ${n}`).toBeGreaterThanOrEqual(0)
            expect(at[0], `title ${n}`).toBeLessThan(at[1]!)
        }
        expect(syncs).toBeLessThanOrEqual(2)
        const times = aniList.requests.map(({ at }) => at)
        expect(times).toHaveLength(2 * COUNT)
        const inAMinute = times.map(from => times.filter(at => at >= from && at < from + 60_000).length)
        expect(Math.max(...inAMinute)).toBeLessThanOrEqual(90)
    })

    describe("does not wait for an account that will not hear of it", () => {
        it("without a linked account", async () => {
            const worker = await start(await linked(2, { withAccount: false }))
            await remove(worker, 1)
            await quiet()
            expect(happened).toEqual(["AniList lost 1"])
        })

        it("when the link was revoked on the site", async () => {
            const worker = await start(await linked(2))
            accountIs = "refusing"
            await remove(worker, 1)
            await quiet()
            expect(happened).toEqual(["AniList lost 1"])
        })

        it("when it could not be told for a day", async () => {
            const worker = await start(await linked(2))
            accountIs = "down"
            await remove(worker, 1)
            const at = Date.now()
            moveClockTo(at + 23 * HOUR)
            await accountAlarm(worker)
            expect(happened).toEqual([])
            moveClockTo(at + 24 * HOUR)
            await accountAlarm(worker)
            expect(happened).toEqual(["AniList lost 1"])
        })
    })

    it("does not come back with an AniList import while its entry is still there", async () => {
        const worker = await start(await linked(2))
        accountIs = "down"
        await remove(worker, 1)
        await quiet()
        aniList.change(list, 3, { progress: 1, status: "CURRENT" })
        await worker.ask({ type: "anilist:import" })
        expect(rowsOf<LibraryManga>(await worker.copy(), "manga").map(m => m.anilistId)).toEqual([3, 2])
    })

    describe("keeps its entry when, before that goes,", () => {
        const changes: [string, (worker: WholeWorker) => Promise<unknown>][] = [
            [
                "it is added again",
                async () => {
                    const { db } = await import("../core/db/database")
                    await db.manga.put({ ...title(1), id: "other:manga:t1", sourceId: "other", addedAt: Date.now() })
                }
            ],
            [
                "membership sync is turned off, and on again later",
                async worker => {
                    for (const syncMembership of [false, true])
                        await worker.ask({ type: "anilist:config", config: { syncMembership } })
                }
            ],
            [
                "another AniList account is linked, and the first one again later",
                async worker => {
                    aniList.account("other")
                    for (const token of ["other", "reader"])
                        await worker.ask({ type: "anilist:config", config: { token } })
                }
            ]
        ]
        it.each(changes)("%s", async (_what, change) => {
            const worker = await start(await linked(2))
            accountIs = "down"
            await remove(worker, 1)
            await quiet()
            await change(worker)
            accountIs = "up"
            await accountAlarm(worker)
            await quiet()
            expect(happened).toEqual(["account heard 1"])
            expect([...list.keys()]).toEqual([1, 2])
        })
    })

    it.each([
        { how: "refuses to look up", status: 404, asked: 1 },
        { how: "always fails on", status: 500, asked: 3 }
    ])("one title AniList $how holds up none of the others", async ({ status, asked }) => {
        const worker = await start(await linked(4))
        const lookups = () => aniList.requests.filter(({ mediaId }: AniListRequest) => mediaId === 1).length
        aniList.before = ({ mediaId }) => (mediaId === 1 ? refused(status, "Not Found.") : undefined)
        for (const n of [1, 2, 3]) await remove(worker, n)
        for (let looks = 0; looks < 4; looks++) await quiet()
        expect([...list.keys()]).toEqual([1, 4])
        for (let i = 0; i < 2; i++) await accountAlarm(worker)
        expect(lookups()).toBe(asked)
    })

    it("is sent to neither while Firefox does not allow it, and to both once it does", async () => {
        const device = await linked(2)
        vi.stubEnv("BROWSER", "firefox")
        let allowed = false
        const worker = await start(device, { "permissions.contains": async () => allowed })
        await remove(worker, 1)
        await quiet()
        expect([happened, aniList.requests.length]).toEqual([[], 0])
        allowed = true
        await accountAlarm(worker)
        await quiet()
        expect(happened).toEqual(IN_ORDER)
        vi.unstubAllEnvs()
    })
})
