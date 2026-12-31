import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import { latestNumberedChapter, withoutStrayNumbers } from "@amr/source-sdk"
import { db, trackKeys, trackTitles, type LatestWas, type LibraryManga } from "../db/database"
import { changedTags, MAX_TAGS, type TagChange } from "../tags"
import { actedAt, actsIn, resetAfter, standingTimes, takenOffAfter, takenOffOf } from "./act-times"
import { isNewerStamp, joinNotes, latestRuleSide } from "../../features/account-sync/sync-merge"
import {
    CAPTURE_KEEPS,
    DISPLAY_OVERRIDES,
    LATEST_GROUP,
    READ_GROUP,
    STATUS_GROUP,
    USER_FIELDS,
    isAsImported,
    isDefaultStatus,
    touchedMark,
    type FieldGroup,
    type TitleField
} from "./title-fields"
import { isVisitRow, MAX_GAP } from "../chapter-urls"
import { hasNoSite, MANUAL_SOURCE_ID, workKeyOf } from "../work-identity"
import { joinedFormerIds, withFormerId } from "./former-ids"
import { putVersions } from "./versions"

type Fields = Record<string, unknown>

const laterOf = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b)

// Writes every field of the group from `from`, removing the ones it does not hold, so no field of the
// group is left behind from the row it is written over.
function setGroup(row: Fields, fields: readonly TitleField[], from: Partial<LibraryManga>): void {
    for (const field of fields) {
        const value = from[field]
        if (value === undefined) delete row[field]
        else row[field] = value
    }
}

function setValue(row: Fields, field: TitleField, value: unknown): void {
    if (value === undefined) delete row[field]
    else row[field] = value
}

type Dated = { addedAt?: number; updatedAt?: number }

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

// When a title was first added, from the stored rows of it: the earliest add time, where a row stored without one
// counts from its own clock (it existed by then). Only when no row knows either does `otherwise` (a capture's
// time) or now count, so the result is never NaN and never later than a stored row proves.
function firstAdded(rows: Dated[], otherwise?: number): number {
    const times = rows.map(row => (isTime(row.addedAt) ? row.addedAt : row.updatedAt)).filter(isTime)
    if (times.length > 0) return Math.min(...times)
    return isTime(otherwise) ? otherwise : Date.now()
}

const hostOf = (url: string | undefined): string | undefined =>
    url !== undefined && /^https?:/i.test(url) && URL.canParse(url)
        ? new URL(url).hostname.replace(/^www\./, "")
        : undefined

const isUnder = (host: string, site: string): boolean => host.endsWith(`.${site}`)

// The title keeps the id of the site it was added on, so a page there still finds it after Change source moved it.
// Then the site it was moved to is the reader's choice: a visit to the old one counts as reading and nothing else. A
// row that names another source but no other site (an older row named after its host, or a dismissed one) is not
// moved. `domains` are all the addresses the visited source is on. A host under the other's ("read.<site>") is the
// same site too, unless `isSource` says the extension reads both by themselves, or reads only the title's, which is
// the one under the other.
export function isOnAnotherSite(
    manga: Pick<LibraryManga, "sourceId" | "mangaUrl" | "sourceUrl">,
    visited: {
        sourceId: string
        url: string
        domains?: readonly string[] | undefined
        isSource?: ((sourceId: string) => boolean) | undefined
    }
): boolean {
    if (manga.sourceId === visited.sourceId) return false
    const own = hostOf(manga.mangaUrl) ?? hostOf(manga.sourceUrl)
    const there = hostOf(visited.url)
    if (own === undefined || there === undefined) return false
    const readsOwn = visited.isSource?.(manga.sourceId) ?? false
    const readsBoth = readsOwn && (visited.isSource?.(visited.sourceId) ?? false)
    return ![there, ...(visited.domains ?? [])].some(
        host => own === host || (!readsBoth && isUnder(host, own)) || (!readsOwn && isUnder(own, host))
    )
}

export type CaptureInput = {
    manga: MangaRecord
    chapter: ChapterRecord
    sourceLink: SourceLinkRecord
}

// A chapter page of a title was visited. What the site says about the series is taken; every field the
// reader owns, the read position, the status with its stamp, the reset stamps, the account's display
// overrides and the row's own bookkeeping stay as stored. The newest chapter only rises within one source:
// revisiting an earlier chapter never lowers it. `held` is what the title had stored before.
export function captureTitle(
    existing: LibraryManga | undefined,
    input: CaptureInput,
    held: readonly Row[] = []
): LibraryManga {
    const { manga, chapter, sourceLink } = input
    const numbered = Number.isFinite(chapter.sortKey)
    const row: Fields = {
        ...existing,
        ...manga,
        sourceId: chapter.sourceId,
        sourceUrl: chapter.url,
        ...(sourceLink.sourceMangaId ? { sourceMangaId: sourceLink.sourceMangaId } : {}),
        mangaUrl: sourceLink.url
    }
    if (!existing) {
        row["latestChapterId"] = chapter.id
        if (numbered) row["latestChapterNumber"] = chapter.sortKey
        return row as LibraryManga
    }

    for (const field of CAPTURE_KEEPS) setValue(row, field, existing[field])
    // rating is part of what a site may give; the stored one stays when the site gives none.
    if (manga.rating) row["rating"] = manga.rating
    setValue(row, "actedAt", standingTimes(row, [existing]))
    row["addedAt"] = firstAdded([existing], manga.addedAt)

    const stored = existing.latestChapterNumber
    const isSameSource = existing.sourceId === chapter.sourceId
    const rises =
        !isSameSource ||
        stored === undefined ||
        (numbered && chapter.sortKey >= stored && !isStrayAmong(held, chapter.id, existing.lastReadChapterNumber))
    const opened = rises ? undefined : openedUnder(existing, chapter, held)
    if (rises) {
        setGroup(row, ["latestChapterId", "latestChapterNumber"], {
            latestChapterId: chapter.id,
            ...(numbered ? { latestChapterNumber: chapter.sortKey } : {})
        })
        setValue(row, "latestWas", isSameSource ? wasAfter(existing, chapter, held, Date.now()) : undefined)
    } else if (opened) setValue(row, "latestWas", opened)
    // A latest that is a stray number of the list is put right before the reading counts, or it would count up to there.
    const corrected = rises || !isListedAt(held, stored) ? undefined : dropStrayLatest(existing, [], held)
    if (corrected) Object.assign(row, corrected, { sourceUrl: chapter.url, updatedAt: row["updatedAt"] })
    if (isSameSource && numbered && (rises || opened) && isNewRelease(existing, chapter, held))
        row["latestChapterAt"] = manga.updatedAt

    // A chapter page can leak a "<Series> Chapter N" title past the adapter: a clean stored name stays,
    // and a chapter-shaped stored name is replaced by a clean one.
    if (existing.title && looksLikeChapterTitle(manga.title) && !looksLikeChapterTitle(existing.title)) {
        row["title"] = existing.title
    }
    // A chapter page that only knows the series id offers that id as the title.
    if (existing.title && manga.title === sourceLink.sourceMangaId) {
        row["title"] = existing.title
        row["normalizedTitle"] = existing.normalizedTitle
    }
    // A chapter page rarely knows the series' cover or status, and not knowing is not news.
    if (existing.coverUrl && !manga.coverUrl) row["coverUrl"] = existing.coverUrl
    if (existing.status && existing.status !== "unknown" && manga.status === "unknown") row["status"] = existing.status
    return row as LibraryManga
}

