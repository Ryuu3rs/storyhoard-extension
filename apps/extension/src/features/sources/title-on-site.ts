import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { withoutStrayNumbers, type SourceAdapter } from "@amr/source-sdk"
import { seriesMatchers } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { seriesOf, titleOnSite, type SeriesAddress } from "../../core/repositories/chapters"
import { isOnAnotherSite, isTakenBack } from "../../core/repositories/titles"
import { isDetectedSourceId } from "./detected-site"
import { withoutWww } from "./source-scope"
import { followedSourceForDetected, getSourceById } from "./sources"

// The library title a page of this source is read under (see titleOnSite).
export function titleAt(
    source: SourceAdapter,
    url: string,
    mangaInfo: SeriesAddress | undefined = source.parseMangaUrl?.(new URL(url)) ?? undefined
): Promise<LibraryManga | undefined> {
    return titleOnSite({ sourceId: source.manifest.id, url, mangaInfo, matchers: seriesMatchers(source) })
}

const isSource = (sourceId: string): boolean => getSourceById(sourceId) !== undefined

// A title's chapters on the site it is on. One read elsewhere, before a change of source or on the old site since,
// only counts when its own site has none. One above a latest that was taken back never does, nor
// one with a stray number.
export function chaptersOfOwnSite(title: LibraryManga, stored: ChapterRecord[]): ChapterRecord[] {
    const chapters = stored.filter(row => !isTakenBack(title, row))
    const own = chapters.filter(({ sourceId, url }) => !isOnAnotherSite(title, { sourceId, url, isSource }))
    return withoutStrayNumbers(own.length > 0 ? own : chapters, title.lastReadChapterNumber)
}

// The chapters a page of a title offers to go to. On the site the title is on these are the ones of that site, so none
// leads back to a site it was moved away from.
export function chaptersFromPage(
    title: LibraryManga,
    source: SourceAdapter | undefined,
    url: string,
    chapters: ChapterRecord[]
): ChapterRecord[] {
    const page = { sourceId: source?.manifest.id ?? "", url, domains: source?.manifest.domains, isSource }
    return isOnAnotherSite(title, page) ? chapters : chaptersOfOwnSite(title, chapters)
}

// The series an added source reads at the address of a detected title, or at one of its chapters, on the source's own
// host.
async function seriesReadAt(source: SourceAdapter, title: LibraryManga): Promise<SeriesAddress | undefined> {
    const read = (url: string | undefined) => {
        if (!url || !URL.canParse(url)) return undefined
        const address = new URL(url)
        const site = withoutWww(address.hostname)
        const own = source.manifest.domains.find(domain => withoutWww(domain) === site)
        if (own) address.hostname = own
        return source.parseMangaUrl?.(address) ?? undefined
    }
    const known = read(title.mangaUrl) ?? read(title.sourceUrl)
    if (known) return known
    const rows = await db.chapters.where("mangaId").equals(title.id).toArray()
    return rows.map(row => read(row.url)).find(Boolean)
}

// The titles of a source an address of a series can belong to, in their order: those on it, under any id it had, and
// those whose series nothing tells. Without it every lookup would go through all titles of the site.
async function titlesOnSeries(source: SourceAdapter): Promise<(series: string) => LibraryManga[]> {
    const titles = await db.manga.where("sourceId").equals(source.manifest.id).toArray()
    const matchers = seriesMatchers(source)
    const { seriesIdOf, normalizeSlug = (id: string) => id } = matchers
    const bySeries = new Map<string | undefined, number[]>()
    const unknown: number[] = []
    for (const [at, title] of titles.entries()) {
        const own = seriesOf(title, matchers)
        if (own === undefined) unknown.push(at)
        const read = [title.mangaUrl, title.sourceUrl].map(url => url && seriesIdOf?.(url))
        for (const id of new Set([...read, title.sourceMangaId, own && normalizeSlug(own)])) {
            if (!bySeries.has(id)) bySeries.set(id, [])
            bySeries.get(id)!.push(at)
        }
    }
    const on = (id: string) => bySeries.get(id) ?? []
    return series =>
        [...new Set([...on(series), ...on(normalizeSlug(series)), ...unknown])]
            .sort((a, b) => a - b)
            .map(at => titles[at]!)
}

// The links the detected titles of added sites are checked by, by title id. A title is in it when the site's source
// reads its series and reading there goes on under it, so a series the site has a title of is checked once, under that
// one. The stored link keeps naming the detected site.
export async function detectedTitleLinks(titles: Iterable<LibraryManga>): Promise<Map<string, SourceLinkRecord>> {
    const links = new Map<string, SourceLinkRecord>()
    const sites = new Map<string, Awaited<ReturnType<typeof titlesOnSeries>>>()
    for (const title of titles) {
        const followed = isDetectedSourceId(title.sourceId) ? followedSourceForDetected(title.sourceId) : undefined
        const source = followed && getSourceById(followed)
        const series = source && (await seriesReadAt(source, title))
        if (!series) continue
        const sourceId = source.manifest.id
        const titlesOn = sites.get(sourceId) ?? (await titlesOnSeries(source))
        sites.set(sourceId, titlesOn)
        const under = await titleOnSite({
            ...{ sourceId, url: series.mangaUrl, mangaInfo: series, matchers: seriesMatchers(source) },
            titles: titlesOn(series.sourceMangaId)
        })
        if (under?.id !== title.id) continue
        links.set(title.id, {
            mangaId: title.id,
            sourceId,
            sourceMangaId: series.sourceMangaId,
            url: series.mangaUrl,
            title: title.title,
            addedAt: title.addedAt,
            updatedAt: title.updatedAt
        })
    }
    return links
}
