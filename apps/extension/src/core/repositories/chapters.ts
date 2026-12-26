import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import {
    halvesByEnding,
    isNumberedChapter,
    isPlainerAddress,
    latestNumberedChapter,
    partNumbersIn,
    sanitizePageText
} from "@amr/source-sdk"
import { trackTitles, db, type HistoryEvent, type LibraryManga, trackKeys, TITLE_STORES } from "../db/database"
import { rekeyManga } from "./library"
import { captureTitle, applyLatest, isOnAnotherSite } from "./titles"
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
    humanizeSlug,
    placeholderSlug,
    deriveMangaUrl,
    MAX_GAP,
    VOLATILE_PARAMS,
    EXTERNAL_CHAPTER_TITLE,
    chapterPage,
    type SeriesMatchers
} from "../chapter-urls"
import { DETECTED_SOURCE_PREFIX } from "../config"
import { chapterNumberInPath, misreadFrom, realHalfOf } from "../chapter-number"
import { saveProgress } from "./progress"
import { atNewAddress, linkAfterVisit } from "./title-site"
import { recordFirstTitleAdded } from "./analytics"

const chaptersOf = (mangaId: string) => db.chapters.where("mangaId").equals(mangaId).toArray()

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

// The canonical chapter an external chapter is the same chapter as: by number when it has one, else by address.
export function findCanonicalChapter(
    extChapter: ChapterRecord,
    canonicalChapters: ChapterRecord[]
): ChapterRecord | undefined {
    const extPathname = pathnameOf(extChapter.url)
    // isNumberedChapter (not a bare `> 0`) - Infinity > 0 is true, and
    // Infinity === Infinity is true, so an unguarded comparison here matches an
    // unnumbered loser chapter to the FIRST unnumbered canonical chapter -
    // unrelated chapters get their read progress/history transplanted onto them.
    // Unnumbered rows fall through to the pathname match below instead, which is
    // the correct identity check for them.
    return (
        (isNumberedChapter(extChapter.sortKey)
            ? canonicalChapters.find(c => c.sortKey === extChapter.sortKey)
            : undefined) ?? (extPathname ? canonicalChapters.find(c => pathnameOf(c.url) === extPathname) : undefined)
    )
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
            for (const extChapter of loserChapters) {
                const canonical = findCanonicalChapter(extChapter, canonicalChapters)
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
    return stored && isPlainerAddress(stored.url, visited.url, visited.sortKey)
        ? { ...visited, url: stored.url }
        : visited
}

// Chapters read as whole numbers, each under the row the title already holds it by when that can be a real half or part
// ("chapter-12-5-the-extra", see misreadFrom) or its own rows show that the words after the number are the site's (see
// halvesByEnding), and the list has no other chapter with that number. A visit without a list (`listed` is empty) moves
// one row it is about, so there the row has to be a real half (see realHalfOf). A chapter whose number is written with
// zeros in one place and without them in another (":003" and ":3") keeps the id it is stored by at that address: "chapter-00"
// and "chapter-0" are two chapters. Every list and visit goes through this before it is stored.
export function underTheirHalves<T extends ChapterRecord>(
    chapters: readonly T[],
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[] = chapters
): T[] {
    const halfOf = halvesByEnding(stored.map(row => row.url))
    const decimals = stored.filter(row => !Number.isInteger(row.sortKey))
    const heldAt = new Map(decimals.reverse().map(row => [chapterPage(row.url), row]))
    const numbers = new Set(listed.map(chapter => chapter.sortKey))
    const keyOf = (id: string, url: string) => withoutZeros(id) + (chapterAddressKey(url) ?? id)
    const ids = new Map(stored.map(({ id, url }) => [keyOf(id, url), id]))
    const heldAs = ({ url, sortKey }: T) => {
        if (listed.length === 0) return realHalfOf(url, sortKey, stored)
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
    return chapters.map(chapter => {
        const half = heldAs(chapter) ?? asHalf(chapter)
        const { id, sortKey, title } = half && !numbers.has(half.sortKey) ? half : chapter
        return { ...chapter, id: ids.get(keyOf(id, chapter.url)) ?? id, sortKey, title }
    })
}

const withoutZeros = (id: string) => id.replace(/:0+(?=\d[\d.]*$)/, ":")

// Returns the visited chapter as it was stored, or false when nothing was.
export async function saveResolvedChapter<T extends ChapterRecord>(input: {
    manga: MangaRecord
    chapter: T
    sourceLink: SourceLinkRecord
    chapters?: ChapterRecord[]
    // Asked in the write itself when the title is not in the library: false leaves it out.
    mayCreate?: () => boolean
}): Promise<T | false> {
    return await trackTitles(
        [input.manga.id],
        () =>
            db.transaction("rw", [db.manga, db.sourceLinks, db.chapters, db.progress, db.historyEvents], async () => {
                const mangaId = input.manga.id
                if (!input.chapters) await setHalvesApart({ ...input.chapter, mangaId }, await chaptersOf(mangaId))
                const stored = await chaptersOf(mangaId)
                const held = await db.manga.get(mangaId)
                if (!held && input.mayCreate?.() === false) return false
                const chapter = underTheirHalves([input.chapter], stored, input.chapters ?? [])[0]!
                await db.manga.put(captureTitle(held, { ...input, chapter }))
                await db.sourceLinks.put(linkAfterVisit(await db.sourceLinks.get(mangaId), input.sourceLink))
                await db.chapters.bulkPut(
                    input.chapters ? underTheirHalves(input.chapters, stored) : [await withPlainAddress(chapter)]
                )
                return chapter
            }),
        ["sourceLinks", "chapters"]
    )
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
//   * counted: the listed chapters that may raise the title's latest chapter. They never lower it or announce it.
//   * foldVisits: the list numbers chapters as the visits do, so visit rows move onto their listed rows.
//   * prune: removes rows the list proves wrong, inside this write.
//   * keepUnheld: also store the list of a title that was not in the library when the read began (the reader's own
//     previous and next).
export type ListWrite = {
    reading?: ListReading
    counted?: readonly ChapterRecord[]
    foldVisits?: boolean
    prune?: (listedIds: Set<string>) => Promise<void>
    keepUnheld?: boolean
}

export async function putChapters(
    chapters: readonly ChapterRecord[],
    { reading, counted, foldVisits, prune, keepUnheld }: ListWrite = {}
): Promise<ChapterRecord[]> {
    const mangaId = reading?.mangaId ?? chapters[0]?.mangaId
    if (mangaId === undefined || chapters.length === 0) return []
    return trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [db.chapters, db.manga, db.sourceLinks, db.progress, db.historyEvents], async () => {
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
                await dropRenumberedRows(title, stored, listed)
                await db.chapters.bulkPut(listed)
                await dropOldSiteRows(title, stored, listed)
                await prune?.(new Set(listed.map(chapter => chapter.id)))
                if (foldVisits) {
                    // Judged by the number it was read to before the rows above moved (see recordObservedChapters).
                    const { lastReadChapterNumber } = title
                    const moved = (await db.manga.get(mangaId))!
                    await foldVisitRows({ ...moved, lastReadChapterNumber }, await chaptersOf(mangaId), listed)
                }
                const latest = counted && latestNumberedChapter(underTheirHalves(counted, stored, rows))
                const known = title.latestChapterNumber
                if (latest && latest.sortKey > (known ?? -1)) {
                    const raised = { chapterId: latest.id, number: latest.sortKey }
                    await db.manga.update(mangaId, applyLatest(known, raised, Date.now(), { isNew: false }))
                }
                return listed
            }),
        ["chapters"]
    )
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
                await db.manga.update(mangaId, mangaPatch)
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
            db.transaction("rw", [db.chapters, db.manga, db.sourceLinks, db.progress, db.historyEvents], async () => {
                const rows = await putChapters(
                    chapters.map(chapter => ({ ...chapter, mangaId })),
                    how
                )
                if (rows.length === 0 || !latestPatch) return
                // The rows as stored: a chapter read as a whole number can be a half one the title holds already.
                const latest = latestNumberedChapter(rows)
                await db.manga.update(mangaId, {
                    ...latestPatch,
                    ...(latest ? { latestChapterId: latest.id, latestChapterNumber: latest.sortKey } : {})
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
// source say nothing about its list. Neither do the few that Change source leaves, all of them read (see replaceList):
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
        const ahead = stored.filter(c => c.sortKey > lastReadChapterNumber)
        return (await db.progress.bulkGet(ahead.map(c => c.id))).includes(undefined)
    }
    const standIn = !oneLanguageSite && own.length < stored.length && (await isWholeList()) ? stored : own
    return standIn.length > 0 ? standIn : chapters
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
                        latestResetAt: Date.now(),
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
                        progressResetAt: Date.now(),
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
    return trackTitles([mangaId], () => clampIdSizedRows(mangaId), ["chapters", "progress", "historyEvents"])
}

async function clampIdSizedRows(mangaId: string): Promise<boolean> {
    return db.transaction("rw", db.chapters, db.manga, db.progress, db.historyEvents, async () => {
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
        const moves = new Map<string, string>()
        for (const row of poisoned) {
            const twin = realByUrl.get(row.url)
            if (twin) moves.set(row.id, twin.id)
        }
        const orphans = poisoned.filter(c => !moves.has(c.id)).map(c => c.id)
        await moveChapterRows(existing, moves)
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
                    latestResetAt: Date.now(),
                    sourceUrl: best.url,
                    updatedAt: Date.now()
                })
            } else {
                await db.table("manga").update(mangaId, {
                    latestChapterId: undefined,
                    latestChapterNumber: undefined,
                    latestResetAt: Date.now(),
                    updatedAt: Date.now()
                })
            }
        }
        if (lastReadPoisoned) {
            const movedTo = existing.lastReadChapterId !== undefined ? moves.get(existing.lastReadChapterId) : undefined
            let readTo = real.find(c => c.id === movedTo)
            if (readTo === undefined) {
                const progress = await db.progress.bulkGet(real.map(c => c.id))
                readTo = real
                    .filter((_, i) => progress[i]?.completed === true)
                    .reduce<
                        ChapterRecord | undefined
                    >((acc, c) => (!acc || c.sortKey > acc.sortKey ? c : acc), undefined)
            }
            await db.table("manga").update(mangaId, {
                lastReadChapterNumber: readTo?.sortKey,
                lastReadChapterId: readTo?.id,
                ...(readTo === undefined ? { lastReadAt: undefined } : {}),
                progressResetAt: Date.now(),
                updatedAt: Date.now()
            })
        }
        return true
    })
}

