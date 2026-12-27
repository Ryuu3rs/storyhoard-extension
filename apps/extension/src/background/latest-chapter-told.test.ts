import { readFileSync } from "node:fs"
import { setTimeout as realTimeout } from "node:timers"
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { ListChaptersInput } from "@amr/source-sdk"
import { FORMS, siteOf, webOf, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { keptOf, page, SITES as RELEASED } from "../test-support/released-library"
import { moveClockTo } from "../test-support/skip-pauses"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The real background, and what the reader hears of: a chapter that comes out is told once, whatever number the title
// shows for its latest chapter by then and wherever that number came from.

const ENTRY = () => import("../../entrypoints/background")
const LINK = { type: "account:link", token: "made-up-token" }
const SYNC = { type: "account:sync" }
type Title = {
    id: string
    title: string
    sourceMangaId?: string
    latestChapterNumber?: number | undefined
    latestChapterId?: string | undefined
    latestChapterAt?: number
    latestResetAt?: number
    latestWas?: unknown
}
const titlesOf = async (worker: WholeWorker) => rowsOf<Title>(await worker.save(), "manga")

const NAME = "Quiet Garden"
const chapter = (n: number) => `https://reader.example/manga/quiet-garden/chapter-${n}`
// The numbers one site lists now, on the page of the series or on its chapter pages too, and the account server beside
// it.
type Site = { listed: number[]; onChapters?: boolean; isDown?: boolean }
const webOf10 = (site: Site, account?: FakeAccount, at = chapter): Web => ({
    page: url => {
        if (!url.startsWith(at(0).replace(/\/[^/]+$/, ""))) return undefined
        const links = site.listed.map(n => ({ href: at(n), text: `Chapter ${n}` })).reverse()
        const [, n] = /-(\d+)$/.exec(url) ?? []
        if (n === undefined) return site.isDown ? undefined : { title: NAME, links }
        return { title: `${NAME} Chapter ${n}`, links: site.onChapters ? links : [], reader: true }
    },
    ...(account ? { api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) } : {})
})
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
const titleOf = async (worker: WholeWorker) => (await titlesOf(worker))[0]!
const type = async (worker: WholeWorker, latestChapterNumber: number | null) =>
    worker.ask({ type: "library:numbers", mangaId: (await titleOf(worker)).id, latestChapterNumber })
const follow = async (web: Web) => {
    const worker = await startWorker(ENTRY, web)
    await worker.visit(chapter(7))
    expect(await worker.add(chapter(7))).toMatchObject({ ok: true })
    await worker.check()
    return worker
}

describe("a number typed over a list that ends at 10", () => {
    it.each([60, 8, null])(
        "%s: the same list tells nothing, chapter 11 reaches the reader once",
        async typed => {
            const site = { listed: upTo(10) }
            const worker = await follow(webOf10(site))
            await type(worker, typed)
            await worker.check()
            expect(worker.notices).toEqual([])
            site.listed = upTo(11)
            const { status } = await worker.check()
            const { latestChapterNumber } = await titleOf(worker)
            expect({ updated: status["updated"], notices: worker.notices, latestChapterNumber }).toEqual({
                updated: 1,
                notices: [expect.stringMatching(/garden/i)],
                latestChapterNumber: typed === 60 ? 60 : 11
            })
            await worker.check()
            expect(worker.notices).toHaveLength(1)
        },
        60_000
    )

    it("8, then chapter 9 is opened: the same list tells nothing", async () => {
        const worker = await follow(webOf10({ listed: upTo(10) }))
        await type(worker, 8)
        await worker.visit(chapter(9))
        await worker.check()
        expect({ notices: worker.notices, at: (await titleOf(worker)).latestChapterAt }).toEqual({
            notices: [],
            at: undefined
        })
    }, 60_000)
})

// A site with an adapter of its own reads as the page of the series lists.
const drawn = (n: number) => `https://demo.example/manga/quiet-garden/ch-${n}`
const withAdapter = async () => {
    const { fakeSiteAdapter } = await import("../fake-sites")
    const { sourceRegistry } = await import("@amr/sources")
    const listChapters = async ({ manga: { sourceMangaId: slug, manga } }: ListChaptersInput) => {
        const html = await (await fetch(`https://demo.example/manga/${slug}`)).text()
        return [...html.matchAll(/"([^"]+\/ch-(\d+))"/g)].map(([, url, n]) => ({
            ...{
                id: `demo:chapter:${slug}:${n}`,
                mangaId: manga.id,
                sourceId: "demo",
                sourceChapterId: `${slug}:${n}`
            },
            ...{ title: `Chapter ${n}`, url: url!, sortKey: Number(n), language: "en" }
        }))
    }
    sourceRegistry.register({ ...fakeSiteAdapter("demo"), listChapters })
    return ENTRY()
}

