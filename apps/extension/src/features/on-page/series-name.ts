// The series name a chapter page shows for itself, read from its own og:title, document title or heading.
// Those name the chapter and the site as well ("Lantern Keeper Chapter 3 - Reader Demo"), so the chapter
// label and the site's name are taken off. A name is only kept when it shares a word with the series slug
// in the address, which is what stops a site-wide title ("Read comics online") or a challenge page ("Just a
// moment...") being taken for the series.

import {
    hasTitlePadding,
    hintedSeriesTitle,
    isTitlePadding,
    nameOfPiece,
    seriesOfPiece,
    seriesSlugKey,
    stripSlugHash,
    tidySeriesTitle,
    titleForms,
    type SeriesTitleHints
} from "@amr/source-engine"
import type { LibraryManga } from "../../core/db/database"
import { sanitizePageText } from "../../core/page-text"
import { titleKey } from "../../core/work-identity"

export type PageNameSignals = {
    ogTitle?: string | undefined
    docTitle?: string | undefined
    heading?: string | undefined
    siteName?: string | undefined
}

const MAX_SERIES_NAME_LENGTH = 120

// The long dashes, middle dot, bullet and guillemet a page title may use between its parts, by code point.
const DASHES = String.fromCharCode(0x2013, 0x2014)
const MARKS = String.fromCharCode(0x00b7, 0x2022, 0x00bb)
const TRAILING_PUNCTUATION = new RegExp(String.raw`[\s,:;([/${DASHES}-]+$`)

// A separator between the parts of a page title: a dash, colon, bar or one of the marks above with spaces
// on both sides, or a bare bar. "Re:Monster" and "Spider-Man" are not split.
const SEPARATOR = new RegExp(String.raw`\s+[-:|${DASHES}${MARKS}]{1,2}\s+|\s*\|\s*`)

// Where a chapter label starts: "Chapter 12", "Ch. 3", "Episode 4", "Ep 5", "Vol. 2", "#12", "第12话", "제12화".
const CHAPTER_LABEL =
    /(?:^|[\s([,])(?:chapters?|chap|ch|episodes?|eps?|vol(?:ume)?|issue|part)\.?\s*#?\s*\d|(?:^|\s)#\d|[第제]\s*\d/i

// Words too common to show a page title names this series.
const WEAK_WORDS = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "read",
    "online",
    "free",
    "chapter",
    "episode",
    "manga",
    "manhwa",
    "manhua",
    "comic",
    "comics",
    "webtoon"
])

// A whole CJK chapter label: "第01話", "第12话", "第3章", "第100集", "제12화", with ASCII or full-width digits.
// Season and volume labels ("第2季", "第3卷") are not chapter labels.
const CJK_CHAPTER_LABEL = /[第제]\s*[0-9０-９]+(?:[.．][0-9０-９]+)?\s*[话話章回集화]/
const CJK_LETTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const CJK_ONLY = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{N}\p{P}\sー～]+$/u

// Romanized spellings a slug may use for a CJK name. Each word of the slug has to split whole into syllables
// of the system that fits the name's script, so an English slug ("lantern-keeper") is not read as one.
const PINYIN =
    /^(?:(?:zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(?:iang|iong|uang|ang|eng|ing|ong|iao|ian|uai|uan|ai|ei|ui|ao|ou|iu|ie|ve|ue|er|an|en|in|un|ia|ua|uo|a|o|e|i|u|v))+$/
const ROMAJI = /^(?:(?:[kstpc](?=[kstpc]))?(?:ky|gy|sh|sy|ch|ts|ny|hy|my|ry|by|py|dy|j|[kgsztdnhbpmyrwfv])?[aeiou]|n)+$/
const HANGUL_ROMANIZED =
    /^(?:(?:kk|tt|pp|ss|jj|ch|[gkndrlmbpsjth])?(?:yae|wae|yeo|ae|ya|eo|ye|wa|oe|yo|wo|we|wi|yu|eu|ui|a|e|o|u|i)(?:ng|[kntlmp])?)+$/
const HAN = /\p{Script=Han}/u
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const HANGUL = /\p{Script=Hangul}/u

// Words a site puts next to any series name ("manga", "read online", "free"), in Chinese, Japanese and Korean.
// A name made only of these is not a series name, and a name ending in them has them taken off.
const CJK_GENERIC_WORDS = [
    "在线阅读",
    "在線閱讀",
    "在线观看",
    "在線觀看",
    "免费阅读",
    "免費閱讀",
    "最新章节",
    "最新章節",
    "全集",
    "在线",
    "在線",
    "免费",
    "免費",
    "阅读",
    "閱讀",
    "漫画",
    "漫畫",
    "连载",
    "連載",
    "韩漫",
    "韓漫",
    "日漫",
    "条漫",
    "條漫",
    "マンガ",
    "まんが",
    "無料",
    "オンライン",
    "読む",
    "만화",
    "웹툰",
    "무료",
    "온라인",
    "보기",
    "읽기"
]
const CJK_GENERIC_TAIL = new RegExp(`(?:[\\s\\p{P}ー～]*(?:${CJK_GENERIC_WORDS.join("|")}))+[\\s\\p{P}ー～]*$`, "u")

function decodeSlug(slug: string): string {
    try {
        return decodeURIComponent(slug)
    } catch {
        return slug
    }
}

const wordsOf = (value: string): string[] =>
    value
        .toLocaleLowerCase("en")
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)

