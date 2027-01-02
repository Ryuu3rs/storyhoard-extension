import { isBehindSeries, isPieceOfSeries, stripSlugHash } from "@amr/source-engine"
import { DETECTED_SOURCE_PREFIX } from "../config"
import type { Table } from "dexie"
import type { LibraryManga } from "../db/database"

// The places a title was read at before it moved (`formerIds`). A place is a series on a site, written as the id a title
// added there gets. The title's own id is among them once the reader took the title away from there.
type Placed = Pick<LibraryManga, "id" | "sourceId" | "sourceMangaId" | "formerIds">

const MAX_FORMER_IDS = 20
const PLACE = /^.+?:manga:(.+)$/

export const placeAt = (sourceId: string, seriesId: string): string => `${sourceId}:manga:${seriesId}`
// A site is the same one before and after it was added. Takes a source id or a place.
export const siteOf = (sourceId: string): string =>
    sourceId.startsWith(DETECTED_SOURCE_PREFIX) ? sourceId.slice(DETECTED_SOURCE_PREFIX.length) : sourceId
const isSamePlace = (a: string, b: string | undefined): boolean => b !== undefined && siteOf(a) === siteOf(b)
const withoutHash = (place: string): string => stripSlugHash(siteOf(place)).toLowerCase()

// A title that never moved has no list.
function newest(places: Iterable<string>): string[] | undefined {
    const list = [...new Set(places)].slice(-MAX_FORMER_IDS)
    return list.length > 0 ? list : undefined
}

// Releases up to 0.35.3 could name a title after the folder behind its series ("en", "season-2"), which other series of
// the site have too.
function namesSeries(place: string): boolean {
    const series = PLACE.exec(place)?.[1]
    return (
        series !== undefined &&
        !/:(?:pending|chapter:)/.test(place) &&
        !isBehindSeries(series) &&
        !isPieceOfSeries(series)
    )
}

function placeOf({ id, sourceId, sourceMangaId }: Placed): string | undefined {
    if (sourceMangaId) return placeAt(sourceId, sourceMangaId)
    return id.startsWith(placeAt(sourceId, "")) ? id : undefined
}

// The list of a title that has the id `id` from now on, by the rows it is made of. It lives where its new id says.
export const formerIdsUnder = (id: string, ...rows: (Placed | undefined)[]): string[] | undefined =>
    newest(
        rows
            .flatMap(row => (row ? [...(row.formerIds ?? []), row.id] : []))
            .filter(place => place !== id && namesSeries(place))
    )

// The list of `primary` with all another copy of the title knew. A copy that was read where `primary` is named after
// does not say that `primary` left that place.
export function joinedFormerIds(primary: Placed, other: Placed): string[] | undefined {
    const own = [primary, other].some(row => row.id === primary.id && row.formerIds?.includes(primary.id))
    return newest([...(formerIdsUnder(primary.id, other, primary) ?? []), ...(own ? [primary.id] : [])])
}

// The list of a title that keeps its id when the reader changes its source. The place it leaves is in it already if it
// was read there. Another series of the same site is picked because this one was wrong, so this one goes from the list.
export function formerIdsAfterChange(title: Placed, to: Partial<Placed>): string[] | undefined {
    const { id, formerIds = [] } = title
    const left = placeOf(title)
    if (left && isSamePlace(left, placeOf({ ...title, ...to }))) return newest(formerIds)
    if (isSamePlace(id, left)) return newest([...formerIds.filter(place => place !== id), id])
    const isWrongPick = to.sourceId !== undefined && siteOf(to.sourceId) === siteOf(title.sourceId)
    return newest(isWrongPick ? formerIds.filter(place => !isSamePlace(place, left)) : formerIds)
}

// Whether the title was read at a place that is another series than the one it lives at. There a visit is reading only.
export function hasLeft(title: Placed, place: string): boolean {
    const isListed = title.formerIds?.some(former => isSamePlace(former, place)) ?? false
    return isListed && !isSamePlace(place, placeOf(title))
}

// The list once a source change is undone: `before` is the title as it was before that change.
export const formerIdsAfterUndo = (title: Placed, before: Placed): string[] | undefined =>
    newest([
        ...(before.formerIds ?? []),
        ...(title.formerIds ?? []).filter(place => place !== title.id && !isSamePlace(place, placeOf(title)))
    ])

// All places of a title that is removed, with the one it lived at when it was read there. A series that was only picked for
// it can be a mistake, and removing the title is one way to put that right. Undefined for one that never had another place
// than the one it is named after.
export function placesWhenRemoved(title: Placed & Pick<LibraryManga, "lastReadChapterUrl">): string[] | undefined {
    const { sourceId, lastReadChapterUrl: url, formerIds = [] } = title
    const home = placeOf(title)
    const isReadAtHome = home && namesSeries(home) && url && isPageOf(home, { sourceId, url })
    const places = [...formerIds, ...(isReadAtHome ? [home] : [])]
    return places.some(place => !isSamePlace(place, title.id)) ? newest(places) : undefined
}

