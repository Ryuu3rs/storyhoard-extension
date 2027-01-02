import { seriesNameFromSlug } from "@amr/source-engine"
import { CHAPTER_WORDS, pathToChapter, type SourceAdapter } from "@amr/source-sdk"
import { DETECTED_SOURCE_PREFIX } from "./config"

const MANGA_PATH_MARKERS = ["manga", "comic", "comics", "series", "manhwa", "manhua", "title", "read"]
// First path segments that name a chapter/reading context, never a title. Sites like
// MangaDex address chapters as /chapter/<opaque-id> with no series slug anywhere in the
// path, so the segments[0] fallback below would hand back "chapter" as the "slug" for
// EVERY title on the source - collapsing them all onto one record via sameHostSlug. Treat
// these as "no reliable slug" (null) instead.
const NON_TITLE_SEGMENTS = new Set(["chapter", "chapters", "chap", "viewer", "episode", "episodes", "reader"])
const WEBTOONS_HOSTNAMES = new Set(["www.webtoons.com", "webtoons.com"])

export const EXTERNAL_CHAPTER_TITLE = "External chapter"

// A chapter id with no meaning in it: a UUID or a long hex string. Its digits are never a chapter number.
export const OPAQUE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i

// Some readers keep the page in the address (/chapter/<opaque id>/<page>), so it changes on every page turn
// while the chapter stays the same. A readable slug is left alone: /chapter/<series>/12 can be chapter 12.
export function chapterUrlWithoutPage(url: string): string {
    const parsed = new URL(url)
    const segments = parsed.pathname.split("/").filter(Boolean)
    const [marker, id, page] = segments.slice(-3)
    if (
        marker === undefined ||
        id === undefined ||
        page === undefined ||
        !NON_TITLE_SEGMENTS.has(marker.toLowerCase()) ||
        !OPAQUE_ID.test(id) ||
        !/^\d{1,4}$/.test(page)
    ) {
        return url
    }
    parsed.pathname = `/${segments.slice(0, -1).join("/")}`
    parsed.hash = ""
    return parsed.toString()
}

const TRACKING_PARAMS = /^(utm_\w+|fbclid|gclid|mc_cid|mc_eid)$/i

// One key for the ways the same chapter address gets written: the case of the scheme and host, a leading www, a
// trailing slash, the order of differently named query parameters and tracking parameters do not count. Everything
// else does, a page number in the path and a hash route (#/ or #!) included, so two chapters never share a key; a
// missed match only means a clean-up keeps what it was unsure of. An address that does not parse, that is the bare
// site, or that has any other hash has no key and never matches anything.
export function chapterAddressKey(url: string): string | undefined {
    try {
        const parsed = new URL(url)
        const host = parsed.hostname.replace(/^www\./, "")
        const port = parsed.port ? `:${parsed.port}` : ""
        const path = parsed.pathname.replace(/(?<!\/)\/+$/, "")
        // Sorted by name only: the order of a repeated parameter's values can be what tells chapters apart.
        const params = [...parsed.searchParams]
            .filter(([name]) => !TRACKING_PARAMS.test(name))
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : ""
        // A plain hash (#5, #chapter=5) can name the chapter, but it can also be an anchor; with no way to tell,
        // the address gets no key.
        if (parsed.hash !== "" && !/^#[/!]/.test(parsed.hash)) return undefined
        const hash = parsed.hash
        if (path === "" && query === "" && hash === "") return undefined
        return `${parsed.protocol}//${host}${port}${path}${query}${hash}`
    } catch {
        return undefined
    }
}

const VIEW_PARAM = /^(?:img|image|quality|from|_|\w*sess(?:ion)?[-_]?id)$/i
const ID_PARAM = new RegExp(`(?:id|${CHAPTER_WORDS})(?:[-_]?no)?$`, "i")
const PAGE_HASH = /^#[!/]*(?:page|pg|p|img|image)[-_/=]?\d*$/i
const CHAPTER_HASH = new RegExp(String.raw`^#(?:[!/]+[^!/]|(?:v\d+)?(?:${CHAPTER_WORDS}|c)[-_/=]?\d)`, "i")

// What an address says behind its path that can tell one chapter from another: parameters and a hash route. The page
// number, how the page is shown, what changes with every visit and an anchor do not. A parameter nobody knows counts:
// taking two chapters for one page can mark the wrong one read.
export function chapterBehindPath({ searchParams, hash }: URL): string {
    const params = [...searchParams]
        .filter(([name]) => !TRACKING_PARAMS.test(name) && !VOLATILE_PARAMS.test(name) && !VIEW_PARAM.test(name))
        .filter(([name, value]) => /\d/.test(value) || ID_PARAM.test(name))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, value]) => `&${name}=${value}`)
    return params.join("") + (CHAPTER_HASH.test(hash) && !PAGE_HASH.test(hash) ? hash : "")
}