const keyOf = (value: string): string => wordsOf(value).join("")

// "Read <name> Online" is a site's wording around the name unless the heading or slug spells the name with it.
// "Read or Dream" is never such wording.
const READING_LEAD = /^read\s+(?!(?:or|and)\s)/i
const READING_TAIL = /\s+(?:online(?:\s+free)?|for\s+free)$/i
const hasReadingWords = (name: string): boolean => /^read\s/i.test(name) || READING_TAIL.test(name)
const cutReadingWords = (name: string): string => name.replace(READING_LEAD, "").replace(READING_TAIL, "").trim()
// A site's own page heading: "<name> Manga Online", "<name> Read Online for Free".
const SITE_ONLINE =
    /(?:^|\s)(?:manga|manhwa|manhua|webtoons?|comics?|novels?|read|free)\s+online(?:\s+(?:for\s+)?free)?$/i
// The number some sites put in front of a slug ("4821-sword-world-online").
const NUMBER_ID = /^\d+[-_](?=.*\p{L})/u

// The part up to its first chapter label. A later label ("Part 2" in "<name> Part 2 Chapter 3") is only kept
// in the name when the heading or slug spells the name with it.
function withoutChapter(part: string, hints: SeriesTitleHints): string {
    const cjk = part.search(CJK_CHAPTER_LABEL)
    const end = cjk >= 0 ? cjk : part.length
    const cuts = [...part.matchAll(new RegExp(CHAPTER_LABEL.source, "gi"))].map(m => m.index).filter(i => i < end)
    const names = [...cuts, end].map(at => part.slice(0, at).replace(TRAILING_PUNCTUATION, "").trim())
    return names.find(name => hintedSeriesTitle(name, hints) !== undefined) ?? names[0]!
}

// A last "Online" or "For Free" can be the name's own, unless other wording of a site's is in front of it or around the
// name.
const OWN_TAIL =
    /(?<!(?:^|\s)(?:manga|manhwa|manhua|webtoons?|comics?|novels?|read|free|online))\s(?:online|for\s+free)$/i
const canEndIn = (name: string): boolean => OWN_TAIL.test(name) && !READING_LEAD.test(name)
const TYPE_BEHIND = /[-_](?:manga|manhwa|manhua|webtoon|comic|novel)$/i

// The address decides, and the page's heading only where the address is just a number. What can be the name's own is
// also looked for in an address with a number, a code or the type of work behind it: "<name> Online Novel" is in no
// site's order.
function withoutReadingWords(name: string, hints: SeriesTitleHints, isHeading: boolean): string {
    const { slug = "" } = hints
    const typeless = slug.replace(/[-_]\d+$/, "").replace(TYPE_BEHIND, "")
    const hinted =
        hintedSeriesTitle(name, hints) ??
        hintedSeriesTitle(name, { slug: slug.replace(NUMBER_ID, "") }) ??
        (canEndIn(name) ? (nameInAddress(name, slug) ?? nameInAddress(name, typeless)) : undefined)
    if (hinted && hasReadingWords(hinted)) return hinted
    const isShown = isHeading && /^\d+$/.test(slug) && /\sonline$/i.test(name) && canEndIn(name)
    return isShown ? name : cutReadingWords(name)
}