describe.each([
    ["a site the reader added", chapter],
    ["a site with an adapter", drawn]
])("on %s", (_, at) => {
    const start = async (site: Site) => {
        const web = webOf10(site, undefined, at)
        if (at === chapter) return follow(web)
        const worker = await startWorker(withAdapter, web)
        await worker.visit(at(7))
        await worker.check()
        return worker
    }
    const total = async (worker: WholeWorker) =>
        (await import("../core/repositories/titles")).markCompletedFromAniList(
            (await titleOf(worker)).id,
            60,
            Date.now()
        )
    const readsAgain = async (worker: WholeWorker) =>
        worker.ask({ type: "chapter:adjacent", mangaId: (await titleOf(worker)).id })

    it("a title a visit has just added says nothing of what its list holds", async () => {
        const worker = await start({ listed: upTo(10) })
        expect([worker.notices, (await titleOf(worker)).latestChapterNumber]).toEqual([[], 10])
    }, 60_000)

    it.each<[string, (worker: WholeWorker) => Promise<unknown>]>([
        ["as listed", async () => {}],
        ["typed above the list", worker => type(worker, 60)],
        ["typed above the list and checked", worker => type(worker, 60).then(() => worker.check())],
        ["emptied", worker => type(worker, null)],
        ["AniList's total", total]
    ])(
        "a latest %s: the new chapter the reader opens himself is no news, the one after it is",
        async (_, change) => {
            for (const onChapters of [true, false]) {
                const site = { listed: upTo(10), onChapters }
                const worker = await start(site)
                await change(worker)
                site.listed = upTo(11)
                await worker.visit(at(11))
                await worker.check()
                expect(worker.notices).toEqual([])
                site.listed = upTo(12)
                await worker.check()
                expect(worker.notices).toHaveLength(1)
            }
        },
        60_000
    )

    it.each<[string, (worker: WholeWorker) => Promise<unknown>]>([
        ["an old chapter is opened", worker => worker.visit(at(6))],
        ["the app asks for the next chapter just as a check begins", readsAgain],
        ["the app asks for the next chapter before a check", worker => readsAgain(worker).then(() => worker.save())],
        ["an old chapter is opened while a check runs", worker => Promise.all([worker.check(), worker.visit(at(6))])]
    ])(
        "chapter 11 comes out and %s: it is told, once",
        async (_, reads) => {
            const site = { listed: upTo(10) }
            const worker = await start(site)
            await worker.check()
            site.listed = upTo(11)
            await reads(worker)
            for (let checks = 0; checks < 2; checks++) {
                await worker.check()
                const { latestChapterNumber, latestChapterAt } = await titleOf(worker)
                expect([worker.notices.length, latestChapterNumber, latestChapterAt! > 0]).toEqual([1, 11, true])
            }
        },
        60_000
    )

    it("a title on hold is not told of when an old chapter is opened", async () => {
        const site = { listed: upTo(10) }
        const worker = await start(site)
        await worker.ask({ type: "library:hold", mangaId: (await titleOf(worker)).id, onHold: true })
        site.listed = upTo(11)
        await worker.visit(at(6))
        expect([worker.notices, (await titleOf(worker)).latestChapterNumber]).toEqual([[], 11])
    }, 60_000)

    it("a wrong chapter is typed away and taken down: the real one at its address is told", async () => {
        const site = { listed: upTo(10) }
        const worker = await start(site)
        site.listed = upTo(12)
        await worker.check()
        await type(worker, 11)
        await worker.check()
        site.listed = upTo(11)
        await worker.check()
        expect(worker.notices).toHaveLength(1)
        site.listed = upTo(12)
        await worker.check()
        await worker.check()
        expect(worker.notices).toHaveLength(2)
    }, 60_000)
})

