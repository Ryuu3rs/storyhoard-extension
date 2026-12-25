import { afterEach, describe, expect, it, vi } from "vitest"
import {
    addedFrom,
    chapterUrl,
    DAY,
    HOUR,
    latestOf,
    range,
    seriesUrl,
    siteOf,
    withTitlesLike,
    type Shelf,
    type Shown,
    type Title
} from "../test-support/script-lists"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// The real background on sites whose chapters only an opened page shows, and who gets one of the few pages a day. Every
// title has ten chapters and gets the eleventh in the test. At the end, sites that name an address for their lists.

const ENTRY = () => import("../../entrypoints/background")
const SITE = "reader.example"
const ONLY_OPENED: Shown = { out: 10, linked: 0, rest: "page" }

afterEach(() => vi.restoreAllMocks())

const more = (site: string, count: number) => range(1, count - 1).map(i => `${site}-title-${i}x`)

// A library with so many titles on each site, every one of them read in a page five hours ago. It is stored the way
// 0.35.3 did: one time for each title.
async function library(sites: Record<string, number>, shown: Shown = ONLY_OPENED, from = 10) {
    const all = Object.entries(sites).flatMap(([site, count]) => [`${site}-first`, ...more(site, count)])
    const shelf: Shelf = Object.fromEntries(all.map(name => [name, { ...shown }]))
    const site = siteOf(shelf)
    const worker = await startWorker(ENTRY, site.web)
    for (const name of Object.keys(sites)) await addedFrom(worker, `${name}-first`, from)
    let device = await worker.save()
    for (const [name, count] of Object.entries(sites))
        device = withTitlesLike(device, `${name}-first`, more(name, count))
    device.storage["tabListRenderedAt"] = Object.fromEntries(
        rowsOf<Title>(device, "manga").map(title => [`${title.sourceId}:${title.sourceMangaId}`, device.at - 4 * HOUR])
    )
    return { ...site, shelf, device, all }
}
const nextIsOut = (shelf: Shelf) => {
    for (const shown of Object.values(shelf)) shown.out = 11
}
const upToDate = async (worker: { save(): Promise<SavedDevice> }, of: string[]) => {
    const latest = latestOf(await worker.save())
    return of.filter(name => latest[name] === 11).length
}

describe("a new chapter of titles that only an opened page shows", () => {
    it("reaches 24 of 60 at the first check after the update, and all of them within three days", async () => {
        const { shelf, web, device, all } = await library({ big: 60 })
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        await worker.check()
        expect(await upToDate(worker, all)).toBe(24)
        for (let check = 0; check < 11; check++) await worker.check()
        expect(await upToDate(worker, all)).toBe(60)
    }, 240_000)

    it("reaches 4 titles of a small site at the first check beside a site with 90", async () => {
        const { shelf, web, device, all } = await library({ big: 90, small: 4 })
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        await worker.check()
        expect(await upToDate(worker, all.slice(90))).toBe(4)
        expect(worker.openedPages).toHaveLength(28)
    }, 240_000)

    it("reaches 5 titles at the first check when 60 others of the site are on hold", async () => {
        const { shelf, web, device, all } = await library({ big: 65 })
        for (const title of rowsOf<Title>(device, "manga"))
            if (!all.slice(0, 5).includes(title.sourceMangaId)) title.onHold = true
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        await worker.check()
        expect([await upToDate(worker, all), worker.openedPages.length]).toEqual([5, 5])
    }, 240_000)

    it("is not held back for a day by one page that stayed empty", async () => {
        const { shelf, web, device, all, site } = await library({ big: 5 })
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        site.isSlow = true
        await worker.check()
        expect([await upToDate(worker, all), worker.openedPages.length]).toEqual([0, 5])
        site.isSlow = false
        await worker.check()
        expect(await upToDate(worker, all)).toBe(5)
    }, 120_000)

    it("is read as soon as the browser has a window again, whatever it refused before", async () => {
        const { shelf, web, device, all } = await library({ big: 5 })
        const { rendered, ...withoutWindow } = web
        const now: typeof web = withoutWindow
        const worker = await startWorker(ENTRY, now, device)
        nextIsOut(shelf)
        for (let check = 0; check < 3; check++) await worker.check()
        expect([await upToDate(worker, all), worker.openedPages.length]).toEqual([0, 0])
        now.rendered = rendered!
        await worker.check()
        expect(await upToDate(worker, all)).toBe(5)
    }, 120_000)

    it("reaches every one of 40 when the browser is opened only every third day", async () => {
        const { web, device, all } = await library({ big: 40 })
        const worker = await startWorker(ENTRY, web, device)
        const from = Date.now()
        for (const day of [3, 6, 9, 12]) await worker.checkOnSchedule(from + day * DAY)
        const times = all.map(name => worker.openedPages.filter(url => url === seriesUrl(name)).length)
        expect([Math.min(...times), worker.openedPages.length]).toEqual([2, 4 * 24])
    }, 240_000)

    it("reaches all 24 of a site every day when the check comes at the same time, or a little early", async () => {
        const { web, device } = await library({ big: 24 })
        const worker = await startWorker(ENTRY, web, device)
        const from = Date.now()
        const opened = []
        for (const day of [1, 2, 3, 4]) {
            const before = worker.openedPages.length
            await worker.checkOnSchedule(from + day * (DAY - 20_000))
            opened.push(worker.openedPages.length - before)
        }
        expect(opened).toEqual([24, 24, 24, 24])
    }, 240_000)
})

