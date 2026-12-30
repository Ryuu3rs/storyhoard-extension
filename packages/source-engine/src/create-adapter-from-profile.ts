// ARCHITECTURE TRACK A - experimental.
//
// The generic engine: turns a validated Site Profile (data) into a SourceAdapter (the
// contract every downstream consumer already speaks). No profile-specific code runs here -
// only regex extraction and closed-namespace template interpolation. There is deliberately
// no eval/Function, no DRM/token/anti-scrape handshake, and no challenge-bypass: a site that
// needs those is out of scope by design (council hard-ban B1).

import {
    ADDRESS_ID_MIN,
    OPAQUE_ID_MIN,
    SourceError,
    UNNUMBERED_SORT_KEY,
    areChapterIds,
    chapterNamedFor,
    chapterNumberKey,
    isPlainerAddress,
    createOriginAllowlist,
    halvesByEnding,
    decodeHtmlEntities,
    isOnSameSite,
    isPublicHttpsUrl,
    matchesSourceDomain,
    parseChapterLabel,
    parseChapterNumber,
    sanitizePageText,
    sanitizeScrapedText,
    type FurtherRead,
    type ListChaptersInput,
    type ResolveChapterInput,
    type ResolveMangaInput,
    type ResolvedChapter,
    type ResolvedPage,
    type SourceAdapter,
    type SourceChapter,
    type SourceContext,
    type SourceManga,
    type SourceManifest,
    type SourcePageMatch,
    type SourceSearchResult
} from "@amr/source-sdk"
import { addressNumberText } from "./address-number"
import { isInAnotherFile, readChapterAddress } from "./draft"
import { highestOf, isWholeList, namedList, pageNumberOf, plainData, withoutStrays } from "./further-list"
import { interpolate } from "./interpolate"
import { OG_IMAGE_COVER_PATTERN, ogImageFrom } from "./page-cover"
import { tidySeriesTitle } from "./series-title"
import { decodeSlug, seriesNameFromSlug, slugPattern, stripSlugHash } from "./slug"
import type { SiteProfile } from "./profile-schema"

// Upper bound on raw regex matches examined per fetched page, so a hostile or oversized page cannot
// turn one regex pass into an unbounded loop. Duplicate and foreign links count here, chapters do not.
const MAX_ITEMS_PER_PAGE = 50_000

// Upper bound on the chapters one listing returns. When a list is longer, the highest-numbered
// (newest) chapters are kept and the cut is logged.
const MAX_CHAPTERS_PER_LIST = 5000

// The words of a link, from behind its address up to the next chapter. They are read for every link of a list, so each
// part of a page is looked at once and the expressions take no longer the stranger it is written.
const MAX_LINK_TEXT = 2000
const LINK_TEXT = /^[^<>]*>([\s\S]*?)<\/a>/i
const TAGS_AND_SPACES = /(?:<[^<>]*>|\s)+/g

// A chapter's own title follows "Ch.N - ", so the whole label still fits the page-text cap.
const MAX_CHAPTER_TITLE_LENGTH = 120

// Titles and labels come from the site's own markup, so they pass the same page-text rules as a detected
// page: one line, no direction overrides or invisible characters, length capped.
function scrapedTitle(raw: string | undefined, maxLength?: number): string {
    return raw ? sanitizePageText(sanitizeScrapedText(raw), maxLength) : ""
}

// A separator between the parts of a page title: a dash, colon, bar, middle dot, bullet or guillemet with
// spaces on both sides, or a bare bar. "Re:Monster" and "Spider-Man" are not split.
const TITLE_PART_MARKS = String.fromCharCode(0x2013, 0x2014, 0x00b7, 0x2022, 0x00bb)
const TITLE_PART_SEPARATOR = new RegExp(String.raw`(\s+[-:|${TITLE_PART_MARKS}]{1,2}\s+|\s*\|\s*)`)

const nameKey = (value: string): string => value.toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, "")

// The keys a title part naming the site itself has: each of its domains with and without the suffix
// ("reader-demo.net" -> "readerdemonet", "readerdemo"). Not the profile's name: a site added from one of
// its pages can be named after the series that page showed.
export function siteNameKeys(profile: Pick<SiteProfile, "domains">): Set<string> {
    const keys = new Set<string>()
    for (const domain of profile.domains) {
        const bare = domain.toLowerCase().replace(/^www\./, "")
        keys.add(nameKey(bare))
        keys.add(nameKey(bare.replace(/\.[^.]+$/, "")))
    }
    keys.delete("")
    return keys
}

// A series page's og:title names the site too ("Solo Leveling | Reader Demo"). Parts at either end that are
// only the site's name are taken off; the rest of the title is kept as written. A title that is nothing but
// the site's name is left alone.
export function withoutSiteName(title: string, keys: ReadonlySet<string>): string {
    const parts = title.split(TITLE_PART_SEPARATOR)
    while (parts.length >= 3 && keys.has(nameKey(parts[parts.length - 1] ?? ""))) parts.splice(-2)
    while (parts.length >= 3 && keys.has(nameKey(parts[0] ?? ""))) parts.splice(0, 2)
    return parts.join("").trim() || title
}

