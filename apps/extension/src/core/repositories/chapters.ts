import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import {
    ADDRESS_ID_MIN,
    CHAPTER_WORDS,
    SHORT_ID_MIN,
    areChapterIds,
    chapterNumberKey,
    halvesByEnding,
    isNumberedChapter,
    isPlainerAddress,
    latestNumberedChapter,
    withoutStrayNumbers,
    partNumbersIn,
    pathToChapter,
    sanitizePageText
} from "@amr/source-sdk"
import { stripSlugHash } from "@amr/source-engine"
import { trackTitles, db, type HistoryEvent, type LibraryManga, trackKeys, TITLE_STORES } from "../db/database"
import { actedAt, resetAfter } from "./act-times"
import { rekeyManga } from "./library"
import { removedPlaces } from "./removed-places"
import {
    captureTitle,
    followLatest,
    isNewRelease,
    isOnAnotherSite,
    isTakenAway,
    lastListEnd,
    moveLatest,
    moveToListEnd,
    openedUnder,
    readUpTo,
    takeListEnd
} from "./titles"
import { touchedMark } from "./title-fields"
import {
    isVisitRow,
    chapterAddressKey,
    chapterUrlWithoutPage,
    detectedSourceIdFor,
    sameHostSlug,
    normalizedSlugOf,
    OPAQUE_ID,
    isSiteWideUrl,
    startsWithUrlPrefix,
    deriveSlug,
    slugBeforeChapter,
    humanizeSlug,
    placeholderSlug,
    deriveMangaUrl,
    MAX_GAP,
    VOLATILE_PARAMS,
    EXTERNAL_CHAPTER_TITLE,
    chapterPage,
    isOtherPageOfSite,
    type SeriesMatchers
} from "../chapter-urls"
import { DETECTED_SOURCE_PREFIX } from "../config"
import { chapterNumberInAddress, chapterTextInPath, misreadFrom, realHalfOf } from "../chapter-number"
import { saveProgress } from "./progress"
import { atNewAddress, linkAfterVisit } from "./title-site"
import { formerIdsAfterChange, formerIdsReadAt, hasLeft, placeAt, siteOf } from "./former-ids"
import { recordFirstTitleAdded } from "./analytics"

const chaptersOf = (mangaId: string) => db.chapters.where("mangaId").equals(mangaId).toArray()

// A title and all that hangs on its chapters: what a transaction needs in which a chapter's row can move. By name, as
// the database loads this file before its tables are there (it takes a restore point when it is upgraded).
export const CHAPTER_STORES = ["chapters", "progress", "historyEvents", "downloads", "pageBookmarks"] as const
export const CHAPTER_TABLES = ["manga", ...CHAPTER_STORES] as const

// Re-points one fallback-created "loser" manga's read progress/history onto the
// canonical chapter list, per CHAPTER rather than blindly re-pointing everything to a
// single chapter id - trackExternalChapter can attach a SECOND (or later) external
// chapter read to an already-fallback-created manga record (see its direct-id-lookup
// and slug-match branches), so a loser can carry more than one tracked chapter. Used
// by the library cleanup tool (features/library/handlers.ts) as part of applyCleanupGroup,
// always inside that function's own transaction - never call this outside a
// transaction that also covers db.progress/db.historyEvents.
// Returns the canonical chapters this loser's ext chapters were actually translated
// onto (may repeat across losers/chapters) - fixupDanglingChapterIds uses this as a
// conservative fallback pool instead of the whole source's back catalogue.
function pathnameOf(url: string): string | null {
    try {
        return new URL(url).pathname
    } catch {
        return null
    }
}

// Finds the canonical chapter an external chapter is the same chapter as: by number when it has one, else by address.
// Chapters without a number are never the same for that alone, or reading would move between unrelated ones.
export function canonicalChapterIn(
    canonicalChapters: readonly ChapterRecord[]
): (extChapter: ChapterRecord) => ChapterRecord | undefined {
    const [byNumber, byPath] = [new Map<number, ChapterRecord>(), new Map<string | null, ChapterRecord>()]
    for (const chapter of canonicalChapters) {
        const path = pathnameOf(chapter.url)
        if (isNumberedChapter(chapter.sortKey) && !byNumber.has(chapter.sortKey)) byNumber.set(chapter.sortKey, chapter)
        if (path !== null && !byPath.has(path)) byPath.set(path, chapter)
    }
    return ({ sortKey, url }) => byNumber.get(sortKey) ?? byPath.get(pathnameOf(url))
}

export async function remapExternalChapterProgress(
    loserId: string,
    canonicalChapters: ChapterRecord[]
): Promise<ChapterRecord[]> {
    return trackTitles(
        [loserId, ...canonicalChapters.map(chapter => chapter.mangaId)],
        async () => {
            const translated: ChapterRecord[] = []
            const loserChapters = await chaptersOf(loserId)
            const canonicalOf = canonicalChapterIn(canonicalChapters)
            for (const extChapter of loserChapters) {
                const canonical = canonicalOf(extChapter)
                // No canonical match for this specific ext chapter - leave its progress/history
                // alone. mergeMangaRecords's own by-mangaId re-point still runs afterwards, so
                // the row survives (re-pointed to the primary's mangaId) but keeps pointing at
                // a chapter id that mergeMangaRecords is about to delete - an accepted, already-
                // documented gap (dangling chapterId), not something this remap solves.
                if (!canonical) continue
                translated.push(canonical)

                const extProgress = await db.progress.get(extChapter.id)
                if (extProgress) {
                    // progress is keyed by chapterId alone, so re-pointing to the canonical
                    // chapter's id is a delete-then-put, not a modify() - and two different
                    // losers in the same group can both map onto the SAME canonical chapter
                    // (e.g. two garbage records that both tracked "chapter 5"), so a row may
                    // already exist there from an earlier loser processed this same call.
                    const existingCanonical = await db.progress.get(canonical.id)
                    if (existingCanonical) {
                        const newer =
                            extProgress.updatedAt >= existingCanonical.updatedAt ? extProgress : existingCanonical
                        // The newest row sets the timestamp, but the resume position is the furthest page either
                        // reached and a chapter once completed stays completed - same fold as mergeVisitRows, so a
                        // stale row carrying a newer timestamp cannot throw the read position backward.
                        await db.progress.put({
                            ...newer,
                            chapterId: canonical.id,
                            mangaId: existingCanonical.mangaId,
                            pageIndex: Math.max(extProgress.pageIndex, existingCanonical.pageIndex),
                            pageCount: Math.max(extProgress.pageCount, existingCanonical.pageCount),
                            completed: existingCanonical.completed || extProgress.completed
                        })
                    } else {
                        await db.progress.put({ ...extProgress, chapterId: canonical.id })
                    }
                    await db.progress.delete(extChapter.id)
                }

                // historyEvents aren't uniquely keyed by chapterId, so every matching row is
                // simply re-pointed - scoped to THIS specific ext chapter id, not the whole loser.
                await db.historyEvents.where("chapterId").equals(extChapter.id).modify({ chapterId: canonical.id })

                // Two losers mapping onto the SAME canonical chapter each re-point their own
                // completed/started row here, leaving duplicate history rows for one logical chapter.
                // getLocalStats counts completed history rows for readingDays/streaks/chaptersToday
                // (unlike completedChapters, which dedups), so those duplicates inflate the stats and
                // can manufacture a phantom active day. Collapse to the earliest row per (chapterId,
                // type); the earliest occurredAt is the true first read.
                const canonHistory = await db.historyEvents.where("chapterId").equals(canonical.id).toArray()
                const keepByType = new Map<string, (typeof canonHistory)[number]>()
                for (const ev of canonHistory) {
                    const cur = keepByType.get(ev.type)
                    if (!cur || ev.occurredAt < cur.occurredAt) keepByType.set(ev.type, ev)
                }
                const keepIds = new Set([...keepByType.values()].map(e => e.id))
                const dupeIds = canonHistory
                    .filter(e => e.id !== undefined && !keepIds.has(e.id))
                    .map(e => e.id as number)
                if (dupeIds.length > 0) await db.historyEvents.bulkDelete(dupeIds)
            }
            return translated
        },
        ["progress", "historyEvents"]
    )
}

// After a merge, a manga's lastReadChapterId/latestChapterId may point at a chapter row
// that no longer exists - e.g. mergeMangaRecords's same-source-max logic adopted a
// loser's dangling ext-chapter id (deleted along with the rest of that loser's chapters).
// Checked unconditionally (by actual row existence), not gated on "did the chapter
// number increase" - a review of an earlier draft rejected that heuristic because it
// misses the exact case this exists to fix: an id-only carry with no number change.
// `translatedChapters` is the (possibly empty, possibly repeat-containing) set of
// canonical chapters remapExternalChapterProgress actually translated ext chapters
// onto for this group - used as the fallback pool when no exact chapter-number match
// exists, deliberately narrower than the full canonicalChapters catalogue so a title
// with no matchable number doesn't get pointed at some arbitrary, possibly very
// recent, chapter it was never actually confirmed to have reached.
export async function fixupDanglingChapterIds(
    mangaId: string,
    canonicalChapters: ChapterRecord[],
    translatedChapters: ChapterRecord[]
): Promise<void> {
    const merged = await db.manga.get(mangaId)
    if (!merged) return
    // Only a NUMBERED chapter can stand in for "the furthest chapter reached" - an
    // unnumbered chapter has sortKey Infinity, which would otherwise win this reduce and
    // repoint a dangling id at a random special instead of the highest real chapter.
    const maxTranslated = translatedChapters
        .filter(c => isNumberedChapter(c.sortKey))
        .reduce<ChapterRecord | undefined>((max, c) => (!max || c.sortKey > max.sortKey ? c : max), undefined)
    const patch: { lastReadChapterId?: string | undefined; latestChapterId?: string | undefined } = {}
    if (merged.lastReadChapterId !== undefined && (await db.chapters.get(merged.lastReadChapterId)) === undefined) {
        const match = canonicalChapters.find(c => c.sortKey === merged.lastReadChapterNumber) ?? maxTranslated
        // Explicit undefined clears a dangling id with no replacement available -
        // lastReadChapterNumber (the domain-independent source of truth per the
        // LibraryManga field comments) is deliberately left untouched either way.
        patch.lastReadChapterId = match?.id
    }
    if (merged.latestChapterId !== undefined && (await db.chapters.get(merged.latestChapterId)) === undefined) {
        const match = canonicalChapters.find(c => c.sortKey === merged.latestChapterNumber) ?? maxTranslated
        patch.latestChapterId = match?.id
    }
    if (Object.keys(patch).length > 0) {
        await trackTitles([mangaId], () => db.manga.update(mangaId, patch as Partial<LibraryManga>))
    }
}

// A visit to "chapter-12-5-the-title" is recorded as chapter 12. The row of the plain "chapter-12" keeps its address, so
// opening chapter 12 never opens the other page.
async function withPlainAddress(visited: ChapterRecord): Promise<ChapterRecord> {
    const stored = await db.chapters.get(visited.id)
    return stored?.sourceId === visited.sourceId && isPlainerAddress(stored.url, visited.url, visited.sortKey)
        ? { ...visited, url: stored.url }
        : visited
}

// A chapter's id with its number written one way: a site can link chapter 10 as "010" and "10.0" too. "00" beside "0"
// is another chapter.
function oneSpelling({ id, sortKey }: Pick<ChapterRecord, "id" | "sortKey">): string {
    const at = id.lastIndexOf(":") + 1
    return Number(id.slice(at)) === sortKey ? id.slice(0, at) + chapterNumberKey(id.slice(at)) : id
}

// Chapters read as whole numbers, each under the row the title already holds it by when that can be a real half or part
// ("chapter-12-5-the-extra", see misreadFrom) or its own rows show that the words after the number are the site's (see
// halvesByEnding), and the list has no other chapter with that number. A visit without a list (`listed` is empty) moves
// one row it is about, so there the row has to be a real half (see realHalfOf), and a visit that has no number belongs to
// the row a list gave that page. A number the title holds written another way keeps the id it has (see oneSpelling). Every
// list and visit goes through this before it is stored.
export function underTheirHalves<T extends ChapterRecord>(
    chapters: readonly T[],
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[] = chapters
): T[] {
    const halfOf = halvesByEnding(stored.map(row => row.url))
    const decimals = stored.filter(row => !Number.isInteger(row.sortKey))
    const heldAt = new Map(decimals.reverse().map(row => [chapterPage(row.url), row]))
    const numbers = new Set(listed.map(chapter => chapter.sortKey))
    const heldAs = ({ url, sortKey }: T) => {
        if (listed.length === 0) {
            return isNumberedChapter(sortKey) ? realHalfOf(url, sortKey, stored) : numberedRowAt(url, stored)
        }
        const row = heldAt.size > 0 ? heldAt.get(chapterPage(url)) : undefined
        return row && misreadFrom(row.url, row.sortKey, sortKey) === "title" ? row : undefined
    }
    const asHalf = (chapter: T) => {
        const half = halfOf(chapter.url, chapter.sortKey)
        // The number at the end of the id, not its text: the site can write zeros in front of it.
        if (half === undefined || Number(/(?<=:)\d+$/.exec(chapter.id)) !== chapter.sortKey) return undefined
        const title = chapter.title.replace(/^Ch\.\d+/, `Ch.${half}`)
        return { id: chapter.id.replace(/\d+$/, half), sortKey: Number(half), title }
    }
    const ids = new Set(stored.map(row => row.id))
    const spelled = new Map(stored.map(row => [oneSpelling(row), row.id]))
    return chapters.map(chapter => {
        const half = heldAs(chapter) ?? asHalf(chapter)
        const { id, sortKey, title } = half && !numbers.has(half.sortKey) ? half : chapter
        const held = ids.has(id) ? id : spelled.get(oneSpelling({ id, sortKey }))
        return { ...chapter, id: held ?? id, sortKey, title }
    })
}

