import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { FakeAniList, refused, type AniListRequest, type Entry } from "../test-support/fake-anilist"
import { HOSTS, seasonWeb, seriesOn, folderOf } from "../test-support/season-sites"
import { listOf, read, seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { moveClockTo } from "../test-support/skip-pauses"
import {
    quiet,
    rowsOf,
    startWorker,
    type SavedDevice,
    type WebPage,
    type WholeWorker
} from "../test-support/whole-worker"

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

// A made-up site whose addresses do not say which folder names the series: every series has the id "1" there.
const NUMBER_SITE = "number.example"
const seriesIn = (genre: string, title: string): WebSeries => {
    const page = `/comics/${genre}/${title.toLowerCase().replace(" ", "-")}`
    return { title, page, chapter: n => `${page}/1/${n}`, out: upTo(9) }
}
const numberWeb = (url: string): WebPage | undefined => {
    const all = ["Lantern Keeper", "Iron Harbor"].flatMap(title => ["action", "drama"].map(at => seriesIn(at, title)))
    const series = all.find(({ page }) => new URL(url).pathname.startsWith(page))
    const page = series && seriesWeb(NUMBER_SITE, () => [series])(url)
    return page && { ...page, links: [...page.links, ...listOf(series)] }
}
const web = {
    page: (url: string) => seasonWeb(url) ?? numberWeb(url),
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
// The app's own Add. It does not know the title's AniList id.
const add = (worker: WholeWorker, n: number, site: string, name = `Title ${n}`) =>
    worker.ask({
        type: "library:add",
        sourceId: site,
        sourceMangaId: `t${n}`,
        mangaUrl: `https://${site}.example/manga/t${n}`,
        title: name
    })
const accountAlarm = (worker: WholeWorker) => worker.tell("alarms.onAlarm", { name: ACCOUNT_ALARM })
const accountByHand = async (worker: WholeWorker) => {
    await worker.ask({ type: "account:sync" })
    await quiet()
}
const aniListByHand = async (worker: WholeWorker) => {
    await worker.ask({ type: "anilist:sync" })
    await quiet()
}
const IN_ORDER = ["account heard 1", "AniList lost 1"]
const aniListIsDown = () => {
    throw new TypeError("Failed to fetch")
}

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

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
        "AniList is down": { begins: () => (aniList.before = aniListIsDown), hears: true }
    }
    const cases = Object.entries(TROUBLE).flatMap(([what, trouble]) => [
        { what, ...trouble, next: "account sync", sync: accountAlarm },
        { what, ...trouble, next: "account sync by hand", sync: accountByHand },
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

        it("when a link that was revoked on the site is not made again for a day", async () => {
            const worker = await start(await linked(2))
            accountIs = "refusing"
            await remove(worker, 1)
            await quiet()
            await aniListByHand(worker)
            expect(happened).toEqual([])
            moveClockTo(Date.now() + 24 * HOUR)
            await aniListByHand(worker)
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

    it("goes once the account heard of it over a new link when the old one was revoked", async () => {
        const worker = await start(await linked(2))
        accountIs = "refusing"
        await remove(worker, 1)
        await quiet()
        accountIs = "up"
        await worker.ask({ type: "account:link", token: "weeb_test_token_0987654321" })
        await quiet()
        expect(happened).toEqual(IN_ORDER)
    })

    // Its account alarm may come half an hour after the start: Firefox forgets alarms when it is closed.
    it.each<[string, (worker: WholeWorker) => Promise<unknown>]>([
        ["the account alarm", accountAlarm],
        ["an AniList sync by hand", aniListByHand],
        ["the removal of another title", worker => remove(worker, 2).then(quiet)]
    ])(
        "goes only after the account when the computer was off for two days and %s comes first",
        async (_what, first) => {
            const offline = await start(await linked(3))
            accountIs = "down"
            aniList.before = aniListIsDown
            await remove(offline, 1)
            await quiet()
            const left = await offline.copy()
            accountIs = "up"
            aniList.before = undefined
            const worker = await start(left)
            moveClockTo(Date.now() + 48 * HOUR)
            await first(worker)
            expect(happened.filter(what => what.endsWith("1"))).toEqual(IN_ORDER)
        }
    )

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
            ["it is added again", worker => add(worker, 1, "demo")],
            ["it is added again from another site", worker => add(worker, 1, "other")],
            [
                "it is added again from another site, which has another of its names",
                worker => {
                    aniList.otherNames.set(1, "Der erste Titel")
                    return add(worker, 1, "other", "Der Erste Titel!")
                }
            ],
            [
                "another copy of it has its AniList id",
                async () => {
                    const { db } = await import("../core/db/database")
                    await db.manga.put({ ...title(1), id: "other:manga:x", title: "X", sourceId: "other" })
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
        const waits: [string, () => void][] = [
            ["the account", () => (accountIs = "down")],
            ["AniList", () => (aniList.before = aniListIsDown)]
        ]
        describe.each(waits)("while %s is down,", (_which, goesDown) => {
            it.each(changes)("%s", async (_what, change) => {
                const worker = await start(await linked(2))
                goesDown()
                await remove(worker, 1)
                await quiet()
                await change(worker)
                accountIs = "up"
                aniList.before = undefined
                await accountAlarm(worker)
                await quiet()
                expect(happened).toEqual(["account heard 1"])
                expect([...list.keys()]).toEqual([1, 2])
            })
        })

        it("it is added again on another device, and AniList is synced here before the account", async () => {
            const worker = await start(await linked(2))
            aniList.before = aniListIsDown
            await remove(worker, 1)
            await quiet()
            moveClockTo(Date.now() + HOUR / 6)
            const {
                id: _id,
                addedAt: clientUpdatedAt,
                ...rest
            } = { ...title(1), sourceId: "other", addedAt: Date.now() }
            account.apply([{ ...rest, anilistId: null, clientId: "other:manga:t1", clientUpdatedAt }])
            aniList.before = undefined
            await aniListByHand(worker)
            expect(happened).toEqual(["account heard 1"])
            expect([...list.keys()]).toEqual([1, 2])
        })
    })

    // The one added again has no AniList id of its own before a sync looks it up.
    it.each([
        ["the same site", "demo", "Title 1"],
        ["another site", "other", "Title 1"],
        ["another site, which has another of its names", "other", "Der Erste Titel!"]
    ])("goes when it is added again from %s and removed once more", async (_what, site, name) => {
        const worker = await start(await linked(2))
        aniList.otherNames.set(1, "Der erste Titel")
        accountIs = "down"
        await remove(worker, 1)
        await quiet()
        await add(worker, 1, site, name)
        accountIs = "up"
        await accountAlarm(worker)
        await quiet()
        expect([...list.keys()]).toEqual([1, 2])
        await worker.ask({ type: "library:remove", mangaId: `${site}:manga:t1` })
        await quiet()
        await accountAlarm(worker)
        await quiet()
        expect([...list.keys()]).toEqual([2])
    })

    // Releases up to 0.35.3 named a title after the folder of its chapters, which every series of a site can have. Read
    // again it is named after its series, and AniList may know that by another name than the site.
    describe.each(HOSTS)("under the name 0.35.3 gave it on %s", host => {
        const folder = folderOf(host)
        const series = seriesOn(host)
        const sourceId = `detected:${host}`
        async function removed(): Promise<WholeWorker> {
            const worker = await start(await linked(2))
            const { db } = await import("../core/db/database")
            const old = { sourceId, sourceMangaId: folder, mangaUrl: `https://${host}${series.page}` }
            const id = `${sourceId}:manga:${folder}`
            await db.manga.put({ ...title(3), ...old, sourceUrl: old.mangaUrl, id })
            aniList.change(list, 3, { progress: 10, status: "CURRENT" })
            accountIs = "down"
            await worker.ask({ type: "library:remove", mangaId: id })
            await quiet()
            return worker
        }
        const accountIsBack = async (worker: WholeWorker) => {
            accountIs = "up"
            await accountAlarm(worker)
            await quiet()
        }
        const namesOf = async (worker: WholeWorker) =>
            rowsOf<LibraryManga>(await worker.copy(), "manga").flatMap(m =>
                m.sourceId?.endsWith(host) ? [m.sourceMangaId] : []
            )

        it("keeps its entry when it is read again", async () => {
            const worker = await removed()
            await read(worker, host, series, 12)
            expect(await namesOf(worker)).toEqual([expect.stringMatching(/^lantern-keeper/)])
            await accountIsBack(worker)
            expect([...list.keys()]).toEqual([1, 2, 3])
        })

        it("keeps its entry when it is read again on the site, added since", async () => {
            const worker = await removed()
            await read(worker, host, series, 11)
            expect(await worker.add(`https://${host}${series.chapter(11)}`)).toMatchObject({ ok: true })
            await read(worker, host, series, 12)
            expect(rowsOf<LibraryManga>(await worker.copy(), "manga")).toContainEqual(
                expect.objectContaining({ sourceId: host, lastReadChapterNumber: 12 })
            )
            await accountIsBack(worker)
            expect([...list.keys()]).toEqual([1, 2, 3])
        })

        it("loses its entry when only another series with such a folder is read", async () => {
            const worker = await removed()
            await read(worker, host, seriesOn(host, "Iron Harbor"), 2, 3)
            expect(await namesOf(worker)).toEqual([expect.stringMatching(/^iron-harbor/)])
            await accountIsBack(worker)
            expect([...list.keys()]).toEqual([1, 2])
        })
    })

    describe("on a site where every series has the same id", () => {
        const id = `detected:${NUMBER_SITE}:manga:1`
        const titles = async (worker: WholeWorker) =>
            rowsOf<LibraryManga>(await worker.copy(), "manga").filter(title => title.id === id)
        // Iron Harbor, which AniList can know by another name than the site: the reader chose its entry then.
        async function removed(isKnown: boolean): Promise<WholeWorker> {
            const worker = await start(await linked(2))
            aniList.otherNames.set(3, "Lantern Keeper")
            if (isKnown) aniList.otherNames.set(4, "Iron Harbor")
            await read(worker, NUMBER_SITE, seriesIn("drama", "Iron Harbor"), 1, 2, 3)
            const { setAnilistId } = await import("../core/repositories/titles")
            if (!isKnown) await setAnilistId(id, 4)
            await aniListByHand(worker)
            expect(list.get(4)).toMatchObject({ progress: 3 })
            accountIs = "down"
            await worker.ask({ type: "library:remove", mangaId: id })
            await quiet()
            return worker
        }
        async function goOn(worker: WholeWorker): Promise<void> {
            accountIs = "up"
            await accountAlarm(worker)
            await quiet()
            await aniListByHand(worker)
        }

        it("goes when only another series is read, which gets an entry of its own", async () => {
            const worker = await removed(true)
            const lantern = seriesIn("action", "Lantern Keeper")
            await read(worker, NUMBER_SITE, lantern, 1)
            expect(await titles(worker)).toMatchObject([{ title: "Lantern Keeper" }])
            await goOn(worker)
            await read(worker, NUMBER_SITE, lantern, 2, 3, 4)
            await aniListByHand(worker)
            expect(await titles(worker)).toMatchObject([{ anilistId: 3 }])
            expect([...list].map(([media, { progress }]) => [media, progress])).toEqual([
                [1, 10],
                [2, 10],
                [3, 4]
            ])
        })

        it("stays when it is read again under another genre, whatever AniList calls it", async () => {
            const worker = await removed(false)
            await read(worker, NUMBER_SITE, seriesIn("action", "Iron Harbor"), 4)
            await goOn(worker)
            expect(await titles(worker)).toMatchObject([{ anilistId: 4 }])
            expect([...list.keys()]).toEqual([1, 2, 4])
        })
    })
    it("goes when only titles of another name or another AniList id are added before it does", async () => {
        const worker = await start(await linked(2))
        accountIs = "down"
        await remove(worker, 1)
        await quiet()
        await add(worker, 3, "other")
        const { db } = await import("../core/db/database")
        await db.manga.put({ ...title(1), id: "other:manga:t1", sourceId: "other", anilistId: 4 })
        accountIs = "up"
        await accountAlarm(worker)
        await quiet()
        expect(happened).toEqual(IN_ORDER)
    })

    it.each([
        { how: "one title AniList refuses to look up holds", failing: [1], status: 404, asked: 1 },
        { how: "one title AniList always fails on holds", failing: [1], status: 500, asked: 3 },
        { how: "three titles AniList always fails on hold", failing: [1, 2, 3], status: 500, asked: 9 }
    ])("$how up none of the others", async ({ failing, status, asked }) => {
        const worker = await start(await linked(6))
        const isFailing = ({ mediaId = 0 }: AniListRequest) => failing.includes(mediaId)
        aniList.before = request => (isFailing(request) ? refused(status, "Not Found.") : undefined)
        for (const n of [1, 2, 3, 4, 5]) await remove(worker, n)
        for (let looks = 0; looks < 6; looks++) await quiet()
        expect([...list.keys()]).toEqual([...failing, 6])
        for (let i = 0; i < 2; i++) {
            await accountAlarm(worker)
            // On a slow computer three failing titles take longer than the alarm waits for, and a round begins only once
            // the one before it is over.
            await quiet()
        }
        expect(aniList.requests.filter(isFailing)).toHaveLength(asked)
    })

    it.each([
        ["without the status sync", {}],
        ["with it", { statusPush: true, statusPull: true }]
    ])(
        "stays gone when another device removed it, not heard of here before AniList is synced, %s",
        async (_, statuses) => {
            const worker = await start(await linked(2))
            await worker.ask({ type: "anilist:config", config: statuses })
            await aniListByHand(worker)
            // Taken back here before the other device removed it: not a title to take for one gone from AniList alone.
            await worker.ask({ type: "library:status", mangaId: idOf(1), status: "paused" })
            await worker.ask({ type: "library:status", mangaId: idOf(1), status: null })
            await accountByHand(worker)
            moveClockTo(Date.now() + HOUR)
            account.apply([{ clientId: idOf(1), deleted: true, clientUpdatedAt: Date.now() - HOUR / 2 }])
            list.delete(1)
            await aniListByHand(worker)
            await accountByHand(worker)
            expect(rowsOf<LibraryManga>(await worker.save(), "manga").map(({ id }) => id)).toEqual([idOf(2)])
            expect([...account.live().keys()]).toEqual([idOf(2)])
            expect([...list.keys()]).toEqual([2])
        }
    )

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
