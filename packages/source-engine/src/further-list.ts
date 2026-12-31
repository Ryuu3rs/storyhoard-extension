import { latestNumberedChapter } from "@amr/source-sdk"

// Where the rest of a chapter list is when a page links only a part of it: in the page's own data, or at one address the
// page names. Both are read from text the site wrote, so every pass over it is linear and capped.

const MAX_ADDRESSES = 5000

// The furthest a chapter found this way may be past the ones already known. Data holds other numbers too.
const MAX_STEP = 50
// The same when nothing is known yet: a longer list than this is never kept, so a number past it is an id.
const MAX_FIRST_STEP = 5000
// How far apart two chapters of a whole list may be.
const MAX_GAP = 3

// A page's text with the ways a script or an attribute writes a slash or a quote undone.
export function plainData(html: string): string {
    return html
        .replace(/\\{1,8}(?:\/|u002f)|&#x2f;/gi, "/")
        .replace(/\\{1,8}(?=["'])|&(?=quot;|#34;|#x27;|#39;)/gi, "")
        .replace(/(?:quot|#34|#x27|#39);/gi, '"')
}

const LIST_WORDS = /^(?:(?:ajax|api|full|all|more|load|get|list|chapters?|episodes?|html|json|v?\d+)(?:[-_.]|$))+$/i
const A_CHAPTER = /^(?:chapter|episode)s?[-_.]?\d/i
const ONLY_READS = /^\?(?:(?:page|paged|p|limit|\w*id)=\d+(?:&|$))+$/i

const bare = (path: string): string => path.replace(/\/$/, "")

// The number of a page of a list, from its address.
export const pageNumberOf = ({ search, pathname }: URL): number | undefined =>
    Number(/[?&](?:page|paged|p)=(\d+)/i.exec(search)?.[1] ?? /\/page\/(\d+)\/?$/.exec(pathname)?.[1]) || undefined

// The one address a page names for its whole list. Every part of it is the series' own or a list word, so nothing that
// changes something on the site is asked for. One in the series' own folder goes first, one elsewhere counts only when
// it is the only one, and the last page of the series itself comes last.
export function namedList(html: string, pageUrl: URL, target: (raw: string) => URL | undefined): URL | undefined {
    const own = new Set(pageUrl.pathname.split("/"))
    const folder = `${bare(pageUrl.pathname)}/`
    const elsewhere = new Map<string, URL>()
    let last: { url: URL; page: number } | undefined
    let looked = 0
    for (const [, raw = ""] of plainData(html).matchAll(/["'(]([^"'()<>\s]{2,300})(?=["')])/g)) {
        if (!/^(?:https?:\/\/|\/|\?)/.test(raw) || !/chapter|episode|page|[?&]p=/i.test(raw)) continue
        if (++looked > MAX_ADDRESSES) break
        const url = target(raw)
        if (!url || (url.search && !ONLY_READS.test(url.search))) continue
        const page = pageNumberOf(url)
        if (page) {
            const isOwn = bare(url.pathname.replace(/\/page\/\d+\/?$/, "")) === bare(pageUrl.pathname)
            if (isOwn && page > (last?.page ?? 1)) last = { url, page }
            continue
        }
        const rest = url.pathname.split("/").filter(part => !own.has(part))
        const isList = rest.length > 0 && rest.every(part => LIST_WORDS.test(part) && !A_CHAPTER.test(part))
        if (!isList || !/chapter|episode/i.test(rest.join("/"))) continue
        if (url.pathname.startsWith(folder)) return url
        elsewhere.set(url.href, url)
    }
    return elsewhere.size === 1 ? [...elsewhere.values()][0] : last?.url
}

// Whether chapters that no link names look like a whole list, and not like a few named by the way: the first and the
// newest on a button, or the last three.
export function isWholeList(list: readonly { sortKey: number }[]): boolean {
    const numbers = list
        .map(({ sortKey }) => sortKey)
        .filter(Number.isFinite)
        .sort((a, b) => a - b)
    return (
        numbers.length > 1 && numbers.every((number, i) => number - (numbers[i - 1] ?? -1) <= (i === 0 ? 2 : MAX_GAP))
    )
}

// Whether a page's links to chapters are only a few named by the way, with chapters missing between them: the first and the
// newest on a button.
export function isNamedByTheWay(list: readonly { sortKey: number }[]): boolean {
    const numbers = list
        .map(({ sortKey }) => sortKey)
        .filter(Number.isFinite)
        .sort((a, b) => a - b)
    return numbers.length <= 3 && numbers.some((number, i) => i > 0 && number - numbers[i - 1]! > 1)
}

export function highestOf(list: readonly { sortKey: number }[], known?: number): number {
    return latestNumberedChapter(list, known)?.sortKey ?? -1
}

// Without the chapters that lie further past everything known and listed than a list goes from one chapter to the next.
export function withoutStrays<T extends { sortKey: number }>(list: readonly T[], known: number): T[] {
    const numbers = list.map(({ sortKey }) => sortKey).sort((a, b) => a - b)
    const step = known < 0 ? MAX_FIRST_STEP : MAX_STEP
    let end = known < 0 ? (numbers[0] ?? 0) : known
    for (const number of numbers) if (number > end && number - end <= step) end = number
    return list.filter(({ sortKey }) => sortKey <= end)
}
