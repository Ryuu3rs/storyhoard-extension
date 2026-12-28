import { beforeAll, describe, expect, it } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The real background: every chapter a check stores is told to the reader once, whatever becomes of that check.

const ENTRY = () => import("../../entrypoints/background")
const SITES = ["one", "two", "three", "four"].map(use => siteOf("plain", use))
const TITLES = SITES.map(site => site.title).toSorted()

let moreIsOut = false
// How many title pages still answer before the background waits for one for ever.
let answers = Infinity
const web: Web = {
    page: webOf(SITES, site => (moreIsOut ? [...site.before, ...site.after] : site.before)),
    hangs: url => SITES.some(site => site.seriesUrl === url.replace(/\/$/, "")) && --answers < 0
}

type Title = { title: string; latestChapterNumber: number; lastReadChapterNumber: number }
const titlesOf = (device: SavedDevice) => rowsOf<Title>(device, "manga")
const withNews = (device: SavedDevice) =>
    titlesOf(device)
        .filter(title => title.latestChapterNumber === 13)
        .map(title => title.title)
const told = (worker: WholeWorker) => worker.notices.flatMap(notice => notice.split(", ")).toSorted()

let before: SavedDevice
let cutOff: SavedDevice

beforeAll(async () => {
    let worker = await startWorker(ENTRY, web)
    for (const site of SITES) {
        const chapter = site.at(site.before[0]![0])
        await worker.visit(chapter)
        expect(await worker.add(chapter)).toMatchObject({ ok: true })
    }
    await worker.check()
    before = await worker.save()

    worker = await startWorker(ENTRY, web, before)
    moreIsOut = true
    answers = 2
    await worker.ask({ type: "updates:check" })
    cutOff = await worker.save()
    answers = Infinity
    expect(worker.notices).toEqual([])
    expect(withNews(cutOff)).toHaveLength(2)
}, 120_000)

describe("new chapters found by a check that the browser stopped", () => {
    it("are announced when the background starts again, and once", async () => {
        let worker = await startWorker(ENTRY, web, cutOff)
        expect(told(worker)).toEqual(withNews(cutOff).toSorted())
        await worker.check()
        expect(told(worker)).toEqual(TITLES)
        worker = await startWorker(ENTRY, web, await worker.save())
        await worker.check()
        expect(worker.notices).toEqual([])
    }, 60_000)

    it("are not announced for a title that was read or removed since", async () => {
        const device = structuredClone(cutOff)
        const [read, removed] = withNews(device)
        titlesOf(device).find(({ title }) => title === read)!.lastReadChapterNumber = 13
        const titles = device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === "manga")!
        titles.rows = (titles.rows as Title[]).filter(({ title }) => title !== removed)
        const worker = await startWorker(ENTRY, web, device)
        await quiet()
        expect(worker.notices).toEqual([])
    }, 60_000)
})

it("a check stopped before any one of its writes tells every new chapter once in all", async () => {
    const first = await startWorker(ENTRY, web, before)
    const moments: { device: SavedDevice; toldBy: string[] }[] = []
    const { local } = fakeBrowser.storage
    const set = local.set
    local.set = async (items: Record<string, unknown>) => {
        moments.push({ device: await first.copy(), toldBy: told(first) })
        await set.call(local, items)
    }
    await first.check()
    local.set = set
    expect(told(first)).toEqual(TITLES)
    expect(moments.length).toBeGreaterThan(2 * SITES.length)
    for (const [at, { device, toldBy }] of moments.entries()) {
        const next = await startWorker(ENTRY, web, device)
        await next.check()
        expect([...toldBy, ...told(next)].toSorted(), `stopped at write ${at}`).toEqual(TITLES)
    }
}, 120_000)

// A number the reader typed can be past what the site has out. It says nothing of what comes out next.
it("a title whose reader typed a number past its list is told of after a check that was cut off", async () => {
    const device = structuredClone(before)
    for (const title of titlesOf(device)) title.lastReadChapterNumber = 45
    answers = 2
    const first = await startWorker(ENTRY, web, device)
    await first.ask({ type: "updates:check" })
    const cut = await first.save()
    answers = Infinity
    expect(first.notices).toEqual([])
    const next = await startWorker(ENTRY, web, cut)
    expect(told(next)).toEqual(withNews(cut).toSorted())
    await next.check()
    expect(told(next)).toEqual(TITLES)
}, 60_000)

it("new chapters found by a check that ends are announced once", async () => {
    let worker = await startWorker(ENTRY, web, before)
    await worker.check()
    expect(told(worker)).toEqual(TITLES)
    worker = await startWorker(ENTRY, web, await worker.save())
    expect(worker.notices).toEqual([])
}, 60_000)