describe("a site that shows no list until the reader signs in again", () => {
    it.each([1, 2, 3])(
        "is read at once when the reader did and checks it, after %i empty checks",
        async checks => {
            const { shelf, web, device, all, site } = await library({ big: 5 })
            const worker = await startWorker(ENTRY, web, device)
            nextIsOut(shelf)
            site.isSlow = true
            for (let check = 0; check < checks; check++) await worker.check(24 * 60, [SITE])
            expect(await upToDate(worker, all)).toBe(0)
            site.isSlow = false
            await worker.check(60, [SITE])
            expect(await upToDate(worker, all)).toBe(5)
        },
        120_000
    )

    it("gets no more than its pages of a day, however often the reader checks it", async () => {
        const { web, device, site } = await library({ big: 10 })
        const worker = await startWorker(ENTRY, web, device)
        site.isSlow = true
        for (let check = 0; check < 8; check++) await worker.check(35, [SITE])
        expect(worker.openedPages).toHaveLength(24)
    }, 120_000)
})

describe("a site that starts to show a bot check", () => {
    it("is told to the reader at every check, for one request and one page", async () => {
        const { web, device, site, asked } = await library({ big: 60 })
        const worker = await startWorker(ENTRY, web, device)
        await worker.check()
        site.isGuarded = true
        for (let check = 0; check < 4; check++) {
            asked.length = 0
            const pages = worker.openedPages.length
            const { status } = await worker.check()
            expect(status).toMatchObject({ needsVerify: [{ count: 60 }], failed: 0 })
            expect([asked.length, worker.openedPages.length - pages]).toEqual([1, 1])
        }
    }, 240_000)

    it("is read again half an hour after the reader passed it", async () => {
        const { shelf, web, device, all, site } = await library({ big: 6 })
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        site.isGuarded = true
        expect((await worker.check()).status).toMatchObject({ needsVerify: [{ count: 6 }] })
        site.isGuarded = false
        await worker.check(35)
        expect(await upToDate(worker, all)).toBe(6)
    }, 120_000)
})