// Which removed titles one that is new here can be, out of the places each was at (`held`, by the id it had). The first
// list with any says it: the one with its id, those that were where it is, then the same without the hash an added site
// puts behind a series, which can have changed since.
export function removedTitlesLike(held: ReadonlyMap<string, readonly string[]>): (title: Placed) => string[][] {
    const [at, alike] = [new Map<string, Set<string>>(), new Map<string, Set<string>>()]
    const add = (to: typeof at, place: string, id: string) => to.set(place, (to.get(place) ?? new Set()).add(id))
    for (const [id, places] of held)
        for (const place of [id, ...places]) {
            add(at, siteOf(place), id)
            add(alike, withoutHash(place), id)
        }
    return title => {
        const home = placeOf(title)
        if (held.has(title.id)) return [[title.id]]
        if (!home) return []
        const isAdded = !home.startsWith(DETECTED_SOURCE_PREFIX)
        return [at.get(siteOf(home)), isAdded ? alike.get(withoutHash(home)) : undefined].flatMap(ids =>
            ids ? [[...ids]] : []
        )
    }
}

// Every place of a title, also the one it is named after.
export const allPlacesOf = (title: Placed): string[] =>
    [title.id, placeOf(title) ?? title.id, ...(title.formerIds ?? [])].map(siteOf)

// The list of a title that is the removed one `id`: what it has, and the places of that one that no other title has.
export function formerIdsWhenBack(
    title: Placed,
    id: string,
    places: readonly string[],
    isTaken: (place: string) => boolean
): string[] | undefined {
    const back = [...(title.id === id ? [] : [id]), ...places].filter(
        place => namesSeries(place) && !isSamePlace(place, placeOf(title)) && !isTaken(siteOf(place))
    )
    return newest([...back, ...(title.formerIds ?? [])])
}

// The list with a place that is a new name of one the title was read at.
export const withFormerId = ({ formerIds = [] }: Placed, place: string): string[] | undefined =>
    newest([...formerIds, place])

// The list of a title that is read where it lives, on a page of the source `sourceId`. Undefined when nothing is new. A
// hash the site gives its series now takes the place of the one before.
export function formerIdsReadAt(
    title: Placed,
    sourceId: string,
    normalizeSlug = (slug: string) => slug
): string[] | undefined {
    const { id, sourceMangaId, formerIds = [] } = title
    if (!sourceMangaId || siteOf(sourceId) !== siteOf(title.sourceId)) return undefined
    const here = placeAt(sourceId, sourceMangaId)
    if (isSamePlace(here, id) || formerIds.some(place => isSamePlace(place, here)) || !namesSeries(here))
        return undefined
    const site = placeAt(siteOf(sourceId), "")
    const base = normalizeSlug(sourceMangaId)
    const isOlderHash = (place: string) =>
        place !== id && siteOf(place).startsWith(site) && normalizeSlug(siteOf(place).slice(site.length)) === base
    return newest([...formerIds.filter(place => !isOlderHash(place)), here])
}

// Where the account last said the title is, and the place in the list that is there only because the account said so.
export type AccountPlaces = { accountPlace?: string; listedPlace?: string }

