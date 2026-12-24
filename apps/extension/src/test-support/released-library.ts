import { FORMS, siteOf, webOf, type Chapter, type ReaderSite } from "./chapter-sites"
import { rowsOf, type SavedDevice, type WholeWorker } from "./whole-worker"

// The library kept in fixtures/released-0.35.3: which sites it follows, and how its reader came to them. The script
// that wrote it with the code of 0.35.3 and the tests that open it with this code both go by this list.

type Read = {
    site: ReaderSite
    // The address the reader opens a chapter at.
    at: (ending: string) => string
    // The chapter page the site was added from, for a series of a site that is added.
    addedOn?: string
    // Opened before the site was added, when that was not on its first read chapter.
    readBeforeAdding?: true
}

const third = (site: ReaderSite) => site.before[2]![0]
const read = (site: ReaderSite, www = false): Read => ({ site, at: ending => site.at(ending, { www }) })
const added = (site: ReaderSite, where: { www?: boolean; page?: number } = {}, ending = third(site)): Read => ({
    ...read(site, where.www),
    addedOn: site.at(ending, where)
})

const forms = Object.keys(FORMS)
const wwwSite = siteOf("plain", "on-www")
const bareSite = siteOf("plain", "on-bare")

export const LIBRARY: Read[] = [
    ...forms.map(form => added(siteOf(form, "added"))),
    ...forms.map(form => read(siteOf(form, "seen"))),
    added(siteOf("page", "added-late"), { page: 3 }),
    // Each site was added from one of its two addresses, and a second series of it is read on the other one.
    added(wwwSite, { www: true }),
    read(siteOf("plain", "beside-www", wwwSite.host)),
    added(bareSite),
    read(siteOf("plain", "beside-bare", bareSite.host), true),
    // Read on one address first, then the site was added from the other one.
    {
        ...added(siteOf("plain", "then-www"), { www: true }),
        at: siteOf("plain", "then-www").at,
        readBeforeAdding: true
    },
    {
        ...added(siteOf("plain", "then-bare")),
        at: ending => siteOf("plain", "then-bare").at(ending, { www: true }),
        readBeforeAdding: true
    }
]
export const SITES = LIBRARY.map(({ site }) => site)
// Its reader typed a number past the last chapter the site lists.
export const READ_AHEAD = "plain-added"
export const AHEAD_NUMBER = 45

export const page = (listed: (site: ReaderSite) => readonly Chapter[], onChapters?: () => boolean) =>
    webOf(SITES, listed, onChapters)

// Everything the reader of the sample did before the update.
export async function readAsBefore(worker: WholeWorker): Promise<void> {
    for (const { site, at, addedOn, readBeforeAdding } of LIBRARY) {
        const endings = site.before.slice(0, 3).map(([ending]) => ending)
        if (readBeforeAdding) for (const ending of endings) await worker.visit(at(ending))
        if (addedOn) {
            await worker.visit(addedOn)
            const answer = await worker.add(addedOn)
            if (answer["ok"] !== true) throw new Error(`${site.name} was not added: ${JSON.stringify(answer)}`)
        }
        if (!readBeforeAdding) for (const ending of endings) await worker.visit(at(ending))
    }
}

export type Kept = {
    titles: number
    position?: number | undefined
    latest?: number | undefined
    // Whether a check has read the list of its site, so a later chapter is news.
    checked: boolean
    lowered: boolean
    kept: unknown
    // Every stored chapter as [ending of its address, number, read, in the history], by number.
    chapters: [ending: string, number: number, read: boolean, inHistory: boolean][]
}
type Title = Record<string, any>
type Row = { id: string; mangaId: string; url: string; sortKey: number }
type Mark = { mangaId: string; chapterId: string; completed?: boolean }

// What a device holds of one series.
export function keptOf(device: SavedDevice, site: ReaderSite): Kept {
    const titles = rowsOf<Title>(device, "manga").filter(title => title["sourceMangaId"] === site.name)
    const ids = new Set(titles.map(title => title["id"]))
    const done = new Set(rowsOf<Mark>(device, "progress").flatMap(row => (row.completed ? [row.chapterId] : [])))
    const seen = new Set(rowsOf<Mark>(device, "historyEvents").map(event => event.chapterId))
    const endings = new Map(
        [...site.before, ...site.after].map(([ending]) => [new URL(site.at(ending)).href.split("://")[1]!, ending])
    )
    const [title = {}] = titles
    return {
        titles: titles.length,
        position: title["lastReadChapterNumber"],
        latest: title["latestChapterNumber"],
        checked: title["latestChapterNumber"] !== undefined && title["listBaselinePending"] !== true,
        lowered: title["progressResetAt"] !== undefined,
        kept: { rating: title["rating"], tags: title["categories"], notes: title["notes"], title: title["title"] },
        chapters: rowsOf<Row>(device, "chapters")
            .filter(row => ids.has(row.mangaId))
            .sort((a, b) => a.sortKey - b.sortKey || a.url.localeCompare(b.url))
            .map(({ id, url, sortKey }) => {
                const address = url
                    .split("://")[1]!
                    .replace(/^www\./, "")
                    .replace(/\/$/, "")
                const page = address.replace(/\/\d+$/, "/1")
                return [endings.get(address) ?? endings.get(page) ?? url, sortKey, done.has(id), seen.has(id)]
            })
    }
}
