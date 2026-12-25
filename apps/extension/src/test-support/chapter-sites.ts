import type { Web } from "./whole-worker"

// One table of the forms a chapter address takes, each on a made-up site of its own, for every path that stores
// chapters: the update from 0.35.3, a visit, the list on a page, a check, a refresh, a sync and a restore. A new form
// gets a row here and is then tried on all of them.

// What follows the chapter word in the address, and the number a reader would call it.
export type Chapter = readonly [ending: string, number: number]
type Form = {
    path?: (series: string, ending: string) => string
    // Listed when the site is added, oldest first. The first three are read.
    before: Chapter[]
    // Out later, oldest first.
    after: Chapter[]
}

const inFolder = (series: string, ending: string) => `/manga/${series}/chapter-${ending}`
const wholes = (ending: (number: number) => string, ...numbers: number[]) =>
    numbers.map((number): Chapter => [ending(number), number])
const withHalves = (ending = "", zeros = ""): Pick<Form, "before" | "after"> => ({
    before: [
        [`${zeros}10${ending}`, 10],
        [`${zeros}11${ending}`, 11],
        [`${zeros}11-5${ending}`, 11.5],
        [`${zeros}12${ending}`, 12]
    ],
    after: [
        [`${zeros}12-5${ending}`, 12.5],
        [`${zeros}13${ending}`, 13]
    ]
})
const written = (ending: (number: number) => string) => ({
    before: wholes(ending, 10, 11, 12, 13),
    after: wholes(ending, 14, 15)
})

export const FORMS = {
    plain: withHalves(),
    dot: {
        before: [...wholes(String, 10, 11), ["11.5", 11.5], ["12", 12]],
        after: [
            ["12.5", 12.5],
            ["13", 13]
        ]
    },
    ending: withHalves("-vf"),
    "ending-in-words": withHalves("-read-online"),
    id: written(n => `${n}-98${n}5`),
    date: written(n => `${n}-2024-01-${n}`),
    title: {
        before: [
            ["10-the-calm", 10],
            ["11-2-years-later", 11],
            ["12-the-storm", 12],
            ["13-home", 13]
        ],
        after: [
            ["14-3-wishes", 14],
            ["15-the-long-night", 15]
        ]
    },
    part: {
        before: [
            ["10", 10],
            ["11-part-1", 11.1],
            ["11-part-2", 11.2],
            ["12", 12]
        ],
        after: [
            ["13-part-1", 13.1],
            ["13-part-2", 13.2]
        ]
    },
    "part-of-a-title": {
        before: [
            ["11-home", 11],
            ["12-the-calm", 12],
            ["13-1-the-gate", 13.1]
        ],
        after: [
            ["13-2-the-gate", 13.2],
            ["13-3-the-gate", 13.3]
        ]
    },
    file: { ...withHalves(), path: (series, ending) => `${inFolder(series, ending)}.html` },
    page: { ...withHalves(), path: (series, ending) => `${inFolder(series, ending)}/1` },
    query: { ...withHalves(), path: (series, ending) => `${inFolder(series, ending)}?style=list` },
    episode: { ...withHalves(), path: (series, ending) => `/webtoon/${series}/episode_${ending}` },
    "word-as-folder": { ...withHalves(), path: (series, ending) => `/manga/${series}/chapter/${ending}` },
    "only-a-number": { ...withHalves(), path: (series, ending) => `/manga/${series}/${ending}` },
    flat: { ...withHalves(), path: (series, ending) => `/${series}-chapter-${ending}` },
    "flat-ending": { ...withHalves("-vf"), path: (series, ending) => `/${series}-chapter-${ending}` },
    "plain-then-all": {
        before: wholes(String, 10, 11, 12, 13),
        after: [
            ["14-the-storm", 14],
            ["15-part-1", 15.1],
            ["15-part-2", 15.2],
            ["16-5", 16.5],
            ["17-2-years-later", 17]
        ]
    },
    "title-then-plain": {
        before: [
            ["10", 10],
            ["11", 11],
            ["12-the-storm", 12],
            ["13", 13]
        ],
        after: [
            ["13-5", 13.5],
            ["14", 14]
        ]
    },
    padded: withHalves("", "0"),
    "padded-ending": withHalves("-vf", "0")
} satisfies Record<string, Form> as Record<string, Form>

export type ReaderSite = {
    name: string
    form: string
    host: string
    title: string
    before: Chapter[]
    after: Chapter[]
    seriesUrl: string
    // The address of a chapter, on the bare host or its www twin, at its first page or a later one.
    at: (ending: string, where?: { www?: boolean; page?: number }) => string
}

// A site of one form, with a series only it has. Two series share a site when they share `host`.
export function siteOf(form: string, use: string, host = `${form}-${use}.example`): ReaderSite {
    const { path = inFolder, before, after } = FORMS[form]!
    const series = `${form}-${use}`
    const chapter = path(series, "0")
    const folder = chapter.includes(`/${series}/`) ? chapter.slice(0, chapter.indexOf(series)) : "/"
    return {
        name: series,
        form,
        host,
        before,
        after,
        title: series.replace(/(^|-)([a-z])/g, (_, dash, letter) => (dash ? " " : "") + letter.toUpperCase()),
        seriesUrl: `https://${host}${folder}${series}`,
        at: (ending, { www = false, page } = {}) => {
            const first = path(series, ending)
            const at = page === undefined ? first : `${first.replace(/\/1$/, "")}/${page}`
            return `https://${www ? "www." : ""}${host}${at}`
        }
    }
}

const pathOf = (address: string) => {
    const { pathname, search } = new URL(address)
    return pathname.replace(/\/$/, "") + search
}

// Serves the series page and the chapters of every site, on both addresses. `listed` says what is out now;
// `listOnChapters` puts the chapter list on every chapter page too.
export function webOf(
    sites: ReaderSite[],
    listed: (site: ReaderSite) => readonly Chapter[],
    listOnChapters: () => boolean = () => false
): Web["page"] {
    return address => {
        const host = new URL(address).hostname.replace(/^www\./, "")
        const path = pathOf(address)
        for (const site of sites.filter(site => site.host === host)) {
            const chapters = listed(site)
            // Newest first, as sites list them.
            const links = chapters
                .map(([ending, number]) => ({ href: pathOf(site.at(ending)), text: `Chapter ${number}` }))
                .reverse()
            if (path === pathOf(site.seriesUrl)) return { title: site.title, links }
            const shown = chapters.find(([ending]) => {
                const first = pathOf(site.at(ending))
                const base = first.replace(/\/1$/, "")
                return path === first || (path.startsWith(`${base}/`) && /^\d+$/.test(path.slice(base.length + 1)))
            })
            if (shown)
                return {
                    title: `${site.title} Chapter ${Math.floor(shown[1])}`,
                    links: listOnChapters() ? links : [],
                    reader: true
                }
        }
        return undefined
    }
}
