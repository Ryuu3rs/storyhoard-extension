import { read, seriesWeb, upTo, type WebSeries } from "./series-web"
import type { Web, WholeWorker } from "./whole-worker"

// Made-up sites where releases up to 0.35.3 named a title after the folder its chapters are in, which every series there
// can have: its season, part, language or volume, or the word "issue". By site, that folder and how a chapter is written.
const FORMS = {
    "season.example": ["season-2", "chapter-"],
    "part.example": ["part-2", "chapter-"],
    "language.example": ["en", "chapter-"],
    "volume.example": ["volume-1", ""],
    // The chapters count from 1 again in every volume.
    "again.example": ["volume-2", ""],
    "issue.example": ["issue", ""],
    // The chapter read furthest is of another series than the one the title was made for.
    "mixed.example": ["en", "chapter-"]
} as const
export type Host = keyof typeof FORMS
export const HOSTS = Object.keys(FORMS) as Host[]
export const folderOf = (host: Host): string => FORMS[host][0]

export function seriesOn(host: Host, title = "Lantern Keeper", folder = folderOf(host)): WebSeries {
    const page = `/manga/${title.toLowerCase().replace(" ", "-")}/${folder}`
    const also = folder === "issue" ? [page.slice(0, -"/issue".length)] : []
    return { title, page, also, chapter: n => `${page}/${FORMS[host][1]}${n}`, out: upTo(40) }
}
export const HARBOR = seriesOn("mixed.example", "Iron Harbor")
export const FIRST_VOLUME = seriesOn("again.example", undefined, "volume-1")

const webs = HOSTS.map(host =>
    seriesWeb(host, () => [seriesOn(host), seriesOn(host, "Iron Harbor"), HARBOR, FIRST_VOLUME])
)
export const seasonWeb: Web["page"] = address => webs.map(page => page(address)).find(Boolean)

// What the reader of seasons.json did in 0.35.3.
export async function readInSeasons(worker: WholeWorker): Promise<void> {
    for (const host of HOSTS) await read(worker, host, seriesOn(host), 2, 3)
    await read(worker, "mixed.example", HARBOR, 9)
}
