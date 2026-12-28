import { afterEach, describe, expect, it, vi } from "vitest"
import { ENTRY, healthOf, more, upToDate } from "../test-support/script-library"
import {
    addedFrom,
    chapterUrl,
    DAY,
    HOUR,
    namesAddress,
    range,
    seriesUrl,
    siteOf,
    tierOf,
    withTitlesLike,
    type Shelf,
    type Shown,
    type Title
} from "../test-support/script-lists"
import { moveClockTo } from "../test-support/skip-pauses"
import { rowsOf, startWorker } from "../test-support/whole-worker"

// The real background on a site that names an address for the rest of its lists, which only a few titles need. The
// address answers with errors from some day on.

afterEach(() => vi.restoreAllMocks())

describe("a site whose address for the rest of its lists does not always answer", () => {
    // A reader who follows a few long titles there beside others whose page links all their chapters.
    async function mixed(count: number, linked: number) {
        const whole = ["big-whole", ...range(1, linked - 1).map(i => `big-whole-${i}x`)]
        const longs = ["big-first", ...more("big", count)]
        const shelf: Shelf = Object.fromEntries([
            ...longs.map(name => [name, { out: 100, linked: 63, rest: "address" } as Shown] as const),
            ...whole.map(name => [name, { out: 30, linked: 30, rest: "address" } as Shown] as const)
        ])
        const { web, asked, site } = siteOf(shelf)
        let worker = await startWorker(ENTRY, web)
        await addedFrom(worker, "big-first", 70)
        // A title of a site that is added already is followed once it is read.
        await worker.visit(chapterUrl("big-whole", 25))
        const device = withTitlesLike(await worker.save(), "big-first", longs.slice(1))
        worker = await startWorker(ENTRY, web, withTitlesLike(device, "big-whole", whole.slice(1)))
        for (let check = 0; check < 3; check++) await worker.check(24 * 60)
        const health = () => healthOf(worker)
        return { worker, web, asked, site, shelf, longs, whole, health }
    }

    // For the long ones the address is away for good, and the reader reads on there every second day.
    it.each([1, 2])(
        "costs no title its notice whose page links every chapter: %i that need it, 11 that do not",
        async count => {
            const { worker, site, shelf, whole, health } = await mixed(count, 11)
            site.isBad = () => true
            const states = []
            const untold = []
            for (let day = 0; day < 28; day++) {
                const out = whole.filter((_, i) => i % 7 === day % 7)
                for (const name of out) shelf[name]!.linked = shelf[name]!.out += 1
                if (day % 2) await worker.visit(chapterUrl("big-whole", 26))
                const seen = worker.notices.length
                await worker.check(24 * 60)
                const notices = worker.notices.slice(seen).join()
                // A visit keeps the chapters of its own title itself.
                untold.push(...out.filter(name => name !== "big-whole" && !notices.includes(name)))
                states.push(await health())
            }
            expect(untold).toEqual([])
            expect(states.includes("degraded")).toBe(count > 1)
        },
        240_000
    )

    // Nothing repairs the site: the reader put the long ones aside and does not come by.
    it.each([
        { every: 1, status: "dropped", answers: 404 },
        { every: 3, status: "paused", answers: 403 }
    ])(
        "tells the chapters of its other titles within two checks, one every $every h: two $status ones that need it get a $answers",
        async ({ every, status, answers }) => {
            const { worker, asked, shelf, longs, whole, health } = await mixed(2, 8)
            await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: every * 60 } })
            for (const { id, sourceMangaId } of rowsOf<Title>(await worker.save(), "manga"))
                if (longs.includes(sourceMangaId)) await worker.ask({ type: "library:status", mangaId: id, status })
            for (const name of longs) shelf[name]!.answers = answers
            const from = Date.now() + DAY
            const late = []
            for (let round = 0, hour = 0; hour < 96; round++) {
                if (hour === 48) asked.length = 0
                const name = whole[round % whole.length]!
                const out = (shelf[name]!.linked = shelf[name]!.out += 1)
                const seen = worker.notices.length
                for (const end = hour + 2 * every; hour < end; hour += every)
                    await worker.checkOnSchedule(from + hour * HOUR)
                if (!worker.notices.slice(seen).join().includes(name) || !(await upToDate(worker, [name], out)))
                    late.push(`${name} ${out}`)
            }
            expect([late, await health()]).toEqual([[], "degraded"])
            // Those that need the address are still read once a day.
            expect(longs.map(name => asked.filter(url => url === seriesUrl(name)).length)).toEqual([2, 2])
        },
        240_000
    )

    it("reads its other titles a minute later when its check was cut off by a slow line", async () => {
        const { worker, web, site, shelf, whole, health } = await mixed(3, 12)
        site.isBad = () => true
        for (let day = 0; day < 3; day++) await worker.checkOnSchedule(Date.now() + DAY)
        expect(await health()).toBe("degraded")
        for (const name of whole) shelf[name]!.linked = shelf[name]!.out = 31
        const { page } = web
        web.page = url => {
            moveClockTo(Date.now() + 80_000)
            return page(url)
        }
        await worker.checkOnSchedule(Date.now() + DAY)
        const first = await upToDate(worker, whole, 31)
        for (let part = 0; part < 2; part++) await worker.checkOnSchedule(Date.now() + 60_000)
        expect([first < 12, await upToDate(worker, whole, 31), await health()]).toEqual([true, 12, "degraded"])
    }, 120_000)

    // From one day on the address refuses the extension, while an opened page shows every chapter. The pages of the others
    // name one that refuses too, one that answers, or none.
    it.each([
        { every: 1, count: 2, linked: 5, answers: 403, others: "refuses" },
        { every: 1, count: 3, linked: 8, answers: 500, others: "is not named" },
        { every: 3, count: 12, linked: 5, answers: 404, others: "refuses" },
        { every: 6, count: 2, linked: 11, answers: 403, others: "answers" }
    ])(
        "is read in opened pages after a visit: a check every $every h, $count titles that need it get a $answers, for $linked others it $others",
        async ({ every, count, linked, answers, others }) => {
            const { worker, shelf, longs, whole } = await mixed(count, linked)
            await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: every * 60 } })
            const refuse = (name: string) =>
                Object.assign(shelf[name]!, { rest: "page", script: namesAddress(name), answers })
            for (const name of longs) refuse(name).out = 101
            for (const name of whole) {
                if (others === "refuses") refuse(name)
                if (others === "is not named") shelf[name]!.rest = "page"
            }
            const from = Date.now() + DAY
            for (let hour = 0; hour < 72; hour += every) {
                if (hour === 48) await worker.visit(chapterUrl("big-first", 71))
                await worker.checkOnSchedule(from + hour * HOUR)
            }
            expect(tierOf(await worker.save())).toBe("tab")
            expect(await upToDate(worker, longs, 101)).toBe(count)
        },
        120_000
    )
})