function slugTitle(slug: string): string {
    return sanitizePageText(seriesNameFromSlug(slug)) || sanitizePageText(slug)
}

// A number an address spells out, unless it can be an internal id: some sites put a site-wide chapter id where the
// number would be ("/chapter-664275"). `idsFrom`: how high it has to be to count as one.
function chapterNumberFromUrl(url: URL, profile: SiteProfile, idsFrom = ADDRESS_ID_MIN): string | undefined {
    const number = profile.match.chapter ? addressNumberText(profile.match.chapter, url.pathname) : undefined
    return number === undefined || Number.parseFloat(number) >= idsFrom ? undefined : number
}

// The number of a chapter link in a list: read from its address like a visit to it, or as the list pattern captured it
// when the chapter pattern reads something else there.
function chapterNumberFromLink(raw: string | undefined, chapterUrl: string, profile: SiteProfile): string | undefined {
    if (!raw || Number.parseFloat(raw) >= OPAQUE_ID_MIN) return undefined
    const url = new URL(chapterUrl)
    const { chapter } = profile.match
    const read = chapter ? new RegExp(chapter).exec(url.pathname)?.[2] : undefined
    if (chapter && read !== undefined && !readChapterAddress(chapter, url.pathname)) return undefined
    if (read === raw) return chapterNumberFromUrl(url, profile, OPAQUE_ID_MIN)
    return raw.replace(/^(\d+)[-_](\d+)$/, "$1.$2")
}

// The chapter number a link's visible text names ("Ch. 86", "Chapter 70: Title"), as the same decimal
// string the URL path produces. Undefined when the text names none (a "Latest" or "Read first" link).
function chapterNumberFromText(rawText: string | undefined): string | undefined {
    if (!rawText) return undefined
    const { number } = parseChapterLabel(sanitizeScrapedText(rawText))
    return number === undefined ? undefined : String(number)
}

function originOf(profile: SiteProfile): string {
    return profile.origin.replace(/\/$/, "")
}

function absolute(url: string, origin: string): string {
    try {
        return new URL(url, origin).toString()
    } catch {
        return url
    }
}

// First capture: a named group `title`/`cover`/`url` if the pattern declares one, else group 1.
function firstCapture(pattern: string, html: string, named?: string): string | undefined {
    const m = new RegExp(pattern).exec(html)
    if (!m) return undefined
    if (named && m.groups?.[named] !== undefined) return m.groups[named]
    return m[1]
}

// Item patterns take either quote for the end of an address, so an apostrophe in one ("the-hero's-tale") is kept out of
// their way under a character no address has.
const APOSTROPHE = "\u0001"
const hidingApostrophes = (html: string): string =>
    html.replace(/\bhref\s*=\s*"[^"<>]*"/gi, link => link.replace(/'|&(?:#0*39|#x0*27|apos);/gi, APOSTROPHE))

function* globalMatches(pattern: string, html: string): Generator<RegExpExecArray> {
    const re = new RegExp(pattern, new RegExp(pattern).flags.includes("g") ? undefined : "g")
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
        yield m
        if (m.index === re.lastIndex) re.lastIndex++
    }
}

function captureGroupCount(pattern: string): number {
    try {
        return (new RegExp(`${pattern}|`).exec("")?.length ?? 1) - 1
    } catch {
        return 0
    }
}

// A profile with no chapter list whose chapter addresses carry only the chapter's own id: nothing in a
// chapter address names its series, so its chapters are the links its series page makes to chapter pages.
export function listsChaptersFromSeriesLinks(profile: Pick<SiteProfile, "list" | "match">): boolean {
    return !profile.list && profile.match.chapter !== undefined && captureGroupCount(profile.match.chapter) === 0
}

// True when the engine can read a profile's chapter list in the background.
export function profileListsChapters(profile: Pick<SiteProfile, "list" | "match">): boolean {
    return profile.list !== undefined || listsChaptersFromSeriesLinks(profile)
}

function slugFromUrl(url: URL, profile: SiteProfile): string | undefined {
    const chapter = profile.match.chapter ? readChapterAddress(profile.match.chapter, url.pathname) : null
    if (chapter?.[1]) return chapter[1]
    const manga = url.pathname.match(new RegExp(profile.match.manga))
    return manga?.[1]
}

function makeManga(
    profile: SiteProfile,
    slug: string,
    title: string,
    coverUrl: string | undefined,
    now: number,
    // The real series URL when one is in hand (the user opened it). Needed for sites whose
    // series URL can't be rebuilt from a bare slug (query-param identity, genre segments, etc.)
    // so listChapters later fetches the right page instead of the bare origin.
    explicitUrl?: string
): SourceManga {
    const seriesUrl =
        explicitUrl ??
        (profile.series.urlTemplate
            ? absolute(interpolate(profile.series.urlTemplate, { slug }), originOf(profile))
            : `${originOf(profile)}/`)
    return {
        manga: {
            id: `${profile.id}:manga:${slug}`,
            title,
            normalizedTitle: title.toLocaleLowerCase("en"),
            ...(coverUrl ? { coverUrl } : {}),
            authors: [],
            status: "unknown",
            addedAt: now,
            updatedAt: now
        },
        sourceId: profile.id,
        sourceMangaId: slug,
        url: seriesUrl
    }
}

