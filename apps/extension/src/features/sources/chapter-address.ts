import { seriesSlugKey } from "@amr/source-engine"

// The words some sites put after a chapter's number that still show the chapter itself ("/chapter-4/all",
// "/chapter-4/en"). Any other word is a page of the chapter or about it (its comments, a download, a report).
const CHAPTER_TAIL = /^(?:all|full|raw|amp|read|view|[a-z]{2})$/

// The series a chapter address names, read by a chapter pattern (group 1 the series, group 2 the number), when
// the address ends at the chapter: after its number only the chapter's own suffix and at most two such words.
// Undefined for an address that goes on (a second page of the chapter, its comments) or that the pattern does
// not read. Keyed so a code or hash the site changes on its own does not make it another series. Only for telling
// whether a page is a chapter of a known series; which title a chapter is filed under is decided by exact
// matching elsewhere.
export function seriesKeyOfChapterAddress(chapterMatch: string, pathname: string): string | undefined {
    const read = new RegExp(chapterMatch, "d").exec(pathname)
    const slug = read?.[1]
    const numberEnd = read?.indices?.[2]?.[1]
    if (!slug || numberEnd === undefined) return undefined
    const tail = pathname.slice(numberEnd).split("/").slice(1).filter(Boolean)
    return tail.length <= 2 && tail.every(word => CHAPTER_TAIL.test(word)) ? seriesSlugKey(slug) : undefined
}

// The series a series address names under a series pattern, keyed the same way.
export function seriesKeyOfSeriesAddress(seriesMatch: string, address: string | undefined): string | undefined {
    if (!address || !URL.canParse(address)) return undefined
    const slug = new RegExp(seriesMatch).exec(new URL(address).pathname)?.[1]
    return slug ? seriesSlugKey(slug) : undefined
}
