import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import type { LatestHighWater, LibraryManga } from "../../database"
import { isNewerStamp, joinNotes, latestRuleSide } from "../../sync-merge"
import {
    CAPTURE_KEEPS,
    DISPLAY_OVERRIDES,
    LATEST_GROUP,
    READ_GROUP,
    STATUS_GROUP,
    USER_FIELDS,
    type FieldGroup,
    type TitleField
} from "./title-fields"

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

export type CaptureInput = {
    manga: MangaRecord
    chapter: ChapterRecord
    sourceLink: SourceLinkRecord
}

// A chapter page of a title was visited. What the site says about the series is taken; every field the
// reader owns, the read position, the status with its stamp, the reset stamps, the account's display
// overrides and the row's own bookkeeping stay as stored. The newest chapter only rises within one source:
// revisiting an earlier chapter never lowers it.
export function captureTitle(existing: LibraryManga | undefined, input: CaptureInput): LibraryManga {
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
    row["addedAt"] = firstAdded([existing], manga.addedAt)

    const stored = existing.latestChapterNumber
    const rises =
        existing.sourceId !== chapter.sourceId || stored === undefined || (numbered && chapter.sortKey >= stored)
    if (rises) {
        const to = { id: chapter.id, number: numbered ? chapter.sortKey : undefined }
        setGroup(row, ["latestChapterId", "latestChapterNumber"], {
            latestChapterId: to.id,
            ...(to.number !== undefined ? { latestChapterNumber: to.number } : {})
        })
        // A visit is not a list: what the list showed stays the mark, so the update check still announces a new
        // chapter first reached by visiting it, and does not announce the list's own latest after an older visit.
        const moved = existing.latestChapterId !== to.id || existing.latestChapterNumber !== to.number
        if (existing.sourceId === chapter.sourceId && moved) {
            setValue(row, "latestHighWater", holdLatest(existing, to, { byHand: false }))
        }
    }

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
    setValue(row, stamp, sameSource ? laterOf(primary[stamp], other[stamp]) : winner[stamp])
}

// The status comes whole from the copy that changed it last, as in sync: a later clear beats an older status.
// Only when a copy has no stamp (a status from before stamps existed) does the one held win, the primary's first.
function mergeStatus(row: Fields, primary: LibraryManga, other: LibraryManga): void {
    const mine = primary.readingStatusUpdatedAt
    const theirs = other.readingStatusUpdatedAt
    if (mine !== undefined && theirs !== undefined) {
        const winner = theirs > mine || (theirs === mine && primary.readingStatus === undefined) ? other : primary
        return setGroup(row, STATUS_GROUP.fields, winner)
    }
    if (primary.readingStatus !== undefined) return setGroup(row, STATUS_GROUP.fields, primary)
    if (other.readingStatus !== undefined) return setGroup(row, STATUS_GROUP.fields, other)
    setValue(row, "readingStatusUpdatedAt", laterOf(mine, theirs))
}

const holdsGroup = (group: FieldGroup, row: Partial<LibraryManga>) => group.fields.some(f => row[f] !== undefined)

// Two copies of one title become one. The primary keeps its identity and source; each field group comes
// whole from the copy whose key value wins (the further chapter within one source, the status with its own
// stamp, the display overrides as a pair), the reset stamps keep the later one, and a field the reader owns
// that the primary lacks is filled from the other copy. Notes are joined and categories united, so neither
// copy's text or tags are lost.
export function mergeTitleRows(
    primary: LibraryManga,
    other: LibraryManga,
    { sameSource }: { sameSource: boolean }
): LibraryManga {
    const row: Fields = { ...primary }
    for (const field of USER_FIELDS) if (row[field] === undefined) setValue(row, field, other[field])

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
    row["addedAt"] = firstAdded([primary, other])
    return row as LibraryManga
}

// A status set or cleared, always with the time it changed: the stamp is the status's own clock in account
// sync and in AniList status sync, so a change without one would lose to an older status elsewhere.
export function setStatus(status: LibraryManga["readingStatus"], at: number): Partial<LibraryManga> {
    return { readingStatus: status, readingStatusUpdatedAt: at } as Partial<LibraryManga>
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
// carries a reset stamp that lets sync lower it too. A latest with no number (a list with nothing numbered)
// moves the id and keeps the last known count, so the title keeps its unread count.
export function applyLatest(
    stored: number | undefined,
    latest: LatestChapter,
    at: number,
    { isNew }: { isNew: boolean }
): Partial<LibraryManga> {
    const lowers = stored !== undefined && latest.number !== undefined && latest.number < stored
    return {
        latestChapterId: latest.chapterId,
        ...(latest.number !== undefined ? { latestChapterNumber: latest.number } : {}),
        ...(lowers ? { latestResetAt: at } : {}),
        ...(isNew ? { latestChapterAt: at } : {})
    } as Partial<LibraryManga>
}

export type LatestAt = { id: string | undefined; number: number | undefined }

// How long a high-water mark lasts: a drop that was a real correction must not hide genuinely new chapters for long.
// The update check's own per-title high-water (handlers/updates-sources.ts) lapses after the same time.
export const CHAPTER_HIGH_WATER_TTL_MS = 7 * 24 * 60 * 60 * 1000

const presentOnly = (values: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))

