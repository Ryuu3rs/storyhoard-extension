// ARCHITECTURE TRACK A - experimental.
//
// Turn DOM signals captured from the current tab into a DRAFT Site Profile. This is the
// inference core of the no-code "capture from this tab" builder: it fills the reliable fields
// (origin, domains, title/cover patterns) exactly, and makes a best-effort guess at the
// list/pages patterns. The result is a starting point the user reviews and the import-time
// health-check validates - it is not expected to be perfect, just close.

import {
    ADDRESS_DECIMAL,
    CHAPTER_WORDS,
    LANGUAGE_WORD,
    ADDRESS_ID_MIN,
    RELEASE_WORD,
    parseChapterLabel,
    type ChapterLabelKind
} from "@amr/source-sdk"
import { OG_IMAGE_COVER_PATTERN } from "./page-cover"
import { MAX_REGEX_LENGTH } from "./profile-schema"
import { seriesNameFromSlug, slugPattern } from "./slug"

export type CaptureSignals = {
    url: string
    ogTitle?: string | undefined
    ogImage?: string | undefined
    ogSiteName?: string | undefined
    // Links found on the page: href (absolute or relative) + visible text.
    links: Array<{ href: string; text: string }>
    // Candidate page-image URLs (img src and data-url values).
    images: string[]
    // Count of images rendered at a size a reader page uses for a page (not icons, avatars or thumbs).
    largeImages?: number | undefined
    // True when the page has a recognisable reader container element.
    readerContainer?: boolean | undefined
    // The document's declared language (<html lang>), e.g. "en" or "pt-BR".
    lang?: string | undefined
    // document.title, which on many readers carries the chapter label ("Series - Chapter 70").
    docTitle?: string | undefined
    // <meta property="og:type">, e.g. "book", "article", "video.episode".
    ogType?: string | undefined
    // The @type strings found in the page's JSON-LD blocks (capped), e.g. ["ComicSeries"].
    jsonLd?: string[] | undefined
    // True when at least three page-sized images share one parent element (a vertical image strip).
    imageStrip?: boolean | undefined
    // Whether the page offers a previous and a next chapter control.
    chapterNav?: { prev: boolean; next: boolean } | undefined
    // The reader framework the page's markup fingerprints as.
    readerEngine?: "madara" | "mangastream" | "dm5" | undefined
    // Text of the selected / current entry in a chapter list or dropdown, e.g. "Ch. 86".
    activeChapterText?: string | undefined
}

export const BADGE_THRESHOLD = 0.5

const POSITIVE_JSON_LD = new Set(["comicseries", "comicissue", "book", "chapter", "publicationissue", "periodical"])
const NEGATIVE_JSON_LD = new Set([
    "newsarticle",
    "tvseries",
    "tvepisode",
    "tvseason",
    "videoobject",
    "recipe",
    "course"
])
const NEGATIVE_OG_TYPE = /^(?:video|tv|music)(?:[._]|$)/i
// Hosts that are never a manga reader: encyclopaedias and media sites a "chapter-3" url can land on,
// plus the extension's own first-party services.
const NON_READER_HOSTS = [
    "wikipedia.org",
    "wikimedia.org",
    "fandom.com",
    "wikia.com",
    "youtube.com",
    "youtu.be",
    "netflix.com",
    "imdb.com",
    "twitch.tv",
    "spotify.com",
    "weeb.ltd",
    "anilist.co",
    "myanimelist.net",
    "github.com"
]

export function isNonReaderHost(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase()
        return NON_READER_HOSTS.some(reserved => host === reserved || host.endsWith(`.${reserved}`))
    } catch {
        return false
    }
}

// Rank how likely a captured page is a manga/comic reader from several independent client-side
// signals. Positive evidence is additive; evidence that the page is something else (video, TV, news,
// a wiki or first-party host) subtracts. Returns the score and the names of the signals that fired so
// a caller can show or log why. Pages whose signals carry no content measurements at all (an older
// capture) are given the benefit of the doubt by the caller, not by this function.
export function scoreReaderPage(signals: CaptureSignals): { score: number; signals: string[] } {
    const fired: string[] = []
    let score = 0
    const add = (name: string, weight: number): void => {
        fired.push(name)
        score += weight
    }
    const large = signals.largeImages ?? 0
    const nav = signals.chapterNav
    const ogType = signals.ogType?.trim().toLowerCase() ?? ""
    const jsonLd = (signals.jsonLd ?? []).map(type => type.toLowerCase())

    if (large >= 3 || signals.imageStrip === true) add("image-strip", 0.6)
    if (signals.readerContainer === true && (large >= 1 || signals.images.length >= 2)) add("reader-container", 0.5)
    if (signals.readerContainer === true && nav?.prev === true && nav.next === true) add("reader-nav", 0.4)
    const bookLike = ogType === "book" || ogType === "article" || ogType.startsWith("books.")
    if (bookLike || jsonLd.some(type => POSITIVE_JSON_LD.has(type))) add("structured-data", 0.3)
    if (signals.readerEngine !== undefined) add("reader-engine", 0.3)
    if (looksLikeChapterUrl(signals.url)) add("chapter-url", 0.2)

    if (NEGATIVE_OG_TYPE.test(ogType)) add("non-reader-og-type", -0.5)
    if (jsonLd.some(type => NEGATIVE_JSON_LD.has(type))) add("non-reader-structured-data", -0.5)
    if (isNonReaderHost(signals.url)) add("non-reader-host", -0.5)

    return { score: Math.max(0, Math.round(score * 100) / 100), signals: fired }
}

// Cheap content check that a page is a reader. A wiki, podcast or news page whose URL merely contains
// "chapter-3" or "episode-12" scores below the badge threshold.
export function looksLikeReaderPage(signals: CaptureSignals): boolean {
    return scoreReaderPage(signals).score >= BADGE_THRESHOLD
}

// The hosts a drafted profile covers. An apex host (reader.example) also covers its www twin, so a
// site added from one form keeps matching the other; a www host or a deeper subdomain covers only
// itself. Both stay inside the profile's own origin, which is what the scope check requires.
const SECOND_LEVEL_SUFFIX = /^(?:co|com|org|net|ac|gov|edu)$/i

function isApexHost(host: string): boolean {
    const labels = host.split(".")
    if (labels.length === 2) return true
    return labels.length === 3 && labels[2]!.length === 2 && SECOND_LEVEL_SUFFIX.test(labels[1]!)
}

function hostsFor(host: string): string[] {
    if (!host) return []
    return isApexHost(host) && !host.startsWith("www.") ? [host, `www.${host}`] : [host]
}

// "pt-BR" -> "pt". Anything that is not a plain 2-3 letter language tag falls back to English.
function languageOf(lang: string | undefined): string {
    const primary = lang?.trim().split(/[-_]/)[0]?.toLowerCase()
    return primary && /^[a-z]{2,3}$/.test(primary) ? primary : "en"
}

// Captured hrefs come from the page being inspected, so they are length-bounded before any pattern
// work touches them.
const MAX_LINK_LENGTH = 2048

function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Generalize a path into a match regex by turning its last non-empty segment into a capture.
function pathToMatch(pathname: string): string {
    const segs = pathname.replace(/\/+$/, "").split("/")
    const last = segs.length > 0 ? segs.length - 1 : 0
    const prefix = segs.slice(0, last).map(escapeRegex).join("/")
    return `^${prefix}/([^/]+)/?$`
}

// Pick the most frequent host among candidate image URLs.
// From the chapter-like links (those containing a number), pick the dominant shape and build an
// itemPattern. Digits become the chapter-number capture; the varying slug segment is widened.
function guessListPattern(links: Array<{ href: string; text: string }>): string | undefined {
    const numbered = links.filter(l => l.href.length <= MAX_LINK_LENGTH && /\d/.test(l.href))
    if (numbered.length === 0) return undefined
    // Group by shape: digits -> "#". Pick the biggest group.
    const groups = new Map<string, string[]>()
    for (const l of numbered) {
        const shape = l.href.replace(/\d+/g, "#")
        const arr = groups.get(shape) ?? []
        arr.push(l.href)
        groups.set(shape, arr)
    }
    let sample: string | undefined
    let bestN = 0
    for (const [, hrefs] of groups) {
        if (hrefs.length > bestN) {
            bestN = hrefs.length
            sample = hrefs[0]
        }
    }
    if (!sample) return undefined
    // Build: escape the sample, replace the last number run with the number capture, and widen
    // path segments made of letters/digits/._- that look like a slug (keep structure/literals).
    const NUM = "\u0001"
    let withNum = sample
    // Last number run, found in one linear pass (a lookahead-based "no digit after me" regex goes
    // cubic on a long digit run, and the href is attacker-controlled page content).
    const lastNum = [...sample.matchAll(/\d+(?:\.\d+)?/g)].pop()
    if (lastNum && lastNum.index !== undefined) {
        withNum = sample.slice(0, lastNum.index) + NUM + sample.slice(lastNum.index + lastNum[0].length)
    }
    const escaped = escapeRegex(withNum).replace(NUM, "(?<chapterNumber>[0-9.]+)")
    return `href="(?<chapterUrl>${escaped})"`
}