const isPageOf = (place: string, { sourceId, url }: { sourceId: string; url: string }): boolean => {
    const site = placeAt(siteOf(sourceId), "")
    if (!siteOf(place).startsWith(site)) return false
    const series = siteOf(place).slice(site.length)
    return url
        .split(/[/?&=#]/)
        .some(part => part.startsWith(series) && /^(?:$|-(?:[a-z]+[-_]?)?\d)/i.test(part.slice(series.length)))
}

// The list of a title whose account names `accountPlace`, and what sync notes of it. Another device may have moved the
// title there: it stays where it is read here, and its pages there are its own too. A place that device picked by mistake
// goes again once the account names another one, unless it was read there (`chapters`) on this device as well.
export function formerIdsFromAccount(
    title: Placed,
    accountPlace: string | undefined,
    was: AccountPlaces & { outdated?: unknown } = {},
    chapters: readonly { sourceId: string; url: string }[] = []
): AccountPlaces & { formerIds: string[] | undefined } {
    let { formerIds } = title
    let { listedPlace } = was
    const noted = () => ({ formerIds, ...(listedPlace ? { listedPlace } : {}) })
    if (!accountPlace) return { ...noted(), ...(was.accountPlace ? { accountPlace: was.accountPlace } : {}) }
    if (listedPlace && accountPlace !== was.accountPlace && !isSamePlace(listedPlace, accountPlace)) {
        const mistake = listedPlace
        if (!chapters.some(chapter => isPageOf(mistake, chapter)))
            formerIds = newest((formerIds ?? []).filter(place => !isSamePlace(place, mistake)))
        listedPlace = undefined
    }
    const home = placeOf(title)
    const isListed = formerIds?.some(place => isSamePlace(place, accountPlace)) ?? false
    // One the account named before was sent from here, and can be a mistake that is put right here since.
    const isNews = accountPlace !== was.accountPlace || was.outdated !== undefined
    if (
        isNews &&
        !isListed &&
        namesSeries(accountPlace) &&
        (!home || withoutHash(home) !== withoutHash(accountPlace))
    ) {
        const isOwn = isSamePlace(accountPlace, title.id)
        formerIds = newest([...(formerIds ?? []), isOwn ? title.id : accountPlace])
        if (!isOwn) listedPlace = accountPlace
    }
    return { ...noted(), accountPlace }
}

// Whether a page is one of a series the title was joined with or moved from, and not of the one it is at.
export function isPageItLeft(title: Placed, page: { sourceId: string; url: string }): boolean {
    const home = placeOf(title)
    return !!home && !isPageOf(home, page) && !!title.formerIds?.some(place => isPageOf(place, page))
}

const placeOfChapter = (chapterId: string): string =>
    /^(.+?):ext:/.exec(chapterId)?.[1] ?? chapterId.replace(/^(.+?):chapter:(.+):[^:]+$/, "$1:manga:$2")

type Reading = { mangaId: string; chapterId: string }
const ROWS_PER_TITLE = 10
const ROWS_AT_ONCE = 1000

// What was read at places where no title is, out of tables with an index on `chapterId`. A table that holds many rows for
// every title is asked for one row of each series, and for the others of the few series that count. A place that one
// table shows a title was read at is not looked up in the next.
export async function readingElsewhere(
    tables: readonly Pick<Table<Reading>, "count" | "toArray" | "where">[],
    titles: readonly Placed[]
): Promise<Reading[]> {
    const ids = new Set(titles.map(title => title.id))
    const known = new Set([...ids, ...titles.flatMap(title => placeOf(title) ?? [])])
    const elsewhere: Reading[] = []
    for (const table of tables) {
        if ((await table.count()) <= ROWS_PER_TITLE * titles.length) {
            elsewhere.push(...(await table.toArray()))
            continue
        }
        for (let after = ""; ; ) {
            const id: unknown = (await table.where("chapterId").above(after).first())?.chapterId
            if (typeof id !== "string") break
            const series = /^.+?:ext:/.exec(id)?.[0] ?? /^.+:/.exec(id)?.[0] ?? id
            const place = placeOfChapter(id)
            // The chapters of a site that numbers them all alike name no series, and can stand before some that do.
            if (place === id) {
                const next = (await table.where("chapterId").above(after).limit(ROWS_AT_ONCE).toArray()).filter(
                    row => typeof row.chapterId === "string"
                )
                elsewhere.push(...next.filter(row => namesSeries(placeOfChapter(row.chapterId))))
                after = next.at(-1)!.chapterId
                continue
            }
            if (!known.has(place) && namesSeries(place)) {
                const rows = await table.where("chapterId").startsWith(series).toArray()
                elsewhere.push(...rows)
                if (rows.some(row => ids.has(row.mangaId))) known.add(place)
            }
            after = series + "\uffff" > id ? series + "\uffff" : id
        }
    }
    return elsewhere
}
// Version 0.35.3 kept no list, but what was read elsewhere still has the ids of the site it was read on. The titles of
// `titles` that have such a place, with it. On the site a title is on, another series can be one filed there by mistake.
export function withPlacesRead<T extends Placed>(
    titles: readonly T[],
    reading: Iterable<{ mangaId: string; chapterId: string }>
): T[] {
    const places = new Map<string, Set<string>>()
    for (const { mangaId, chapterId } of reading) {
        if (typeof chapterId !== "string") continue
        const read = places.get(mangaId) ?? new Set()
        places.set(mangaId, read.add(placeOfChapter(chapterId)))
    }
    return titles.flatMap(title => {
        const site = placeAt(siteOf(title.sourceId ?? ""), "")
        const known = Array.isArray(title.formerIds) ? title.formerIds : []
        const read = [...(places.get(title.id) ?? [])].filter(
            place =>
                place !== title.id && !known.includes(place) && !siteOf(place).startsWith(site) && namesSeries(place)
        )
        return read.length > 0 ? [{ ...title, formerIds: newest([...known, ...read]) }] : []
    })
}
