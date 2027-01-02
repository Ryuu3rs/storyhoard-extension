import {
    chapterOfPage,
    isLanguageFolder,
    isNonReaderSeries,
    labelledChapter,
    looksLikeReaderPage,
    showsLaterPage,
    type CaptureSignals,
    type SiteAdapter
} from "@amr/source-engine"
import type { SourceAdapter } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { seriesMatchers } from "../../core/chapter-urls"
import { db } from "../../core/db/database"
import {
    captureTabSignals,
    isPageOfList,
    isProfileSource,
    isTrackingOnlySource,
    namesItsChapter,
    sourceAddressFor
} from "./arch-sources"
import { detectedPageFor } from "./detected-site"
import { findSource } from "./sources"
import { titleAt } from "./title-on-site"

export const isReadSource = (sourceId: string): boolean => sourceRegistry.get(sourceId) !== undefined

// The series pages a chapter page of theirs has linked to, for addresses that do not say by themselves which of their
// folders is a series. Once such a series is in the library, its title says so.
const linkedSeries = new Set<string>()

const pathOf = (address: string): string => new URL(address).pathname.replace(/\/+$/, "")
// Without the language of the series in it.
const seriesPathOf = (address: string): string =>
    pathOf(address).replace(/\/([^/]+)$/, (last, folder) => (isLanguageFolder(folder) ? "" : last))

const canBeList = (id: string, slug: string, { pathname }: URL): boolean =>
    isTrackingOnlySource(id) && isPageOfList(slug, pathname)

// Whether this chapter address of a site the user added is of no series the site is followed for: a post in a news, blog
// or forum area at the root of the site, which has the address of a chapter when the site keeps its series at the root
// too, or a series in other folders than the site was added from when it is not sure to be one. A series the library
// holds is never refused, but one name in two folders is two series, and the id belongs to the one the library has.
// On a site that is only read on visits a page of a list can have the address of a chapter too, so the page is asked.
// `asked`: the reader gave this address themselves, so it is a chapter in whatever folder it is.
export async function isPostOutsideSeries(source: SourceAdapter, url: URL, asked = false): Promise<boolean> {
    const { id } = source.manifest
    if (!isProfileSource(id)) return false
    const info = source.parseMangaUrl?.(url)
    if (!info) return false
    const elsewhere = (source as SiteAdapter).elsewhere?.(url)
    const isList = !asked && canBeList(id, info.sourceMangaId, url)
    if (!(isList || elsewhere || isNonReaderSeries(info.sourceMangaId, url.pathname))) return false
    const title = await titleAt(source, url.toString(), info)
    if (!title) return !linkedSeries.has(info.mangaUrl) && (isList || (elsewhere !== "sure" && !(elsewhere && asked)))
    if (!elsewhere || !title.mangaUrl || seriesPathOf(title.mangaUrl) === seriesPathOf(info.mangaUrl)) return false
    if (source.parseMangaUrl!(new URL(title.mangaUrl))?.mangaUrl === info.mangaUrl) return false
    const listed = await db.chapters.where("url").equals(url.toString()).toArray()
    return !listed.some(chapter => chapter.mangaId === title.id)
}

// Whether the page of a chapter in other folders shows which of them is its series: it links to the page of the series.
// Asked for an address that is refused until then. A page of a chapter links to that chapter, which is no series.
export async function linksToItsSeries(source: SourceAdapter, url: URL, tabId: number): Promise<boolean> {
    const info = source.parseMangaUrl?.(url)
    const title = info?.mangaUrl
    const isList = info && canBeList(source.manifest.id, info.sourceMangaId, url)
    if (!title || (!isList && (source as SiteAdapter).elsewhere?.(url) !== "unsure")) return false
    const page = await captureTabSignals(tabId)
    if (!page || pathOf(sourceAddressFor(page.url)) !== pathOf(url.toString())) return false
    if (isList && !namesItsChapter(page, url.pathname)) return false
    // Of two numbers the first is the chapter, as this site reads it, unless the page says otherwise. Read as the name of
    // the series it needs the page to say so.
    const later = showsLaterPage(page)
    if (pathOf(title) === chapterOfPage(url.pathname)?.chapter ? later !== false : later === false) return false
    // A volume can be a title of its own without a page.
    const links = linksTo(page, title) || linksTo(page, (source as SiteAdapter).seriesAt?.(url)?.mangaUrl ?? title)
    if (links) linkedSeries.add(title)
    return links
}

function linksTo(page: CaptureSignals, address: string): boolean {
    return page.links.some(({ href }) => {
        const to = URL.canParse(href, page.url) ? new URL(href, page.url) : undefined
        return to !== undefined && to.host === new URL(page.url).host && pathOf(to.href) === pathOf(address)
    })
}

// The chapter a page shows whose address stands beside the series pages of its site, where a series can have one like it
// ("/manga/lantern-chapter-5"), so the site cannot be read by it. It is one when all of the address in front of the
// chapter word is that of a title of the library, and the page is a reader that links to this title and names the same
// chapter. The address of another title is never a chapter.
export async function chapterBesideSeries(url: URL, tabId: number) {
    const source = findSource(url)
    if (!source || !isProfileSource(source.manifest.id) || source.match(url) !== "manga") return undefined
    const read = detectedPageFor(url.toString())
    const number = read?.numberFromUrl ? read.numberOf(url) : undefined
    if (!read || number === undefined) return undefined
    const titles = await db.manga.where("sourceId").equals(source.manifest.id).toArray()
    const at = (address: string) =>
        titles.filter(({ mangaUrl = "" }) => URL.canParse(mangaUrl) && pathOf(mangaUrl) === pathOf(address))
    const [title, ...others] = at(read.mangaUrl)
    if (!title || others.length > 0 || at(url.toString()).length > 0) return undefined
    const page = await captureTabSignals(tabId)
    if (!page || pathOf(page.url) !== pathOf(url.toString()) || !looksLikeReaderPage(page)) return undefined
    const named = [page.activeChapterText, page.docTitle, page.ogTitle].map(labelledChapter)
    if (named.find(label => label !== undefined) !== number || !linksTo(page, read.mangaUrl)) return undefined
    const mangaInfo = { sourceMangaId: title.sourceMangaId ?? read.sourceMangaId, mangaUrl: read.mangaUrl }
    return { ...visitTo(source, url.toString()), number, mangaInfo, matchers: seriesMatchers(source) }
}

// A visit to an address of this source, as isOnAnotherSite and trackExternalChapter take it.
export function visitTo(source: SourceAdapter, url: string) {
    const number = source.chapterNumberOf?.(new URL(url))
    return {
        sourceId: source.manifest.id,
        url,
        domains: source.manifest.domains,
        isSource: isReadSource,
        hasAdapter: !isProfileSource(source.manifest.id),
        ...(number !== undefined ? { number } : {})
    }
}
