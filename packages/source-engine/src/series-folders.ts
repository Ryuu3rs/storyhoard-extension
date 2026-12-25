import { matchesSourceDomain, type ListChaptersInput, type SourceAdapter, type SourcePageMatch } from "@amr/source-sdk"
import { withChapterShapes } from "./chapter-shapes"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import {
    deriveChapterShape,
    isBehindSeries,
    isLanguageFolder,
    isNamedLikeAFolder,
    isPieceOfSeries,
    seriesFolderKind
} from "./draft"
import type { SiteProfile } from "./profile-schema"
import { samplePathOf } from "./sample-path"

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const segmentsOf = (pathname: string): string[] => pathname.split("/").filter(Boolean)
const inPath = (folders: readonly string[]): string => `/${folders.join("/")}/`

// The folders in front of the series on a stored site, which are those of the one series it was added from. Undefined for
// a site whose series address is not written by its template.
export function foldersOfSite({ match, series }: SiteProfile): string[] | undefined {
    const [front, back] = series.urlTemplate?.split("/{slug}") ?? []
    if (front === undefined || back === undefined || back.includes("{")) return undefined
    const folders = segmentsOf(front)
    const pattern = `^/${[...folders.map(escaped), "([^/]+)"].join("/")}`
    return folders.length > 0 && match.manga.startsWith(pattern) ? folders : undefined
}

// The folders an address has in the places of the site's own, when they can be the ones of another series.
function foldersAt(site: readonly string[], segments: readonly string[]): string[] | undefined {
    if (segments.length <= site.length) return undefined
    const own = segments.slice(0, site.length)
    const differs = own.flatMap((folder, i) => (folder === site[i] ? [] : [i]))
    const fits = differs.every(i => {
        const kind = seriesFolderKind(site, i)
        return kind !== undefined && kind === seriesFolderKind(own, i)
    })
    return differs.length > 0 && fits ? own : undefined
}

const patternInFolders = (source: string, site: readonly string[], own: readonly string[]): string =>
    source.replace(inPath(site.map(escaped)), () => inPath(own.map(escaped)))

// The same site as if it had been added from a series in these folders.
function inFolders(profile: SiteProfile, site: readonly string[], own: readonly string[]): SiteProfile {
    const pattern = (source: string) => patternInFolders(source, site, own)
    const address = (template: string) => template.replace(inPath(site), () => inPath(own))
    const { match, series, list } = profile
    return {
        ...profile,
        match: { manga: pattern(match.manga), ...(match.chapter ? { chapter: pattern(match.chapter) } : {}) },
        series: { ...series, urlTemplate: address(series.urlTemplate!) },
        ...(list
            ? {
                  list: {
                      ...list,
                      itemPattern: pattern(list.itemPattern),
                      ...(list.itemTextPattern ? { itemTextPattern: pattern(list.itemTextPattern) } : {}),
                      ...(list.urlTemplate ? { urlTemplate: address(list.urlTemplate) } : {})
                  }
              }
            : {})
    }
}

// A site a release up to 0.35.3 added from a chapter under a volume or language took that folder for the series and the
// series for a folder of the site. The same site as it is drafted now, from its own chapter address.
function namedByItsSeries(profile: SiteProfile, behind: string): SiteProfile | undefined {
    const sample = profile.match.chapter && samplePathOf(profile.match.chapter, behind)
    const shape = sample ? deriveChapterShape(sample) : undefined
    if (!shape) return undefined
    const { list } = profile
    return {
        ...profile,
        match: { manga: shape.mangaMatch, chapter: shape.chapterMatch },
        series: {
            ...profile.series,
            urlTemplate: shape.seriesTemplate + (isLanguageFolder(behind) ? `/${behind}` : "")
        },
        ...(list
            ? {
                  list: {
                      ...list,
                      itemPattern: shape.itemPattern,
                      ...(list.itemTextPattern ? { itemTextPattern: shape.itemTextPattern } : {})
                  }
              }
            : {})
    }
}

// A profile drafted from the page of a series in other folders, as if it had been drafted in the folders of the site.
export function inFoldersOfSite(site: SiteProfile, drafted: SiteProfile): SiteProfile {
    const folders = foldersOfSite(site)
    const own = foldersOfSite(drafted)
    return folders && own?.length === folders.length && foldersAt(folders, [...own, ""])
        ? inFolders(drafted, own, folders)
        : drafted
}

export type SiteAdapter = SourceAdapter & {
    // Set for an address in other folders than the site was added from: whether it says by itself that it names a
    // series, or its page has to show that ("/comics/drama/red-group/chapter-3").
    elsewhere?: (url: URL) => "sure" | "unsure" | undefined
}

