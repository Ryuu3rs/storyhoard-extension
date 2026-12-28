import { afterEach, describe, expect, it, vi } from "vitest"
import {
    addedFrom,
    chapterUrl,
    DAY,
    latestOf,
    siteOf,
    tierOf,
    withTitlesLike,
    type Rest,
    type Shelf
} from "../test-support/script-lists"
import { quiet, rowsOf, startWorker } from "../test-support/whole-worker"

// The real background on a site whose pages link only a part of a title's chapters, or none, and show the rest once
// their scripts have run. So the background has to open a page, and it opens few of them.

const ENTRY = () => import("../../entrypoints/background")

afterEach(() => vi.restoreAllMocks())

describe("a site whose list only an opened page shows", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `title-${i}x`)

    // A library of `count` titles, each read to chapter 70 of 100 where the page links 63.
    async function many(count: number, rest: Rest = "page") {
        const all = names(count)
        const shelf: Shelf = Object.fromEntries(["alpha", ...all].map(name => [name, { out: 100, linked: 63, rest }]))
        const site = siteOf(shelf)
        shelf["alpha"]!.rest = "page"
        const worker = await startWorker(ENTRY, site.web)
        await addedFrom(worker, "alpha", 70)
        const device = await worker.save()
        expect(tierOf(device)).toBe("tab")
        return { shelf, ...site, device: withTitlesLike(device, "alpha", all) }
    }

    it("opens at most 24 pages a day for 100 titles, and one for each of them within five days", async () => {
        const { web, device } = await many(100)
        const worker = await startWorker(ENTRY, web, device)
        const started = Date.now()
        const opened: { url: string; at: number }[] = []
        for (let check = 0; check < 22; check++) {
            const before = worker.openedPages.length
            await worker.check()
            for (const url of worker.openedPages.slice(before)) opened.push({ url, at: Date.now() })
            const lastDay = opened.filter(({ at }) => at > Date.now() - DAY)
            expect(lastDay.length).toBeLessThanOrEqual(24)
        }
        const twoDays = opened.filter(({ at }) => at < started + 2 * DAY)
        expect(twoDays.length).toBeGreaterThan(24)
        expect(new Set(twoDays.map(({ url }) => url)).size).toBe(twoDays.length)
        expect(Object.values(latestOf(await worker.save())).filter(latest => latest === 100)).toHaveLength(101)
        expect(worker.notices).toEqual([])
    }, 240_000)

    it("reads a list of which the plain page has nothing at the first check after the site was added", async () => {
        const shelf: Shelf = { alpha: { out: 5, linked: 0, rest: "page" } }
        const worker = await startWorker(ENTRY, siteOf(shelf).web)
        await addedFrom(worker, "alpha", 3)
        expect(tierOf(await worker.save())).toBe("tab")
        const { status } = await worker.check()
        expect(status).toMatchObject({ checked: 1, failed: 0, emptyLists: {}, listTitles: [] })
        expect(rowsOf(await worker.save(), "chapters")).toHaveLength(5)
    }, 60_000)

    it("opens no page while the plain page has everything", async () => {
        const { shelf, web, device } = await many(5)
        for (const shown of Object.values(shelf)) shown.linked = 100
        const worker = await startWorker(ENTRY, web, device)
        await worker.check()
        await worker.check()
        expect(worker.openedPages).toEqual([])
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
    }, 60_000)

    it("opens no page in the background on Android", async () => {
        const { web, device } = await many(5)
        const onDesktop = await startWorker(ENTRY, web, device)
        await onDesktop.checkOnSchedule(Date.now())
        expect(onDesktop.openedPages.length).toBeGreaterThan(0)
        const worker = await startWorker(ENTRY, web, device, {
            "runtime.getPlatformInfo": async () => ({ os: "android" })
        })
        await worker.checkOnSchedule(Date.now())
        expect(worker.openedPages).toEqual([])
        expect(rowsOf(await worker.save(), "chapters").length).toBeGreaterThan(6)
    }, 60_000)

    it("opens a page once more, and not over and over, when the browser stops the background meanwhile", async () => {
        const { web, device } = await many(0)
        let next = device
        const opened: number[] = []
        // Each start is an hour after the one before.
        for (let start = 0; start < 5; start++) {
            const worker = await startWorker(ENTRY, { ...web, hangs: () => worker?.stillOpen() > 0 }, next)
            await worker.ask({ type: "updates:check" })
            await quiet()
            opened.push(worker.openedPages.length)
            next = await worker.copy()
        }
        expect(opened).toEqual([1, 1, 0, 0, 0])
    }, 60_000)

    it("keeps a repaired list while most of its titles wait for their turn", async () => {
        const all = names(40)
        const shelf: Shelf = Object.fromEntries(
            ["alpha", ...all].map(name => [name, { out: 100, linked: 63, rest: "page" as Rest }])
        )
        const { web } = siteOf(shelf)
        let worker = await startWorker(ENTRY, web)
        await addedFrom(worker, "alpha", 12)
        await worker.visit(chapterUrl("alpha", 70))
        const device = await worker.save()
        expect(tierOf(device)).toBe("fetch")
        worker = await startWorker(ENTRY, web, withTitlesLike(device, "alpha", all))
        await worker.check()
        await worker.check()
        const health = async () =>
            (await worker.save()).storage["profileHealth"] as Record<string, { state: string; heal?: object }>
        expect((await health())["reader.example"]).toMatchObject({ state: "degraded" })

        await worker.visit(chapterUrl("alpha", 71))
        expect(tierOf(await worker.save())).toBe("tab")
        // What was said of a title before stays until its turn has come.
        for (let check = 0; check < 3; check++) {
            const { listTitles } = (await worker.check()).status as { listTitles: unknown[] }
            expect(listTitles).toHaveLength(17)
            expect((await health())["reader.example"]).toMatchObject({ state: "healthy", heal: { ok: true } })
        }
        expect(tierOf(await worker.save())).toBe("tab")
        expect(worker.notices).toEqual([])
        for (let check = 0; check < 6; check++) await worker.check()
        expect((await worker.check()).status).toMatchObject({ listTitles: [], shortLists: {} })
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
    }, 240_000)
})