// The name version 0.35.3 gave a series it now names in full ("Sword World" for "Sword World Online"), or undefined
// when it gave the same one. A library can still hold a title under it.
export function nameAsOnceCut(name: string, slug: string): string | undefined {
    const spelled = hintedSeriesTitle(name, { slug })
    if (spelled && hasReadingWords(spelled)) return undefined
    const cut = name
        .replace(/^read\s+/i, "")
        .replace(READING_TAIL, "")
        .trim()
    return cut && cut !== name ? cut : undefined
}

// Whether the title's name was given on this device, out of its page or its old name, or cut from the one the account
// has (`accountName`). No reader chose such a name.
export function isNameGivenHere(
    title: Pick<LibraryManga, "title" | "pageName" | "sourceMangaId">,
    accountName?: string
): boolean {
    if (title.pageName !== undefined && title.pageName === title.title) return true
    const cut = accountName ? nameAsOnceCut(accountName, title.sourceMangaId ?? "") : undefined
    return cut !== undefined && titleKey(cut) === titleKey(title.title)
}

// The keys a part naming the site itself has: og:site_name, and the host with and without its suffix.
function siteKeys(host: string, siteName: string | undefined): Set<string> {
    const bare = host.toLowerCase().replace(/^www\./, "")
    const keys = new Set([keyOf(bare), keyOf(bare.replace(/\.[^.]+$/, ""))])
    if (siteName) keys.add(keyOf(siteName))
    keys.delete("")
    return keys
}

function romanizes(words: string[], name: string): boolean {
    const systems = HANGUL.test(name)
        ? [HANGUL_ROMANIZED]
        : KANA.test(name)
          ? [ROMAJI]
          : HAN.test(name)
            ? [PINYIN, ROMAJI]
            : []
    return systems.some(system => words.every(word => system.test(word)))
}

// A romanized slug cannot share a word with a name written in CJK, so a CJK name is taken instead when the
// slug spells such a name and the name is the text right in front of a whole CJK chapter label, in its own
// part ("<name>/第01話") or as the part before one ("<name> - 第01話 - <site>"). A site-wide title or a
// challenge page carries no chapter label. Generic words ("漫画", "在线阅读") are taken off its end.
function cjkNameBeforeLabel(name: string, part: string, next: string | undefined, slug: string[]): string | undefined {
    if (!CJK_ONLY.test(name)) return undefined
    if (part.search(CJK_CHAPTER_LABEL) <= 0 && next?.trim().search(CJK_CHAPTER_LABEL) !== 0) return undefined
    const bare = name.replace(CJK_GENERIC_TAIL, "").trim()
    if (!CJK_LETTER.test(bare) || !romanizes(slug, bare)) return undefined
    return bare
}

function slugWords(slug: string): string[] {
    return wordsOf(stripSlugHash(decodeSlug(slug))).filter(
        word => word.length >= 3 && /\p{L}/u.test(word) && !WEAK_WORDS.has(word)
    )
}

type NameContext = { slug: string; host: string; siteName?: string | undefined }

// The series name in one page title, or undefined when no part of it names this series. A part sharing a
// word with the slug wins; the CJK name in front of a chapter label is only taken when no part does. A type
// tag and the padding the hints show is not part of the name are taken off, and a part that is nothing but
// that padding ("[Manga]") names nothing.
function nameFromTitle(
    raw: string | undefined,
    context: NameContext,
    cjk: boolean,
    hints: SeriesTitleHints,
    isHeading = false
): string | undefined {
    const text = sanitizePageText(raw ?? "", 400)
    if (!text) return undefined
    const site = siteKeys(context.host, context.siteName)
    const wanted = slugWords(context.slug)
    const parts = text.split(SEPARATOR)
    const known = { ...hints, slug: context.slug }
    for (const [index, part] of parts.entries()) {
        let name = withoutReadingWords(withoutChapter(part, known), known, isHeading)
        const key = keyOf(name)
        if (!key || site.has(key) || site.has(keyOf(cutReadingWords(name)))) continue
        if (cjk) {
            const bare = cjkNameBeforeLabel(name, part, parts[index + 1], wanted)
            if (!bare || site.has(keyOf(bare))) continue
            name = bare
        } else {
            const words = new Set(wordsOf(name))
            if (wanted.length > 0 && !wanted.some(word => words.has(word))) continue
        }
        const clean = sanitizePageText(tidySeriesTitle(name, hints), MAX_SERIES_NAME_LENGTH)
        if (clean && !isTitlePadding(clean)) return clean
    }
    return undefined
}