export function draftProfileFromSignals(signals: CaptureSignals): Record<string, unknown> {
    return baseDraft(signals, guessListPattern(signals.links))
}

function baseDraft(signals: CaptureSignals, listPattern: string | undefined): Record<string, unknown> {
    let origin = ""
    let host = ""
    let pathname = "/"
    try {
        const u = new URL(signals.url)
        origin = u.origin
        host = u.hostname
        pathname = u.pathname
    } catch {
        // leave blanks for the user to fill
    }

    const id =
        host
            .replace(/^www\./, "")
            .replace(/[^a-z0-9.-]/gi, "-")
            .toLowerCase() || "my-source"
    const name =
        signals.ogTitle
            ?.split("|")[0]
            ?.split(/\s+-\s+/)[0]
            ?.trim() ||
        host ||
        "My Source"

    const titlePattern = signals.ogTitle
        ? 'property="og:title" content="(?<title>[^"]+)"'
        : "<title>(?<title>[^<]+)</title>"

    // Only a plain https origin on the default port widens to the apex/www pair; anything else keeps
    // exactly the host it was captured on.
    const widened = origin !== "" && origin === `https://${host}`
    const hosts = widened ? hostsFor(host) : host ? [host] : []

    // Format 2: the shipped engine resolves chapter LISTS (for background update-checks) but never
    // extracts page images, so the draft carries no `pages` and capabilities omit "pages". Reading
    // happens on the site's own rendered page.
    return {
        profileFormat: 2,
        id,
        name,
        engine: "generic",
        numberingKind: "chapter",
        origin: origin || "https://example.com",
        domains: hosts.length > 0 ? hosts : ["example.com"],
        languages: [languageOf(signals.lang)],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: widened ? hosts.map(h => `https://${h}/*`) : origin ? [`${origin}/*`] : ["https://example.com/*"],
        match: {
            manga: pathToMatch(pathname),
            // chapter URL isn't visible from a series page - the user fills this (capture again
            // on a chapter page, or edit). A sensible placeholder:
            chapter: "^/REPLACE-with-a-chapter-url-pattern/([^/]+)/?$"
        },
        series: {
            titlePattern,
            // Read from the series page, so a chapter page without one says nothing about it.
            coverPattern: OG_IMAGE_COVER_PATTERN
        },
        list: { itemPattern: listPattern ?? 'href="(?<chapterUrl>REPLACE_(?<chapterNumber>[0-9.]+))"' }
    }
}

// Chapter-page drafting (the "add this site" flow). The user is looking at a CHAPTER page, so the
// reliable anchor is the current URL's own shape: it yields the chapter match, the series match,
// the series URL template and a chapter-list item pattern, with no need to guess from page links.