function numberedRowAt(url: string, rows: readonly ChapterRecord[]): ChapterRecord | undefined {
    const page = chapterPage(url)
    return rows.find(row => isNumberedChapter(row.sortKey) && chapterPage(row.url) === page)
}

// A site can give a chapter it already had another number: the title's latest goes with it, and a lower one is lowered on
// the other devices too. Must run inside a transaction over the titles and their chapters, before the list is stored.
export async function followRenumbered(
    mangaId: string,
    held: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const numbered = new Map(listed.flatMap(row => (isNumberedChapter(row.sortKey) ? [[row.id, row]] : [])))
    const moves = new Map(
        held.flatMap(({ id, sortKey }) => {
            const next = numbered.get(id)
            return next && next.sortKey !== sortKey ? [[id, next]] : []
        })
    )
    const title = moves.size > 0 && (await db.manga.get(mangaId))
    if (!title) return
    const patch = followLatest(title, moves, held)
    const isLower = patch.latestChapterNumber! < title.latestChapterNumber!
    if (isLower) patch.latestResetAt = resetAfter(title.latestResetAt)
    // One that was opened before it had a number.
    const opened = held.flatMap(row => (isNumberedChapter(row.sortKey) ? [] : (moves.get(row.id) ?? [])))
    const marks = await db.progress.bulkGet(opened.map(row => row.id))
    const { lastReadChapterNumber = -1, progressResetAt = 0 } = title
    const readTo = latestNumberedChapter(
        opened.filter((_, at) => marks[at]?.completed && marks[at].updatedAt >= progressResetAt)
    )
    if (readTo && readTo.sortKey > lastReadChapterNumber) Object.assign(patch, readUpTo(readTo))
    await trackTitles([mangaId], () => db.manga.update(mangaId, patch))
}

// Returns the visited chapter as it was stored, or false when nothing was.
export async function saveResolvedChapter<T extends ChapterRecord>(input: {
    manga: MangaRecord
    chapter: T
    sourceLink: SourceLinkRecord
    chapters?: ChapterRecord[]
    // Asked in the write itself when the title is not in the library: false leaves it out.
    mayCreate?: () => boolean
}): Promise<T | false> {
    const removed = await removedPlaces()
    const saved = await trackTitles(
        [input.manga.id],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                const mangaId = input.manga.id
                if (!input.chapters) await setHalvesApart({ ...input.chapter, mangaId }, await chaptersOf(mangaId))
                const stored = await chaptersOf(mangaId)
                await followRenumbered(mangaId, stored, [input.chapter])
                const held = await db.manga.get(mangaId)
                if (!held && input.mayCreate?.() === false) return false
                const chapter = underTheirHalves([input.chapter], stored, input.chapters ?? [])[0]!
                const moves = new Map(rowsRenumberedTo(chapter, stored).map(row => [row.id, chapter]))
                const title = held && { ...held, ...followLatest(held, moves, stored) }
                const captured = captureTitle(title, { ...input, chapter }, stored)
                // Until its list has been read, what that holds was there before. A title another device added comes from
                // the account without a latest chapter. One the reader emptied has the chapters of its list.
                const hasLatest = title?.latestChapterId || title?.latestChapterNumber !== undefined
                const isRead = title && (hasLatest || stored.some(({ id }) => !isVisitRow(id)))
                await db.manga.put(
                    isRead || input.chapters?.length ? captured : { ...captured, listBaselinePending: true }
                )
                if (!held) await removed.giveTo([mangaId])
                await db.sourceLinks.put(linkAfterVisit(await db.sourceLinks.get(mangaId), input.sourceLink))
                await db.chapters.bulkPut(
                    input.chapters ? underTheirHalves(input.chapters, stored) : [await withPlainAddress(chapter)]
                )
                return chapter
            }),
        ["sourceLinks", "chapters"]
    )
    await removed.settled()
    return saved
}

// Persists the reader's freshly-resolved chapter, and (only if the library entry
// exists and has no cover yet) backfills its coverUrl - both in ONE transaction so
// an SW restart between the two writes can't leave the manga pointing at a chapter
// row that was never written, or vice versa. Unlike saveResolvedChapter above this
// never creates or overwrites the manga record itself - reader:resolve must not
// resurrect a title the user removed while reading.
export async function saveReaderResolvedChapter(input: {
    chapter: ChapterRecord
    mangaId: string
    coverUrl?: string
}): Promise<void> {
    await trackKeys("chapters", [input.chapter.id], () =>
        db.transaction("rw", [db.chapters, db.manga], async () => {
            // Re-check inside the transaction: reader:resolve runs a network fetch first, so the
            // user may have removed the title (or it was never in the library) by now. Writing the
            // chapter row anyway would orphan it under a mangaId with no parent - the same guard
            // saveProgress/applyUpdateCheckResult use. No manga row -> nothing to track, skip.
            const existing = await db.manga.get(input.mangaId)
            if (existing === undefined) return
            await db.chapters.put(input.chapter)
            if (input.coverUrl && !existing.coverUrl) {
                await trackTitles([input.mangaId], () => db.manga.update(input.mangaId, { coverUrl: input.coverUrl }))
            }
        })
    )
}

// The link a title's chapters are read from, taken before the read and handed to putChapters with the list, so a list
// that comes back after the title was removed or moved is dropped. `held`: whether the title was in the library then.
export type ListReading = { mangaId: string; held: boolean; from: ListedFrom | undefined }
export type ListedFrom = Pick<SourceLinkRecord, "sourceId" | "sourceMangaId" | "url">

export async function startListReading(mangaId: string): Promise<ListReading> {
    return {
        mangaId,
        held: (await db.manga.get(mangaId)) !== undefined,
        from: await db.sourceLinks.get(mangaId)
    }
}

export async function isStillListedFrom(mangaId: string, from: ListedFrom | undefined): Promise<boolean> {
    const link = await db.sourceLinks.get(mangaId)
    return (
        link?.sourceId === from?.sourceId &&
        link?.url === from?.url &&
        (link?.sourceMangaId ?? "") === (from?.sourceMangaId ?? "")
    )
}

// Stores a chapter list a source was asked for outside an update check, by the same rules as applyUpdateCheckResult and
// under the id the title has here (a moved title keeps the id of its first site, which a source cannot know).
// Returns the rows as stored, or none when the title is gone or now points somewhere else.
//   * counted: the listed chapters that may raise the title's latest chapter. They never lower it. A new one is stamped
//     with the time it was found and given to `onNew`, as no check finds it after this.
//   * foldVisits: the list numbers chapters as the visits do, so visit rows move onto their listed rows.
//   * prune: removes rows the list proves wrong, inside this write.
//   * keepUnheld: also store the list of a title that was not in the library when the read began (the reader's own
//     previous and next).
export type ListWrite = {
    reading?: ListReading
    counted?: readonly ChapterRecord[]
    onNew?: (title: LibraryManga) => void
    foldVisits?: boolean
    prune?: (listedIds: Set<string>) => Promise<void>
    keepUnheld?: boolean
}

export async function putChapters(
    chapters: readonly ChapterRecord[],
    { reading, counted, onNew, foldVisits, prune, keepUnheld }: ListWrite = {}
): Promise<ChapterRecord[]> {
    const mangaId = reading?.mangaId ?? chapters[0]?.mangaId
    if (mangaId === undefined || chapters.length === 0) return []
    let news: LibraryManga | undefined
    const written = await trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                const rows = chapters.map(chapter => ({ ...chapter, mangaId }))
                const title = await db.manga.get(mangaId)
                if (!title) {
                    if (!keepUnheld || reading?.held) return []
                    await db.chapters.bulkPut(rows)
                    return rows
                }
                if (reading?.held && !(await isStillListedFrom(mangaId, reading.from))) return []
                if (isOnAnotherSite(title, rows[0]!)) return []
                const stored = await chaptersOf(mangaId)
                const listed = underTheirHalves(rows, stored)
                await putIdsRight(title, stored, listed)
                await dropRenumberedRows(title, stored, listed, foldVisits)
                const held = await chaptersOf(mangaId)
                await followRenumbered(mangaId, held, listed)
                await db.chapters.bulkPut(listed)
                await dropOldSiteRows(title, stored, listed)
                await prune?.(new Set(listed.map(chapter => chapter.id)))
                if (foldVisits) {
                    // Judged by the number it was read to before the rows above moved (see recordObservedChapters).
                    const { lastReadChapterNumber } = title
                    const moved = (await db.manga.get(mangaId))!
                    await foldVisitRows({ ...moved, lastReadChapterNumber }, await chaptersOf(mangaId), listed)
                }
                const latest =
                    counted &&
                    latestNumberedChapter(underTheirHalves(counted, stored, rows), title.lastReadChapterNumber)
                const known = (await db.manga.get(mangaId))!
                const isFirst = lastListEnd(title, stored) === undefined
                if (latest && latest.sortKey > (known.latestChapterNumber ?? -1)) {
                    const wasPart = partsFiledWhole(stored, listed).some(part => part.sortKey >= latest.sortKey)
                    const isNew = !isFirst && !wasPart && isNewRelease(known, latest, held)
                    await db.manga.update(mangaId, moveToListEnd(known, latest, held, Date.now(), isNew))
                    if (isNew) news = title
                } else if (latest && isFirst) {
                    const end = { mayBeNew: false, part: listed }
                    await db.manga.update(mangaId, takeListEnd(known, latest, held, end).patch)
                } else if (latest && isTakenAway(known, latest))
                    await db.manga.update(mangaId, { latestWas: undefined })
                if (latest && title.listBaselinePending)
                    await db.manga.update(mangaId, { listBaselinePending: undefined } as never)
                return listed
            }),
        ["chapters"]
    )
    if (news) onNew?.(news)
    return written
}

// library:relink - rekey the manga and write the resolved chapter in ONE
// transaction (rekeyManga declares exactly this 8-table set, so this is a
// same-set join, not a superset that would break Dexie's nested-transaction
// rule). Without it, an SW restart between the two could leave the manga
// pointing at a chapter row that was never written.
export async function relinkMangaWithChapter(
    oldId: string,
    next: LibraryManga,
    newSourceLink: SourceLinkRecord,
    chapter: ChapterRecord
): Promise<void> {
    await trackTitles(
        [oldId, next.id],
        () =>
            db.transaction(
                "rw",
                [
                    db.manga,
                    db.sourceLinks,
                    db.chapters,
                    db.progress,
                    db.historyEvents,
                    db.downloads,
                    db.pageBookmarks,
                    db.covers
                ],
                async () => {
                    await rekeyManga(oldId, next, newSourceLink, { relinked: true })
                    await db.chapters.put(chapter)
                }
            ),
        TITLE_STORES
    )
}

// library:link-url synchronous part - update the manga's source fields and write
// its source link in one transaction.
export async function linkMangaToUrl(
    mangaId: string,
    mangaPatch: Partial<LibraryManga>,
    sourceLink: SourceLinkRecord
): Promise<void> {
    await trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", db.manga, db.sourceLinks, async () => {
                const title = await db.manga.get(mangaId)
                const imported = title?.imported
                await db.manga.update(mangaId, {
                    ...mangaPatch,
                    ...(title ? { formerIds: formerIdsAfterChange(title, mangaPatch) } : {}),
                    ...actedAt(["source", "manualTracking"], mangaPatch.updatedAt),
                    latestWas: undefined,
                    ...(imported ? { imported: touchedMark(imported) } : {})
                })
                await db.sourceLinks.put(sourceLink)
            }),
        ["sourceLinks"]
    )
}

// library:link-url background chapter fetch - store the fetched chapters and,
// when a latest patch is supplied, the manga's latest-chapter fields, atomically.
export async function saveLinkedChapters(
    mangaId: string,
    chapters: ChapterRecord[],
    latestPatch: Partial<LibraryManga> | undefined,
    how: Pick<ListWrite, "reading" | "foldVisits"> = {}
): Promise<void> {
    await trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                const rows = await putChapters(
                    chapters.map(chapter => ({ ...chapter, mangaId })),
                    how
                )
                if (rows.length === 0 || !latestPatch) return
                // The rows as stored: a chapter read as a whole number can be a half one the title holds already.
                const latest = latestNumberedChapter(rows, (await db.manga.get(mangaId))?.lastReadChapterNumber)
                await db.manga.update(mangaId, {
                    ...latestPatch,
                    ...(latest ? { latestChapterId: latest.id, latestChapterNumber: latest.sortKey } : {}),
                    latestWas: undefined
                })
            }),
        ["chapters"]
    )
}

// The chapters an update check may count for a title. When a title's chapters in the reader's language are taken
// off the site, the source lists every language instead, and those must not show up as new chapters for someone
// who follows it in their own language: the stored chapters in that language stand in, which also brings back down
// a count other languages already raised. A title never seen in the language keeps the fallback, so one followed
// only in another language still updates. A site the reader set up lists one language, so chapters left from another
// source say nothing about its list. Neither do the few that Change source leaves, all of them used (see replaceList):
// chapters of another source only stand in where they are a whole list, that of a title this one was merged with.
export async function chaptersForUpdateCheck(
    mangaId: string,
    chapters: ChapterRecord[],
    language: string | undefined,
    oneLanguageSite: boolean
): Promise<ChapterRecord[]> {
    if (!language) return chapters
    const matched = chapters.filter(c => !c.language || c.language === language)
    if (matched.length > 0) return matched
    const stored = (await chaptersOf(mangaId)).filter(c => c.language === language)
    const own = stored.filter(c => c.sourceId === chapters[0]?.sourceId)
    const isWholeList = async () => {
        const { latestChapterId, lastReadChapterNumber = -1 } = (await db.manga.get(mangaId)) ?? {}
        if (stored.some(c => c.id === latestChapterId)) return true
        const marked = await markedChapters(mangaId)
        const ahead = stored.filter(c => c.sortKey > lastReadChapterNumber && !marked.has(c.id))
        return (await db.progress.bulkGet(ahead.map(c => c.id))).includes(undefined)
    }
    const standIn = !oneLanguageSite && own.length < stored.length && (await isWholeList()) ? stored : own
    return standIn.length > 0 ? standIn : chapters
}