// The title's high-water mark, only while its latest is still where the mark left it and the mark is under a week old.
// A mark dated in the future (a clock that ran ahead) counts as lapsed.
export function highWaterOf(row: Partial<LibraryManga>, now = Date.now()): LatestHighWater | undefined {
    const mark = row.latestHighWater
    const age = mark ? now - mark.at : Number.NaN
    if (!mark || !(age >= 0 && age < CHAPTER_HIGH_WATER_TTL_MS)) return undefined
    return mark.heldId === row.latestChapterId && mark.heldNumber === row.latestChapterNumber ? mark : undefined
}

const pastHeld = (mark: LatestHighWater, number: number | undefined) =>
    number !== undefined && mark.heldNumber !== undefined && number > mark.heldNumber

// The latest moves to `to` by something other than a list. A mark in force keeps the chapter the list showed, unless
// the latest moves past the chapter the mark held; otherwise the stored latest is what the list showed, when this
// device stored that chapter itself (`knownHere`: a number pulled from another device is no mark). A title with no
// latest yet has nothing to keep.
export function holdLatest(
    row: Partial<LibraryManga>,
    to: LatestAt,
    { byHand, knownHere = true, now = Date.now() }: { byHand: boolean; knownHere?: boolean; now?: number }
): LatestHighWater | undefined {
    const inForce = highWaterOf(row, now)
    const kept = inForce && !pastHeld(inForce, to.number) ? inForce : undefined
    const from: LatestAt = kept
        ? { id: kept.id, number: kept.number }
        : { id: row.latestChapterId, number: row.latestChapterNumber }
    if (from.id === undefined && from.number === undefined) return undefined
    if (!kept && !knownHere) return undefined
    return presentOnly({
        at: kept ? kept.at : now,
        id: from.id,
        number: from.number,
        heldId: to.id,
        heldNumber: to.number,
        byHand: byHand ? true : undefined
    }) as LatestHighWater
}

export type ListedLatest = { id: string; number: number | undefined }

// What an update check does with the latest its list shows, given the latest the run started from (`previous`) and
// the row as it is now: whether it writes it, and whether it is a new chapter. With no mark in force it decides as
// before, except that a row already holding the listed chapter (put there since the run started) is left alone.
// With a mark, a chapter is new only past what the list showed before (and past a number typed above that); a
// latest typed or blanked by hand stays until the list shows another chapter, while one a visit or a lowering left
// is written over as before.
export function readListedLatest(
    current: LibraryManga,
    previous: LatestAt,
    listed: ListedLatest
): { write: boolean; news: boolean } {
    const mark = highWaterOf(current)
    if (!mark) {
        if (current.latestChapterId === listed.id) return { write: false, news: false }
        return {
            write: listed.id !== previous.id,
            news: listed.number === undefined || listed.number > (previous.number ?? -1)
        }
    }
    // A list past the chapter a list's mark held is judged against the stored latest: the chapters it brings are new,
    // only the chapter the mark names is not.
    const known = mark.byHand
        ? laterOf(mark.number, current.latestChapterNumber)
        : pastHeld(mark, listed.number)
          ? current.latestChapterNumber
          : mark.number
    const news = listed.id !== mark.id && (listed.number === undefined || listed.number > (known ?? -1))
    const moved = mark.byHand ? listed.id !== mark.id : listed.id !== previous.id
    return { write: moved || news, news }
}

// The mark a list leaves when it writes its latest: a list that lowers the latest below the chapter known before
// keeps that chapter as the mark, so the list coming back to it is not news. A list past the chapter a mark held,
// or any other list write, retires it. A latest this device never stored itself (`highStoredHere` false: a number
// pulled from another device) leaves no mark.
export function markAfterList(
    current: LibraryManga,
    listed: ListedLatest,
    { highStoredHere, now = Date.now() }: { highStoredHere: boolean; now?: number }
): LatestHighWater | undefined {
    const mark = highWaterOf(current, now)
    if (mark && pastHeld(mark, listed.number)) return undefined
    const high: LatestAt = mark
        ? { id: mark.id, number: mark.number }
        : { id: current.latestChapterId, number: current.latestChapterNumber }
    if (!mark && !highStoredHere) return undefined
    if (listed.number === undefined || high.number === undefined || listed.number >= high.number) return undefined
    return presentOnly({
        at: mark ? mark.at : now,
        id: high.id,
        number: high.number,
        heldId: listed.id,
        heldNumber: listed.number
    }) as LatestHighWater
}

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
    return row as LibraryManga
}

// A later copy of a title in one import file read further than the row about to be written: its read position
// comes whole (number, link and id) with the later read time, and the latest rises to at least that chapter,
// taking the chapter's id with it.
export function foldFurtherRead(pending: LibraryManga, copy: LibraryManga): void {
    const row = pending as Fields
    const at = laterOf(pending.lastReadAt, copy.lastReadAt)
    setGroup(row, READ_GROUP.fields, copy)
    setValue(row, "lastReadAt", at)
    const read = copy.lastReadChapterNumber
    if (read !== undefined && (pending.latestChapterNumber === undefined || pending.latestChapterNumber < read)) {
        setGroup(row, ["latestChapterNumber", "latestChapterId"], {
            latestChapterNumber: read,
            ...(copy.lastReadChapterId !== undefined ? { latestChapterId: copy.lastReadChapterId } : {})
        })
    }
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