// A chapter number is bounded, and "10-5" / "10_5" is the decimal 10.5 (the engine normalizes it), so a
// numeric dash suffix is part of the number and never a pinned literal suffix. A date after the number
// ("chapter-12-2024-01-05") is not a decimal part.
const NOT_A_DATE = "(?![12]\\d{3}[-_]\\d\\d?[-_]\\d\\d?(?!\\d))"
const NUMBER = `\\d{1,6}(?:[._-]${NOT_A_DATE}\\d{1,6})?`
const NUMBER_AND_PART = `${NUMBER}(?:[-_][pP][aA][rR][tT][-_][1-9](?!\\d))?`
const WHOLE_NUMBER = new RegExp(`^\\d+${ADDRESS_DECIMAL}`, "i")
const CHAPTER_WORD = `(?:${CHAPTER_WORDS})`
const CHAPTER_SEGMENT = new RegExp(
    `^(?<lead>(?:[^/]*[-_])?)(?<kw>${CHAPTER_WORD}[-_.]*)(?<num>${NUMBER})(?<post>(?:[-_][^/]*)?)$`,
    "i"
)
// The same with only a page file extension after the number ("chapter-12.html").
const PAGE_FILE_WORD = "(?:s?html?|php|aspx?|jsp)"
const CHAPTER_FILE_SEGMENT = new RegExp(
    `^(?<lead>(?:[^/]*[-_])?)(?<kw>${CHAPTER_WORD}[-_.]*)(?<num>${NUMBER})(?<post>\\.${PAGE_FILE_WORD})$`,
    "i"
)
// The words after the number in a chapter segment under a series directory ("chapter-12-the-big-fight",
// "chapter-12-2024-01-05") belong to that one chapter, so they stay open: to the end of the segment in an address,
// and to the end of the attribute in an href. Words that name another page of the chapter are not a title: "page" with
// a number anywhere ("chapter-4-page-2-the-fight"); at the end of the segment after any title, a page number
// ("chapter-4-p2-of-20"), a page image ("chapter-4-001.jpg"), a review or reply word, or the comments with at most a
// short page number ("chapter-4-the-big-fight-comments", "chapter-4-comments-2"); and right after the number a
// download, print or report page, with at most a number or a file format after it ("chapter-4-download-zip"). The
// same words inside a title ("chapter-12-the-download", "chapter-5-print-club", "chapter-12-reply-1988") are the
// title. "pg" names a page with a separator or a single padded digit ("pg-2", "pg02"); with more digits it is a title
// ("pg13"). Words in lower case, capitalised or upper case and file formats and image types in lower or upper case, written out
// rather than one class per letter so a drafted pattern stays within the profile limit.
const anyCase = (source: string): string => source.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`)
const wordForms = (...words: string[]): string =>
    `(?:${words.map(word => `[${word[0]}${word[0]!.toUpperCase()}]${word.slice(1)}|${word.toUpperCase()}`).join("|")})`
const PAGE_WORD = `${anyCase("pages?")}[-_.]?\\d+(?![^\\W_])`
const PAGE_NUMBER = "[pP](?:[-_.]?\\d+|[gG](?:[-_.]\\d+|0*\\d))(?:[-_][oO][fF][-_]\\d+)?"
const COMMENTS_WORD = `${wordForms("comments?", "dis(?:cuss(?:ions?)?|qus)")}(?:[-_.]\\d{1,3})?`
const REVIEW_WORD = "[rR]e(?:ply|plies|views?)|RE(?:PLY|PLIES|VIEWS?)"
const ALONE_WORD = wordForms("downloads?", "report", "print", "share", "edit", "login", "dl")
const FORMAT = "zip|pdf|cb[zr]|epub|rar|version|pages?"
const NUMBER_OR_FORMAT = `(?:[-_.](?:\\d+|${FORMAT}|${FORMAT.toUpperCase()}))?`
const FILE_EXTENSION = "(?:\\.\\w{1,5})?"
const PAGE_IMAGE = "\\d+\\.(?:jpe?g|png|webp|gif|avif|JPE?G|PNG|WEBP|GIF|AVIF)"
const notAnotherPage = (part: string): string =>
    `(?!(?:(?:[-_]\\d+)?[-_.]${ALONE_WORD}${NUMBER_OR_FORMAT}|${part}*?[-_.](?:${COMMENTS_WORD}|${REVIEW_WORD}|${PAGE_NUMBER}|${PAGE_IMAGE}))${FILE_EXTENSION}(?!${part})|${part}*?[-_.]${PAGE_WORD})`
const CHAPTER_POST = `(?:${notAnotherPage("[^/]")}[-_][^/]*)?`
// The same for a site added from a chapter with an ending of its own ("chapter-12-raw", "chapter-7-the-storm"), which
// takes any ending.
const ANY_POST = CHAPTER_POST.replace(/\?$/, "{0,1}")
// An ending that says nothing but which version of the chapter this is ("chapter-31-raw", "chapter-31-es"), or that is
// news about it. The last chapter ("chapter-31-end") is the chapter, and so is one whose title holds such a word.
const NEWS_WORD = "announcements?|previews?|teasers?|delayed|hiatus|notices?|leaks?"
const NEWS = "(?:release[-_]date|spoilers?)(?![a-z]).*"
const VERSION = `(?:vf|vostfr|${LANGUAGE_WORD}|${RELEASE_WORD}|${NEWS_WORD})`
const LAST_WORD = "(?:end|final|fin)"
const ONLY_LAST_WORD = new RegExp(`^(?:[-_]${LAST_WORD})*$`, "i")
const PART = "(?:part[-_])?\\d+"
const VERSION_ENDING = new RegExp(
    `^(?:[-_](?:${PART}|${LAST_WORD}))*[-_](?:${NEWS}|(?!${LAST_WORD}(?![a-z]))${VERSION}(?:[-_]${VERSION})*(?:[-_]${NEWS}|(?:[-_]${PART})?(?:\\.\\w{1,5})?))$`,
    "i"
)

// The name of a series in front of the chapter word. Without a folder of the series a post about a chapter has the same
// address as one with a title, and only its words tell.
const NAME_IN_SEGMENT = "([^/\"'<>]+?)"
const POST_ABOUT_CHAPTER =
    /[-_](?:release[-_](?:dates?|time|schedule)|spoilers?|(?:out|available)[-_]now|recap|explained|predictions?)(?![a-z])/i

// What a chapter pattern reads in an address. The pattern of a site added from a plain chapter leaves out the other
// versions of one, for which there are too many words to say it in the pattern itself.
export function readChapterAddress(chapterMatch: string, pathname: string): RegExpExecArray | null {
    const read = new RegExp(chapterMatch, "d").exec(pathname)
    const end = read?.indices?.[2]?.[1]
    if (end === undefined || !chapterMatch.includes(CHAPTER_POST)) return read
    const ending = pathname.slice(end).split("/")[0]!
    const isPost = chapterMatch.includes(NAME_IN_SEGMENT) && POST_ABOUT_CHAPTER.test(ending)
    return isPost || VERSION_ENDING.test(ending) ? null : read
}
// Whether the words after a chapter number are a title, and nothing that every chapter or one post can end in.
const isTitle = (words: string): boolean =>
    OPEN_POST.test(words) &&
    ![VERSION_ENDING, POST_ABOUT_CHAPTER, ONLY_LAST_WORD].some(ending => ending.test(words)) &&
    !isFirstPageMarker(words)
// In a list a chapter ending stops at the quote, query or fragment of its href. Raw spaces stay in, as in a slug written unencoded.
const ITEM_PART = "[^/\"'#?]"
const ITEM_CHAPTER_POST = `(?:${notAnotherPage(ITEM_PART)}[-_]${ITEM_PART}*)?`
const OPEN_POST = new RegExp(`^${CHAPTER_POST}$`)
// A site whose every chapter address ends in a first-page marker ("chapter-12-page-1", "chapter-12-p1"). Every spelling
// of it is one shape, so a site that writes several learns it once. Only a page file extension may follow it.
const PAGE_FILE_TYPE = anyCase(PAGE_FILE_WORD)
const FIRST_PAGE_MARKER = `[-_]${anyCase("(?:pages?|pg|p)")}[-_.]?0*1(?:\\.${PAGE_FILE_TYPE})?`
const FIRST_PAGE_POST = new RegExp(`^${FIRST_PAGE_MARKER}$`)
const ANY_PAGE_FILE = `\\.${PAGE_FILE_WORD}`
const NUMBER_FILE = new RegExp(`\\d\\.${PAGE_FILE_TYPE}/?$`)
// Whether a chapter address is one that only its page file extension keeps from being written like the chapter its site
// was added from ("chapter-9.html" on a site added from "chapter-10").
export function isInAnotherFile(itemPattern: string, address: string): boolean {
    return itemPattern.includes(ANY_PAGE_FILE) && NUMBER_FILE.test(address.split(/[?#]/)[0]!)
}
const BARE_FILE_EXTENSION = new RegExp(`^\\.${PAGE_FILE_TYPE}$`)
export function isFirstPageMarker(afterNumber: string): boolean {
    return FIRST_PAGE_POST.test(afterNumber)
}
// The same first page written as its own path segment after the chapter ("/chapter-12/page-1", "/chapter-12/1").
const FIRST_PAGE_SEGMENT = new RegExp(`^(?:${anyCase("(?:pages?|pg|p)")}[-_.]?)?0*1(?:\\.${PAGE_FILE_TYPE})?$`)
export function isFirstPageSegment(segment: string): boolean {
    return FIRST_PAGE_SEGMENT.test(segment)
}
const PAGE_SEGMENT = new RegExp(
    `^(?<word>(?:pages?|pg|p)?[-_.]?)0*(?<page>\\d{1,3})(?<ext>(?:\\.${PAGE_FILE_WORD})?)$`,
    "i"
)
const PAGE_FOLDER = /^(?:pages?|pg|p)$/i
const PAGE_FILE_END = new RegExp(`\\.${PAGE_FILE_TYPE}$`)

// The segments after the chapter as a pattern. A page of the chapter at their end may be missing or be the first page,
// and else is only the one the site was drafted from, so that no other page is read as the chapter.
function tailPattern(tail: string[], everyForm: boolean): string {
    const page = everyForm ? PAGE_SEGMENT.exec(tail.at(-1) ?? "")?.groups : undefined
    const folders = tail.map(segment => `/${escapeRegex(segment)}`)
    if (!page) return folders.join("")
    const at = tail.length > 1 && PAGE_FOLDER.test(tail.at(-2)!) ? -2 : -1
    const number = Number(page["page"]) === 1 ? "0*1" : `0*(?:1|${page["page"]})`
    const last = `/${escapeRegex(page["word"]!)}${number}${escapeRegex(page["ext"]!)}`
    return `${folders.slice(0, at).join("")}(?:${folders.slice(at, -1).join("")}${last})?`
}
// The addresses of the first page of a chapter as sites write them, with a 1 or with no page at all, when this address
// can be a page of one.
export function firstPagesOf(pathname: string): string[] {
    const segs = pathname.split("/").filter(Boolean)
    const page = PAGE_SEGMENT.exec(segs.at(-1) ?? "")?.groups
    if (!page || segs.length < 2) return []
    const chapter = segs.slice(0, PAGE_FOLDER.test(segs.at(-2)!) ? -2 : -1)
    return [`/${[...segs.slice(0, -1), `${page["word"]}1${page["ext"]}`].join("/")}`, `/${chapter.join("/")}`]
}
// Whether what follows the chapter number in its own segment leaves the address the chapter itself: nothing, a chapter
// title, a first-page marker or a page file extension. The one rule for drafting a chapter shape and for reading a
// chapter address.
export function isChapterPost(afterNumber: string): boolean {
    return OPEN_POST.test(afterNumber) || isFirstPageMarker(afterNumber) || BARE_FILE_EXTENSION.test(afterNumber)
}
const CHAPTER_KEYWORD_SEGMENT = new RegExp(`^${CHAPTER_WORD}$`, "i")
// Path directories that mark a series/reader area, so a bare numeric segment under one
// ("/manga/<slug>/42", "/comic/<slug>/105") can be read as the chapter number even with no
// "chapter" keyword in the URL. Deliberately narrow: a bare number under a non-reader directory
// stays unrecognised, and the live reader-page score still gates whether the panel appears.
const READER_DIR_SEGMENT =
    /^(?:manga|mangas|manhwa|manhwas|manhua|manhuas|comic|comics|series|title|titles|read|reader|webtoon|webtoons|toon|toons|novel|novels)$/i
const NUMERIC_SEGMENT = /^\d{1,6}(?:[._-]\d{1,6})?$/
// A bare integer segment longer than a chapter number can be (7-12 digits) is an internal chapter id,
// as in "/title/{slug}/chapter/9475194".
const LONG_ID_SEGMENT = /^\d{7,12}$/
const OPAQUE_ID = "[0-9]{1,12}"
// A non-numeric internal chapter id: a hex run holding both letters and digits, or a UUID or ULID.
const HEX_TOKEN_SEGMENT =
    /^(?:(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{12,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const ULID_SEGMENT = /^[0-9A-HJKMNP-TV-Z]{26}$/
const HEX_TOKEN_ID = "[0-9a-fA-F-]{12,40}"
const ULID_ID = "[0-9A-Z]{26}"
const VOLUME_SEGMENT = /^(?:v|vol|volume)[-_.]?\d{1,4}$/i
export const isVolumeFolder = (folder: string): boolean => VOLUME_SEGMENT.test(folder)
const SEASON_SEGMENT = /^s(?:eason)?[-_.]?\d{1,3}$/i
// A title's chapters can sit under a volume directory or not, even on one site.
export const OPTIONAL_VOLUME = "(?:[vV](?:[oO][lL](?:[uU][mM][eE])?)?[-_.]?\\d{1,4}/)?"
// What stands in front of the chapter word in its own segment.
export const CHAPTER_LEAD = "[^/\"'<>]*[-_]"
// "c12": too short to trust alone, so it needs a reader directory in front.
const C_NUMBER_SEGMENT = /^c\d{1,6}(?:\.\d{1,6})?$/i
const PAGE_FILE_SEGMENT = /^\d{1,4}\.html$/i
const OPTIONAL_PAGE_FILE = "(?:/[0-9]{1,4}\\.html)?"
const LIST_PAGE_SEGMENT = /^pages?$/i
// "Read1_One_Piece_12": one segment carrying a read verb, the title and the number.
const READ_FORM_SEGMENT = /^read\d*[-_](?<title>.+?)[-_](?<num>\d{1,6})$/i
const READ_FORM_VERB = "[rR]ead[0-9]*[-_]"
const LANGUAGE_SEGMENT = /^[a-z]{2}$/i
// A directory that holds series, so the segment after it can name one even when it is only a number ("/manga/86").
export function holdsSeries(segment: string): boolean {
    return READER_DIR_SEGMENT.test(segment) || LANGUAGE_SEGMENT.test(segment)
}
// Path areas that hold "chapter-3" / "episode-12" / "issue-12" style pages which are not manga or
// comic readers (wiki articles, podcasts, TV, news, blogs, ...). A path under one is never drafted.
const NON_READER_SEGMENT =
    /^(?:wiki|wikis|news|blog|blogs|article|articles|podcast|podcasts|tv|television|video|videos|watch|movie|movies|film|films|radio|music|album|albums|forum|forums|topic|topics|thread|threads|docs|doc|help|support|course|courses|lesson|lessons|tutorial|tutorials|learn)$/i

// Every language of ISO 639-1 by its first letter, then the countries sites write instead.
const LANGUAGE_CODE =
    "a[abefkmnrsvyz]|b[aeghimnors]|c[aehorsuvy]|d[aevz]|e[elnostu]|f[afijory]|g[adlnuv]|h[aeiortuyz]|i[adegikostu]|j[av]|k[agijklmnorsuvwy]|l[abginotuv]|m[ghiklnrsty]|n[abdeglnorvy]|o[cjmrs]|p[ailst]|qu|r[mnouw]|s[acdegiklmnoqrstuvw]|t[aeghiklnorstwy]|u[gkrz]|v[eio]|w[ao]|xh|y[io]|z[ahu]|br|cn|gb|hk|jp|mx|u[as]|vn"
const REGION =
    "ar|au|br|ca|cl|cn|co|de|es|fr|gb|hk|id|in|it|jp|kr|la|mx|my|ph|pl|pt|ru|sg|th|tr|tw|uk|us|vn|hans|hant|419"
const LANGUAGE_FOLDER = new RegExp(`^(?:(?:${LANGUAGE_CODE})(?:[-_](?:${REGION}))?|${LANGUAGE_WORD})$`, "i")
export function isLanguageFolder(folder: string): boolean {
    return LANGUAGE_FOLDER.test(folder)
}
// The codes that are a word of their own, so a series can have one as its name ("It").
const LANGUAGE_OR_NAME = /^(?:am|as|be|he|hi|is|it|my|no|or|so|to)$/i
// Folders a site sorts its series into, which are never a series: its own pages, then its genres.
const PLACE_FOLDER = new RegExp(
    `^(?:view(?:er)?|details?|online|read[-_]online|browse|genres?|tags?|categor(?:y|ies)|list|pages?|all|latest|popular|search|authors?|artists?|groups?|${RELEASE_WORD})$`,
    "i"
)
const GENRE_FOLDER =
    /^(?:action|adult|adventure|bl|comedy|cooking|drama|ecchi|fantasy|gl|harem|historical|horror|isekai|josei|martial[-_]arts|mature|mystery|psychological|romance|school[-_]life|sci[-_]?fi|seinen|sh?ou?jo|sh?ou?nen|slice[-_]of[-_]life|sports|supernatural|thriller|tragedy|yaoi|yuri)$/i
const NUMBER_FOLDER = /^\d{1,12}$/
// The word for a chapter that releases up to 0.35.3 knew only with its number in it. In "/lantern/issue/5" they took the
// folder for the series.
const ISSUE_FOLDER = /^issue$/i
// Folders that stand between a series and its chapters: a volume, the language the chapters are in, or that word.
export function isBehindSeries(folder: string): boolean {
    return VOLUME_SEGMENT.test(folder) || isLanguageFolder(folder) || ISSUE_FOLDER.test(folder)
}

// The areas of a site whose posts are about series, so a chapter there is a post whatever its address looks like.
const POST_AREA = /^(?:wikis?|news|blogs?|articles?|podcasts?|forums?|topics?|threads?|docs?)$/i
const PLAIN_CHAPTER_SEGMENT = new RegExp(
    `^(?:${CHAPTER_WORD}|(?:${CHAPTER_WORD}[-_.]*)?${NUMBER}(?:\\.${PAGE_FILE_WORD})?)$`,
    "i"
)

// True for an address whose series would be a non-reader area of the site ("/news/chapter-1100-release-date"). A series
// can carry such a word as its whole name, so only one at the root of the site, or right under a language, counts, and
// of a word that is a name too ("/help/chapter-3") no chapter without a title. A page of a list ("/manga/page/2") is in
// no series at all.
export function isNonReaderSeries(slug: string, pathname: string): boolean {
    if (LIST_PAGE_SEGMENT.test(slug)) return new RegExp(`/${slug}/\\d+/?$`).test(pathname)
    if (!NON_READER_SEGMENT.test(slug)) return false
    const folders = pathname.split("/").slice(1, -1)
    const at = folders.indexOf(slug)
    if (at !== 0 && !(at === 1 && LANGUAGE_FOLDER.test(folders[0]!))) return false
    const chapter = pathname
        .split("/")
        .slice(at + 2)
        .find(folder => !isBehindSeries(folder) || ISSUE_FOLDER.test(folder))
    return POST_AREA.test(slug) || !PLAIN_CHAPTER_SEGMENT.test(chapter ?? "")
}

// No site has more folders between a series and its chapter. Each is an open piece of the pattern that reads the chapters
// of the site, and a hundred of them take seconds to read one address.
const MAX_BEHIND_SERIES = 8

// The one rule for which folder names the series of the chapter at `chapterAt`: the last one in front of it that is no
// volume, no language and not the word "issue", unless the folder in front of that one cannot be a series. Then it is all
// there is to name one ("/manga/volume-3/chapter-1", "/comics/drama/it/chapter-3"). A season is a title of its own.
function seriesAt(segs: readonly string[], chapterAt: number): number {
    let at = chapterAt - 1
    const first = Math.max(1, at - MAX_BEHIND_SERIES)
    for (; at >= first && (isBehindSeries(segs[at]!) || isVolumeAt(segs, at)); at--) {
        if (isIssueBehind(segs, at)) continue
        if (isVolumeAt(segs, at) ? READER_DIR_SEGMENT.test(segs[at - 1]!) : !isLanguageBehind(segs, at)) break
    }
    return at
}

// Whether a folder is the word "issue" behind a series, and not a series of that name in a folder of the site.
export function isIssueBehind(segs: readonly string[], at: number): boolean {
    const before = segs[at - 1]
    if (before === undefined || !ISSUE_FOLDER.test(segs[at]!)) return false
    if (isLanguageFolder(before) && !LANGUAGE_OR_NAME.test(before)) return at > 1 && isLanguageBehind(segs, at - 1)
    return !READER_DIR_SEGMENT.test(before) && !PLACE_FOLDER.test(before)
}
// The folders of a series address without that word at the end, as releases up to 0.35.3 wrote it.
export const withoutIssue = (folders: readonly string[]): readonly string[] =>
    isIssueBehind(folders, folders.length - 1) ? folders.slice(0, -1) : folders

// Whether the name in front of a chapter word is that of the series where only a folder and a language stand in front of
// it, as in "/webcomics/en/lantern-chapter-1". The folder is the series when it says the same in another way.
function isNameBehindLanguage([folder = "", language = "", ...more]: readonly string[], name: string): boolean {
    if (more.length > 0 || !isLanguageFolder(language) || !isNameOfSeries(name) || !isNameOfSeries(folder)) return false
    if (NUMBER_FOLDER.test(folder) || tokenIdPattern(folder)) return false
    const own = folder.toLowerCase()
    const initials = own.replace(/([^-_])[^-_]*[-_]?/g, "$1")
    return initials !== name && !`${own}-`.startsWith(`${name}-`) && !`${name}-`.startsWith(`${own}-`)
}

const isChapterWordAt = (segs: readonly string[], at: number): boolean =>
    CHAPTER_KEYWORD_SEGMENT.test(segs[at]!) && (!ISSUE_FOLDER.test(segs[at]!) || isIssueBehind(segs, at))

// Where the language behind the name of a series is in an address, or -1.
export const languageBehindSeries = (segs: readonly string[]): number =>
    segs.findLastIndex((folder, at) => at >= 1 && isLanguageFolder(folder) && isLanguageBehind(segs, at))

// Whether the folder in front of a language can be a series, or a volume of one.
function isLanguageBehind(segs: readonly string[], at: number): boolean {
    const before = segs[at - 1]!
    if (VOLUME_SEGMENT.test(before)) return true
    const noSeries = [
        READER_DIR_SEGMENT,
        LANGUAGE_FOLDER,
        PLACE_FOLDER,
        GENRE_FOLDER,
        NON_READER_SEGMENT,
        SEASON_SEGMENT
    ]
    if (noSeries.some(kind => kind.test(before))) return false
    return !LANGUAGE_OR_NAME.test(segs[at]!) || !(NUMBER_FOLDER.test(before) || tokenIdPattern(before))
}

// Whether a folder is a volume: by its word, or as the bare number behind the language of a series ("/lantern/en/0/14").
function isVolumeAt(segs: readonly string[], at: number): boolean {
    if (VOLUME_SEGMENT.test(segs[at]!)) return true
    return at >= 2 && /^\d{1,3}$/.test(segs[at]!) && isLanguageFolder(segs[at - 1]!) && isLanguageBehind(segs, at - 1)
}
export const endsInVolume = (folders: readonly string[]): boolean => isVolumeAt(folders, folders.length - 1)

// A volume that is a title of its own has its series in its name, as every series can have one of that number.
export const volumeTitleOf = (series: string, volume: string): string =>
    `${series}-${/^\d/.test(volume) ? "volume-" : ""}${volume.toLowerCase()}`

// The id of a volume, season or part that is a title of its own, with its series in it ("lantern-keeper-season-2"), as
// every series can have one of that number. Undefined for the folders of anything else.
export function pieceNameOf(address: readonly string[]): string | undefined {
    const folders = withoutIssue(address)
    const piece = folders.at(-1) ?? ""
    const isVolume = endsInVolume(folders)
    if (!isVolume && (!isPieceOfSeries(piece) || isLanguageFolder(piece))) return undefined
    const at = folders.slice(0, -1).findLastIndex(folder => !isBehindSeries(folder))
    if (at < 0) return undefined
    const series = pieceNameOf(folders.slice(0, at + 1)) ?? folders[at]!
    if (series === folders[at] && isNamedLikeAFolder(series)) return undefined
    return isVolume ? volumeTitleOf(series, piece) : `${series}-${piece}`
}

// The name a page shows, with the volume, season or part that the title at this address is. Many sites show that of the
// series alone, and the library puts titles of one name together.
export function nameOfPiece(name: string, mangaUrl = ""): string {
    const folders = withoutIssue(URL.canParse(mangaUrl) ? new URL(mangaUrl).pathname.split("/").filter(Boolean) : [])
    const piece = folders.at(-1) ?? ""
    const number = /\d+$/.exec(piece)?.[0]
    if (!number || isLanguageFolder(piece) || !(isPieceOfSeries(piece) || endsInVolume(folders))) return name
    if (new RegExp(`\\b(?:s(?:eason)?|p(?:ar)?t|v(?:ol(?:ume)?)?)[-_. ]*0*${Number(number)}(?!\\d)`, "i").test(name))
        return name
    // A number of the series itself, as in "7 Seeds", does not say which one it is.
    const series = folders.slice(0, -1).findLast(folder => !isBehindSeries(folder)) ?? ""
    const timesIn = (text: string) => text.split(new RegExp(`(?<!\\d)0*${Number(number)}(?!\\d)`)).length - 1
    if (timesIn(name) > (/[a-z]/i.test(series) ? timesIn(series) : 0)) return name
    return `${name} ${seriesNameFromSlug(piece === number ? `volume-${piece}` : piece)}`
}

// The series that the volume, season or part at this address is of, by its folder. Undefined for any other title.
export function seriesOfPiece(mangaUrl = ""): string | undefined {
    const folders = withoutIssue(URL.canParse(mangaUrl) ? new URL(mangaUrl).pathname.split("/").filter(Boolean) : [])
    if (pieceNameOf(folders) === undefined) return undefined
    return folders.slice(0, -1).findLast(folder => !isBehindSeries(folder))
}

// What a folder in front of the series is when each series can have its own there: the number or code of the series, or
// a word behind the site's own directory ("/comics/drama/"). Undefined for a folder that is the same for the whole site.
export function seriesFolderKind(folders: readonly string[], at: number): "number" | "code" | "word" | undefined {
    const folder = folders[at]!
    if (NUMBER_FOLDER.test(folder)) return "number"
    if (tokenIdPattern(folder)) return "code"
    const isName = LANGUAGE_OR_NAME.test(folder) || !isNamedLikeAFolder(folder)
    const isWord = isName && folders.slice(0, at).some(before => READER_DIR_SEGMENT.test(before))
    return isWord ? "word" : undefined
}

const PART_SEGMENT = /^(?:part|pt)[-_.]?\d{1,3}$/i
// A volume, season or part of a series, or a language, which is never the name of one.
export function isPieceOfSeries(folder: string): boolean {
    const isLanguage = isLanguageFolder(folder) && !LANGUAGE_OR_NAME.test(folder)
    return isLanguage || isBehindNumbered(folder) || PART_SEGMENT.test(folder)
}
// A word a site can use for its own folders as well as a series for its name.
export function isNamedLikeAFolder(name: string): boolean {
    const folders = [READER_DIR_SEGMENT, PLACE_FOLDER, LANGUAGE_FOLDER, NON_READER_SEGMENT]
    return isPieceOfSeries(name) || folders.some(kind => kind.test(name))
}

// A season or part of a series, which is a title of its own whatever its chapters look like.
export const isSeasonOfSeries = (folder: string): boolean => SEASON_SEGMENT.test(folder) || PART_SEGMENT.test(folder)

export const isNameOfSeries = (folder: string): boolean => !isNamedLikeAFolder(folder) && !GENRE_FOLDER.test(folder)

// The words a site names the pages with that list its series.
const LISTING_WORD =
    /^(?:a|all|az?|z|by|of|new|newest|latest|recent|recently|popular|hot|top|best|trending|most|viewed|views|rated|rating|ranking|random|featured|updated?|updates|chapters?|pages?|added|releases?|released|completed?|ongoing|finished|upcoming|daily|weekly|monthly|index|home|browse|search|list|lists|library|catalog(?:ue)?|directory|bookmarks?|history|manga|manhwa|manhua|webtoons?|comics?|novels?|series|titles?|genres?|tags?|categor(?:y|ies))$/i

// Whether the address alone says that it is the page of one series: the name stands in a folder of the site and is no
// word for a list ("/manga/new-releases", "/manga/romance"). At the root of a site any page can have such an address.
export function isPageOfOneSeries(slug: string, mangaUrl: string): boolean {
    const folders = new URL(mangaUrl).pathname.split("/").filter(Boolean)
    const isInFolder = folders.slice(0, folders.lastIndexOf(slug)).some(folder => !isLanguageFolder(folder))
    const words = slug.split(/[-_]/)
    const name = words.filter(word => !LISTING_WORD.test(word))
    // "top-10" has a number for no name, and "manga-86" can be a series by its number.
    const isNumbered = words.some(word => LISTING_WORD.test(word) && !READER_DIR_SEGMENT.test(word))
    const isNamed = name.some(word => !GENRE_FOLDER.test(word) && !(isNumbered && /^\d+$/.test(word)))
    return isInFolder && isNamed && isNameOfSeries(slug) && isNameOfSeries(name.join("-"))
}

// The volume of a chapter as a bare number, which is not left out: without one the number is that of a volume.
export const NUMBERED_VOLUME = "\\d{1,3}/"

// The folders between a series and its chapter as a pattern: any volume or none, and this language or none.
function behindPattern(folders: readonly string[]): string {
    return folders
        .map(folder => {
            if (/^\d/.test(folder)) return NUMBERED_VOLUME
            return VOLUME_SEGMENT.test(folder) ? OPTIONAL_VOLUME : `(?:${escapeRegex(folder)}/)?`
        })
        .join("")
}

// The same where a chapter can be under a volume or not on any site.
function behindOrVolume(folders: readonly string[]): string {
    return behindPattern(folders) + (folders.some(folder => VOLUME_SEGMENT.test(folder)) ? "" : OPTIONAL_VOLUME)
}

const isBehindNumbered = (folder: string): boolean => VOLUME_SEGMENT.test(folder) || SEASON_SEGMENT.test(folder)

export type ChapterShape = {
    // The folders in front of the series.
    folders: string[]
    // The series address as releases up to 0.35.3 write it, with the volume, language or word for a chapter they took for
    // the series. They know a title they share with this one by that address.
    writtenSeries: string
    // The folder that address ends in when it is a volume behind the series, and the address up to it. Each volume is a
    // title of its own there, as in those releases: its chapters can count from 1 again, and nothing in the address tells
    // whether they do.
    volume?: string
    volumePath?: string
    // Path regexes: for `chapterMatch`, group 1 is the series slug and group 2 the chapter number.
    chapterMatch: string
    mangaMatch: string
    // Series URL template, e.g. "/manga/{slug}".
    seriesTemplate: string
    // Global item pattern for the series page. Carries a literal `{slug}` token the engine fills
    // with the series' own slug, so a sidebar of other titles' chapters is never swept in.
    itemPattern: string
    // The same chapter links as `itemPattern`, but capturing the visible anchor text as `chapterText`
    // instead of a number from the href. For sites whose URL carries only an internal chapter id.
    itemTextPattern: string
    // The address drafted from: of the first page, when it is a later page of the chapter.
    firstPage: string
    // True when the URL's chapter segment is an internal id (an integer at or above ADDRESS_ID_MIN), not
    // a chapter number, so the real number has to come from the page text.
    opaqueId: boolean
    slug: string
}

function tokenIdPattern(segment: string): string | undefined {
    if (HEX_TOKEN_SEGMENT.test(segment)) return HEX_TOKEN_ID
    return ULID_SEGMENT.test(segment) ? ULID_ID : undefined
}

// Whether the number at the end counts pages of a list or of a chapter ("/manga/page/2", "/12/p/2", "/chapter-12.html/2").
function endsInPageNumber(segs: string[]): boolean {
    const [chapter = "", folder = "", number = ""] = segs.slice(-3)
    if (!/^\d+$/.test(number)) return false
    if (LIST_PAGE_SEGMENT.test(folder) || CHAPTER_FILE_SEGMENT.test(folder)) return true
    return /^p$/i.test(folder) && NUMERIC_SEGMENT.test(chapter)
}

// The chapter an address can be a page of when it does not say so: "/manga/lantern/86/3" is page 3 of chapter 86 of
// Lantern, or chapter 3 of a series "86" that is in a folder of the site. Behind a language ("/read/lantern/en/2/3") it is
// that or chapter 3 of volume 2, of the same series either way: `folder` is the one in front of the two numbers. From
// 1000 up hardly a number is a chapter, and behind a volume or a season the last one is the page.
export function chapterOfPage(pathname: string): { series: string; folder: string; chapter: string } | undefined {
    const segs = pathname.split("/").filter(Boolean)
    const at = segs.length - 2
    if (at < 2 || !/^\d{1,3}$/.test(segs[at + 1]!) || !NUMERIC_SEGMENT.test(segs[at]!)) return undefined
    if (Number.parseFloat(segs[at]!) >= 1000 || isBehindNumbered(segs[at - 1]!) || isVolumeAt(segs, at - 1))
        return undefined
    if (segs.some((seg, i) => isChapterWordAt(segs, i) || CHAPTER_SEGMENT.test(seg))) return undefined
    const nameAt = seriesAt(segs, at)
    const name = segs[nameAt]!
    if (!segs.slice(0, nameAt).some(seg => READER_DIR_SEGMENT.test(seg))) return undefined
    if (!LANGUAGE_OR_NAME.test(name) && (isNamedLikeAFolder(name) || GENRE_FOLDER.test(name))) return undefined
    const pathTo = (end: number) => `/${segs.slice(0, end + 1).join("/")}`
    return { series: pathTo(nameAt), folder: pathTo(at - 1), chapter: pathTo(at) }
}

// The number of the chapter a text names, when it has a word for one ("Chapter 86", not "Page 3").
export function labelledChapter(text = ""): number | undefined {
    return LABELLED_CHAPTER.test(text) ? parseChapterLabel(text).number : undefined
}

// What the page at such an address says: true for a page of a chapter, false for a chapter behind the number of a series
// or volume. Its own label counts first, then the labels of its links to other chapters.
export function showsLaterPage(signals: CaptureSignals): boolean | undefined {
    const url = new URL(signals.url)
    const read = chapterOfPage(url.pathname)
    if (!read) return undefined
    const numberIn = (segment = "") => Number(segment.replace(/[_-]/, "."))
    const [chapter = NaN, page = NaN] = url.pathname.split("/").filter(Boolean).slice(-2).map(numberIn)
    for (const text of [signals.activeChapterText, signals.docTitle, signals.ogTitle]) {
        const number = labelledChapter(text)
        const isChapter = number === chapter || number === Math.floor(chapter)
        if (isChapter !== (number === page)) return isChapter
    }
    for (const { href, text } of signals.links) {
        const number = labelledChapter(text)
        const path = number === undefined || href.length > MAX_LINK_LENGTH ? undefined : pathOf(href, url)
        if (!path?.startsWith(`${read.folder}/`)) continue
        const [first, second] = path.slice(read.folder.length + 1).split("/")
        const isChapter = numberIn(first) === number
        if (isChapter !== (second !== undefined && numberIn(second) === number)) return isChapter
    }
    return undefined
}

// Derive the chapter/series URL shape from a chapter URL path, or undefined when the path does
// not look like "<prefix>/<series>/<chapter-N>[/<tail>]".
// An address too long for a pattern that takes every form of a chapter, in a page file or not, gets one without the page
// files, and one too long for that too still gets one for the form it has itself. `asPage`: the last of its two numbers is
// a page (see chapterOfPage). `asWritten`: with the series named as its `writtenSeries` names it.
export function deriveChapterShape(pathname: string, asPage = false, asWritten = false): ChapterShape | undefined {
    return (
        draftShape(pathname, asPage, asWritten, true, ANY_PAGE_FILE) ??
        draftShape(pathname, asPage, asWritten, true) ??
        draftShape(pathname, asPage, asWritten, false)
    )
}

function draftShape(
    pathname: string,
    asPage: boolean,
    asWritten: boolean,
    everyForm: boolean,
    anyFile = ""
): ChapterShape | undefined {
    const segs = pathname.split("/").filter(Boolean)
    let slugIdx = -1
    let chapterPieces: string[] = []
    let itemChapterPieces: string[] = []
    let tail: string[] = []
    let opaqueId = false
    // The series address up to where 0.35.3 read the name of the series.
    let written: string[] = []
    const nameAt = (chapterAt: number): number => (asWritten ? written.length - 1 : seriesAt(segs, chapterAt))
    // Set when the title is part of the chapter segment itself ("/manga/one-piece-chapter-12"): the
    // series is then named by that segment's title portion, not by a directory in front of it.
    let embeddedTitle: string | undefined

    // The whole address is the file of one chapter. An address with another chapter in it is read by that one.
    const file = segs.some(seg => CHAPTER_SEGMENT.test(seg)) ? null : CHAPTER_FILE_SEGMENT.exec(segs.at(-1) ?? "")
    for (let ci = segs.length - 1; ci >= 0 && slugIdx < 0; ci--) {
        const m = CHAPTER_SEGMENT.exec(segs[ci]!) ?? (ci === segs.length - 1 ? file : null)
        if (!m?.groups) continue
        // A chapter segment directly under another chapter segment is not a series/chapter split.
        // When the chapter is the only segment there is no directory in front to test.
        if (ci >= 1 && CHAPTER_SEGMENT.test(segs[ci - 1]!)) continue
        const { lead, kw, post, num: rawNum } = m.groups as { lead: string; kw: string; post: string; num: string }
        // A page of the chapter (its comments, page 2) is not a chapter, whatever form the address takes.
        if (!isChapterPost(post)) return undefined
        opaqueId = Number.parseFloat(rawNum.replace(/[_-]/, ".")) >= ADDRESS_ID_MIN
        const leadTitle = lead.slice(0, -1)
        const before = ci >= 1 ? segs[ci - 1]!.toLowerCase() : ""
        const named = leadTitle.toLowerCase()
        // The title is embedded in the chapter segment when that segment carries the series name:
        // either it is the ONLY segment ("/one-piece-chapter-12", a flat per-title chapter URL some
        // sites use), or it sits DIRECTLY under a single leading directory ("/manga/one-piece-chapter-12",
        // the directory being a static "manga") that is not the series slug repeated in front of the
        // chapter ("/one-piece/one-piece-chapter-12"). A bare substring test mis-fired two ways: a title
        // that merely CONTAINS the directory word ("/comic/comics-world-chapter-5") was wrongly pooled
        // under the directory, and a real slug directory one level deeper
        // ("/comic/12345/one-piece-chapter-3") wrongly swallowed the slug. So require the chapter segment
        // to be the first path segment (ci===1, directory at ci-1 differing from the lead) for the
        // one-directory case, or the only segment (ci===0) for the flat case.
        // Also embedded when everything in front is only reader directories and a language ("/reader/en/...").
        const inFront = segs.slice(0, ci)
        const underReaderArea =
            ci >= 2 &&
            inFront.some(seg => READER_DIR_SEGMENT.test(seg)) &&
            inFront.every(seg => READER_DIR_SEGMENT.test(seg) || LANGUAGE_SEGMENT.test(seg))
        // A volume in front of the chapter word ("/lantern/volume-3-chapter-12") is no title when a folder can be. Releases
        // up to 0.35.3 took it for one where a title can be embedded.
        const volumeLead = !asWritten && ci >= 1 && VOLUME_SEGMENT.test(leadTitle) && !READER_DIR_SEGMENT.test(before)
        // After a series-name lead only the last chapter word of the segment is the chapter, which also keeps a
        // segment that repeats it from being read again from every one of them.
        const last = (part: string): string =>
            lead ? `(?![^\\W_]|\\.|${part}*?[-_]${escapeRegex(kw)}\\d+(?![^\\W_]|\\.))` : ""
        const embedded =
            leadTitle !== "" &&
            !volumeLead &&
            (ci === 0 || (ci === 1 && before !== named) || underReaderArea || isNameBehindLanguage(inFront, named))
        if (embedded) {
            embeddedTitle = leadTitle
            slugIdx = ci
            written = [...segs.slice(0, ci), leadTitle]
            // The words after the number are fixed here, without the decimal of "chapter-12-5.html": other words would
            // let news posts in. The other chapters go without them. Only where they are a title others have their own.
            const numberAndPost = rawNum + post
            const ruled = WHOLE_NUMBER.exec(numberAndPost)![0].length
            const words = numberAndPost.slice(Math.max(ruled, rawNum.length))
            const extension = PAGE_FILE_END.exec(words)?.[0] ?? ""
            const title = words.slice(0, words.length - extension.length)
            const fileEnd = escapeRegex(extension) || anyFile
            const own = (title && `(?:${escapeRegex(title)})?`) + (extension ? fileEnd : fileEnd && `(?:${fileEnd})?`)
            const ending = (part: string, open: string): string =>
                everyForm && title && isTitle(title) ? `(?:${fileEnd ? `${fileEnd}|` : ""}${last(part)}${open})` : own
            const named = `[-_]${escapeRegex(kw)}`
            chapterPieces = [`${NAME_IN_SEGMENT}${named}(${NUMBER_AND_PART})${ending("[^/]", CHAPTER_POST)}`]
            itemChapterPieces = [
                `{slug}${named}(?<chapterNumber>${NUMBER_AND_PART})${ending(ITEM_PART, ITEM_CHAPTER_POST)}`
            ]
            tail = segs.slice(ci + 1)
            continue
        }
        // Non-embedded needs a directory in front to name the series; a bare numbered chapter at the
        // root ("/chapter-12") with no title cannot, so it is not a recognisable shape.
        if (ci < 1) continue
        // A series-name lead ("one-piece-chapter-12") stays generic so it matches every series. A first-page
        // marker after the number stays a first-page marker in any spelling, or none. Whatever the address says after
        // the number, a chapter with a title, in parts or with neither is one too, with the same page file extension. A
        // site that shows its chapters without one can still list them with it; behind a series-name lead and a title
        // that could be a second chapter word, so there it does not count.
        const openPost = !isFirstPageMarker(post)
        const own = escapeRegex(PAGE_FILE_END.exec(post)?.[0] ?? "")
        const extension = everyForm && (own || (lead && post ? "" : anyFile))
        const plain = post === "" || BARE_FILE_EXTENSION.test(post)
        const openEnding = everyForm || !plain
        const ending = (part: string, open: string): string =>
            !openPost
                ? `(?:${FIRST_PAGE_MARKER})?`
                : extension
                  ? `(?:${extension}|${last(part)}${open})`
                  : last(part) + open
        const piece = (group: string, part: string, open: string): string =>
            `${lead ? CHAPTER_LEAD : ""}${escapeRegex(kw)}(${group}${NUMBER})${openEnding ? ending(part, open) : escapeRegex(post)}`
        const overVolume = ci >= 2 && VOLUME_SEGMENT.test(segs[ci - 1]!) && !READER_DIR_SEGMENT.test(segs[ci - 2]!)
        const isTakenForTitle = volumeLead && (ci === 1 || underReaderArea)
        written = isTakenForTitle ? [...segs.slice(0, ci), leadTitle] : segs.slice(0, overVolume ? ci - 1 : ci)
        slugIdx = nameAt(ci)
        const between = behindOrVolume(segs.slice(slugIdx + 1, ci))
        chapterPieces = [`${between}${piece("", "[^/]", plain ? CHAPTER_POST : ANY_POST)}`]
        itemChapterPieces = [`${between}${piece("?<chapterNumber>", ITEM_PART, ITEM_CHAPTER_POST)}`]
        tail = segs.slice(ci + 1)
    }
    if (slugIdx < 0) {
        for (let k = segs.length - 2; k >= 1 && slugIdx < 0; k--) {
            if (!isChapterWordAt(segs, k)) continue
            const idSegment = segs[k + 1]!
            const longId = LONG_ID_SEGMENT.test(idSegment)
            const tokenId = tokenIdPattern(idSegment)
            if (!longId && !tokenId && !NUMERIC_SEGMENT.test(idSegment)) continue
            const isWritten =
                ISSUE_FOLDER.test(segs[k]!) && !longId && segs.slice(0, k).some(seg => READER_DIR_SEGMENT.test(seg))
            if (isWritten && asWritten) continue
            written = segs.slice(0, isWritten ? k + 1 : k)
            slugIdx = nameAt(k)
            opaqueId = longId || !!tokenId || Number.parseFloat(idSegment.replace(/[_-]/, ".")) >= ADDRESS_ID_MIN
            const idPattern = tokenId ?? (opaqueId ? OPAQUE_ID : NUMBER)
            const open = everyForm && !opaqueId
            const word = behindPattern(segs.slice(slugIdx + 1, k)) + escapeRegex(segs[k]!)
            chapterPieces = [word, `(${idPattern})${open ? CHAPTER_POST : ""}`]
            itemChapterPieces = [word, `(?<chapterNumber>${idPattern})${open ? ITEM_CHAPTER_POST : ""}`]
            tail = segs.slice(k + 2)
        }
    }
    if (slugIdx < 0 && segs.length >= 3) {
        const last = segs.length - 1 - (PAGE_FILE_SEGMENT.test(segs[segs.length - 1]!) ? 1 : 0)
        const overVolume = last >= 2 && VOLUME_SEGMENT.test(segs[last - 1]!)
        const seriesIdx = seriesAt(segs, last)
        if (
            C_NUMBER_SEGMENT.test(segs[last]!) &&
            seriesIdx >= 1 &&
            segs.slice(0, seriesIdx).some(seg => READER_DIR_SEGMENT.test(seg))
        ) {
            written = segs.slice(0, overVolume ? last - 1 : last)
            slugIdx = nameAt(last)
            const between = behindOrVolume(segs.slice(slugIdx + 1, last))
            chapterPieces = [`${between}[cC](${NUMBER})${OPTIONAL_PAGE_FILE}`]
            itemChapterPieces = [`${between}[cC](?<chapterNumber>${NUMBER})${OPTIONAL_PAGE_FILE}`]
            tail = []
        }
    }
    if (slugIdx < 0 && segs.length === 1) {
        const form = READ_FORM_SEGMENT.exec(segs[0]!)
        if (form?.groups?.["title"]) {
            embeddedTitle = form.groups["title"]
            slugIdx = 0
            written = [embeddedTitle]
            chapterPieces = [`${READ_FORM_VERB}([^/"'<>]+?)[-_](${NUMBER})`]
            itemChapterPieces = [`${READ_FORM_VERB}{slug}[-_](?<chapterNumber>${NUMBER})`]
            tail = []
        }
    }
    // Bare trailing numeric chapter with no keyword ("/manga/<slug>/42", "/comic/<slug>/105"):
    // recognise it only when a known reader directory sits in front, so the series slug is the
    // segment before the number and an unrelated "/x/y/2024" is left alone.
    if (slugIdx < 0 && segs.length >= 2 && !endsInPageNumber(segs)) {
        // Right behind a volume or season the number is the chapter, and one more is its page ("/volume-4/21/3").
        const paged =
            asPage ||
            (segs.length >= 4 &&
                (isBehindNumbered(segs.at(-3)!) || isVolumeAt(segs, segs.length - 3)) &&
                NUMERIC_SEGMENT.test(segs.at(-2)!) &&
                PAGE_SEGMENT.test(segs.at(-1)!))
        const last = segs.length - (paged ? 2 : 1)
        const idSegment = segs[last]!
        // Only a short chapter-number-sized run qualifies. A long digit run (7-12) is an internal id,
        // and with no chapter keyword in front nothing proves it is a chapter list, so it stays
        // unrecognised (see the keyword path above, which handles ids because the keyword proves it).
        if (NUMERIC_SEGMENT.test(idSegment) && segs.slice(0, last - 1).some(seg => READER_DIR_SEGMENT.test(seg))) {
            written = segs.slice(0, last)
            slugIdx = nameAt(last)
            opaqueId = Number.parseFloat(idSegment.replace(/[_-]/, ".")) >= ADDRESS_ID_MIN
            const idPattern = opaqueId ? OPAQUE_ID : NUMBER_AND_PART
            const between = behindPattern(segs.slice(slugIdx + 1, last))
            chapterPieces = [`${between}(${idPattern})`]
            itemChapterPieces = [`${between}(?<chapterNumber>${idPattern})`]
            tail = segs.slice(last + 1)
        }
    }
    if (slugIdx < 0 && segs.length >= 3) {
        const last = segs.length - 1
        const tokenId = tokenIdPattern(segs[last]!)
        if (tokenId && segs.slice(0, last - 1).some(seg => READER_DIR_SEGMENT.test(seg))) {
            written = segs.slice(0, last)
            slugIdx = nameAt(last)
            opaqueId = true
            const between = behindPattern(segs.slice(slugIdx + 1, last))
            chapterPieces = [`${between}(${tokenId})`]
            itemChapterPieces = [`${between}(?<chapterNumber>${tokenId})`]
            tail = []
        }
    }
    if (slugIdx < 0 || tail.length > 2) return undefined

    const slug = embeddedTitle ?? segs[slugIdx]!
    // A file under a volume or season folder names no series, and every series of the site would share that one title.
    if (file && (VOLUME_SEGMENT.test(slug) || SEASON_SEGMENT.test(slug))) return undefined
    const prefix = segs.slice(0, slugIdx)
    if (NON_READER_SEGMENT.test(slug) || prefix.some(seg => NON_READER_SEGMENT.test(seg))) return undefined
    const prefixRegex = prefix.map(escapeRegex)
    const tailRegex = tailPattern(tail, everyForm)
    const seriesRegex = embeddedTitle === undefined ? ["([^/]+)"] : []
    const seriesToken = embeddedTitle === undefined ? ["{slug}"] : []
    const chapterPath = [...prefixRegex, ...seriesRegex, ...chapterPieces].join("/") + tailRegex
    const itemPath = [...prefixRegex, ...seriesToken, ...itemChapterPieces].join("/") + tailRegex
    const itemUrl = (path: string): string =>
        `(?=[^"'<>]{0,${MAX_LINK_LENGTH}}["'])(?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?/${path}/?)`
    // The number group becomes non-capturing: the visible anchor text is the number source here. One
    // optional wrapper tag (a <span> inside the <a>) is tolerated before the text.
    // A date needs no telling apart from a decimal then, which leaves the longest address shapes room under the limit.
    const itemTextPath = itemPath
        .replace(`(?<chapterNumber>${NUMBER})`, NUMBER.replace(NOT_A_DATE, ""))
        .replace("(?<chapterNumber>", "(?:")
    const chapterMatch = `^/${chapterPath}/?$`
    if (!new RegExp(chapterMatch).test(pathname)) return undefined
    const named = withoutIssue(written)
    const languages = written.slice(slugIdx + 1).filter(isLanguageFolder)
    const edition =
        languages.length === 1 && segs[slugIdx + 1] === languages[0] ? `(?:/${escapeRegex(languages[0]!)})?` : ""
    const shape = {
        folders: prefix,
        writtenSeries: `/${written.join("/")}`,
        ...(named.length > slugIdx + 1 && endsInVolume(named)
            ? { volume: named.at(-1)!, volumePath: `/${named.join("/")}` }
            : {}),
        chapterMatch,
        mangaMatch: `^/${[...prefixRegex, "([^/]+)"].join("/")}${edition}/?$`,
        seriesTemplate: `/${[...prefix, "{slug}"].join("/")}`,
        itemPattern: `href=["']${itemUrl(itemPath)}["']`,
        itemTextPattern: `<a\\b[^>]*?href=["']${itemUrl(itemTextPath)}["'][^>]*>(?:\\s*<[^>]{1,100}>)?\\s*(?<chapterText>[^<]{1,80})`,
        firstPage: tail.length > 0 ? (firstPagesOf(pathname)[0] ?? pathname) : pathname,
        opaqueId,
        slug
    }
    // A shape a profile would refuse is never offered.
    const patterns = [shape.chapterMatch, shape.mangaMatch, shape.itemPattern, shape.itemTextPattern]
    return patterns.every(pattern => pattern.length <= MAX_REGEX_LENGTH) ? shape : undefined
}

