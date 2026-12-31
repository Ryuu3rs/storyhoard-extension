// Shared chapter-number / sortKey helpers for source adapters.
//
// Background - the "sortKey 0" bug class this module closes:
// An unparseable, oneshot, or missing chapter number used to default to
// `sortKey: 0` (via `parseFloat(x) || 0`, `?? 0`, or `: 0`). That is wrong two
// ways at once: 0 sorts BEFORE "Chapter 1", and downstream `Number.isFinite`
// progress guards treat 0 as a real number, so a bogus 0 clobbers stored reading
// progress. The codebase standardized on Number.POSITIVE_INFINITY as the "no
// number" sentinel; these helpers make that the only path.
//
// Contract:
//  - `parseChapterNumber` NEVER returns 0 for unparseable input (returns
//    undefined). A literal "0" input returns 0 - sortKey 0 may ONLY ever mean a
//    genuine "Chapter 0".
//  - In a LIST context an unnumbered chapter interpolates between its numbered
//    neighbours: `lastRealKey + unparsedRun / 1000`, walking the list in
//    chronological (oldest-first) order. `assignListSortKeys` does this; the
//    caller declares the document `order` so the walk is deterministic instead of
//    guessed per-page.
//  - In the SINGLE-chapter context (resolveChapter, with no surrounding list to
//    interpolate a position from) the caller uses `UNNUMBERED_SORT_KEY` so an
//    unnumbered chapter sorts to the END of the list rather than before every
//    real chapter.

// The "no parseable number" sentinel. An unnumbered single chapter sorts last,
// never before Chapter 1, and never collides with real reading progress.
export const UNNUMBERED_SORT_KEY = Number.POSITIVE_INFINITY

// Parse a chapter number out of an already-isolated numeric string (e.g. "12",
// "1.5", "0"). Returns undefined for null/undefined/empty/non-numeric input -
// crucially it NEVER coerces unparseable input to 0. A literal "0" returns 0.
export function parseChapterNumber(raw: string | null | undefined): number | undefined {
    if (raw === null || raw === undefined) return undefined
    const parsed = Number.parseFloat(raw)
    return Number.isFinite(parsed) ? parsed : undefined
}

// One text for a chapter number however it is written: "010" and "10.0" are 10. Part 10 ("13.10") is not part 1, and a
// site that has "00" beside "0" has two chapters there.
export function chapterNumberKey(written: string): string {
    return written.replace(/\.0+$/, "").replace(/^0+(?=[1-9]|0\.)/, "")
}

// A bare integer at or above this is an internal database id, never a chapter number: no real series
// reaches 100_000 chapters. Mirrors the MangaHub internal-id floor used when tracking external chapters.
export const OPAQUE_ID_MIN = 100_000

// An address alone is not taken for a chapter number from here up: a site that counts all its chapters in one row has
// ids of this size too ("/chapter/57004" for chapter 116). A page can still name a chapter this high.
export const ADDRESS_ID_MIN = 10_000

// The words that stand in front of a chapter's number in an address, as regex source for a pattern that ignores case.
export const CHAPTER_WORDS = "chapter|chap|ch|episode|ep|issue"

// The words that can end a chapter address without being its title, as regex source for a pattern that ignores case.
// A half chapter can carry a number of its own ("omake-2").
const HALF_CHAPTER_WORD = String.raw`(?:(?:extra|special|bonus|side)[-_](?:chapter|episode|story|stories|edition)|extras?|specials?|bonus|omakes?|sidestor(?:y|ies)|gaiden|spin-?off|interludes?|intermission|epilogue|prologue|afterword|foreword|one-?shot|author-?s?-notes?|teaser|preview)(?:[-_]\d\d?)?`
export const LANGUAGE_WORD =
    "english|bahasa|indo(?:nesian?)?|spanish|espa(?:n|%c3%b1)ol|castellano|latino|portugu(?:e|%c3%aa)se?|brazilian|french|fran(?:c|%c3%a7)ais|german|deutsch|italiano?|russian|polish|polski|turkish|turkce|arabic|thai|vietnamese|viet|japanese|korean|chinese|malay|melayu|filipino|tagalog|hindi|ukrainian|persian|es-la|pt-br|en|eng|id|es|esp|pt|por|fr|de|it|ru|pl|tr|ar|th|vi|vn|ja|jp|jpn|ko|kr|kor|zh|cn"