describe("a title added while its site could not show the list", () => {
    it.each([
        ["a check", false],
        ["a check", true],
        ["the next visit", false],
        ["the list on a chapter page", false]
    ])(
        "%s reads it first (marked read by hand: %s): that is no news, and chapter 11 is told once",
        async (by, asked) => {
            const site: Site = { listed: upTo(10), isDown: true }
            const worker = await startWorker(withAdapter, webOf10(site, undefined, drawn))
            await (asked ? worker.ask({ type: "chapter:track", url: drawn(5) }) : worker.visit(drawn(5)))
            moveClockTo(Date.now() + HOUR)
            const reads = () => {
                if (by === "a check") return worker.check()
                return worker.visit(drawn(site.listed.length - 3))
            }
            if (by === "the list on a chapter page") site.onChapters = true
            else site.isDown = false
            await reads()
            const { latestChapterNumber, latestChapterAt } = await titleOf(worker)
            expect([worker.notices, latestChapterNumber, latestChapterAt]).toEqual([[], 10, undefined])

            site.listed = upTo(11)
            moveClockTo(Date.now() + HOUR)
            await reads()
            site.isDown = false
            await worker.check()
            expect([worker.notices.length, (await titleOf(worker)).latestChapterNumber]).toEqual([1, 11])
        },
        60_000
    )
})

describe.each([
    ["a site the reader added", chapter],
    ["a site with an adapter", drawn]
])("on %s a wrong chapter 40 was opened and is taken down", (_, at) => {
    const wrongOpened = async (web: Web, site: Site, isChecked = true) => {
        const worker = await startWorker(at === chapter ? ENTRY : withAdapter, web)
        await worker.visit(at(7))
        if (at === chapter) expect(await worker.add(at(7))).toMatchObject({ ok: true })
        await worker.check()
        site.listed = [...upTo(10), 40]
        await worker.check()
        await worker.visit(at(40))
        site.listed = upTo(10)
        if (isChecked) await worker.check()
        worker.notices.length = 0
        return worker
    }
    const numbers = async (worker: WholeWorker, patch: object) =>
        worker.ask({ type: "library:numbers", mangaId: (await titleOf(worker)).id, ...patch })

    it.each<[string, (worker: WholeWorker) => Promise<unknown>]>([
        ["nothing more is done", async () => {}],
        ["the latest is typed as 10", worker => numbers(worker, { latestChapterNumber: 10 })],
        ["what was read is typed as 10", worker => numbers(worker, { lastReadChapterNumber: 10 })],
        ["both are typed as 10", worker => numbers(worker, { latestChapterNumber: 10, lastReadChapterNumber: 10 })],
        ["chapter 10 is opened", worker => worker.visit(at(10))]
    ])(
        "%s: chapters 11, 12 and 13 are told, each once",
        async (_, act) => {
            const site: Site = { listed: upTo(10) }
            const worker = await wrongOpened(webOf10(site, undefined, at), site)
            await act(worker)
            const shown = (await titleOf(worker)).latestChapterNumber
            await worker.check()
            expect([worker.notices, (await titleOf(worker)).latestChapterNumber]).toEqual([[], shown])
            for (const n of [11, 12, 13]) {
                site.listed = upTo(n)
                await worker.check()
                await worker.check()
                expect(worker.notices).toHaveLength(n - 10)
            }
        },
        60_000
    )

    it("and chapter 11 is there by the check that finds it gone: 11 and 12 are told, each once", async () => {
        const site: Site = { listed: upTo(10) }
        const worker = await wrongOpened(webOf10(site, undefined, at), site, false)
        for (const n of [11, 12]) {
            site.listed = upTo(n)
            await worker.check()
            await worker.check()
            expect(worker.notices).toHaveLength(n - 10)
        }
    }, 60_000)

    it("on two devices, in any order: each tells the chapter that comes next once, and a typed 10 stays", async () => {
        let state = 5
        const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
        for (let round = 0; round < 4; round++) {
            const account = new FakeAccount()
            const site: Site = { listed: upTo(10) }
            const web = webOf10(site, account, at)
            const first = await wrongOpened(web, site)
            await first.ask(LINK)
            await first.ask(SYNC)
            const devices = [await first.save()]
            devices.push(structuredClone(devices[0]!))
            const on = async (device: number, work: (worker: WholeWorker) => Promise<unknown>) => {
                const worker = await startWorker(at === chapter ? ENTRY : withAdapter, web, devices[device])
                await work(worker)
                devices[device] = await worker.save()
                return worker.notices.length
            }
            await on(round % 2, worker => numbers(worker, { latestChapterNumber: 10 }))
            const steps = [0, 1].flatMap(device => [
                [device, (worker: WholeWorker) => worker.ask(SYNC)] as const,
                [device, (worker: WholeWorker) => worker.check()] as const
            ])
            for (const [device, step] of steps.toSorted(() => random() - 0.5)) expect(await on(device, step)).toBe(0)
            for (const device of [0, 1, 0, 1]) await on(device, worker => worker.ask(SYNC))
            for (const device of [0, 1])
                expect(rowsOf<Title>(devices[device]!, "manga")[0]).toMatchObject({ latestChapterNumber: 10 })
            site.listed = upTo(11)
            for (const device of [0, 1].toSorted(() => random() - 0.5)) {
                expect(await on(device, worker => worker.check())).toBe(1)
                expect(await on(device, worker => worker.check())).toBe(0)
            }
        }
    }, 120_000)
})

