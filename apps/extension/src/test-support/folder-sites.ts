import { rowsOf, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// One table of the folders a site can put around the name of a series, each on made-up sites of its own, for every path
// that decides which title a chapter goes to. The reader comes to a site in the three ways of USES.

export type Series = { name: string; title: string; id: string; genre: string }
export const LANTERN: Series = { name: "lantern-keeper", title: "Lantern Keeper", id: "111", genre: "action" }
export const HARBOR: Series = { name: "iron-harbor", title: "Iron Harbor", id: "222", genre: "drama" }

type Shape = {
    // The addresses that open the page of the series, the first of them the one its chapters link to.
    pages: (series: Series) => string[]
    chapter: (series: Series, number: number) => string
    // How 0.35.3 names every series of the site, when that is not the name of the series.
    oldId?: string
    // How this version names one, when that is not its name alone. A volume is a title of its own.
    id?: (series: Series) => string
}
const inVolume = ({ name }: Series) => `${name}-volume-1`
export const SHAPES = {
    id: {
        pages: ({ id, name }) => [`/series/${id}/${name}`],
        chapter: ({ id, name }, n) => `/series/${id}/${name}/chapter-${n}`
    },
    genre: {
        pages: ({ genre, name }) => [`/comics/${genre}/${name}`],
        chapter: ({ genre, name }, n) => `/comics/${genre}/${name}/chapter-${n}`
    },
    "name-then-id": {
        pages: ({ id, name }) => [`/manga/${name}/${id}`],
        chapter: ({ id, name }, n) => `/manga/${name}/${id}/chapter-${n}`,
        id: ({ id }) => id
    },
    language: {
        pages: ({ name }) => [`/read/${name}/en`],
        chapter: ({ name }, n) => `/read/${name}/en/chapter-${n}`,
        oldId: "en"
    },
    volume: {
        pages: ({ name }) => [`/manga/${name}`, `/manga/${name}/volume-1`],
        chapter: ({ name }, n) => `/manga/${name}/volume-1/${n}`,
        oldId: "volume-1",
        id: inVolume
    },
    "volume-in-word": {
        pages: ({ name }) => [`/${name}`, `/${name}/volume-1`],
        chapter: ({ name }, n) => `/${name}/volume-1-chapter-${n}`,
        oldId: "volume-1",
        id: inVolume
    },
    issue: {
        pages: ({ name }) => [`/comics/${name}`, `/comics/${name}/issue`],
        chapter: ({ name }, n) => `/comics/${name}/issue/${n}`,
        oldId: "issue"
    }
} satisfies Record<string, Shape> as Record<string, Shape>

// Added from a chapter of the first series, read without being added, or both one after the other.
export const USES = ["added", "seen", "then-added"] as const
export type Use = (typeof USES)[number]
export type Site = { shape: string; use: Use; host: string }
export const SITES = Object.keys(SHAPES).flatMap(shape =>
    USES.map((use): Site => ({ shape, use, host: `${shape}-${use}.example` }))
)

export const idOf = (shape: string, series: Series): string => SHAPES[shape]!.id?.(series) ?? series.name
// The pages name the series alone.
export const nameOf = (shape: string, series: Series): string =>
    SHAPES[shape]!.id === inVolume ? `${series.title} Volume 1` : series.title
export const chapterOf = ({ shape, host }: Site, series: Series, number: number) =>
    `https://${host}${SHAPES[shape]!.chapter(series, number)}`
export const pageOf = ({ shape, host }: Site, series: Series) => `https://${host}${SHAPES[shape]!.pages(series)[0]}`

// Serves every site with `out` chapters of each series. A chapter page links to the page of its series, and to its
// other chapters when `listed` says so.
export function folderWeb(
    out: () => number,
    { listed = () => false, series = [LANTERN, HARBOR] }: { listed?: () => boolean; series?: Series[] } = {}
): Web["page"] {
    return address => {
        const { hostname, pathname } = new URL(address)
        const shape = SHAPES[hostname.replace(/^www\./, "").replace(/-(?:then-added|added|seen)\.example$/, "")]
        if (!shape) return undefined
        for (const one of series) {
            const numbers = Array.from({ length: out() }, (_, i) => out() - i)
            const links = numbers.map(n => ({ href: shape.chapter(one, n), text: `Chapter ${n}` }))
            if (shape.pages(one).includes(pathname)) return { title: one.title, links }
            const number = numbers.find(n => shape.chapter(one, n) === pathname)
            if (number === undefined) continue
            const up = { href: shape.pages(one)[0]!, text: one.title }
            return { title: `${one.title} Chapter ${number}`, links: [up, ...(listed() ? links : [])], reader: true }
        }
        return undefined
    }
}

export async function addFrom(worker: WholeWorker, address: string): Promise<void> {
    await worker.visit(address)
    const answer = await worker.add(address)
    if (answer["ok"] !== true) throw new Error(`${address} was not added: ${JSON.stringify(answer)}`)
}

// What the reader of the 0.35.3 library did before the update.
export async function readInFolders(worker: WholeWorker): Promise<void> {
    for (const site of SITES) {
        const open = async (series: Series, ...numbers: number[]) => {
            for (const number of numbers) await worker.visit(chapterOf(site, series, number))
        }
        if (site.use === "added") await addFrom(worker, chapterOf(site, LANTERN, 2))
        await open(LANTERN, 2, 3)
        await open(HARBOR, 2)
        if (site.use === "then-added") await addFrom(worker, chapterOf(site, LANTERN, 3))
    }
}

export type FolderTitle = { id: string; read?: number; latest?: number; chapters: string[]; title: string }
type Row = Record<string, any>

// The titles a device holds of a site, by id, with the address of each chapter marked as read.
export function titlesOn(device: SavedDevice, { host }: Site): FolderTitle[] {
    const done = new Set(rowsOf<Row>(device, "progress").flatMap(row => (row["completed"] ? [row["chapterId"]] : [])))
    const chapters = rowsOf<Row>(device, "chapters")
    return rowsOf<Row>(device, "manga")
        .filter(({ id }) => id.replace("detected:", "").startsWith(`${host}:`))
        .map(row => ({
            id: row["id"],
            title: row["title"],
            read: row["lastReadChapterNumber"],
            latest: row["latestChapterNumber"],
            chapters: chapters
                .filter(chapter => chapter["mangaId"] === row["id"] && done.has(chapter["id"]))
                .map(chapter => new URL(chapter["url"]).pathname)
                .sort()
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
}
