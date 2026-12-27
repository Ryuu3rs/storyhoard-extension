// The site of a library source that has no stored profile. An install that went straight from a release
// before seed rows existed to the store build (which bundles no seed) has titles whose source id nothing in
// the build knows. Their own addresses still name the site, so the fix-it page can offer to turn it on and,
// once the user grants it, write a minimal recognition-only row under the existing source id. No hostname
// comes from the bundle.

import {
    deriveChapterShape,
    draftProfileFromChapterPage,
    isLanguageFolder,
    parseProfile,
    seriesSlugKey,
    type SiteProfile
} from "@amr/source-engine"
import { isProfileSource, narrowedSeedProfile } from "./arch-sources"
import { db, type LibraryManga } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { OFFICIAL_SITES_DEFAULT, isOfficialHost } from "./official-sources"
import { isStillSample } from "../../core/sample-rows"
import { isAddableUrl, isPublicSuffixHost } from "./source-scope"
import { getSourceById } from "./sources"
import { seriesAddressesOf, seriesKeyOfChapterAddress } from "./chapter-address"

const MAX_ROWS_READ = 50

function addableUrl(value: string | undefined): URL | undefined {
    if (!value) return undefined
    try {
        const url = new URL(value)
        const bare = url.hostname.toLowerCase().replace(/^www\./, "")
        if (!isAddableUrl(url) || isPublicSuffixHost(bare) || isOfficialHost(bare, OFFICIAL_SITES_DEFAULT)) {
            return undefined
        }
        return url
    } catch {
        return undefined
    }
}

const bareHostOf = (url: URL): string => url.hostname.toLowerCase().replace(/^www\./, "")

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// "/manga/demo" -> match "^/manga/([^/]+)/?$", template "/manga/{slug}". Undefined for a bare "/x". A volume or language
// that releases up to 0.35.3 took for the name ("/manga/demo/volume-4") is not one.
function seriesShape(mangaUrl: URL): { manga: string; urlTemplate: string; slug: string } | undefined {
    const segments = mangaUrl.pathname.split("/").filter(Boolean)
    const read = deriveChapterShape(`/${segments.join("/")}/chapter-1`)
    if (read && read.folders.length + 1 < segments.length) {
        const language = isLanguageFolder(segments.at(-1)!) ? `/${segments.at(-1)}` : ""
        return { manga: read.mangaMatch, urlTemplate: read.seriesTemplate + language, slug: read.slug }
    }
    if (segments.length < 2) return undefined
    const prefix = segments.slice(0, -1).map(escapeRegExp)
    return {
        manga: `^/${prefix.join("/")}/([^/]+)/?$`,
        urlTemplate: `/${segments.slice(0, -1).join("/")}/{slug}`,
        slug: segments.at(-1)!
    }
}

function recognitionProfile(sourceId: string, origin: string, fields: Record<string, unknown>): unknown {
    const host = new URL(origin).hostname
    return {
        profileFormat: 2,
        id: sourceId,
        name: host.replace(/^www\./, ""),
        engine: "generic",
        origin,
        domains: [host],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        ...fields
    }
}

const SERIES_TITLE_PATTERN = 'property="og:title" content="(?<title>[^"]+)"'

// Which addresses of a row may give the site its chapter pattern: only a chapter of the title's own series, any
// chapter, or none (the row is then recognised by its series pages alone).
type ChapterSource = "own-series" | "any" | "none"

// The chapter address patterns of the first of these addresses that has a recognisable chapter shape and ends at
// the chapter. With a series key, only an address on that series counts.
function chapterPatternsOf(
    addresses: Array<string | undefined>,
    host: string,
    series: string | undefined,
    titleAddresses: readonly (string | undefined)[]
): { origin: string; chapter: string; manga: string; series: Record<string, unknown> } | undefined {
    for (const address of addresses) {
        const url = addableUrl(address)
        if (!url || bareHostOf(url) !== host) continue
        const draft = draftProfileFromChapterPage({ url: url.toString(), links: [], images: [] })
        const drafted = draft?.profile as
            | { match?: { manga?: unknown; chapter?: unknown }; series?: Record<string, unknown> }
            | undefined
        const { manga, chapter } = drafted?.match ?? {}
        if (typeof manga !== "string" || typeof chapter !== "string" || !drafted?.series) continue
        const read = seriesKeyOfChapterAddress(chapter, url.pathname, "turn-on", titleAddresses)
        if (read === undefined || (series !== undefined && read !== series)) continue
        return { origin: url.origin, chapter, manga, series: drafted.series }
    }
    return undefined
}

