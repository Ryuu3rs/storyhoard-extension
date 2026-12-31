import { describe, expect, it } from "vitest"
import type { ListChaptersInput } from "@amr/source-sdk"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import {
    rowsOf,
    startWorker,
    type SavedDevice,
    type Web,
    type WebPage,
    type WholeWorker
} from "../test-support/whole-worker"

// The real background on a site whose list has one address with another number in it, far above every chapter: it is
// never the title's latest chapter, whatever road the list comes in by.

const ENTRY = () => import("../../entrypoints/background")
const NAME = "quiet-garden"
const ON_SITE = `https://reader.example/manga/${NAME}`
const OLD = `https://old-reader.example/manga/${NAME}`
const STRAY = 5368
const at = (series: string, n: number) => `${series}/chapter-${n}`

// How far each series goes, the other numbers its list has, and whether its chapter pages show that list too.
type Site = { to: number; more?: number[]; inTab?: boolean }
type Sites = Record<string, Site>
const webOf = (sites: Sites, account?: FakeAccount): Web => ({
    page: (url): WebPage | undefined => {
        const [, series = "", n] = /^(.*\/manga\/[a-z-]+)(?:\/chapter-(\d+))?$/.exec(url) ?? []
        const site = sites[series]
        if (!site) return undefined
        const numbers = [...Array.from({ length: site.to }, (_, i) => i + 1), ...(site.more ?? [])]
        const links = numbers.map(number => ({ href: at(series, number), text: `Chapter ${number}` })).reverse()
        if (n === undefined) return { title: NAME, links }
        return { title: `${NAME} Chapter ${n}`, links: site.inTab ? links : [], reader: true }
    },
    ...(account ? { api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) } : {})
})

type Title = {
    id: string
    lastReadChapterNumber?: number
    lastReadChapterId?: string
    latestChapterNumber?: number
    latestChapterId?: string
    latestResetAt?: number
    latestWas?: unknown
}
type Row = { id: string; url: string; sortKey: number }
const titleIn = (device: SavedDevice) => rowsOf<Title>(device, "manga")[0]!
const titleOf = async (worker: WholeWorker) => titleIn(await worker.save())
const follow = async (web: Web, series = ON_SITE, read = 130) => {
    const worker = await startWorker(ENTRY, web)
    await worker.visit(at(series, read))
    expect(await worker.add(at(series, read))).toMatchObject({ ok: true })
    await worker.check()
    return worker
}
// What 0.35.4 left of a title whose list was read.
const asBefore = (device: SavedDevice, more: Partial<Title> = {}) => {
    const row = rowsOf<Row>(device, "chapters").find(({ sortKey }) => sortKey === STRAY)!
    Object.assign(titleIn(device), { latestChapterNumber: STRAY, latestChapterId: row.id, ...more })
    return device
}
const ask = async (worker: WholeWorker, type: string) =>
    (await worker.ask({ type, mangaId: (await titleOf(worker)).id })) as never

const RIGHT = { latestChapterNumber: 138 }