// A chapter the user opened was recorded from the visit under its own id, and a title moved over from a
// detected site keeps the ids it had there; the same chapter in a source's list has another. Fold those rows
// into the list row for the same number, so a chapter is one row, carrying the progress and history the visit
// made, and the title's read position keeps pointing at a row that exists. A visit to one part of a chapter that was
// filed under the whole number goes to that part, and so does the read position when it was that whole number: one the
// reader has moved since stays. Must run inside a transaction over chapters, manga, progress and historyEvents.
export async function foldVisitRows(
    manga: {
        id: string
        lastReadChapterId?: string | undefined
        lastReadChapterNumber?: number | undefined
        latestChapterId?: string | undefined
    },
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const visits = stored.filter(
        chapter =>
            (isVisitRow(chapter.id) || chapter.id.startsWith(DETECTED_SOURCE_PREFIX)) &&
            isNumberedChapter(chapter.sortKey)
    )
    if (visits.length === 0) return
    const numbers = new Set(listed.map(chapter => chapter.sortKey))
    const moves = new Map<string, string>()
    let readTo: ChapterRecord | undefined
    for (const visit of visits) {
        const part = listed.find(chapter => isPartFiledWhole(visit, chapter))
        const isSame = (c: ChapterRecord) => c.sortKey === visit.sortKey && !isOtherPart(c, visit.url)
        const same = !part && numbers.has(visit.sortKey) ? listed.filter(isSame) : []
        const target = part ?? same.find(chapter => chapter.url === visit.url) ?? same.at(-1)
        if (!target || target.id === visit.id) continue
        moves.set(visit.id, target.id)
        if (
            part &&
            manga.lastReadChapterNumber === visit.sortKey &&
            (await db.progress.get(visit.id))?.completed &&
            part.sortKey > (readTo?.sortKey ?? -1)
        ) {
            readTo = part
        }
    }
    if (moves.size === 0) return
    await trackTitles(
        [manga.id],
        async () => {
            await moveChapterRows(manga, moves)
            if (!readTo || readTo.sortKey <= ((await db.manga.get(manga.id))?.lastReadChapterNumber ?? -1)) return
            await db.manga.update(manga.id, { lastReadChapterNumber: readTo.sortKey, lastReadChapterId: readTo.id })
        },
        ["chapters", "progress", "historyEvents"]
    )
}