// A title that is really just a chapter label ("<Series> Chapter 129", "Ch. 5", "Episode 12")
// leaked from a chapter page - used to stop such a string overwriting a real series name.
export function looksLikeChapterTitle(title: string | undefined): boolean {
    return typeof title === "string" && /\b(?:chapter|chap|ch|episode|ep)\.?\s*\d+(?:[.-]\d+)?\s*$/i.test(title)
}

type PositionGroup = typeof READ_GROUP | typeof LATEST_GROUP

const holdsPosition = (group: PositionGroup, row: Partial<LibraryManga>): boolean =>
    group.fields.some(field => field !== group.clock && row[field] !== undefined)

// A read from before the other copy's later progress reset: the reset lowered it on purpose, so it does not come
// back. A read with no time counts as older, as in sync.
function readUndoneByReset(side: LibraryManga, resetter: LibraryManga): boolean {
    const resetAt = resetter.progressResetAt
    if (resetAt === undefined || resetAt <= (side.progressResetAt ?? 0)) return false
    return (side.lastReadAt ?? 0) <= resetAt
}

// Which copy's chapter position (number, id and link together) a merge keeps. A read from before the other copy's
// later reset is left out whole. Within one source the further read wins; the latest follows sync's own rule (a
// newer reset wins outright, otherwise the higher number), so a merge and a pull never disagree. The primary wins
// a tie, filling what it lacks from the other copy, which holds the same chapter. Across sources the numbers do
// not compare, so the primary's position stays and the other's only fills a title that has none. The clock keeps
// the later time of the two, unless a reset decided the latest: then it comes whole from the winner.
function mergePosition(
    row: Fields,
    group: PositionGroup,
    primary: LibraryManga,
    other: LibraryManga,
    sameSource: boolean
): LibraryManga {
    if (group.name === "read") {
        if (readUndoneByReset(other, primary)) return takeWhole(row, group, primary)
        if (readUndoneByReset(primary, other)) return takeWhole(row, group, other)
    }
    const key = group.fields[0]
    const mine = primary[key] as number | undefined
    const theirs = other[key] as number | undefined
    const members = group.fields.filter(field => field !== group.clock)
    let winner: LibraryManga = primary
    if (sameSource && group.name === "latest") {
        const side = latestRuleSide(primary, other)
        if (side === "remote" || (side === undefined && !holdsPosition(group, primary))) winner = other
        const resetDecided =
            isNewerStamp(primary.latestResetAt, other.latestResetAt) ||
            isNewerStamp(other.latestResetAt, primary.latestResetAt)
        if (resetDecided) return takeWhole(row, group, winner)
    } else if (sameSource && theirs !== undefined && (mine === undefined || theirs > mine)) winner = other
    else if (!holdsPosition(group, primary)) winner = other
    setGroup(row, members, winner)
    if (sameSource && winner === primary && mine !== undefined && mine === theirs) {
        for (const field of members) if (row[field] === undefined) setValue(row, field, other[field])
    }
    setValue(row, group.clock, laterOf(primary[group.clock], other[group.clock]))
    return winner
}

function takeWhole(row: Fields, group: PositionGroup, winner: LibraryManga): LibraryManga {
    setGroup(row, group.fields, winner)
    return winner
}

const RESET_OF = { read: "progressResetAt", latest: "latestResetAt" } as const

// A group's reset stamp says when its own position was lowered, so it stays with that position. Within one source
// the later stamp counts (it is the winner's under sync's rule); across sources it comes from the copy whose
// position is kept, never from a site whose numbers were left behind.
function mergeReset(
    row: Fields,
    group: PositionGroup,
    primary: LibraryManga,
    other: LibraryManga,
    winner: LibraryManga,
    sameSource: boolean
): void {
    const stamp = RESET_OF[group.name]
    if (group === LATEST_GROUP) setValue(row, "latestWas", winner.latestWas)
    setValue(row, stamp, sameSource ? laterOf(primary[stamp], other[stamp]) : winner[stamp])
}

// The status comes whole from the copy that changed it last, as in sync: a later clear beats an older status.
// Only when a copy has no stamp (a status from before stamps existed) does the one held win, the primary's first.
// A default status yields to anything the other copy says.
function mergeStatus(row: Fields, primary: LibraryManga, other: LibraryManga): void {
    const mine = primary.readingStatusUpdatedAt
    const theirs = other.readingStatusUpdatedAt
    if (isDefaultStatus(primary) && holdsGroup(STATUS_GROUP, other)) return setGroup(row, STATUS_GROUP.fields, other)
    if (isDefaultStatus(other) && holdsGroup(STATUS_GROUP, primary)) return setGroup(row, STATUS_GROUP.fields, primary)
    if (mine !== undefined && theirs !== undefined) {
        const winner = theirs > mine || (theirs === mine && primary.readingStatus === undefined) ? other : primary
        return setGroup(row, STATUS_GROUP.fields, winner)
    }
    if (primary.readingStatus !== undefined) return setGroup(row, STATUS_GROUP.fields, primary)
    if (other.readingStatus !== undefined) return setGroup(row, STATUS_GROUP.fields, other)
    setValue(row, "readingStatusUpdatedAt", laterOf(mine, theirs))
}

const holdsGroup = (group: FieldGroup, row: Partial<LibraryManga>) => group.fields.some(f => row[f] !== undefined)

// Where a title is read and what goes with that.
const SITE_FIELDS: readonly TitleField[] = [
    "sourceId",
    "sourceUrl",
    "sourceMangaId",
    "mangaUrl",
    "manualTracking",
    "chapterNumberingUnreliable",
    "sourceRestoredAt"
]

// Two copies of one title become one. The primary keeps its identity and source, but a copy on no site yet takes the
// other's site, and its manual tracking, which only said it had none, goes. Its numbers belong to no other site, so
// they count as the site's own. Each field group comes
// whole from the copy whose key value wins (the further chapter within one source, the status with its own
// stamp, the display overrides as a pair), the reset stamps keep the later one, and a field the reader owns
// that the primary lacks is filled from the other copy. Notes are joined and categories united, so neither
// copy's text or tags are lost.
export function mergeTitleRows(
    primary: LibraryManga,
    other: LibraryManga,
    options: { sameSource: boolean }
): LibraryManga {
    const row: Fields = { ...primary }
    for (const field of USER_FIELDS) if (row[field] === undefined) setValue(row, field, other[field])
    const nowhere = hasNoSite(primary)
    if (nowhere !== hasNoSite(other)) setGroup(row, SITE_FIELDS, nowhere ? other : primary)
    const sameSource = options.sameSource || nowhere || hasNoSite(other)

    for (const group of [READ_GROUP, LATEST_GROUP]) {
        const winner = mergePosition(row, group, primary, other, sameSource)
        mergeReset(row, group, primary, other, winner, sameSource)
    }
    mergeStatus(row, primary, other)
    setGroup(row, DISPLAY_OVERRIDES.fields, holdsGroup(DISPLAY_OVERRIDES, primary) ? primary : other)

    const categories = [...new Set([...(primary.categories ?? []), ...(other.categories ?? [])])]
    setValue(row, "categories", categories.length > 0 ? categories : undefined)
    // Both copies' notes are kept rather than one silently dropped.
    setValue(
        row,
        "notes",
        primary.notes && other.notes ? joinNotes(primary.notes, other.notes) : (primary.notes ?? other.notes)
    )
    if (!primary.notes) setValue(row, "fileNote", other.fileNote)
    row["addedAt"] = firstAdded([primary, other])
    setValue(row, "formerIds", joinedFormerIds(primary, other))
    const { anilistWas, anilistSetAt } = linkHistory(row["anilistId"] as number | undefined, [primary, other])
    setValue(row, "anilistWas", anilistWas)
    setValue(row, "anilistSetAt", anilistSetAt)
    // What the reader did to an imported copy stays with the title, also when that import is undone.
    const marks = [primary, other].flatMap(copy => (copy.imported && !isAsImported(copy) ? copy.imported : []))
    const mark = marks.sort((a, b) => b.point - a.point)[0]
    setValue(row, "imported", mark && touchedMark(mark))
    setValue(row, "actedAt", standingTimes(row, [primary, other]))
    setValue(row, "takenOff", takenOffOf(primary.takenOff, other.takenOff))
    return row as LibraryManga
}