// `halfNamedBy` says which half chapter a link's own text names for an address read as a whole number, if any.
export function createAdapterFromProfile(
    profile: SiteProfile,
    halfNamedBy?: (label: string, address: string, read: number) => number | undefined
): SourceAdapter {
    const ORIGIN = originOf(profile)
    const headers = {
        "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"
    }
    const language = profile.languages[0]!

    // A cover URL comes out of a regex over untrusted page HTML, and the extension later fetches it.
    // Only an https URL on one of the profile's own origins (or image hosts), or on a public host under the
    // site's own (cdn.reader.example for www.reader.example), is kept; anything else (another site, a
    // loopback/private address, a non-https scheme) is dropped, so a page cannot aim the cover fetch at a
    // site the user never added.
    const isOwnOrigin = (() => {
        try {
            return createOriginAllowlist([...profile.origins, ...(profile.imageOrigins ?? [])])
        } catch {
            return () => false
        }
    })()
    function safeCoverUrl(raw: string | undefined): string | undefined {
        if (!raw) return undefined
        try {
            const url = new URL(decodeHtmlEntities(raw), ORIGIN)
            if (url.protocol !== "https:") return undefined
            const sameSite = isPublicHttpsUrl(url) && isOnSameSite(url.hostname, new URL(ORIGIN).hostname)
            return isOwnOrigin(url.origin) || sameSite ? url.toString() : undefined
        } catch {
            return undefined
        }
    }

    // A chapter or search-result URL comes out of a regex over untrusted page HTML (an ad, a comment
    // or a sidebar can carry any link) and is stored, shown and later opened as part of this source.
    // Only an http(s) URL on one of the profile's own origins is kept, so a page cannot plant a "new
    // chapter" or a search result on a host the user never added.
    const isChapterOrigin = (() => {
        try {
            return createOriginAllowlist([profile.origin, ...profile.origins])
        } catch {
            return () => false
        }
    })()
    function ownChapterUrl(raw: string): string | undefined {
        try {
            const url = new URL(raw, ORIGIN)
            const web = url.protocol === "https:" || url.protocol === "http:"
            return web && isChapterOrigin(url.origin) ? url.toString() : undefined
        } catch {
            return undefined
        }
    }

    // A title keeps the address it was read at. When that is this site's other one (with or without "www.") and the
    // source may not reach it, its pages are asked for at the address the site was added with.
    function reachable(address: string): string {
        const url = new URL(address)
        const { hostname } = new URL(ORIGIN)
        const other = hostname.startsWith("www.") ? hostname.slice(4) : `www.${hostname}`
        if (url.hostname !== other || isChapterOrigin(url.origin)) return address
        url.hostname = hostname
        return url.toString()
    }

    // The series a chapter page belongs to: the first link on it to one of this source's series pages,
    // on the source's own origins, plus the chapter number the page title names.
    function parentSeriesOf(
        html: string,
        chapterUrl: URL
    ): { slug: string; url: string; number: string | undefined } | undefined {
        const seriesPath = new RegExp(profile.match.manga)
        let scanned = 0
        for (const m of globalMatches(`<a\\b[^>]*?\\bhref\\s*=\\s*["']([^"'#]+)`, html)) {
            if (++scanned > MAX_ITEMS_PER_PAGE) break
            const raw = m[1]
            if (!raw) continue
            let url: URL
            try {
                url = new URL(raw.replace(/&amp;/g, "&"), chapterUrl)
            } catch {
                continue
            }
            if (!ownChapterUrl(url.toString())) continue
            const slug = url.pathname.match(seriesPath)?.[1]
            if (!slug) continue
            const pageTitle =
                firstCapture(`<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)`, html) ??
                firstCapture(`<title[^>]*>([^<]+)</title>`, html)
            return { slug, url: url.toString(), number: chapterNumberFromText(pageTitle) }
        }
        return undefined
    }

    const manifest: SourceManifest = {
        id: profile.id,
        name: profile.name,
        domains: profile.domains,
        languages: profile.languages,
        capabilities: profile.capabilities,
        requestRateLimit: profile.requestRateLimit,
        fixtureVersion: 1,
        homepage: ORIGIN,
        ...(profile.imageOrigins ? { imageOrigins: profile.imageOrigins } : {})
    }

    const ownNameKeys = siteNameKeys(profile)
    // The series page's own heading, when it has one, says which words of a padded share title are the name.
    const seriesTitle = (html: string, slug: string): string => {
        const title = scrapedTitle(firstCapture(profile.series.titlePattern, html, "title"))
        if (!title) return ""
        const heading = scrapedTitle(firstCapture(String.raw`<h1\b[^>]*>([\s\S]{0,2000}?)</h1>`, html))
        return tidySeriesTitle(withoutSiteName(title, ownNameKeys), { heading, slug })
    }

    async function fetchSeries(slug: string, seriesUrl: string, context: SourceContext) {
        const html = await context.request.getText(new URL(seriesUrl), { headers })
        const title = seriesTitle(html, slug) || slugTitle(slug)
        const pattern = profile.series.coverPattern ?? OG_IMAGE_COVER_PATTERN
        const rawCover = pattern === OG_IMAGE_COVER_PATTERN ? ogImageFrom(html) : firstCapture(pattern, html, "cover")
        return { title, coverUrl: safeCoverUrl(rawCover) }
    }

    const textNumbered = profile.numberSource !== undefined && profile.numberSource !== "url"

    // The chapters one page of HTML lists, by the profile's itemPattern (or itemTextPattern for a
    // text-numbered profile). Shared by the fetched list and the list read from a rendered tab, so
    // both apply the same number, origin and de-duplication rules. `seen` carries chapter numbers
    // already taken on earlier pages of the same list. A link that is a chapter more plainly than the one that took
    // its number takes that one's place, and so does one written like the chapter the site was added from.
    // `inData`: read every quoted address it takes instead of the links. There are no words beside those, so what a link
    // already listed stays as it is.
    function extractChaptersFromHtml(
        html: string,
        scope: { slug: string; parentId: string },
        seen: Map<string, SourceChapter> = new Map(),
        inData?: (address: string) => boolean
    ): SourceChapter[] {
        const list = profile.list
        if (!list) return []
        const { slug, parentId } = scope
        // A literal `{slug}` token in the item pattern becomes this series' own slug, so a page
        // that also lists other titles' chapters (a "latest updates" sidebar) never leaks in.
        // numberSource "text"/"title": the URL holds only an internal chapter id, so each chapter's
        // number is read from its link's visible text instead. Links whose text names no chapter
        // ("Read first", "Latest") are skipped.
        const itemPattern = (textNumbered ? (list.itemTextPattern ?? list.itemPattern) : list.itemPattern).replaceAll(
            "{slug}",
            () => slugPattern(slug).replaceAll("'", `['${APOSTROPHE}]`)
        )
        const chapters: SourceChapter[] = []
        const items: { m: RegExpExecArray; chapterUrl: string }[] = []
        if (inData && (textNumbered || !itemPattern.startsWith("href="))) return []
        const page = hidingApostrophes(html)
        for (const m of globalMatches(inData ? itemPattern.slice("href=".length) : itemPattern, page)) {
            const chapterUrl = m.groups?.chapterUrl?.replaceAll(APOSTROPHE, "'") ?? ""
            if (items.push({ m, chapterUrl }) === MAX_ITEMS_PER_PAGE) break
        }
        const halfOf = halvesByEnding(items.map(({ chapterUrl }) => chapterUrl))
        // One address is one chapter: a picture or "Latest" can link to it too, and only another link name it a half.
        const halfAt = new Map<string, string>()
        const pageOf = (url: string) => url.replace(/\/$/, "")
        // Addresses that hold a number as high as an id, by the number their links name.
        const namedAt = new Map<string, string>()
        let areIds: boolean | undefined
        // The same of the ones a chapter can have too, which are ids only when the list as a whole shows it.
        const shortNamedAt = new Map<string, number>()
        const listed = [...seen.values()].map(({ url, sortKey }) => ({
            inAddress: parseChapterNumber(chapterNumberFromUrl(new URL(url), profile)),
            chapter: sortKey
        }))
        const linked = inData ? new Set([...seen].flatMap(([key, { url }]) => [key, pageOf(url)])) : undefined
        // No word names a chapter there, so such a number counts only on a site whose links count that far.
        const mayNumber = !inData || [...seen.values()].some(({ sortKey }) => sortKey >= ADDRESS_ID_MIN)
        const links = items.flatMap(({ m, chapterUrl }, i) => {
            const ownUrl = chapterUrl ? ownChapterUrl(chapterUrl) : undefined
            if (!ownUrl || inData?.(ownUrl) === false) return []
            const raw = m.groups?.chapterNumber
            const read = textNumbered
                ? chapterNumberFromText(m.groups?.chapterText)
                : chapterNumberFromLink(raw, ownUrl, profile)
            const mayBeId = !textNumbered && Number.parseFloat(raw ?? "") >= ADDRESS_ID_MIN
            if ((!read && !mayBeId) || (mayBeId && !mayNumber)) return []
            if (!textNumbered) {
                const start = m.index + m[0].length
                const end = Math.min(items[i + 1]?.m.index ?? page.length, start + MAX_LINK_TEXT)
                const words = inData ? "" : (LINK_TEXT.exec(page.slice(start, end))?.[1] ?? "")
                const label = decodeHtmlEntities(words.replace(TAGS_AND_SPACES, " "))
                const named = mayBeId ? chapterNumberFromText(label) : undefined
                if (named !== undefined) {
                    areIds = areIds !== false && Number(named) !== Math.trunc(Number.parseFloat(raw!))
                    if (!namedAt.has(pageOf(ownUrl))) namedAt.set(pageOf(ownUrl), named)
                }
                const inAddress = mayBeId ? undefined : parseChapterNumber(raw)
                const chapter = inAddress === undefined ? undefined : chapterNamedFor(label, inAddress)
                if (chapter !== undefined) {
                    listed.push({ inAddress, chapter })
                    if (!shortNamedAt.has(pageOf(ownUrl))) shortNamedAt.set(pageOf(ownUrl), chapter)
                }
                const half = read && (halfOf(ownUrl, Number(read)) ?? halfNamedBy?.(label, ownUrl, Number(read)))
                if (half) halfAt.set(pageOf(ownUrl), String(half))
            }
            return [{ m, ownUrl, read, mayBeId }]
        })
        const areShortIds = !textNumbered && areChapterIds(listed)
        for (const { m, ownUrl, mayBeId, ...link } of links) {
            const page = pageOf(ownUrl)
            const numStr = areShortIds
                ? (namedAt.get(page) ?? shortNamedAt.get(page)?.toString())
                : mayBeId && areIds
                  ? namedAt.get(page)
                  : (halfAt.get(page) ?? link.read)
            if (!numStr || linked?.has(page) || linked?.has(chapterNumberKey(numStr))) continue
            const held = seen.get(chapterNumberKey(numStr))
            const isOwnForm = held && isInAnotherFile(itemPattern, held.url) && !isInAnotherFile(itemPattern, ownUrl)
            if (held && (textNumbered || !(isOwnForm || isPlainerAddress(ownUrl, held.url, held.sortKey)))) continue
            const chapterTitle = scrapedTitle(m.groups?.chapterTitle, MAX_CHAPTER_TITLE_LENGTH)
            const chapter: SourceChapter = {
                id: `${profile.id}:chapter:${slug}:${numStr}`,
                mangaId: parentId,
                sourceId: profile.id,
                sourceChapterId: numStr,
                title: chapterTitle ? `Ch.${numStr} - ${chapterTitle}` : `Ch.${numStr}`,
                url: ownUrl,
                sortKey: parseChapterNumber(numStr) ?? UNNUMBERED_SORT_KEY,
                language
            }
            if (held) {
                Object.assign(held, chapter)
                continue
            }
            seen.set(chapterNumberKey(numStr), chapter)
            chapters.push(chapter)
        }
        return chapters
    }

    // Keep the newest MAX_CHAPTERS_PER_LIST chapters of a list that grew past the cap.
    function capChapterList(chapters: SourceChapter[], context?: SourceContext): SourceChapter[] {
        if (chapters.length <= MAX_CHAPTERS_PER_LIST) return chapters
        context?.logger.warn("Chapter list truncated to the newest chapters", {
            sourceId: profile.id,
            found: chapters.length,
            kept: MAX_CHAPTERS_PER_LIST
        })
        const rank = (chapter: SourceChapter): number =>
            Number.isFinite(chapter.sortKey) ? chapter.sortKey : Number.NEGATIVE_INFINITY
        const kept = new Set([...chapters].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_CHAPTERS_PER_LIST))
        return chapters.filter(chapter => kept.has(chapter))
    }

    const fromSeriesLinks = listsChaptersFromSeriesLinks(profile)
    const chapterPath = profile.match.chapter ? new RegExp(profile.match.chapter) : undefined

    function linkTarget(raw: string | undefined, base: URL): URL | undefined {
        if (!raw) return undefined
        try {
            const url = new URL(raw.replace(/&amp;/g, "&"), base)
            return ownChapterUrl(url.toString()) ? url : undefined
        } catch {
            return undefined
        }
    }

    // The chapters a page links to: each link to one of this source's chapter pages, numbered from its
    // visible text. A link whose text names no chapter number is skipped. The link text is bounded, so a
    // page with an unclosed link cannot make the scan quadratic.
    function chaptersLinkedFrom(
        html: string,
        pageUrl: URL,
        scope: { slug: string; parentId: string }
    ): SourceChapter[] {
        const chapters: SourceChapter[] = []
        const seen = new Set<string>()
        let scanned = 0
        for (const m of globalMatches(
            String.raw`<a\b[^>]*?\bhref\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,8000}?)</a>`,
            html
        )) {
            if (++scanned > MAX_ITEMS_PER_PAGE) break
            const url = linkTarget(m[1], pageUrl)
            if (!url || !chapterPath?.test(url.pathname)) continue
            const numStr = chapterNumberFromText(m[2])
            if (!numStr || seen.has(chapterNumberKey(numStr))) continue
            seen.add(chapterNumberKey(numStr))
            chapters.push({
                id: `${profile.id}:chapter:${scope.slug}:${numStr}`,
                mangaId: scope.parentId,
                sourceId: profile.id,
                sourceChapterId: numStr,
                title: `Ch.${numStr}`,
                url: url.toString(),
                sortKey: parseChapterNumber(numStr) ?? UNNUMBERED_SORT_KEY,
                language
            })
        }
        return chapters
    }

    // A series page that shows only some chapters and loads the rest from a "show all" address under the
    // series' own path names that address in a link or a load attribute. The first such address on this
    // source's own origins is the full list.
    function fullListUrl(html: string, seriesUrl: URL, slug: string): URL | undefined {
        let seriesPath = seriesUrl.pathname
        try {
            if (profile.series.urlTemplate) {
                seriesPath = new URL(absolute(interpolate(profile.series.urlTemplate, { slug }), ORIGIN)).pathname
            }
        } catch {
            // The page's own address stands in for a template that does not build.
        }
        const prefix = `${seriesPath.replace(/\/+$/, "")}/`
        let scanned = 0
        for (const m of globalMatches(String.raw`\b(?:hx-get|data-url|data-href|href)\s*=\s*["']([^"'#]+)`, html)) {
            if (++scanned > MAX_ITEMS_PER_PAGE) break
            const url = linkTarget(m[1], seriesUrl)
            if (!url || !url.pathname.startsWith(prefix) || chapterPath?.test(url.pathname)) continue
            if (/chapter/i.test(url.pathname.slice(prefix.length))) return url
        }
        return undefined
    }

    async function listFromSeriesLinks(input: ListChaptersInput, context: SourceContext): Promise<SourceChapter[]> {
        const scope = { slug: input.manga.sourceMangaId, parentId: input.manga.manga.id }
        const seriesUrl = new URL(reachable(input.manga.url))
        const html = await context.request.getText(seriesUrl, { headers })
        const fullUrl = fullListUrl(html, seriesUrl, scope.slug)
        if (fullUrl) {
            try {
                const full = chaptersLinkedFrom(await context.request.getText(fullUrl, { headers }), fullUrl, scope)
                if (full.length > 0) return capChapterList(full, context)
            } catch (error) {
                context.logger.warn("Full chapter list could not be read; using the series page", {
                    sourceId: profile.id,
                    error: error instanceof Error ? error.message : String(error)
                })
            }
        }
        return capChapterList(chaptersLinkedFrom(html, seriesUrl, scope), context)
    }

    // The links are the list while they reach what the caller holds. When they do not, the page's own data is read, and
    // then the address it names for its list. It ends at the first of them that reaches what is held; when none does,
    // everything found is kept. A page that links no chapter can name a few by the way, so there only what looks like a
    // whole list ends the search. `found` holds the links and takes in what the others add.
    async function lookFurther(
        html: string,
        pageUrl: URL,
        scope: { slug: string; parentId: string },
        found: Map<string, SourceChapter>,
        { knownLatestSortKey: known, further }: ListChaptersInput,
        context: SourceContext
    ): Promise<SourceChapter[]> {
        // Where a script builds the list, chapters the plain page has in a file of their own are not that list.
        const readAll = () => {
            const all = [...found.values()]
            const { list, listSource } = profile
            if (listSource !== "tab" || !list || !all.every(({ url }) => isInAnotherFile(list.itemPattern, url)))
                return all
            found.clear()
            return []
        }
        let list = readAll()
        const links = highestOf(list, known)
        const linked = list.length
        const read: FurtherRead = { links, cheaper: links }
        let top = links
        const isEnough = () => top >= (known ?? 0) && (links < 0 ? isWholeList(list) : top > links || !further?.isShort)
        const takeData = (text: string, step: "data" | "address") => {
            extractChaptersFromHtml(plainData(text), scope, found, further?.isOwn ?? (() => true))
            list = withoutStrays(readAll(), Math.max(known ?? -1, links))
            const end = highestOf(list, known)
            if (end > top) Object.assign(read, { cheaper: top, step })
            top = end
        }
        if (!isEnough()) {
            takeData(html, "data")
            const isDone = isEnough() && !further?.isPastData
            const address = isDone ? undefined : listAddressIn(html, pageUrl)
            if (address && further?.mayAsk === false) read.address = "unasked"
            else if (address) {
                read.address = "nothing"
                const before = top
                try {
                    const answer = `${await context.request.getText(address, { headers, once: true })}</a>`
                    const added = extractChaptersFromHtml(answer, scope, found).length
                    takeData(answer, "address")
                    if (top > before) {
                        read.address = "more"
                        // Where only the next page is named, one as full as the first need not be the last.
                        const page = pageNumberOf(address)
                        const next = page && listAddressIn(answer, pageUrl)
                        if (page && ((page === 2 && added >= linked) || (next && (pageNumberOf(next) ?? 0) > page)))
                            read.goesOn = true
                    }
                } catch (error) {
                    read.address = error instanceof SourceError && error.code === "not-found" ? "gone" : "failed"
                    context.logger.warn("The rest of a chapter list could not be read", {
                        sourceId: profile.id,
                        error: error instanceof Error ? error.message : String(error)
                    })
                }
            }
        }
        further?.onRead?.(read)
        return links < 0 && profile.listSource === "tab" && !isWholeList(list) ? [] : list
    }

    function listAddressIn(html: string, pageUrl: URL): URL | undefined {
        return namedList(html, pageUrl, raw => {
            const url = linkTarget(raw, pageUrl)
            return url && isChapterOrStem(url.pathname) ? undefined : url
        })
    }

    // Whether an address is a chapter's, or becomes one once a script puts a number behind it. Many sites answer such a
    // stem with some page, and one of a chapter names its neighbours. The folder of all chapters can be the list.
    function isChapterOrStem(path: string): boolean {
        const chapter = profile.match.chapter
        if (!chapter) return false
        const isOneChapter = /\/(?:chapter|episode)\/?$/i.test(path)
        const joints = isOneChapter ? ["", "-", "_", "/"] : /[^/]$/.test(path) ? ["", "-", "_"] : []
        return (
            !!readChapterAddress(chapter, path) || joints.some(joint => readChapterAddress(chapter, `${path}${joint}1`))
        )
    }

    return {
        manifest,

        // A list built in the browser is read by rendering its page in a background tab.
        ...(profile.listSource === "tab" ? { chapterListViaMangaPageTab: true } : {}),

        // The page a background tab renders to read a JS-built list: the list URL when the profile
        // names one, else the series page.
        chapterListRenderUrl(sourceMangaId: string, mangaUrl: string): string {
            const template = profile.list?.urlTemplate
            if (!template) return reachable(mangaUrl)
            try {
                return absolute(interpolate(template, { slug: sourceMangaId }), ORIGIN)
            } catch {
                return reachable(mangaUrl)
            }
        },

        match(url: URL): SourcePageMatch {
            if (!matchesSourceDomain(url.hostname, profile.domains)) return "none"
            if (profile.match.chapter && readChapterAddress(profile.match.chapter, url.pathname)) return "chapter"
            if (new RegExp(profile.match.manga).test(url.pathname)) return "manga"
            return "none"
        },

        chapterNumberOf(url: URL): number | undefined {
            return textNumbered ? undefined : parseChapterNumber(chapterNumberFromUrl(url, profile))
        },

        // A site that appends a per-series hash to its slugs can change that hash, moving the series to a
        // new address. The slug without the hash names the series across that move. A leading code is never
        // cut here: a title is only ever matched on what names it exactly.
        normalizeSourceMangaId(sourceMangaId: string): string {
            return stripSlugHash(decodeSlug(sourceMangaId)).toLocaleLowerCase("en")
        },

        parseMangaUrl(url: URL): { sourceMangaId: string; mangaUrl: string } | null {
            if (!matchesSourceDomain(url.hostname, profile.domains)) return null
            const slug = slugFromUrl(url, profile)
            if (!slug) return null
            try {
                const mangaUrl = profile.series.urlTemplate
                    ? absolute(interpolate(profile.series.urlTemplate, { slug }), ORIGIN)
                    : url.toString()
                return { sourceMangaId: slug, mangaUrl }
            } catch {
                return null
            }
        },

        async resolveManga(input: ResolveMangaInput, context: SourceContext): Promise<SourceManga> {
            const slug = input.url ? slugFromUrl(input.url, profile) : input.sourceMangaId
            if (!slug) throw new SourceError("invalid-input", `A valid ${profile.name} manga URL is required`)
            const seriesUrl =
                (input.url && reachable(input.url.toString())) ??
                (profile.series.urlTemplate
                    ? absolute(interpolate(profile.series.urlTemplate, { slug }), ORIGIN)
                    : undefined)
            if (!seriesUrl) throw new SourceError("invalid-input", "Cannot build a series URL for this id")
            const { title, coverUrl } = await fetchSeries(slug, seriesUrl, context)
            return makeManga(profile, slug, title, coverUrl, context.now(), seriesUrl)
        },

        async resolveCover(input: ResolveMangaInput, context: SourceContext): Promise<string | undefined> {
            return (await this.resolveManga(input, context)).manga.coverUrl
        },

        async findSeriesBySlug(slug: string, context: SourceContext) {
            if (!profile.series.urlTemplate || !slug.trim()) return null
            let seriesUrl: string
            try {
                seriesUrl = absolute(interpolate(profile.series.urlTemplate, { slug }), ORIGIN)
            } catch {
                return null
            }
            let html: string
            try {
                html = await context.request.getText(new URL(seriesUrl), { headers })
            } catch (error) {
                if (error instanceof SourceError && error.code === "not-found") return null
                throw error
            }
            const title = seriesTitle(html, slug)
            return title ? { sourceMangaId: slug, url: seriesUrl, title } : null
        },

        async listChapters(input: ListChaptersInput, context: SourceContext): Promise<SourceChapter[]> {
            if (fromSeriesLinks) return listFromSeriesLinks(input, context)
            const list = profile.list
            if (!list) return []
            const slug = input.manga.sourceMangaId
            const listUrl = list.urlTemplate
                ? absolute(interpolate(list.urlTemplate, { slug }), ORIGIN)
                : reachable(input.manga.url)
            const scope = { slug, parentId: input.manga.manga.id }
            const pagination = list.pagination
            const maxPages = pagination ? pagination.maxPages : 1
            const seenNums = new Map<string, SourceChapter>()
            let pages = ""
            for (let page = 1; page <= maxPages; page++) {
                const pageUrl = new URL(listUrl)
                if (pagination) pageUrl.searchParams.set(pagination.param, String(page))
                let html: string
                try {
                    html = await context.request.getText(pageUrl, { headers })
                } catch (error) {
                    if (pages && error instanceof SourceError && error.code === "request-limit") break
                    throw error
                }
                // Closed, so a page that ends inside a link takes no words from the next one.
                pages += `${html}</a>`
                // Stop once a page yields no new chapters (end of pagination).
                if (pagination && extractChaptersFromHtml(html, scope, seenNums).length === 0) break
            }
            // Read as one page: what names a half can be on another page than its other links.
            const found = new Map<string, SourceChapter>()
            extractChaptersFromHtml(pages, scope, found)
            return capChapterList(await lookFurther(pages, new URL(listUrl), scope, found, input, context), context)
        },

        // The same extraction over HTML the caller already holds (a page rendered in a tab), with no
        // request made. One page only: a rendered list is not paginated by the engine.
        listChaptersFromHtml(input: ListChaptersInput, html: string): SourceChapter[] {
            const scope = { slug: input.manga.sourceMangaId, parentId: input.manga.manga.id }
            if (fromSeriesLinks)
                return capChapterList(chaptersLinkedFrom(html, new URL(reachable(input.manga.url)), scope))
            return capChapterList(extractChaptersFromHtml(html, scope))
        },

        async resolveChapter(input: ResolveChapterInput, context: SourceContext): Promise<ResolvedChapter> {
            if (!input.url) throw new SourceError("invalid-input", "A chapter URL is required")
            const chapterMatch = profile.match.chapter
                ? input.url.pathname.match(new RegExp(profile.match.chapter))
                : null
            let slug = chapterMatch?.[1] ?? slugFromUrl(input.url, profile)
            let seriesUrl: string | undefined
            let pageNumber: string | undefined
            if (!slug) {
                // The address names only the chapter, so the series is the one the chapter page links back to.
                const parent = parentSeriesOf(await context.request.getText(input.url, { headers }), input.url)
                if (!parent) throw new SourceError("unsupported-url", `Not a recognised ${profile.name} chapter URL`)
                slug = parent.slug
                seriesUrl = parent.url
                pageNumber = parent.number
            }
            // A chapter regex with no number group (the migration seed uses these where the URL
            // carries no chapter number) is UNNUMBERED, keyed by its path - never "1", which would
            // collide with the real Chapter 1 and let a capture clobber its read progress.
            // A text-numbered profile's URL group, or one sized like an internal id, is never a number:
            // the chapter is keyed by that id and left unnumbered until the caller supplies the number it read.
            // A chapter page read for its series link names its own number in its title.
            const num = textNumbered ? undefined : (chapterNumberFromUrl(input.url, profile) ?? pageNumber)
            const chapterKey = num ?? chapterMatch?.[2] ?? input.url.pathname

            const now = context.now()
            const manga = makeManga(profile, slug, slugTitle(slug), undefined, now, seriesUrl)
            const chapterId = `${profile.id}:chapter:${slug}:${chapterKey}`
            const chapter: SourceChapter = {
                id: chapterId,
                mangaId: manga.manga.id,
                sourceId: profile.id,
                sourceChapterId: chapterKey,
                title: num === undefined ? "Chapter" : `Ch.${num}`,
                url: input.url.toString(),
                sortKey: parseChapterNumber(num) ?? UNNUMBERED_SORT_KEY,
                language
            }

            // Image extraction only when the profile declares `pages`. A shipped (format-2) profile
            // omits it: the on-site panel reads the user's own already-rendered tab, so the engine
            // never fetches or extracts page images - resolveChapter is inert and returns no pages.
            // Only an arch-only sideload "Classic reader" profile carries `pages`.
            if (!profile.pages) return { manga, chapter, pages: [] }

            const html = await context.request.getText(input.url, { headers })
            let pageUrls: string[] = []
            for (const pattern of profile.pages.imagePatterns) {
                const found: string[] = []
                for (const m of globalMatches(pattern, html)) {
                    const url = m.groups?.url ?? m[1]
                    if (url) found.push(absolute(url, ORIGIN))
                }
                if (found.length > 0) {
                    pageUrls = found
                    break
                }
            }
            if (profile.pages.include) {
                const inc = new RegExp(profile.pages.include)
                pageUrls = pageUrls.filter(u => inc.test(u))
            }
            if (profile.pages.exclude) {
                const exc = new RegExp(profile.pages.exclude)
                pageUrls = pageUrls.filter(u => !exc.test(u))
            }
            if (pageUrls.length === 0) throw new SourceError("invalid-response", "No page images in this chapter")

            const pages: ResolvedPage[] = pageUrls.map((url, i) => ({ id: `${chapterId}:page:${i + 1}`, url }))
            return { manga, chapter, pages }
        },

        ...(profile.search
            ? {
                  async search(query: string, context: SourceContext): Promise<SourceSearchResult[]> {
                      if (!query.trim() || !profile.search) return []
                      const url = absolute(interpolate(profile.search.urlTemplate, { query }), ORIGIN)
                      const html = await context.request.getText(new URL(url), { headers })
                      const results: SourceSearchResult[] = []
                      let scanned = 0
                      for (const m of globalMatches(profile.search.itemPattern, html)) {
                          if (++scanned > MAX_ITEMS_PER_PAGE) break
                          const resultUrl = m.groups?.url
                          const title = scrapedTitle(m.groups?.title)
                          if (!resultUrl || !title) continue
                          const absUrl = ownChapterUrl(resultUrl)
                          if (!absUrl) continue
                          const slug = slugFromUrl(new URL(absUrl), profile)
                          if (!slug) continue
                          const cover = safeCoverUrl(m.groups?.cover)
                          results.push({
                              sourceId: profile.id,
                              sourceMangaId: slug,
                              title,
                              url: absUrl,
                              ...(cover ? { coverUrl: cover } : {})
                          })
                      }
                      return results
                  }
              }
            : {})
    }
}
