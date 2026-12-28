import { siteOf, type Chapter, type ReaderSite } from "./chapter-sites"
import { keptOf } from "./released-library"
import type { SavedDevice } from "./whole-worker"

// Every way to write the number of a chapter (zeros in front, the sign before a half) with everything that can follow it,
// and every word and date that can stand in front of it, each on a made-up site of its own.

const ZEROS = ["", "00"]
const DECIMALS = ["-", "_", "."]
const TITLES = ["the-calm", "homecoming", "end-of-days", "last-light", "the-gate", "2-years-later"]
const ENDINGS: Record<string, (at: number) => string> = {
    nothing: () => "",
    vf: () => "-vf",
    "read-online": () => "-read-online",
    title: at => `-${TITLES[at]}`,
    file: () => ".html",
    // A half chapter can be split up again.
    part: at => (Number.isInteger(NUMBERS[at]) ? "" : "-part-1")
}
const NUMBERS = [1, 2, 3, 3.5, 4, 5]
// The month is the number of the chapter, so the day could be read as its half.
const DATED = "2024-0m-1d-chapter"
const dated = (word: string, ending: string) =>
    word.replace("0m", `0${ending.replace(/^0+/, "")[0]}`).replace("1d", `1${ending.length % 10}`)
const WORDS = ["chap", "ch", "episode", "ep", "issue"]

const shapeOf = (word: string, zeros: string, sign: number, ending: string) => ({
    word,
    name: [word, zeros && "zeros", ["dash", "underscore", "dot"][sign], ending].filter(Boolean).join("-"),
    chapters: NUMBERS.map(
        (number, at): Chapter => [zeros + String(number).replace(".", DECIMALS[sign]!) + ENDINGS[ending]!(at), number]
    ),
    // Only a label tells such a half from a title that starts with a number.
    needsLabel: DECIMALS[sign] !== "." && ending === "title"
})
export const SHAPES = [
    ...ZEROS.flatMap(zeros =>
        DECIMALS.flatMap((_, sign) => Object.keys(ENDINGS).map(ending => shapeOf("chapter", zeros, sign, ending)))
    ),
    ...WORDS.flatMap(word => ["nothing", "vf", "file"].map(ending => shapeOf(word, "", 0, ending))),
    shapeOf("ep", "", 0, "part"),
    ...["nothing", "vf", "title"].map(ending => shapeOf(DATED, "", 0, ending))
]
export type Shape = (typeof SHAPES)[number]
export const siteFor = ({ word, name, chapters }: Shape, use: string): ReaderSite => {
    const site = siteOf("plain", `${name}-${use}`)
    return {
        ...site,
        at: (ending, where) => site.at(ending, where).replace(/chapter-(?=[^/]*$)/, `${dated(word, ending)}-`),
        before: chapters,
        after: []
    }
}

export const needsLabel = (address: string) =>
    SHAPES.some(shape => shape.needsLabel && new URL(address).hostname.startsWith(`plain-${shape.name}-`))

// Every order of a few chapters.
export const ordersOf = <T>(items: readonly T[]): T[][] =>
    items.length < 2
        ? [[...items]]
        : items.flatMap((first, at) => ordersOf(items.toSpliced(at, 1)).map(rest => [first, ...rest]))

export function shuffled<T>(items: readonly T[], seed: number): T[] {
    let state = seed
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return items
        .map(item => [next(), item] as const)
        .toSorted(([a], [b]) => a - b)
        .map(([, item]) => item)
}

// The chapters a device holds as read, by site, beside those that were opened.
export const readOn = (device: SavedDevice, sites: ReaderSite[]) =>
    Object.fromEntries(
        sites.map(site => {
            const { chapters, position, titles } = keptOf(device, site)
            const read = chapters.flatMap(([ending, number, done]) => (done ? [`${number} at ${ending}`] : []))
            const twice = chapters.length - new Set(chapters.map(([, number]) => number)).size
            return [site.name, { titles, position, read, twice }]
        })
    )
export const opened = (sites: ReaderSite[], orders: Map<ReaderSite, Chapter[]>, count: number) =>
    Object.fromEntries(
        sites.map(site => {
            const read = orders
                .get(site)!
                .slice(0, count)
                .toSorted((a, b) => a[1] - b[1])
            return [
                site.name,
                { titles: 1, position: read.at(-1)![1], read: read.map(([e, n]) => `${n} at ${e}`), twice: 0 }
            ]
        })
    )

// The extension looks through all its added sites at every page, so a device with all of these is slow: each group has a
// device of its own. By the first and last shape in it.
export const groupsOf = (size: number): [string, Shape[]][] =>
    Array.from({ length: Math.ceil(SHAPES.length / size) }, (_, at) => {
        const group = SHAPES.slice(at * size, (at + 1) * size)
        return [`${group[0]!.name} to ${group.at(-1)!.name}`, group]
    })
