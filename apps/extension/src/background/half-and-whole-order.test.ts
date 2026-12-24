import { describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type ReaderSite } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { keptOf } from "../test-support/released-library"
import { startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A half chapter and the whole one before it are two chapters whichever is opened first, on every form of address: each
// keeps its row, its read mark and its place in the history, and the position is the furthest one. Some addresses
// ("chapter-11-5-vf") only show that they name a half beside another one, so the first of the two is stored before that
// is known. A new form in FORMS that has a half chapter is tried here by itself.

const ENTRY = () => import("../../entrypoints/background")
const wholeOf = (site: ReaderSite, half: number) => site.before.find(([, number]) => number === Math.trunc(half))
const halfOf = (site: ReaderSite) => site.before.find(([, n]) => !Number.isInteger(n) && wholeOf(site, n))
const forms = Object.keys(FORMS).filter(form => halfOf(siteOf(form, "any")))

// H is the half chapter, W the whole one before it and N the one after both.
const ORDERS = ["HW", "WH", "HNW", "NHW", "HWH"]
const chapterAt = (site: ReaderSite, letter: string) => {
    const half = halfOf(site)!
    if (letter === "H") return half
    return letter === "W" ? wholeOf(site, half[1])! : site.before[site.before.indexOf(half) + 1]!
}

const LISTS: Record<string, (opened: number, all: number) => boolean> = {
    "no list": () => false,
    "a list on the first page only": opened => opened === 0,
    "a list on the last page only": (opened, all) => opened === all - 1
}
// The chapter a site is added from: its first, the only one its series page has, or the one opened first.
const WAYS: Record<string, { before?: true; after?: true }> = {
    "that is only read": {},
    "added before": { before: true },
    "added on the first of them": { after: true }
}
const addFrom = async (worker: WholeWorker, url: string) => {
    await worker.visit(url)
    expect(await worker.add(url), url).toMatchObject({ ok: true })
}

let listShown = false
const pageOf = (sites: ReaderSite[]): Web["page"] => {
    const seriesPage = webOf(sites, site => site.before.slice(0, 1))
    const chapterPage = webOf(
        sites,
        site => site.before,
        () => listShown
    )
    return address => {
        const isSeries = sites.some(site => site.seriesUrl === address.replace(/\/$/, ""))
        const page = (isSeries ? seriesPage : chapterPage)(address)
        return page && { ...page, links: page.links.map(link => ({ ...link, href: new URL(link.href, address).href })) }
    }
}

const kept = (device: SavedDevice, site: ReaderSite) => {
    const { titles, position, lowered, chapters } = keptOf(device, site)
    const read = chapters.flatMap(([ending, number, done, seen]) =>
        done || seen ? [[ending, number, done, seen]] : []
    )
    const endings = chapters.map(([ending]) => ending)
    return { titles, position, lowered, read, listedTwice: endings.length - new Set(endings).size }
}
const expected = (site: ReaderSite, order: string, more: readonly string[] = []) => {
    const chapters = [...new Set([...order].map(letter => chapterAt(site, letter)))]
    const read = [...chapters, ...site.before.filter(([ending]) => more.includes(ending))]
        .toSorted((a, b) => a[1] - b[1])
        .map(([ending, number]) => [ending, number, true, true])
    return { titles: 1, position: read.at(-1)![1], lowered: false, read, listedTwice: 0 }
}

const CASES = Object.keys(WAYS).flatMap(way => Object.keys(LISTS).map(list => [way, list] as const))

describe.each(CASES)("a half chapter and its whole one on a site %s, with %s", (way, list) => {
    it.each(ORDERS)(
        "stay two read chapters, opened in the order %s",
        async order => {
            const sites = forms.map(form => siteOf(form, "order"))
            const worker = await startWorker(ENTRY, { page: pageOf(sites) })
            listShown = false
            if (WAYS[way]!.before) for (const site of sites) await addFrom(worker, site.at(site.before[0]![0]))
            for (const [at, letter] of [...order].entries()) {
                listShown = LISTS[list]!(at, order.length)
                for (const site of sites) {
                    const url = site.at(chapterAt(site, letter)[0])
                    if (at === 0 && WAYS[way]!.after) await addFrom(worker, url)
                    else await worker.visit(url)
                }
            }
            const device = await worker.save()
            const more = (site: ReaderSite) => (WAYS[way]!.before ? [site.before[0]![0]] : [])
            const by = (look: (site: ReaderSite) => unknown) =>
                Object.fromEntries(sites.map(site => [site.form, look(site)]))
            expect(by(site => kept(device, site))).toEqual(by(site => expected(site, order, more(site))))
        },
        60_000
    )
})

// The number behind these is a title, a date, an id or the only half known, so nothing shows a second chapter.
describe("a chapter opened at two addresses", () => {
    const TWICE = [
        ["11-2-years-later", "11-the-return"],
        ["11-2024-01-11", "11-2024-02-01"],
        ["11-9815", "11-9816"],
        ["11-5-vf", "11-5-vf?from=home"],
        ["11-5-vf", "11-the-return"]
    ]
    it.each([...TWICE, ...TWICE.map(pair => pair.toReversed())])("stays one row: %s, then %s", async (...pair) => {
        const site: ReaderSite = { ...siteOf("title", "twice"), before: pair.map(ending => [ending!, 11]) }
        const worker = await startWorker(ENTRY, { page: pageOf([site]) })
        listShown = false
        for (const ending of pair) await worker.visit(site.at(ending!))
        const { chapters, position } = keptOf(await worker.save(), site)
        expect({ position, rows: chapters.map(([, ...row]) => row) }).toEqual({
            position: 11,
            rows: [[11, true, true]]
        })
    })
})

describe("two devices of one account", () => {
    const READ = { A: "HW", B: "WH" } as const
    type Device = keyof typeof READ
    // Each device opens its next chapter (a, b) or syncs (A, B).
    const TURNS = ["aabbABA", "abABabABA", "aAbBaAbBA", "bBaAaAbBAB", "baBAbaBAB", "aaABbAbBA"]
    it.each(TURNS)(
        "end with both chapters read, in the order %s",
        async turns => {
            const sites = forms.map(form => siteOf(form, "shared"))
            const account = new FakeAccount()
            const web: Web = { page: pageOf(sites), api: (url, init) => accountAnswer(account, url, init) }
            listShown = false
            const first = await startWorker(ENTRY, web)
            for (const site of sites) await first.visit(site.at(site.before[0]![0]))
            const sync = async (worker: WholeWorker) => {
                await worker.ask({ type: "account:link", token: "made-up-token" })
                await worker.ask({ type: "account:sync" })
            }
            await sync(first)
            const saved = { A: await first.save() } as Record<Device, SavedDevice>
            const second = await startWorker(ENTRY, web, undefined)
            await sync(second)
            saved.B = await second.save()

            const opened = { A: 0, B: 0 }
            let now = Math.max(saved.A.at, saved.B.at)
            for (const turn of turns) {
                const device = turn.toUpperCase() as Device
                const worker = await startWorker(ENTRY, web, { ...saved[device], at: now })
                if (turn === device) await sync(worker)
                else {
                    const letter = READ[device][opened[device]++]!
                    for (const site of sites) await worker.visit(site.at(chapterAt(site, letter)[0]))
                }
                const before = saved[device]
                saved[device] = await worker.save()
                now = saved[device].at
                for (const site of sites) {
                    const is = keptOf(saved[device], site)
                    expect(is.position, `${site.name} ${turn}`).toBeGreaterThanOrEqual(keptOf(before, site).position!)
                    expect([is.titles, is.lowered]).toEqual([1, false])
                }
            }
            for (const site of sites) {
                const right = expected(site, "HW")
                for (const device of [saved.A, saved.B]) {
                    const { read, position, listedTwice } = kept(device, site)
                    expect({ position, listedTwice }, site.name).toEqual({ position: right.position, listedTwice: 0 })
                    expect(read, site.name).toEqual(expect.arrayContaining(right.read))
                }
                const rows = [...account.live().values()].filter(row => row["title"] === site.title)
                expect(rows.map(row => row["lastReadChapterNumber"])).toEqual([right.position])
            }
        },
        60_000
    )
})