// A status set or cleared, always with the time it changed: the stamp is the status's own clock in account
// sync and in AniList status sync, so a change without one would lose to an older status elsewhere.
export function setStatus(status: LibraryManga["readingStatus"], at: number): Partial<LibraryManga> {
    return { readingStatus: status, readingStatusUpdatedAt: at } as Partial<LibraryManga>
}

type ReadRow = Pick<ChapterRecord, "id" | "sortKey" | "url" | "sourceId">

// Read up to this chapter. Its address goes along: another device gets it through the account, not the chapters.
export const readUpTo = ({ id, sortKey, url }: Omit<ReadRow, "sourceId">) => ({
    lastReadChapterId: id,
    lastReadChapterNumber: sortKey,
    lastReadChapterUrl: url
})

// The one stored chapter a read number means, for its id and its address together: the one `sent` with the number, the one
// that was read when the number stays, or the first on the site the title is on. Two languages can have one number.
export function chapterReadAs<T extends ReadRow>(
    title: LibraryManga,
    stored: readonly T[],
    number: number,
    sent?: string | null
): T | undefined {
    const rows = stored.filter(({ sortKey }) => sortKey === number)
    const isRead = ({ id, url }: ReadRow) => id === title.lastReadChapterId || url === title.lastReadChapterUrl
    return (
        rows.find(({ id }) => id === sent) ??
        (number === title.lastReadChapterNumber ? rows.find(isRead) : undefined) ??
        rows.find(({ sourceId, url }) => !isOnAnotherSite(title, { sourceId, url }))
    )
}

export type ReadChapter = { chapterId: string; number: number | undefined; url: string | undefined; at: number }

// A chapter was read. The read position only moves forward: an earlier chapter leaves it as it is; otherwise
// number, link, id and time move together. Any read, an earlier chapter too, clears a paused or dropped status,
// stamped with the time of the read, unless the status was set after the read (a late progress report), so the
// status clock never goes back.
export function recordRead(current: LibraryManga, read: ReadChapter): Partial<LibraryManga> {
    const stored = current.lastReadChapterNumber
    const advances = stored === undefined || (read.number !== undefined && read.number >= stored)
    const clears =
        (current.readingStatus === "paused" || current.readingStatus === "dropped") &&
        read.at >= (current.readingStatusUpdatedAt ?? 0)
    return {
        ...(advances
            ? {
                  lastReadChapterId: read.chapterId,
                  ...(read.number !== undefined
                      ? { lastReadChapterNumber: read.number, lastReadChapterUrl: read.url }
                      : {}),
                  lastReadAt: read.at
              }
            : {}),
        ...(clears ? setStatus(undefined, read.at) : {})
    } as Partial<LibraryManga>
}

export type LatestChapter = { chapterId: string | undefined; number: number | undefined }

// The newest chapter a source lists, written whole: id and number together, and the detection time only
// when it is a new chapter. A latest below the number it replaces (`stored`) is a lowering on purpose, so it
// carries a reset stamp, later than the one it had (`resetAt`), that lets sync lower it too. A latest with no number
// (a list with nothing numbered) moves the id and keeps the last known count, so the title keeps its unread count.
export function applyLatest(
    stored: number | undefined,
    latest: LatestChapter,
    at: number,
    { isNew, resetAt }: { isNew: boolean; resetAt?: number | undefined }
): Partial<LibraryManga> {
    const lowers = stored !== undefined && latest.number !== undefined && latest.number < stored
    return {
        latestChapterId: latest.chapterId,
        ...(latest.number !== undefined ? { latestChapterNumber: latest.number } : {}),
        ...(lowers ? { latestResetAt: resetAfter(resetAt, at) } : {}),
        ...(isNew ? { latestChapterAt: at } : {})
    } as Partial<LibraryManga>
}

type Row = Pick<ChapterRecord, "id" | "url" | "sortKey">
type ListEnd = Pick<LatestWas, "id" | "number" | "low" | "left" | "at">

const finite = (number: number | undefined) => (Number.isFinite(number) ? number : undefined)

// Whether the site's list has this chapter under a stray number (see withoutStrayNumbers).
export const isStrayAmong = (rows: readonly Row[], id: string, readTo: number | undefined): boolean =>
    rows.some(row => row.id === id) && !withoutStrayNumbers(rows, readTo).some(row => row.id === id)

const isListedAt = (rows: readonly Row[], number: number | undefined) =>
    rows.some(row => row.sortKey === number && !isVisitRow(row.id))

// The latest of a title is a stray number of its site's list: it goes back to the chapter the list ended with before,
// so that one it has beyond that is new. Undefined when there is nothing to put right.
export function dropStrayLatest(
    title: LibraryManga,
    listed: readonly Row[],
    held: readonly Row[]
): Partial<LibraryManga> | undefined {
    const { latestChapterNumber: shown, lastReadChapterNumber: read, latestResetAt: resetAt } = title
    const all = [...listed, ...held]
    const rest = withoutStrayNumbers(all, read)
    const isShown = (row: Row) => row.sortKey === shown
    const end = latestNumberedChapter(rest)
    if (!end || !all.some(isShown) || rest.some(isShown)) return undefined
    const to = latestNumberedChapter(held.filter(row => row.sortKey <= end.sortKey)) ?? end
    const at = Date.now()
    return {
        ...applyLatest(shown, { chapterId: to.id, number: to.sortKey }, at, { isNew: false, resetAt }),
        latestWas: undefined,
        sourceUrl: to.url,
        updatedAt: at
    }
}

// The chapter a list ends with. `low` is as far down as single steps go in what is held: what is stored far below a
// wrong chapter was never the latest.
export function endAt(id: string | undefined, number: number | undefined, held: readonly Row[]): ListEnd {
    if (number === undefined) return { id }
    const below = held.map(row => row.sortKey).filter(n => n < number)
    return { id, number, low: below.sort((a, b) => b - a).reduce((low, n) => (low - n <= 1 ? n : low), number) }
}

// The chapter the site's list ends with while the title shows a number that is no chapter of that list (see LatestWas).
// A title of 0.35.3 kept that chapter's id beside such a number. `held` is what the title has stored.
function listedUnder(title: LibraryManga, held: readonly Row[]): LatestWas | undefined {
    const { latestWas: was, latestChapterId: id, latestChapterNumber: left = -1 } = title
    if (was && was.at === undefined && was.left === left) return was
    const number = finite(held.find(row => row.id === id)?.sortKey)
    return number === undefined || number === left ? undefined : { ...endAt(id, number, held), left }
}