describe("titles that wait for their page", () => {
    it("are not counted as checked when the reader starts the check, and come first in the next", async () => {
        const { shelf, web, device, all } = await library({ big: 30 })
        const worker = await startWorker(ENTRY, web, device)
        nextIsOut(shelf)
        const { status } = await worker.check()
        const saved = await worker.save()
        expect(status).toMatchObject({ checked: 24 })
        expect(saved.storage["updateProgress"]).toMatchObject({ running: false, done: 24, total: 30 })
        const latest = latestOf(saved)
        const lastChecked = await Promise.all(
            rowsOf<Title>(saved, "manga").map(async ({ id, sourceMangaId }) => [
                latest[sourceMangaId] === 11,
                (await worker.ask<number | null>({ type: "updates:last-checked", mangaId: id })) !== null
            ])
        )
        expect(lastChecked.filter(([isRead, isChecked]) => isRead !== isChecked)).toEqual([])
        for (let check = 0; check < 4; check++) await worker.check()
        expect(await upToDate(worker, all)).toBe(30)
    }, 120_000)

    it("leave the check on the schedule nothing to do over again", async () => {
        const { web, device } = await library({ big: 30 })
        const worker = await startWorker(ENTRY, web, device)
        await worker.tell("alarms.onAlarm", { name: "check-manga-updates" })
        const { storage } = await worker.save()
        const { done, total } = storage["updateProgress"] as { done: number; total: number }
        expect([done, total]).toEqual([24, 24])
    }, 120_000)
})

describe("a site that names an address for the rest of its list", () => {
    const refuses = (answers: number): Shown => ({ out: 100, linked: 63, rest: "address", answers })
    // The titles are read to chapter 70, past what their pages link, and the site is read in opened pages.
    async function reading(count: number, shown: Shown) {
        const made = await library({ big: count }, { out: 100, linked: 63, rest: "page" }, 70)
        delete made.device.storage["tabListRenderedAt"]
        for (const name of made.all) made.shelf[name] = { ...shown }
        return made
    }

    it("gets no page opened after it asked for a pause", async () => {
        const { web, device, asked } = await reading(4, refuses(429))
        const worker = await startWorker(ENTRY, web, device)
        asked.length = 0
        await worker.check()
        expect(asked.filter(url => url.includes("/ajax/"))).toHaveLength(1)
        expect(worker.openedPages).toEqual([])
    }, 60_000)

    it("is asked twice in a check when the address is down, for all its titles", async () => {
        const { web, device, asked, all } = await reading(10, refuses(500))
        const worker = await startWorker(ENTRY, web, device)
        asked.length = 0
        await worker.check()
        expect(asked.filter(url => url.includes("/ajax/"))).toHaveLength(2)
        expect(asked).toHaveLength(all.length + 2)
    }, 60_000)
})