function romanizedSlug(slug: string): boolean {
    const words = slugWords(slug)
    return words.length > 0 && words.every(word => /^[a-z]+$/.test(word))
}

export function seriesNameFromTitle(raw: string | undefined, context: NameContext): string | undefined {
    const hints = { slug: context.slug }
    return (
        nameFromTitle(raw, context, false, hints) ??
        (romanizedSlug(context.slug) ? nameFromTitle(raw, context, true, hints) : undefined)
    )
}

// What a site writes around a name on the page of a series: "Read <name> Manga Online for Free".
const PAGE_TAIL =
    /(?:\s+(?:manga|manhwa|manhua|webtoons?|comics?|novels?))?\s+online\s+(?:for\s+)?free\b|\s+(?:manga|manhwa|manhua|webtoons?|comics?|novels?)\s+online\b/i

// The name a series page gave, without that wording. A name without it, or one the address spells, stays as it is.
export function withoutPageWords(name: string, context: NameContext): string {
    const spelled = hintedSeriesTitle(name, { slug: context.slug })
    const isWrapped = PAGE_TAIL.test(name) || (READING_LEAD.test(name) && /\s(?:online|free)\b/i.test(name))
    if (spelled || !isWrapped) return spelled ?? name
    const bare = name.replace(PAGE_TAIL, "").replace(READING_LEAD, "").trim()
    // An "Online" in front of the site's own one is the name's.
    if (PAGE_TAIL.test(name) && canEndIn(bare)) return bare
    return (seriesNameFromTitle(bare, context) ?? bare) || name
}

// The series name the page shows: og:title first, then the document title, then the main heading. A title
// sharing a word with the slug is preferred over a CJK name read from any of them. The series name the heading
// shows, read as written, is what tells a share title's padding ("[Manga]: Manga <name> Read") from its name.
export function seriesNameFromPage(
    signals: PageNameSignals,
    context: { slug: string; host: string }
): string | undefined {
    const named = { ...context, siteName: signals.siteName }
    const heading = nameFromTitle(signals.heading, named, false, {}, true)
    const hints = { heading, slug: context.slug }
    const titles: Array<[string | undefined, SeriesTitleHints, boolean]> = [
        [signals.ogTitle, hints, false],
        [signals.docTitle, hints, false],
        [signals.heading, {}, true]
    ]
    for (const cjk of [false, true]) {
        if (cjk && !romanizedSlug(context.slug)) break
        for (const [raw, titleHints, isHeading] of titles) {
            const name = nameFromTitle(raw, named, cjk, titleHints, isHeading)
            if (name) return name
        }
    }
    return undefined
}

// The same for the title at an address. The page of a volume, season or part often names its series alone, and then the
// series is what tells the site's words from the name.
export function titleNameFromPage(
    signals: PageNameSignals,
    { mangaUrl, ...context }: { slug: string; host: string; mangaUrl?: string | undefined }
): string | undefined {
    const own = seriesNameFromPage(signals, context)
    const slug = seriesOfPiece(mangaUrl)
    if (slug === undefined || (own && nameOfPiece(own, mangaUrl) === own)) return own
    const name = seriesNameFromPage(signals, { ...context, slug })
    return name ? cleanTitleName(name, { slug, mangaUrl }) : own && nameOfPiece(own, mangaUrl)
}

const plain = (value: string): string => value.normalize("NFKD").replace(/\p{M}+/gu, "")

function holdsWords(text: string, name: string): boolean {
    const words = new Set(wordsOf(plain(text)))
    return wordsOf(plain(name)).every(word => words.has(word))
}
const spells = (text: string, name: string): boolean => keyOf(plain(text)).includes(keyOf(plain(name)))

