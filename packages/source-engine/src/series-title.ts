// A page's share title often wraps the series name in the kind of work and reading words: "[Manga]: Manga
// The Shepherd Wizard Read", "Read The Shepherd Wizard Manga Online for Free". A leading bracketed type tag
// is never part of a name and is always taken off. A bare type word or reading word at either end can be
// part of a real name ("Manga Fair Trade", "Read or Dream"), so it is only taken off when the page heading
// or the series slug spells the name without it.

import { decodeSlug, stripSlugHash } from "./slug"

export type SeriesTitleHints = { heading?: string | undefined; slug?: string | undefined }

const DASHES = String.fromCharCode(0x2013, 0x2014)
const MARKS = String.fromCharCode(0x00b7, 0x2022, 0x00bb)

const TYPE_WORD = String.raw`(?:manga|manhwa|manhua|webtoons?|webcomics?|comics?|(?:light\s+|web\s+)?novels?)`
const PADDING_WORD = String.raw`(?:${TYPE_WORD}|read|online|for\s+free)`

// "[Manga]: ", "(Manhwa) - ", "[Webtoon] | ": a type word alone in brackets, and the separator after it.
const TYPE_TAG = new RegExp(String.raw`^\s*[[(]\s*${TYPE_WORD}\s*[\])]\s*(?:[-:|${DASHES}${MARKS}]{1,2}\s*)?`, "i")

// What sets a padding word off from the name next to it: spaces, or a comma, colon or bar, or a spaced dash.
// "Manga-ka" and "Re:Monster" are one word here.
const GAP = String.raw`(?:\s*[,:|]\s*|\s+[-${DASHES}${MARKS}]{1,2}\s+|\s+)`
const LEADING_PADDING = new RegExp(String.raw`^(?:${TYPE_WORD}|read)${GAP}`, "i")
const TRAILING_PADDING = new RegExp(String.raw`${GAP}(?:${TYPE_WORD}|read|online|free|for\s+free)$`, "i")
const PADDING_ONLY = new RegExp(String.raw`(?<![\p{L}\p{N}])${PADDING_WORD}(?![\p{L}\p{N}])`, "giu")

// A whole word of letters that is not padding: what a heading or slug needs to stand for a name.
const NAME_WORD = /^\p{L}{2,}$/u
const PADDING_WORDS = new Set([
    "manga",
    "manhwa",
    "manhua",
    "webtoon",
    "webtoons",
    "webcomic",
    "webcomics",
    "comic",
    "comics",
    "novel",
    "novels",
    "read",
    "online",
    "free"
])
// Words that alone name nothing: a heading or slug of only these ("The", "Of the") confirms no name.
const WEAK_WORDS = new Set(["the", "an", "of", "and", "or", "for", "to", "in", "on", "at", "by", "with", "from", "my"])

const MAX_STRIPS = 4

const wordsOf = (value: string): string[] =>
    value
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .toLocaleLowerCase("en")
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)

const keyOf = (value: string): string => wordsOf(value).join("")

const namesSomething = (words: readonly string[]): boolean =>
    words.some(word => NAME_WORD.test(word) && !PADDING_WORDS.has(word)) && !words.every(word => WEAK_WORDS.has(word))

// True when a text is nothing but type words and reading words ("[Manga]", "Read Manhwa Online").
export function isTitlePadding(title: string): boolean {
    return !/[\p{L}\p{N}]/u.test(title.replace(PADDING_ONLY, ""))
}

function withoutTypeTag(title: string): string {
    const rest = title.replace(TYPE_TAG, "").trim()
    return rest && !isTitlePadding(rest) ? rest : title.trim()
}

// The title with 0..MAX_STRIPS padding words taken off its start and its end, fewest taken first. A variant
// left with nothing but padding is not offered.
function paddingVariants(title: string): Array<{ text: string; key: string; strips: number }> {
    const starts = [title]
    for (let i = 0; i < MAX_STRIPS; i++) {
        const next = starts[starts.length - 1]!.replace(LEADING_PADDING, "")
        if (next === starts[starts.length - 1]) break
        starts.push(next)
    }
    const variants: Array<{ text: string; key: string; strips: number }> = []
    for (const [lead, start] of starts.entries()) {
        let text = start
        for (let trail = 0; ; trail++) {
            if (!isTitlePadding(text)) variants.push({ text: text.trim(), key: keyOf(text), strips: lead + trail })
            const next = text.replace(TRAILING_PADDING, "")
            if (next === text || trail === MAX_STRIPS) break
            text = next
        }
    }
    return variants.sort((a, b) => a.strips - b.strips)
}

// What a title can be once the padding is off, without its type tag: whole first, then with ever more words taken off.
export const titleForms = (title: string): string[] => paddingVariants(withoutTypeTag(title)).map(({ text }) => text)

// True when a title begins or ends in words that can be a site's: a type tag, a type word or a reading word.
export function hasTitlePadding(title: string): boolean {
    const tagless = withoutTypeTag(title)
    return tagless !== title.trim() || paddingVariants(tagless).length > 1
}

function headingTarget(heading: string | undefined): { text: string; key: string } | undefined {
    if (!heading) return undefined
    const text = withoutTypeTag(heading)
    const words = wordsOf(text)
    if (!namesSomething(words) || isTitlePadding(text)) return undefined
    return { text, key: words.join("") }
}

// The name a slug spells, once its per-series hash is off. A slug that is an id ("48213", a ULID, a bare
// hash, "manga-3f9c2b71") spells no name and confirms nothing.
function slugTarget(slug: string | undefined): string | undefined {
    if (!slug) return undefined
    const words = wordsOf(stripSlugHash(decodeSlug(slug)))
    return namesSomething(words) ? words.join("") : undefined
}

// The series name the heading or the slug shows the title holds, or undefined when neither spells any form of
// it with padding taken off.
export function hintedSeriesTitle(title: string, hints: SeriesTitleHints): string | undefined {
    const tagless = withoutTypeTag(title)
    const variants = paddingVariants(tagless)
    const heading = headingTarget(hints.heading)
    if (heading) {
        const hit = variants.find(variant => variant.key === heading.key)
        if (hit) return hit.strips === 0 ? tagless : heading.text
    }
    const slug = slugTarget(hints.slug)
    if (slug) {
        const hit = variants.find(variant => variant.key === slug)
        if (hit) return hit.text
    }
    return undefined
}

export function tidySeriesTitle(title: string, hints: SeriesTitleHints = {}): string {
    return hintedSeriesTitle(title, hints) ?? withoutTypeTag(title)
}