export const RELEASE_WORD = String.raw`raws?|hq|lq|hd|uhd|v(?:er|ersion)?[-_]?\d\d?|version|uncensored|decensored|censored|(?:full-)?colou?r(?:ed)?|sub|subs|subbed|subtitles?|scans?|scanlation|translated|translation|official|unofficial|fix|fixed|revised|remaster(?:ed)?|updated|re-?upload(?:ed)?|digital|nsfw|sfw|end|final|fin`
const FIRST_PAGE = "(?:pages?|pg|p)[-_.]?0*1"
const PART_WORD = "part[-_][1-9]\\d?"
const SEGMENT_END = `(?=$|[/.?#"'&]|[-_][12]\\d{3}[-_]\\d)`

// What can follow the whole number of a chapter in an address, as regex source for a pattern that ignores case. A dot
// is always the decimal point. A dash or underscore is one only for a part of one or two digits with nothing but the
// words above, a date or a file extension after it ("chapter-12-5", "chapter-12-5-sub-indo", "chapter-12-5.html"); a
// language code can carry the name of one group ("chapter-12-5-eng-li"). Before any other word the second number
// starts the chapter's title ("chapter-14-2-years-later" is 14). A chapter published in parts counts them as decimals
// ("chapter-5-part-2" is 5.2), a part of a half chapter is that half ("chapter-5-5-part-1" is 5.5); "part 2 of the
// plan" is a title, and so is a fight of one against one ("chapter-45-1-v-1").
const DUEL = "[-_]1[-_]v[-_]1(?!\\d)"
const PART = `[-_]part[-_][1-9](?!\\d)(?![-_]of[-_]\\D)`
export const ADDRESS_DECIMAL = `(?:\\.\\d+|${PART}|(?!${DUEL})[-_]\\d\\d?(?=(?:[-_](?:${HALF_CHAPTER_WORD}|${LANGUAGE_WORD}|${RELEASE_WORD}|${FIRST_PAGE}|${PART_WORD}))*${SEGMENT_END}|[-_]eng?[-_][a-z\\d]+${SEGMENT_END}))?`

// The decimal text of a chapter number as an address writes it ("12-5", "12_5", "5-part-2").
export function addressDecimalText(written: string): string {
    return written.replace(/[-_](?:part[-_])?/i, ".")
}

// Each part of a whole chapter an address names, as a decimal, whatever word stands before the number
// ("episode-5-part-2" is 5.2 of chapter 5).
export function partNumbersIn(address: string, chapterNumber: number): number[] {
    if (!Number.isInteger(chapterNumber)) return []
    const parts = address.matchAll(new RegExp(`(?<![\\d.])0*(${chapterNumber}${PART})`, "gi"))
    return [...parts].map(part => Number(addressDecimalText(part[1]!)))
}

// Of two addresses read as one chapter number, whether the first is that chapter more plainly: nothing says so of
// "chapter-12-5-the-title" when "chapter-12" is there too. Only what comes after the shared part of the two is compared,
// so a number in the series name says nothing.
export function isPlainerAddress(address: string, other: string, chapterNumber: number): boolean {
    const secondNumber = new RegExp(`(?<![\\d.])0*${String(chapterNumber).replace(".", "[-_.]")}[-_]\\d`)
    const [own, others] = [address, other].map(url => url.replace(/^[a-z]+:\/\/[^/]*/i, "")) as [string, string]
    let shared = 0
    while (shared < own.length && own[shared] === others[shared]) shared++
    while (shared > 0 && /[\d._-]/.test(own[shared - 1]!)) shared--
    return secondNumber.test(others.slice(shared)) && !secondNumber.test(own.slice(shared))
}