describe("on sites of every address form", () => {
    // A site whose chapter addresses end in a query is not followed.
    const sites = Object.keys(FORMS)
        .filter(form => form !== "query")
        .map(form => siteOf(form, "latest"))
    const names = sites.map(site => site.title).toSorted()
    let moreIsOut = false
    const web = { page: webOf(sites, site => (moreIsOut ? [...site.before, ...site.after] : site.before)) }
    let added: SavedDevice

    beforeAll(async () => {
        moreIsOut = false
        const worker = await startWorker(ENTRY, web)
        for (const site of sites) {
            const opened = site.at(site.before[0]![0])
            await worker.visit(opened)
            expect(await worker.add(opened), site.name).toMatchObject({ ok: true })
        }
        await worker.check()
        added = await worker.save()
    }, 120_000)

    it.each([
        ["as listed", undefined],
        ["typed above the list", 45],
        ["typed below the end of the list", 10],
        ["emptied", null]
    ])(
        "a latest %s: the same list tells nothing, and what comes out next is told once",
        async (_, typed) => {
            moreIsOut = false
            const worker = await startWorker(ENTRY, web, added)
            for (const { id } of typed === undefined ? [] : await titlesOf(worker))
                await worker.ask({ type: "library:numbers", mangaId: id, latestChapterNumber: typed })
            const same = await worker.check()
            moreIsOut = true
            const next = await worker.check()
            const again = await worker.check()
            expect([same.announced, next.announced.toSorted(), again.announced]).toEqual([[], names, []])
            expect([same.told, next.told, again.told]).toEqual([0, names.length, 0])
        },
        120_000
    )
})

// Its addresses hold only an id, so the numbers are in the words of the links alone.
const idOnly = (series: string, n: number) => `https://ids.example/manga/${series}/chapter/${9475000 + n * 3}`
const HOUR = 60 * 60_000

describe("a series opened for the first time on a site the reader added", () => {
    const FORMS_OF = {
        "holds only an id": idOnly,
        "says the number": (series: string, n: number) => `https://ids.example/manga/${series}/chapter-${n}`
    }
    type Form = keyof typeof FORMS_OF
    type Shown = { listed: number[]; isReadable: boolean; onChapters: boolean }
    const seriesOn = async (form: Form, shown: Shown) => {
        const at = FORMS_OF[form]
        const all = upTo(20)
        const web: Web = {
            page: url => {
                const [, , series] = new URL(url).pathname.split("/")
                const isNew = series === "new-moon"
                const title = isNew ? "New Moon" : NAME
                const links = (isNew ? shown.listed : upTo(12))
                    .map(n => ({ href: at(series!, n), text: `Chapter ${n}` }))
                    .reverse()
                if (url.replace(/\/$/, "").endsWith(`/manga/${series}`))
                    return isNew && !shown.isReadable ? undefined : { title, links }
                if (!all.some(n => at(series!, n) === url)) return undefined
                return { title, links: !isNew || shown.onChapters ? links : [], reader: true }
            }
        }
        const worker = await startWorker(ENTRY, web)
        await worker.visit(at("quiet-garden", 5))
        expect(await worker.add(at("quiet-garden", 5))).toMatchObject({ ok: true })
        const title = async () => (await titlesOf(worker)).find(title => title.sourceMangaId === "new-moon")!
        return { worker, title, open: (n: number) => worker.visit(at("new-moon", n)) }
    }
    const pause = (ms: number) => new Promise<void>(done => realTimeout(done, ms))

    it.each(
        (Object.keys(FORMS_OF) as Form[]).flatMap(form =>
            (["answers late", "cannot be read"] as const).flatMap(how =>
                (["a check", "the list on its page"] as const).map(next => [form, how, next] as const)
            )
        )
    )(
        "its address %s and its page %s: nothing is told, and what %s finds next is told once",
        async (form, how, next) => {
            const shown = { listed: upTo(12), isReadable: how === "answers late", onChapters: true }
            const { worker, title, open } = await seriesOn(form, shown)
            const answer = globalThis.fetch
            vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
                if (/\/new-moon\/?$/.test(String(args[0] instanceof Request ? args[0].url : args[0]))) await pause(300)
                return answer(...args)
            })
            await open(5)
            await pause(500)
            await worker.save()
            vi.stubGlobal("fetch", answer)
            expect({ notices: worker.notices, latest: (await title()).latestChapterNumber }).toEqual({
                notices: [],
                latest: 12
            })
            if (form === "holds only an id") expect((await title()).latestChapterAt).toBeUndefined()

            shown.isReadable = true
            shown.listed = upTo(13)
            moveClockTo(Date.now() + HOUR)
            if (next === "a check") await worker.check()
            else await open(6)
            for (let i = 0; i < 2; i++) {
                expect(worker.notices).toEqual([expect.stringContaining("New Moon")])
                await worker.check()
            }
            expect(await title()).toMatchObject({ latestChapterNumber: 13, latestChapterAt: expect.any(Number) })
        },
        60_000
    )

    it.each(
        (["a visit", "a check"] as const).flatMap(finder =>
            [upTo(12), upTo(12).slice(7)].map(listed => [finder, listed] as const)
        )
    )(
        "its list is read an hour later, by %s, and holds %j: nothing is told, and chapter 13 is told once",
        async (finder, listed) => {
            const shown = { listed, isReadable: false, onChapters: false }
            const { worker, title, open } = await seriesOn("holds only an id", shown)
            await open(5)
            shown.isReadable = true
            moveClockTo(Date.now() + HOUR)
            if (finder === "a visit") await open(6)
            else await worker.check()
            const { latestChapterNumber, latestChapterAt } = await title()
            expect([worker.notices, latestChapterNumber, latestChapterAt]).toEqual([[], 12, undefined])
            shown.listed = [...listed, 13]
            for (let i = 0; i < 2; i++) {
                await worker.check()
                expect(worker.notices).toEqual([expect.stringContaining("New Moon")])
            }
        },
        60_000
    )
})