describe("one address of a list with a number far above the others", () => {
    it("a check: it is no latest, no news and no chapter to go on with, and chapter 139 is told", async () => {
        const site: Site = { to: 138 }
        const worker = await follow(webOf({ [ON_SITE]: site }), ON_SITE, 138)
        site.more = [STRAY]
        expect((await worker.check()).status).toMatchObject({ updated: 0, listTitles: [] })
        expect(await titleOf(worker)).toMatchObject(RIGHT)
        expect(worker.notices).toEqual([])
        expect(await ask(worker, "chapter:resume")).toEqual({ url: at(ON_SITE, 138) })
        expect(await ask(worker, "chapter:adjacent")).toMatchObject({ next: null, prev: { number: 137 } })
        const fresh = (await ask(worker, "updates:new-chapters")) as { sortKey: number }[]
        expect(fresh.map(row => row.sortKey)).not.toContain(STRAY)
        site.to = 139
        await worker.check()
        await worker.check()
        expect(worker.notices).toEqual([NAME])
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139 })
    }, 60_000)

    it.each(["library:switch", "library:link-url"])(
        "%s: the title moved there has its real latest",
        async type => {
            const sites: Sites = { [OLD]: { to: 138 }, [ON_SITE]: { to: 138, more: [STRAY] } }
            sites["https://reader.example/manga/first"] = { to: 5 }
            const worker = await startWorker(ENTRY, webOf(sites))
            const first = "https://reader.example/manga/first/chapter-5"
            await worker.visit(first)
            expect(await worker.add(first)).toMatchObject({ ok: true })
            const { id: gone } = await titleOf(worker)
            await worker.ask({ type: "library:remove", mangaId: gone })
            await worker.visit(at(OLD, 138))
            expect(await worker.add(at(OLD, 138))).toMatchObject({ ok: true })
            await worker.check()
            const { id: mangaId } = await titleOf(worker)
            await worker.ask({ type, mangaId, sourceId: "reader.example", sourceMangaId: NAME, mangaUrl: ON_SITE })
            await worker.save()
            await expect
                .poll(async () => rowsOf<Row>(await worker.save(), "chapters").some(row => row.sortKey === STRAY))
                .toBe(true)
            expect(await titleOf(worker)).toMatchObject({ ...RIGHT, lastReadChapterNumber: 138 })
            await worker.check()
            expect(await titleOf(worker)).toMatchObject(RIGHT)
            expect(worker.notices).toEqual([])
        },
        60_000
    )

    it("a title added by the page of its series", async () => {
        const worker = await follow(webOf({ [ON_SITE]: { to: 138, more: [STRAY] } }))
        await worker.ask({ type: "library:remove", mangaId: (await titleOf(worker)).id })
        await worker.ask({ type: "library:add-series", url: ON_SITE })
        expect(await titleOf(worker)).toMatchObject(RIGHT)
    }, 60_000)

    it("the list on a chapter page", async () => {
        const site: Site = { to: 138, more: [STRAY], inTab: true }
        const worker = await startWorker(ENTRY, webOf({ [ON_SITE]: site }))
        await worker.visit(at(ON_SITE, 130))
        expect((await titleOf(worker)).latestChapterNumber).not.toBe(STRAY)
        await worker.add(at(ON_SITE, 130))
        await worker.check()
        await worker.visit(at(ON_SITE, 131))
        expect(await titleOf(worker)).toMatchObject(RIGHT)
        expect(worker.notices).toEqual([])
    }, 60_000)

    it("a title that has it for its latest since 0.35.4 comes right at the next check, which tells of chapter 139", async () => {
        const site: Site = { to: 138, more: [STRAY] }
        const web = webOf({ [ON_SITE]: site })
        const before = asBefore(await (await follow(web)).save())
        let worker = await startWorker(ENTRY, web, structuredClone(before))
        expect((await worker.check()).status).toMatchObject({ updated: 0, listTitles: [] })
        expect(await titleOf(worker)).toMatchObject({ ...RIGHT, latestResetAt: expect.any(Number) })
        expect(worker.notices).toEqual([])
        site.to = 139
        worker = await startWorker(ENTRY, web, structuredClone(before))
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139 })
        expect(worker.notices).toEqual([NAME])
    }, 60_000)

    it("is opened: the reading is kept, the title stays where it was read, and the next chapter is told", async () => {
        const site: Site = { to: 138, more: [STRAY] }
        const worker = await follow(webOf({ [ON_SITE]: site }))
        await worker.visit(at(ON_SITE, STRAY))
        const device = await worker.save()
        const { id } = rowsOf<Row>(device, "chapters").find(row => row.sortKey === STRAY)!
        for (const table of ["progress", "historyEvents"])
            expect(rowsOf<{ chapterId: string }>(device, table).map(row => row.chapterId)).toContain(id)
        expect(titleIn(device)).toMatchObject({ ...RIGHT, lastReadChapterNumber: 130 })
        expect(await worker.ask({ type: "chapter:siblings", url: at(ON_SITE, STRAY) })).toMatchObject({
            prevUrl: at(ON_SITE, 138),
            nextUrl: null
        })
        await worker.visit(at(ON_SITE, 138))
        site.to = 139
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139, lastReadChapterNumber: 138 })
        expect(worker.notices).toEqual([NAME])
    }, 60_000)
})