const MAX_ADDRESS_LENGTH = 2000
// More numbers than an address of a chapter ever has. Each of them would have to be looked at with all that is around it.
const MAX_ADDRESS_NUMBERS = 20
const NUMBER_HERE = new RegExp(`^\\d+${ADDRESS_DECIMAL}`, "i")
const PAGE_BEHIND_CHAPTER = new RegExp(`/\\d{1,3}$(?<=(?<![a-z])(?:${CHAPTER_WORDS})[-_]?\\d[^/]*/\\d+)`, "i")

// A date in an address, whose month and day are no chapter and its half ("2024-03-05-chapter-3").
export const ADDRESS_DATE = /(?<!\d)(?:19|20)\d\d([-_])\d\d\1\d\d(?!\d)/g

// A path without what follows the chapter in it: a slash, or the page it is open at ("/chapter-12-vf/3"). Without the
// word in front of the number, "/2-5-demo/3" can be a series and its chapter. Each expression looks for the end first
// and starts once in a row of slashes: a page can list thousands of long addresses.
export const pathToChapter = (path: string) => path.replace(/(?<!\/)\/+$/, "").replace(PAGE_BEHIND_CHAPTER, "")

// The id a site puts behind the number of every chapter ("/chapter-7-98104", "/chapter-7-5-98105") is as good as a word
// that ends each of them.
const ID_BEHIND_NUMBER = /(?<=\d)[-_]\d{5,}(?=(?:\.[a-z]{3,5})?$)/i