// What the site of a list with a stray number had listed for the title before, in the language of that list.
export async function listedBefore(
    mangaId: string,
    listed: readonly ChapterRecord[],
    readTo: number | undefined
): Promise<ChapterRecord[]> {
    if (withoutStrayNumbers(listed, readTo).length === listed.length) return []
    const languages = new Set(listed.map(chapter => chapter.language))
    return (await chaptersOf(mangaId)).filter(
        row => row.sourceId === listed[0]!.sourceId && languages.has(row.language) && !isVisitRow(row.id)
    )
}

// The list of a site as the rows of a title that is on it. Some sources file a chapter under their own id of the series,
// which is not that of a title that was moved there. When the library has the title with that id too, the chapters stay
// with it: a chapter is one row, and a visit there is read under that title.
export async function filedUnder(mangaId: string, listed: readonly ChapterRecord[]): Promise<ChapterRecord[]> {
    const own = listed[0]?.mangaId
    if (own !== undefined && own !== mangaId && (await db.manga.get(own))) return [...listed]
    return listed.map(chapter => ({ ...chapter, mangaId }))
}

// The id a source files the chapters of the series under that a title is on.
export const ownSeriesId = (title: LibraryManga): string => `${title.sourceId}:manga:${title.sourceMangaId}`

// The rows of a title, also those that up to version 0.35.3 stayed under the source's own id of the series.
export async function rowsOfTitle(title: LibraryManga): Promise<ChapterRecord[]> {
    const own = ownSeriesId(title)
    const rows = await chaptersOf(title.id)
    return own === title.id || (await db.manga.get(own)) ? rows : [...rows, ...(await chaptersOf(own))]
}

// Of the titles these marks and readings are of, the ones in the library besides this one. Two titles can be on one
// series and so on one row for each chapter; what the other one read there stays its own.
async function otherTitles(mangaId: string, read: readonly { mangaId: string }[]): Promise<Set<string>> {
    const ids = new Set(read.map(row => row.mangaId))
    ids.delete(mangaId)
    return new Set((await db.manga.bulkGet([...ids])).flatMap(title => title?.id ?? []))
}

// Which of these chapters are in the library as rows of another title: this one leaves them there.
async function rowsOfOthers(mangaId: string, ids: readonly string[]): Promise<Set<string>> {
    const rows = (await db.chapters.bulkGet([...ids])).flatMap(row => row ?? [])
    const others = await otherTitles(mangaId, rows)
    return new Set(rows.filter(row => others.has(row.mangaId)).map(row => row.id))
}

// MangaHub stale-chapter repair - like applyUpdateCheckResult but gated on the
// manga still existing (a concurrent remove/merge during the network fetch must
// stick). Returns false when the manga was gone and nothing was written. purgeStaleMangahub is injected for the same circular-import reason.
// MangaHub chapter URLs are /chapter/{slug}/chapter-{N} where N is frequently an internal
// id at or above this floor, not the real chapter number. The adapter derives the true
// number from the page's visible span (see INTERNAL_ID_MIN in the mangahub adapter, now in the site lab);
// trackExternalChapter and the repair sweep use this to reject an internal-id-sized number.
const ID_SIZED_CHAPTER_MIN = 100_000

