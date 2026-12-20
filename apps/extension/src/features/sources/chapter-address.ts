import { isFirstPageMarker, seriesSlugKey } from "@amr/source-engine"

// A page about a chapter rather than the chapter itself.
const NOT_THE_CHAPTER =
    /^(?:downloads?|report|print|share|comments?|discuss(?:ions?)?|reviews?|repl(?:y|ies)|edit|login|dl)$/i

// The words a chapter's address may end in after its number ("/chapter-4/all", "/chapter-4/en-us"). Turning a site
// on from a title the user already reads takes any word; learning from a page the user merely opened takes only
// the words that show the chapter itself, so a page of the chapter never teaches the site a shape. A page number
// is never one of them.
const CHAPTER_TAIL = {
    "turn-on": /^[a-z_-]+$/i,
    learn: /^(?:all|full|raw|amp|read|view(?:er)?|reader|webtoon|vertical|english|[a-z]{2}(?:[-_][a-z]{2,4})?)$/i
}

const PAGE_WORD = /^(?:p|pg|pages?)$/i
const PAGE_NUMBER = /^(?:p|pg|page)\d+$/i

// Words written after the number inside the chapter's own segment ("chapter-4-comments", "chapter-4-page-2.html"): a
// chapter title there is fine, a page of the chapter or a page number is not. A first-page marker
// ("chapter-12-page-1") is the chapter itself on a site that writes one on every chapter address.
function namesAnotherPage(rest: string): boolean {
    const parts = rest.split(/[-_.]/).filter(Boolean)
    return parts.some(
        (part, i) =>
            NOT_THE_CHAPTER.test(part) ||
            PAGE_NUMBER.test(part) ||
            (PAGE_WORD.test(part) && /^\d+$/.test(parts[i + 1] ?? ""))
    )
}

// The series a chapter address names, read by a chapter pattern (group 1 the series, group 2 the number), when
// the address ends at the chapter: after its number only the chapter's own suffix and at most two such words.
// Undefined for an address that goes on (a second page of the chapter, its comments) or that the pattern does
// not read. Keyed so a code or hash the site changes on its own does not make it another series. Only for telling
// whether a page is a chapter of a known series; which title a chapter is filed under is decided by exact
// matching elsewhere.
export function seriesKeyOfChapterAddress(
    chapterMatch: string,
    pathname: string,
    use: keyof typeof CHAPTER_TAIL
): string | undefined {
    const read = new RegExp(chapterMatch, "d").exec(pathname)
    const slug = read?.[1]
    const numberEnd = read?.indices?.[2]?.[1]
    if (!slug || numberEnd === undefined) return undefined
    const [rest = "", ...after] = pathname.slice(numberEnd).split("/")
    if (!isFirstPageMarker(rest) && namesAnotherPage(rest)) return undefined
    const tail = after.filter(Boolean)
    const ends = (word: string) =>
        CHAPTER_TAIL[use].test(word) && !word.split(/[-_.]/).some(part => NOT_THE_CHAPTER.test(part))
    return tail.length <= 2 && tail.every(ends) ? seriesSlugKey(slug) : undefined
}

// The series a series address names under a series pattern, keyed the same way.
export function seriesKeyOfSeriesAddress(seriesMatch: string, address: string | undefined): string | undefined {
    if (!address || !URL.canParse(address)) return undefined
    const slug = new RegExp(seriesMatch).exec(new URL(address).pathname)?.[1]
    return slug ? seriesSlugKey(slug) : undefined
}