describe("a site whose address for the rest of its lists does not always answer", () => {
    // Twelve titles that were read past their links before, so whatever comes out now is news.
    async function known() {
        const made = await library({ big: 12 }, { out: 100, linked: 63, rest: "address" }, 70)
        delete made.device.storage["tabListRenderedAt"]
        const worker = await startWorker(ENTRY, made.web, made.device)
        for (let check = 0; check < 2; check++) await worker.check(24 * 60)
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
        const health = async () =>
            ((await worker.save()).storage["profileHealth"] as Record<string, { state: string }>)[SITE]!.state
        const out = async (chapter: number) => {
            for (const shown of Object.values(made.shelf)) shown.out = chapter
            made.site.requests = 0
            made.asked.length = 0
        }
        const askedLists = () => made.asked.filter(url => url.includes("/ajax/")).map(url => url.split("/").at(-3)!)
        return { ...made, worker, health, out, askedLists }
    }

    it.each<[string, (request: number) => boolean]>([
        ["the first", request => request === 1],
        ["one of them", request => request === 6],
        ["two in a row", request => request === 1 || request === 2],
        ["two with others between", request => request === 3 || request === 9],
        ["every third", request => request % 3 === 0],
        ["every second", request => request % 2 === 0]
    ])(
        "tells every new chapter, and says of no title or site that its list ends early: %s bad",
        async (_, isBad) => {
            const { worker, site, all, health, out } = await known()
            for (const chapter of [101, 102, 103]) {
                await out(chapter)
                site.isBad = isBad
                const { status, told } = await worker.check(24 * 60)
                expect([status["listTitles"], status["shortLists"], await health()]).toEqual([[], {}, "healthy"])
                // The reader reads on there, which repairs a site that is taken for broken.
                await worker.visit(chapterUrl(all[0]!, 71))
                site.isBad = () => false
                expect(told + (await worker.check(24 * 60)).told).toBe(12)
                expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([chapter]))
            }
        },
        240_000
    )

    it.each(["the reader", "the schedule"])(
        "asks first for the titles it left out, in the next check by %s",
        async by => {
            const { worker, site, all, out, askedLists } = await known()
            const check = async (hours: number) => {
                if (by === "the reader") await worker.check(hours * 60)
                else await worker.checkOnSchedule(Date.now() + hours * HOUR)
                return askedLists()
            }
            await out(101)
            site.isBad = request => request === 5 || request === 6
            const first = await check(24)
            expect(first).toHaveLength(6)
            const progress = (await worker.save()).storage["updateProgress"]
            expect(progress).toMatchObject({ done: 4, total: by === "the reader" ? 12 : 4 })
            await out(101)
            site.isBad = () => false
            const left = all.filter(name => !first.slice(0, 4).includes(name))
            // On the schedule the four that were read are not due again yet.
            expect(new Set((await check(6)).slice(0, 8))).toEqual(new Set(left))
            expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([101]))
        },
        120_000
    )

    it("does not keep its other titles waiting for four that never get an answer", async () => {
        const { worker, shelf, all, out } = await known()
        const [never, others] = [all.slice(0, 4), all.slice(4)]
        for (const name of never) shelf[name]!.answers = 500
        const behind = []
        for (let chapter = 101; chapter < 111; chapter++) {
            await out(chapter)
            await worker.check(24 * 60)
            const latest = latestOf(await worker.save())
            behind.push(others.filter(name => latest[name] !== chapter).length)
        }
        // Two checks show which ones they are.
        expect(behind.slice(2)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    }, 120_000)

    it("says so of the site when nobody was answered in two checks, and not after one", async () => {
        const { worker, site, health, out } = await known()
        await out(101)
        site.isBad = () => true
        const { status } = await worker.check(24 * 60)
        expect([status["listTitles"], await health()]).toEqual([[], "healthy"])
        expect((await worker.save()).storage["updateProgress"]).toMatchObject({ done: 0, total: 12 })
        // The two that were asked again are told by name.
        const again = await worker.check(24 * 60)
        expect([(again.status["listTitles"] as unknown[]).length, await health()]).toEqual([2, "degraded"])
        site.isBad = () => false
        await worker.check(24 * 60)
        const { status: after, told } = await worker.check(24 * 60)
        expect([after["listTitles"], await health(), told]).toEqual([[], "healthy", 0])
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([101]))
    }, 120_000)
})

describe("on Android", () => {
    it("a check of the whole library opens no page for lists that end early, one of a single title does", async () => {
        const { web, device } = await library({ big: 5 }, { out: 100, linked: 63, rest: "page" }, 70)
        delete device.storage["tabListRenderedAt"]
        const worker = await startWorker(ENTRY, web, device, {
            "runtime.getPlatformInfo": async () => ({ os: "android" })
        })
        await worker.check()
        expect(worker.openedPages).toEqual([])
        const { id, sourceMangaId } = rowsOf<Title>(device, "manga")[0]!
        await worker.ask({ type: "updates:check", mangaIds: [id] })
        await worker.save()
        expect(worker.openedPages).toEqual([seriesUrl(sourceMangaId)])
        expect(latestOf(await worker.save())[sourceMangaId]).toBe(100)
    }, 60_000)
})
