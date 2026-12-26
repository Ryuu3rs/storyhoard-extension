import {
    ADDRESS_DATE,
    ADDRESS_DECIMAL,
    CHAPTER_WORDS,
    addressDecimalText,
    parseChapterLabel,
    pathToChapter
} from "@amr/source-sdk"
import { chapterBehindPath, chapterPage, deriveSlug, isOtherPageOfSite, isVisitRow } from "./chapter-urls"

// The chapter number an address names, read from a word for a chapter in its path. A series slug can
// itself start with a number ("/chapter/29-sai-.../chapter-44.2", "/chapter/1-2-prince/chapter-30-finale"),
// so the LAST path segment that names a chapter decides, never an earlier one. Within that segment a
// number that runs straight into a word ("chapter-1-the-beginning") is used only when nothing cleaner is
// there. The decimal part follows the one rule every reader of an address uses (ADDRESS_DECIMAL), so a visit and a
// list give one chapter the same number. "chapter" itself is looked for first and the other words only where it does not
// stand; their number may not run into a letter, as an id can start with such a word ("ch5xk2").
const readerOf = (words: string, end = "") => ({
    inSegment: new RegExp(String.raw`(?<!\p{L})(?:${words})[-_. ]?(\d+${ADDRESS_DECIMAL})${end}`, "giu"),
    folder: new RegExp(`^(?:${words})$`, "iu")
})
const PATH_READERS = [readerOf("chapter"), readerOf(CHAPTER_WORDS, String.raw`(?![\p{L}\d])`)]
const CHAPTER_PARAM = new RegExp(
    String.raw`[?&](?:${CHAPTER_WORDS})(?:[-_]?no)?=(\d+${ADDRESS_DECIMAL})(?![\p{L}\d])`,
    "iu"
)
const RUNS_INTO_WORD = /^[-_ ]?\p{L}/u
// After a bare "/chapter/" the next segment is the chapter's number, or an opaque id the site gave it
// ("5e8a1b2c9d0f", a uuid) that only happens to start with a digit. A number may carry any non-word
// suffix ("12.html", "12.5.php", "12(1)", "12%20end"); digits running straight into a letter do not count.
const NUMBER_SEGMENT = new RegExp(String.raw`^(\d+${ADDRESS_DECIMAL})(?![\p{L}\d])`, "iu")
const HEX_ID_SEGMENT = /^(?=[\da-f-]*[a-f])[\da-f]{8,}(?:-[\da-f]+)*$/iu

function numberInSegment(text: string, inSegment: RegExp): string | undefined {
    let clean: string | undefined
    let loose: string | undefined
    for (const match of text.matchAll(inSegment)) {
        const digits = match[1]
        if (digits === undefined) continue
        const after = text.slice((match.index ?? 0) + match[0].length)
        loose = digits
        if (!RUNS_INTO_WORD.test(after)) clean = digits
    }
    return clean ?? loose
}

export function chapterNumberInPath(address: string): number | undefined {
    const text = chapterTextInPath(address)
    return text === undefined ? undefined : Number(text)
}