export async function repairMangahubChapters(input: {
    mangaId: string
    chapters: ChapterRecord[]
    latest: ChapterRecord | undefined
    purgeStaleMangahub: (freshChapterIds: Set<string>) => Promise<void>
}): Promise<boolean> {
    return trackTitles(
        [input.mangaId],
        () =>
            db.transaction("rw", db.chapters, db.manga, async () => {
                const existing = await db.manga.get(input.mangaId)
                if (existing === undefined) return false
                await db.chapters.bulkPut(input.chapters)
                await input.purgeStaleMangahub(new Set(input.chapters.map(c => c.id)))
                // A pre-fix trackExternalChapter stored an internal id (>= floor) as
                // lastReadChapterNumber - it can't be a real read position (real chapters never
                // reach the floor), and left as-is it freezes the ratchet and shows a garbage
                // number on the Updates page. Clear it (and the ext id it points at) so the
                // position re-derives from the next real read.
                if (input.latest) {
                    await db.manga.update(input.mangaId, {
                        latestChapterId: input.latest.id,
                        sourceUrl: input.latest.url,
                        ...(Number.isFinite(input.latest.sortKey) ? { latestChapterNumber: input.latest.sortKey } : {}),
                        latestResetAt: resetAfter(existing.latestResetAt),
                        updatedAt: Date.now()
                    })
                }
                // Clear a poisoned lastReadChapterNumber (an internal id the pre-fix trackExternalChapter
                // stored) so the ratchet unfreezes and the Updates page stops showing a garbage number;
                // the position re-derives from the next real read. Uses the untyped table so `undefined`
                // clears the field (the typed db.manga.update rejects undefined under
                // exactOptionalPropertyTypes) - same idiom as the coverUrl clear in the v-migration above.
                if ((existing.lastReadChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN) {
                    await db.table("manga").update(input.mangaId, {
                        lastReadChapterNumber: undefined,
                        lastReadChapterId: undefined,
                        lastReadAt: undefined,
                        progressResetAt: resetAfter(existing.progressResetAt),
                        updatedAt: Date.now()
                    })
                }
                return true
            }),
        ["chapters"]
    )
}

// Purely local heal for a title of any source whose chapter numbers hold a site-wide internal id (at or above
// the floor) instead of a real chapter number. Needs no network. A visit row numbered from an id address
// moves, with its progress and history, onto the listed row for the same address; an id-numbered row with no
// listed twin is deleted with what it carried. The badge comes from the highest real row. The read position
// comes from the row the read visit moved onto, else the furthest completed real chapter, else it is cleared:
// an internal id says nothing about how far the user got. Returns true when it changed anything.
export async function clampIdSizedChapterNumbers(mangaId: string): Promise<boolean> {
    return trackTitles([mangaId], () => clampIdSizedRows(mangaId), CHAPTER_STORES)
}

async function clampIdSizedRows(mangaId: string): Promise<boolean> {
    return db.transaction("rw", CHAPTER_TABLES, async () => {
        const existing = await db.manga.get(mangaId)
        if (existing === undefined) return false
        const rows = await chaptersOf(mangaId)
        const isIdSized = (c: ChapterRecord) => Number.isFinite(c.sortKey) && c.sortKey >= ID_SIZED_CHAPTER_MIN
        const poisoned = rows.filter(isIdSized)
        const real = rows.filter(c => Number.isFinite(c.sortKey) && !isIdSized(c))
        const latestPoisoned = (existing.latestChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN
        const lastReadPoisoned = (existing.lastReadChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN
        if (poisoned.length === 0 && !latestPoisoned && !lastReadPoisoned) return false
        const realByUrl = new Map(real.map(c => [c.url, c]))
        const moves = new Map<string, ChapterRecord>()
        for (const row of poisoned) {
            const twin = realByUrl.get(row.url)
            if (twin) moves.set(row.id, twin)
        }
        const orphans = poisoned.filter(c => !moves.has(c.id)).map(c => c.id)
        await moveChapterRows(mangaId, moves)
        if (orphans.length > 0) {
            // The progress and history keyed to a phantom chapter would otherwise be orphaned, inflating the
            // completed-chapter stat and piling up across repeated sweeps.
            await db.chapters.bulkDelete(orphans)
            await db.progress.bulkDelete(orphans)
            await db.historyEvents.where("chapterId").anyOf(orphans).delete()
        }
        const best = real.reduce<ChapterRecord | undefined>(
            (acc, c) => (!acc || c.sortKey > acc.sortKey ? c : acc),
            undefined
        )
        if (latestPoisoned) {
            if (best) {
                await db.manga.update(mangaId, {
                    latestChapterId: best.id,
                    latestChapterNumber: best.sortKey,
                    latestResetAt: resetAfter(existing.latestResetAt),
                    sourceUrl: best.url,
                    updatedAt: Date.now()
                })
            } else {
                await db.table("manga").update(mangaId, {
                    latestChapterId: undefined,
                    latestChapterNumber: undefined,
                    latestResetAt: resetAfter(existing.latestResetAt),
                    updatedAt: Date.now()
                })
            }
        }
        if (lastReadPoisoned) {
            let readTo = existing.lastReadChapterId !== undefined ? moves.get(existing.lastReadChapterId) : undefined
            if (readTo === undefined) {
                const progress = await db.progress.bulkGet(real.map(c => c.id))
                readTo = real
                    .filter((_, i) => progress[i]?.completed === true)
                    .reduce<
                        ChapterRecord | undefined
                    >((acc, c) => (!acc || c.sortKey > acc.sortKey ? c : acc), undefined)
            }
            await db.table("manga").update(mangaId, {
                ...(readTo
                    ? readUpTo(readTo)
                    : { lastReadChapterNumber: undefined, lastReadChapterId: undefined, lastReadAt: undefined }),
                progressResetAt: resetAfter(existing.progressResetAt),
                updatedAt: Date.now()
            })
        }
        return true
    })
}

// A chapter the user opened was recorded from the visit under its own id, and a title moved over from a
// detected site keeps the ids it had there; the same chapter in a source's list has another. So has one an older
// release stored once for each way the site writes its number (see oneSpelling). Fold those rows
// into the list row for the same number, so a chapter is one row, carrying the progress and history the visit
// made, and the title's read position keeps pointing at a row that exists. A visit to one part of a chapter that was
// filed under the whole number goes to that part, and so does the read position when it was that whole number: one the
// reader has moved since stays. Must run inside a transaction over CHAPTER_TABLES.
export async function foldVisitRows(
    title: ReadTitle,
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const partOf = partsAmong(listed)
    const ids = new Set(listed.map(chapter => chapter.id))
    const spelled = new Map(listed.map(chapter => [oneSpelling(chapter), chapter]))
    const byNumber = new Map<number, ChapterRecord[]>()
    for (const chapter of listed) byNumber.set(chapter.sortKey, [...(byNumber.get(chapter.sortKey) ?? []), chapter])
    const listedAt = listedAtPage(listed)
    const moves = new Map<ChapterRecord, ChapterRecord>()
    for (const row of stored) {
        const twin = ids.has(row.id) ? undefined : spelled.get(oneSpelling(row))
        const isVisited = isVisitRow(row.id) || row.id.startsWith(DETECTED_SOURCE_PREFIX)
        // Its address says no number, and the list does.
        if (isVisited && !isNumberedChapter(row.sortKey)) {
            const chapter = listedAt(row)
            if (chapter && isNumberedChapter(chapter.sortKey)) moves.set(row, chapter)
            continue
        }
        if (!twin && !isVisited) continue
        const same = (byNumber.get(row.sortKey) ?? []).filter(chapter => !isOtherPart(chapter, row.url))
        const target = partOf(row) ?? twin ?? same.find(chapter => chapter.url === row.url) ?? same.at(-1)
        if (target && target.id !== row.id) moves.set(row, target)
    }
    await moveReadRows(title, moves)
}

// The same with the list a title already has, for one that came with a file: the file can bring visits from before its
// site was added, or a list that has chapters opened here. Must run inside a transaction over CHAPTER_TABLES.
export async function foldVisitsOntoList(mangaId: string): Promise<void> {
    const title = await db.manga.get(mangaId)
    const stored = title ? await chaptersOf(mangaId) : []
    // Chapters left of a site the title was moved from are no list of the one it is on.
    const listed = stored.filter(row => !isVisitRow(row.id) && !isOnAnotherSite(title!, row))
    if (!title || listed.length === stored.length) return
    if (listed.length > 0) {
        await dropRenumberedRows(title, stored, listed, true)
        const { lastReadChapterNumber } = title
        const moved = (await db.manga.get(mangaId))!
        await foldVisitRows({ ...moved, lastReadChapterNumber }, await chaptersOf(mangaId), listed)
    }
    if (stored.some(isUnnumberedVisit)) await numberVisits(mangaId)
}

const isUnnumberedVisit = ({ id, sortKey }: ChapterRecord) => isVisitRow(id) && !isNumberedChapter(sortKey)

// Puts what was opened without a number onto the visit that has one, where that is the only one at the very address, else
// at its page ("/read/3f2a/" or "?page=2").
async function numberVisits(mangaId: string): Promise<void> {
    const rows = (await chaptersOf(mangaId)).filter(row => isVisitRow(row.id))
    const numberedAt = new Map<string, ChapterRecord | undefined>()
    for (const row of rows.filter(({ sortKey }) => isNumberedChapter(sortKey)))
        for (const key of new Set([row.url, chapterPage(row.url)]))
            if (key !== undefined) numberedAt.set(key, numberedAt.has(key) ? undefined : row)
    const moves = rows.filter(isUnnumberedVisit).flatMap(row => {
        const numbered = numberedAt.get(numberedAt.has(row.url) ? row.url : (chapterPage(row.url) ?? row.url))
        return numbered ? [[row, numbered] as const] : []
    })
    await moveReadRows((await db.manga.get(mangaId))!, new Map(moves))
}

type ReadTitle = Pick<LibraryManga, "id"> & {
    [Field in "lastReadChapterNumber" | "progressResetAt"]?: LibraryManga[Field] | undefined
}

// Moves rows onto others with all that hangs on them. When the title was read up to such a row (its whole number, for a
// part of that chapter, or no number), it is now read up to the other one, unless the reader or another device set the
// title back after that reading, or it went up by more than a chapter: those in between were not opened. Must run inside
// a transaction over CHAPTER_TABLES.
async function moveReadRows(title: ReadTitle, moves: ReadonlyMap<ChapterRecord, ChapterRecord>): Promise<void> {
    if (moves.size === 0) return
    const progress = await db.progress.bulkGet([...moves.keys()].map(row => row.id))
    const readTo = latestNumberedChapter(
        [...moves].flatMap(([{ sortKey }, next], at) => {
            const isRead = progress[at]?.completed && progress[at].updatedAt >= (title.progressResetAt ?? 0)
            const isPosition = sortKey === title.lastReadChapterNumber && next.sortKey - sortKey <= 1
            return isRead && (isPosition || !isNumberedChapter(sortKey)) ? [next] : []
        })
    )
    await trackTitles(
        [title.id],
        async () => {
            await moveChapterRows(title.id, new Map([...moves].map(([row, next]) => [row.id, next])))
            if (!readTo || readTo.sortKey <= ((await db.manga.get(title.id))?.lastReadChapterNumber ?? -1)) return
            await db.manga.update(title.id, readUpTo(readTo))
        },
        CHAPTER_STORES
    )
}

// The chapters of a title with a page the reader bookmarked or a saved copy.
async function markedChapters(mangaId: string): Promise<Set<string>> {
    const marks = await db.pageBookmarks.where("mangaId").equals(mangaId).toArray()
    const saved = await db.downloads.where("mangaId").equals(mangaId).primaryKeys()
    return new Set([...marks.map(mark => mark.chapterId), ...saved])
}

// Rows of a title that do not belong to its list (`listed`): each moves onto the listed row of the same number, in its
// language if the site has it in several, with its progress and history, and one the list lacks goes unless it was read
// or holds a bookmark or a saved copy.
// A listed row that another title of the library has read is not one to move onto: a chapter holds one title's progress.
// `isRead` says which count as read without progress or history of their own. Returns the rows that stay. Must run
// inside a transaction over CHAPTER_TABLES.
export async function foldRowsOnto(
    title: LibraryManga,
    old: readonly ChapterRecord[],
    listed: readonly ChapterRecord[],
    isRead: (row: ChapterRecord) => boolean = () => false
): Promise<ChapterRecord[]> {
    if (old.length === 0) return []
    const marks = (await db.progress.bulkGet(listed.map(c => c.id))).flatMap(mark => mark ?? [])
    const others = await otherTitles(title.id, marks)
    const taken = new Set(marks.filter(mark => others.has(mark.mangaId)).map(mark => mark.chapterId))
    const numbered = listed.filter(c => isNumberedChapter(c.sortKey) && !taken.has(c.id))
    const listedByNumber = new Map(numbered.map(c => [c.sortKey, c]))
    const inLanguage = new Map(numbered.map(c => [`${c.sortKey} ${c.language}`, c]))
    const moves = new Map<string, ChapterRecord>()
    const unlisted: ChapterRecord[] = []
    for (const row of old) {
        const target = inLanguage.get(`${row.sortKey} ${row.language}`) ?? listedByNumber.get(row.sortKey)
        if (target === undefined) unlisted.push(row)
        else moves.set(row.id, target)
    }
    const progress = await db.progress.bulkGet(unlisted.map(row => row.id))
    const used = await markedChapters(title.id)
    const events = await db.historyEvents.where("mangaId").equals(title.id).toArray()
    for (const row of [...progress, ...events]) if (row) used.add(row.chapterId)
    const theirs = await rowsOfOthers(
        title.id,
        unlisted.map(row => row.id)
    )
    const [stay, go] = [[], []] as [ChapterRecord[], ChapterRecord[]]
    for (const row of unlisted) if (!theirs.has(row.id)) (used.has(row.id) || isRead(row) ? stay : go).push(row)
    await trackTitles(
        [title.id],
        async () => {
            await db.chapters.bulkDelete(go.map(row => row.id))
            await db.historyEvents.bulkDelete(readingsHeldTwice(events, moves, [...old, ...listed]))
            await moveChapterRows(title.id, moves)
        },
        CHAPTER_STORES
    )
    return stay
}

// The readings to drop when rows move onto others (`moves`). Up to version 0.35.3 a reading was known by its chapter
// alone, so a library took it once more from a copy that names the chapter of the site the title had moved to. Readings
// of one moment that end up at one chapter are the same one, but only across sites: two chapters of one site were two.
function readingsHeldTwice(
    events: readonly HistoryEvent[],
    moves: ReadonlyMap<string, ChapterRecord>,
    rows: readonly ChapterRecord[]
): number[] {
    const siteOf = new Map(rows.map(row => [row.id, row.sourceId]))
    const counts = new Map<string, number>()
    return events.flatMap(({ id, chapterId, type, occurredAt }) => {
        const reading = `${type}|${occurredAt}|${moves.get(chapterId)?.id ?? chapterId}`
        const onSite = `${siteOf.get(chapterId)}|${reading}`
        const count = (counts.get(onSite) ?? 0) + 1
        counts.set(onSite, count)
        if (count <= (counts.get(reading) ?? 0)) return id!
        counts.set(reading, count)
        return []
    })
}

// Puts a site's list in the place of `old`, rows of the title that go because its site changes. What was read of them
// goes to the chapter of the same number, so it still says which chapter it was, there and after a change back. One the
// new list lacks stays: without its row nothing would say its number to the next list. Must run inside a transaction
// over CHAPTER_TABLES.
export async function replaceList(
    title: LibraryManga,
    old: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const rows = await filedUnder(title.id, listed)
    const ids = new Set(rows.map(row => row.id))
    const gone = old.filter(row => !ids.has(row.id))
    await trackTitles(
        [title.id],
        async () => {
            await db.chapters.bulkPut(rows)
            await foldRowsOnto(
                title,
                gone,
                rows.filter(row => row.mangaId === title.id)
            )
        },
        ["chapters"]
    )
}

// Linking a title to another site by hand leaves the rows of its old one. They go as with Change source. Must run
// inside a transaction over CHAPTER_TABLES.
async function dropOldSiteRows(
    title: LibraryManga,
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    await foldRowsOnto(
        title,
        stored.filter(row => isOnAnotherSite(title, row)),
        listed,
        row => row.id === title.lastReadChapterId || row.sortKey <= (title.lastReadChapterNumber ?? -1)
    )
}

// The listed chapters a title holds already: parts of one it has under the whole number, and one that was opened at an
// address that says no number.
export function partsFiledWhole(stored: readonly ChapterRecord[], listed: readonly ChapterRecord[]): ChapterRecord[] {
    const held = new Set(stored.map(partsAmong(listed)))
    const unnumbered = new Set(stored.flatMap(row => (isNumberedChapter(row.sortKey) ? [] : [chapterPage(row.url)])))
    return listed.filter(
        chapter => held.has(chapter) || (isNumberedChapter(chapter.sortKey) && unnumbered.has(chapterPage(chapter.url)))
    )
}

// The rows a title has of a chapter under a number that is not its own (see partsFiledWhole).
function rowsRenumberedTo(
    chapter: Pick<ChapterRecord, "id" | "url" | "sortKey">,
    stored: readonly ChapterRecord[]
): ChapterRecord[] {
    if (!isNumberedChapter(chapter.sortKey)) return []
    const [isPart, page] = [partsAmong([chapter]), chapterPage(chapter.url)]
    return stored.filter(row => isPart(row) || (!isNumberedChapter(row.sortKey) && chapterPage(row.url) === page))
}

// The rows that are surely the chapter just opened: those at its page, and one of it that was filed under the whole
// number. A row with its number at another address can be one part of it, which only the list of the series tells.
export function rowsAtChapter(stored: readonly ChapterRecord[], chapter: ChapterRecord): ChapterRecord[] {
    const [isPart, page] = [partsAmong([chapter]), chapterPage(chapter.url, { atAnyPage: true })]
    return stored.filter(row => isPart(row) || chapterPage(row.url, { atAnyPage: true }) === page)
}

// The parts of a chapter an address names (see partNumbersIn) and the half chapter a page file is named after, which
// an older release read as the whole number too ("chapter-12-5.html" as 12). The day of a date is no half chapter.
const HALF_IN_FILE = /(?<![\d.]|\d[-_])(\d+)[-_](\d\d?)\.[a-z]{3,5}(?=\/?(?:$|[?#]))/gi

function halvesInFiles(address: string, whole: number): string[] {
    return [...address.matchAll(HALF_IN_FILE)].flatMap(([, number, half]) =>
        Number(number) === whole ? `${whole}.${half}` : []
    )
}

function partsNamedIn(address: string, whole: number): number[] {
    return [...partNumbersIn(address, whole), ...halvesInFiles(address, whole).map(Number)]
}

// What an address says of the place its link stood in or of how a chapter is shown, never of the chapter: "?ref=latest",
// "?from=chapter-3", "?style=paged", "#comments".
const LINK_PLACE = new RegExp(
    String.raw`(?<=[?&])(?:(?:ref|referrer|from)=(?:${CHAPTER_WORDS})[-_]?\d[^&#]*|(?:ref|referrer|from|style|view|mode|layout)=[^&#\d]*(?=[&#]|$))|#[a-z_-]+$`,
    "gi"
)

const isPartNamedIn = (address: string, whole: number, part: number) =>
    partsNamedIn(address, whole).includes(part) || misreadFrom(address, part, whole) === "title"

// Finds the listed part or half a row is that was filed under the whole number of its chapter: one of a chapter published
// in parts ("chapter-5-part-2" once read as 5), or a half whose site was not known yet to end every address in the same
// words ("chapter-12-5-vf").
export function partsAmong<T extends Pick<ChapterRecord, "url" | "sortKey">>(
    listed: readonly T[]
): (row: Pick<ChapterRecord, "url" | "sortKey">) => T | undefined {
    const placeOf = (url: string) => url.replace(LINK_PLACE, "").replace(/^[^?#]*/, path => pathToChapter(path))
    const keyOf = (place: string, whole: number) => {
        const address = chapterAddressKey(place)
        return address && `${whole} ${address}`
    }
    const parts = new Map<string, T>()
    for (const chapter of listed) {
        const [part, whole] = [chapter.sortKey, Math.trunc(chapter.sortKey)]
        if (part === whole) continue
        const place = placeOf(chapter.url)
        const key = keyOf(place, whole)
        if (key && !parts.has(key) && isPartNamedIn(place, whole, part)) parts.set(key, chapter)
    }
    return ({ url, sortKey }) => {
        const key = parts.size > 0 && keyOf(placeOf(url), sortKey)
        // Also opened at a later page: "/chapter/12-5-the-extra/3".
        return key ? (parts.get(key) ?? parts.get(key.replace(/\/\d{1,3}$/, ""))) : undefined
    }
}

// Rows an older release filed for this same address under a number it misread (see misreadFrom), moved onto the row
// just visited with their progress and history. Only the very same page counts, and only a number that came from
// misreading its address: any other number for the address can be the page's own word. `readBySource`: the source's own
// pattern read the new number, the one that made the old one. A number read from the path alone moves only dates,
// which nothing reads as decimals any more; for a titled address the source may still disagree with the path, and
// the row would move back and forth. The title keeps its read number: 6.2024 still means chapter 6 was read and not
// 7, the next chapter read replaces it, and lowering it would need a progress reset, which can undo a further read
// another device has not sent yet. The latest goes with its chapter (see followLatest). A real half chapter (see
// realHalfOf) stays, also when the whole one only turned up after the visit was saved, and so does a titled address
// beside another decimal of the chapter, as either can be the real one. Returns the row the visit belongs to. Must run
// inside a transaction over CHAPTER_TABLES.
export async function foldMisreadRows(
    manga: { id: string },
    stored: readonly ChapterRecord[],
    visited: Pick<ChapterRecord, "id" | "url" | "sortKey">,
    { readBySource }: { readBySource: boolean }
): Promise<string> {
    const half = realHalfOf(visited.url, visited.sortKey, stored)
    if (half) return half.id
    const page = chapterPage(visited.url)
    if (page === undefined) return visited.id
    const isOtherDecimal = (other: ChapterRecord, sortKey: number) =>
        Math.trunc(other.sortKey) === visited.sortKey &&
        other.sortKey !== sortKey &&
        !partNumbersIn(other.url, visited.sortKey).includes(other.sortKey) &&
        isOtherPageOfSite(other.url, visited.url)
    const misreads = stored.filter(row => {
        if (row.id === visited.id || chapterPage(row.url) !== page) return false
        const misread = misreadFrom(row.url, row.sortKey, visited.sortKey)
        if (misread === "title" && stored.some(other => isOtherDecimal(other, row.sortKey))) return false
        return misread === "date" || (misread !== undefined && readBySource)
    })
    if (misreads.length === 0) return visited.id
    const moves = new Map(misreads.map(row => [row.id, visited]))
    await trackTitles([manga.id], () => moveChapterRows(manga.id, moves), CHAPTER_STORES)
    return visited.id
}

// The same for every chapter a list has: a row filed for it under a misread number is that chapter, not another one
// beside it, and so is a second row whose id only differs in the zeros of the number. A number that opens a title is only
// misread here when the list has another chapter with it: the list has the row's own number otherwise (see
// underTheirHalves). A chapter whose number the site put right goes along (see correctedIn). Runs before the list is
// stored, as that other chapter can have the row's id.
export async function foldMisreadList(
    title: ReadTitle,
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const [listedAt, isCorrected, ids] = [listedAtPage(listed), correctedIn(listed), idsIn(listed)]
    await moveOntoListed(title, stored, row => {
        const chapter = listedAt(row)
        if (!chapter) return undefined
        return isMisread(row, chapter) || ids.get(row.sortKey) === chapter || isCorrected(row, chapter)
            ? chapter
            : undefined
    })
}

// So many chapters of a list show that every address of the site holds an id.
const MIN_IDS = 3

const numberInAddressOf = ({ url }: Pick<ChapterRecord, "url">) =>
    URL.canParse(url) ? chapterNumberInAddress(new URL(url)) : undefined

// Whether the site's own list shows that the numbers in its addresses are ids, also the short ones a chapter can have.
const hasIdsForNumbers = (listed: readonly ChapterRecord[]) =>
    areChapterIds(listed.map(row => ({ inAddress: numberInAddressOf(row), chapter: row.sortKey })))

// The chapter an address is of by the list stored for its title, when the number in it is an id by that list: the row the
// list has at that page, or none yet. Undefined when the number can be the chapter's own, or an older release filed the
// chapter under it: the next list puts that row right with all that was read there.
export function chapterBehindId(
    url: string,
    stored: readonly ChapterRecord[]
): { row: ChapterRecord | undefined } | undefined {
    const inAddress = numberInAddressOf({ url }) ?? 0
    if (inAddress < SHORT_ID_MIN || inAddress >= ADDRESS_ID_MIN) return undefined
    const listed = stored.filter(row => !isVisitRow(row.id))
    if (!hasIdsForNumbers(listed)) return undefined
    const row = numberedRowAt(url, listed)
    return row || !numberedRowAt(url, stored) ? { row } : undefined
}

// The ids a site has in the addresses of its chapters where a version up to 0.35.3 read a chapter number, each with the
// chapter it is the id of: "/chapter/57004", which the site itself lists as chapter 116, is no chapter 57004. None when
// the list has a chapter that high, as the site counts that far then.
function idsIn(listed: readonly ChapterRecord[]): Map<number, ChapterRecord> {
    const ids = new Map<number, ChapterRecord | undefined>()
    for (const chapter of listed) {
        if (!isNumberedChapter(chapter.sortKey)) continue
        if (chapter.sortKey >= ADDRESS_ID_MIN) return new Map()
        // The id of the series is in the address of every chapter.
        for (const [id] of chapter.url.matchAll(/(?<!\d)[1-9]\d{4}(?!\d)/g))
            ids.set(Number(id), ids.has(Number(id)) && ids.get(Number(id)) !== chapter ? undefined : chapter)
    }
    if (hasIdsForNumbers(listed)) {
        const numbers = new Set(listed.map(chapter => chapter.sortKey))
        for (const chapter of listed) {
            const id = numberInAddressOf(chapter)
            if (id !== undefined && id < ADDRESS_ID_MIN && !numbers.has(id) && isNumberedChapter(chapter.sortKey))
                ids.set(id, chapter)
        }
    }
    return new Map([...ids].flatMap(([id, chapter]) => (chapter ? [[id, chapter] as const] : [])))
}

// Tells which rows are filed under such an id although the list has no chapter at it: opened or listed at that address.
// A number a chapter can have is one only by the site's own list (see areChapterIds).
function idRowsBeside(
    listed: readonly ChapterRecord[],
    ids: ReadonlyMap<number, ChapterRecord>
): (row: ChapterRecord) => boolean {
    const shortFrom = hasIdsForNumbers(listed) ? SHORT_ID_MIN : ADDRESS_ID_MIN
    const isBelow = (number: number) => listed.every(({ sortKey: n }) => n < number || !isNumberedChapter(n))
    return row => {
        const { sortKey, url } = row
        const isInAddress = sortKey < ADDRESS_ID_MIN ? numberInAddressOf(row) === sortKey : url.includes(`${sortKey}`)
        return sortKey >= shortFrom && ids.size >= MIN_IDS && !ids.has(sortKey) && isInAddress && isBelow(sortKey)
    }
}

export const isIdBeside = (row: ChapterRecord, listed: readonly ChapterRecord[]): boolean =>
    row.sortKey >= SHORT_ID_MIN && idRowsBeside(listed, idsIn(listed))(row)

// Puts a title right that was read up to such an id, or has one for its latest chapter. A site counts its ids up, so what
// its list has up to the latest one was out by then, and what it has beyond is new. An opened chapter says nothing of
// where the list ended: that latest becomes the end of this list and is no news, nor is what the next list has beyond the
// few chapters a page can show (`isPage`) or beyond a list that stops before the latest. It was read up to the chapter
// the id is of, or further on, as the read marks say. An id that a chapter could have for its number counts only where a
// row at that very page was filed under it: a number alone can be the reader's own. The account takes both numbers, but a
// reading on another device after this one stays: the read position is set back as of that reading, not as of now. Runs
// before the rows of the list are moved and stored. Must run inside a transaction over CHAPTER_TABLES.
export async function putIdsRight(
    title: LibraryManga,
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[],
    { isPage = false } = {}
): Promise<void> {
    const [ids, listedAt] = [idsIn(listed), listedAtPage(listed)]
    if (ids.size === 0) return
    const chapterOf = (id = -1) => {
        const chapter = ids.get(id)
        const isSure = id >= ADDRESS_ID_MIN || stored.some(row => row.sortKey === id && listedAt(row) === chapter)
        return isSure ? chapter : undefined
    }
    const isIdRow = idRowsBeside(listed, ids)
    const { latestChapterId, latestWas, lastReadAt = 0, progressResetAt = 0 } = title
    const { latestChapterNumber: shown = -1, lastReadChapterNumber: readTo = -1 } = title
    const upTo = (last: number) => latestNumberedChapter([...ids].flatMap(([id, row]) => (id <= last ? [row] : [])))
    const isUnlisted = (number: number) => stored.some(row => row.sortKey === number && isIdRow(row))
    const goesPast = [...ids.keys()].some(id => id > shown)
    const isOpened = latestChapterId !== undefined && isVisitRow(latestChapterId)
    // Not in the list: the site has taken it down since, or a page shows other chapters.
    const isGone = isUnlisted(shown) && (goesPast || !isPage)
    const known = chapterOf(shown) || isGone ? upTo(shown) : undefined
    const latest = known && isOpened ? latestNumberedChapter(listed) : known
    const patch: { [K in keyof LibraryManga]?: LibraryManga[K] | undefined } = {}
    if (latest) {
        Object.assign(patch, {
            latestChapterId: latest.id,
            latestChapterNumber: latest.sortKey,
            latestResetAt: resetAfter(title.latestResetAt),
            ...((isPage && isOpened) || (isGone && !goesPast) ? { listBaselinePending: true } : {})
        })
    }
    if (latest || chapterOf(latestWas?.number)) patch.latestWas = undefined
    const [read, isReadGone] = [chapterOf(readTo), isUnlisted(readTo)]
    // Another device can have put the position right as of the reading it knew of, without a chapter read here since. What
    // was read before the reader set the position back does not count: no such mark is later (see endMarksBefore).
    if (read || isReadGone || progressResetAt > 0) {
        const marks = await db.progress.bulkGet(stored.map(row => row.id))
        // The list can show an id too short to tell by itself: it is higher than the number of its chapter.
        const atPage = (row: ChapterRecord) => {
            const chapter = numberInAddressOf(row) === row.sortKey ? listedAt(row) : undefined
            return chapter && chapter.sortKey < row.sortKey ? chapter : undefined
        }
        const done = stored.flatMap((row, at) => {
            const isRead = marks[at]?.completed && marks[at].updatedAt >= progressResetAt
            const chapter = chapterOf(row.sortKey) ?? atPage(row) ?? row
            return isRead && chapter.sortKey < ADDRESS_ID_MIN && !isIdRow(chapter) ? [chapter] : []
        })
        // Of a chapter that is not listed only a later one that was read says where the title stands.
        const before = isReadGone ? (upTo(readTo)?.sortKey ?? Infinity) : readTo
        const later = new Set([...ids].flatMap(([id, { sortKey }]) => (id > readTo ? [sortKey] : [])))
        const isFurther = ({ sortKey }: ChapterRecord) => sortKey > before && (!isReadGone || later.has(sortKey))
        const to = latestNumberedChapter(read ? [read, ...done] : done.filter(isFurther))
        if (to) {
            Object.assign(patch, {
                ...readUpTo(to),
                ...(read || isReadGone ? { progressResetAt: Math.max(lastReadAt, progressResetAt) + 1 } : {})
            })
        }
    }
    if (Object.keys(patch).length === 0) return
    await trackTitles([title.id], () => db.manga.update(title.id, { ...patch, updatedAt: Date.now() } as never))
}
// The same with the rows filed under such ids, for the list of an adapter: of its titles nothing else is put right (see
// foldMisreadList).
export async function foldIdRows(title: LibraryManga, listed: readonly ChapterRecord[]): Promise<void> {
    const [listedAt, ids] = [listedAtPage(listed), idsIn(listed)]
    if (ids.size === 0) return
    const stored = await chaptersOf(title.id)
    await putIdsRight(title, stored, listed)
    await moveOntoListed(title, stored, row => {
        const chapter = listedAt(row)
        return chapter && ids.get(row.sortKey) === chapter ? chapter : undefined
    })
}

// The one written the same first: a list can have two chapters at one page, as "?lang=en" and "?lang=fr".
export function listedAtPage(listed: readonly ChapterRecord[]): (row: ChapterRecord) => ChapterRecord | undefined {
    const byUrl = new Map(listed.map(chapter => [chapter.url, chapter]))
    const byPage = new Map(listed.map(chapter => [chapterPage(chapter.url), chapter]))
    return ({ url }) => byUrl.get(url) ?? (URL.canParse(url) ? byPage.get(chapterPage(url)) : undefined)
}

const isMisread = (row: ChapterRecord, chapter: ChapterRecord) =>
    oneSpelling(chapter) === oneSpelling(row) || misreadFrom(row.url, row.sortKey, chapter.sortKey) !== undefined

// Whether the site's own list puts the number of a chapter right: it has the same page under another number and no other
// chapter under the old one. The address of the page must not say the old number, as it is right then.
function correctedIn(listed: readonly ChapterRecord[]): (row: ChapterRecord, chapter: ChapterRecord) => boolean {
    const numbers = new Set(listed.map(chapter => chapter.sortKey))
    return ({ url, sortKey }, chapter) =>
        isNumberedChapter(sortKey) &&
        isNumberedChapter(chapter.sortKey) &&
        !numbers.has(sortKey) &&
        Math.trunc(chapterNumberInAddress(new URL(url)) ?? -1) !== Math.trunc(sortKey)
}

// All at once, as the listed chapter a row moves onto can have the id of another row that moves.
async function moveOntoListed(
    title: ReadTitle,
    stored: readonly ChapterRecord[],
    listedAs: (row: ChapterRecord) => ChapterRecord | undefined
): Promise<void> {
    const moves = new Map(
        stored.flatMap(row => {
            const next = listedAs(row)
            return next && next.id !== row.id ? [[row, next] as const] : []
        })
    )
    if (moves.size === 0) return
    await trackTitles(
        [title.id],
        async () => {
            // The new row has to exist before the pointers move onto it.
            await db.chapters.bulkPut([...new Set(moves.values())])
            await moveReadRows(title, moves)
        },
        CHAPTER_STORES
    )
}

// Whether a row filed under the whole number is one part of that chapter while the address opened is the whole chapter:
// taken for it, the row would move to the part later and take the visit along. Both addresses can name a part in the
// name of the series, so the row's has to name one more, and that of the whole chapter can name a part behind its path
// ("?from=chapter-5-part-2"), so the paths alone can show it too.
function isPartOnlyOf(row: { url: string; sortKey: number }, url: string): boolean {
    const names = (address: string) => partsNamedIn(address, row.sortKey).length
    const path = (address: string) => address.split(/[?#]/)[0]!
    return names(row.url) > names(url) || names(path(row.url)) > names(path(url))
}

// Before a visit is written, every half chapter filed under its whole number moves to a row of its own with its reading,
// as it would be read had it been opened now. An older release filed it there ("chapter-12-5.html" as 12, told apart
// from the whole one when that is opened), or a visit did before the addresses of two others showed that it is a half
// ("chapter-12-5-vf", see halvesByEnding). So does part 10 of a chapter filed as part 1. Must run inside a transaction
// over CHAPTER_TABLES.
async function setHalvesApart(visited: ChapterRecord, held: readonly ChapterRecord[]): Promise<void> {
    const halfOf = halvesByEnding([...held.map(row => row.url), visited.url])
    const halfIn = ({ id, url, sortKey }: ChapterRecord) => {
        const whole = Math.trunc(sortKey)
        const half = halfOf(url, whole)
        if (whole !== sortKey) {
            const isWhole = half === undefined && isWholeBesidePart({ url, sortKey }, visited, held)
            return isWhole ? String(whole) : partText(url, sortKey, half)
        }
        // A site can list a second upload in a file ("chapter-12-2.html") as 12, so only a visit's own row is a half.
        const isOwnRow = id === visited.id && sortKey === visited.sortKey
        return isOwnRow && isPartOnlyOf({ url, sortKey }, visited.url) ? chapterTextInPath(url) : half
    }
    const ids = new Set(held.map(row => row.id))
    const others = new Map<number, ChapterRecord[]>()
    for (const row of held) others.set(row.sortKey, [...(others.get(row.sortKey) ?? []), row])
    const added = new Map<string, ChapterRecord>()
    const moves = new Map<ChapterRecord, ChapterRecord>()
    for (const row of held) {
        const [own, half] = [String(row.sortKey), URL.canParse(row.url) ? halfIn(row) : undefined]
        const sortKey = Number(half)
        if (!half || half === own || !row.id.endsWith(own)) continue
        const isPart = !Number.isInteger(sortKey)
        if (isPart && !isPartNamedIn(row.url, Math.trunc(sortKey), sortKey)) continue
        const isSame = (other: ChapterRecord) =>
            other !== row && !isOtherPart(other, row.url) && !isPartOnlyOf(other, row.url)
        const id = row.id.slice(0, -own.length) + half
        const title = row.title.replace(new RegExp(`^(Ch\\.|Chapter )${own}(?![\\d.])`), `$1${half}`)
        const same = others.get(sortKey)?.find(isSame) ?? added.get(half)
        if (!same && ids.has(id)) continue
        const next = same ?? { ...row, id, title, sortKey }
        moves.set(row, next)
        added.set(half, next)
    }
    const title = moves.size > 0 && (await db.manga.get(visited.mangaId))
    if (!title) return
    await trackTitles(
        [title.id],
        async () => {
            await db.chapters.bulkPut([...added.values()])
            await moveReadRows(title, moves)
        },
        CHAPTER_STORES
    )
}

// Whether a row filed as a part is the whole chapter, whose title starts with that number ("chapter-14-2-years-later" as
// 14.2): the site names the part that is opened by the word ("chapter-14-part-1"), and would name this one so too.
function isWholeBesidePart(
    row: { url: string; sortKey: number },
    opened: { url: string; sortKey: number },
    rows: readonly ChapterRecord[]
): boolean {
    const whole = Math.trunc(row.sortKey)
    return (
        partNumbersIn(opened.url, whole).includes(opened.sortKey) &&
        misreadFrom(row.url, row.sortKey, whole) === "title" &&
        !realHalfOf(row.url, whole, rows)
    )
}

// A half or part as its address writes it, as part 10 of chapter 13 is "13.10" and part 1 "13.1", both 13.1 as a number.
function partText(address: string, part: number, text = chapterTextInPath(address)): string {
    return !Number.isInteger(part) && Number(text) === part ? text!.replace(/^0+(?=\d)/, "") : String(part)
}

// Whether the two addresses side by side show that the row is one part of a chapter and the address another part of it
// or the whole ("chapter-13-10-the-gate" and "chapter-13-1-the-gate", both 13.1 as numbers).
function isOtherPart({ url: own, sortKey }: ChapterRecord, url: string): boolean {
    const [halfOf, whole] = [halvesByEnding([own, url]), Math.trunc(sortKey)]
    const part = halfOf(own, whole)
    return part !== undefined ? part !== halfOf(url, whole) : partText(own, sortKey) !== partText(url, sortKey)
}

// Move each chapter row's progress, history, bookmarked pages, download, the title's read pointer and its latest (see
// followLatest) onto another row, then delete the old one. Moves can chain (A to B while B moves to C), so all that is
// keyed by a moving row is read before anything changes, and a row that another move lands on is kept. What another title
// of the library has on a row stays its own (see otherTitles): the row stays then, and none moves onto a chapter that
// holds its read mark. Must run inside a transaction over CHAPTER_TABLES.
async function moveChapterRows(
    mangaId: string,
    wanted: ReadonlyMap<string, Pick<ChapterRecord, "id" | "url" | "sortKey">>
): Promise<void> {
    if (wanted.size === 0) return
    const progressOf = async (ids: string[]) =>
        new Map((await db.progress.bulkGet(ids)).flatMap(row => (row ? [[row.chapterId, row]] : [])))
    const there = await progressOf([...new Set([...wanted.values()].map(row => row.id))])
    const theirs = await otherTitles(mangaId, [...there.values()])
    const moves = new Map([...wanted].filter(([, { id }]) => !theirs.has(there.get(id)?.mangaId ?? mangaId)))
    const [fromIds, targets] = [[...moves.keys()], new Set([...moves.values()].map(row => row.id))]
    const [title, held] = [await db.manga.get(mangaId), await chaptersOf(mangaId)]
    const carried = await progressOf(fromIds)
    const events = await db.historyEvents
        .where("chapterId")
        .anyOf([...fromIds, ...targets])
        .sortBy("occurredAt")
    const marks = await db.pageBookmarks.where("chapterId").anyOf(fromIds).toArray()
    const saved = await db.downloads.where("chapterId").anyOf(fromIds).toArray()
    const onRows = [...carried.values(), ...events.filter(event => moves.has(event.chapterId)), ...marks, ...saved]
    const others = await otherTitles(mangaId, [...onRows, ...events])
    const isOwn = (row: { mangaId: string }) => !others.has(row.mangaId)
    for (const [id, mark] of carried) if (!isOwn(mark)) carried.delete(id)
    await db.progress.bulkDelete([...carried.keys()])
    const kept = await rowsOfOthers(mangaId, fromIds)
    // A chapter that another title has read goes to that one.
    for (const row of onRows) {
        const { chapterId: id, mangaId } = row
        if (isOwn(row) || kept.has(id)) continue
        await trackKeys("chapters", [id], () => db.chapters.update(id, { mangaId }))
        kept.add(id)
    }
    await db.chapters.bulkDelete(fromIds.filter(id => !targets.has(id) && !kept.has(id)))
    const landed = await progressOf(carried.size > 0 ? [...targets] : [])
    for (const [fromId, { id: toId }] of moves) {
        const progress = carried.get(fromId)
        if (progress) {
            const onTarget = landed.get(toId)
            const newer = onTarget && onTarget.updatedAt > progress.updatedAt ? onTarget : progress
            // The newest row sets the timestamp, but the resume position is the furthest page either reached,
            // and a chapter once completed stays completed.
            landed.set(toId, {
                ...newer,
                chapterId: toId,
                mangaId,
                pageIndex: Math.max(progress.pageIndex, onTarget?.pageIndex ?? 0),
                pageCount: Math.max(progress.pageCount, onTarget?.pageCount ?? 0),
                completed: progress.completed || onTarget?.completed === true
            })
        }
    }
    await db.progress.bulkPut([...landed.values()])
    // A chapter that was read and is then opened again under its other row was read once. An earlier reading stays beside
    // the one the row has, as an imported file can bring one.
    const known = new Set<string>()
    const again: number[] = []
    const moved: HistoryEvent[] = []
    for (const event of events.filter(isOwn)) {
        const toId = moves.get(event.chapterId)?.id
        if (toId === undefined) known.add(`${event.type} ${event.chapterId}`)
        else if (known.has(`${event.type} ${toId}`)) again.push(event.id!)
        else moved.push({ ...event, chapterId: toId })
    }
    await db.historyEvents.bulkDelete(again)
    await db.historyEvents.bulkPut(moved)
    const ownMarks = marks.filter(isOwn)
    await db.pageBookmarks.bulkDelete(ownMarks.map(mark => mark.id))
    await db.pageBookmarks.bulkPut(
        ownMarks.map(mark => {
            const chapterId = moves.get(mark.chapterId)!.id
            return { ...mark, id: `${chapterId}:${mark.pageIndex}`, chapterId }
        })
    )
    const ownCopies = saved.filter(isOwn)
    await db.downloads.bulkDelete(ownCopies.map(copy => copy.chapterId))
    await db.downloads.bulkPut(ownCopies.map(copy => ({ ...copy, chapterId: moves.get(copy.chapterId)!.id })))
    const readTo = title?.lastReadChapterId !== undefined && moves.get(title.lastReadChapterId)
    const patch = {
        ...(readTo ? { lastReadChapterId: readTo.id } : {}),
        ...(title ? followLatest(title, moves, held) : {})
    }
    if (Object.keys(patch).length > 0) await db.manga.update(mangaId, patch)
}

// Rows a list now numbers better, moved onto the list's row for the same address with their progress, history
// and the title's pointers:
// - a row an older chapter-number reading filed under the wrong number: same address, same label, another
//   number now (a "Vol.4 - Chapter 26.2" entry once stored as chapter 4). The page relabelled nothing.
// - a row saved with no number (a visit to an address that holds only the site's chapter id), which the
//   list's label now numbers. A read visit then moves the read chapter forward to it.
// - a part of a chapter filed under the whole number (see partsAmong), also where the address was written another
//   way (a trailing slash, a tracking parameter), which takes the read position along when it was that whole number.
// - a chapter whose number the site put right, when this is the site's own list and numbers chapters as visits do (see
//   correctedIn).
// A numbered link that a page relabels keeps its first row (see recordObservedChapters). Must run inside a transaction
// over CHAPTER_TABLES.
export async function dropRenumberedRows(
    title: ReadTitle,
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[],
    isSiteList: boolean | undefined = false
): Promise<void> {
    const listedByUrl = new Map(listed.map(chapter => [chapter.url, chapter]))
    const [listedAt, partOf, isCorrected] = [listedAtPage(listed), partsAmong(listed), correctedIn(listed)]
    const ids = idsIn(listed)
    await moveOntoListed(title, stored, row => {
        const atPage = listedAt(row)
        if (atPage && ids.get(row.sortKey) === atPage) return atPage
        const isNumbered = isNumberedChapter(row.sortKey)
        const part = partOf(row)
        const next = listedByUrl.get(row.url) ?? part ?? (isNumbered ? undefined : atPage)
        const isRenumbered =
            next &&
            !isVisitRow(row.id) &&
            next.sortKey !== row.sortKey &&
            (next.title === row.title || !isNumbered || next.sortKey === part?.sortKey)
        if (isRenumbered) return next
        return atPage && (isMisread(row, atPage) || (isSiteList && isCorrected(row, atPage))) ? atPage : undefined
    })
}

// The series a title is on: its series address as the source reads it, else the id stored with it, else what its
// latest link names. A later one only speaks when the earlier ones are silent: an old latest link can name another
// series. An older row can be stored under the folder its site keeps every series in, which names none.
export function seriesOf(title: LibraryManga, { seriesIdOf }: SeriesMatchers): string | undefined {
    const addressed = title.mangaUrl ? seriesIdOf?.(title.mangaUrl) : undefined
    if (addressed) return addressed
    const linked = (title.sourceUrl && seriesIdOf?.(title.sourceUrl)) || undefined
    const id = title.sourceMangaId
    const isFolder =
        id !== undefined &&
        (isBefore(id, undefined, title.mangaUrl ?? title.sourceUrl) ||
            (linked !== undefined && isBefore(id, linked, title.sourceUrl)))
    return (isFolder ? undefined : id) || linked
}

// Whether a row says how far the title was read in the series it is on now. A chapter of another site or series can be
// counted another way, and so can a number the reader typed or put right since, which no row stands for.
export function isReadOnSeries(title: LibraryManga, row: ChapterRecord, matchers: SeriesMatchers = {}): boolean {
    const { seriesIdOf, normalizeSlug = (id: string) => id } = matchers
    const own = seriesOf(title, matchers)
    const there = seriesIdOf?.(row.url)
    return (
        isNumberedChapter(row.sortKey) &&
        row.sortKey <= (title.lastReadChapterNumber ?? Infinity) &&
        !isOnAnotherSite(title, row) &&
        (!own || !there || normalizeSlug(own) === normalizeSlug(there))
    )
}

// Whether a segment of the address comes before another one, or before its last.
function isBefore(segment: string, next: string | undefined, address: string | undefined): boolean {
    if (!address || !URL.canParse(address)) return false
    const segments = new URL(address).pathname.split("/").filter(Boolean)
    const at = segments.indexOf(segment)
    return at >= 0 && at < (next === undefined ? segments.length - 1 : segments.indexOf(next))
}

// Whether a title of no known series may be on this one. An id that was taken for a folder can be the series itself, on
// an address the source does not read, so the address has to name the series the visit is on, however it is written.
function mayBeOn(title: LibraryManga, seriesId: string | undefined, { normalizeSlug }: SeriesMatchers): boolean {
    if (seriesId === undefined || title.sourceMangaId === undefined) return true
    const plain = (slug: string) => {
        const decoded = decodeSegment(slug)
        return (normalizeSlug?.(decoded) ?? decoded).toLocaleLowerCase("en")
    }
    const visited = plain(seriesId)
    return [title.mangaUrl, title.sourceUrl].some(address => {
        if (!address || !URL.canParse(address)) return false
        const url = new URL(address)
        return [...url.pathname.split("/"), deriveSlug(url) ?? ""].some(slug => plain(slug) === visited)
    })
}

function decodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment)
    } catch {
        return segment
    }
}

// The series the path alone suggests. On a source that reads series from its addresses, a path segment that is only a
// number or an opaque id is the chapter's own; one cut from "86-chapter-11" names the series.
function guessedSeriesOf(url: string, { seriesIdOf }: SeriesMatchers): string | undefined {
    const { pathname } = new URL(url)
    const slug = deriveSlug(new URL(url))
    if (slug === null) return undefined
    const isChapterId = (/^\d+$/.test(slug) || OPAQUE_ID.test(slug)) && pathname.split("/").includes(slug)
    return seriesIdOf && isChapterId ? undefined : slug
}

// The library title of this source a chapter address belongs to, when the address may carry a different
// series slug than the one the title was added under (a site that moves its series to a new address keeps
// the title's own id on the old slug). In order: the one title whose chapter list already holds this exact
// address, a title on the same series, then one whose series normalizes the same (for a site that rotates a hash
// in its slugs). Which series an address or a title is on is the source's word wherever it has one. The guess from
// the path speaks for an address the source reads no series from, and for a title it knows no series of.
export async function findSameSourceTitle(
    input: {
        sourceId: string
        url: string
        // The series the caller already resolved the address to.
        seriesId?: string
        // The titles of the source, when the caller has read them for several lookups.
        titles?: LibraryManga[] | undefined
    } & SeriesMatchers
): Promise<LibraryManga | undefined> {
    const url = chapterUrlWithoutPage(input.url)
    const known = input.seriesId ?? input.seriesIdOf?.(url)
    const seriesId = known ?? guessedSeriesOf(url, input)
    const listing = await db.chapters
        .where("url")
        .anyOf([...new Set([url, input.url])])
        .toArray()
    const listed = new Map(
        (await db.manga.bulkGet(listing.map(chapter => chapter.mangaId))).flatMap((title, i) => {
            if (title?.sourceId !== input.sourceId || listing[i]!.sourceId !== input.sourceId) return []
            return [[title.id, title]]
        })
    )
    if (listed.size === 1) return [...listed.values()][0]
    const sameSource = input.titles ?? (await db.manga.where("sourceId").equals(input.sourceId).toArray())
    const on = (address: string | undefined) => (address ? input.seriesIdOf?.(address) : undefined)
    const knowsSeries = known !== undefined || input.seriesIdOf !== undefined
    const guessed = knowsSeries
        ? sameSource.filter(m => seriesOf(m, input) === undefined && mayBeOn(m, known, input))
        : sameSource
    const match =
        (seriesId === undefined
            ? undefined
            : (sameSource.find(m => on(m.mangaUrl) === seriesId) ??
              sameSource.find(m => m.sourceMangaId === seriesId) ??
              sameSource.find(m => on(m.sourceUrl) === seriesId))) ??
        guessed.find(m => m.mangaUrl && sameHostSlug(m.mangaUrl, url)) ??
        guessed.find(m => m.sourceUrl && sameHostSlug(m.sourceUrl, url))
    if (match || !input.normalizeSlug || seriesId === undefined) return match
    const normalize = input.normalizeSlug
    const base = normalize(seriesId)
    const alike = sameSource.filter(m => {
        const own = knowsSeries ? seriesOf(m, input) : undefined
        if (own !== undefined) return normalize(own) === base
        const candidateUrl = m.mangaUrl ?? m.sourceUrl
        return candidateUrl ? normalizedSlugOf(candidateUrl, normalize) === base : false
    })
    // Two tracked titles that share a base slug are two series; the address alone cannot say which one moved.
    return alike.length === 1 ? alike[0] : undefined
}

export type SeriesAddress = { sourceMangaId: string; mangaUrl: string }

// The title a page of a source is read under. Every path asks here: the visit, the lists a page or the site gives, the
// panel and the background check, or they would write to two titles of one series. In order: the title that lives at the
// series, under any id, also one its site was detected with; the one named after it; the one that was read there before it
// moved; then the same without the hash some sites put behind a series.
export async function titleOnSite(input: {
    sourceId: string
    url: string
    mangaInfo?: SeriesAddress | undefined
    matchers?: SeriesMatchers | undefined
    titles?: LibraryManga[] | undefined
}): Promise<LibraryManga | undefined> {
    const { sourceId, url, mangaInfo, matchers = {}, titles } = input
    if (!mangaInfo)
        return (
            (await findSameSourceTitle({ sourceId, url, titles, ...matchers })) ?? (await titleCutShort(sourceId, url))
        )
    const seriesId = mangaInfo.sourceMangaId
    const livesHere = (title: LibraryManga | undefined) =>
        title?.sourceId === sourceId && [undefined, seriesId].includes(seriesOf(title, matchers))
    const own = await db.manga.get(placeAt(sourceId, seriesId))
    if (livesHere(own)) return own
    const near = await findSameSourceTitle({ sourceId, url, titles, seriesId, ...matchers })
    if (livesHere(near)) return near
    const detected = await detectedTitleOf(mangaInfo, matchers)
    if (detected?.sourceId.startsWith(DETECTED_SOURCE_PREFIX)) return detected
    return (
        own ??
        (await titleOnceAt(sourceId, mangaInfo)) ??
        near ??
        detected ??
        (await titleOnceAlike(sourceId, mangaInfo, matchers)) ??
        (await titleCutShort(sourceId, url))
    )
}

// The ids of titles added on a site, up to the series: by the source, and by the site as one that is not added.
function placesOnSite(sourceId: string, { mangaUrl }: SeriesAddress): string[] {
    const site = siteOf(sourceId)
    const detected = URL.canParse(mangaUrl) ? [detectedSourceIdFor(new URL(mangaUrl).hostname)] : []
    return [...new Set([site, DETECTED_SOURCE_PREFIX + site, ...detected])].map(id => placeAt(id, ""))
}

// The one title that was read at a series before it moved. Of two nothing says which one the reader means.
export async function titleOnceAt(sourceId: string, series: SeriesAddress): Promise<LibraryManga | undefined> {
    const places = placesOnSite(sourceId, series).map(site => site + series.sourceMangaId)
    const named = (await db.manga.bulkGet(places)).find(title => title && siteOf(title.sourceId) !== siteOf(sourceId))
    if (named) return named
    const read = await db.manga.where("formerIds").anyOf(places).distinct().toArray()
    return read.length === 1 ? read[0] : undefined
}

// The same for a series whose site has changed the hash behind its name since. On a site that is not added another hash
// is another series. Looks at ids only: a site can have thousands of titles.
async function titleOnceAlike(sourceId: string, series: SeriesAddress, { normalizeSlug }: SeriesMatchers) {
    if (sourceId.startsWith(DETECTED_SOURCE_PREFIX)) return undefined
    const plain = normalizeSlug ?? ((slug: string) => stripSlugHash(decodeSegment(slug)).toLowerCase())
    const base = plain(series.sourceMangaId)
    const ids = new Set<string>()
    for (const site of placesOnSite(sourceId, series)) {
        const isAlike = (place: string) => plain(place.slice(site.length)) === base
        for (const id of await db.manga.where("id").startsWith(site).primaryKeys()) if (isAlike(id)) ids.add(id)
        await db.manga
            .where("formerIds")
            .startsWith(site)
            .eachKey((place, { primaryKey }) => {
                if (isAlike(String(place))) ids.add(primaryKey)
            })
    }
    const left = (await db.manga.bulkGet([...ids])).filter(
        title => title && siteOf(title.sourceId) !== siteOf(sourceId)
    )
    return left.length === 1 ? left[0] : undefined
}

// The title of "The Last Chapter", which releases up to 0.35.3 filed under "the-last" on a site with its chapters at the
// root. Its latest link tells it from the title of a series with that name.
async function titleCutShort(sourceId: string, url: string): Promise<LibraryManga | undefined> {
    const address = new URL(url)
    const [short, slug] = [slugBeforeChapter(address), deriveSlug(address)]
    if (!short || short === slug || (await db.manga.get(`${sourceId}:manga:${slug}`))) return undefined
    const held = await db.manga.get(`${sourceId}:manga:${short}`)
    return held?.sourceUrl && sameHostSlug(held.sourceUrl, url) ? held : undefined
}

// The title an address the reader gave or visited belongs to, wherever that title is stored.
export async function titleAtAddress(input: Parameters<typeof titleOnSite>[0]): Promise<LibraryManga | undefined> {
    const onSite = await titleOnSite(input)
    const twin = (address: string) =>
        address.replace(/^(https?:\/\/)(www\.)?/, (_, scheme, www) => scheme + (www ? "" : "www."))
    // Its chapters need not be under it: "/the-series-chapter-5" goes with "/the-series". An added site knows its series.
    const isAdded = !input.sourceId.startsWith(DETECTED_SOURCE_PREFIX)
    const page = isAdded ? undefined : input.mangaInfo?.mangaUrl.replace(/\/$/, "")
    const isAt = (m: LibraryManga, address: string) => m.mangaUrl?.replace(/\/$/, "") === address
    // A title of the same name can be the series in another language, beside the one of this page.
    if (onSite && (!page || isAt(onSite, page) || isAt(onSite, twin(page)))) return onSite
    // Last, a full table scan for a title of any source whose series address this one starts with (a row
    // with a hostname as its source id is found only here). It scales with library size and this runs on
    // every navigation on tracked sites, so the indexed lookups above come first.
    const { url, matchers = {} } = input
    const series = input.mangaInfo?.sourceMangaId ?? matchers.seriesIdOf?.(url)
    // An older title can be stored under a folder of the site, which every series there starts with.
    const isOtherSeries = (m: LibraryManga) => {
        const own = m.sourceId === input.sourceId ? seriesOf(m, matchers) : undefined
        return series !== undefined && own !== undefined && own !== series
    }
    const all = await db.manga.toArray()
    const under = (address: string) =>
        all.find(
            m =>
                m.mangaUrl &&
                !isSiteWideUrl(m.mangaUrl) &&
                startsWithUrlPrefix(address, m.mangaUrl) &&
                !isOtherSeries(m)
        )
    // Then at the site's other address: a title synced from a device that added the site keeps the one it
    // was added from.
    const on = (address: string) => (isSiteWideUrl(address) ? undefined : all.find(m => isAt(m, address)))
    const atPage = page ? (on(page) ?? on(twin(page))) : undefined
    return onSite ? (atPage ?? onSite) : (under(url) ?? under(twin(url)) ?? atPage)
}

// The title a series was detected with before the source read this address (the www twin of an added site, or a chapter
// written another way). Reading goes on there, as a second title would start again without its rating, tags and history.
// Moving it under the source is left to the add and the sync (see promoteDetectedManga).
async function detectedTitleOf(series: SeriesAddress, { seriesIdOf }: SeriesMatchers) {
    if (!URL.canParse(series.mangaUrl)) return undefined
    const { hostname } = new URL(series.mangaUrl)
    const sourceId = detectedSourceIdFor(hostname)
    const held = await db.manga.get(`${sourceId}:manga:${series.sourceMangaId}`)
    // Moved to another site by the reader, which leaves only the id to know it by.
    if (!held || held.sourceId !== sourceId) return held
    // A detected title is named by the last part of its address only, which another folder of the site can share.
    if (held.mangaUrl && chapterAddressKey(held.mangaUrl) === chapterAddressKey(series.mangaUrl)) return held
    const rows = await chaptersOf(held.id)
    const isRead = rows.some(({ url }) => {
        if (!URL.canParse(url)) return false
        const address = new URL(url)
        address.hostname = hostname
        return seriesIdOf?.(address.toString()) === series.sourceMangaId
    })
    return isRead ? held : undefined
}

// Whether an earlier visit filed this address under the title, which is on another series by now. The address is from
// before the site moved the series, or was filed here by mistake, so it does not say where the title is today.
async function wasFiledEarlier(
    title: LibraryManga,
    url: string,
    seriesId: string,
    matchers: SeriesMatchers
): Promise<boolean> {
    const own = seriesOf(title, matchers)
    if (own === undefined || own === seriesId) return false
    const rows = await db.chapters.where("url").equals(url).toArray()
    return rows.some(row => row.mangaId === title.id && isVisitRow(row.id))
}

// Track a chapter the user is reading on the source site directly (used when the
// in-app reader can't load a site's images). Records progress + history by chapter
// number without scraping pages, matching an existing library title when possible.
//
// The whole body runs inside one transaction - an SW restart between the
// conditional manga/sourceLinks creation and the final chapter/progress writes used
// to be able to leave a manga record with no sourceLinks row (silently excluded from
// update-checks forever). saveProgress opens its own db.transaction over a strict
// subset of the table list below (same "rw" mode), so it joins this one instead of
// committing independently (Dexie's subset-join rule - see applyCleanupGroup's doc
// comment for the same pattern already proven elsewhere in this file). Every await
// in this function is IDB-only, so there's no network/non-Dexie work holding the
// transaction open.
export async function trackExternalChapter(input: {
    url: string
    sourceId: string
    // Every address the source is on, and which source ids are sites the extension reads (see isOnAnotherSite).
    domains?: readonly string[]
    isSource?: (sourceId: string) => boolean
    // The site has an adapter of its own, whose first list for a title made here is no news. An added site's never is.
    hasAdapter?: boolean
    // False is a visit that does not count as reading: the chapter is recorded and the reading position stays.
    completed?: boolean
    // When the source adapter can parse series-level info from the chapter URL, pass it
    // here so we use a stable, correct ID and series prefix URL instead of deriveSlug/deriveMangaUrl.
    // Important for sites like Webtoons where the path alone carries no per-title slug.
    mangaInfo?: SeriesAddress
    // How the source reads a series out of an address, so a chapter attaches to the title already following that
    // series instead of forking a duplicate, and never to another series of the site.
    matchers?: SeriesMatchers
    // When false, only mark read if the title already exists in the library; never create a
    // new entry. Used by the mark-read-on-visit path when auto-add is off, so browsing a source
    // still advances progress on titles you already track without adding everything you glance at.
    createIfMissing?: boolean
    // The same, asked in the write itself.
    mayCreate?: () => boolean
    // Stamps autoAddedAt on a title this call creates.
    autoAdded?: boolean
    // The chapter number the caller read from the page itself (link text, title), for sites whose URL
    // carries only an internal id. When given it replaces the URL parse, so a text-numbered source
    // records the right sortKey. A non-finite, negative or internal-id-sized value is ignored.
    number?: number
    // The source itself gave that number for this chapter, so it counts however far past the known ones it is.
    numberFromSource?: boolean
}): Promise<{
    tracked: boolean
    title: string
    chapterNumber: number | null
    mangaId: string
    created: boolean
    // The title was moved to another site, so this page's name, cover and list are not its own.
    onAnotherSite?: boolean
    // Why nothing was recorded: the title is not in the library and this call may not add it, or the address
    // names no series to file the chapter under.
    reason?: "not-kept" | "unnamed"
}> {
    const removed = await removedPlaces()
    const result = await db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
        const now = Date.now()
        const url = chapterUrlWithoutPage(input.url)
        const u = new URL(url)
        const parsedNumber = chapterNumberInAddress(u)
        // Such a number can be the site's own id of the chapter, which says nothing of how far the title was read: the
        // row stays without a number until the page or the site's list gives it one.
        const urlNumber = parsedNumber !== undefined && parsedNumber >= ADDRESS_ID_MIN ? undefined : parsedNumber
        const given = input.number
        let number =
            given !== undefined && Number.isFinite(given) && given >= 0 && given < ID_SIZED_CHAPTER_MIN
                ? given
                : urlNumber

        let manga = await titleAtAddress({ ...input, url })
        const slug = manga ? null : deriveSlug(u)
        // The title that has the id this address would be added under is this one, wherever it is read now, unless
        // the id is only the chapter's own number.
        const namesake =
            !manga && !input.mangaInfo && slug
                ? ((await db.manga.get(placeAt(input.sourceId, slug))) ??
                  (await titleOnceAt(input.sourceId, { sourceMangaId: slug, mangaUrl: url })))
                : undefined
        const isNamed = namesake === undefined || guessedSeriesOf(url, input.matchers ?? {}) !== undefined
        if (isNamed) manga ??= namesake

        const created = !manga
        const { sourceId, domains, isSource } = input
        const page = { sourceId, url, domains, isSource }
        const place = input.mangaInfo && placeAt(sourceId, input.mangaInfo.sourceMangaId)
        const base = input.matchers?.normalizeSlug ?? ((series: string) => series)
        const isNewHash =
            manga?.sourceId === sourceId &&
            base(manga.sourceMangaId ?? "") === base(input.mangaInfo?.sourceMangaId ?? "")
        // Also another series of the site it is on, which the reader took it away from.
        const otherSite =
            manga !== undefined &&
            (isOnAnotherSite(manga, page) || (place !== undefined && !isNewHash && hasLeft(manga, place)))
        // Nothing here says which title this is, so it cannot be said whether the library keeps it. A
        // placeholder would be named after the site, and every later chapter on that site would land on it.
        if (!manga && !input.mangaInfo && (!slug || !isNamed)) {
            return {
                tracked: false,
                title: "",
                chapterNumber: null,
                mangaId: "",
                created: false,
                reason: "unnamed" as const
            }
        }
        if (!manga && (input.createIfMissing === false || input.mayCreate?.() === false)) {
            // Mark-read-on-visit with auto-add off: the title isn't tracked, so record nothing.
            return {
                tracked: false,
                title: "",
                chapterNumber: null,
                mangaId: "",
                created: false,
                reason: "not-kept" as const
            }
        }
        if (!manga) {
            const own = input.mangaInfo?.sourceMangaId ?? ""
            // The source knows which folder of the address names the series. An id that is only a code does not.
            const isOwnName = /^\D+$|[-_]/.test(own) && u.pathname.includes(`/${own}/`)
            const title =
                sanitizePageText(humanizeSlug(isOwnName ? own : placeholderSlug(u, slug))) ||
                sanitizePageText(humanizeSlug(own)) ||
                own ||
                slug ||
                "Untitled"
            const mangaId = input.mangaInfo
                ? `${input.sourceId}:manga:${input.mangaInfo.sourceMangaId}`
                : `${input.sourceId}:manga:${slug}`
            const mangaUrl = input.mangaInfo?.mangaUrl ?? deriveMangaUrl(u, slug)
            manga = {
                id: mangaId,
                title,
                normalizedTitle: title.toLocaleLowerCase("en"),
                sourceId: input.sourceId,
                sourceUrl: url,
                mangaUrl,
                ...(input.mangaInfo ? { sourceMangaId: input.mangaInfo.sourceMangaId } : {}),
                authors: [],
                status: "unknown",
                addedAt: now,
                updatedAt: now,
                ...(input.autoAdded ? { autoAddedAt: now } : {}),
                ...(input.hasAdapter ? { listBaselinePending: true } : {})
            }
            const added = manga
            await trackTitles(
                [added.id],
                async () => {
                    await db.manga.put(added)
                    // Persist sourceMangaId on the link too - listMangaChapters (sources.ts)
                    // refuses to refresh a link without it ("The source link cannot be
                    // refreshed"), so an external-tracked title added while scraping was blocked
                    // could never pick up new chapters through the background update check.
                    await db.sourceLinks.put({
                        mangaId: added.id,
                        sourceId: input.sourceId,
                        url: mangaUrl,
                        ...(input.mangaInfo ? { sourceMangaId: input.mangaInfo.sourceMangaId } : {}),
                        title: added.title,
                        addedAt: now,
                        updatedAt: now
                    })
                    await removed.giveTo([added.id])
                },
                ["sourceLinks"]
            )
        } else if (
            !otherSite &&
            input.mangaInfo &&
            manga.sourceMangaId !== input.mangaInfo.sourceMangaId &&
            // Moved from the reading address of a site to the site, which says itself where the title is.
            (manga.sourceMangaId === undefined || manga.sourceId === sourceId || !isSource?.(manga.sourceId)) &&
            // A title that never left the series it is named after was pointed at another one by mistake.
            ((manga.id === place && !isNewHash) ||
                !(await wasFiledEarlier(manga, url, input.mangaInfo.sourceMangaId, input.matchers ?? {})))
        ) {
            // Backfill a corrected/rotated source id (and series URL) onto a matched record.
            // Two cases: (1) a legacy/fallback record that never stored a sourceMangaId, so the
            // genre/cover resolvers' fast-path can start working; (2) a slug ROTATION (Asura) -
            // the entry was matched by its stable base slug but the live slug moved, so update it
            // to the live slug/URL and the background update-check keeps fetching the right page.
            // The manga id is left unchanged so progress/history/bookmarks keyed to it survive.
            const sourceMangaId = input.mangaInfo.sourceMangaId
            const nextMangaUrl =
                input.mangaInfo.mangaUrl && input.mangaInfo.mangaUrl !== manga.mangaUrl
                    ? input.mangaInfo.mangaUrl
                    : undefined
            const matched = manga
            // A latest link to another series came with the id this corrects. The newest chapter's own address
            // replaces it when that one is on the corrected series.
            const seriesIdOf = (address: string | undefined) =>
                address ? input.matchers?.seriesIdOf?.(address) : undefined
            const linked = seriesIdOf(matched.sourceUrl)
            const newest = matched.latestChapterId ? await db.chapters.get(matched.latestChapterId) : undefined
            const latestUrl = seriesIdOf(newest?.url) === sourceMangaId ? newest!.url : url
            await trackTitles([matched.id], () =>
                db.manga.update(matched.id, {
                    sourceMangaId,
                    ...(nextMangaUrl ? { mangaUrl: nextMangaUrl } : {}),
                    ...(linked && base(linked) !== base(sourceMangaId) ? { sourceUrl: latestUrl } : {}),
                    updatedAt: now
                } as Partial<LibraryManga>)
            )
            manga.sourceMangaId = sourceMangaId
            const link = await db.sourceLinks.get(manga.id)
            // Version 0.35.3 could leave the link on another site than the row. That one has no new address.
            if (link && !isOnAnotherSite({ ...link, sourceUrl: link.url }, page)) {
                await trackKeys("sourceLinks", [link.mangaId], () =>
                    db.sourceLinks.put(
                        atNewAddress({ ...link, sourceMangaId, ...(nextMangaUrl ? { url: nextMangaUrl } : {}) })
                    )
                )
            }
        }

        // It is read here, so its pages here stay its own once it moves on.
        const formerIds = input.mangaInfo && formerIdsReadAt(manga, input.sourceId, input.matchers?.normalizeSlug)
        if (formerIds && manga.sourceMangaId === input.mangaInfo?.sourceMangaId) {
            const { id } = manga
            await trackTitles([id], () => db.manga.update(id, { formerIds }))
        }

        // A number read from the page's text is the page's word, not the site's list: one far past everything
        // the title knows is a series name ("Mob Psycho 100") or a stray, not this chapter.
        if (number !== undefined && number === given && number !== urlNumber && !created && !input.numberFromSource) {
            const knownMax = Math.max(
                ...[manga.latestChapterNumber, manga.lastReadChapterNumber].filter(isNumberedChapter)
            )
            if (Number.isFinite(knownMax) && number - knownMax > MAX_GAP) number = urlNumber
        }

        const stored = await chaptersOf(manga.id)
        if (number === parsedNumber && chapterBehindId(url, stored)) number = undefined
        number ??= numberedRowAt(
            url,
            stored.filter(row => row.sortKey !== parsedNumber)
        )?.sortKey
        const readBySource = number === given
        let half: string | undefined
        if (number !== undefined) {
            half = halvesByEnding(stored.map(c => c.url))(url, number)
            number = Number(half ?? realHalfOf(url, number, stored)?.sortKey ?? number)
        }

        const answer = {
            tracked: true,
            title: manga.title,
            chapterNumber: number ?? null,
            mangaId: manga.id,
            created,
            ...(otherSite ? { onAnotherSite: true } : {})
        }
        // All a visit to a site the title was moved away from can say is that the chapter was read.
        if (otherSite && input.completed === false) return answer

        const lastSegment = u.pathname.split("/").filter(Boolean).pop() ?? "ext"
        let chapterKey: string
        if (number !== undefined) {
            chapterKey = `ch-${partText(url, number, half)}`
        } else {
            // No parseable chapter number - two genuinely different chapters whose
            // number lives only in a query string the regex above doesn't recognize
            // (e.g. an opaque ?id=N param) would otherwise collide onto the same bare-
            // pathname key. Fold in non-volatile query params to disambiguate that case,
            // while a URL with no query string (or only volatile params like utm_source)
            // keeps the exact key it always has - no migration, no existing tracked
            // chapter loses its id.
            const stableParams = [...u.searchParams.entries()]
                .filter(([k]) => !VOLATILE_PARAMS.test(k))
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([k, v]) => `${k}=${v}`)
                .join("&")
            chapterKey = stableParams ? `${lastSegment}?${stableParams}`.slice(0, 200) : lastSegment
        }
        // A chapter the title's list already holds under its own id is that same chapter: record the visit
        // against it rather than minting a second row for the number. Only when exactly one row has the number. One
        // left of a site the title was moved from is not the chapter of the site it is on (see replaceList).
        const listed = stored.filter(
            c =>
                c.sortKey === number &&
                !isVisitRow(c.id) &&
                !isPartOnlyOf(c, url) &&
                !isOtherPart(c, url) &&
                !isWholeBesidePart(c, { url, sortKey: number }, stored) &&
                (otherSite || !isOnAnotherSite(manga, { ...c, isSource }))
        )
        // An earlier visit to this page may be filed under the id the title had before it moved.
        const visit = stored.find(
            c =>
                c.url === url &&
                (c.id.endsWith(`:ext:${chapterKey}`) || (number === undefined && !isNumberedChapter(c.sortKey)))
        )
        const chapterId = listed.length === 1 ? listed[0]!.id : (visit?.id ?? `${manga.id}:ext:${chapterKey}`)
        if (listed.length !== 1) {
            const row: ChapterRecord = {
                id: chapterId,
                mangaId: manga.id,
                sourceId: input.sourceId,
                title: number !== undefined ? `Chapter ${number}` : EXTERNAL_CHAPTER_TITLE,
                url,
                sortKey: number ?? Number.POSITIVE_INFINITY
            }
            await setHalvesApart(row, stored)
            const kept = await withPlainAddress(row)
            await trackKeys("chapters", [chapterId], () => db.chapters.put(kept))
        }
        // Opened here before its number was known: the same chapter, with all that was read of it. Its row can be one of
        // the list of a site the title has left, which an import leaves alone (see numberVisits).
        const unnumbered = stored.filter(row => row.url === url && row.id !== chapterId && isUnnumberedVisit(row))
        if (number !== undefined && unnumbered.length > 0) {
            const visited = { id: chapterId, url, sortKey: number }
            await moveReadRows(manga, new Map(unnumbered.map(row => [row, { ...row, ...visited }])))
        }
        if (number !== undefined && Number.isInteger(number)) {
            const visited = { id: chapterId, url, sortKey: number }
            await foldMisreadRows(manga, stored, visited, { readBySource })
        }
        // Before the visit is saved: a part read under the whole number was started and finished already.
        if (number !== undefined && !Number.isInteger(number)) {
            const rows = await chaptersOf(manga.id)
            const visited = rows.filter(row => row.id === chapterId)
            const whole = rows.filter(partsAmong(visited))
            const current = whole.length > 0 ? await db.manga.get(manga.id) : undefined
            if (current) await foldVisitRows(current, whole, visited)
        }
        // A visit to a chapter that already holds a reading position keeps its page rather than resetting it.
        if (input.completed !== false) {
            const prior = await db.progress.get(chapterId)
            const progress = {
                mangaId: manga.id,
                chapterId,
                pageIndex: prior?.pageIndex ?? 0,
                pageCount: prior?.pageCount ?? 1,
                completed: true,
                updatedAt: now
            }
            await saveProgress(progress, url)
        }
        // A chapter the user opened exists, even when the site's own list stops short of it. It raises a known
        // latest chapter, within the step a list is trusted with. A title with no latest yet is left alone so
        // its first list stays the baseline and announces nothing. One on a site the title was moved away from
        // says nothing about the site it is on now.
        const title = await db.manga.get(manga.id)
        if (title && !otherSite && number !== undefined) {
            const opened = { id: chapterId, url, sortKey: number }
            const isNew = rowsRenumberedTo(opened, stored).length === 0 && isNewRelease(title, opened, stored)
            const known = title.latestChapterNumber ?? Infinity
            const latestWas = openedUnder(title, opened, stored)
            const raised =
                number > known && number - known <= MAX_GAP
                    ? moveLatest(title, opened, stored, now, isNew)
                    : latestWas && { latestWas, ...(isNew ? { latestChapterAt: now } : {}) }
            if (raised) await trackTitles([title.id], () => db.manga.update(title.id, raised))
        }
        return answer
    })
    await removed.settled()
    // Outside the transaction (storage is not a Dexie table, and touching it inside would commit the
    // txn early): the first genuine user add fires the onboarding funnel event, once ever.
    if (result.created) void recordFirstTitleAdded()
    return result
}
