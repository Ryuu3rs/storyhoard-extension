import {
    chapterOfPage,
    holdsSeries,
    isChapterPost,
    isFirstPageSegment,
    isLanguageFolder,
    seriesSlugKey
} from "@amr/source-engine"

// A page about a chapter rather than the chapter itself.
const NOT_THE_CHAPTER =
    /^(?:downloads?|report|print|share|comments?|discuss(?:ions?)?|reviews?|repl(?:y|ies)|edit|login|dl)$/i

// The words a chapter's address may end in after its number ("/chapter-4/all", "/chapter-4/en-us"). Turning a site
// on from a title the user already reads takes any word; learning from a page the user merely opened takes only
// the words that show the chapter itself, so a page of the chapter never teaches the site a shape. A page number
// is never one of them; the first page is judged apart, see seriesKeyOfChapterAddress.
const CHAPTER_TAIL = {
    "turn-on": /^[a-z_-]+$/i,
    learn: /^(?:all|full|raw|amp|read|view(?:er)?|reader|webtoon|vertical|english|[a-z]{2}(?:[-_][a-z]{2,4})?)$/i
}

// A chapter or volume number, never a series name ("12", "c012", "vol-2").
const NUMBERED_SEGMENT = /^(?:c|v|vol|volume)?[-_.]?\d{1,6}(?:[._-]\d{1,6})?$/i

const VOLUME_NUMBER = /^v/i

const seriesPath = (address: string | undefined): string | undefined =>
    address && URL.canParse(address) ? new URL(address).pathname.replace(/\/+$/, "") : undefined

// A folder a site puts between its series directory and the number of a series: "/comic/view/1234/5",
// "/webtoon/en-us/1234/5".
const SECTION_FOLDER = /^(?:view(?:er)?|details?|online|read[-_]online|action|[a-z]{2}[-_][a-z]{2,4})$/i

// Whether every folder in front is one of the site's own, a series directory among them, so none can be a title. A
// language alone ("/en/") is no series directory.
const holdsNoTitle = (folder: string): boolean => {
    const parts = folder.split("/").filter(Boolean)
    return (
        parts.some(part => part.length > 2 && holdsSeries(part)) &&
        parts.every(part => holdsSeries(part) || SECTION_FOLDER.test(part))
    )
}

// "/manga/demo-title/12/1" reads as chapter 1 of a series called "12", when it is page 1 of chapter 12. A bare
// number straight after a number names a series only when a directory that holds series is right in front of it, when
// it is the series address of a title in the library ("/comic/111/86"), or when no folder in front can be a title. A
// title that is only that number ("/manga/12") proves nothing: the page would be filed under it. From 1000 up it does,
// as hardly a chapter runs that high. A volume never is a series, nor is a number inside the address of another title.
function readsPageAsChapter(
    pathname: string,
    slug: string,
    slugStart: number,
    numberStart: number,
    titleAddresses: readonly (string | undefined)[]
): boolean {
    if (!NUMBERED_SEGMENT.test(slug) || pathname.slice(slugStart + slug.length, numberStart) !== "/") return false
    const folder = pathname.slice(0, slugStart - 1)
    if (holdsSeries(folder.split("/").at(-1) ?? "")) return false
    if (VOLUME_NUMBER.test(slug)) return true
    const titles = new Set(titleAddresses.map(seriesPath))
    if (titles.has(folder)) return true
    const isSeriesNumber = (path: string | undefined) =>
        Number(slug) >= 1000 && path?.endsWith(`/${slug}`) && holdsSeries(path.split("/").at(-2) ?? "")
    return !titles.has(`${folder}/${slug}`) && !holdsNoTitle(folder) && ![...titles].some(isSeriesNumber)
}

// The address of each title's series. A title without one whose name could be taken for a language ("It") gets the one
// its name would have, so its chapters are not taken for a folder of that language.
export function seriesAddressesOf(
    titles: readonly { mangaUrl?: string | undefined; normalizedTitle: string }[]
): (string | undefined)[] {
    return titles.map(
        ({ mangaUrl, normalizedTitle: name }) =>
            mangaUrl ?? (isLanguageFolder(name) ? `https://title.invalid/title/${name}` : undefined)
    )
}

// "/manga/chapter/881" names only the chapter: its series part is the site's own directory, the same for every title.
// Unless a title in the library has that very address ("/manga/read"). Two letters are a directory only when they are
// a language, and no title has them as its name in a folder of series ("/title/it" with "/read/it/chapter-5").
function isSiteDirectory(
    slug: string,
    seriesAddress: string,
    titleAddresses: readonly (string | undefined)[]
): boolean {
    if (!holdsSeries(slug)) return false
    const titles = titleAddresses.map(seriesPath)
    if (titles.includes(seriesAddress)) return false
    if (slug.length > 2) return true
    const isTitle = (path: string | undefined) => {
        const [folder = "", name] = path?.split("/").slice(-2) ?? []
        return name?.toLowerCase() === slug.toLowerCase() && folder.length > 2 && holdsSeries(folder)
    }
    return isLanguageFolder(slug) && !titles.some(isTitle)
}

// The series a chapter address names, read by a chapter pattern (group 1 the series, group 2 the number), when
// the address ends at the chapter: after its number, in its own segment, only what a drafted chapter shape reads as
// the chapter (isChapterPost), then at most two segments of the words above, or one that marks its first page: a
// site can write that on every chapter ("/chapter-4/page-1"), and a shape drafted from it reads no later page.
// Undefined for an address that goes on (a second page of the chapter, its comments), that the pattern does not read,
// or that is the one of a title ("/manga/lantern-chapter-5" can be a series beside "/manga/lantern"). Keyed so a code or
// hash the site changes on its own does not make it another series. Only for telling whether a page is a chapter of a
// known series; which title a chapter is filed under is decided by exact matching elsewhere. `titleAddresses` are the
// series addresses of the site's titles in the library.
export function seriesKeyOfChapterAddress(
    chapterMatch: string,
    pathname: string,
    use: keyof typeof CHAPTER_TAIL,
    titleAddresses: readonly (string | undefined)[] = []
): string | undefined {
    const read = new RegExp(chapterMatch, "d").exec(pathname)
    const slug = read?.[1]
    const slugStart = read?.indices?.[1]?.[0]
    const [numberStart, numberEnd] = read?.indices?.[2] ?? []
    if (!slug || slugStart === undefined || numberStart === undefined) return undefined
    if (titleAddresses.some(address => seriesPath(address) === pathname.replace(/\/+$/, ""))) return undefined
    if (isSiteDirectory(slug, pathname.slice(0, slugStart + slug.length), titleAddresses)) return undefined
    if (readsPageAsChapter(pathname, slug, slugStart, numberStart, titleAddresses)) return undefined
    // Two numbers behind a language are a chapter and its page unless a title has the address of a volume there.
    const paged = chapterOfPage(pathname)
    const isVolume = (path = "") => /^\d+$/.test(path.replace(`${paged?.folder}/`, ""))
    if (paged && paged.folder !== paged.series && !titleAddresses.map(seriesPath).some(isVolume)) return undefined
    const [rest = "", ...after] = pathname.slice(numberEnd).split("/")
    if (rest && !isChapterPost(rest)) return undefined
    const tail = after.filter(Boolean)
    if (tail.length === 1 && isFirstPageSegment(tail[0]!)) return seriesSlugKey(slug)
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