// The chapter page an address opens, however it is written or shown. Undefined when the address does not parse.
// `atAnyPage`: the same for every page the chapter is open at ("/chapter-12", "/chapter-12/3").
export function chapterPage(url: string, { atAnyPage = false } = {}): string | undefined {
    if (!URL.canParse(url)) return undefined
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/(?<!\/)\/+$/, "")
    return `${parsed.hostname.replace(/^www\./, "")}${atAnyPage ? pathToChapter(path) : path}${chapterBehindPath(parsed)}`
}

export function isOtherPageOfSite(url: string, other: string): boolean {
    const [page, another] = [chapterPage(url), chapterPage(other)]
    return page !== another && page?.split("/")[0] === another?.split("/")[0]
}

// A placeholder's address can be the whole site. It names no title, so nothing on the site belongs to it.
export function isSiteWideUrl(url: string): boolean {
    try {
        return new URL(url).pathname === "/"
    } catch {
        return false
    }
}

// The series in front of the first "-chapter-", which is how releases up to 0.35.3 cut it.
export const slugBeforeChapter = ({ pathname }: URL): string | undefined =>
    pathname
        .split("/")
        .findLast(Boolean)
        ?.match(/^(.+?)-chapter[-_]/i)?.[1]

// Returns null when no reliable per-title slug can be derived - callers must treat
// null as "unknown", never as a value that can match another null (see sameHostSlug).
export function deriveSlug(u: URL): string | null {
    const segments = u.pathname.split("/").filter(Boolean)
    const markerIndex = segments.findIndex(s => MANGA_PATH_MARKERS.includes(s.toLowerCase()))
    const afterMarker = markerIndex >= 0 ? segments[markerIndex + 1] : undefined
    if (afterMarker) return afterMarker
    // The series can have the word in its name: "the-last-chapter-chapter-5".
    const numbered = segments.at(-1)?.match(/^(.+?)-chapter[-_](?=\d)/i)?.[1]
    const readerStyle = numbered ?? slugBeforeChapter(u)
    if (readerStyle) return readerStyle
    // Webtoons paths are always /<locale>/<genre>/<slug>/... with no MANGA_PATH_MARKERS
    // segment, so falling back to segments[0] degenerates to the locale token ("en") for
    // EVERY Webtoons URL - making sameHostSlug() spuriously match any two Webtoons titles.
    // Use the title_no query param (unique per series, present on both the .../list?title_no=X
    // and .../<series>/episode-N/viewer?title_no=X shapes) instead, and return null - never a
    // spuriously-matchable value - when even that's absent.
    if (WEBTOONS_HOSTNAMES.has(u.hostname)) {
        const titleNo = u.searchParams.get("title_no")
        return titleNo ? `title_no:${titleNo}` : null
    }
    const first = segments[0]
    return first && !NON_TITLE_SEGMENTS.has(first.toLowerCase()) ? first : null
}

// How a source reads a series out of an address. deriveSlug only guesses from the path, and on a site that keeps its
// series under a folder of its own ("/novel/<series>/...", "/en/<series>/...") the guess is the folder, the same for
// every series there.
export type SeriesMatchers = {
    // The series id an address carries, by the source's own rule.
    seriesIdOf?: (url: string) => string | undefined
    // The part of a series id that survives the site moving the series (see SourceAdapter.normalizeSourceMangaId).
    normalizeSlug?: (slug: string) => string
}

// The registered source id a followed site gets, which is also what a detected site's id is built
// from, so promoting a detected site files its titles under the id the follow will create.
export function siteIdForHost(host: string): string {
    return (
        host
            .toLowerCase()
            .replace(/\.$/, "")
            .replace(/^www\./, "")
            .replace(/[^a-z0-9.-]/g, "-") || "site"
    )
}

