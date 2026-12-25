// A reader page the user has not followed, recognised from the shape of its own address. Nothing here
// is stored, registered or fetched: it is a pure matcher derived from one chapter URL, used to check
// that the chapter links the user's own page shows belong to the same site and the same title. It is
// what lets passive tracking work on a site that has no registered source.

import {
    addressNumberText,
    chapterOfPage,
    deriveChapterShape,
    isBehindSeries,
    isLanguageFolder,
    isNamedLikeAFolder,
    isNonReaderHost,
    isPieceOfSeries,
    readChapterAddress,
    showsLaterPage,
    type CaptureSignals
} from "@amr/source-engine"
import type { SourcePageMatch } from "@amr/source-sdk"
import { detectedSourceIdFor, siteIdForHost } from "../../core/chapter-urls"
import { DETECTED_SOURCE_PREFIX } from "../../core/config"
import { db, type LibraryManga } from "../../core/db/database"
import type { SeriesAddress } from "../../core/repositories/chapters"
import { isAddableUrl, isPublicSuffixHost } from "./source-scope"

// Rows tracked on a detected site are filed under this namespace. The namespace is what keeps them
// tracking-only: no source is ever registered under it, so nothing fetches for it in the background.
export { DETECTED_SOURCE_PREFIX, detectedSourceIdFor, siteIdForHost }

// Longest path the matcher will test, the page's own address included. Both come from the page, so they are
// length-bounded first.
const MAX_PATH_LENGTH = 2048

export type DetectedPage = {
    // "detected:<host without www>", the id this site's tracked titles are filed under.
    sourceId: string
    // The series slug read from the chapter URL.
    sourceMangaId: string
    // The series page address, built from the URL shape as releases up to 0.35.3 write it.
    mangaUrl: string
    // The page's own origin and its www/apex twin, as host patterns.
    allowedOrigins: string[]
    match: (url: URL) => SourcePageMatch
    // The series slug a chapter URL belongs to, or undefined when it is not a chapter of this shape.
    ownerOf: (url: URL) => string | undefined
    // False when the chapter segment is an internal id, so the number can only come from the page text.
    numberFromUrl: boolean
    // The chapter number the address spells out, read by the same matcher that recognised it as a chapter.
    // Undefined for an internal id or an address that is not a chapter of this shape.
    numberOf: (url: URL) => number | undefined
}

export function isDetectedSourceId(sourceId: string): boolean {
    return sourceId.startsWith(DETECTED_SOURCE_PREFIX)
}

function twinHost(host: string): string {
    return host.startsWith("www.") ? host.slice(4) : `www.${host}`
}

// Derive the matcher from a chapter URL. Undefined when the page is not one the extension may observe
// (not a public https site, one of the extension's own or already-supported hosts, a known non-reader
// site) or when the address does not look like "<prefix>/<series>/<chapter>". deriveChapterShape also
// refuses paths under wiki, news, podcast, forum and similar segments. `firstPage`: see chapterShownAt.
export function detectedPageFor(rawUrl: string, firstPage?: string): DetectedPage | undefined {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return undefined
    }
    if (!isAddableUrl(url) || isNonReaderHost(url.toString())) return undefined
    if (url.pathname.length > MAX_PATH_LENGTH) return undefined
    const shape = deriveChapterShape(firstPage ?? url.pathname, firstPage !== undefined)
    if (!shape) return undefined

    const host = url.hostname.toLowerCase()
    // A registry or shared-hosting suffix is not one site: grouping titles under it would pool every tenant.
    if (isPublicSuffixHost(host) || isPublicSuffixHost(host.replace(/^www\./, ""))) return undefined
    const hosts = new Set([host, twinHost(host)])
    const allowedOrigins = [...hosts].map(h => `https://${h}/*`)
    const mangaPath = new RegExp(shape.mangaMatch)
    const ownOrigin = (candidate: URL): boolean =>
        candidate.protocol === "https:" && candidate.port === "" && hosts.has(candidate.hostname)

    const ownerOf = (candidate: URL): string | undefined => {
        if (!ownOrigin(candidate) || candidate.pathname.length > MAX_PATH_LENGTH) return undefined
        const slug = readChapterAddress(shape.chapterMatch, candidate.pathname)?.[1]
        return slug && nameIn(shape.folders, slug)
    }
    const numberOf = (candidate: URL): number | undefined => {
        if (!ownOrigin(candidate) || candidate.pathname.length > MAX_PATH_LENGTH || shape.opaqueId) return undefined
        const text = addressNumberText(shape.chapterMatch, candidate.pathname, true)
        const value = text === undefined ? undefined : Number(text)
        return value !== undefined && Number.isFinite(value) ? value : undefined
    }
    const mangaUrl = new URL(shape.writtenSeries, url.origin).toString()

    return {
        sourceId: detectedSourceIdFor(host),
        sourceMangaId: nameIn(shape.folders, shape.slug),
        mangaUrl,
        allowedOrigins,
        match: candidate => {
            if (!ownOrigin(candidate) || candidate.pathname.length > MAX_PATH_LENGTH) return "none"
            if (readChapterAddress(shape.chapterMatch, candidate.pathname)) return "chapter"
            return mangaPath.test(candidate.pathname) ? "manga" : "none"
        },
        ownerOf,
        numberOf,
        numberFromUrl: !shape.opaqueId
    }
}