// A number that came from the account has no id of its chapter.
function listEndOf(title: LibraryManga, held: readonly Row[]): ListEnd {
    const { latestChapterId: id, latestChapterNumber: number } = title
    return listedUnder(title, held) ?? endAt(id ?? held.find(row => row.sortKey === number)?.id, number, held)
}

const KNOWN_MS = 7 * 24 * 60 * 60 * 1000

// The chapter the latest went below less than a week ago. A time ahead of the clock counts as over.
const wentBelow = ({ latestWas: was }: LibraryManga, now: number): LatestWas | undefined =>
    was?.at !== undefined && now >= was.at && now - was.at < KNOWN_MS ? was : undefined

// Where the list ended at its highest: last time, or right above that some days ago.
function highestEndOf(title: LibraryManga, held: readonly Row[], now: number): ListEnd {
    const end = listEndOf(title, held)
    const was = wentBelow(title, now)
    return was && was.low! - end.number! <= 1 && was.number! >= end.number!
        ? { ...was, low: Math.min(was.low!, end.low!) }
        : end
}

// Whether a chapter is one the title had as its latest: the very same one, at the same address as far as it is stored.
function isKnownAgain(title: LibraryManga, { id, url, sortKey }: Row, held: readonly Row[], now: number): boolean {
    const was = listedUnder(title, held) ?? wentBelow(title, now)
    const row = held.find(row => row.id === id)
    if (!was || !row) return id === was?.id
    return row.url === url && (id === was.id || (sortKey >= was.low! && sortKey <= was.number!))
}

// What is kept of the latest a title had when it moves to another chapter, or to a lower number from the account.
function wasAfter(
    title: LibraryManga,
    to: { id?: string; sortKey: number | undefined },
    held: readonly Row[],
    now: number
): LatestWas | undefined {
    const { id, number, low, left, at = now } = highestEndOf(title, held, now)
    const went = finite(to.sortKey) ?? -1
    if (id !== undefined && (number === undefined ? id !== to.id : went < number)) return { id, number, low, left, at }
    const was = wentBelow(title, now)
    return was && !(went >= was.number!) ? was : undefined
}

// The row that the chapter `id` with this number is now, if its row or another one with the number moved. One that went
// down leaves the highest chapter below the number. An id beside the number of another chapter moves alone.
function rowAfter(
    id: string | undefined,
    number: number | undefined,
    moves: ReadonlyMap<string, Row>,
    held: readonly Row[]
): { id: string; sortKey: number | undefined } | undefined {
    const own = held.find(row => row.id === id)
    const target = own && moves.get(own.id)
    const isOther = finite(own?.sortKey) !== undefined && own!.sortKey !== number
    const moved = isOther ? [] : held.flatMap(row => (row.sortKey === number && moves.get(row.id)) || [])
    if (moved.length === 0) {
        const isHigher = !isOther && (finite(target?.sortKey) ?? -1) > (number ?? -1)
        return target && { id: target.id, sortKey: isHigher ? target.sortKey : number }
    }
    const below = held.map(row => moves.get(row.id) ?? row).filter(row => row.sortKey <= number!)
    const top = [...(target ? [target] : []), ...moved, ...below].reduce((a, b) => (b.sortKey > a.sortKey ? b : a))
    return top.sortKey === number && !target ? undefined : top
}

// Chapters of the title became other rows: a number was corrected, or a row was folded into another one. The latest goes
// with its chapter, up or down, and so does the end of the site's list kept beside it (see LatestWas). That is no news:
// the time of the last new chapter stays. Nor is it a lowering on purpose, which would take newer chapters off devices
// that know of them: the account keeps the number that was wrong until the next chapter, and `latestWas` knows it when
// it comes back. `moves` gives the row each of them is now, `held` what was stored before.
export function followLatest(
    title: LibraryManga,
    moves: ReadonlyMap<string, Row>,
    held: readonly Row[]
): Partial<LibraryManga> {
    const { latestChapterId: id, latestChapterNumber: shown, latestWas } = title
    const under = listedUnder(title, held)
    const was = under && under !== latestWas && !latestWas?.at ? { ...under, given: true as const } : latestWas
    const to = rowAfter(id, shown, moves, held)
    const end = was && rowAfter(was.id, was.number, moves, held)
    if (!to && !end) return {}
    const number = finite(to?.sortKey) ?? shown
    const patch: Partial<LibraryManga> = {
        ...(to ? { latestChapterId: to.id } : {}),
        ...(number !== shown ? { latestChapterNumber: number! } : {})
    }
    if (!was) return number! < shown! ? { ...patch, latestWas: { ...endAt(to!.id, number, held), left: shown } } : patch
    const isShown = was.left === (shown ?? -1)
    const left = isShown ? (number ?? -1) : was.left
    const went = finite(end?.sortKey)
    const next: LatestWas = {
        ...was,
        left,
        ...(end ? { id: end.id } : {}),
        ...(went !== undefined ? { number: went, low: Math.min(was.low ?? went, went) } : {})
    }
    if (was.at === undefined && isShown && next.number === left)
        return { ...patch, latestChapterId: next.id!, latestWas: undefined }
    const isBack = was.at !== undefined && next.number !== undefined && next.number <= (number ?? -1)
    return { ...patch, latestWas: isBack ? undefined : next }
}

// The latest becomes a chapter that was opened. `held` is what the title had stored before.
export const moveLatest = (
    title: LibraryManga,
    to: Pick<Row, "id" | "sortKey">,
    held: readonly Row[],
    at: number,
    isNew: boolean
): Partial<LibraryManga> => ({
    ...applyLatest(title.latestChapterNumber, { chapterId: to.id, number: finite(to.sortKey) }, at, {
        isNew,
        resetAt: title.latestResetAt
    }),
    latestWas: wasAfter(title, to, held, at)
})

// The reader, here or on another device, put the number below a chapter, and now a list goes as far as that number and
// not to the chapter: it was none. What comes out there next is news.
export const isTakenAway = ({ latestWas: was }: Partial<LibraryManga>, { sortKey }: Pick<Row, "sortKey">): boolean =>
    was !== undefined && was.left! <= sortKey && sortKey < was.number!

// The latest becomes the chapter a list ends with. One that is new and yet below the latest before it says as well that
// the latest was none.
export function moveToListEnd(...move: Parameters<typeof moveLatest>): Partial<LibraryManga> {
    const patch = moveLatest(...move)
    return move[4] || isTakenAway(patch, move[1]) ? { ...patch, latestWas: undefined } : patch
}

// The reader opened a chapter above the one the list ended with, and the title shows a higher number still: the list
// ends with the opened one now, which is no news.
export function openedUnder(
    title: LibraryManga,
    { id, sortKey }: Pick<Row, "id" | "sortKey">,
    held: readonly Row[]
): LatestWas | undefined {
    const under = listedUnder(title, held)
    const isAbove = under && sortKey > under.number! && sortKey - under.number! <= MAX_GAP
    return isAbove ? { ...under, ...endAt(id, sortKey, held) } : undefined
}

