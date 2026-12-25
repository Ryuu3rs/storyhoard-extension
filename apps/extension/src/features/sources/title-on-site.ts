import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import type { SourceAdapter } from "@amr/source-sdk"
import { seriesMatchers, type SeriesMatchers } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { titleOnSite, type SeriesAddress } from "../../core/repositories/chapters"
import { isOnAnotherSite } from "../../core/repositories/titles"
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
// only counts when its own site has none.
export function chaptersOfOwnSite(title: LibraryManga, chapters: ChapterRecord[]): ChapterRecord[] {
    const own = chapters.filter(({ sourceId, url }) => !isOnAnotherSite(title, { sourceId, url, isSource }))
    return own.length > 0 ? own : chapters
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

function remembered<T>(read: (key: string) => T): (key: string) => T {
    const known = new Map<string, T>()
    return key => {
        if (!known.has(key)) known.set(key, read(key))
        return known.get(key) as T
    }
}

// The links the detected titles of added sites are checked by, by title id. A title is in it when the site's source
// reads its series and reading there goes on under it, so a series the site has a title of is checked once, under that
// one. The stored link keeps naming the detected site.
export async function detectedTitleLinks(titles: Iterable<LibraryManga>): Promise<Map<string, SourceLinkRecord>> {
    const links = new Map<string, SourceLinkRecord>()
    // Read once per site: a lookup goes through every title of the site and the series its address names.
    const sites = new Map<string, { titles: LibraryManga[]; matchers: SeriesMatchers }>()
    for (const title of titles) {
        const followed = isDetectedSourceId(title.sourceId) ? followedSourceForDetected(title.sourceId) : undefined
        const source = followed && getSourceById(followed)
        const series = source && (await seriesReadAt(source, title))
        if (!series) continue
        const sourceId = source.manifest.id
        let site = sites.get(sourceId)
        if (!site) {
            const { seriesIdOf, normalizeSlug } = seriesMatchers(source)
            const matchers = {
                ...(seriesIdOf ? { seriesIdOf: remembered(seriesIdOf) } : {}),
                ...(normalizeSlug ? { normalizeSlug: remembered(normalizeSlug) } : {})
            }
            site = { titles: await db.manga.where("sourceId").equals(sourceId).toArray(), matchers }
            sites.set(sourceId, site)
        }
        const under = await titleOnSite({ sourceId, url: series.mangaUrl, mangaInfo: series, ...site })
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