// Cheap URL-only check: does this look like a chapter/reader page? Needs no DOM and no host access.
export function looksLikeChapterUrl(url: string): boolean {
    try {
        return deriveChapterShape(new URL(url).pathname) !== undefined
    } catch {
        return false
    }
}

function titleCase(s: string): string {
    return s
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ")
}

// Some sites put a whole advertisement in og:site_name.
const LONGEST_SITE_NAME = 60

// A site's display name: og:site_name when present, else the registrable label of the host.
function siteDisplayName(signals: CaptureSignals, host: string): string {
    const fromMeta = [...(signals.ogSiteName?.trim() ?? "")].slice(0, LONGEST_SITE_NAME).join("").trim()
    if (fromMeta) return fromMeta
    const labels = host.replace(/^www\./, "").split(".")
    // Skip a second-level registry label (foo.co.uk -> "foo", not "Co").
    const registrable =
        labels.length > 2 &&
        labels[labels.length - 1]!.length === 2 &&
        SECOND_LEVEL_SUFFIX.test(labels[labels.length - 2]!)
            ? labels.length - 3
            : labels.length - 2
    const label = labels.length > 1 ? labels[registrable]! : labels[0]!
    return titleCase(label) || host || "My Source"
}

export type ChapterDraft = {
    profile: Record<string, unknown>
    // The page of the current chapter's title, a series or a volume, used to health-check the draft.
    seriesUrl: string
    // The template of a site that keeps its series under the language ("/read/lantern/en"), with the page to check then.
    otherSeries?: { url: string; template: string }
    // False when the page's own links do not corroborate the derived chapter shape.
    matchOk: boolean
}