// The latest becomes a number alone: typed, emptied (undefined) or AniList's total. The stored chapter of that number
// goes with it, and where the site's list ends is kept beside it.
export function applyNumber(
    title: LibraryManga,
    number: number | undefined,
    held: readonly Row[],
    at: number
): TitlePatch {
    const stored = title.latestChapterNumber
    if (number === stored) return {}
    const isLower = (number ?? -1) < (stored ?? -1)
    const { id, number: listed, low } = isLower ? highestEndOf(title, held, at) : listEndOf(title, held)
    const isBack = number === listed
    const chapterId = (isBack && id) || held.find(row => row.sortKey === number)?.id
    return {
        ...applyLatest(stored, { chapterId, number }, at, { isNew: false, resetAt: title.latestResetAt }),
        latestChapterNumber: number,
        ...(number === undefined ? { latestResetAt: resetAfter(title.latestResetAt, at) } : {}),
        latestWas: isBack || (id ?? listed) === undefined ? undefined : { id, number: listed, low, left: number ?? -1 }
    }
}

// How the chapter a list ends with compares with where that list ended before. A number the title shows but its site
// does not list never holds a listed chapter back, so only one above `from` can be new. `still`: the list ends there
// yet, or has come to the number that the account, or 0.35.3, showed without its chapter. It says what to write then,
// as the chapter can have another id and address by now.
export function compareListEnd(title: LibraryManga, end: Row | undefined, held: readonly Row[]) {
    const { latestChapterNumber: shown = -1, latestWas } = title
    const under = listedUnder(title, held)
    const isReached = end?.sortKey === shown
    const isSame =
        under !== undefined &&
        end !== undefined &&
        (end.id === under.id ||
            (end.sortKey === under.number && end.sortKey <= shown) ||
            (isReached && (under.given === true || under !== latestWas)))
    const still: Partial<LibraryManga> | undefined = !isSame
        ? undefined
        : isReached
          ? { latestChapterId: end.id, latestWas: undefined, sourceUrl: end.url }
          : end.id === under.id
            ? {}
            : { latestWas: { ...under, id: end.id }, sourceUrl: end.url }
    return { under, still, from: Math.min(shown, under ? (under.number ?? -1) : Infinity) }
}

// A list ends with another chapter than before. One that can be a part of the whole (`part`) never lowers the number
// shown: only the list's own end moves.
export function takeListEnd(
    title: LibraryManga,
    end: Row,
    held: readonly Row[],
    { mayBeNew, part }: { mayBeNew: boolean; part: readonly Row[] | undefined }
): { isNew: boolean; patch: Partial<LibraryManga> } {
    const { latestChapterId, latestChapterNumber: left = -1 } = title
    const now = Date.now()
    const isNew = mayBeNew && end.id !== latestChapterId && !isKnownAgain(title, end, held, now)
    const patch =
        part && end.sortKey < left
            ? ({
                  latestChapterId: held.find(row => row.sortKey === left)?.id,
                  latestWas: { ...endAt(end.id, end.sortKey, [...held, ...part]), left },
                  ...(isNew ? { latestChapterAt: now } : {})
              } as Partial<LibraryManga>)
            : moveToListEnd(title, end, held, now, isNew)
    return { isNew, patch: { ...patch, sourceUrl: end.url, updatedAt: now } }
}

// The number the site's list ended with as far as the title knows. None as long as its latest is only a chapter that was
// opened at an address without a number: the first list then holds what was there before, wherever that chapter stands
// in it. To be asked before the list gives that chapter its number.
export function lastListEnd(title: LibraryManga, held: readonly Row[]): number | undefined {
    const under = listedUnder(title, held)
    return under ? under.number : title.latestChapterNumber
}

// Whether a chapter is a release the library learns of now, whatever read found it.
export function isNewRelease(title: LibraryManga, chapter: Row, held: readonly Row[]): boolean {
    const end = lastListEnd(title, held)
    return (
        end !== undefined &&
        chapter.sortKey > end &&
        !title.listBaselinePending &&
        !isKnownAgain(title, chapter, held, Date.now())
    )
}

// Whether a row is above a latest chapter that was lowered on purpose, and above what was read: a number the site got
// wrong. The device that lowered it dropped the row, another one that learns of it by sync still has it.
export const isTakenBack = (title: LibraryManga, { sortKey }: { sortKey: number }): boolean =>
    title.latestResetAt !== undefined &&
    Number.isFinite(sortKey) &&
    sortKey > Math.max(title.latestChapterNumber ?? Infinity, title.lastReadChapterNumber ?? 0)

export type RelinkSite = {
    manga: MangaRecord
    sourceId: string
    sourceMangaId?: string
    chapterUrl: string
    mangaUrl: string
}

// The fields a relink to another site carries over: everything the reader owns or set, the read position
// (its chapter link and id belong to the old site, whose chapters the relink deletes, and stay behind) with its
// reset stamp, the status with its stamp and the account's display overrides. The latest chapter with its reset
// stamp and the row's own bookkeeping belong to the old site.
const RELINK_KEEPS: readonly TitleField[] = [
    ...USER_FIELDS,
    ...READ_GROUP.fields.filter(field => field !== "lastReadChapterUrl" && field !== "lastReadChapterId"),
    ...STATUS_GROUP.fields,
    "progressResetAt",
    "anilistWas",
    "anilistSetAt",
    ...DISPLAY_OVERRIDES.fields
]

// The title moved to another site: the new site's series fields, under the id the new site gives it.
export function relinkTitle(existing: LibraryManga, site: RelinkSite, at: number): LibraryManga {
    const cover = existing.coverUrl ?? site.manga.coverUrl
    const row: Fields = {
        ...site.manga,
        sourceId: site.sourceId,
        ...(site.sourceMangaId ? { sourceMangaId: site.sourceMangaId } : {}),
        sourceUrl: site.chapterUrl,
        mangaUrl: site.mangaUrl,
        title: existing.title || site.manga.title,
        addedAt: existing.addedAt,
        updatedAt: at
    }
    setValue(row, "coverUrl", cover)
    for (const field of RELINK_KEEPS) setValue(row, field, existing[field])
    row["actedAt"] = { ...standingTimes(row, [existing]), source: at }
    return row as LibraryManga
}

// Which of two copies' read positions is the reader's last: a copy's read from before the other's later reset
// stays out; otherwise the later read wins, the further one on a tie, and the copy at the new id on a full tie.
function lastRead(atNewId: LibraryManga, moving: LibraryManga): LibraryManga {
    if (!holdsPosition(READ_GROUP, moving) || readUndoneByReset(moving, atNewId)) return atNewId
    if (!holdsPosition(READ_GROUP, atNewId) || readUndoneByReset(atNewId, moving)) return moving
    const mine = atNewId.lastReadAt ?? -Infinity
    const theirs = moving.lastReadAt ?? -Infinity
    if (mine !== theirs) return theirs > mine ? moving : atNewId
    return (moving.lastReadChapterNumber ?? -Infinity) > (atNewId.lastReadChapterNumber ?? -Infinity) ? moving : atNewId
}

// A title relinked to another site lands on a copy already at its new id. The read position is the one read last,
// whole with its own time (the moving copy's chapter link and id stayed behind with the old site). The latest
// chapter is in the new site's numbering, with chapter rows that stay, so the copy there owns it; everything else
// merges as usual.
export function mergeRelinkedTitle(moving: LibraryManga, atNewId: LibraryManga): LibraryManga {
    const row: Fields = { ...mergeTitleRows(moving, atNewId, { sameSource: false }) }
    const read = takeWhole(row, READ_GROUP, lastRead(atNewId, moving))
    mergeReset(row, READ_GROUP, atNewId, moving, read, false)
    const latest = mergePosition(row, LATEST_GROUP, atNewId, moving, false)
    mergeReset(row, LATEST_GROUP, atNewId, moving, latest, false)
    return row as LibraryManga
}

