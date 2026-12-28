import { describe, expect, it } from "vitest"
import { FORMS, siteOf, webOf, type ReaderSite } from "./chapter-sites"
import { keptOf } from "./released-library"
import { startWorker, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// A half chapter and the whole one before it are two chapters whichever is opened first, on every form of address: each
// keeps its row, its read mark and its place in the history, and the position is the furthest one. Some addresses
// ("chapter-11-5-vf") only show that they name a half beside another one, so the first of the two is stored before that
// is known. A new form in FORMS that has a half chapter is tried here by itself.

export const ENTRY = () => import("../../entrypoints/background")
const wholeOf = (site: ReaderSite, half: number) => site.before.find(([, number]) => number === Math.trunc(half))
export const halfOf = (site: ReaderSite) => site.before.find(([, n]) => !Number.isInteger(n) && wholeOf(site, n))
export const forms = Object.keys(FORMS).filter(form => halfOf(siteOf(form, "any")))

// H is the half chapter, W the whole one before it, N the one after both and F the first one. With F and N the half is
// known without its whole one.
const ORDERS = ["HW", "WH", "HNW", "NHW", "HWH", "FHN", "HFN", "HNF", "NHF"]
export const chapterAt = (site: ReaderSite, letter: string) => {
    const half = halfOf(site)!
    if (letter === "H") return half
    if (letter === "F") return site.before[0]!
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
export const addFrom = async (worker: WholeWorker, url: string) => {
    await worker.visit(url)
    expect(await worker.add(url), url).toMatchObject({ ok: true })
}

// Whether the page of a chapter shows the list of them all.
export const shown = { list: false }
// Lists with whole addresses, as a page gives them, without the links to `unlisted`.
export const absolute =
    (page: Web["page"], unlisted: string[] = []): Web["page"] =>
    address => {
        const found = page(address)
        if (!found) return undefined
        const links = found.links.filter(link => !unlisted.includes(link.href))
        return { ...found, links: links.map(link => ({ ...link, href: new URL(link.href, address).href })) }
    }
export const pageOf = (sites: ReaderSite[]): Web["page"] => {
    const seriesPage = webOf(sites, site => site.before.slice(0, 1))
    const chapterPage = webOf(
        sites,
        site => site.before,
        () => shown.list
    )
    return absolute(address => {
        const isSeries = sites.some(site => site.seriesUrl === address.replace(/\/$/, ""))
        return (isSeries ? seriesPage : chapterPage)(address)
    })
}

export const kept = (device: SavedDevice, site: ReaderSite) => {
    const { titles, position, lowered, chapters } = keptOf(device, site)
    const read = chapters.flatMap(([ending, number, done, seen]) =>
        done || seen ? [[ending, number, done, seen]] : []
    )
    const endings = chapters.map(([ending]) => ending)
    return { titles, position, lowered, read, listedTwice: endings.length - new Set(endings).size }
}
export const expected = (site: ReaderSite, order: string, more: readonly string[] = []) => {
    const chapters = [...new Set([...order].map(letter => chapterAt(site, letter)))]
    const read = [...new Set([...chapters, ...site.before.filter(([ending]) => more.includes(ending))])]
        .toSorted((a, b) => a[1] - b[1])
        .map(([ending, number]) => [ending, number, true, true])
    return { titles: 1, position: read.at(-1)![1], lowered: false, read, listedTwice: 0 }
}

// These take long, so each of the half-and-whole-order.*.test.ts files runs them for the ways it names.
export function testsEveryOrder(ways: string[]): void {
    const CASES = ways.flatMap(way => Object.keys(LISTS).map(list => [way, list] as const))

    describe.each(CASES)("a half chapter and its whole one on a site %s, with %s", (way, list) => {
        it.each(ORDERS)(
            "stay two read chapters, opened in the order %s",
            async order => {
                const sites = forms.map(form => siteOf(form, "order"))
                const worker = await startWorker(ENTRY, { page: pageOf(sites) })
                shown.list = false
                if (WAYS[way]!.before) for (const site of sites) await addFrom(worker, site.at(site.before[0]![0]))
                for (const [at, letter] of [...order].entries()) {
                    shown.list = LISTS[list]!(at, order.length)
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
}