// The same as the address writes it, which tells part 10 ("chapter-13-10" is "13.10") from part 1.
export function chapterTextInPath(address: string): string | undefined {
    const segments = (address.split(/[?#]/u)[0] ?? "").split("/")
    for (const { inSegment, folder } of PATH_READERS) {
        for (let i = segments.length - 1; i >= 0; i -= 1) {
            const segment = segments[i] ?? ""
            // "/chapter/129": the keyword is its own segment and the number is the next one.
            if (folder.test(segment)) {
                const next = segments[i + 1] ?? ""
                if (HEX_ID_SEGMENT.test(next)) return undefined
                const digits = NUMBER_SEGMENT.exec(next)?.[1]
                if (digits !== undefined) return addressDecimalText(digits)
                continue
            }
            const picked = numberInSegment(segment, inSegment)
            if (picked !== undefined) return addressDecimalText(picked)
        }
    }
    return undefined
}

// The same of a whole address, where a parameter can name the chapter ("?ch=7"). It wins over the path, which can count
// another way ("/season-2-episode-5/viewer?episode_no=144"). Any other parameter says nothing ("?from=chapter-11").
export function chapterNumberInAddress({ pathname, search }: URL): number | undefined {
    const [, written] = CHAPTER_PARAM.exec(search) ?? []
    return written ? Number(addressDecimalText(written)) : chapterNumberInPath(pathname)
}

// How an older release misread a chapter's number out of its address: it took what follows the number for its
// decimals, the year of a date ("chapter-6-2024-01-05" as 6.2024), three digits and more ("chapter-12-105" as
// 12.105) or a number that opens the chapter's title ("chapter-14-2-years-later" as 14.2). Only the last can also be
// right, see realHalfOf. One or two digits that end the address ("chapter-12-5") are a real decimal.
//
// Only the part of the address that names the chapter can have been misread: a series can have such numbers in its own
// name ("/2-5-dimensional-demo/chapter-2").
const NUMBER_IN_ADDRESS = new RegExp(
    String.raw`(?<![\p{L}\d])(${CHAPTER_WORDS}|c)?[-_]?(\d{1,6})(?![\p{L}\d]|\.\d)(?:(?=[-_](\d{1,6})(?![\p{L}\d]))|)`,
    "giu"
)
const DATE_AFTER_NUMBER = /^(?:19|20)\d\d[-_]\d\d?[-_]\d\d?(?!\d)/

export function misreadFrom(address: string, wrong: number, right: number): "date" | "digits" | "title" | undefined {
    if (Math.trunc(wrong) !== right || wrong === right || !URL.canParse(address)) return undefined
    const named = whereChapterIsNamed(new URL(address), right)
    const [read = "", , number, after = ""] = named ?? []
    if (!named || Number(`${number}.${after}`) !== wrong) return undefined
    const rest = named.input.slice(named.index + read.length + 1 + after.length)
    if (DATE_AFTER_NUMBER.test(after + rest)) return "date"
    if (after.length > 2) return "digits"
    return /^[-_]./.test(rest) ? "title" : undefined
}

// The parts of the path without the page a chapter is open at, where the address also tells the series. What stands in
// front of the last number can be the series otherwise: "/manga/episode-2-5-demo/2", "/chapter/episode-2-5-demo/2".
function partsToChapter(url: URL): string[] {
    const first = new URL(url)
    first.pathname = pathToChapter(url.pathname)
    const [parts, series] = [first.pathname.split("/").filter(Boolean), deriveSlug(first)]
    return series && series !== parts.at(-1) ? parts : url.pathname.split("/").filter(Boolean)
}

// Where the path of an address names this chapter: the last part that has the number. Undefined when the chapter is
// named behind the path or in an earlier part, as that part can then be the series' name. Unless it ends the address
// it can be that anyway: it needs a word for "chapter" in front of the number and a place that is not the series'.
function whereChapterIsNamed(url: URL, chapter: number): RegExpExecArray | undefined {
    const namesIn = (text: string) =>
        [...text.matchAll(NUMBER_IN_ADDRESS)].filter(([, , number]) => Number(number) === chapter)
    const behindPath = chapterBehindPath(url)
    if (namesIn(behindPath).some(([, , , after]) => after === undefined)) return undefined
    // Any parameter counts here, "?page=2" too: a wrong read mark is worse than a misread number not recognised.
    const values = [...url.searchParams.values(), url.hash.slice(1)]
    if (values.some(value => Number(CHAPTER_VALUE.exec(value)?.[1]) === chapter)) return undefined
    const parts = partsToChapter(url)
    const index = parts.findLastIndex(part => namesIn(part).length > 0)
    const [part = "", front = ""] = [parts[index], parts[index - 1]]
    const names = namesIn(part)
    const isEnd = index === parts.length - 1 && behindPath === "" && !/^#\d/.test(url.hash)
    if (!isEnd && part === deriveSlug(url)) return undefined
    if (JOINED_ID.test(part.replace(ADDRESS_DATE, ""))) return undefined
    // "/read/chapter-2/2-5-dimensional-demo"
    const namesChapter = (text: string) =>
        CHAPTER_PART.test(text) || namesIn(text).some(([, word]) => word !== undefined)
    if (parts.slice(0, index).some(namesChapter)) return undefined
    const isBehindSeries = namesSeries(parts, CHAPTER_FOLDER.test(front) ? index - 2 : index - 1)
    // An id in front of it, or behind it, already names the chapter: "/read/98020/episode-2-5-demo".
    const isNamedById = ID_PART.test(front) || behindPath !== "" || ID_PART.test(parts[index + 1] ?? "")
    if (isNamedById && !isBehindSeries && !(SERIES_FOLDER.test(parts[index - 2] ?? "") && ID_PART.test(front)))
        return undefined
    const withWord = names.findLast(([, word]) => word !== undefined)
    return withWord ?? (isEnd && isBehindSeries ? names.at(-1) : undefined)
}

const ID_PART = /^(?:\d{3,}|[\da-f-]{16,}|(?=[a-z]*\d)[\da-z]{5,})$/i
// "/read/98020-2-5-dimensional-demo", "/read/2-5-dimensional-demo-98020"
const JOINED_ID =
    /^(?:\d{4,}|(?=[a-f]*\d)[\da-f]{8,})[-_]|[a-z][-_](?:\d{4,}|(?=[a-f]*\d)[\da-f]{8,}(?:-[\da-f]{4,})*)(?:\.\w+)?$/i
const SERIES_FOLDER = /^(?:manga|manhwa|manhua|comics?|series|title)$/i
const CHAPTER_FOLDER = /^(?:chapters?|episodes?)$/i
// "chapter-2", "vol-1-chapter-2-5", "chapter-98020"
const CHAPTER_PART = new RegExp(String.raw`(?:^|[-_])(?:${CHAPTER_WORDS}|c)[-_]?\d+(?:[-_.]\d+)?$`, "i")
const CHAPTER_VALUE = new RegExp(
    String.raw`^(?:v(?:ol)?[-_]?\d+[-_]?)?(?:${CHAPTER_WORDS}|c)?[-_]?(\d{1,4})(?:[-_.]\d{1,2})?$`,
    "i"
)

// True for a part that can only be a series: a name in a folder of series, or words joined together.
function namesSeries(parts: string[], index: number): boolean {
    const part = parts[index] ?? ""
    if (ID_PART.test(part)) return false
    return SERIES_FOLDER.test(parts[index - 1] ?? "")
        ? /[a-z]|%/i.test(part)
        : /[-_]/.test(part) && /[a-z]{3}|%/i.test(part)
}

const SIZE_OR_TIME = /\d{1,6}\.\d{1,3} (?:[kmg]i?b|[кмг]б|min|мин)(?!\p{L})/giu

// The half chapter a label names for an address read as the whole number `read`, when the address can be that half too:
// "Chapter 12.5 - The Extra" for "chapter-12-5-the-extra", in words of any language and also as "12,5". "Chapter 14 - 2
// Years Later" names no half, and neither does the size of a file or the time it takes to read ("14.2 MB", "14.2 min").
export function halfNamedBy(label = "", address: string, read = NaN): number | undefined {
    const text = label.replace(/(\d),(?=\d)/g, "$1.").replace(SIZE_OR_TIME, "")
    const { number = Number(/\d{1,6}\.\d+/.exec(text)) } = parseChapterLabel(text)
    return misreadFrom(address, number, read) === "title" ? number : undefined
}

// The row that holds this address as a real half chapter, for an address read as the whole number `read`. Nothing in
// "chapter-12-5-the-extra" tells it from "chapter-14-2-years-later", so the title's own rows do: it is chapter 12.5
// when a row has that number at this very page and another page of the site is known to be chapter 12 (a title moved to
// another site keeps rows of the old one, which can be this same chapter). A row that says 12.5 is enough by itself:
// halves are nearly always that, and titles hardly ever start with a 5. So is the name its site's list gave the row, which
// is not the one the extension made from the number. A part that is named by the word ("chapter-14-part-1") proves nothing:
// the site would write this one the same way.
export function realHalfOf<T extends { url: string; sortKey: number; id?: string; title?: string }>(
    address: string,
    read: number,
    rows: readonly T[]
): T | undefined {
    const page = chapterPage(address)
    const half = rows.find(row => misreadFrom(row.url, row.sortKey, read) === "title" && chapterPage(row.url) === page)
    const isChapter = ({ url, sortKey }: T) =>
        sortKey === read || (misreadFrom(url, sortKey, read) ?? "title") !== "title"
    const isNamed = ({ id = "", title = "", url, sortKey }: T) =>
        !isVisitRow(id) && !title.startsWith(`Ch.${sortKey}`) && halfNamedBy(title, url, read) === sortKey
    const isKnown = (row: T) =>
        row.sortKey === read + 0.5 ||
        isNamed(row) ||
        rows.some(row => isChapter(row) && isOtherPageOfSite(row.url, address))
    return half && isKnown(half) ? half : undefined
}

// The number a title is read up to once this chapter is. When its latest chapter is the number this very address was
// misread as, or the half this address turns out to be, the reader has just read the latest: up to that number, or
// the title would go on showing a new chapter, also where the account still has it (see followLatest). Not when another
// page has a chapter in between that is still unread.
export async function readThrough(
    chapter: { url: string; sortKey: number },
    title: {
        latestChapterNumber?: number | undefined
        lastReadChapterNumber?: number | undefined
        latestWas?: { left?: number | undefined; at?: number } | undefined
    },
    rowsOfTitle: () => Promise<readonly { url: string; sortKey: number }[]>
): Promise<number> {
    const { latestChapterNumber: shown, lastReadChapterNumber: read = 0, latestWas: was } = title
    const latest = shown === undefined || was?.at !== undefined ? shown : Math.max(shown, was?.left ?? shown)
    if (latest === undefined || misreadFrom(chapter.url, latest, chapter.sortKey) === undefined) return chapter.sortKey
    const from = Math.max(chapter.sortKey, read)
    const page = chapterPage(chapter.url)
    const isUnread = (row: { url: string; sortKey: number }) =>
        row.sortKey > from && row.sortKey <= latest && chapterPage(row.url) !== page
    return (await rowsOfTitle()).some(isUnread) ? chapter.sortKey : latest
}

// After a source switch the old lastReadChapterId points at a now-deleted chapter
// row from the previous mirror. Re-point it at the equivalent chapter in the new
// mirror by the source-independent read NUMBER: the chapter with the greatest
// finite sortKey at or below the read position. That's an exact match when the new
// mirror has that chapter, and the furthest definitely-read chapter when its
// numbering is coarser (e.g. read 101.5, mirror only has 101) - so it never
// over-claims progress. Returns undefined when there's no read number or nothing
// qualifies, leaving the caller to skip the remap rather than dangle the old id.
export function matchReadChapterId(
    chapters: ReadonlyArray<{ id: string; sortKey: number }>,
    readNumber: number | null | undefined
): string | undefined {
    if (readNumber == null) return undefined
    let best: { id: string; sortKey: number } | undefined
    for (const chapter of chapters) {
        if (!Number.isFinite(chapter.sortKey) || chapter.sortKey > readNumber) continue
        if (!best || chapter.sortKey > best.sortKey) best = chapter
    }
    return best?.id
}
