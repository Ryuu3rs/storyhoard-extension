import { afterEach, describe, expect, it, vi } from "vitest"
import { ENTRY, library, SITE, upToDate } from "../test-support/script-library"
import { DAY, HOUR, latestOf, seriesUrl, type Shelf, type Shown, type Title } from "../test-support/script-lists"
import { rowsOf, startWorker } from "../test-support/whole-worker"

// The real background on sites whose chapters only an opened page shows, and who gets one of the few pages a day. Every
// title has ten chapters and gets the eleventh in the test. At the end, a site that names an address for its lists: the
// answers of such an address are in the address-of-lists.*.test.ts files.

afterEach(() => vi.restoreAllMocks())

const nextIsOut = (shelf: Shelf) => {
    for (const shown of Object.values(shelf)) shown.out = 11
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

describe("a site that lists every title but two", () => {
    it.each(["empty", "short"])(
        "has the others read at every check on the schedule while those two are %s",
        async kind => {
            const { shelf, web, device, all } = await library({ big: 12 }, { out: 10, linked: 10 })
            const worker = await startWorker(ENTRY, web, device)
            const [broken, others] = [all.slice(0, 2), all.slice(2)]
            for (const name of broken) shelf[name]!.linked = kind === "empty" ? 0 : 5
            const behind = []
            for (let chapter = 11; chapter < 19; chapter++) {
                for (const name of others) Object.assign(shelf[name]!, { out: chapter, linked: chapter })
                await worker.checkOnSchedule(Date.now() + 12 * HOUR)
                behind.push(others.length - (await upToDate(worker, others, chapter)))
            }
            expect(behind).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
        },
        120_000
    )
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

    it("keep their place in the next check, also one whose first page the browser was closed on", async () => {
        const { web, device, asked } = await library({ big: 30 })
        const keys = rowsOf<Title>(device, "manga").map(title => `${title.sourceId}:${title.sourceMangaId}`)
        const at = device.at - 4 * HOUR
        const cutOff = { at, misses: 1, isOpen: true }
        device.storage["tabListRenderedAt"] = {
            looks: Object.fromEntries(keys.map((key, i) => [key, { page: i === 3 ? cutOff : { at, misses: 0 } }])),
            pages: keys.slice(-24).map(key => ({ key, at, cost: 1 })),
            short: {}
        }
        const worker = await startWorker(ENTRY, web, device)
        const orders = []
        for (let check = 0; check < 2; check++) {
            asked.length = 0
            await worker.check(1)
            orders.push([...asked])
        }
        expect(worker.openedPages).toEqual([])
        expect(orders[0]).toHaveLength(30)
        expect(orders[1]).toEqual(orders[0])
    }, 120_000)

    it("leave the check on the schedule nothing to do over again", async () => {
        const { web, device } = await library({ big: 30 })
        const worker = await startWorker(ENTRY, web, device)
        await worker.checkOnSchedule(Date.now())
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