const pathOf = (address: string): string => new URL(address).pathname.replace(/\/+$/, "")

// The id of a volume, season or part that is a title of its own, with its series in it ("lantern-keeper-season-2"), as
// every series can have one of that number. Undefined for the folders of anything else.
export function pieceNameOf(folders: readonly string[]): string | undefined {
    const piece = folders.at(-1) ?? ""
    if (!isPieceOfSeries(piece) || isLanguageFolder(piece)) return undefined
    const series = folders.slice(0, -1).findLast(folder => !isBehindSeries(folder))
    return series && !isNamedLikeAFolder(series) ? `${series}-${piece}` : undefined
}
const nameIn = (folders: readonly string[], slug: string): string => pieceNameOf([...folders, slug]) ?? slug

const segmentsOf = (address: string): string[] => pathOf(address).split("/").filter(Boolean)

// Whether a title is only a volume, season or part of its series.
export const isOwnPiece = (title: { sourceMangaId?: string | undefined; mangaUrl?: string | undefined }): boolean =>
    title.sourceMangaId !== undefined &&
    URL.canParse(title.mangaUrl ?? "") &&
    pieceNameOf(segmentsOf(title.mangaUrl!)) === title.sourceMangaId

export type ShownChapter = { url: string; firstPage?: string }

// The chapter a page shows. An address that ends in two numbers can be a page of the chapter or a chapter of a series or
// volume that has a number as its name: what the page says tells which, or else the library. Undefined when neither does,
// so no series is filed under the number of a chapter. `firstPage` is set for a page: the path to draft its site from.
export async function chapterShownAt(
    rawUrl: string,
    readPage: () => Promise<CaptureSignals | undefined> = async () => undefined
): Promise<ShownChapter | undefined> {
    const url = new URL(rawUrl)
    const path = url.pathname.replace(/\/+$/, "")
    const read = chapterOfPage(path)
    if (!read) return { url: rawUrl }
    const ids = [detectedSourceIdFor(url.hostname), siteIdForHost(url.hostname)]
    const titles = await db.manga.where("sourceId").anyOf(ids).toArray()
    const holds = (series: string) =>
        titles.some(({ mangaUrl = "" }) => URL.canParse(mangaUrl) && pathOf(mangaUrl) === series)
    // Behind a language both are of one series, and the chapters the library has of it tell which.
    const isOneSeries = read.folder !== read.series
    const front = `${url.origin}${read.folder}/`
    const rows = isOneSeries ? await db.chapters.where("url").startsWith(front).toArray() : []
    const isNumberedAt = (at: 0 | 1) =>
        rows.some(({ url: address, sortKey }) => {
            const numbers = address.slice(front.length).split("/").filter(Boolean).map(Number)
            return numbers[at] === sortKey && numbers[1 - at] !== sortKey
        })
    const isSeries = isOneSeries ? isNumberedAt(0) : holds(read.series)
    const isNumbered = isOneSeries ? isNumberedAt(1) : holds(read.chapter)
    // Releases up to 0.35.3 made a title of a chapter read from its second page on, so holding both says nothing.
    const page = isSeries && !isNumbered ? undefined : await readPage()
    const isPage =
        (page && new URL(page.url).pathname === url.pathname ? showsLaterPage(page) : undefined) ??
        (isSeries || (isNumbered ? false : undefined))
    if (isPage === undefined) return undefined
    if (!isPage) return { url: rawUrl }
    // Without a page it is the chapter on any site, unless the site writes the first one too.
    if (!/\/0*1$/.test(path)) url.pathname = read.chapter
    return { url: url.toString(), firstPage: `${read.chapter}/1` }
}