// Rows of a title that do not belong to its list (`listed`): each moves onto the listed row of the same number, in its
// language if the site has it in several, with its progress and history, and one the list lacks goes unless it was read.
// A listed row that another title of the library has read is not one to move onto: a chapter holds one title's progress.
// `isRead` says which count as read without progress or history of their own. Returns the rows that stay. Must run
// inside a transaction over chapters, manga, progress and historyEvents.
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
    const listedByNumber = new Map(numbered.map(c => [c.sortKey, c.id]))
    const inLanguage = new Map(numbered.map(c => [`${c.sortKey} ${c.language}`, c.id]))
    const moves = new Map<string, string>()
    const unlisted: ChapterRecord[] = []
    for (const row of old) {
        const target = inLanguage.get(`${row.sortKey} ${row.language}`) ?? listedByNumber.get(row.sortKey)
        if (target === undefined) unlisted.push(row)
        else moves.set(row.id, target)
    }
    const progress = await db.progress.bulkGet(unlisted.map(row => row.id))
    const read = new Set(progress.flatMap(row => row?.chapterId ?? []))
    const events = await db.historyEvents.where("mangaId").equals(title.id).toArray()
    for (const event of events) read.add(event.chapterId)
    const theirs = await rowsOfOthers(
        title.id,
        unlisted.map(row => row.id)
    )
    const [stay, go] = [[], []] as [ChapterRecord[], ChapterRecord[]]
    for (const row of unlisted) if (!theirs.has(row.id)) (read.has(row.id) || isRead(row) ? stay : go).push(row)
    await trackTitles(
        [title.id],
        async () => {
            await db.chapters.bulkDelete(go.map(row => row.id))
            await db.historyEvents.bulkDelete(readingsHeldTwice(events, moves, [...old, ...listed]))
            await moveChapterRows(title, moves)
        },
        ["chapters", "progress", "historyEvents"]
    )
    return stay
}