// A pull or a server answer changed a chapter number without the id this device keeps beside it (ids never
// sync). The stored id stays only if its chapter is stored and has the new number; otherwise it goes, so no id
// points at a chapter other than the one the number says. A cleared number takes the id with it. `numberOf`
// gives a stored chapter's number.
const POSITION_IDS = [
    ["lastReadChapterNumber", "lastReadChapterId"],
    ["latestChapterNumber", "latestChapterId"]
] as const

export function keepIdsWithTheirNumbers(
    local: LibraryManga,
    patch: Record<string, unknown>,
    numberOf: (chapterId: string) => number | undefined
): void {
    for (const [numberField, idField] of POSITION_IDS) {
        if (!(numberField in patch) || idField in patch) continue
        const id = local[idField]
        const number = patch[numberField]
        if (id === undefined || number === local[numberField]) continue
        if (number === undefined || number === null || numberOf(id) !== number) patch[idField] = undefined
    }
}

// What a latest number from the account leaves of the one this device had, where its own list ended.
export function keepListEnd(
    local: LibraryManga,
    number: number | undefined,
    held: readonly Row[]
): Pick<LibraryManga, "latestChapterId" | "latestWas"> {
    const now = Date.now()
    const { id, number: listed } = highestEndOf(local, held, now)
    const was = local.latestWas
    if (was && was.at === undefined && was.left === number) return { latestWas: was }
    if (number! < listed! || (id === undefined && !local.latestWas)) {
        const above = wasAfter(local, { sortKey: number }, held, now)
        return { latestWas: above && { ...above, left: number } }
    }
    const { latestWas } = applyNumber(local, number, held, now)
    if (latestWas) return { latestWas: { ...latestWas, given: true } }
    return { latestWas, ...(id !== undefined ? { latestChapterId: id } : {}) }
}

// A field given as undefined is cleared.
type TitlePatch = { [K in keyof LibraryManga]?: LibraryManga[K] | undefined }

// One title's own write: reports the fields it changed once it commits. A title that is gone writes and
// reports nothing.
async function writeTitle(mangaId: string, patch: TitlePatch): Promise<void> {
    await trackTitles([mangaId], () => db.manga.update(mangaId, patch as Partial<LibraryManga>))
}

// The reader's own edits below stamp `updatedAt`, the row clock account sync compares against a pulled copy, and each
// value with its own time.
const edited = (patch: TitlePatch, at = Date.now()): TitlePatch => ({
    ...patch,
    ...actedAt(actsIn(patch), at),
    updatedAt: at
})

// The site gave the series the title was read at another id, `place`, after the title had left.
export async function addFormerId(mangaId: string, place: string): Promise<void> {
    await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const title = await db.manga.get(mangaId)
            if (title) await db.manga.update(mangaId, { formerIds: withFormerId(title, place) })
        })
    )
}

// The reader gave the title something its own fields do not hold.
export async function markTouched(mangaId: string): Promise<void> {
    const imported = (await db.manga.get(mangaId))?.imported
    if (imported) await writeTitle(mangaId, { imported: touchedMark(imported) })
}

// A rating of 0 or none clears it.
export async function setRating(mangaId: string, rating: number | undefined): Promise<void> {
    await writeTitle(mangaId, edited({ rating: rating === 0 ? undefined : rating }))
}

export async function setManualTracking(mangaId: string, manual: boolean): Promise<void> {
    await writeTitle(mangaId, edited({ manualTracking: manual ? true : undefined }))
}

export async function setOnHold(mangaId: string, onHold: boolean): Promise<void> {
    await writeTitle(mangaId, edited({ onHold: onHold ? true : undefined }))
}

export async function setNsfw(mangaId: string, nsfw: boolean): Promise<void> {
    await writeTitle(mangaId, edited({ nsfw: nsfw ? true : undefined }))
}

// Trimmed, without blanks or repeats; none left clears them.
export async function setCategories(mangaId: string, categories: readonly string[]): Promise<void> {
    const kept = changedTags([], { add: [...categories] })
    await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const was = await db.manga.get(mangaId)
            if (!was) return
            const now = Date.now()
            const takenOff = takenOffAfter(was, { ...was, categories: kept }, () => now)
            const tags = { categories: kept.length > 0 ? kept : undefined, ...(takenOff ? { takenOff } : {}) }
            await db.manga.update(mangaId, edited(tags, now) as Partial<LibraryManga>)
        })
    )
}

// Built on the tags stored now, so a change made elsewhere since the page read them stays.
export async function changeCategories(mangaId: string, change: TagChange): Promise<void> {
    await db.transaction("rw", db.manga, async () => {
        const tags = (await db.manga.get(mangaId))?.categories ?? []
        const next = changedTags(tags, change)
        if (next.length === tags.length && next.every((tag, i) => tag === tags[i])) return
        if (change.add && next.length > MAX_TAGS) throw new Error(`A title can have up to ${MAX_TAGS} tags.`)
        await setCategories(mangaId, next)
    })
}

export type ReadingPrefs = {
    readingDirection?: LibraryManga["readingDirection"] | undefined
    pageFit?: LibraryManga["pageFit"] | undefined
    pageWidthPct?: number | undefined
    noGapContinuous?: boolean | undefined
    continuousScroll?: boolean | undefined
    readerTheme?: LibraryManga["readerTheme"] | undefined
}

// Only the preferences named change; one named as undefined is cleared. Naming none writes nothing.
export async function setReadingPrefs(mangaId: string, prefs: ReadingPrefs): Promise<void> {
    if (Object.keys(prefs).length === 0) return
    await writeTitle(mangaId, edited(prefs))
}

// A status stamped after `at` was set later than a write made at `at`, so that write leaves it as it is.
const statusSetAfter = (row: LibraryManga, at: number): boolean => (row.readingStatusUpdatedAt ?? -Infinity) > at

// The status was set or cleared: it goes with its own stamp (see setStatus), and the row clock moves with it. The
// reader's own change is stamped now. One made earlier, at `at` (AniList status sync, with AniList's time of it or
// that of its pass), leaves a status stamped after `at` as it is and never moves the row clock back.
export async function setReadingStatus(
    mangaId: string,
    status: LibraryManga["readingStatus"],
    at?: number
): Promise<void> {
    if (at === undefined) {
        const now = Date.now()
        await writeTitle(mangaId, edited(setStatus(status, now), now))
        return
    }
    await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const current = await db.manga.get(mangaId)
            if (!current || statusSetAfter(current, at)) return
            await db.manga.update(
                mangaId,
                edited(setStatus(status, at), laterOf(current.updatedAt, at)) as Partial<LibraryManga>
            )
        })
    )
}

// A title whose source could not be named (a broken import) is kept as one tracked by hand.
export async function moveToManualSource(mangaId: string): Promise<void> {
    await writeTitle(mangaId, {
        sourceId: MANUAL_SOURCE_ID,
        manualTracking: true,
        ...actedAt(["source", "manualTracking"], Date.now())
    })
}

export type TypedNumbers = {
    latestChapterNumber?: number | null | undefined
    lastReadChapterNumber?: number | null | undefined
    lastReadChapterId?: string | null | undefined
}