export function detectedSourceIdFor(host: string): string {
    return `${DETECTED_SOURCE_PREFIX}${siteIdForHost(host)}`
}

export function seriesMatchers(source: SourceAdapter): SeriesMatchers {
    return {
        ...(source.parseMangaUrl
            ? {
                  seriesIdOf: (url: string) =>
                      URL.canParse(url) ? source.parseMangaUrl!(new URL(url))?.sourceMangaId : undefined
              }
            : {}),
        ...(source.normalizeSourceMangaId
            ? { normalizeSlug: (slug: string) => source.normalizeSourceMangaId!(slug) }
            : {})
    }
}

// The adapter-normalized (rotation-stable) slug of a URL, or null when no slug can be
// derived or parsing fails. Used only for the rotation-tolerant external-track match.
export function normalizedSlugOf(url: string, normalize: (slug: string) => string): string | null {
    try {
        const slug = deriveSlug(new URL(url))
        return slug ? normalize(slug) : null
    } catch {
        return null
    }
}

export function deriveMangaUrl(u: URL, slug: string | null): string {
    const segments = u.pathname.split("/").filter(Boolean)
    const markerIndex = segments.findIndex(s => MANGA_PATH_MARKERS.includes(s.toLowerCase()))
    const marker = markerIndex >= 0 ? segments[markerIndex] : undefined
    if (marker && segments[markerIndex + 1]) return `${u.origin}/${marker.toLowerCase()}/${segments[markerIndex + 1]}/`
    return slug ? `${u.origin}/manga/${slug}/` : u.origin
}

export function sameHostSlug(a: string, b: string): boolean {
    try {
        const ua = new URL(a)
        const ub = new URL(b)
        if (ua.hostname !== ub.hostname) return false
        const sa = deriveSlug(ua)
        // Boolean(sa) rejects null (and "") so two undeterminable slugs never match.
        return Boolean(sa) && sa === deriveSlug(ub)
    } catch {
        return false
    }
}

// Prefix match with a word-boundary check: the character immediately after the
// matched prefix must be "/" or end-of-string. A raw `url.startsWith(prefix)` treats
// ".../manga/solo-leveling" as a prefix of ".../manga/solo-leveling-ragnarok/chapter-3"
// since the substring matches with no boundary check - this rejects that false match
// while still accepting ".../manga/solo-leveling/chapter-3".
export function startsWithUrlPrefix(url: string, prefix: string): boolean {
    const trimmed = prefix.replace(/\/$/, "")
    if (!url.startsWith(trimmed)) return false
    const boundary = url[trimmed.length]
    return boundary === undefined || boundary === "/"
}

// Exported for features/library/handlers.ts's cleanup tool, which uses this to derive a
// readable placeholder title for a canonical manga record when the resolution
// ladder only has a bare sourceMangaId slug (no scraped title) - see
// resolveGroupFor in features/library/handlers.ts.
// Webtoons keys a title by its title_no, which reads as "Title No:5656"; the series slug in the path names it.
export function placeholderSlug(u: URL, slug: string | null | undefined): string {
    if (WEBTOONS_HOSTNAMES.has(u.hostname)) {
        const series = u.pathname.split("/").filter(Boolean)[2]
        if (series) return series
    }
    return slug ?? ""
}

export function humanizeSlug(slug: string): string {
    return seriesNameFromSlug(slug.replace(/\.\d{4,}$/, ""))
}

// Whether this id of a series can stand as its name: "new-tale", not "a1b2c3".
export const isNameOnly = (id: string): boolean => !OPAQUE_ID.test(id) && /^\D+$|\s/.test(humanizeSlug(id))

// Query params that vary per-visit/per-session without identifying a distinct
// chapter - excluded from the fallback chapter-key's stable-params string below so
// e.g. two visits to the same chapter with different tracking params never get
// treated as different chapters.
export const VOLATILE_PARAMS = /^(utm_\w+|fbclid|gclid|ref|referrer|page|p|pg|token|sid|session(_id)?|t|ts)$/i

// Chapter numbers run in small steps. A number more than this past everything else a title knows is a stray
// (a comment link, a widget, a typo), not a new chapter.
export const MAX_GAP = 50

// True for a chapter row recorded from a visit (see trackExternalChapter), as opposed to one a chapter list gave.
export function isVisitRow(chapterId: string): boolean {
    return chapterId.includes(":ext:")
}