// The readings to drop when rows move onto others (`moves`). Up to version 0.35.3 a reading was known by its chapter
// alone, so a library took it once more from a copy that names the chapter of the site the title had moved to. Readings
// of one moment that end up at one chapter are the same one, but only across sites: two chapters of one site were two.
function readingsHeldTwice(
    events: readonly HistoryEvent[],
    moves: ReadonlyMap<string, string>,
    rows: readonly ChapterRecord[]
): number[] {
    const siteOf = new Map(rows.map(row => [row.id, row.sourceId]))
    const counts = new Map<string, number>()
    return events.flatMap(({ id, chapterId, type, occurredAt }) => {
        const reading = `${type}|${occurredAt}|${moves.get(chapterId) ?? chapterId}`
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
// over chapters, manga, progress and historyEvents.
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
// inside a transaction over chapters, manga, progress and historyEvents.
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

// The listed parts of a chapter the title holds under the whole number: chapters it had already, not new ones.
export function partsFiledWhole(stored: readonly ChapterRecord[], listed: readonly ChapterRecord[]): ChapterRecord[] {
    return listed.filter(
        chapter => !Number.isInteger(chapter.sortKey) && stored.some(row => isPartFiledWhole(row, chapter))
    )
}

// The parts of a chapter an address names (see partNumbersIn) and the half chapter a page file is named after, which
// an older release read as the whole number too ("chapter-12-5.html" as 12). The day of a date is no half chapter.
const HALF_IN_FILE = /(?<![\d.]|\d[-_])(\d+)[-_](\d\d?)\.[a-z]{3,5}(?=$|[?#])/gi

function halvesInFiles(address: string, whole: number): string[] {
    return [...address.matchAll(HALF_IN_FILE)].flatMap(([, number, half]) =>
        Number(number) === whole ? `${whole}.${half}` : []
    )
}

function partsNamedIn(address: string, whole: number): number[] {
    return [...partNumbersIn(address, whole), ...halvesInFiles(address, whole).map(Number)]
}

// Whether a visit was filed under the whole number of a chapter published in parts ("chapter-5-part-2" once read as 5),
// or of a half chapter whose site was not known yet to end every address in the same words ("chapter-12-5-vf"), and
// this is that part or half.
export function isPartFiledWhole(
    visit: { url: string; sortKey: number },
    chapter: { url: string; sortKey: number }
): boolean {
    if (visit.sortKey === chapter.sortKey || Math.trunc(chapter.sortKey) !== visit.sortKey) return false
    const [address, own] = [chapterAddressKey(visit.url), chapterAddressKey(chapter.url)]
    return (
        own !== undefined &&
        // Also opened at a later page: "/chapter-12-5-the-extra/3".
        (address === own || address?.replace(/\/\d{1,3}$/, "") === own) &&
        (partsNamedIn(chapter.url, visit.sortKey).includes(chapter.sortKey) ||
            misreadFrom(chapter.url, chapter.sortKey, visit.sortKey) === "title")
    )
}

// Rows an older release filed for this same address under a number it misread (see misreadFrom), moved onto the row
// just visited with their progress and history. Only the very same address counts, and only a number that came from
// misreading it: any other number for the address can be the page's own word. `readBySource`: the source's own
// pattern read the new number, the one that made the old one. A number read from the path alone moves only dates,
// which nothing reads as decimals any more; for a titled address the source may still disagree with the path, and
// the row would move back and forth. The title keeps its read number: 6.2024 still means chapter 6 was read and not
// 7, the next chapter read replaces it, and lowering it would need a progress reset, which can undo a further read
// another device has not sent yet. Nor is the latest number lowered: that would take newer chapters off devices that
// know of them; reading the chapter catches up with it instead (see readThrough). A real half chapter (see
// realHalfOf) stays, also when the whole one only turned up after the visit was saved, and so does a titled address
// beside another decimal of the chapter, as either can be the real one. Returns the row the visit belongs to. Must run
// inside a transaction over chapters, manga, progress and historyEvents.
export async function foldMisreadRows(
    manga: { id: string; lastReadChapterId?: string | undefined; latestChapterId?: string | undefined },
    stored: readonly ChapterRecord[],
    visited: { id: string; url: string; sortKey: number },
    { readBySource }: { readBySource: boolean }
): Promise<string> {
    const half = realHalfOf(visited.url, visited.sortKey, stored)
    if (half) return half.id
    const address = chapterAddressKey(visited.url)
    if (address === undefined) return visited.id
    const page = chapterPage(visited.url)
    const isOtherDecimal = (other: ChapterRecord, sortKey: number) =>
        Math.trunc(other.sortKey) === visited.sortKey && other.sortKey !== sortKey && chapterPage(other.url) !== page
    const misreads = stored.filter(row => {
        if (row.id === visited.id || chapterAddressKey(row.url) !== address) return false
        const misread = misreadFrom(row.url, row.sortKey, visited.sortKey)
        if (misread === "title" && stored.some(other => isOtherDecimal(other, row.sortKey))) return false
        return misread === "date" || (misread !== undefined && readBySource)
    })
    if (misreads.length === 0) return visited.id
    const moves = new Map(misreads.map(row => [row.id, visited.id]))
    await trackTitles([manga.id], () => moveChapterRows(manga, moves), ["chapters", "progress", "historyEvents"])
    return visited.id
}

// The same for every chapter a list has: a row filed for it under a misread number is that chapter, not another one
// beside it, and so is a second row whose id only differs in the zeros of the number. A number that opens a title is only
// misread here when the list has another chapter with it: the list has the row's own number otherwise (see
// underTheirHalves). Runs before the list is stored, as that other chapter can have the row's id.
export async function foldMisreadList(
    manga: Parameters<typeof moveChapterRows>[0],
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const listedAt = new Map(listed.map(chapter => [chapterAddressKey(chapter.url), chapter]))
    const folded: [string, ChapterRecord][] = []
    for (const { id, url, sortKey } of stored) {
        const address = chapterAddressKey(url)
        const chapter = address && listedAt.get(address)
        if (!chapter || chapter.id === id) continue
        if (withoutZeros(chapter.id) === withoutZeros(id) || misreadFrom(url, sortKey, chapter.sortKey))
            folded.push([id, chapter])
    }
    if (folded.length === 0) return
    await trackTitles(
        [manga.id],
        async () => {
            await db.chapters.bulkPut(folded.map(([, chapter]) => chapter))
            await moveChapterRows(manga, new Map(folded.map(([id, chapter]) => [id, chapter.id])))
        },
        ["chapters", "progress", "historyEvents"]
    )
}

// Whether a row filed under the whole number is one part of that chapter while the address opened is the whole chapter:
// taken for it, the row would move to the part later and take the visit along. Both addresses can name a part in the
// name of the series, so the row's has to name one more, and that of the whole chapter can name a part behind its path
// ("?from=chapter-5-part-2"), so the paths alone can show it too.
function isPartOnlyOf(row: ChapterRecord, url: string): boolean {
    const names = (address: string) => partsNamedIn(address, row.sortKey).length
    const path = (address: string) => address.split(/[?#]/)[0]!
    return names(row.url) > names(url) || names(path(row.url)) > names(path(url))
}

// Before a visit is written, every half chapter filed under its whole number moves to a row of its own with its reading,
// as it would be read had it been opened now. An older release filed it there ("chapter-12-5.html" as 12, told apart
// from the whole one when that is opened), or a visit did before the addresses of two others showed that it is a half
// ("chapter-12-5-vf", see halvesByEnding). Must run inside a transaction over chapters, manga, progress and
// historyEvents.
async function setHalvesApart(visited: ChapterRecord, held: readonly ChapterRecord[]): Promise<void> {
    const halfOf = halvesByEnding([...held.map(row => row.url), visited.url])
    const halfIn = ({ id, url, sortKey: number }: ChapterRecord) => {
        // A site can list a second upload in a file ("chapter-12-2.html") as 12, so only a visit's own row is a half.
        const isOwnRow = id === visited.id && number === visited.sortKey
        const isWholeOpened = isOwnRow && halvesInFiles(visited.url, number).length === 0
        const [file, another] = isWholeOpened ? halvesInFiles(url, number) : []
        return file && !another && chapterNumberInPath(url) === Number(file) ? file : halfOf(url, number)
    }
    let left = held
    for (const row of held) {
        const { id, sortKey: number } = row
        const whole = String(number)
        const half = id.endsWith(whole) && URL.canParse(row.url) ? halfIn(row) : undefined
        if (!half || !left.includes(row)) continue
        const sortKey = Number(half)
        const own = left.find(chapter => chapter.sortKey === sortKey) ?? {
            ...row,
            id: id.slice(0, -whole.length) + (isVisitRow(id) ? sortKey : half),
            title: row.title.replace(new RegExp(`^(Ch\\.|Chapter )${whole}(?![\\d.])`), `$1${half}`),
            sortKey
        }
        const rows = left.filter(row => isPartFiledWhole(row, own) && halfIn(row))
        const title = rows.length > 0 && (await db.manga.get(visited.mangaId))
        if (!title) continue
        left = [...left.filter(row => !rows.includes(row)), own]
        await trackTitles(
            [title.id],
            async () => {
                await db.chapters.put(own)
                await dropRenumberedRows(title, rows, [own])
                await foldVisitRows(title, rows, [own])
                if (title.latestChapterNumber !== number) return
                const raised = applyLatest(number, { chapterId: own.id, number: sortKey }, Date.now(), {
                    isNew: false
                })
                await db.manga.update(title.id, raised)
            },
            ["chapters", "progress", "historyEvents"]
        )
    }
}
// Whether the two addresses side by side show that the row is one part of a chapter and the address another part of it
// or the whole ("chapter-13-10-the-gate" and "chapter-13-1-the-gate", both 13.1 as numbers).
function isOtherPart(row: ChapterRecord, url: string): boolean {
    const [halfOf, whole] = [halvesByEnding([row.url, url]), Math.trunc(row.sortKey)]
    const part = halfOf(row.url, whole)
    return part !== undefined && part !== halfOf(url, whole)
}

// Move each chapter row's progress, history and the title's read/latest pointers onto another row id, then
// delete the old row. Moves can chain (A to B while B moves to C), so every moving row's progress and history
// is read before anything changes, and a row that another move lands on is kept. Must run inside a transaction
// over chapters, manga, progress and historyEvents.
async function moveChapterRows(
    manga: { id: string; lastReadChapterId?: string | undefined; latestChapterId?: string | undefined },
    moves: ReadonlyMap<string, string>
): Promise<void> {
    const [fromIds, targets] = [[...moves.keys()], new Set(moves.values())]
    const progressOf = async (ids: string[]) =>
        new Map((await db.progress.bulkGet(ids)).flatMap(row => (row ? [[row.chapterId, row]] : [])))
    const carried = await progressOf(fromIds)
    const events = await db.historyEvents.where("chapterId").anyOf(fromIds).toArray()
    const read = [...carried.values(), ...events]
    const others = await otherTitles(manga.id, read)
    for (const [id, mark] of carried) if (others.has(mark.mangaId)) carried.delete(id)
    await db.progress.bulkDelete([...carried.keys()])
    const kept = await rowsOfOthers(manga.id, fromIds)
    // A chapter that another title has read goes to that one.
    for (const { chapterId: id, mangaId } of read) {
        if (!others.has(mangaId) || kept.has(id)) continue
        await trackKeys("chapters", [id], () => db.chapters.update(id, { mangaId }))
        kept.add(id)
    }
    await db.chapters.bulkDelete(fromIds.filter(id => !targets.has(id) && !kept.has(id)))
    const landed = await progressOf(carried.size > 0 ? [...targets] : [])
    const patch: { lastReadChapterId?: string; latestChapterId?: string } = {}
    for (const [fromId, toId] of moves) {
        const progress = carried.get(fromId)
        if (progress) {
            const onTarget = landed.get(toId)
            const newer = onTarget && onTarget.updatedAt > progress.updatedAt ? onTarget : progress
            // The newest row sets the timestamp, but the resume position is the furthest page either reached,
            // and a chapter once completed stays completed.
            landed.set(toId, {
                ...newer,
                chapterId: toId,
                mangaId: manga.id,
                pageIndex: Math.max(progress.pageIndex, onTarget?.pageIndex ?? 0),
                pageCount: Math.max(progress.pageCount, onTarget?.pageCount ?? 0),
                completed: progress.completed || onTarget?.completed === true
            })
        }
        if (manga.lastReadChapterId === fromId) patch.lastReadChapterId = toId
        if (manga.latestChapterId === fromId) patch.latestChapterId = toId
    }
    await db.progress.bulkPut([...landed.values()])
    await db.historyEvents.bulkPut(
        events
            .filter(event => !others.has(event.mangaId))
            .map(event => ({ ...event, chapterId: moves.get(event.chapterId)! }))
    )
    if (Object.keys(patch).length > 0) await db.manga.update(manga.id, patch)
}

// Rows a list now numbers better, moved onto the list's row for the same address with their progress, history
// and the title's pointers:
// - a row an older chapter-number reading filed under the wrong number: same address, same label, another
//   number now (a "Vol.4 - Chapter 26.2" entry once stored as chapter 4). The page relabelled nothing.
// - a row saved with no number (a visit to an address that holds only the site's chapter id), which the
//   list's label now numbers. A read visit then moves the read chapter forward to it.
// - a part of a chapter filed under the whole number (see isPartFiledWhole), also where the address was written another
//   way (a trailing slash, a tracking parameter), which takes the read position along when it was that whole number.
// A relabelled numbered link keeps its first row (see recordObservedChapters). Must run inside a transaction
// over chapters, manga, progress and historyEvents.
export async function dropRenumberedRows(
    manga: {
        id: string
        lastReadChapterId?: string | undefined
        lastReadChapterNumber?: number | undefined
        latestChapterId?: string | undefined
    },
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const listedByUrl = new Map(listed.map(chapter => [chapter.url, chapter]))
    const listedParts = listed.filter(chapter => !Number.isInteger(chapter.sortKey))
    const moves = new Map<string, string>()
    let readTo: ChapterRecord | undefined
    for (const row of stored) {
        if (isVisitRow(row.id)) continue
        const next = listedByUrl.get(row.url) ?? listedParts.find(chapter => isPartFiledWhole(row, chapter))
        if (!next || next.id === row.id || next.sortKey === row.sortKey) continue
        const renumbered = next.title === row.title
        const numbered = !isNumberedChapter(row.sortKey) && isNumberedChapter(next.sortKey)
        const part = isPartFiledWhole(row, next)
        if (!renumbered && !numbered && !part) continue
        moves.set(row.id, next.id)
        if (
            (numbered || (part && manga.lastReadChapterNumber === row.sortKey)) &&
            (await db.progress.get(row.id))?.completed &&
            next.sortKey > (readTo?.sortKey ?? -1)
        ) {
            readTo = next
        }
    }
    const others = stored.filter(row => !moves.has(row.id))
    await foldMisreadList(manga, others, listed)
    if (moves.size === 0) return
    const read =
        readTo && readTo.sortKey > (manga.lastReadChapterNumber ?? -1)
            ? { lastReadChapterNumber: readTo.sortKey, lastReadChapterId: readTo.id }
            : undefined
    await trackTitles(
        [manga.id],
        async () => {
            // The new row has to exist before the pointers move onto it.
            await db.chapters.bulkPut(listed.filter(chapter => [...moves.values()].includes(chapter.id)))
            await moveChapterRows(manga, moves)
            if (read) await db.manga.update(manga.id, read)
        },
        ["chapters", "progress", "historyEvents"]
    )
}

// The series a title is on: its series address as the source reads it, else the id stored with it, else what its
// latest link names. A later one only speaks when the earlier ones are silent: an old latest link can name another
// series. An older row can be stored under the folder its site keeps every series in, which names none.
function seriesOf(title: LibraryManga, { seriesIdOf }: SeriesMatchers): string | undefined {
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
// panel and the background check, or they would write to two titles of one series. In order: the source's own title of
// the series, one of its titles under another id, then the one its site was detected with.
export async function titleOnSite(input: {
    sourceId: string
    url: string
    mangaInfo?: SeriesAddress | undefined
    matchers?: SeriesMatchers | undefined
    titles?: LibraryManga[] | undefined
}): Promise<LibraryManga | undefined> {
    const { sourceId, url, mangaInfo, matchers = {}, titles } = input
    const own = mangaInfo && (await db.manga.get(`${sourceId}:manga:${mangaInfo.sourceMangaId}`))
    if (own) return own
    const seriesId = mangaInfo && { seriesId: mangaInfo.sourceMangaId }
    return (
        (await findSameSourceTitle({ sourceId, url, titles, ...seriesId, ...matchers })) ??
        (mangaInfo && (await detectedTitleOf(mangaInfo, matchers)))
    )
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
    completed?: boolean
    // False records the chapter but not a reading position, as a visit that does not count as reading.
    readingPosition?: false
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
    const result = await db.transaction(
        "rw",
        [db.manga, db.sourceLinks, db.chapters, db.progress, db.historyEvents],
        async () => {
            const now = Date.now()
            const url = chapterUrlWithoutPage(input.url)
            const u = new URL(url)
            const addressForNumber = `${u.pathname
                .split("/")
                .filter(segment => !OPAQUE_ID.test(segment))
                .join("/")}${u.search}`
            // Some sites (e.g. Webtoons) never put the literal word "chapter" in the URL -
            // they use an episode_no query param instead - so also match that generic shape.
            // Also accepts a bare ch/chapter/ep/episode param with no "no=" suffix (e.g.
            // ?ch=7), routing that case into the well-supported ch-N key shape below instead
            // of the fallback path.
            const queryMatch = addressForNumber.match(/[?&](?:episode|chapter|ep|ch)(?:[-_]?no)?=(\d+(?:\.\d+)?)/i)
            const parsedNumber =
                chapterNumberInPath(addressForNumber) ??
                (queryMatch?.[1] !== undefined ? Number(queryMatch[1]) : undefined)
            // MangaHub chapter URLs are /chapter/{slug}/chapter-{N} where N is frequently an
            // internal id (>= 100_000), not the real chapter number. Parsing it verbatim here
            // poisoned the chapter row's title/sortKey AND (via saveProgress) lastReadChapterNumber -
            // the "Updates page shows wrong chapter numbers for MangaHub" bug. Now that the regex
            // also parses a bare /chapter/<numericId> shape, ANY source addressing chapters by a
            // large numeric id would mint the same poisoned row - so apply the INTERNAL_ID_MIN
            // floor to every source (no real series reaches 100_000 chapters), dropping an
            // internal-id-sized number so the row stays unnumbered until the update-check fills
            // the real one.
            const urlNumber =
                parsedNumber !== undefined && parsedNumber >= ID_SIZED_CHAPTER_MIN ? undefined : parsedNumber
            const given = input.number
            let number =
                given !== undefined && Number.isFinite(given) && given >= 0 && given < ID_SIZED_CHAPTER_MIN
                    ? given
                    : urlNumber

            let manga = await titleOnSite({ ...input, url })
            if (!manga) {
                // Last, a full table scan for a title of any source whose series address this one starts with (a row
                // with a hostname as its source id is found only here). It scales with library size and this runs on
                // every navigation on tracked sites, so the indexed lookups above come first.
                const matchers = input.matchers ?? {}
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
                manga =
                    under(url) ??
                    under(url.replace(/^(https?:\/\/)(www\.)?/, (_, scheme, www) => scheme + (www ? "" : "www.")))
            }
            const slug = manga ? null : deriveSlug(u)
            // The title that has the id this address would be added under is this one, wherever it is read now, unless
            // the id is only the chapter's own number.
            const namesake =
                !manga && !input.mangaInfo && slug ? await db.manga.get(`${input.sourceId}:manga:${slug}`) : undefined
            const isNamed = namesake === undefined || guessedSeriesOf(url, input.matchers ?? {}) !== undefined
            if (isNamed) manga ??= namesake

            const created = !manga
            const { sourceId, domains, isSource } = input
            const visit = { sourceId, url, domains, isSource }
            const otherSite = manga !== undefined && isOnAnotherSite(manga, visit)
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
                const title =
                    sanitizePageText(humanizeSlug(placeholderSlug(u, slug))) ||
                    sanitizePageText(humanizeSlug(input.mangaInfo?.sourceMangaId ?? "")) ||
                    input.mangaInfo?.sourceMangaId ||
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
                    ...(input.autoAdded ? { autoAddedAt: now } : {})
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
                    },
                    ["sourceLinks"]
                )
            } else if (
                !otherSite &&
                input.mangaInfo &&
                manga.sourceMangaId !== input.mangaInfo.sourceMangaId &&
                !(await wasFiledEarlier(manga, url, input.mangaInfo.sourceMangaId, input.matchers ?? {}))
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
                const base = input.matchers?.normalizeSlug ?? ((slug: string) => slug)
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
                if (link && !isOnAnotherSite({ ...link, sourceUrl: link.url }, visit)) {
                    await trackKeys("sourceLinks", [link.mangaId], () =>
                        db.sourceLinks.put(
                            atNewAddress({ ...link, sourceMangaId, ...(nextMangaUrl ? { url: nextMangaUrl } : {}) })
                        )
                    )
                }
            }

            // A number read from the page's text is the page's word, not the site's list: one far past everything
            // the title knows is a series name ("Mob Psycho 100") or a stray, not this chapter.
            if (
                number !== undefined &&
                number === given &&
                number !== urlNumber &&
                !created &&
                !input.numberFromSource
            ) {
                const knownMax = Math.max(
                    ...[manga.latestChapterNumber, manga.lastReadChapterNumber].filter(isNumberedChapter)
                )
                if (Number.isFinite(knownMax) && number - knownMax > MAX_GAP) number = urlNumber
            }

            const stored = number === undefined ? [] : await chaptersOf(manga.id)
            const readBySource = number === given
            if (number !== undefined) {
                const half =
                    realHalfOf(url, number, stored)?.sortKey ?? halvesByEnding(stored.map(c => c.url))(url, number)
                number = Number(half ?? number)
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
                chapterKey = `ch-${number}`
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
                    (otherSite || !isOnAnotherSite(manga, { ...c, isSource }))
            )
            const chapterId = listed.length === 1 ? listed[0]!.id : `${manga.id}:ext:${chapterKey}`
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
            if (number !== undefined && Number.isInteger(number)) {
                const visited = { id: chapterId, url, sortKey: number }
                await foldMisreadRows(manga, stored, visited, { readBySource })
            }
            // Before the visit is saved: a part read under the whole number was started and finished already.
            if (number !== undefined && !Number.isInteger(number)) {
                const rows = await chaptersOf(manga.id)
                const visited = rows.filter(row => row.id === chapterId)
                const whole = rows.filter(row => visited.some(part => isPartFiledWhole(row, part)))
                const current = whole.length > 0 ? await db.manga.get(manga.id) : undefined
                if (current) await foldVisitRows(current, whole, visited)
            }
            // A visit recorded against a row the list gave, which may already hold a reading position, keeps the
            // furthest page rather than resetting it.
            if (input.readingPosition !== false) {
                const prior = listed.length === 1 ? await db.progress.get(chapterId) : undefined
                const progress = {
                    mangaId: manga.id,
                    chapterId,
                    pageIndex: prior?.pageIndex ?? 0,
                    pageCount: prior?.pageCount ?? 1,
                    completed: input.completed ?? true,
                    updatedAt: now
                }
                await saveProgress(progress, url)
            }
            // A chapter the user opened exists, even when the site's own list stops short of it. It raises a known
            // latest chapter, within the step a list is trusted with. A title with no latest yet is left alone so
            // its first list stays the baseline and announces nothing. One on a site the title was moved away from
            // says nothing about the site it is on now.
            const known = (await db.manga.get(manga.id))?.latestChapterNumber
            if (
                !otherSite &&
                number !== undefined &&
                known !== undefined &&
                Number.isFinite(known) &&
                number > known &&
                number - known <= MAX_GAP
            ) {
                const raised = applyLatest(known, { chapterId, number }, now, { isNew: false })
                const raisedId = manga.id
                await trackTitles([raisedId], () => db.manga.update(raisedId, raised))
            }
            return answer
        }
    )
    // Outside the transaction (storage is not a Dexie table, and touching it inside would commit the
    // txn early): the first genuine user add fires the onboarding funnel event, once ever.
    if (result.created) void recordFirstTitleAdded()
    return result
}