// All that is marked as read by now was read before now, also what a clock that ran ahead gave a later time. Left at
// that, a mark would count as read after the reader set the position back.
async function endMarksBefore(mangaId: string, now: number): Promise<void> {
    const marks = await db.progress.where("mangaId").equals(mangaId).toArray()
    const late = marks.filter(mark => mark.updatedAt >= now)
    if (late.length === 0) return
    await trackKeys(
        "progress",
        late.map(mark => mark.chapterId),
        () => db.progress.bulkPut(late.map(mark => ({ ...mark, updatedAt: now - 1 })))
    )
}

// Chapter numbers typed by hand: undefined leaves one as it is, null blanks it. Lowering one on purpose is a
// reset, and sync would refuse it without the stamp. With `forwardOnly` (the Caught up buttons) a title already read
// past that chapter keeps its number: the page may hold an old one, so it is checked against the stored row. Only a
// paused or dropped status is cleared there. The read time stays, or sync would take the kept number for reading done
// after a lower one typed on another device. A latest that is a stray number of the site's list is put right first, and
// the title is caught up with the real one. Tells whether the numbers were taken, or "status" when the change notice
// brings what became of them.
export async function setChapterNumbers(
    mangaId: string,
    typed: TypedNumbers,
    forwardOnly = false
): Promise<boolean | "status"> {
    return await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, db.chapters, db.progress, async () => {
            const patch: Record<string, number | string | undefined> = {}
            const before = await db.manga.get(mangaId)
            const now = Date.now()
            const lowers = (next: number | null, current: number | undefined) =>
                current !== undefined && (next === null || next < current)
            const putAside = before?.readingStatus === "paused" || before?.readingStatus === "dropped"
            const resumed = putAside ? setStatus(undefined, now) : {}
            const held = await db.chapters.where("mangaId").equals(mangaId).toArray()
            const shown = held.find(row => row.sortKey === typed.lastReadChapterNumber && !isVisitRow(row.id))
            // The page may show the stray number still when the title was put right since.
            const isStray = forwardOnly && before && shown && isStrayAmong(held, shown.id, before.lastReadChapterNumber)
            if (isStray) {
                const corrected = dropStrayLatest(before, [], held)
                if (corrected) await db.manga.update(mangaId, corrected)
                const { latestChapterNumber, latestChapterId } = { ...before, ...corrected }
                typed = { lastReadChapterNumber: latestChapterNumber, lastReadChapterId: latestChapterId }
            }
            if (forwardOnly && (!before || lowers(typed.lastReadChapterNumber ?? null, before.lastReadChapterNumber))) {
                if (!putAside) return isStray ? "status" : false
                await db.manga.update(mangaId, edited(resumed, now) as Partial<LibraryManga>)
                return "status"
            }
            if (before && typed.latestChapterNumber !== undefined)
                Object.assign(patch, applyNumber(before, typed.latestChapterNumber ?? undefined, held, now))
            if (typed.lastReadChapterNumber !== undefined) {
                patch["lastReadChapterNumber"] = typed.lastReadChapterNumber ?? undefined
                if (lowers(typed.lastReadChapterNumber, before?.lastReadChapterNumber)) {
                    patch["progressResetAt"] = resetAfter(before?.progressResetAt, now)
                    await endMarksBefore(mangaId, now)
                }
            }
            const { lastReadChapterNumber: wanted, lastReadChapterId: sent } = typed
            const row = before && typeof wanted === "number" && chapterReadAs(before, held, wanted, sent)
            // A number typed by hand moves the read chapter with it: left on the old row, opening the title
            // would keep resuming at the chapter the user just moved past.
            if (row) Object.assign(patch, readUpTo(row))
            else if (sent !== undefined || wanted !== undefined) patch["lastReadChapterId"] = sent ?? undefined
            // Advancing the read position (e.g. bulk "Mark caught up") behaves like reading: the read time moves, so
            // the inactivity auto-pause clock resets, and a paused or dropped status clears, as saveProgress does.
            const advancingRead =
                (typeof typed.lastReadChapterId === "string" && typed.lastReadChapterId.length > 0) ||
                typeof typed.lastReadChapterNumber === "number"
            if (advancingRead) {
                Object.assign(patch, resumed, { lastReadAt: now })
            } else if (typed.lastReadChapterNumber === null) {
                // Blanking means not started, so the read position's time goes too.
                patch["lastReadAt"] = undefined
            }
            if (Object.keys(patch).length > 0) {
                patch["updatedAt"] = now
                await db.manga.update(mangaId, patch as Partial<LibraryManga>)
            }
            return isStray ? "status" : true
        })
    )
}

// The series' cover address. The cached image is the covers repository's.
export async function setCover(mangaId: string, coverUrl: string): Promise<void> {
    await writeTitle(mangaId, { coverUrl })
}

// A cover found for a title that has none. One that got a cover meanwhile (a sync pull, a visit) keeps it. The row
// clock stays: a found cover is no edit of the reader's, so it never makes this row look newer than another
// device's. Tells whether the cover was written.
export async function fillCover(mangaId: string, coverUrl: string): Promise<boolean> {
    return await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const row = await db.manga.get(mangaId)
            if (!row || row.coverUrl) return false
            await db.manga.update(mangaId, { coverUrl })
            return true
        })
    )
}

// A title added while its chapter list could not be read was saved through a placeholder chapter: the latest
// keeps no id of it (it never had a number), and the title points at its series page.
export async function dropPlaceholderChapter(mangaId: string, seriesUrl: string): Promise<void> {
    await writeTitle(mangaId, { latestChapterId: undefined, sourceUrl: seriesUrl })
}

// The title's AniList entry, found by a lookup. Only the id: this is not the metadata pass, whose
// `metadataUpdatedAt` would hold the title out of that pass.
export async function setAnilistId(mangaId: string, anilistId: number): Promise<void> {
    await writeTitle(mangaId, { anilistId })
}

const FORMER_LINKS = 20

// What goes with a new AniList link in place of another one: the old entry, which stays on the reader's list and must
// not come back as a second title, and when. What the title was before then is no news for the new entry, nor the other
// way round (see statusAtLink).
export function changedLink(title: LibraryManga, to: number | null | undefined): Partial<LibraryManga> {
    const { anilistId: from, anilistWas = [], readingStatusUpdatedAt = 0, lastReadAt = 0 } = title
    if (from === undefined || !to || to === from) return {}
    return {
        anilistWas: [...anilistWas.filter(id => id !== from && id !== to), from].slice(-FORMER_LINKS),
        anilistSetAt: Math.max(Date.now(), readingStatusUpdatedAt, lastReadAt)
    }
}

type LinkHistory = Pick<LibraryManga, "anilistWas" | "anilistSetAt">

// The same of copies of a title that become one, which is linked to `link` then: every former link, and the latest time
// one of them was newly linked to that. Only what the copies know: that they had different links is no change of one.
export function linkHistory(link: number | undefined, copies: readonly LibraryManga[]): LinkHistory {
    const was = new Set(copies.flatMap(copy => copy.anilistWas ?? []))
    if (link !== undefined) was.delete(link)
    const times = copies.map(copy => (copy.anilistId === link ? copy.anilistSetAt : undefined))
    const anilistWas = was.size > 0 ? [...was].slice(-FORMER_LINKS) : undefined
    return { anilistWas, anilistSetAt: times.reduce(laterOf) } as LinkHistory
}

