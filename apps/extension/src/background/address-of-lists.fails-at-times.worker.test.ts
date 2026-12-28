import { afterEach, describe, expect, it, vi } from "vitest"
import { ENTRY, healthOf, library, SITE, upToDate } from "../test-support/script-library"
import { chapterUrl, DAY, HOUR, latestOf } from "../test-support/script-lists"
import { startWorker } from "../test-support/whole-worker"

// The real background on a site that names an address for the rest of its lists, for a library in which every title
// needs it. The address answers with errors for a while.

afterEach(() => vi.restoreAllMocks())

describe("a site whose address for the rest of its lists does not always answer", () => {
    // Titles that were read past their links before, so whatever comes out now is news.
    async function known(count = 12) {
        const made = await library({ big: count }, { out: 100, linked: 63, rest: "address" }, 70)
        delete made.device.storage["tabListRenderedAt"]
        const worker = await startWorker(ENTRY, made.web, made.device)
        for (let check = 0; check < 2; check++) await worker.check(24 * 60)
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
        const health = () => healthOf(worker)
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
            expect(new Set((await check(12)).slice(0, 8))).toEqual(new Set(left))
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

    it.each([1, 2, 3, 12])(
        "loses nothing over a few minutes in which it did not answer, with %i titles",
        async count => {
            const { worker, site, all, health, out } = await known(count)
            await out(101)
            site.isBad = () => true
            for (let press = 0; press < 2; press++) await worker.check(5)
            site.isBad = () => false
            let { told } = await worker.check(5)
            expect(await health()).toBe("healthy")
            await worker.visit(chapterUrl(all[0]!, 71))
            told += (await worker.check(4 * 60)).told
            expect(told).toBe(count)
            expect(await upToDate(worker, all, 101)).toBe(count)
        },
        60_000
    )

    it.each([1, 12])(
        "is read again the same day after four hours without an answer, with %i titles and a check an hour",
        async count => {
            const { worker, site, all, health, out } = await known(count)
            await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: 60 } })
            const from = Date.now() + DAY
            await out(101)
            for (let hour = 0; hour < 10; hour++) {
                site.isBad = () => hour < 4
                await worker.checkOnSchedule(from + hour * HOUR)
                expect(await health()).toBe("healthy")
            }
            expect(await upToDate(worker, all, 101)).toBe(count)
        },
        60_000
    )

    it.each([
        [3, "asks for that site"],
        [12, "asks for that site"],
        [12, "waits for the daily check"]
    ])(
        "is read again after two weeks without an answer: %i titles, the reader %s",
        async (count, then) => {
            const { worker, site, all, out } = await known(count)
            await out(101)
            site.isBad = () => true
            for (let day = 0; day < 14; day++) await worker.check(24 * 60)
            site.isBad = () => false
            if (then === "asks for that site") await worker.check(60, [SITE])
            else for (let day = 0; day < 2; day++) await worker.check(24 * 60)
            expect(await upToDate(worker, all, 101)).toBe(count)
        },
        120_000
    )

    it("is not asked again by the run that goes on a minute later", async () => {
        const { worker, site, out, askedLists } = await known()
        await out(101)
        site.isBad = () => true
        const from = Date.now() + DAY
        await worker.checkOnSchedule(from)
        expect(askedLists()).toHaveLength(2)
        await worker.checkOnSchedule(from + 60_000)
        expect(askedLists()).toHaveLength(2)
    }, 60_000)

    it("nor when the check before that one was on the schedule too", async () => {
        const { worker, site, out, askedLists } = await known()
        const from = Date.now() + DAY
        await worker.checkOnSchedule(from)
        await out(101)
        site.isBad = () => true
        await worker.checkOnSchedule(from + DAY)
        expect(askedLists()).toHaveLength(2)
        await worker.checkOnSchedule(from + DAY + 60_000)
        expect(askedLists()).toHaveLength(2)
    }, 120_000)
})