describe("a title that has it for its latest since 0.35.4, before the first check", () => {
    const start = async (read: number, site: Site) => {
        const web = webOf({ [ON_SITE]: site })
        return startWorker(ENTRY, web, asBefore(await (await follow(web, ON_SITE, read)).save()))
    }
    const caughtUp = async (worker: WholeWorker) => {
        const { id, latestChapterNumber, latestChapterId } = await titleOf(worker)
        return worker.ask({
            ...{ type: "library:numbers", mangaId: id, forwardOnly: true },
            ...{ lastReadChapterNumber: latestChapterNumber, lastReadChapterId: latestChapterId }
        })
    }

    it.each([
        ["the stray chapter is opened", 138, (worker: WholeWorker) => worker.visit(at(ON_SITE, STRAY)), 138],
        ["another chapter is opened", 130, (worker: WholeWorker) => worker.visit(at(ON_SITE, 131)), 131],
        ["it is marked as caught up", 138, caughtUp, 138],
        ["it is marked as caught up from further back", 130, caughtUp, 138]
    ] as const)(
        "%s: chapter 139 is told",
        async (_, read, act, readAfter) => {
            const site: Site = { to: 138, more: [STRAY] }
            const worker = await start(read, site)
            await act(worker)
            expect(await titleOf(worker)).toMatchObject({ ...RIGHT, lastReadChapterNumber: readAfter })
            await worker.check()
            expect(await titleOf(worker)).toMatchObject({ ...RIGHT, lastReadChapterNumber: readAfter })
            expect(worker.notices).toEqual([])
            site.to = 139
            await worker.check()
            expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139, lastReadChapterNumber: readAfter })
            expect(worker.notices).toEqual([NAME])
        },
        60_000
    )

    it("a page that still shows it when the title was put right: caught up with the real latest", async () => {
        const site: Site = { to: 138, more: [STRAY] }
        const worker = await start(130, site)
        const { id, latestChapterId } = await titleOf(worker)
        await worker.check()
        const sent = { type: "library:numbers", mangaId: id, forwardOnly: true, lastReadChapterNumber: STRAY }
        expect(await worker.ask({ ...sent, lastReadChapterId: latestChapterId })).toBe("status")
        expect(await titleOf(worker)).toMatchObject({ ...RIGHT, lastReadChapterNumber: 138 })
        site.to = 139
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139, lastReadChapterNumber: 138 })
        expect(worker.notices).toEqual([NAME])
    }, 60_000)

    it("the page waits for the change notice instead of showing the title as read up to it", async () => {
        expect(await caughtUp(await start(130, { to: 138, more: [STRAY] }))).toBe("status")
    }, 60_000)

    it("the title keeps the address of the chapter that was opened", async () => {
        const worker = await start(130, { to: 138, more: [STRAY] })
        await worker.visit(at(ON_SITE, 131))
        expect(await titleOf(worker)).toMatchObject({ ...RIGHT, sourceUrl: at(ON_SITE, 131) })
    }, 60_000)

    it("caught up with a real latest is taken as before", async () => {
        const worker = await follow(webOf({ [ON_SITE]: { to: 138, more: [STRAY] } }))
        expect(await caughtUp(worker)).toBe(true)
        expect(await titleOf(worker)).toMatchObject({ ...RIGHT, lastReadChapterNumber: 138 })
    }, 60_000)
})

describe("on a site with an adapter", () => {
    const DRAWN = `https://demo.example/manga/${NAME}`
    const withAdapter = async () => {
        const { fakeSiteAdapter } = await import("../fake-sites")
        const { sourceRegistry } = await import("@amr/sources")
        const listChapters = async ({ manga: { sourceMangaId: slug, manga } }: ListChaptersInput) => {
            const html = await (await fetch(`https://demo.example/manga/${slug}`)).text()
            return [...html.matchAll(/"([^"]+\/ch-(\d+))"/g)].map(([, url, n]) => ({
                ...{ id: `demo:chapter:${slug}:${n}`, mangaId: manga.id, sourceId: "demo" },
                ...{ sourceChapterId: `${slug}:${n}`, title: `Chapter ${n}`, url: url!, sortKey: Number(n) },
                language: "en"
            }))
        }
        sourceRegistry.register({ ...fakeSiteAdapter("demo"), listChapters })
        return ENTRY()
    }

    it("a check leaves it out, puts a title right that has it, and tells of chapter 139", async () => {
        const site: Site = { to: 138, more: [STRAY] }
        const web: Web = {
            page: url => {
                if (!url.startsWith(DRAWN)) return undefined
                const numbers = [...Array.from({ length: site.to }, (_, i) => i + 1), ...site.more!]
                const links = numbers.map(n => ({ href: `${DRAWN}/ch-${n}`, text: `Chapter ${n}` }))
                const [, n] = /\/ch-(\d+)$/.exec(url) ?? []
                return n ? { title: `${NAME} Chapter ${n}`, links: [], reader: true } : { title: NAME, links }
            }
        }
        let worker = await startWorker(withAdapter, web)
        await worker.visit(`${DRAWN}/ch-130`)
        await worker.check()
        expect(await titleOf(worker)).toMatchObject(RIGHT)
        worker = await startWorker(withAdapter, web, asBefore(await worker.save()))
        await worker.check()
        expect(await titleOf(worker)).toMatchObject(RIGHT)
        expect(worker.notices).toEqual([])
        site.to = 139
        await worker.check()
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: 139 })
        expect(worker.notices).toHaveLength(1)
    }, 60_000)
})