// The folders and name of the series an address is in, whatever volume or language stands behind the name.
const seriesOf = (address: string): string | undefined => seriesOfChapter(`${pathOf(address)}/chapter-1`)
function seriesOfChapter(path: string): string | undefined {
    const shape = deriveChapterShape(path)
    return shape && [...shape.folders, shape.slug].join("/")
}

type ReadTitle = Pick<LibraryManga, "mangaUrl" | "lastReadChapterUrl">
const seriesReadIn = (last?: string | null): string | undefined =>
    URL.canParse(last ?? "") ? seriesOfChapter(pathOf(last!)) : undefined
// Whether the number of a title is that of another series, which releases up to 0.35.3 could file in it.
function isReadElsewhere({ mangaUrl, lastReadChapterUrl }: ReadTitle): boolean {
    const read = seriesReadIn(lastReadChapterUrl)
    return read !== undefined && read !== seriesOf(mangaUrl!)
}

// Whether a title of a site that is not added is named by its series and not, as releases up to 0.35.3 did, by the last
// folder of its address: the volume, season, part or language behind the series.
export function isNamedAnew({ sourceId, sourceMangaId = "", mangaUrl = "" }: LibraryManga): boolean {
    if (!isDetectedSourceId(sourceId) || !URL.canParse(mangaUrl)) return false
    return segmentsOf(mangaUrl).slice(0, -1).includes(sourceMangaId) || isOwnPiece({ sourceMangaId, mangaUrl })
}

const olderIdOf = ({ sourceId, mangaUrl }: LibraryManga) => `${sourceId}:manga:${segmentsOf(mangaUrl!).at(-1)}`

// The titles of such a site that two devices have twice, one of them on such a release: by the id of the one named anew,
// what the other is filed under. Only that one is known to both. Two titles stay when it counts another series. `joined`
// is one that another device has put there: the older title can have another address here, as addresses do not sync.
export async function olderNamesOn(sourceId: string, joined?: string) {
    const titles = await db.manga.where("sourceId").equals(sourceId).toArray()
    const byId = new Map(titles.map(title => [title.id, title]))
    const older = new Map<string, SeriesAddress & { holds: (chapterUrl: string) => boolean }>()
    for (const title of titles.filter(isNamedAnew)) {
        const mangaUrl = title.mangaUrl!
        const held = byId.get(olderIdOf(title))
        if (!held || held === title || !URL.canParse(held.mangaUrl ?? "")) continue
        const series = seriesOf(mangaUrl)
        const isOne =
            title.id === joined
                ? [undefined, series].includes(seriesReadIn(held.lastReadChapterUrl))
                : pathOf(held.mangaUrl!) === pathOf(mangaUrl) && !isReadElsewhere(held)
        const holds = (chapterUrl: string) => seriesReadIn(chapterUrl) === series
        if (isOne) older.set(title.id, { sourceMangaId: segmentsOf(mangaUrl).at(-1)!, mangaUrl, holds })
    }
    return older
}

// Whether another device has put a title into the older one: the account counts a chapter of its series there.
export async function isJoinedOnAccount(title: LibraryManga): Promise<boolean> {
    if (!isNamedAnew(title)) return false
    const series = seriesOf(title.mangaUrl!)
    const held = await db.syncShadow.get(olderIdOf(title))
    return series !== undefined && seriesReadIn(held?.lastReadChapterUrl) === series
}

// The volume in a chapter address, and none for a language.
const volumeOf = (address: string): string | undefined =>
    /\/(?:v|vol|volume)[-_.]?0*(\d{1,4})(?=[-_/])/i.exec(new URL(address).pathname)?.[1]

// Whether a series counts from 1 again in every volume, by the volume and number of the chapters known of it: what is in
// a volume then does not come after all that is in the ones in front, and chapter 1 is in volume 1. Volume 0 is what a
// site has in no volume yet.
export function countsAgain(chapters: Iterable<readonly [volume: number, number: number]>): boolean {
    const spans = new Map<number, [number, number]>([[1, [1, 1]]])
    for (const [volume, number] of chapters) {
        if (!volume || !Number.isFinite(number)) continue
        const [first, last] = spans.get(volume) ?? [number, number]
        spans.set(volume, [Math.min(first, number), Math.max(last, number)])
    }
    let before = -Infinity
    for (const [, [first, last]] of [...spans].sort(([a], [b]) => a - b)) {
        if (first <= before) return true
        before = last
    }
    return false
}

