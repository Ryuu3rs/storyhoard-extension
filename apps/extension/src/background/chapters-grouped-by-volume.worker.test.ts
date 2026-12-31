import { afterEach, describe, expect, it, vi } from "vitest"
import { tierOf } from "../test-support/script-lists"
import { rowsOf, startWorker, type Web } from "../test-support/whole-worker"

// A site that groups a title's chapters by volume, out of order. Its series page has only a button to the first and to
// the last of its list, and a script puts the list in when the page is open.

const ENTRY = () => import("../../entrypoints/background")
const SITE = "https://reader.example"
const SERIES = `${SITE}/manga/quiet-lantern`
const VOLUME_OF: Record<number, number> = {}
const chapterAt = (n: number) => `${SERIES}/volume-${VOLUME_OF[n]}/chapter-${n}/`
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

function siteWith(volumes: Record<number, number[]>) {
    const listed = () => {
        const order = Object.entries(volumes).reverse()
        for (const [volume, numbers] of order) for (const n of numbers) VOLUME_OF[n] = Number(volume)
        return order.flatMap(([, numbers]) => numbers)
    }
    const button = (n: number, text: string) => ({ href: chapterAt(n), text })
    const buttons = () => [button(listed()[0]!, "Read First"), button(listed().at(-1)!, "Read Last")]
    const row = (n: number) =>
        `<li class="wp-manga-chapter    ">\n<a href="${chapterAt(n)}">\nChapter ${n} - Night ${n}</a><span class="chapter-release-date"><i>June 21, 2023</i></span></li>`
    const list = () => {
        listed()
        const groups = Object.entries(volumes).reverse()
        const written = groups.map(
            ([volume, numbers]) =>
                `<li class="parent has-child"><a href="javascript:void(0)" class="has-child">Volume ${volume}</a><ul class="sub-chap-list">${numbers.map(row).join("")}</ul></li>`
        )
        return `<ul class="main version-chap volumns">${written.join("")}<li class="parent"><a>Volume 1</a><span>There is no chapters</span></li></ul>`
    }
    const isSeries = (url: string) => url.replace(/\/$/, "") === SERIES
    const web: Web = {
        page: url => {
            if (isSeries(url)) return { title: "Quiet Lantern", links: buttons() }
            return url.startsWith(`${SERIES}/volume-`) ? { title: "Quiet Lantern", links: [], reader: true } : undefined
        },
        rendered: url => (isSeries(url) ? { title: "Quiet Lantern", links: buttons(), script: list() } : undefined)
    }
    listed()
    return web
}

type Chapter = { sortKey: number; url: string }
const chaptersOf = (device: Parameters<typeof rowsOf>[0]) =>
    rowsOf<Chapter>(device, "chapters")
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(({ sortKey, url }) => [sortKey, url])
const all = (to: number) => range(7, to).map(n => [n, chapterAt(n)])

afterEach(() => vi.restoreAllMocks())

describe("a site that groups its chapters by volume, out of order", () => {
    // The chapter on one of the two buttons too: that one is in the page as it is fetched.
    it.each([11, 18, 8])("has its whole list read when it is added from chapter %s", async opened => {
        const volumes = { 2: [8, 9, 10, 7, 12, 11], 3: [18, 17, 16, 15, 13, 14] }
        const web = siteWith(volumes)
        const worker = await startWorker(ENTRY, web)
        const from = chapterAt(opened)
        await worker.visit(from)
        expect(await worker.add(from)).toMatchObject({ ok: true })
        await worker.check()
        const device = await worker.save()
        expect(tierOf(device)).toBe("tab")
        expect(chaptersOf(device)).toEqual(all(18))
    })

    it("opens no page again for a list it has, and tells of the next chapter", async () => {
        const volumes = { 2: [8, 9, 10, 7, 12, 11], 3: [18, 17, 16, 15, 13, 14] }
        const web = siteWith(volumes)
        const worker = await startWorker(ENTRY, web)
        await worker.visit(chapterAt(11))
        await worker.add(chapterAt(11))
        await worker.check()
        const opened = worker.openedPages.length
        expect((await worker.check()).announced).toEqual([])
        volumes[3].unshift(19)
        siteWith(volumes)
        expect((await worker.check()).announced).toEqual(["Quiet Lantern"])
        expect(worker.openedPages).toHaveLength(opened)
        expect(chaptersOf(await worker.save())).toEqual(all(19))
    })
})