// The name the title's own address spells, also without the number or the code a site puts around it.
function nameInAddress(title: string, slug: string): string | undefined {
    for (const form of [slug, slug.replace(NUMBER_ID, ""), slug.replace(/[-_]\d+$/, ""), seriesSlugKey(slug)]) {
        const name = hintedSeriesTitle(title, { slug: form })
        if (name) return name
    }
    return undefined
}

// The folders in front ("manga/lantern-keeper") name no series.
const lastFolder = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

// Whether the address is this name and nothing more, but for the number or code around it.
export const isAddressOf = (name: string, path: string): boolean => nameInAddress(name, lastFolder(path)) === name

// Whether the words left of the name and right of it are a site's, though the page is not at hand: words on both sides,
// or two on one side in a site's order ("<name> Manga Online", "Read Manga <name>"). In "<name> Online Manga" the first
// can be the name's.
const areSiteWords = (before: string, after: string): boolean =>
    (before !== "" && after !== "") || SITE_ONLINE.test(after) || /^read\s+\S/i.test(before)

// The real name in a stored one that still has a site's words around it ("[Manga]: Manga Lantern Keeper Read"), or
// undefined when nothing shows which words are the site's. A tag is never part of a name. A bare word can be ("Sword
// World Online"), so without the page the address has to spell what is left of a tagged name, or of one with more words
// around it. On its page, the main heading has to name the series without words that a share title there has.
export function nameInSiteWords(
    stored: string,
    { slug: path, host }: { slug: string; host: string },
    page?: PageNameSignals
): string | undefined {
    const slug = lastFolder(path)
    const bare = tidySeriesTitle(stored)
    const tagged = bare !== stored.trim()
    const spelled = nameInAddress(bare, slug)
    if (spelled) {
        const [before = "", after = ""] = bare.split(spelled)
        if (tagged || areSiteWords(before, after)) return spelled
    }

    const heading = page?.heading ?? ""
    const address = decodeSlug(slug)
    const isShown = [address, heading].some(text => spells(text, bare))
    if (tagged && (isShown || !hasTitlePadding(bare))) return bare
    if (!page || isShown) return undefined
    const shared = [page.ogTitle, page.docTitle].flatMap(text => (text ?? "").split(SEPARATOR))
    if (!tagged && !shared.some(part => spells(part, bare))) return undefined
    // An address that has no word of the saved name says as little about the heading as a number.
    const isNamed = slugWords(slug).some(word => holdsWords(bare, word))
    const name = seriesNameFromPage({ heading, siteName: page.siteName }, { slug: isNamed ? slug : "0", host })
    if (!name || !hintedSeriesTitle(bare, { slug: wordsOf(name).join("-") })) return undefined
    // Every word of the name that the heading writes stays, a last "Online" as well. In a site's own wording ("<name>
    // Manga Online", or "Read <name> Online") the address has to have such words too. Where the address does not name the
    // series, the saved name has to be worded that way as well: "Read" and "Online" can be the name's own.
    const isFramed = (form: string): boolean =>
        READING_LEAD.test(bare) &&
        !/^read\s/i.test(form) &&
        [heading, bare].every(text => keyOf(plain(text)).endsWith(keyOf(plain(form))))
    const isWording = (form: string): boolean =>
        SITE_ONLINE.test(form) || (READING_LEAD.test(heading) && hasReadingWords(form) && (isNamed || isFramed(form)))
    return titleForms(bare).find(form => spells(heading, form) && (spells(address, form) || !isWording(form)))
}

// The name the series page of a title gave, without a site's words where its address shows them, and with the volume,
// season or part it is.
export function cleanTitleName(
    shown: string,
    { slug, mangaUrl }: { slug: string; mangaUrl?: string | undefined }
): string {
    const series = seriesOfPiece(mangaUrl)
    const whole = nameInSiteWords(shown, { slug, host: "" })
    if (whole || series === undefined) return nameOfPiece(whole ?? shown, mangaUrl)
    const named = nameOfPiece(shown, mangaUrl)
    const piece = nameOfPiece("", mangaUrl)
    const bare = named.endsWith(piece) ? named.slice(0, -piece.length) : named
    const clean = nameInSiteWords(bare, { slug: series, host: "" })
    return clean ? nameOfPiece(clean, mangaUrl) : named
}