// The same page under the id its title already has here: releases up to 0.35.3 named a title after the volume or language
// behind the series, and two ids would split what the reader has read. The title that lists this chapter comes first, then
// the one whose address holds this one, then one of the same series, then one the reader moved to another site. A series
// that counts from 1 again in every volume gets a title for each of them, as a chapter would take the place of another.
export async function detectedPageIn({ url: rawUrl, firstPage }: ShownChapter): Promise<DetectedPage | undefined> {
    const page = detectedPageFor(rawUrl, firstPage)
    if (!page) return undefined
    const { sourceId } = page
    const written = pathOf(page.mangaUrl).split("/").at(-1)!
    const [listed, all] = await Promise.all([
        db.chapters.where("url").equals(rawUrl).toArray(),
        db.manga.where("sourceId").equals(sourceId).toArray()
    ])
    const titles = all.flatMap(title => {
        const { id, sourceMangaId, mangaUrl, lastReadChapterNumber: read = -1, lastReadChapterUrl: last } = title
        if (!sourceMangaId || !mangaUrl) return []
        return [{ id, sourceMangaId, mangaUrl, ...(isReadElsewhere(title) ? { read: -1, last: "" } : { read, last }) }]
    })
    const listing = titles.filter(({ id }) => listed.some(row => row.mangaId === id))
    // The address of a title can be the folder of others: of a season of it, or of other series.
    const series = seriesOf(page.mangaUrl)
    // A number as its last folder is a volume only on a site that has them there, and else a chapter once taken for one.
    const isNumbered = (address: string) => /\/\d+$/.test(pathOf(address))
    const same = titles
        .filter(({ mangaUrl }) => seriesOf(mangaUrl) === series && isNumbered(mangaUrl) === isNumbered(page.mangaUrl))
        .sort((a, b) => b.read - a.read || (a.id < b.id ? -1 : 1))
    const holding = same
        .filter(({ mangaUrl }) => `${pathOf(rawUrl)}/`.startsWith(`${pathOf(mangaUrl)}/`))
        .sort((a, b) => b.mangaUrl.length - a.mangaUrl.length)
    const volume = volumeOf(rawUrl)
    let split = same.length > 1
    let title: { sourceMangaId: string; mangaUrl: string } | undefined =
        (listing.length === 1 ? listing[0] : undefined) ?? holding[0]
    if (!title && !same[0]) {
        const id = `${sourceId}:manga:${written}`
        const moved = await db.manga.get(id)
        const isOfSeries = ({ url }: { url: string }) => {
            const from = detectedPageFor(url)
            return from?.sourceId === sourceId && from.sourceMangaId === page.sourceMangaId
        }
        if (moved && moved.sourceId !== sourceId && (await chaptersOf(id)).some(isOfSeries))
            title = { sourceMangaId: written, mangaUrl: page.mangaUrl }
    }
    if (!title) {
        const rows = volume === undefined ? [] : (await Promise.all(same.map(({ id }) => chaptersOf(id)))).flat()
        // A device that has a title from the account has none of its chapters, only the address of the last one read.
        const known = [
            rawUrl,
            ...same.flatMap(({ last = "" }) => (URL.canParse(last) ? last : [])),
            ...rows.map(({ url }) => url)
        ]
        const placeOf = (address: string) =>
            [Number(volumeOf(address)), page.numberOf(new URL(address)) ?? NaN] as const
        const isCountedAgain = volume !== undefined && (same.some(isOwnPiece) || countsAgain(known.map(placeOf)))
        split ||= isCountedAgain
        const own = pieceNameOf(segmentsOf(page.mangaUrl)) ?? written
        title = isCountedAgain ? { sourceMangaId: own, mangaUrl: page.mangaUrl } : same[0]
    }
    if (!title) return page
    const { sourceMangaId, mangaUrl } = title
    return {
        ...page,
        sourceMangaId,
        mangaUrl,
        ownerOf: candidate => {
            const owner = page.ownerOf(candidate)
            if (owner !== page.sourceMangaId) return owner
            return split && volumeOf(candidate.toString()) !== volume ? undefined : sourceMangaId
        }
    }
}

const chaptersOf = (mangaId: string) => db.chapters.where("mangaId").equals(mangaId).toArray()
