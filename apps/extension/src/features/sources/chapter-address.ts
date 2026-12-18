import { seriesSlugKey } from "@amr/source-engine"

// The series a chapter address names, read by a chapter pattern (group 1 the series, group 2 the number), when
// the address ends at the chapter: nothing but the chapter's own suffix follows its number. Undefined for an
// address that goes on (a second page of the chapter, its comments) or that the pattern does not read. Keyed so
// a code or hash the site changes on its own does not make it another series. Only for telling whether a page is
// a chapter of a known series; which title a chapter is filed under is decided by exact matching elsewhere.
export function seriesKeyOfChapterAddress(chapterMatch: string, pathname: string): string | undefined {
    const read = new RegExp(chapterMatch, "d").exec(pathname)
    const slug = read?.[1]
    const numberEnd = read?.indices?.[2]?.[1]
    if (!slug || numberEnd === undefined) return undefined
    if (pathname.slice(numberEnd).replace(/\/$/, "").includes("/")) return undefined
    return seriesSlugKey(slug)
}

// The series a series address names under a series pattern, keyed the same way.
export function seriesKeyOfSeriesAddress(seriesMatch: string, address: string | undefined): string | undefined {
    if (!address || !URL.canParse(address)) return undefined
    const slug = new RegExp(seriesMatch).exec(new URL(address).pathname)?.[1]
    return slug ? seriesSlugKey(slug) : undefined
}