describe("a chapter whose number its site puts right, at an address that holds only an id", () => {
    type Row = { id: string; url: string; sortKey: number }
    const at = (n: number) => idOnly("quiet-garden", n)
    const LAST = at(20)
    // The chapters 1 to 12, then the one that is put right, then what came out after it.
    const siteWith = (number: number) => {
        const site = { number, after: [] as number[], onChapters: true }
        const web: Web = {
            page: url => {
                const links = [
                    ...upTo(12).map(n => ({ href: at(n), text: `Chapter ${n}` })),
                    { href: LAST, text: `Chapter ${site.number}` },
                    ...site.after.map(n => ({ href: at(n + 20), text: `Chapter ${n}` }))
                ].reverse()
                if (/\/quiet-garden\/?$/.test(url)) return { title: NAME, links }
                if (!links.some(link => link.href === url)) return undefined
                return { title: NAME, links: site.onChapters ? links : [], reader: true }
            }
        }
        return { site, web }
    }
    const stateOf = async (worker: WholeWorker) => {
        const device = await worker.save()
        const [title] = rowsOf<Title & { lastReadChapterNumber?: number; lastReadChapterId?: string }>(device, "manga")
        const rows = rowsOf<Row>(device, "chapters").filter(row => row.url === LAST)
        const progress = rowsOf<{ chapterId: string; completed: boolean }>(device, "progress")
        const isRead = rows.some(row => progress.some(({ chapterId, completed }) => completed && chapterId === row.id))
        return { device, title: title!, rows, isRead, read: title!.lastReadChapterNumber }
    }
    const followed = async (number: number) => {
        const { site, web } = siteWith(number)
        const worker = await startWorker(ENTRY, web)
        await worker.visit(at(11))
        expect(await worker.add(at(11))).toMatchObject({ ok: true })
        site.onChapters = false
        await worker.visit(at(11))
        await worker.check()
        return { site, web, worker }
    }
    const FINDERS: Record<string, (worker: WholeWorker) => Promise<unknown>> = {
        "a check": worker => worker.check(),
        "opening it": worker => worker.visit(LAST),
        "opening another one": worker => worker.visit(at(5))
    }

    it.each(
        Object.keys(FINDERS).flatMap(finder =>
            [true, false].flatMap(wasRead =>
                (
                    [
                        [13, 13.5],
                        [12.5, 13],
                        [13, 31],
                        [13.5, 13],
                        [14, 13]
                    ] as const
                ).map(([wrong, right]) => [wrong, right, finder, wasRead] as const)
            )
        )
    )(
        "%s becomes %s, found by %s, read before: %s",
        async (wrong, right, finder, wasRead) => {
            const { site, worker } = await followed(wrong)
            if (wasRead) await worker.visit(LAST)
            const before = await stateOf(worker)
            expect([before.title.latestChapterNumber, before.read]).toEqual([wrong, wasRead ? wrong : 11])

            site.number = right
            moveClockTo(Date.now() + HOUR)
            await FINDERS[finder]!(worker)
            const { title, rows, isRead, read } = await stateOf(worker)
            expect(rows).toMatchObject([{ id: title.latestChapterId, sortKey: right }])
            expect(title).toMatchObject({ latestChapterNumber: right })
            expect(title.latestChapterAt).toBe(before.title.latestChapterAt)
            expect(isRead).toBe(wasRead || finder === "opening it")
            // The chapters between 13 and 31 were not opened.
            if (wasRead && right - wrong <= 1) expect(read).toBe(Math.max(wrong, right))

            await worker.visit(LAST)
            await worker.check()
            const opened = await stateOf(worker)
            expect(opened).toMatchObject({ rows: [{ sortKey: right }], isRead: true })
            // A reading under the wrong number is never taken back, and the visit came before the list was read.
            expect(opened.read).toBe(wasRead || finder === "opening it" ? Math.max(wrong, right) : right)
            expect(worker.notices).toEqual([])

            site.after = [Math.floor(right) + 1]
            for (let i = 0; i < 2; i++) {
                await worker.check()
                expect(worker.notices).toHaveLength(1)
            }
            expect((await stateOf(worker)).title.latestChapterNumber).toBe(site.after[0])
        },
        60_000
    )

    it("shown by a chapter page first: nothing is told and no second row is kept", async () => {
        const { site, worker } = await followed(13)
        await worker.visit(LAST)
        Object.assign(site, { number: 13.5, onChapters: true })
        await worker.visit(LAST)
        await worker.check()
        const { title, rows, read } = await stateOf(worker)
        expect([title.latestChapterNumber, read, rows.map(row => row.sortKey)]).toEqual([13.5, 13.5, [13.5]])
        expect(worker.notices).toEqual([])
    }, 60_000)

    it("kept twice by an earlier version: the next check leaves one row, read, and tells nothing", async () => {
        const { site, web, worker } = await followed(13)
        await worker.visit(LAST)
        const { device, rows } = await stateOf(worker)
        site.number = 13.5
        const second = { ...rows[0]!, id: rows[0]!.id.replace(/13$/, "13.5"), title: "Ch.13.5", sortKey: 13.5 }
        rowsOf<Row>(device, "chapters").push(second)
        Object.assign(rowsOf<Title>(device, "manga")[0]!, { latestChapterNumber: 13.5, latestChapterId: second.id })
        const next = await startWorker(ENTRY, web, device)
        await next.check()
        const { title, rows: left, isRead, read } = await stateOf(next)
        expect(left.map(row => row.id)).toEqual([second.id])
        expect([title.latestChapterNumber, title.latestChapterId, read, isRead]).toEqual([13.5, second.id, 13.5, true])
        expect(next.notices).toEqual([])
    }, 60_000)
})

