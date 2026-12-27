import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import { shuffled } from "../test-support/chapter-numbers"
import { siteOf, webOf, type Chapter, type ReaderSite } from "../test-support/chapter-sites"
import { keptOf, LIBRARY, page, readAsBefore } from "../test-support/released-library"
import { startWorker, type SavedDevice } from "../test-support/whole-worker"

// Chapters whose address alone does not say their number, or says it like another one: each is there once, and read.

const ENTRY = () => import("../../entrypoints/background")
// Loading the background is no part of a test's time.
beforeAll(() => startWorker(ENTRY, { page: () => undefined }), 600_000)

// A half or part whose address only shows that it can be one, and whose page does not name it.
describe("a half chapter with a title of its own", () => {
    const WHOLES: Chapter[] = [
        ["4-the-gate", 4],
        ["5-the-storm", 5],
        ["6-the-calm", 6]
    ]
    const HALF: Chapter = ["6-5-the-extra", 6.5]

    it.each(["out half check", "out check half check", "out half whole half check"])(
        "is new and leaves the whole one as it was: %s",
        async steps => {
            const site: ReaderSite = { ...siteOf("plain", "own-title"), before: WHOLES, after: [HALF] }
            let listed = WHOLES
            const page = webOf([site], () => listed)
            // The words of its link give no number.
            const nameless = (address: string) => {
                const { links = [], ...found } = page(address) ?? {}
                const words = (text: string) => (text.endsWith("6.5") ? "The Extra" : text)
                return { title: "", ...found, links: links.map(({ href, text }) => ({ href, text: words(text) })) }
            }
            const worker = await startWorker(ENTRY, { page: nameless })
            await worker.visit(site.at("5-the-storm"))
            expect(await worker.add(site.at("5-the-storm"))).toMatchObject({ ok: true })
            const read = new Set([5])
            for (const step of steps.split(" ")) {
                if (step === "out") listed = [...WHOLES, HALF]
                else if (step === "check") await worker.check()
                else {
                    const [ending, number] = step === "half" ? HALF : WHOLES[2]!
                    await worker.visit(site.at(ending))
                    read.add(number)
                }
            }
            const { chapters, position, latest } = keptOf(await worker.save(), site)
            expect({ position, latest }).toEqual({ position: 6.5, latest: 6.5 })
            expect(chapters).toEqual(listed.map(chapter => [...chapter, read.has(chapter[1]), read.has(chapter[1])]))
        }
    )

    it("keeps the number a list gave it when it is opened on a site that is not added", async () => {
        const site = siteOf("part-of-a-title", "named-by-list")
        const page = webOf([site], ({ before }) => before)
        let isListShown = true
        const listing = (address: string) => {
            const found = page(isListShown ? site.seriesUrl : address)
            const links = found?.links.map(link => ({ ...link, href: new URL(link.href, address).href })) ?? []
            return found && { ...found, links, reader: true }
        }
        const worker = await startWorker(ENTRY, { page: listing })
        await worker.visit(site.at("12-the-calm"))
        isListShown = false
        await worker.visit(site.at("13-1-the-gate"))
        const { chapters, position } = keptOf(await worker.save(), site)
        expect({ position, chapters }).toEqual({
            position: 13.1,
            chapters: [
                ["11-home", 11, false, false],
                ["12-the-calm", 12, true, true],
                ["13-1-the-gate", 13.1, true, true]
            ]
        })
    })
})

// The address holds only the id the site gave the chapter, and the number is in the words of its link.
it.each(["6 7 8 check", "8 list check", "8 list 8 check", "8 list 7 8 check", "7 list 8 check"])(
    "has a chapter once and read, whose address says no number: %s",
    async steps => {
        const chapters: Chapter[] = [5, 6, 7, 8].map(number => [String(9475000 + number), number])
        const site: ReaderSite = { ...siteOf("word-as-folder", "ids"), before: chapters, after: [] }
        let listed = steps.includes("list") ? chapters.slice(0, 2) : chapters
        const page = webOf([site], () => listed)
        const web = { page: (address: string) => page(address) ?? { title: "", links: [], reader: true } }
        const worker = await startWorker(ENTRY, web)
        await worker.visit(site.at(chapters[0]![0]))
        expect(await worker.add(site.at(chapters[0]![0]))).toMatchObject({ ok: true })
        const read = new Set<number>()
        for (const step of `5 ${steps}`.split(" ")) {
            if (step === "list") listed = chapters
            else if (step === "check") await worker.check()
            else {
                await worker.visit(site.at(chapters[Number(step) - 5]![0]))
                read.add(Number(step))
            }
        }
        const { chapters: rows, position, latest } = keptOf(await worker.save(), site)
        expect({ position, latest }).toEqual({ position: 8, latest: 8 })
        expect(rows).toEqual(chapters.map(chapter => [...chapter, read.has(chapter[1]), read.has(chapter[1])]))
    }
)

