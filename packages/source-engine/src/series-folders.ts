import { matchesSourceDomain, type ListChaptersInput, type SourceAdapter, type SourcePageMatch } from "@amr/source-sdk"
import { withChapterShapes } from "./chapter-shapes"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import {
    deriveChapterShape,
    draftProfileFromChapterPage,
    endsInVolume,
    isBehindSeries,
    isIssueBehind,
    isLanguageFolder,
    isNamedLikeAFolder,
    isNameOfSeries,
    isPieceOfSeries,
    isSeasonOfSeries,
    isVolumeFolder,
    languageBehindSeries,
    seriesFolderKind,
    volumeTitleOf,
    type CaptureSignals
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
const inFolders = (profile: SiteProfile, site: readonly string[], own: readonly string[]): SiteProfile =>
    rewritten(
        profile,
        source => patternInFolders(source, site, own),
        template => template.replace(inPath(site), () => inPath(own))
    )

// The language folder a site was added with behind the name of its series, by its chapter address.
const languageOfSite = ({ match }: SiteProfile): string | undefined =>
    [...(match.chapter ?? "").matchAll(/\(\?:([\w-]+)\/\)\?/g)].map(([, folder]) => folder!).find(isLanguageFolder)

// The same site as if it had been added from a chapter in this language.
function inLanguage(profile: SiteProfile, own: string | undefined, language: string): SiteProfile {
    if (own === undefined)
        return rewritten(
            profile,
            source =>
                source
                    .replace(/(?:\(\[\^\/\]\+\)|\{slug\})\//, name => `${name}(?:${language}/)?`)
                    .replace("([^/]+)/?$", `([^/]+)(?:/${language})?/?$`),
            template => template
        )
    return rewritten(
        profile,
        source => source.replaceAll(`(?:${own}/)?`, `(?:${language}/)?`).replace(`(?:/${own})?`, `(?:/${language})?`),
        template => template.replace(`{slug}/${own}`, `{slug}/${language}`)
    )
}

function rewritten(
    profile: SiteProfile,
    pattern: (source: string) => string,
    address: (template: string) => string
): SiteProfile {
    const { match, series, list } = profile
    return {
        ...profile,
        match: { manga: pattern(match.manga), ...(match.chapter ? { chapter: pattern(match.chapter) } : {}) },
        series: { ...series, ...(series.urlTemplate ? { urlTemplate: address(series.urlTemplate) } : {}) },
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

// A site a release up to 0.35.3 added from a chapter under a volume, a language or the word "issue" took that folder for
// the series and the series for a folder of the site. The same site as it is drafted now, from its own chapter address.
// Undefined where no folder in front of that one is a series, as in "/webcomics/{slug}-chapter-1": a site drafted again
// has fewer folders in front of its series, or its reader would draft it again without end.
function namedByItsSeries(profile: SiteProfile, behind: string): SiteProfile | undefined {
    const sample = profile.match.chapter && samplePathOf(profile.match.chapter, behind)
    const shape = sample ? deriveChapterShape(sample) : undefined
    if (!shape || shape.folders.length >= (foldersOfSite(profile)?.length ?? 0)) return undefined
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

// The folder such a site has behind a series that is a title at an address without it. With nothing but the number of the
// chapter behind it that is the word "issue": a volume with bare numbers is a title of its own, at the volume's address.
export const folderBehind = ({ match }: SiteProfile): string =>
    /\(\[\^\/\]\+\)\/\((?!\?)/.test(match.chapter ?? "") ? "issue" : "volume-1"

// A profile drafted from the page of a series in other folders, as if it had been drafted in the folders of the site.
export function inFoldersOfSite(site: SiteProfile, drafted: SiteProfile): SiteProfile {
    const folders = foldersOfSite(site)
    const own = foldersOfSite(drafted)
    return folders && own?.length === folders.length && foldersAt(folders, [...own, ""])
        ? inFolders(drafted, own, folders)
        : drafted
}

// A chapter page of a stored site drafted again, for its chapter list, in the form that site was added in: one that a
// release up to 0.35.3 added has the folder behind the series for its name. `names` are what such a site can call it.
export function draftedForSite(
    site: SiteProfile,
    signals: CaptureSignals
): { profile: SiteProfile; names: string[] } | undefined {
    const shape = URL.canParse(signals.url) ? deriveChapterShape(new URL(signals.url).pathname) : undefined
    if (!shape) return undefined
    const { slug, volume } = shape
    const written = segmentsOf(shape.writtenSeries)
    const name = written.pop()!
    const folders = foldersOfSite(site)
    const isOlder = written.length > shape.folders.length && written.length === folders?.length
    const drafted = draftProfileFromChapterPage(signals, false, isOlder)?.profile as SiteProfile | undefined
    if (!drafted) return undefined
    return {
        profile: isOlder ? inFolders(drafted, written, folders!) : inFoldersOfSite(site, drafted),
        names: [slug, ...(isOlder ? [name] : []), ...(volume === undefined ? [] : [volumeTitleOf(slug, volume)])]
    }
}

export type SiteAdapter = SourceAdapter & {
    // Set for an address in other folders than the site was added from: whether it says by itself that it names a
    // series, or its page has to show that ("/comics/drama/red-group/chapter-3").
    elsewhere?: (url: URL) => "sure" | "unsure" | undefined
    // The language folder behind the series of an address, when the site was not added with it.
    languageAt?: (url: URL) => string | undefined
    // The series of an address, also where each volume of it is a title of its own (see own-volumes.ts).
    seriesAt?: NonNullable<SourceAdapter["parseMangaUrl"]>
}

// Where an address is read: by `reader` at `url`, after the folders and the language of the series are taken off.
type Place = { reader: SiteAdapter; url: URL; own?: string[]; sure?: boolean; language?: string }

// The adapter of a stored site, which also reads the series that are in other folders than the one it was added from,
// under their own number, code or genre, and in other languages. What the stored site reads by itself is read as before.
// `behind` is the folder an earlier release took for the series, on a site where it did, and `hasOldNames` whether a
// title is still named by it. `others` are the other chapter patterns of the site. `language` is the one a site was
// rewritten to, see readerIn.
export function createSiteAdapter(
    profile: SiteProfile,
    {
        behind,
        hasOldNames = true,
        others = [],
        language: ownLanguage,
        halfNamedBy
    }: {
        behind?: string | undefined
        hasOldNames?: boolean
        others?: readonly string[]
        language?: string
        halfNamedBy?: Parameters<typeof createAdapterFromProfile>[1]
    } = {}
): SiteAdapter {
    const adapterOf = (site: SiteProfile, chapters: readonly string[]): SourceAdapter =>
        withChapterShapes(
            createAdapterFromProfile(site, halfNamedBy),
            chapters.map(chapter => createAdapterFromProfile({ ...site, match: { ...site.match, chapter } }))
        )
    const plain = adapterOf(profile, others)
    const readers = new Map<string, SiteAdapter | undefined>()
    const readerBehind = (folder: string): SiteAdapter | undefined => {
        const kind = isLanguageFolder(folder) ? "language" : /^issue$/i.test(folder) ? "issue" : "volume"
        const named = readers.has(kind) ? undefined : namedByItsSeries(profile, folder)
        if (named) readers.set(kind, createSiteAdapter(named, { halfNamedBy }))
        return readers.get(kind)
    }
    const newer = behind === undefined ? undefined : readerBehind(behind)
    const site = newer ? undefined : foldersOfSite(profile)
    const siteLanguage = ownLanguage ?? languageOfSite(profile)

    // The page of another series, put into the folders of the site.
    const moved = (url: URL): Place | undefined => {
        const segments = segmentsOf(url.pathname)
        const own = site && foldersAt(site, segments)
        const name = own && segments[own.length]!
        // A season of another series, where the site was added from one: both have their series in front.
        const isSeason = name !== undefined && isSeasonOfSeries(name) && besideSeries(segments)
        if (!name || (isPieceOfSeries(name) && !isSeason) || endsInVolume([...own, name])) return undefined
        if (isIssueBehind(segments, own.length)) return undefined
        const at = new URL(url)
        at.pathname = `/${[...site!, ...segments.slice(own.length)].join("/")}`
        const kind = plain.match(at)
        // A chapter of a series that is in no folder looks like a series in one.
        if (kind === "none" || (kind === "manga" && deriveChapterShape(url.pathname))) return undefined
        const isWord = own.some((folder, i) => folder !== site![i] && seriesFolderKind(own, i) === "word")
        const isSure = isSeason || (!isWord && !isNamedLikeAFolder(name) && !/^\d+$/.test(name))
        return { reader: plain, url: at, own, sure: isSure }
    }
    const inSiteLanguage = (url: URL): Place | undefined => {
        const both = hasOldNames ? [plain, newer] : [newer, plain]
        const reader = both.find(reader => reader && reader.match(url) !== "none")
        return reader ? { reader, url } : moved(url)
    }
    // With nothing to tell whether an earlier release took the last folder of the site for one, although it is a series:
    // an address with another name there and a volume or language behind it is a chapter of that series.
    const besideSeries = (segments: readonly string[]): boolean => {
        const [own = "", name = ""] = [site, segments].map(folders => folders?.at(site!.length - 1))
        return own !== name && isNameOfSeries(own) && isNameOfSeries(name)
    }
    const isBeside = (segments: readonly string[]): boolean =>
        segments.length === site?.length && besideSeries(segments)
    const behindSeries = (url: URL): Place | undefined => {
        const segments = site ? segmentsOf(url.pathname) : []
        const at = site?.length ?? 0
        const [folder] = /^(?:v|vol|volume)[-_.]?\d{1,4}(?=[-_]|$)/i.exec(segments[at] ?? "") ?? []
        const piece = folder ?? segments[at]
        if (!piece || !besideSeries(segments)) return undefined
        if (!(isBehindSeries(piece) && isPieceOfSeries(piece)) && !isIssueBehind(segments, at)) return undefined
        const reader = readerBehind(piece)
        return reader && reader.match(url) !== "none" ? { reader, url, sure: false } : undefined
    }
    const placeOf = (url: URL): Place | undefined => {
        if (!matchesSourceDomain(url.hostname, profile.domains)) return undefined
        const place = inSiteLanguage(url)
        const segments = place ? [] : segmentsOf(url.pathname)
        const at = languageBehindSeries(segments)
        if (place || at < 0) return place ?? behindSeries(url)
        const without = new URL(url)
        without.pathname = `/${segments.toSpliced(at, 1).join("/")}`
        const read = inSiteLanguage(without)
        // The volume can stand in front of the language too.
        const name = segments.slice(0, at).findLast(folder => !isVolumeFolder(folder))
        const isItsName = read?.reader.parseMangaUrl!(read.url)?.sourceMangaId === name
        return isItsName ? { ...read!, language: segments[at]! } : behindSeries(url)
    }
    const match = (url: URL): SourcePageMatch => {
        const place = placeOf(url)
        return place ? place.reader.match(place.url) : "none"
    }
    const languageAt = (url: URL): string | undefined => placeOf(url)?.language
    const parse = (url: URL): { sourceMangaId: string; mangaUrl: string } | null => {
        const place = placeOf(url)
        const read = place?.reader.parseMangaUrl!(place.url)
        if (read) {
            const { own, language } = place!
            const mangaUrl = own ? read.mangaUrl.replace(inPath(site!), () => inPath(own)) : read.mangaUrl
            const isInAddress = language && profile.series.urlTemplate?.endsWith(`{slug}/${siteLanguage}`)
            return { ...read, mangaUrl: isInAddress ? mangaUrl.replace(/[^/]+$/, language) : mangaUrl }
        }
        // An address an earlier release stored, with the volume or language it took for the series.
        const segments = segmentsOf(url.pathname)
        if (segments.length < 2 || !isBehindSeries(segments.at(-1)!)) return null
        const series = new URL(url)
        const behindIt = segments.pop()!
        series.pathname = `/${segments.join("/")}`
        if (match(series) === "manga") return parse(series)
        return isBeside(segments) ? (readerBehind(behindIt)?.parseMangaUrl!(series) ?? null) : null
    }
    const readerIn = (language: string): SourceAdapter => {
        // The site already is in this language, and only writes the page of a series in another way.
        if (language === siteLanguage) return plain
        const site = (chapter: string) => ({ ...profile, match: { ...profile.match, chapter } })
        return createSiteAdapter(inLanguage(profile, siteLanguage, language), {
            others: others.map(chapter => inLanguage(site(chapter), siteLanguage, language).match.chapter!),
            language,
            halfNamedBy
        })
    }
    // The reader of a page the library knows, by the place of its folders alone. `last` is the chapter read last there.
    const readerOfKnown = (url: URL | undefined, last?: URL): SourceAdapter => {
        const place = url && placeOf(url)
        if (place?.language) return readerIn(place.language)
        const segments = url && site && (!place || place.own) ? segmentsOf(url.pathname) : []
        const own = site && foldersAt(site, segments)
        if (!own) {
            const isIssue = last && isIssueBehind(segmentsOf(last.pathname), segments.length)
            return (
                place?.reader ??
                (isBeside(segments) ? readerBehind(isIssue ? "issue" : "volume-1") : undefined) ??
                plain
            )
        }
        return adapterOf(
            inFolders(profile, site!, own),
            others.map(chapter => patternInFolders(chapter, site!, own))
        )
    }
    // A title named after a volume or language has the list of its series.
    const listOf = <T extends ListChaptersInput>(input: T): [SourceAdapter, T] => {
        const url = URL.canParse(input.manga.url) ? new URL(input.manga.url) : undefined
        // A title has the list of the language it was last read in.
        const last = URL.canParse(input.lastReadUrl ?? "") ? new URL(input.lastReadUrl!) : undefined
        const language = last && languageAt(last)
        const own = last && url && language !== languageAt(url) ? parse(last) : null
        if (own && own.sourceMangaId === parse(url!)?.sourceMangaId) {
            const reader = language ? readerIn(language) : readerOfKnown(new URL(own.mangaUrl))
            return [reader, { ...input, manga: { ...input.manga, url: own.mangaUrl } }]
        }
        const read = url && isBehindSeries(input.manga.sourceMangaId) ? parse(url) : null
        if (!read) return [readerOfKnown(url, last), input]
        const manga = { ...input.manga, sourceMangaId: read.sourceMangaId, url: read.mangaUrl }
        return [readerOfKnown(new URL(read.mangaUrl)), { ...input, manga }]
    }
    return {
        ...plain,
        match,
        languageAt: url => {
            const place = placeOf(url)
            return place?.language ?? place?.reader.languageAt?.(place.url)
        },
        elsewhere: url => {
            const place = placeOf(url)
            if (place?.sure === undefined) return place?.reader.elsewhere?.(place.url)
            return place.sure ? "sure" : "unsure"
        },
        parseMangaUrl: parse,
        chapterNumberOf: url => {
            const { reader, url: at } = placeOf(url) ?? { reader: plain, url }
            return reader.chapterNumberOf!(at)
        },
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