describe("a library of 0.35.3", () => {
    const fixture = new URL("../../fixtures/released-0.35.3/library.json", import.meta.url)
    const released: SavedDevice = JSON.parse(readFileSync(fixture, "utf8"))
    // It misread the addresses of some forms, and this version finds chapters there that were never told.
    const isWellRead = (site: ReaderSite) => keptOf(released, site).latest === site.before.at(-1)![1]
    const followed = RELEASED.filter(site => keptOf(released, site).checked && isWellRead(site))
    let moreIsOut = false
    const web = { page: page((site: ReaderSite) => (moreIsOut ? [...site.before, ...site.after] : site.before)) }

    // 0.35.3 wrote the typed number and left the id of the chapter that was there.
    it.each<[string, (latest: number) => number | undefined]>([
        ["as it was", latest => latest],
        ["typed above the list", latest => latest + 30],
        ["typed below the end of the list", latest => latest - 2],
        ["emptied", () => undefined]
    ])(
        "with a latest %s: the same list tells nothing, and what comes out next is told once",
        async (_, typed) => {
            const device = structuredClone(released)
            const names: string[] = []
            for (const title of rowsOf<Title>(device, "manga")) {
                if (!followed.some(site => site.name === title.sourceMangaId)) continue
                const latest = typed(title.latestChapterNumber!)
                if (latest === undefined || latest < title.latestChapterNumber!) title.latestResetAt = device.at
                if (latest === undefined) delete title.latestChapterNumber
                else title.latestChapterNumber = latest
                names.push(title.title)
            }
            moreIsOut = false
            const worker = await startWorker(ENTRY, web, device)
            await worker.updated()
            const same = await worker.check()
            moreIsOut = true
            const next = await worker.check()
            const again = await worker.check()
            const said = [same, next, again].map(check =>
                check.announced.filter(title => names.includes(title)).toSorted()
            )
            expect(names.length).toBeGreaterThan(5)
            expect(said).toEqual([[], names.toSorted(), []])
        },
        120_000
    )
})