describe("a high number that is right", () => {
    it("the reader is there: it stays the latest", async () => {
        const web = webOf({ [ON_SITE]: { to: 138, more: [STRAY] } })
        const worker = await startWorker(ENTRY, web)
        await worker.visit(at(ON_SITE, STRAY))
        await worker.add(at(ON_SITE, STRAY))
        await worker.check()
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: STRAY, lastReadChapterNumber: STRAY })
        expect(await ask(worker, "chapter:adjacent")).toMatchObject({ next: null, prev: { number: 138 } })
    }, 60_000)

    it("a chapter up there that the list does not have is opened: the title is read that far", async () => {
        const worker = await follow(webOf({ [ON_SITE]: { to: 138 } }))
        await worker.visit(at(ON_SITE, 2500))
        expect(await titleOf(worker)).toMatchObject({ lastReadChapterNumber: 2500 })
        await worker.check()
        expect(await titleOf(worker)).toMatchObject({ lastReadChapterNumber: 2500 })
    }, 60_000)

    it("another one comes out beside it, or the list fills in below it: it is told as the latest", async () => {
        for (const change of [{ more: [STRAY, STRAY + 1] }, { to: STRAY - 1 }]) {
            const site: Site = { to: 138, more: [STRAY] }
            const worker = await follow(webOf({ [ON_SITE]: site }))
            expect(await titleOf(worker)).toMatchObject(RIGHT)
            Object.assign(site, change)
            await worker.check()
            expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: Math.max(...site.more!) })
            expect(worker.notices).toEqual([NAME])
        }
    }, 60_000)
})

describe("a long series of which the site lists the first chapters and only its newest", () => {
    it("is told of each chapter that comes out after the first check", async () => {
        const site: Site = { to: 150, more: [2500] }
        const worker = await follow(webOf({ [ON_SITE]: site }), ON_SITE, 40)
        for (const [newest, told] of [
            [2501, 1],
            [2502, 2],
            [2503, 3]
        ] as const) {
            site.more = [newest]
            await worker.check()
            expect(await titleOf(worker)).toMatchObject({ latestChapterNumber: newest })
            expect(worker.notices).toHaveLength(told)
        }
    }, 60_000)
})

describe("on two devices that both have it for the latest", () => {
    it.each([1, 2, 3, 4, 5, 6])(
        "both and the account end at the real one, in any order (seed %i)",
        async seed => {
            let state = seed * 7919
            const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
            const account = new FakeAccount()
            const site: Site = { to: 138, more: [STRAY] }
            const web = webOf({ [ON_SITE]: site }, account)
            const sync = (worker: WholeWorker) => worker.ask({ type: "account:sync" })
            const first = await startWorker(ENTRY, web, asBefore(await (await follow(web)).save()))
            await first.ask({ type: "account:link", token: "made-up-token" })
            await sync(first)
            const id = (await titleOf(first)).id
            expect(account.rows.get(id)).toMatchObject({ latestChapterNumber: STRAY })
            const devices = [await first.save()]
            devices.push(structuredClone(devices[0]!))
            const on = async (device: number, work: (worker: WholeWorker) => Promise<unknown>) => {
                const worker = await startWorker(ENTRY, web, devices[device])
                await work(worker)
                devices[device] = await worker.save()
                return worker.notices.length
            }
            type Step = readonly [number, (worker: WholeWorker) => Promise<unknown>]
            const steps = [0, 1].flatMap((device): Step[] => [
                [device, sync],
                [device, worker => worker.check()],
                [device, sync]
            ])
            steps.push([seed % 2, worker => worker.visit(at(ON_SITE, 135))])
            for (const [device, step] of steps.toSorted(() => random() - 0.5)) expect(await on(device, step)).toBe(0)
            const settle = async () => {
                for (const device of [0, 1, 0, 1]) await on(device, sync)
            }
            await settle()
            const everywhere = () => [...devices.map(titleIn), account.rows.get(id)]
            for (const row of everywhere()) expect(row).toMatchObject({ ...RIGHT, lastReadChapterNumber: 135 })
            site.to = 139
            for (const device of [0, 1].toSorted(() => random() - 0.5))
                expect(await on(device, worker => worker.check())).toBe(1)
            await settle()
            for (const row of everywhere()) expect(row).toMatchObject({ latestChapterNumber: 139 })
        },
        60_000
    )
})
