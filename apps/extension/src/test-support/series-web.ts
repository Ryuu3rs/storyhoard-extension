import { rowsOf, type SavedDevice, type Web, type WebPage, type WholeWorker } from "./whole-worker"

// The pages of made-up series, each with addresses of its own. A chapter page links to the page of its series, whose
// list is the chapters that are out.
export type WebSeries = {
    title: string
    // The page of the series, and other addresses that open it.
    page: string
    also?: string[]
    chapter: (n: number) => string
    // The number a chapter is shown with, when that is not the one it has here.
    shown?: (n: number) => number
    // The numbers that are out, the first one last.
    out: number[]
    // What the page of the series lists, when that is not all of its own chapters.
    lists?: { href: string; text: string }[]
}

export const listOf = ({ chapter, out, shown = n => n }: WebSeries) =>
    out.map(n => ({ href: chapter(n), text: `Chapter ${shown(n)}` }))

export function seriesWeb(host: string, series: () => WebSeries[]): Web["page"] {
    return (url): WebPage | undefined => {
        const { hostname, pathname } = new URL(url)
        if (hostname !== host) return undefined
        for (const one of series()) {
            if (pathname === one.page || one.also?.includes(pathname)) {
                return { title: one.title, links: one.lists ?? listOf(one) }
            }
            const number = one.out.find(n => one.chapter(n) === pathname)
            if (number === undefined) continue
            const links = [{ href: one.page, text: one.title }]
            return { title: `${one.title} Chapter ${one.shown?.(number) ?? number}`, links, reader: true }
        }
        return undefined
    }
}

export const upTo = (last: number, first = 1): number[] => Array.from({ length: last - first + 1 }, (_, i) => last - i)

export async function read(worker: WholeWorker, host: string, { chapter }: WebSeries, ...numbers: number[]) {
    for (const n of numbers) await worker.visit(`https://${host}${chapter(n)}`)
}

type Row = Record<string, any>

// How far each title of a device was read, by the name in its id.
export const readTo = (device: SavedDevice): Record<string, number> =>
    Object.fromEntries(
        rowsOf<Row>(device, "manga")
            .map((row): [string, number] => [row["id"].split(":manga:")[1], row["lastReadChapterNumber"]])
            .sort(([a], [b]) => (a < b ? -1 : 1))
    )

export const addressesOf = (device: SavedDevice, name: string): string[] =>
    rowsOf<Row>(device, "chapters")
        .filter(row => row["mangaId"].endsWith(`:manga:${name}`))
        .map(row => `${new URL(row["url"]).pathname}=${row["sortKey"]}`)
        .sort()