describe("a library of 0.35.3 with a latest chapter whose number it read wrong", () => {
    const fixture = new URL("../../fixtures/released-0.35.3/library.json", import.meta.url)
    const released: SavedDevice = JSON.parse(readFileSync(fixture, "utf8"))
    // The address of that chapter, and its own number.
    const misread = RELEASED.flatMap(site => {
        const { chapters, latest, checked } = keptOf(released, site)
        const own = site.before.find(([ending]) => ending === chapters.at(-1)?.[0])
        return checked && own && own[1] !== latest ? [{ site, own }] : []
    })
    let moreIsOut = false
    const all = (site: ReaderSite) => [...site.before, ...site.after]
    const until = new Map(misread.map(({ site, own }) => [site, site.before.slice(0, site.before.indexOf(own) + 1)]))
    const web = { page: page((site: ReaderSite) => (moreIsOut ? all(site) : (until.get(site) ?? site.before))) }
    const latestOf = async (worker: WholeWorker, site: ReaderSite) => {
        const device = await worker.save()
        const title = rowsOf<Title>(device, "manga").find(title => title.sourceMangaId === site.name)!
        const rows = rowsOf<{ id: string; sortKey: number }>(device, "chapters")
        const row = rows.find(row => row.id === title.latestChapterId)
        return { shown: title.latestChapterNumber, row: row?.sortKey, at: title.latestChapterAt }
    }

    it.each(["a check", "opening it"])(
        "%s gives the title that number and tells nothing, and what comes out next is told once",
        async act => {
            moreIsOut = false
            const worker = await startWorker(ENTRY, web, structuredClone(released))
            await worker.updated()
            const [names, before] = [misread.map(({ site }) => site.title), new Map<ReaderSite, unknown>()]
            for (const { site } of misread) before.set(site, (await latestOf(worker, site)).at)
            const told = async () => (await worker.check()).announced.filter(title => names.includes(title)).toSorted()
            if (act === "a check") expect(await told()).toEqual([])
            else for (const { site, own } of misread) await worker.visit(site.at(own[0]))
            for (const { site, own } of misread) {
                const { at, ...latest } = await latestOf(worker, site)
                expect([site.name, latest, at]).toEqual([site.name, { shown: own[1], row: own[1] }, before.get(site)])
            }
            expect(worker.notices.filter(notice => names.some(name => notice.includes(name)))).toEqual([])
            expect(await told()).toEqual([])
            moreIsOut = true
            expect(await told()).toEqual(names.toSorted())
            expect(await told()).toEqual([])
            expect(names).toHaveLength(4)
        },
        120_000
    )
})

describe("a wrong chapter at the end of the list", () => {
    it("is taken back, and the chapters after it are told, each once", async () => {
        const site = { listed: upTo(10) }
        const worker = await follow(webOf10(site))
        const said: number[] = []
        for (const listed of [[...upTo(10), 1000], upTo(10), upTo(11), upTo(12), upTo(12)]) {
            site.listed = listed
            await worker.check()
            const { latestChapterNumber, id } = await titleOf(worker)
            // The list of a site the reader added never lowers the number by itself: the Library offers it.
            if (latestChapterNumber === 1000 && listed.length === 10)
                await worker.ask({ type: "library:numbers", mangaId: id, latestChapterNumber: 10 })
            said.push(worker.notices.length)
        }
        expect(said).toEqual([1, 1, 2, 3, 3])
    }, 60_000)
})