// The reader links the title to another AniList entry. Nothing when it has another link than `from` by now. Tells when.
// `isTakenBack` when they undo that: then the entry it leaves is one like any other on their list.
export async function changeAnilistLink(
    mangaId: string,
    from: number,
    to: number,
    isTakenBack = false
): Promise<number | undefined> {
    return await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const current = await db.manga.get(mangaId)
            if (current?.anilistId !== from) return undefined
            const change: { anilistWas?: number[] | undefined; anilistSetAt?: number } = changedLink(current, to)
            if (isTakenBack) {
                const was = current.anilistWas?.filter(id => id !== from && id !== to) ?? []
                change.anilistWas = was.length > 0 ? was : undefined
            }
            await db.manga.update(mangaId, edited({ anilistId: to, ...change }) as Partial<LibraryManga>)
            return change.anilistSetAt
        })
    )
}

// The time of a status that was only found at `at`: it follows what was last done with the title here, and gives way to
// what the reader did anywhere since.
export const foundAt = ({ readingStatusUpdatedAt, lastReadAt, progressResetAt }: LibraryManga, at: number): number =>
    Math.min(at, Math.max(readingStatusUpdatedAt ?? 0, lastReadAt ?? 0, progressResetAt ?? 0) + 1)

// The reader took the title off their AniList list, as the pass saw at `at`: it becomes dropped, with the status's
// own stamp, unless the status was set after `at`. The row clock stays as it was. Tells whether it was dropped. `asFound`
// stamps it right after what was last done with the title here: nobody dropped it at `at`, it was only found then.
export async function dropRemovedFromAniList(mangaId: string, at = Date.now(), asFound = false): Promise<boolean> {
    return await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, async () => {
            const current = await db.manga.get(mangaId)
            if (!current || statusSetAfter(current, at)) return false
            await db.manga.update(mangaId, setStatus("dropped", asFound ? foundAt(current, at) : at))
            return true
        })
    )
}

// AniList says the reader completed a finished series of `total` chapters, as its pass saw at `at`; `entryAt` is when
// the reader's entry on AniList last changed. The title becomes completed and its status clears with the status's own
// stamp, unless the status was set after `at`; the row clock and the latest's time never move back. The latest and the
// read only ever rise, each to the total: a site is often ahead of AniList's count. A read already at or past the
// total, or lowered on purpose after `entryAt`, keeps its whole group: AniList says the same on every pass, so a reset
// is weighed against when it was said there. A read that rises takes the id of the stored chapter at its new number,
// or none, and its link with it, so Resume never opens a chapter other than the one the number says. The read time
// stays as it is (see the pinned case in title-fields.test.ts). A title that already is all this is not written.
export async function markCompletedFromAniList(
    mangaId: string,
    total: number,
    at: number,
    entryAt = at
): Promise<void> {
    await trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, db.chapters, async () => {
            const current = await db.manga.get(mangaId)
            if (!current) return
            const read = current.lastReadChapterNumber
            const rises = (current.progressResetAt ?? -Infinity) <= entryAt && (read === undefined || read < total)
            const latestRises = total > (current.latestChapterNumber ?? 0)
            if (current.status === "completed" && !latestRises && !current.readingStatus && !rises) return
            const stored = await db.chapters.where("mangaId").equals(mangaId).toArray()
            const patch: TitlePatch = {
                status: "completed",
                ...(latestRises
                    ? {
                          ...applyNumber(current, total, stored, at),
                          latestChapterAt: laterOf(current.latestChapterAt, at)
                      }
                    : {}),
                ...(statusSetAfter(current, at) ? {} : setStatus(undefined, at)),
                updatedAt: laterOf(current.updatedAt, at)
            }
            if (rises) {
                patch.lastReadChapterNumber = total
                const row = chapterReadAs(current, stored, total)
                patch.lastReadChapterId = row?.id
                patch.lastReadChapterUrl = row?.url
            }
            await db.manga.update(mangaId, patch as Partial<LibraryManga>)
        })
    )
}

export async function setGenres(mangaId: string, genres: string[]): Promise<void> {
    await writeTitle(mangaId, { genres })
}

export type MetadataFound = {
    status?: LibraryManga["status"] | undefined
    genres?: string[] | undefined
    anilistId?: number | undefined
    coverUrl?: string | undefined
}

// The metadata pass looked the title up at `at`: the time is kept whether or not anything was found, so the
// title waits out the retry window, and only what was found is written.
export async function recordMetadataLookup(mangaId: string, found: MetadataFound, at: number): Promise<void> {
    await writeTitle(mangaId, { ...found, metadataUpdatedAt: at })
}

// A title's name and the key it is matched by, always written together.
export type TitleName = { title: string; normalizedTitle: string }

export type SeriesDetails = { name?: TitleName; coverUrl?: string }

// What a series page or a reader page says about a title the extension named from its address: the name
// replaces the placeholder, and the cover is the series'. Only what is given is written.
export async function setSeriesDetails(mangaId: string, { name, coverUrl }: SeriesDetails): Promise<void> {
    await writeTitle(mangaId, { ...name, ...(coverUrl !== undefined ? { coverUrl } : {}) })
}

// The name another title of the series has, in place of the whole one this title's page gave. Should the whole one be
// given back later, it is no longer the page's and stays.
export async function takeSeriesName(mangaId: string, name: TitleName): Promise<void> {
    await writeTitle(mangaId, { ...name, pageName: undefined })
}

// What is filed under a title's name goes along to its new one: the other sites the series is on, and the one its
// reader prefers. While another title still has the old name they stay with that one, and a site already preferred
// under the new name counts. `isShared`: whether one has, when the caller knows.
async function refile(oldName: string, newName: string, isShared?: boolean): Promise<void> {
    const [from, to] = [workKeyOf({ title: oldName }), workKeyOf({ title: newName })]
    if (from === to) return
    const sites = await db.versions.where("workKey").equals(from).toArray()
    const preferred = (await db.workOverrides.toArray()).filter(row => row.preferredSourceId)
    const moving = preferred.find(row => row.members.includes(from))
    if (sites.length === 0 && !moving) return
    if (isShared ?? (await db.manga.toArray()).some(({ title }) => workKeyOf({ title }) === from)) return
    await putVersions(sites.map(row => ({ ...row, workKey: to })))
    if (!moving || preferred.some(row => row.members.includes(to))) return
    const moved = {
        ...moving,
        id: moving.id.replace(from, to),
        members: moving.members.map(member => (member === from ? to : member))
    }
    await trackKeys("workOverrides", [moving.id, moved.id], async () => {
        await db.workOverrides.delete(moving.id)
        await db.workOverrides.put(moved)
    })
}

// The real name of a title saved with a site's words around it, kept as a name given on this device (see pageName). The
// account's own name for the title was made out of the old one and goes with it, as it does on the account. False, with
// nothing written, when either name is not the one in `saved` by now or the title is gone. A clean-up of thousands of
// titles says itself whether another title has the old name (`isShared`), which else is looked up in the whole library.
export async function takeCleanName(
    mangaId: string,
    saved: Pick<LibraryManga, "title" | "displayTitle">,
    name: TitleName,
    { isShared }: { isShared?: boolean } = {}
): Promise<boolean> {
    return db.transaction("rw", [db.manga, db.versions, db.workOverrides], async () => {
        const row = await db.manga.get(mangaId)
        if (!row || row.title !== saved.title || row.displayTitle !== saved.displayTitle) return false
        // No catalog knew the old name, so one that has a cover may be asked again without the usual wait.
        const lookup = row.coverUrl ? {} : { metadataUpdatedAt: undefined }
        await writeTitle(mangaId, { ...name, ...lookup, pageName: name.title, displayTitle: undefined })
        await refile(row.title, name.title, isShared)
        return true
    })
}
