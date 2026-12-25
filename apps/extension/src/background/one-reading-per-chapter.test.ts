import { describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type ReaderSite } from "../test-support/chapter-sites"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// A chapter is in the history once as started and once as finished, however often and at whichever address it is
// opened, and whatever its row was called when it was. All that hangs on a row goes along when it moves.

const ENTRY = () => import("../../entrypoints/background")

type Row = { id: string; url: string; sortKey: number }
type Event = { id: number; mangaId: string; chapterId: string; type: string; occurredAt: number }
const eventsOf = (device: SavedDevice) => rowsOf<Event>(device, "historyEvents")
// Every read chapter of a site as its number and the kinds of its history entries.
const readings = (device: SavedDevice, { host }: ReaderSite) =>
    rowsOf<Row>(device, "chapters")
        .filter(({ url }) => new URL(url).hostname.replace(/^www\./, "") === host)
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(({ id, sortKey }): [number, string[]] => {
            const own = eventsOf(device).filter(event => event.chapterId === id)
            return [sortKey, own.map(event => event.type).sort()]
        })
        .filter(([, kinds]) => kinds.length > 0)
const ONCE = ["completed", "started"]
const add = async (worker: WholeWorker, url: string) => expect(await worker.add(url), url).toMatchObject({ ok: true })

const AGAIN: Record<string, (address: string) => string> = {
    "the same address": address => address,
    "a slash at the end": address => `${address.replace(/\/$/, "")}/`,
    "words of the place its link stood in": address => `${address}${address.includes("?") ? "&" : "?"}utm_source=home`,
    "the site's other name": address => address.replace("://", "://www.")
}

describe.each(Object.entries(AGAIN))("chapters read before their site was added, opened again at %s", (_, again) => {
    it("stay one reading each, on every form of address", async () => {
        const sites = Object.keys(FORMS).map(form => siteOf(form, "again"))
        const worker = await startWorker(ENTRY, { page: webOf(sites, site => site.before) })
        const opened = (site: ReaderSite) => site.before.slice(0, 3)
        for (const site of sites) {
            for (const [ending] of opened(site)) await worker.visit(site.at(ending))
            await add(worker, site.at(opened(site)[2]![0]))
            for (const [ending] of opened(site)) await worker.visit(again(site.at(ending)))
        }
        const right = sites.map(site => [site.form, opened(site).map(([, number]) => [number, ONCE])])
        const read = async () => {
            const device = await worker.save()
            return sites.map(site => [site.form, readings(device, site)])
        }
        expect(await read()).toEqual(right)
        await worker.check()
        expect(await read()).toEqual(right)
    }, 60_000)
})

describe("a site numbered by the text of its links", () => {
    // Added from an address with an id. Its list has the second upload of chapter 11 only.
    const site: ReaderSite = {
        ...siteOf("plain", "uploads"),
        before: [
            ["664275", 10],
            ["11-2.html", 11],
            ["12.html", 12]
        ]
    }
    it("adds no reading of a chapter each time its other upload is marked read", async () => {
        const worker = await startWorker(ENTRY, { page: webOf([site], ({ before }) => before) })
        const url = site.at("11.html")
        await worker.visit(site.at("664275"))
        await add(worker, site.at("664275"))
        for (let round = 0; round < 3; round++) {
            await worker.visit(url)
            await worker.ask({ type: "chapter:track", url, label: "Chapter 11" })
            await worker.check()
            expect(readings(await worker.save(), site), `round ${round}`).toEqual([[11, ONCE]])
        }
    })
})

describe("what an earlier version stored", () => {
    const site = siteOf("plain", "earlier")
    const page = webOf([site], ({ before }) => before)
    const storeOf = (device: SavedDevice, store: string) =>
        device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === store)!.rows

    it("the page stopped at stays when the chapter is opened again on a site that is not added", async () => {
        const first = await startWorker(ENTRY, { page })
        await first.visit(site.at("11"))
        const device = await first.save()
        Object.assign(rowsOf<object>(device, "progress")[0]!, { pageIndex: 4, pageCount: 7 })
        const second = await startWorker(ENTRY, { page }, device)
        for (const ending of ["11", "12", "11"]) await second.visit(site.at(ending))
        const places = rowsOf<{ chapterId: string }>(await second.save(), "progress")
        expect(places.filter(({ chapterId }) => chapterId.endsWith(":ch-11"))).toMatchObject([
            { pageIndex: 4, pageCount: 7 }
        ])
    })

    it("the page stopped at, a bookmark and a saved copy go along when the row of their chapter does", async () => {
        const first = await startWorker(ENTRY, { page })
        await first.visit(site.at("11"))
        const device = await first.save()
        const [{ id, mangaId, url }] = rowsOf<Row & { mangaId: string }>(device, "chapters") as [
            Row & { mangaId: string }
        ]
        const mark = { mangaId, chapterId: id, pageIndex: 3, mangaTitle: "", chapterTitle: "", chapterUrl: url }
        storeOf(device, "pageBookmarks").push({ ...mark, id: `${id}:3`, addedAt: 5 })
        storeOf(device, "downloads").push({ chapterId: id, mangaId, pageBlobs: [], pageCount: 7, downloadedAt: 5 })
        Object.assign(rowsOf<object>(device, "progress")[0]!, { pageIndex: 4, pageCount: 7 })

        const second = await startWorker(ENTRY, { page }, device)
        await second.visit(site.at("12"))
        await add(second, site.at("12"))
        await second.check()
        await second.visit(site.at("11"))
        const after = await second.save()
        const row = rowsOf<Row>(after, "chapters").find(({ sortKey }) => sortKey === 11)!
        expect(row.id).not.toBe(id)
        expect(rowsOf(after, "pageBookmarks")).toMatchObject([{ id: `${row.id}:3`, chapterId: row.id, pageIndex: 3 }])
        expect(rowsOf(after, "downloads")).toMatchObject([{ chapterId: row.id, pageCount: 7 }])
        const places = rowsOf<{ chapterId: string }>(after, "progress")
        expect(places.filter(({ chapterId }) => chapterId === row.id)).toMatchObject([{ pageIndex: 4, pageCount: 7 }])
    })
})