// Address patterns read from the row: the chapter pattern from a chapter address it holds (a title pulled by
// account sync names only its series page as its source, and its read chapter apart), the series pattern from
// its series address. With no chapter address the row is still recognised by its series pages. No chapter
// list: the row stays recognition-only.
function profileFromRow(
    sourceId: string,
    manga: LibraryManga,
    host: string,
    from: ChapterSource,
    titleAddresses: readonly (string | undefined)[]
): SiteProfile | undefined {
    const candidates: unknown[] = []
    const mangaUrl = addableUrl(manga.mangaUrl)
    const shape = mangaUrl && bareHostOf(mangaUrl) === host ? seriesShape(mangaUrl) : undefined
    const seriesFromUrl = shape ? { urlTemplate: shape.urlTemplate, titlePattern: SERIES_TITLE_PATTERN } : undefined
    const ownSeries = shape && seriesSlugKey(shape.slug)
    if (from === "own-series" && ownSeries === undefined) return undefined
    const chapter =
        from === "none"
            ? undefined
            : chapterPatternsOf(
                  [manga.sourceUrl, manga.lastReadChapterUrl],
                  host,
                  from === "own-series" ? ownSeries : undefined,
                  titleAddresses
              )
    if (chapter) {
        candidates.push(
            recognitionProfile(sourceId, chapter.origin, {
                match: { manga: shape?.manga ?? chapter.manga, chapter: chapter.chapter },
                series: seriesFromUrl ?? chapter.series
            })
        )
    }
    if (mangaUrl && shape && from === "none") {
        candidates.push(
            recognitionProfile(sourceId, mangaUrl.origin, {
                match: { manga: shape.manga },
                series: seriesFromUrl
            })
        )
    }
    for (const candidate of candidates) {
        const parsed = parseProfile(candidate)
        const narrowed = parsed.ok ? narrowedSeedProfile(parsed.profile) : undefined
        if (narrowed) return narrowed
    }
    return undefined
}

// The recognition-only profile a source's library rows describe, or undefined when the build already has
// the source, its rows are lab samples, or no row names an addable https site. The most recently updated
// row decides the host; only rows on that host are read.
export async function librarySiteProfile(sourceId: string): Promise<SiteProfile | undefined> {
    if (getSourceById(sourceId) !== undefined && !isProfileSource(sourceId)) return undefined
    const rows = (await db.manga.where("sourceId").equals(sourceId).limit(MAX_ROWS_READ).toArray())
        .filter(manga => !isStillSample(manga))
        .sort((a, b) => b.updatedAt - a.updatedAt)
    let host: string | undefined
    for (const manga of rows) {
        const url = addableUrl(manga.mangaUrl) ?? addableUrl(manga.sourceUrl)
        if (url) {
            host = bareHostOf(url)
            break
        }
    }
    if (!host) return undefined
    const titleAddresses = seriesAddressesOf(rows)
    for (const from of ["own-series", "any", "none"] as const) {
        for (const manga of rows) {
            const profile = profileFromRow(sourceId, manga, host, from, titleAddresses)
            if (profile) return profile
        }
    }
    return undefined
}

export function accessPatternsOf(profile: SiteProfile): string[] {
    return [...new Set([...profile.origins, ...(profile.imageOrigins ?? [])])].filter(pattern =>
        pattern.startsWith("https://")
    )
}

// Store the derived row, only when no row exists for the id: a profile the user added or restored meanwhile
// always wins. Its chapter address came from one read chapter, so it is stored as learned: a later chapter
// page of a known title that it misses may replace it.
export async function saveLibrarySiteProfile(profile: SiteProfile): Promise<void> {
    await db.transaction("rw", db.archProfiles, async () => {
        if (await db.archProfiles.get(profile.id)) return
        const chapter = profile.match.chapter
        await putArchProfile(profile.id, profile, "seed", chapter === undefined ? [] : [chapter])
    })
}