// The adapter of a stored site, which also reads the series that are in other folders than the one it was added from:
// under their own number, code or genre. What the stored site reads by itself is read as before. `behind` is the folder
// an earlier release took for the series, on a site where it did. `others` are the other chapter patterns of the site.
export function createSiteAdapter(
    profile: SiteProfile,
    {
        behind,
        others = [],
        halfNamedBy
    }: {
        behind?: string | undefined
        others?: readonly string[]
        halfNamedBy?: Parameters<typeof createAdapterFromProfile>[1]
    } = {}
): SiteAdapter {
    const adapterOf = (site: SiteProfile, chapters: readonly string[]): SourceAdapter =>
        withChapterShapes(
            createAdapterFromProfile(site, halfNamedBy),
            chapters.map(chapter => createAdapterFromProfile({ ...site, match: { ...site.match, chapter } }))
        )
    const plain = adapterOf(profile, others)
    const named = behind === undefined ? undefined : namedByItsSeries(profile, behind)
    const newer = named && createSiteAdapter(named, { halfNamedBy })
    const site = newer ? undefined : foldersOfSite(profile)
    const readerOf = (url: URL): SiteAdapter | undefined =>
        plain.match(url) !== "none" ? plain : newer && newer.match(url) !== "none" ? newer : undefined

    // The page of another series, put into the folders of the site.
    const moved = (url: URL) => {
        if (!site || !matchesSourceDomain(url.hostname, profile.domains)) return undefined
        const segments = segmentsOf(url.pathname)
        const own = foldersAt(site, segments)
        const name = own && segments[own.length]!
        if (!name || isPieceOfSeries(name)) return undefined
        const at = new URL(url)
        at.pathname = `/${[...site, ...segments.slice(own.length)].join("/")}`
        const kind = plain.match(at)
        // A chapter of a series that is in no folder looks like a series in one.
        if (kind === "none" || (kind === "manga" && deriveChapterShape(url.pathname))) return undefined
        const isWord = own.some((folder, i) => folder !== site[i] && seriesFolderKind(own, i) === "word")
        return { kind, own, url: at, sure: !isWord && !isNamedLikeAFolder(name) && !/^\d+$/.test(name) }
    }
    const match = (url: URL): SourcePageMatch => readerOf(url)?.match(url) ?? moved(url)?.kind ?? "none"
    const parse = (url: URL): { sourceMangaId: string; mangaUrl: string } | null => {
        const reader = readerOf(url)
        if (reader) return reader.parseMangaUrl!(url)
        const other = moved(url)
        const read = other && plain.parseMangaUrl!(other.url)
        if (read) return { ...read, mangaUrl: read.mangaUrl.replace(inPath(site!), () => inPath(other.own)) }
        // An address an earlier release stored, with the volume or language it took for the series.
        const segments = segmentsOf(url.pathname)
        if (segments.length < 2 || !isBehindSeries(segments.at(-1)!)) return null
        const series = new URL(url)
        series.pathname = `/${segments.slice(0, -1).join("/")}`
        return match(series) === "manga" ? parse(series) : null
    }
    // The reader of a page the library knows, by the place of its folders alone.
    const readerOfKnown = (url: URL | undefined): SourceAdapter => {
        const reader = url && readerOf(url)
        const own = url && site && !reader ? foldersAt(site, segmentsOf(url.pathname)) : undefined
        if (!own) return reader ?? plain
        return adapterOf(
            inFolders(profile, site!, own),
            others.map(chapter => patternInFolders(chapter, site!, own))
        )
    }
    // A title named after a volume or language has the list of its series.
    const listOf = <T extends ListChaptersInput>(input: T): [SourceAdapter, T] => {
        const url = URL.canParse(input.manga.url) ? new URL(input.manga.url) : undefined
        const read = url && isBehindSeries(input.manga.sourceMangaId) ? parse(url) : null
        if (!read) return [readerOfKnown(url), input]
        const manga = { ...input.manga, sourceMangaId: read.sourceMangaId, url: read.mangaUrl }
        return [readerOfKnown(new URL(read.mangaUrl)), { ...input, manga }]
    }
    return {
        ...plain,
        match,
        elsewhere: url => {
            const reader = readerOf(url)
            const other = reader ? undefined : moved(url)
            return reader ? reader.elsewhere?.(url) : other && (other.sure ? "sure" : "unsure")
        },
        parseMangaUrl: parse,
        chapterNumberOf: url =>
            (readerOf(url) ?? plain).chapterNumberOf!(readerOf(url) ? url : (moved(url)?.url ?? url)),
        resolveManga: (input, context) => readerOfKnown(input.url).resolveManga(input, context),
        resolveCover: (input, context) => readerOfKnown(input.url).resolveCover!(input, context),
        resolveChapter: (input, context) => readerOfKnown(input.url).resolveChapter(input, context),
        chapterListRenderUrl: (id, mangaUrl) => {
            const url = URL.canParse(mangaUrl) ? new URL(mangaUrl) : undefined
            return readerOfKnown(url).chapterListRenderUrl!(id, mangaUrl)
        },
        listChapters: (input, context) => {
            const [reader, asked] = listOf(input)
            return reader.listChapters(asked, context)
        },
        listChaptersFromHtml: (input, html) => {
            const [reader, asked] = listOf(input)
            return reader.listChaptersFromHtml!(asked, html)
        }
    }
}