// Opened before the list has it, and not written the way the list does.
it.each([
    ["a slash at the end", (address: string) => `${address}/`],
    ["the site's other name", (address: string) => address.replace("://", "://www.")],
    ["words of the place its link stood in", (address: string) => `${address}?utm_source=home`]
])("has a chapter once and read, whose address says no number, opened with %s", async (_name, written) => {
    const chapters: Chapter[] = [5, 6, 7, 8].map(number => [String(9475000 + number), number])
    const site: ReaderSite = { ...siteOf("word-as-folder", "ids-again"), before: chapters, after: [] }
    let listed = chapters.slice(0, 3)
    const page = webOf([site], () => listed)
    const web = { page: (address: string) => page(address) ?? { title: "", links: [], reader: true } }
    const worker = await startWorker(ENTRY, web)
    const [first, last] = [site.at(chapters[0]![0]), site.at(chapters[3]![0])]
    await worker.visit(first)
    expect(await worker.add(first)).toMatchObject({ ok: true })
    await worker.visit(first)
    await worker.check()
    await worker.visit(written(last))
    listed = chapters
    const { announced } = await worker.check()
    const { chapters: rows, position, latest } = keptOf(await worker.save(), site)
    expect({ position, latest, announced }).toEqual({ position: 8, latest: 8, announced: [] })
    expect(rows).toEqual(
        chapters.map(([ending, number]) => [ending, number, ...Array(2).fill([5, 8].includes(number))])
    )
})

// "00" beside "0" is another chapter, with its own mark. Any other number with zeros in front is the chapter without
// them (see one-number-written-three-ways.test.ts).
it("has 00 beside 0 as a row of its own", async () => {
    const chapters: Chapter[] = [
        ["00", 0],
        ["0", 0],
        ["1", 1],
        ["2", 2]
    ]
    const orders = new Map(
        chapters.map((_, at) => {
            const site = { ...siteOf("plain", `zeros-${at}`), before: chapters, after: [] }
            return [site as ReaderSite, shuffled(chapters, 2000 + at)] as const
        })
    )
    const sites = [...orders.keys()]
    const worker = await startWorker(ENTRY, { page: webOf(sites, site => site.before) })
    for (const count of [1, 2, 3]) {
        for (const [site, order] of orders) {
            const url = site.at(order[count - 1]![0])
            await worker.visit(url)
            if (count === 1) expect(await worker.add(url)).toMatchObject({ ok: true })
        }
        await worker.check()
        const device = await worker.save()
        for (const [site, order] of orders) {
            const rows = keptOf(device, site).chapters
            expect(rows.map(([ending]) => ending).toSorted()).toEqual(chapters.map(([ending]) => ending).toSorted())
            const read = rows.flatMap(([ending, , done]) => (done ? [ending] : []))
            expect(read.toSorted(), site.name).toEqual(
                order
                    .slice(0, count)
                    .map(([ending]) => ending)
                    .toSorted()
            )
        }
    }
})

// The reader and the steps of the library 0.35.3 wrote (fixtures/released-0.35.3).
it("reads every chapter 0.35.3 read in the same steps, under the same number", async () => {
    const file = new URL("../../fixtures/released-0.35.3/library.json", import.meta.url)
    const released: SavedDevice = JSON.parse(readFileSync(file, "utf8"))
    const worker = await startWorker(ENTRY, { page: page(site => site.before) })
    await readAsBefore(worker)
    await worker.check()
    const now = await worker.save()
    const readIn = (device: SavedDevice, site: ReaderSite) =>
        keptOf(device, site).chapters.flatMap(([ending, number, done]) => (done ? [`${number} at ${ending}`] : []))
    const lost = LIBRARY.flatMap(({ site }) => {
        const right = site.before.map(([ending, number]) => `${number} at ${ending}`)
        const missing = readIn(released, site).filter(row => right.includes(row) && !readIn(now, site).includes(row))
        return missing.length > 0 ? [[site.name, missing]] : []
    })
    // Nothing but its address names this one, on a site that is not added, and "14-2-years-later" looks the same.
    expect(lost).toEqual([["part-of-a-title-seen", ["13.1 at 13-1-the-gate"]]])
}, 60_000)
