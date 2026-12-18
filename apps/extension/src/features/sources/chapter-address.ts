import { seriesSlugKey } from "@amr/source-engine"

// A fixed word some sites put after the chapter ("/chapter-4/all"). One holding a digit is a page of the chapter,
// and one of these words is a page about it, not the chapter itself.
const FIXED_TAIL = /^[a-z][a-z_-]{0,30}$/i
const NOT_THE_CHAPTER = new Set(["comment", "comments", "review", "reviews", "discussion", "discussions"])

// The series a chapter address names, read by a chapter pattern (group 1 the series, group 2 the number), when
// the address ends at the chapter: after its number only the chapter's own suffix and at most two fixed words.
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
    const fixed = (segment: string) => FIXED_TAIL.test(segment) && !NOT_THE_CHAPTER.has(segment.toLowerCase())
    return tail.length <= 2 && tail.every(fixed) ? seriesSlugKey(slug) : undefined
}

// The series a series address names under a series pattern, keyed the same way.
export function seriesKeyOfSeriesAddress(seriesMatch: string, address: string | undefined): string | undefined {
    if (!address || !URL.canParse(address)) return undefined
    const slug = new RegExp(seriesMatch).exec(new URL(address).pathname)?.[1]
    return slug ? seriesSlugKey(slug) : undefined
}