describe("two devices of one account", () => {
    const start = async (site: { listed: number[] }) => {
        const web = webOf10(site, new FakeAccount())
        const first = await follow(web)
        await first.ask(LINK)
        await first.ask(SYNC)
        return { web, both: await first.save() }
    }
    const on = async (web: Web, device: SavedDevice, act: (worker: WholeWorker) => Promise<unknown>) => {
        const worker = await startWorker(ENTRY, web, structuredClone(device))
        await worker.ask(SYNC)
        await act(worker)
        await worker.ask(SYNC)
        const { latestChapterNumber: number } = await titleOf(worker)
        return { device: await worker.save(), number, told: worker.notices.length }
    }

    it("a number typed past the list on one: the other keeps it, and each tells of the next chapter", async () => {
        const site = { listed: upTo(10) }
        const { web, both } = await start(site)
        let a = await on(web, both, worker => type(worker, 60))
        let b = await on(web, both, worker => worker.check())
        expect([b.number, b.told]).toEqual([60, 0])
        site.listed = upTo(11)
        b = await on(web, b.device, worker => worker.check())
        a = await on(web, a.device, worker => worker.check())
        expect([a.number, a.told, b.number, b.told]).toEqual([60, 1, 60, 1])
        b = await on(web, b.device, worker => worker.check())
        a = await on(web, a.device, worker => worker.check())
        expect([a.told, b.told]).toEqual([0, 0])
    }, 60_000)

    it("a chapter one device found and sent: the other says nothing of it, and tells of the next", async () => {
        const site = { listed: upTo(10) }
        const { web, both } = await start(site)
        site.listed = upTo(11)
        expect((await on(web, both, worker => worker.check())).told).toBe(1)
        const other = await on(web, both, worker => worker.check())
        expect(other.told).toBe(0)
        site.listed = upTo(12)
        expect((await on(web, other.device, worker => worker.check())).told).toBe(1)
    }, 60_000)

    const ACTS: Record<string, (worker: WholeWorker) => Promise<unknown>> = {
        "types 60": worker => type(worker, 60),
        "types 8": worker => type(worker, 8),
        "empties it": worker => type(worker, null),
        "opens chapter 9": worker => worker.visit(chapter(9)),
        checks: worker => worker.check()
    }
    const names = Object.keys(ACTS)
    const orders = Array.from({ length: 12 }, (_, seed) => {
        const pick = (k: number) => Math.floor(((seed * 7 + k * 5 + 3) * 2654435761) / 65536) % 997
        const steps = Array.from({ length: 3 }, (_, k) => [pick(k) % 2, names[pick(k + 9) % names.length]!] as const)
        return [steps.map(([who, act]) => `${"ab"[who]} ${act}`).join(", "), steps, seed] as const
    })
    // What each device does, and the number it had from the account by then.
    const twoOf = async (site: { listed: number[] }, afterAct: (who: number, act: string, title: Title) => void) => {
        const { web, both } = await start(site)
        const devices = [both, both]
        return async (who: number, act: string) => {
            let had: number | undefined
            const { device, ...said } = await on(web, devices[who]!, async worker => {
                had = (await titleOf(worker)).latestChapterNumber
                await ACTS[act]!(worker)
            })
            afterAct(who, act, rowsOf<Title>(device, "manga")[0]!)
            devices[who] = device
            return { ...said, had }
        }
    }

    it.each(orders)(
        "%s: chapter 11 is told once on a device, and both end the same",
        async (_, steps, seed) => {
            const site = { listed: upTo(10) }
            const go = await twoOf(site, () => {})
            for (const [who, act] of steps) expect((await go(who, act)).told).toBe(0)
            site.listed = upTo(11)
            const looks = [seed % 2, 1 - (seed % 2)]
            for (const who of looks) {
                const { told, had } = await go(who, "checks")
                expect(told).toBe(had === 11 ? 0 : 1)
            }
            const ends = []
            for (const who of [...looks, ...looks]) ends.push(await go(who, "checks"))
            expect(ends.map(end => end.told)).toEqual([0, 0, 0, 0])
            expect(ends[3]!.number).toBe(ends[2]!.number)
        },
        60_000
    )

    // 0.35.3 keeps no record of where the list ended and leaves the id of the chapter beside a number typed over it.
    it.each(orders)(
        "%s, b still on 0.35.3: a and the updated b are each told once",
        async (_, steps, seed) => {
            const site = { listed: upTo(10) }
            let isOld = true
            const go = await twoOf(site, (who, act, title) => {
                if (who === 0 || !isOld) return
                delete title.latestWas
                if (/types|empties/.test(act)) title.latestChapterId = title.id.replace(":manga:", ":chapter:") + ":10"
            })
            for (const [who, act] of steps) {
                const { told } = await go(who, act)
                if (who === 0) expect(told).toBe(0)
            }
            site.listed = upTo(11)
            for (const who of [seed % 2, 1 - (seed % 2), 0]) {
                const { told, had } = await go(who, "checks")
                if (who === 0) expect(told).toBeLessThanOrEqual(had === 11 ? 0 : 1)
            }
            isOld = false
            await go(1, "checks")
            for (const listed of [12, 13]) {
                site.listed = upTo(listed)
                for (const who of [1, 0]) {
                    const { told, had } = await go(who, "checks")
                    expect(told).toBe(had === listed ? 0 : 1)
                }
                for (const who of [1, 0]) expect((await go(who, "checks")).told).toBe(0)
            }
        },
        60_000
    )
})