const chapterPathOf = (address: string) =>
    address.length > MAX_ADDRESS_LENGTH || (address.match(/\d+/g) ?? []).length > MAX_ADDRESS_NUMBERS
        ? ""
        : pathToChapter(address.split(/[?#]/)[0]!.replace(ADDRESS_DATE, "")).replace(ID_BEHIND_NUMBER, "-id")

// Reads the half chapters of a site that puts the same words after every number ("chapter-12-vf", "chapter-12-5-vf"),
// given the addresses known of one title. Two whole chapters with the same words around the number show that those words
// are the site's, so the number in front of them is a decimal and not the start of a title. So do two parts of one
// chapter with the same words. Two addresses with one whole number and different second numbers are parts whatever their
// words ("chapter-13-1-the-gate", "chapter-13-2-the-key"), as both cannot be chapter 13, and so is one with the words of
// the whole chapter ("chapter-13-the-gate", "chapter-13-2-the-gate"). Beside the whole chapter under any title a 5 is the
// half ("chapter-13-the-gate", "chapter-13-5-the-key"), as titles hardly ever start with it. Returns the half or part an
// address read as the whole number `read` names, if any, as text: part 10 is "13.10" and part 1 "13.1".
export function halvesByEnding(addresses: Iterable<string>): (address: string, read: number) => string | undefined {
    const around = (path: string, from: number, to: number) =>
        `${path.slice(path.lastIndexOf("/", from) + 1, from)}/${path.slice(to)}`
    // The folders after it tell it from the same number in the series' name.
    const placeOf = (whole: string, words: string) => {
        const [before, ...after] = words.split("/")
        return `${whole}/${after.length}/${before}`
    }
    const halvesIn = (path: string) =>
        [...path.matchAll(/(?<![\d.])(\d{1,6})[-_](\d\d?)(?=[-_][^\d/])/g)].map(
            ({ 0: number, 1: first, 2: part, index }) => {
                const [whole, words] = [String(Number(first)), around(path, index, index + number.length)]
                return { index, whole, half: `${whole}.${part}`, words, chapter: placeOf(whole, words) }
            }
        )
    const numbers = new Map<string, Set<string>>()
    const [ofSite, wholes] = [new Set<string>(), new Set<string>()]
    const add = (key: string, number: string) => numbers.set(key, (numbers.get(key) ?? new Set()).add(number)).get(key)!
    for (const address of addresses) {
        const path = chapterPathOf(address)
        for (const { 0: number, index } of path.matchAll(/(?<![\d.])\d{1,6}(?=[-_./][^\d/]|$)/g)) {
            const words = around(path, index, index + number.length)
            // "11-demo/4" can be a series and its chapter.
            if (words.lastIndexOf("/") === 0 || !words.startsWith("/"))
                wholes.add(placeOf(String(Number(number)), words))
            if (add(words, String(Number(number))).size > 1) ofSite.add(words)
        }
        for (const { index, whole, half, words, chapter } of halvesIn(path)) {
            if (add(`${whole}//${words}`, half).size > 1) ofSite.add(words)
            // "chapter-13-5-extra" is 13.5 without any other address, so "chapter-13-2-years-later" can still be 13.
            if (/^\d+$/.test(NUMBER_HERE.exec(path.slice(index))![0])) add(chapter, half)
        }
    }
    return (address, read) => {
        if (!Number.isInteger(read)) return undefined
        const isPart = (half: string, chapter: string) =>
            [...(numbers.get(chapter) ?? [])].some(other => other !== half) ||
            (half === `${read}.5` && wholes.has(chapter))
        return halvesIn(chapterPathOf(address)).find(
            ({ whole, half, words, chapter }) =>
                whole === String(read) && (ofSite.has(words) || numbers.get(words)?.has(whole) || isPart(half, chapter))
        )?.half
    }
}

export type ChapterLabelKind = "chapter" | "volume" | "season" | "unreliable"

export type ChapterLabel = { number?: number; kind: ChapterLabelKind; raw: string }

const LABEL_NUMBER = "(\\d{1,20}(?:\\.\\d{1,4})?)"
const VOLUME_LABEL = new RegExp(`\\bvol(?:ume)?\\.?\\s*${LABEL_NUMBER}`, "iu")
const SEASON_LABEL = new RegExp(`(?<![\\p{L}\\p{N}])s(?:eason)?\\s*(\\d{1,3})\\s*[e\\u00b7x]\\s*${LABEL_NUMBER}`, "iu")
const CHAPTER_LABEL = new RegExp(`\\b(?:chapter|chap|ch|episode|ep)\\b\\s*\\.?\\s*${LABEL_NUMBER}`, "iu")
// "No. 8", "#1" and "Issue 3" lead a label as its chapter index ("#26.2 - Vol.4 - Chapter 26.2"), but inside
// the text they are part of a series name ("Kaiju No. 8 Chapter 110", "The #1 Hunter Chapter 50"), so there
// they number a chapter only when nothing names one outright.
const NUMBER_SIGN = `(?:\\b(?:issue|no)\\b|#)\\s*\\.?\\s*${LABEL_NUMBER}`
const LEADING_NUMBER_SIGN_LABEL = new RegExp(`^\\s*${NUMBER_SIGN}`, "iu")
const NUMBER_SIGN_LABEL = new RegExp(NUMBER_SIGN, "iu")
// Chinese, Japanese and Korean labels put a counter word after the number: "第9话", "第09話", "第12章",
// "第3回", "제9화", or without the ordinal "9話", "9화". A volume is "第3卷", "3巻" or "3권". The counter word
// is always required. The ordinal form is tried across the whole label first, so a count earlier in the
// label ("全100话 第5话") never wins over it; the bare form may not start inside another word or number.
const CJK_CHAPTER_WORD = "\\s*(?:话|話|章|回|集|화)"
const CJK_VOLUME_WORD = "\\s*(?:卷|巻|册|冊|권)"
const CJK_ORDINAL = `(?:第|제)\\s*${LABEL_NUMBER}`
const CJK_BARE = `(?<![\\p{L}\\p{N}.])${LABEL_NUMBER}`
const CJK_CHAPTER_ORDINAL = new RegExp(CJK_ORDINAL + CJK_CHAPTER_WORD, "u")
const CJK_CHAPTER_BARE = new RegExp(CJK_BARE + CJK_CHAPTER_WORD, "u")
const CJK_VOLUME_ORDINAL = new RegExp(CJK_ORDINAL + CJK_VOLUME_WORD, "u")
const CJK_VOLUME_BARE = new RegExp(CJK_BARE + CJK_VOLUME_WORD, "u")
// Full-width digits and the full-width full stop ("第１２．５話") read as their ASCII forms. Only these: a
// wider fold (NFKC) would also turn "½", superscripts and circled digits into digits.
const FULL_WIDTH_NUMBER = /[\uFF10-\uFF19\uFF0E]/g
const LEADING_NUMBER = new RegExp(`^\\s*${LABEL_NUMBER}(?![\\p{L}\\p{N}])`, "u")
const TRAILING_NUMBER = new RegExp(`(?<![\\p{L}\\p{N}.])${LABEL_NUMBER}\\s*$`, "u")
const MAX_LABEL_LENGTH = 200

// Extract a chapter number and its kind from human-visible text (a link label, a page title, a
// dropdown entry): "Ch. 86", "Chapter 70", "Episode 12", "#86", "Vol. 3", "S2E5", "第9话", "제9화". Text-derived numbers
// are what a site shows the reader, so this is the right source when the URL carries only an internal
// id. First match wins, in the order season-episode, a leading "#"/"No."/"Issue" index, labelled chapter,
// CJK chapter, any other "#"/"No."/"Issue", volume, bare leading/trailing number: "#26.2 - Vol.4 - Chapter 26.2" is chapter 26.2, and only a label naming no chapter at all
// ("Vol. 3") is read as a volume. A bare integer at or above OPAQUE_ID_MIN with no label is an id,
// reported as "unreliable" with no number. Never coerces to 0: a literal "0" is a real Chapter 0,
// anything unparseable has no number.
export function parseChapterLabel(text: string): ChapterLabel {
    const raw = text
    const input = text
        .slice(0, MAX_LABEL_LENGTH)
        .replace(FULL_WIDTH_NUMBER, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    const result = (kind: ChapterLabelKind, captured: string | undefined): ChapterLabel => {
        const number = parseChapterNumber(captured)
        if (number === undefined || number >= OPAQUE_ID_MIN) return { kind: "unreliable", raw }
        return { number, kind, raw }
    }

    const season = SEASON_LABEL.exec(input)
    if (season) return result("season", season[2])
    const leadingIndex = LEADING_NUMBER_SIGN_LABEL.exec(input)
    if (leadingIndex) return result("chapter", leadingIndex[1])
    const chapter = CHAPTER_LABEL.exec(input)
    if (chapter) return result("chapter", chapter[1])
    const cjkChapter = CJK_CHAPTER_ORDINAL.exec(input) ?? CJK_CHAPTER_BARE.exec(input)
    if (cjkChapter) return result("chapter", cjkChapter[1])
    const numberSign = NUMBER_SIGN_LABEL.exec(input)
    if (numberSign) return result("chapter", numberSign[1])
    const volume = VOLUME_LABEL.exec(input) ?? CJK_VOLUME_ORDINAL.exec(input) ?? CJK_VOLUME_BARE.exec(input)
    if (volume) return result("volume", volume[1])
    const bare = LEADING_NUMBER.exec(input) ?? TRAILING_NUMBER.exec(input)
    if (bare) return result("chapter", bare[1])
    return { kind: "chapter", raw }
}

// From here up a number in an address can be the site's id of the chapter ("/chapter/5704" for chapter 116) or a real
// chapter. Its size says nothing, only a whole list does (see areChapterIds).
export const SHORT_ID_MIN = 1000

// Words of a count beside the chapters' own: "Season 3 Chapter 5" says nothing against 1009 in its address.
const OTHER_COUNT =
    /(?<!\p{L})(?:s(?:eason)?|vol(?:ume)?|v|part|arc|book)(?:\s*[-.:#]?\s*\d|\s+[ivx]+(?!\p{L}))|[\u5b63\u5377\u5dfb\u518a\u90e8\uad8c]/iu
const NAMED_CHAPTER =
    /(?<!\p{L})(?:chapter|chap|ch|episode|ep|issue|no)(?!\p{L})|#|[\u8bdd\u8a71\u7ae0\u56de\u96c6\ud654]/iu

// The chapter that the words of a link name for an address with this number, when they do so beyond doubt. Words with the
// same number in them, written "1,009" too, name that one.
export function chapterNamedFor(text: string, inAddress: number): number | undefined {
    const digits = text.replace(/(?<=\d)[.,'\s](?=\d{3}(?!\d))/g, "").match(/\d+/g) ?? []
    if (digits.some(run => Number(run) === inAddress)) return inAddress
    return NAMED_CHAPTER.test(text) && !OTHER_COUNT.test(text) ? parseChapterLabel(text).number : undefined
}

// Whether the numbers in the addresses of a list are the site's own ids: no chapter has the number that is in its address,
// and from one chapter to the next the address mostly counts on by another step than one. Steps of one can be a series
// that is counted through in the addresses and by season in the names.
export function areChapterIds(listed: Iterable<{ inAddress: number | undefined; chapter: number }>): boolean {
    const inAddressOf = new Map<number, number>()
    for (const { inAddress, chapter } of listed) {
        if (inAddress === undefined || !isNumberedChapter(chapter)) continue
        if (Math.trunc(inAddress) === Math.trunc(chapter)) return false
        if (!inAddressOf.has(chapter)) inAddressOf.set(chapter, inAddress)
    }
    let [byOne, otherwise] = [0, 0]
    for (const [chapter, inAddress] of inAddressOf) {
        const next = inAddressOf.get(chapter + 1)
        if (next === undefined || inAddress < SHORT_ID_MIN) continue
        if (next - inAddress === 1) byOne++
        else otherwise++
    }
    return otherwise > 1 && otherwise > byOne
}

// Assign a sortKey to every item in a scraped chapter list, interpolating a
// position for unnumbered entries (bonus/extra/oneshot) between their numbered
// neighbours instead of collapsing them to 0.
//
// `order` declares the document order the list is in:
//   - "newest-first"  the page lists the newest chapter first (descending number)
//   - "oldest-first"  the page lists Chapter 1 first (ascending number)
// The walk always proceeds chronologically (oldest -> newest) so an unnumbered
// run gets `lastRealKey + n/1000`, keeping it sandwiched between the real
// chapters it sits next to regardless of how the page happens to order rows.
//
// Returns an array of sortKeys parallel to `items` (result[i] belongs to
// items[i]), so the caller keeps its own document order untouched.
export function assignListSortKeys<T>(
    items: readonly T[],
    getNumber: (item: T) => number | undefined,
    order: "newest-first" | "oldest-first"
): number[] {
    const indices = [...items.keys()]
    const chronological = order === "newest-first" ? indices.reverse() : indices

    const sortKeys = new Array<number>(items.length)
    let lastRealKey: number | undefined = undefined
    let unparsedRun = 0
    // Unnumbered entries seen BEFORE the first real chapter can't interpolate off a
    // preceding key, so they're held until the first real key is known and then
    // placed just below it. A `lastRealKey + n/1000` here would put a Prologue ABOVE
    // Chapter 0 (0.001 > 0); a negative epsilon off the first real key keeps it below.
    const leading: number[] = []
    for (const index of chronological) {
        const number = getNumber(items[index] as T)
        if (number !== undefined && Number.isFinite(number)) {
            if (lastRealKey === undefined && leading.length > 0) {
                const n = leading.length
                leading.forEach((idx, j) => {
                    sortKeys[idx] = number - (n - j) / 1000
                })
                leading.length = 0
            }
            sortKeys[index] = number
            lastRealKey = number
            unparsedRun = 0
        } else if (lastRealKey === undefined) {
            leading.push(index)
        } else {
            unparsedRun += 1
            sortKeys[index] = lastRealKey + unparsedRun / 1000
        }
    }
    // No real chapter ever appeared: fall back to a strictly increasing 0.001, 0.002…
    // run so nothing collapses to a bare 0.
    leading.forEach((idx, j) => {
        sortKeys[idx] = (j + 1) / 1000
    })
    return sortKeys
}

// True when a sortKey is a genuinely parsed chapter number rather than the
// UNNUMBERED_SORT_KEY sentinel (or a stray null/undefined/NaN). Ordering is exempt
// from this check - unnumbered chapters sorting last via Infinity is correct - but
// every AGGREGATION or COMPARISON over sortKey ("which chapter is latest", "is this
// newer than X") must filter to finite first, or Infinity (the maximum of the numeric
// domain) makes "unknown" win the contest.
export const isNumberedChapter = (sortKey: number | null | undefined): sortKey is number =>
    typeof sortKey === "number" && Number.isFinite(sortKey)

// A list shorter than this can be one page of a longer one, with a link to the newest chapter beside it.
const WHOLE_LIST_MIN = 101
// How far a stray number is above the chapter below it: this many times that chapter and the length of the list, and
// further than all but a few series ever get.
const STRAY_TIMES = 10
const STRAY_STEP = 2000
const MAX_STRAYS = 3
// Two numbers this close are chapters that follow each other.
const NEAR = 10

// The chapters without the few whose number is far above an otherwise ordinary list: the site wrote another number
// into that address, and it says nothing of how far the series is. With two of them close together the site does count
// that far, and so it does for a title that was read (`readTo`) past the rest of the list.
export function withoutStrayNumbers<T extends { sortKey: number }>(chapters: readonly T[], readTo = -1): T[] {
    const numbers = [...new Set(chapters.map(chapter => chapter.sortKey))]
        .filter(isNumberedChapter)
        .sort((a, b) => b - a)
    let from = Infinity
    for (let i = 0; i < MAX_STRAYS && numbers.length - i > WHOLE_LIST_MIN; i++) {
        const [number, below] = [numbers[i]!, numbers[i + 1]!]
        if (number - below <= NEAR) break
        const isFar = number - below >= STRAY_STEP && number >= STRAY_TIMES * Math.max(below, numbers.length)
        if (isFar && readTo <= below + NEAR) from = number
    }
    return chapters.filter(({ sortKey }) => sortKey < from || !isNumberedChapter(sortKey))
}

// Highest finite sortKey among `chapters`, ignoring unnumbered ones entirely - the
// finite-filtering counterpart to a plain `Math.max(...chapters.map(c => c.sortKey))`
// or a `reduce` keyed on `>`, either of which lets a single UNNUMBERED_SORT_KEY chapter
// win the aggregation.
//
// Returns undefined when nothing in `chapters` is numbered - a meaningful result, not
// an error. Callers must SKIP the latest-chapter write they were about to make rather
// than falling back to the first chapter or to the unnumbered one. A stray number is none
// (see withoutStrayNumbers, also for `readTo`). `beside`: chapters the site listed before, which tell a stray number from
// the newest chapter of a series the site shows only the start and the end of.
export function latestNumberedChapter<T extends { sortKey: number }>(
    chapters: readonly T[],
    readTo?: number,
    beside: readonly T[] = []
): T | undefined {
    const kept = withoutStrayNumbers([...chapters, ...beside], readTo)
    const isKept = beside.length > 0 && new Set(kept)
    let best: T | undefined
    for (const chapter of isKept ? chapters.filter(chapter => isKept.has(chapter)) : kept) {
        if (!isNumberedChapter(chapter.sortKey)) continue
        if (best === undefined || chapter.sortKey > best.sortKey) best = chapter
    }
    return best
}