// A chapter label rather than a bare number: page titles routinely end in a number that is not a
// chapter ("Mob Psycho 100"), so the title is only trusted when it names a chapter.
const LABELLED_CHAPTER = /(?:\b(?:chapter|chap|ch|episode|ep|issue|no|vol(?:ume)?)\b\.?\s*|#\s*|[第제]\s*)\d/i

function pathOf(href: string, base: URL): string | undefined {
    try {
        return new URL(href, base).pathname.replace(/\/+$/, "")
    } catch {
        return undefined
    }
}

function opaqueIdLength(url: URL, shape: ChapterShape): number {
    return new RegExp(shape.chapterMatch).exec(url.pathname)?.[2]?.length ?? 0
}

// Where a readable chapter number can come from on a page whose URL has only an internal id, and what
// kind of numbering the site's labels use. Undefined when no source yields a number.
function textNumbering(
    signals: CaptureSignals,
    url: URL,
    shape: ChapterShape
): { source: "text" | "title"; kind: ChapterLabelKind } | undefined {
    const here = url.pathname.replace(/\/+$/, "")
    const own = signals.links.find(
        l =>
            l.href.length <= MAX_LINK_LENGTH &&
            pathOf(l.href, url) === here &&
            parseChapterLabel(l.text).number !== undefined
    )
    const active = signals.activeChapterText
    const activeNumbered = active !== undefined && parseChapterLabel(active).number !== undefined
    const title = signals.docTitle
    const titleNumbered =
        title !== undefined && LABELLED_CHAPTER.test(title) && parseChapterLabel(title).number !== undefined
    if (!own && !activeNumbered && !titleNumbered) return undefined

    // The dominant label kind across the page's own chapter links decides the numbering kind.
    const corroborate = new RegExp(shape.itemPattern.replace("{slug}", () => slugPattern(shape.slug)))
    const counts = new Map<ChapterLabelKind, number>()
    const tally = (text: string): void => {
        const label = parseChapterLabel(text)
        if (label.number !== undefined) counts.set(label.kind, (counts.get(label.kind) ?? 0) + 1)
    }
    for (const l of signals.links) {
        if (l.href.length <= MAX_LINK_LENGTH && corroborate.test(`href="${l.href}"`)) tally(l.text)
    }
    if (active !== undefined) tally(active)
    if (title !== undefined && titleNumbered) tally(title)
    let kind: ChapterLabelKind = "chapter"
    let best = 0
    for (const [candidate, n] of counts) {
        if (n > best) {
            best = n
            kind = candidate
        }
    }
    return { source: own || activeNumbered ? "text" : "title", kind }
}

// Draft a format-2 profile from a chapter page. Returns undefined when the URL does not look like
// a chapter page, so the caller offers nothing rather than a broken source.
export function draftProfileFromChapterPage(
    signals: CaptureSignals,
    asPage = false,
    asWritten = false
): ChapterDraft | undefined {
    let url: URL
    try {
        url = new URL(signals.url)
    } catch {
        return undefined
    }
    const shape = deriveChapterShape(url.pathname, asPage, asWritten)
    if (!shape) return undefined

    // When the URL carries only an internal chapter id, the chapter number has to come from the page
    // text. A site that offers no readable number at all is not drafted if its id is too long to ever
    // have been a chapter number (nothing sensible could be stored); a short id keeps the URL reading.
    const text = shape.opaqueId ? textNumbering(signals, url, shape) : undefined
    if (shape.opaqueId && !text && opaqueIdLength(url, shape) > 6) return undefined

    // The chapter-page list pattern comes from the URL shape, so the link-based guess is skipped.
    const base = baseDraft(signals, undefined)
    const profile = {
        ...base,
        name: siteDisplayName(signals, url.hostname),
        match: { manga: shape.mangaMatch, chapter: shape.chapterMatch },
        series: { ...(base["series"] as Record<string, unknown>), urlTemplate: shape.seriesTemplate },
        list: text
            ? { itemPattern: shape.itemPattern, itemTextPattern: shape.itemTextPattern }
            : { itemPattern: shape.itemPattern },
        ...(text ? { numberSource: text.source, numberingKind: text.kind } : {})
    }
    // Function replacers: a slug taken from the URL path can contain "$&" / "$'" (legal in a path),
    // which a string replacement would expand instead of inserting literally.
    const series = shape.seriesTemplate.replace("{slug}", () => shape.slug)
    const pageOf = (path: string): string => new URL(shape.volumePath ?? path, url.origin).toString()
    const seriesUrl = pageOf(series)
    const corroborate = new RegExp(shape.itemPattern.replace("{slug}", () => slugPattern(shape.slug)))
    const matchOk =
        signals.links.length === 0 ||
        signals.links.some(l => l.href.length <= MAX_LINK_LENGTH && corroborate.test(`href="${l.href}"`))
    const [language] = shape.writtenSeries.split("/").slice(shape.folders.length + 2)
    const otherSeries =
        language && isLanguageFolder(language)
            ? { url: pageOf(`${series}/${language}`), template: `${shape.seriesTemplate}/${language}` }
            : undefined
    return { profile, seriesUrl, matchOk, ...(otherSeries ? { otherSeries } : {}) }
}
