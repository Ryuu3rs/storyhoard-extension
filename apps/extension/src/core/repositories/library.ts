import {
    trackAllTitles,
    db,
    type LibraryManga,
    trackKeys,
    trackTitles,
    TITLE_STORES,
    trackStores
} from "../db/database"
import type { SourceLinkRecord, ChapterRecord } from "@amr/contracts"
import {
    linkHistory,
    mergeRelinkedTitle,
    mergeTitleRows,
    applyLatest,
    applyNumber,
    chapterReadAs,
    compareListEnd,
    dropStrayLatest,
    endAt,
    lastListEnd,
    followLatest,
    isOnAnotherSite,
    isTakenAway,
    moveLatest,
    readUpTo,
    takeListEnd
} from "./titles"
import { actedAt, actsIn, standingTimes, withTimes } from "./act-times"
import { joinShadows, liveShadow, noteBeforeMove, type SyncShadow } from "./shadows"
import { atNewAddress } from "./title-site"
import { formerIdsAfterChange, formerIdsUnder, placeAt } from "./former-ids"
import { removedPlaces } from "./removed-places"
import { holdPromotion } from "../promotion-lock"
import {
    laterCopyValues,
    movedCopyValues,
    ownNote,
    same,
    type SyncValues
} from "../../features/account-sync/sync-merge"
import {
    remapExternalChapterProgress,
    canonicalChapterIn,
    fixupDanglingChapterIds,
    foldIdRows,
    foldMisreadList,
    foldVisitRows,
    followRenumbered,
    underTheirHalves,
    dropRenumberedRows,
    filedUnder,
    partsFiledWhole,
    isIdBeside,
    putIdsRight,
    isReadOnSeries,
    isStillListedFrom,
    replaceList,
    rowsOfTitle,
    type ListedFrom,
    CHAPTER_STORES,
    CHAPTER_TABLES
} from "./chapters"
import {
    chapterAddressKey,
    isVisitRow,
    MAX_GAP,
    sameHostSlug,
    startsWithUrlPrefix,
    type SeriesMatchers
} from "../chapter-urls"
import { isNumberedChapter } from "@amr/source-sdk"
import { afterCommit } from "../events"
import { isStillSample } from "../sample-rows"
import { normalizeTitle } from "@amr/normalize"
import { sanitizeMangaRow } from "./backups"
import { libraryMangaSchema } from "../validate"
import { isDistinctiveName } from "../name-key"
import { isNumberedCopy } from "../series-address"
import { hasNoSite, isDifferentWork } from "../work-identity"
import { matchReadChapterId, misreadFrom } from "../chapter-number"
import { isAsImported, isDefaultStatus, markImported, READ_GROUP, readerValues, touchedMark } from "./title-fields"
import { renewedMark, storedUses, untouchedImports } from "./import-marks"

// Merges two optional numbers, keeping the larger; returns undefined only when
// BOTH are undefined. Replaces the `Math.max(a ?? 0, b ?? 0) || undefined` idiom,
// which mapped two genuine chapter-0 values (Math.max(0, 0) === 0, then
// `0 || undefined`) to undefined, silently wiping real chapter-0 reading progress
// on relink/merge/import. Behavior-equivalent to that idiom for the lastReadAt
// TIMESTAMP merges too (a genuine 0 epoch never occurs), so those route through it
// as well - keeping the eslint guard that bans the old idiom carve-out-free.
function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
    if (a === undefined) return b
    if (b === undefined) return a
    return Math.max(a, b)
}

// Returns the ids of the titles it cleared. What the account showed for them goes too.
export async function clearLibrary(): Promise<string[]> {
    return trackAllTitles(
        () => clearLibraryRows(),
        ["sourceLinks", "chapters", "progress", "historyEvents", "downloads", "pageBookmarks", "covers"]
    )
}

async function clearLibraryRows(): Promise<string[]> {
    return db.transaction(
        "rw",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.downloads,
            db.covers,
            db.pageBookmarks,
            db.syncShadow
        ],
        async () => {
            const ids = await db.manga.toCollection().primaryKeys()
            await Promise.all([
                db.manga.clear(),
                db.syncShadow.clear(),
                db.sourceLinks.clear(),
                db.chapters.clear(),
                db.progress.clear(),
                db.historyEvents.clear(),
                db.downloads.clear(),
                db.covers.clear(),
                db.pageBookmarks.clear()
            ])
            return ids
        }
    )
}

const mergeTables = () => [
    db.manga,
    db.sourceLinks,
    db.chapters,
    db.progress,
    db.historyEvents,
    db.downloads,
    db.pageBookmarks,
    db.covers
]
const mangaTables = () => [...mergeTables(), db.versions, db.syncShadow]

// The title's own ranking row (see versionIdFor); a mirror row for the same work is left alone.
async function deleteOwnVersion(row: LibraryManga | undefined, mangaId: string): Promise<void> {
    const ownVersionId = row?.sourceMangaId ? `${row.sourceId}:${row.sourceMangaId}` : mangaId
    const ownVersion = await db.versions.get(ownVersionId)
    if (ownVersion?.observedVia === "own-source") {
        await trackKeys("versions", [ownVersionId], () => db.versions.delete(ownVersionId))
    }
}

async function deleteMangaRows(row: LibraryManga | undefined, mangaId: string): Promise<void> {
    await deleteOwnVersion(row, mangaId)
    await db.manga.delete(mangaId)
    await db.sourceLinks.delete(mangaId)
    await db.chapters.where("mangaId").equals(mangaId).delete()
    await db.progress.where("mangaId").equals(mangaId).delete()
    await db.historyEvents.where("mangaId").equals(mangaId).delete()
    await db.downloads.where("mangaId").equals(mangaId).delete()
    await db.pageBookmarks.where("mangaId").equals(mangaId).delete()
    await db.covers.delete(mangaId)
    // A title added again under the same id starts over with the account, so what it showed for the old one goes.
    await db.syncShadow.delete(mangaId)
}

export async function removeManga(mangaId: string): Promise<void> {
    await trackTitles(
        [mangaId],
        () => db.transaction("rw", mangaTables(), async () => deleteMangaRows(await db.manga.get(mangaId), mangaId)),
        TITLE_STORES
    )
}

// A pulled delete: re-reads inside the transaction, because the backup taken before it is slow and a
// member's edit can land meanwhile. A row edited after the delete was made stays. Returns whether it went.
export async function removeSyncedMangaUnlessNewer(mangaId: string, deletedAt: number): Promise<boolean> {
    return trackTitles([mangaId], () => removeSyncedRowUnlessNewer(mangaId, deletedAt), TITLE_STORES)
}

async function removeSyncedRowUnlessNewer(mangaId: string, deletedAt: number): Promise<boolean> {
    return db.transaction("rw", mangaTables(), async () => {
        const local = await db.manga.get(mangaId)
        if (!local || local.updatedAt > deletedAt) return false
        await deleteMangaRows(local, mangaId)
        return true
    })
}

export type SeenTitle = {
    manga: LibraryManga
    chapterIds: readonly string[]
    shadow: SyncShadow | undefined
}

// What still has to hold, read inside the delete's transaction, for the title to go.
export type StillRemovable = (manga: LibraryManga, chapters: readonly ChapterRecord[]) => boolean

// The chapter rows, of any title, whose address key is one of the keys of the addresses looked up, by key.
export type ChapterCopies = ReadonlyMap<string, readonly string[]>

type AddressReads = { prefixes: Set<string>; exact: Set<string> }

// The reads of the address index that find every way another title can have stored the same address: with or
// without the www, with or without a closing slash. A plain path is read as a prefix, which also finds it with
// tracking parameters or a hash after it. An address with a query or hash route is read exactly, as written here
// and in key order, so a reader page shared by every chapter of a site is never read whole. The scheme is part of
// the key, so only its own is read. A way not read is a copy not found, which only keeps the title.
function addReads(reads: AddressReads, url: string, key: string): void {
    const parsed = new URL(url)
    const keyed = new URL(key)
    const port = keyed.port ? `:${keyed.port}` : ""
    const path = keyed.pathname === "/" ? "" : keyed.pathname
    const tails = new Set([`${parsed.search}${parsed.hash}`, `${keyed.search}${keyed.hash}`])
    reads.exact.add(url)
    for (const site of [keyed.hostname, `www.${keyed.hostname}`]) {
        const base = `${keyed.protocol}//${site}${port}`
        if (keyed.search === "" && keyed.hash === "") {
            reads.prefixes.add(`${base}${path}`)
            continue
        }
        for (const ending of [path, `${path}/`]) for (const tail of tails) reads.exact.add(`${base}${ending}${tail}`)
    }
}

// Exact and prefix reads of the address index, so the cost follows the titles checked, not the size of the library.
export async function findChapterCopies(urls: readonly string[]): Promise<ChapterCopies> {
    const keys = new Set<string>()
    const reads: AddressReads = { prefixes: new Set(), exact: new Set() }
    for (const url of urls) {
        const key = chapterAddressKey(url)
        if (key === undefined) continue
        keys.add(key)
        addReads(reads, url, key)
    }
    const copies = new Map<string, string[]>()
    if (keys.size === 0) return copies
    const found = await db.transaction("r", db.chapters, () =>
        Promise.all([
            ...[...reads.prefixes].map(prefix => db.chapters.where("url").startsWith(prefix).toArray()),
            ...[...reads.exact].map(url => db.chapters.where("url").equals(url).toArray())
        ])
    )
    const seen = new Set<string>()
    for (const row of found.flat()) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        const key = chapterAddressKey(row.url)
        if (key === undefined || !keys.has(key)) continue
        copies.set(key, [...(copies.get(key) ?? []), row.id])
    }
    return copies
}

// What each title has finished, read once per title for one check.
export type FinishedChapters = (mangaId: string) => Promise<ReadonlySet<string>>

// Keeps what was read, not the pending read, so a transaction never waits on a promise it did not start.
export function finishedChaptersOnce(): FinishedChapters {
    const read = new Map<string, ReadonlySet<string>>()
    return async mangaId => {
        const known = read.get(mangaId)
        if (known) return known
        const finished = await finishedChapterIds(mangaId)
        read.set(mangaId, finished)
        return finished
    }
}

// Whether everything the reader has on the title is also on other titles in the library: every chapter of it, by
// address key, and finished there wherever this title has any reading of it (finished progress, a history event,
// its last read chapter or last read address). A page bookmark, a downloaded chapter, a chapter left part way
// through, or reading on a chapter id the title has no row for (an import, a folded visit) is reading that lives
// only here. Anything it cannot prove counts as not held.
export async function chaptersHeldElsewhere(
    manga: LibraryManga,
    chapters: readonly ChapterRecord[],
    copies: ChapterCopies,
    finished: FinishedChapters = finishedChaptersOnce()
): Promise<boolean> {
    if (chapters.length === 0) return false
    // A read time with no chapter of this title behind it (pulled from another device, where the chapter row is
    // not, or with a link the store dropped) names a read this check cannot find.
    if (manga.lastReadAt !== undefined && !chapters.some(chapter => chapter.id === manga.lastReadChapterId)) {
        return false
    }
    if ((await db.pageBookmarks.where("mangaId").equals(manga.id).count()) > 0) return false
    if ((await db.downloads.where("mangaId").equals(manga.id).count()) > 0) return false
    const progress = await db.progress.where("mangaId").equals(manga.id).toArray()
    if (progress.some(row => !row.completed && row.pageIndex > 0)) return false
    const history = await db.historyEvents.where("mangaId").equals(manga.id).toArray()
    const mustBeFinished = new Set([
        ...progress.filter(row => row.completed).map(row => row.chapterId),
        ...history.map(event => event.chapterId),
        ...(manga.lastReadChapterId ? [manga.lastReadChapterId] : [])
    ])
    const chapterIds = new Set(chapters.map(chapter => chapter.id))
    if ([...mustBeFinished].some(id => !chapterIds.has(id))) return false
    const needs: { key: string | undefined; finished: boolean }[] = chapters.map(chapter => ({
        key: chapterAddressKey(chapter.url),
        finished: mustBeFinished.has(chapter.id)
    }))
    if (manga.lastReadChapterUrl) needs.push({ key: chapterAddressKey(manga.lastReadChapterUrl), finished: true })
    if (needs.some(need => need.key === undefined)) return false

    const copyIds = [...new Set(needs.flatMap(need => copies.get(need.key!) ?? []))]
    const copyRows = (await db.chapters.bulkGet(copyIds)).filter(
        (row): row is ChapterRecord => row !== undefined && row.mangaId !== manga.id
    )
    const holderIds = [...new Set(copyRows.map(row => row.mangaId))]
    const holders = new Set((await db.manga.bulkGet(holderIds)).filter(row => row !== undefined).map(row => row.id))
    const held = new Map<string, ChapterRecord[]>()
    for (const row of copyRows) {
        const key = chapterAddressKey(row.url)
        if (key === undefined || !holders.has(row.mangaId)) continue
        held.set(key, [...(held.get(key) ?? []), row])
    }
    // Each holder's finished chapters are read once, before the loop: a transaction that waits on a long run of
    // already settled promises is committed under it.
    const finishedBy = new Map<string, ReadonlySet<string>>()
    for (const holder of holders) finishedBy.set(holder, await finished(holder))
    return needs.every(need => {
        const rows = held.get(need.key!) ?? []
        if (rows.length === 0) return false
        return !need.finished || rows.some(row => finishedBy.get(row.mangaId)?.has(row.id) === true)
    })
}

async function finishedChapterIds(mangaId: string): Promise<ReadonlySet<string>> {
    const progress = await db.progress.where("mangaId").equals(mangaId).toArray()
    const history = await db.historyEvents.where("mangaId").equals(mangaId).toArray()
    return new Set([
        ...progress.filter(row => row.completed).map(row => row.chapterId),
        ...history.filter(event => event.type === "completed").map(event => event.chapterId)
    ])
}

// A clean-up's delete, decided in a read pass before other work (a backup). It re-reads inside a short
// transaction and removes the title only when its row, its chapters and what the account showed for it are what
// was seen, `stillRemovable` holds for them, and everything the reader has on it is still on other titles. The
// other titles' rows are looked up again by the ids the read pass found, each title's finished chapters read once.
// An edit, a read, a pull or a removal meanwhile keeps it.
export async function removeTitleIfUnchanged(
    seen: SeenTitle,
    copies: ChapterCopies,
    stillRemovable: StillRemovable
): Promise<boolean> {
    const mangaId = seen.manga.id
    return trackTitles([mangaId], () => removeRowIfUnchanged(seen, copies, stillRemovable), TITLE_STORES)
}

async function removeRowIfUnchanged(
    seen: SeenTitle,
    copies: ChapterCopies,
    stillRemovable: StillRemovable
): Promise<boolean> {
    const mangaId = seen.manga.id
    return db.transaction("rw", mangaTables(), async () => {
        const local = await db.manga.get(mangaId)
        if (!local || !sameRecord(local, seen.manga)) return false
        if (!sameRecord(await db.syncShadow.get(mangaId), seen.shadow)) return false
        const chapters = await db.chapters.where("mangaId").equals(mangaId).toArray()
        if (!sameRecord(chapters.map(chapter => chapter.id).sort(), [...seen.chapterIds].sort())) return false
        if (!stillRemovable(local, chapters)) return false
        if (!(await chaptersHeldElsewhere(local, chapters, copies))) return false
        await deleteMangaRows(local, mangaId)
        return true
    })
}

function sameRecord(a: unknown, b: unknown): boolean {
    return canonicalJson(a) === canonicalJson(b)
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, inner: unknown) =>
        inner && typeof inner === "object" && !Array.isArray(inner)
            ? Object.fromEntries(Object.entries(inner).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
            : inner
    )
}

export async function rekeyManga(
    oldId: string,
    next: LibraryManga,
    newSourceLink: SourceLinkRecord,
    { relinked = false }: { relinked?: boolean } = {}
): Promise<void> {
    await trackTitles([oldId, next.id], () => rekeyRows(oldId, next, newSourceLink, relinked), TITLE_STORES)
}

async function rekeyRows(
    oldId: string,
    next: LibraryManga,
    newSourceLink: SourceLinkRecord,
    relinked: boolean
): Promise<void> {
    await db.transaction(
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
            // The reader picked the site, so the title stays when the import that added it is undone.
            if (relinked && next.imported) next = { ...next, imported: touchedMark(next.imported) }
            if (next.id === oldId) {
                // Same ID - plain update, no migration needed
                await db.manga.put({ ...next, formerIds: formerIdsUnder(next.id, await db.manga.get(oldId)) })
                await db.sourceLinks.put(newSourceLink)
                return
            }
            // Check if canonical new ID already exists (duplicate created by a prior capture)
            const [left, existing] = await db.manga.bulkGet([oldId, next.id])
            const formerIds = formerIdsUnder(next.id, existing, left)
            // Both copies are at the new id now, so they share a source: the moving copy is the primary and
            // the one already there fills and advances it. A title relinked from another site numbers its
            // chapters that site's way, so the copy already there keeps its own positions.
            if (existing) {
                next = relinked
                    ? mergeRelinkedTitle(next, existing)
                    : mergeTitleRows(next, existing, { sameSource: true })
            }
            await db.manga.put({ ...next, formerIds })
            await db.manga.delete(oldId)
            // Delete old-source chapters - URLs are stale by definition after relink
            await db.chapters.where("mangaId").equals(oldId).delete()
            await db.sourceLinks.delete(oldId)
            await db.sourceLinks.put(newSourceLink)
            // Migrate history/progress/downloads/bookmarks to new id
            await db.progress.where("mangaId").equals(oldId).modify({ mangaId: next.id })
            await db.historyEvents.where("mangaId").equals(oldId).modify({ mangaId: next.id })
            await db.downloads.where("mangaId").equals(oldId).modify({ mangaId: next.id })
            await db.pageBookmarks.where("mangaId").equals(oldId).modify({ mangaId: next.id })
            const cover = await db.covers.get(oldId)
            if (cover && (await db.covers.get(next.id)) === undefined) {
                await db.covers.put({ ...cover, mangaId: next.id })
            }
            await db.covers.delete(oldId)
        }
    )
}

// A series the site moved to a new address. Unlike a relink it is the same list on the same site, so the
// chapter rows stay true and come along with everything else the title owns.
export async function moveMangaToNewAddress(
    oldId: string,
    next: LibraryManga,
    newSourceLink: SourceLinkRecord
): Promise<void> {
    await trackTitles(
        [oldId, next.id],
        () =>
            db.transaction("rw", mergeTables(), async () => {
                const chapters = await db.chapters.where("mangaId").equals(oldId).toArray()
                await rekeyManga(oldId, next, newSourceLink)
                await db.chapters.bulkPut(chapters.map(chapter => ({ ...chapter, mangaId: next.id })))
            }),
        TITLE_STORES
    )
}

// Re-file the titles tracked from a detected site under the source that now exists for it, once the user
// has followed the site. Ids change (the source id is part of the manga id) but chapter and progress ids
// stay as they are, so reading history, progress and bookmarks all survive; only their owner moves. The
// first list the followed source gives folds those rows into its own (see foldVisitRows). A title the
// followed source already has is merged into it instead. Returns how many titles moved.
// How the followed source names a title, read from one of its chapter addresses. Lets the move file a title
// under the id the followed source's own captures will use, which can differ from the detected slug. `holds` says which
// chapters are of the series, for a title that is moved to one with chapters of other series: chapter 4 of one is not
// chapter 4 of the other.
export type PromotedIdentity = (
    chapterUrl: string,
    title: LibraryManga
) => { sourceMangaId: string; mangaUrl: string; holds?: (chapterUrl: string) => boolean } | undefined

// A copy pulled from the account keeps the account's clock when it moves, so a newer copy of the same title on
// the account still wins over it. `removedHere` holds removals made here that have not reached the account yet,
// by title id: an older pulled copy does not bring such a title back, it goes with the removal. `only` leaves the other
// titles of the source where they are, for a source whose own titles get another id.
export type PromoteOptions = {
    fromSync?: boolean
    removedHere?: Readonly<Record<string, number>>
    only?: (title: LibraryManga) => boolean
}

export async function promoteDetectedManga(
    fromSourceId: string,
    toSourceId: string,
    identify?: PromotedIdentity,
    onMoved?: (fromId: string, toId: string) => unknown,
    options: PromoteOptions = {}
): Promise<number> {
    return holdPromotion(fromSourceId, async () => {
        let moved = 0
        const seen = new Set<string>()
        // A second look after the first sweep picks up a title a visit created while it ran.
        for (let pass = 0; pass < 3; pass++) {
            const rows = (await db.manga.where("sourceId").equals(fromSourceId).toArray()).filter(
                row => row.sourceMangaId && !seen.has(row.id) && (options.only?.(row) ?? true)
            )
            if (rows.length === 0) break
            for (const row of rows) {
                seen.add(row.id)
                const toId = await promoteOne(row.id, toSourceId, identify, options)
                if (toId === undefined) continue
                moved += 1
                if (toId !== row.id) await onMoved?.(row.id, toId)
            }
        }
        if (fromSourceId !== toSourceId) await retireEmptiedSource(fromSourceId, toSourceId)
        return moved
    })
}

// Once every title has left the detected source it is gone for the user, but its ranking rows and its place
// in the source order would keep it listed on Sources as an empty source ahead of the site that replaced it.
// The ranking rows go. The replacing site takes the earlier of the two places, and a name or ranking the user
// gave the detected source when it has none of its own.
async function retireEmptiedSource(fromSourceId: string, toSourceId: string): Promise<void> {
    await trackKeys("sourcePrefs", [fromSourceId, toSourceId], () => retireEmptiedSourceRows(fromSourceId, toSourceId))
}

async function retireEmptiedSourceRows(fromSourceId: string, toSourceId: string): Promise<void> {
    await db.transaction("rw", [db.manga, db.versions, db.sourcePrefs], async () => {
        if ((await db.manga.where("sourceId").equals(fromSourceId).count()) > 0) return
        await trackStores(["versions"], () => db.versions.where("sourceId").equals(fromSourceId).delete())
        const left = await db.sourcePrefs.get(fromSourceId)
        if (!left) return
        const taker = await db.sourcePrefs.get(toSourceId)
        const name = taker?.name ?? left.name
        const position = taker ? Math.min(taker.position, left.position) : left.position
        const ranked = Boolean(taker?.ranked || left.ranked)
        // The row's updatedAt decides sync conflicts, so it is only written when something changes: a no-op
        // write would win over a real edit made on another device.
        const unchanged =
            taker !== undefined &&
            taker.position === position &&
            taker.name === name &&
            Boolean(taker.ranked) === ranked
        if (!unchanged) {
            await db.sourcePrefs.put({
                ...(taker ?? {}),
                sourceId: toSourceId,
                position,
                ...(name !== undefined ? { name } : {}),
                ...(ranked ? { ranked: true as const } : {}),
                updatedAt: Date.now()
            })
        }
        await db.sourcePrefs.delete(fromSourceId)
    })
}

async function promoteOne(
    rowId: string,
    toSourceId: string,
    identify: PromotedIdentity | undefined,
    { fromSync = false, removedHere = {} }: PromoteOptions
): Promise<string | undefined> {
    return db.transaction(
        "rw",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.downloads,
            db.pageBookmarks,
            db.covers,
            db.versions,
            db.syncShadow
        ],
        async () => {
            // Read again inside the transaction: the title may have been removed, or written to, since the
            // sweep listed it, and moving a stale copy would bring a removed title back.
            const row = await db.manga.get(rowId)
            if (!row?.sourceMangaId) return undefined
            let sourceMangaId = row.sourceMangaId
            let mangaUrl = row.mangaUrl
            let holds: ((chapterUrl: string) => boolean) | undefined
            if (identify) {
                const own = await db.chapters.where("mangaId").equals(row.id).toArray()
                for (const url of [row.sourceUrl, ...own.slice(0, 4).map(c => c.url), row.mangaUrl]) {
                    const identity = url ? identify(url, row) : undefined
                    if (!identity) continue
                    ;({ sourceMangaId, mangaUrl, holds } = identity)
                    break
                }
            }
            // If the followed source names the title differently from the detected slug, a list captured
            // later can briefly mint a second `:chapter:` row under the new slug until the visit/list fold runs.
            // Acceptable and self-healing, so it is not reconciled here.
            const nextId = `${toSourceId}:manga:${sourceMangaId}`
            if (nextId === row.id && row.sourceId === toSourceId) return undefined
            // The old copy's ranking row (see versionIdFor); the moved title gets its own from the library.
            const oldVersionId = `${row.sourceId}:${row.sourceMangaId}`
            await trackKeys("versions", [oldVersionId], () => db.versions.delete(oldVersionId))
            return trackTitles(
                [row.id, nextId],
                () => promoteRow(row, nextId, toSourceId, sourceMangaId, mangaUrl, { fromSync, removedHere }, holds),
                TITLE_STORES
            )
        }
    )
}

// The rows a list of the source gave a title are named after the series. They take the new name with it, or the next list
// gives each of them once more. Returns the title as it is stored then.
async function renameListedChapters(
    row: LibraryManga,
    sourceMangaId: string,
    mangaUrl = row.mangaUrl
): Promise<LibraryManga> {
    const old = `${row.id.replace(":manga:", ":chapter:")}:`
    const renamed = (id: string) =>
        id.startsWith(old) ? `${row.sourceId}:chapter:${sourceMangaId}:${id.slice(old.length)}` : id
    const taken = new Set<string>()
    for (const chapter of await db.chapters.where("mangaId").equals(row.id).toArray()) {
        const { id } = chapter
        const chapterId = renamed(id)
        if (chapterId === id) continue
        if (await db.chapters.get(chapterId)) {
            taken.add(id)
            continue
        }
        await db.chapters.delete(id)
        await db.chapters.put({ ...chapter, id: chapterId })
        const progress = await db.progress.get(id)
        await db.progress.delete(id)
        if (progress) await db.progress.put({ ...progress, chapterId })
        const download = await db.downloads.get(id)
        await db.downloads.delete(id)
        if (download) await db.downloads.put({ ...download, chapterId })
        await db.historyEvents.where("chapterId").equals(id).modify({ chapterId })
        for (const mark of await db.pageBookmarks.where("chapterId").equals(id).toArray()) {
            await db.pageBookmarks.delete(mark.id)
            await db.pageBookmarks.put({ ...mark, id: `${chapterId}:${mark.pageIndex}`, chapterId })
        }
    }
    const next: LibraryManga = { ...row, sourceMangaId, ...(mangaUrl !== undefined ? { mangaUrl } : {}) }
    const nameNow = (id: string) => (taken.has(id) ? id : renamed(id))
    for (const key of ["lastReadChapterId", "latestChapterId"] as const) if (next[key]) next[key] = nameNow(next[key])
    if (next.latestWas?.id) next.latestWas = { ...next.latestWas, id: nameNow(next.latestWas.id) }
    await db.manga.put(next)
    return next
}

const ofAnySeries = (_chapterUrl: string): boolean => true

// The chapters of a title go under the source it is on now, but one of a site it was moved away from stays of that site.
const underSource = (title: LibraryManga, mangaId: string, sourceId: string) => (chapter: ChapterRecord) =>
    void Object.assign(chapter, { mangaId, ...(isOnAnotherSite(title, chapter) ? {} : { sourceId }) })

// The writes of promoteOne once the moved title's new id is known, inside promoteOne's transaction.
async function promoteRow(
    copy: LibraryManga,
    nextId: string,
    toSourceId: string,
    sourceMangaId: string,
    mangaUrl: string | undefined,
    { fromSync = false, removedHere = {} }: PromoteOptions,
    holds = ofAnySeries
): Promise<string> {
    const isRenamed = copy.sourceId === toSourceId
    const row = isRenamed ? await renameListedChapters(copy, sourceMangaId, mangaUrl) : copy
    const now = Date.now()
    const { addedAt, title } = row
    const link = (await db.sourceLinks.get(row.id)) ?? { url: row.sourceUrl, addedAt, updatedAt: addedAt }
    const siteFields = {
        sourceId: toSourceId,
        sourceMangaId,
        ...(mangaUrl !== undefined ? { mangaUrl } : {}),
        listBaselinePending: true,
        formerIds: formerIdsUnder(nextId, row)
    }
    const address = { mangaId: nextId, sourceId: toSourceId, url: mangaUrl ?? link.url, sourceMangaId, title }
    const siteLink = atNewAddress({ ...link, ...address }, now)
    // Another device added the site first, and pages opened here since filed the title under its detected name.
    if (nextId === row.id) {
        await db.manga.update(nextId, siteFields)
        await db.sourceLinks.put(siteLink)
        await db.chapters
            .where("mangaId")
            .equals(nextId)
            .modify(underSource(row, nextId, toSourceId))
        return nextId
    }
    const here = await db.manga.get(nextId)
    if (here) {
        const [held, shown] = await db.syncShadow.bulkGet([row.id, nextId])
        const isDated = held?.at !== undefined || shown?.at !== undefined
        // A copy pulled from the account keeps a value it changed later than the title here did. One left here by a pull
        // that stopped halfway gives only what the account has not seen: the title here is what became of it elsewhere.
        const values = fromSync
            ? laterCopyValues(
                  { ...here, ...(isDated ? { at: here.actedAt } : {}) } as unknown as SyncValues,
                  liveShadow(shown),
                  {
                      ...row,
                      clientUpdatedAt: row.updatedAt,
                      ...(isDated ? { at: row.actedAt ?? {} } : {})
                  } as unknown as SyncValues,
                  here.updatedAt
              )
            : liveShadow(shown) && !isRenamed
              ? foldedValues({ row, held }, { row: here, held: shown })
              : {}
        // The detected site and the followed one are the same site with the same numbering, so a
        // title the followed source already has takes what the detected copy read further, and the
        // chapters and progress it holds are carried over rather than dropped with the old row.
        await bringChapters(row, nextId, toSourceId, holds)
        const merged = await mergeMangaRecords(nextId, [row.id], { sameSite: true, takesAddress: isRenamed, holds })
        const times = standingTimes({ ...merged, ...values }, [here, row])
        await db.manga.update(nextId, {
            ...(values as Partial<LibraryManga>),
            ...linkHistory(({ ...merged, ...values } as LibraryManga).anilistId, [here, row]),
            ...(times ? { actedAt: times } : {}),
            listBaselinePending: true
        })
        await joinShadows(row.id, nextId)
        return nextId
    }
    const removedAt = removedHere[nextId]
    if (fromSync && removedAt !== undefined && removedAt >= row.updatedAt) {
        for (const table of [db.chapters, db.progress, db.historyEvents, db.downloads, db.pageBookmarks]) {
            await table.where("mangaId").equals(row.id).delete()
        }
        await db.covers.delete(row.id)
        await db.sourceLinks.delete(row.id)
        await db.manga.delete(row.id)
        return nextId
    }
    await db.manga.delete(row.id)
    await db.manga.put({ ...row, id: nextId, ...siteFields, updatedAt: fromSync ? row.updatedAt : now })
    await db.sourceLinks.delete(row.id)
    await db.sourceLinks.put(siteLink)
    await db.chapters
        .where("mangaId")
        .equals(row.id)
        .modify(underSource(row, nextId, toSourceId))
    await db.progress.where("mangaId").equals(row.id).modify({ mangaId: nextId })
    await db.historyEvents.where("mangaId").equals(row.id).modify({ mangaId: nextId })
    await db.downloads.where("mangaId").equals(row.id).modify({ mangaId: nextId })
    await db.pageBookmarks.where("mangaId").equals(row.id).modify({ mangaId: nextId })
    const cover = await db.covers.get(row.id)
    if (cover) {
        await db.covers.put({ ...cover, mangaId: nextId })
        await db.covers.delete(row.id)
    }
    return nextId
}

// The chapters of a title go to another title of the series. One that is there already takes only the read mark and
// the history.
async function bringChapters(from: LibraryManga, toId: string, sourceId: string, holds = ofAnySeries): Promise<void> {
    const kept = (await db.chapters.where("mangaId").equals(toId).toArray()).filter(({ url }) => holds(url))
    await remapExternalChapterProgress(from.id, kept)
    const canonicalOf = canonicalChapterIn(kept)
    await db.chapters
        .where("mangaId")
        .equals(from.id)
        .filter(chapter => !canonicalOf(chapter))
        .modify(underSource(from, toId, sourceId))
}

type FoldedSide = { row: LibraryManga; held: SyncShadow | undefined }

// The values of the reader's that stand when `from`, a copy of the title under an old id, goes into `to`.
function foldedValues({ row: from, held }: FoldedSide, { row: to, held: shown }: FoldedSide): Partial<LibraryManga> {
    const known = held && !held.gone ? { ...held, notes: noteBeforeMove(held, shown?.notes) ?? null } : undefined
    const isDated = held?.at !== undefined || shown?.at !== undefined
    const timesOf = ({ actedAt }: LibraryManga) => (isDated ? { at: actedAt ?? {} } : {})
    const standing = movedCopyValues(
        {
            values: { ...from, notes: ownNote(from.notes, held), ...timesOf(from) } as unknown as SyncValues,
            known,
            updatedAt: from.updatedAt,
            fromFile: !!from.notes && from.notes === from.fileNote
        },
        {
            values: { ...to, notes: ownNote(to.notes, shown), ...timesOf(to) } as unknown as SyncValues,
            shown: liveShadow(shown),
            updatedAt: to.updatedAt
        },
        { nowhere: hasNoSite(from) }
    )
    const values = Object.fromEntries(Object.entries(standing).map(([field, value]) => [field, value ?? undefined]))
    const { fileNote } = values["notes"] === to.notes ? to : from
    // On no site a title has no manual tracking of its own to keep either.
    const site = hasNoSite(to) && !hasNoSite(from) ? { manualTracking: from.manualTracking } : {}
    return { ...values, ...site, fileNote } as Partial<LibraryManga>
}

// On the account the title `fromId` is `toId` now. The one there keeps its id and what the account showed of it, and
// takes the other's address when the account names that one or it is the later one. The other gives it all the reader has
// on this device. Nothing changes when one of the two is gone. Otherwise it happens at once, so a worker stopped in
// between leaves both. `isSameSeries` unless the reader of another device merged it into another title or moved it to
// another site: then the chapters stay apart, and only what was read here since the account last showed it takes the
// title there further.
export async function foldMovedTitle(fromId: string, toId: string, isSameSeries = true): Promise<void> {
    const [fromSourceId = ""] = fromId.split(":manga:")
    // A visit being recorded on the old id finishes first, or it would write the title there again.
    await holdPromotion(fromSourceId, () =>
        trackTitles(
            [fromId, toId],
            () =>
                db.transaction("rw", mangaTables(), async () => {
                    const [from, to] = await db.manga.bulkGet([fromId, toId])
                    if (!from || !to) return
                    const [held, shown] = await db.syncShadow.bulkGet([fromId, toId])
                    if (isSameSeries && from.sourceId === to.sourceId && to.sourceMangaId)
                        await renameListedChapters(from, to.sourceMangaId)
                    const values = foldedValues({ row: from, held }, { row: to, held: shown })
                    const read = from.lastReadChapterNumber ?? -1
                    const isFurther = read > Math.max(to.lastReadChapterNumber ?? -1, held?.lastReadChapterNumber ?? -1)
                    if (isFurther && !isSameSeries && from.sourceId !== to.sourceId) {
                        const { lastReadChapterNumber, lastReadChapterUrl } = from
                        const lastReadAt = maxDefined(from.lastReadAt, to.lastReadAt)
                        const lastReadChapterId = undefined
                        Object.assign(values, {
                            lastReadChapterNumber,
                            lastReadChapterUrl,
                            lastReadAt,
                            lastReadChapterId
                        })
                    }
                    // One the reader moved to another site by hand keeps that site's numbering, which says nothing here.
                    const sameSite = isSameSeries && from.sourceId === fromSourceId
                    const listed = await chaptersOfTitles([fromId, toId])
                    if (isSameSeries) await bringChapters(from, toId, sameSite ? to.sourceId : from.sourceId)
                    // The account names the address of `from` for the title: the other device followed the series there.
                    // A place picked here that the account has not heard of yet is newer than that.
                    const isAtFrom =
                        !!from.sourceMangaId &&
                        shown?.accountPlace === placeAt(from.sourceId, from.sourceMangaId) &&
                        shown.sourceId === to.sourceId &&
                        shown.sourceMangaId === to.sourceMangaId
                    const merged = {
                        ...(await mergeMangaRecords(toId, [fromId], {
                            sameSite,
                            keepsAddress: !isAtFrom && isNumberedCopy(to.mangaUrl, from.mangaUrl),
                            takesAddress: isAtFrom,
                            listed
                        })),
                        ...values
                    }
                    const gave = ([...Object.keys(values), ...READ_GROUP.fields] as (keyof LibraryManga)[]).some(
                        field => !same(merged[field], to[field])
                    )
                    const times = standingTimes(merged, [from, to])
                    await db.manga.update(toId, {
                        ...values,
                        ...linkHistory({ ...merged, ...values }.anilistId, [to, from]),
                        ...(times ? { actedAt: times } : {}),
                        ...(gave ? { updatedAt: Math.max(from.updatedAt, to.updatedAt) } : {})
                    })
                    await deleteOwnVersion(from, fromId)
                    await joinShadows(fromId, toId)
                    await db.syncShadow.delete(fromId)
                }),
            TITLE_STORES
        )
    )
}

// Merges one or more "loser" duplicate manga records into a single surviving
// "primary" record. Modeled on rekeyManga's transaction shape and row
// re-pointing pattern (progress/historyEvents/downloads/pageBookmarks are
// re-pointed via modify(), not copied - safe because a loser's chapters have
// different chapter ids than the primary's, so there's no key collision on
// tables keyed by chapterId), but unlike rekeyManga this never deletes the
// primary's own chapters - only each loser's chapters/sourceLinks/manga rows,
// since a merge (unlike a relink) doesn't invalidate the surviving side.
//
// `sameSite` says the losers are the same physical site as the primary under another source id (a detected
// site that has since been followed): their numbering is identical, so positions are maxed as for a
// same-source duplicate instead of being treated as foreign. `takesAddress` says the loser has the address its site gives
// the series now, `keepsAddress` that the primary has it. `holds` picks the chapters of the losers' series from a primary that has those of another one too.
// `listed` are the chapters of both as they were, when the caller has moved them already.
type MergeOptions = {
    sameSite?: boolean
    placedAt?: number
    takesAddress?: boolean
    keepsAddress?: boolean | undefined
    holds?: (chapterUrl: string) => boolean
    listed?: ChapterRecord[]
}
const chaptersOfTitles = (ids: string[]) => db.chapters.where("mangaId").anyOf(ids).toArray()

export async function mergeMangaRecords(
    primaryId: string,
    loserIds: string[],
    options: MergeOptions = {}
): Promise<LibraryManga> {
    return trackTitles([primaryId, ...loserIds], () => mergeRows(primaryId, loserIds, options), TITLE_STORES)
}

// A copy with its latest as the chapters of the title it is merged into have it.
async function withLatestOn(
    chapters: ChapterRecord[],
    canonicalOf: ReturnType<typeof canonicalChapterIn>,
    copy: LibraryManga
): Promise<LibraryManga> {
    const own = await db.chapters.where("mangaId").equals(copy.id).toArray()
    const moves = new Map(
        own.flatMap(row => {
            const next = canonicalOf(row)
            return next ? [[row.id, next]] : []
        })
    )
    return { ...copy, ...followLatest(copy, moves, [...own, ...chapters]) }
}

async function mergeRows(primaryId: string, loserIds: string[], options: MergeOptions): Promise<LibraryManga> {
    return db.transaction(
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
            const primary = await db.manga.get(primaryId)
            if (!primary) throw new Error(`Cannot merge duplicates: primary manga "${primaryId}" does not exist`)

            let merged: LibraryManga = primary
            const { holds = ofAnySeries } = options

            // A stale/already-removed id (e.g. two merge calls racing on the same group)
            // shouldn't abort the whole merge - just skip it via the filter below.
            const loserRecords = (
                await Promise.all(loserIds.filter(id => id !== primaryId).map(id => db.manga.get(id)))
            ).filter((l): l is LibraryManga => l !== undefined)
            // Same-source losers must be processed before cross-source losers: `merged`
            // evolves per-iteration, so gating on `loser.sourceId === merged.sourceId` isn't
            // enough - if a cross-source loser fills an empty slot first, a later same-source
            // loser's legitimate max could carry that cross-source loser's inflated number
            // alongside a live id, since the id-carry fill condition would already be cleared.
            // Sorting relative to the site the merge ends on avoids that: the PRIMARY's, or the first copy's
            // that has one when the primary is on none.
            const { sourceId: site } = [primary, ...loserRecords].find(copy => !hasNoSite(copy)) ?? primary
            const isOnSite = ({ sourceId }: LibraryManga) => options.sameSite === true || sourceId === site
            loserRecords.sort((a, b) => Number(isOnSite(b)) - Number(isOnSite(a)))
            const copies = [primary, ...loserRecords]
            const listed = options.listed ?? (await chaptersOfTitles(copies.map(({ id }) => id)))

            for (const loser of loserRecords) {
                const loserId = loser.id
                // Chapter numbers are only comparable within a single source (see chapterNumberingUnreliable):
                // within one, the further position wins; across sources the primary's stays and a loser's only
                // fills a title with none (mergeTitleRows).
                const { sourceId } = merged
                const sameSource =
                    options.sameSite === true || loser.sourceId === sourceId || hasNoSite(loser) || hasNoSite(merged)
                const held = await db.chapters.where("mangaId").equals(primaryId).toArray()
                const primaryChapters = held.filter(({ url }) => holds(url))
                const canonicalOf = canonicalChapterIn(primaryChapters)
                const copy = sameSource ? await withLatestOn(primaryChapters, canonicalOf, loser) : loser
                merged = mergeTitleRows(merged, copy, { sameSource })
                const link = merged.sourceId === sourceId ? undefined : await db.sourceLinks.get(loserId)
                if (link) await db.sourceLinks.put({ ...link, mangaId: primaryId })

                // A same-source copy numbers its chapters like the primary: carry each chapter's read mark and
                // history onto the primary's matching chapter, and keep the copy's chapters the primary does not
                // list (often the newest ones, read at the series' new address) instead of deleting them.
                if (sameSource) {
                    await remapExternalChapterProgress(loserId, primaryChapters)
                    for (const chapter of await db.chapters.where("mangaId").equals(loserId).toArray()) {
                        if (!canonicalOf(chapter)) {
                            await db.chapters.update(chapter.id, { mangaId: primaryId })
                        }
                    }
                }

                // A copy started at the series' new address holds the address that still works; the primary
                // keeps its id but follows the series there, so the next visit and update check land on it.
                const isSameSite = loser.sourceId === primary.sourceId && !options.keepsAddress
                if (isSameSite && loser.mangaUrl && loser.mangaUrl !== merged.mangaUrl) {
                    const readLater =
                        loser.lastReadAt !== undefined &&
                        (primary.lastReadAt === undefined || loser.lastReadAt > primary.lastReadAt)
                    const listedThere = primaryChapters.some(chapter => sameHostSlug(chapter.url, loser.mangaUrl!))
                    const addedLater = loser.addedAt > primary.addedAt && primary.lastReadAt === undefined
                    if (options.takesAddress || readLater || listedThere || addedLater) {
                        merged = {
                            ...merged,
                            mangaUrl: loser.mangaUrl,
                            ...(loser.sourceMangaId ? { sourceMangaId: loser.sourceMangaId } : {}),
                            ...(loser.sourceUrl ? { sourceUrl: loser.sourceUrl } : {})
                        }
                        const link = await db.sourceLinks.get(primaryId)
                        if (link) {
                            const { mangaUrl: url, sourceMangaId } = loser
                            await db.sourceLinks.put(
                                atNewAddress({ ...link, url, ...(sourceMangaId ? { sourceMangaId } : {}) })
                            )
                        }
                    }
                }

                // Re-point (not copy) dependent rows onto the primary's id.
                await db.progress.where("mangaId").equals(loserId).modify({ mangaId: primaryId })
                await db.historyEvents.where("mangaId").equals(loserId).modify({ mangaId: primaryId })
                await db.downloads.where("mangaId").equals(loserId).modify({ mangaId: primaryId })
                await db.pageBookmarks.where("mangaId").equals(loserId).modify({ mangaId: primaryId })

                // Covers are keyed by mangaId and never re-resolved for ids that already have
                // one (see the backfill handler's skip condition) - carry the loser's blob when
                // the primary has none, then drop the loser's row so merge doesn't orphan blobs
                // (removeManga now cleans these up too, on plain removal).
                const loserCover = await db.covers.get(loserId)
                if (loserCover && (await db.covers.get(primaryId)) === undefined) {
                    await db.covers.put({ ...loserCover, mangaId: primaryId })
                }
                await db.covers.delete(loserId)

                // Loser chapters are stale by definition once its progress/history
                // point at the primary - same reasoning rekeyManga uses for the old
                // source's chapters after a relink.
                await db.chapters.where("mangaId").equals(loserId).delete()
                await db.sourceLinks.delete(loserId)
                await db.manga.delete(loserId)
            }

            // The position-adoption above can leave latestChapterId/lastReadChapterId
            // pointing at a loser's chapter row that this same transaction just deleted.
            // library:merge calls mergeMangaRecords directly (no fixupDanglingChapterIds
            // afterwards, unlike applyCleanupGroup), so repair dangling ids here against
            // the surviving chapter set: prefer the survivor matching the stored number,
            // else the highest-numbered survivor. Only repoint when a replacement exists,
            // so a merge of records with no persisted chapter rows keeps its ids as-is.
            const survivingChapters = await db.chapters.where("mangaId").equals(primaryId).toArray()
            if (survivingChapters.length > 0) {
                const survivingIds = new Set(survivingChapters.map(c => c.id))
                const highestNumbered = survivingChapters
                    .filter(c => isNumberedChapter(c.sortKey))
                    .reduce<
                        ChapterRecord | undefined
                    >((max, c) => (!max || c.sortKey > max.sortKey ? c : max), undefined)
                const repoint = (id: string, number: number | undefined): string => {
                    if (survivingIds.has(id)) return id
                    const numbered = number !== undefined ? survivingChapters.filter(c => c.sortKey === number) : []
                    const byNumber = numbered.find(c => holds(c.url)) ?? numbered[0]
                    return (byNumber ?? highestNumbered)?.id ?? id
                }
                merged = {
                    ...merged,
                    ...(merged.latestChapterId !== undefined
                        ? { latestChapterId: repoint(merged.latestChapterId, merged.latestChapterNumber) }
                        : {}),
                    ...(merged.lastReadChapterId !== undefined
                        ? { lastReadChapterId: repoint(merged.lastReadChapterId, merged.lastReadChapterNumber) }
                        : {})
                }
            }

            // The read address can be one of the site's that the title no longer has. It becomes the one of the chapter as
            // the title lists it, or none: other devices would open the old one and add the series again. One on
            // another site stays, it can be the only one there is, and so does one that the copy the title is at lists
            // itself, or that has the number a site puts behind the name since.
            const { mangaUrl, lastReadChapterNumber, lastReadChapterUrl } = merged
            const home = copies.find(copy => copy.mangaUrl === mangaUrl)
            const own = new Set(listed.filter(({ mangaId }) => mangaId === home?.id).map(({ url }) => url))
            const isLeft = (url: string) =>
                !own.has(url) &&
                !startsWithUrlPrefix(url, mangaUrl ?? url) &&
                copies.some(
                    copy =>
                        isOnSite(copy) &&
                        copy.mangaUrl &&
                        startsWithUrlPrefix(url, copy.mangaUrl) &&
                        !isNumberedCopy(copy.mangaUrl, mangaUrl)
                )
            if (lastReadChapterUrl && isLeft(lastReadChapterUrl)) {
                const rows = survivingChapters.filter(
                    row =>
                        row.sortKey === lastReadChapterNumber &&
                        holds(row.url) &&
                        !isLeft(row.url) &&
                        !isOnAnotherSite(merged, row)
                )
                // Two languages or two parts can have the number. Nothing says which of them was read then.
                const read = new Set(rows.map(({ url }) => url)).size === 1 ? rows[0] : undefined
                merged = { ...merged, ...(read && readUpTo(read)) }
                if (!read) delete merged.lastReadChapterUrl
            }

            // Undoing the import that added this title brings back the ones merged into it, so it can go then.
            if (loserRecords.length > 0 && isAsImported(primary)) {
                const from = [...(primary.imported!.from ?? []), ...loserRecords.map(loser => loser.id)]
                merged = { ...merged, imported: { ...primary.imported!, as: readerValues(merged), from } }
            }

            // A merge the user made is an edit of the whole row, as a relink is: its clock moves with the placement,
            // so a re-add of it after another device's removal is newer than that removal on the account too.
            if (options.placedAt !== undefined) {
                merged = {
                    ...merged,
                    placedAt: options.placedAt,
                    updatedAt: Math.max(merged.updatedAt, options.placedAt)
                }
            }
            const times = standingTimes(merged, copies, options.placedAt)
            // Later than the last one it is known to have had, also when that was on a device with a faster clock.
            const joined =
                options.placedAt === undefined
                    ? times
                    : { ...times, joined: Math.max(options.placedAt, (times?.joined ?? 0) + 1) }
            merged = withTimes(merged, joined)
            await db.manga.put(merged)
            return merged
        }
    )
}

// Applies one cleanup group: remaps each loser's external-chapter progress/history
// onto the freshly-resolved canonical chapter list, merges the losers into the
// canonical manga record, then fixes up any dangling chapter-id left by the merge -
// all inside ONE parent transaction, so a concurrent capture/track for a
// soon-to-be-deleted loser can't slip data in between steps and get silently dropped.
//
// mergeMangaRecords opens its own db.transaction("rw", [...]) internally using the
// exact same 8 tables (in the same "rw" mode) as the outer transaction below. Dexie
// tracks the "current transaction" via an ambient zone (PSD), so a nested
// db.transaction() call whose tables/mode are a subset of the already-open outer
// transaction joins it instead of opening a second, independent one - see Dexie's
// transaction-scope docs. database.test.ts's cleanup-apply tests exercise this nesting
// directly against fake-indexeddb to confirm it doesn't throw in practice.
export async function applyCleanupGroup(
    canonicalId: string,
    loserIds: string[],
    canonicalChapters: ChapterRecord[]
): Promise<LibraryManga> {
    return trackTitles(
        [canonicalId, ...loserIds],
        () =>
            db.transaction("rw", mergeTables(), async () => {
                const translatedChapters: ChapterRecord[] = []
                for (const loserId of loserIds) {
                    translatedChapters.push(...(await remapExternalChapterProgress(loserId, canonicalChapters)))
                }
                const merged = await mergeMangaRecords(canonicalId, loserIds)
                await fixupDanglingChapterIds(merged.id, canonicalChapters, translatedChapters)
                return (await db.manga.get(merged.id)) ?? merged
            }),
        TITLE_STORES
    )
}

// Sets or clears (undefined) a title's note, stamping updatedAt so the account-sync push selects it.
// Reports the change once it commits; a title that is gone writes and reports nothing.
export async function setMangaNote(mangaId: string, note: string | undefined): Promise<void> {
    await afterCommit(async record => {
        const now = Date.now()
        const values = { notes: note, ...actedAt(["notes"], now), updatedAt: now }
        const updated = await db.manga.update(mangaId, values as Partial<LibraryManga>)
        if (updated > 0) record({ table: "manga", ids: [mangaId], fields: ["notes", "updatedAt"] })
    })
}

// Bulk-adds imported library entries (e.g. an AniList list pull), skipping any that
// duplicate a title already in the library so a re-import never clobbers a live entry.
// Title dedup recomputes normalizeTitle(title) on both sides: several write paths store
// normalizedTitle under weaker rules (no trim/collapse/locale), so keying off the stored
// field would miss a "Solo Leveling " vs "Solo Leveling" match and duplicate it. Against
// the EXISTING library a title collision skips; within a single batch only identity
// (anilistId / workId / id) dedups, so two DISTINCT media that happen to share a normalized title
// both import. When a candidate carries an anilistId but the colliding existing entry has
// none, the id is backfilled onto that entry rather than dropped. Runs in one transaction
// so the existence check and the writes can't interleave with a concurrent import.
export type ImportGroup = "new" | "progress" | "updated" | "unchanged" | "possible" | "invalid"

export type ImportPlanRow = {
    title: string
    group: ImportGroup
    // The library row the title ended on: its own new one, or the one it matched. Absent when it has none.
    mangaId?: string
    from?: number
    to?: number
}

export type ImportPlan = {
    rows: ImportPlanRow[]
    counts: Record<ImportGroup, number>
}

export type ImportMergeOptions = {
    // Compute the plan without writing anything (the import preview).
    dryRun?: boolean
    // A match in the library takes the file's categories, notes and empty-field fills.
    mergeMatches?: boolean
    // A match also takes the file's read progress when the file is ahead. Never lowers.
    raiseProgress?: boolean
    // The restore point made before this import.
    point?: number | undefined
}

const finitePositive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0

// Two copies of one title in the same file as one row, under the id the first one has. The copy read further leads,
// and what only the other one holds (its note, status, categories, cover) is kept too.
function joinCopies(first: LibraryManga, second: LibraryManga): LibraryManga {
    const readTo = (copy: LibraryManga) => copy.lastReadChapterNumber ?? -1
    const [lead, other] = readTo(second) > readTo(first) ? [second, first] : [first, second]
    const { readingStatus, ...joined } = mergeTitleRows(lead, other, { sameSource: true })
    const coverUrl = lead.coverUrl ?? other.coverUrl
    const isOver = isDefaultStatus({ ...joined, readingStatus }) && finitePositive(joined.lastReadChapterNumber)
    return {
        ...joined,
        id: first.id,
        sourceId: first.sourceId,
        sourceUrl: first.sourceUrl,
        status: lead.status === "unknown" ? other.status : lead.status,
        ...(coverUrl !== undefined ? { coverUrl } : {}),
        // A plan to read that one copy never left is over once the other was read.
        ...(readingStatus !== undefined && !isOver ? { readingStatus } : {})
    }
}

// Rows of one file that land on the same id are one title, so a title listed twice never imports as two rows.
function collapseImportBatch(candidates: LibraryManga[]): LibraryManga[] {
    const byId = new Map<string, LibraryManga>()
    for (const c of candidates) {
        const prev = byId.get(c.id)
        byId.set(c.id, prev ? joinCopies(prev, c) : c)
    }
    return [...byId.values()]
}

// What an import changes on a title already in the library: categories union, notes appended,
// empty cover/genres/status filled, and (when asked) read progress moved up. Existing values
// always win otherwise, so an import never reverts a relink or a later read.
function importPatch(
    existing: LibraryManga,
    candidate: LibraryManga,
    raiseProgress: boolean
): { patch: Partial<LibraryManga>; progress?: { from?: number; to: number } } {
    const patch: Partial<LibraryManga> = {}
    const categories = [...new Set([...(existing.categories ?? []), ...(candidate.categories ?? [])])]
    if (categories.length > (existing.categories?.length ?? 0)) patch.categories = categories
    const note = candidate.notes?.trim()
    if (note && !(existing.notes ?? "").includes(note)) {
        patch.notes = existing.notes ? `${existing.notes}\n\n${note}` : note
    }
    if (existing.coverUrl === undefined && candidate.coverUrl !== undefined) patch.coverUrl = candidate.coverUrl
    if (existing.genres === undefined && candidate.genres !== undefined) patch.genres = candidate.genres
    if (existing.status === "unknown" && candidate.status !== "unknown") patch.status = candidate.status
    const hasRead = existing.lastReadChapterNumber !== undefined
    const fileStamp = candidate.readingStatusUpdatedAt
    const clearedAt = existing.readingStatusUpdatedAt
    if (
        existing.readingStatus === undefined &&
        candidate.readingStatus !== undefined &&
        !(candidate.readingStatus === "planning" && hasRead) &&
        !(fileStamp !== undefined && clearedAt !== undefined && fileStamp < clearedAt)
    ) {
        // The status comes with the file's own stamp: a status out of an old file is not a change made now, so
        // it is never stamped now. A file without a stamp leaves the stored one, so the status clock never goes
        // back, and a file status older than this title's own clear stays out.
        patch.readingStatus = candidate.readingStatus
        if (fileStamp !== undefined) patch.readingStatusUpdatedAt = fileStamp
    }
    const to = candidate.lastReadChapterNumber
    const from = existing.lastReadChapterNumber
    if (raiseProgress && finitePositive(to) && (from === undefined || !Number.isFinite(from) || to > from)) {
        patch.lastReadChapterNumber = to
        if (existing.latestChapterNumber === undefined || existing.latestChapterNumber < to) {
            patch.latestChapterNumber = to
        }
        const at = maxDefined(existing.lastReadAt, candidate.lastReadAt)
        if (at !== undefined) patch.lastReadAt = at
        return { patch, progress: { ...(from !== undefined ? { from } : {}), to } }
    }
    return { patch }
}

// Plan an import against the live library and, unless dryRun, write it. The preview and the real
// import run this same code, so what the preview shows is what the import does. Matching: row id,
// anilistId or workId first, then a distinctive normalized title. A short shared name ("86") is too
// weak to call the same work, so it is reported as a possible match and left alone.
export async function mergeImportedManga(
    candidates: LibraryManga[],
    options: ImportMergeOptions = {}
): Promise<ImportPlan> {
    const { dryRun = false, mergeMatches = false, raiseProgress = false, point } = options
    const stores = [db.manga, db.chapters, db.progress, db.historyEvents, db.pageBookmarks, db.workOverrides]
    const removed = await removedPlaces()
    const plan = await db.transaction("rw", stores, async () => {
        const all = await db.manga.toArray()
        const byId = new Map(all.map(m => [m.id, m]))
        // A lab sample is not the user's title: it never stands in for one they import, so the import gets its
        // own row and the update cleanup can drop the sample without taking the user's work with it.
        const existing = all.filter(m => !isStillSample(m))
        const byAnilist = new Map<number, LibraryManga>()
        const byWork = new Map<string, LibraryManga>()
        const byTitle = new Map<string, LibraryManga>()
        for (const m of existing) {
            if (m.anilistId !== undefined && !byAnilist.has(m.anilistId)) byAnilist.set(m.anilistId, m)
            if (m.workId && !byWork.has(m.workId)) byWork.set(m.workId, m)
            const key = normalizeTitle(m.title)
            if (!byTitle.has(key)) byTitle.set(key, m)
        }
        const toWrite = new Map<string, LibraryManga>()
        // The id of the row about to be written, by the ids and the name other copies of the title share with it.
        const pendingByAnilist = new Map<number, string>()
        const pendingByWork = new Map<string, string>()
        const pendingByTitle = new Map<string, string>()
        const write = (row: LibraryManga) => {
            toWrite.set(row.id, row)
            if (row.anilistId !== undefined) pendingByAnilist.set(row.anilistId, row.id)
            if (row.workId !== undefined) pendingByWork.set(row.workId, row.id)
        }
        const joinPending = (pending: LibraryManga, candidate: LibraryManga) => {
            write(joinCopies(pending, candidate))
            rows.push({ title: candidate.title, group: "unchanged", mangaId: pending.id })
        }
        const patches = new Map<string, Partial<LibraryManga>>()
        const rows: ImportPlanRow[] = []
        const now = Date.now()

        const applyMatch = (match: LibraryManga, candidate: LibraryManga) => {
            if (!mergeMatches) {
                rows.push({ title: candidate.title, group: "unchanged", mangaId: match.id })
                return
            }
            const { patch, progress } = importPatch(
                { ...match, ...patches.get(match.id) } as LibraryManga,
                candidate,
                raiseProgress
            )
            if (Object.keys(patch).length === 0) {
                rows.push({ title: candidate.title, group: "unchanged", mangaId: match.id })
                return
            }
            patches.set(match.id, { ...patches.get(match.id), ...patch })
            rows.push(
                progress
                    ? { title: candidate.title, group: "progress", mangaId: match.id, ...progress }
                    : { title: candidate.title, group: "updated", mangaId: match.id }
            )
        }

        for (const raw of collapseImportBatch(candidates)) {
            // Every row written here must also pass the restore schema, or a later backup and
            // restore silently drops it.
            const candidate = sanitizeMangaRow(raw) as LibraryManga
            if (!libraryMangaSchema.safeParse(candidate).success) {
                rows.push({ title: String(raw.title ?? ""), group: "invalid" })
                continue
            }
            const sameIdHere =
                (candidate.anilistId !== undefined ? pendingByAnilist.get(candidate.anilistId) : undefined) ??
                (candidate.workId !== undefined ? pendingByWork.get(candidate.workId) : undefined)
            if (sameIdHere !== undefined) {
                joinPending(toWrite.get(sameIdHere)!, candidate)
                continue
            }
            const strong =
                byId.get(candidate.id) ??
                (candidate.anilistId !== undefined ? byAnilist.get(candidate.anilistId) : undefined) ??
                (candidate.workId !== undefined ? byWork.get(candidate.workId) : undefined)
            if (strong) {
                applyMatch(strong, candidate)
                continue
            }
            const titleKey = normalizeTitle(candidate.title)
            const titleMatch = byTitle.get(titleKey)
            if (titleMatch) {
                // A short shared name, or the same name on two different AniList works / Works, is not
                // enough to call it the same title.
                if (!isDistinctiveName(candidate.title) || isDifferentWork(titleMatch, candidate)) {
                    rows.push({ title: candidate.title, group: "possible" })
                    continue
                }
                if (candidate.anilistId !== undefined && titleMatch.anilistId === undefined) {
                    patches.set(titleMatch.id, {
                        ...patches.get(titleMatch.id),
                        anilistId: candidate.anilistId
                    })
                    byAnilist.set(candidate.anilistId, titleMatch)
                }
                applyMatch(titleMatch, candidate)
                continue
            }
            // The same title twice in one file under different ids (one copy tracked, one not) is one
            // title: fold the later copy into the pending row instead of writing two.
            const pending = toWrite.get(pendingByTitle.get(titleKey) ?? "")
            // Two different works that share a name in one file (a manga and its novel) both import.
            if (pending && isDistinctiveName(candidate.title) && !isDifferentWork(pending, candidate)) {
                joinPending(pending, candidate)
                continue
            }
            write(candidate)
            if (!pendingByTitle.has(titleKey)) pendingByTitle.set(titleKey, candidate.id)
            rows.push({ title: candidate.title, group: "new", mangaId: candidate.id })
        }

        const counts: Record<ImportGroup, number> = {
            new: 0,
            progress: 0,
            updated: 0,
            unchanged: 0,
            possible: 0,
            invalid: 0
        }
        for (const row of rows) counts[row.group]++
        if (dryRun) return { rows, counts }

        return trackTitles([...patches.keys(), ...toWrite.keys()], async () => {
            const changed = point === undefined ? [] : all.filter(row => patches.has(row.id) && isAsImported(row))
            const untouched = changed.length > 0 ? untouchedImports(changed, await storedUses()) : undefined
            for (const [id, patch] of patches) {
                const update: Partial<LibraryManga> = { ...patch }
                // The read number and its chapter id move together: point the id at the furthest cached
                // chapter at or below the new number, or clear it so no stale id outlives the number.
                if (patch.lastReadChapterNumber !== undefined) {
                    const chapters = await db.chapters.where("mangaId").equals(id).toArray()
                    ;(update as Record<string, unknown>).lastReadChapterId = matchReadChapterId(
                        chapters,
                        patch.lastReadChapterNumber
                    )
                    const row = chapterReadAs(byId.get(id)!, chapters, patch.lastReadChapterNumber)
                    if (row) Object.assign(update, readUpTo(row))
                    const title = patch.latestChapterNumber !== undefined && (await db.manga.get(id))
                    if (title) Object.assign(update, applyNumber(title, patch.latestChapterNumber, chapters, now))
                }
                if (
                    patch.lastReadChapterNumber !== undefined ||
                    patch.categories ||
                    patch.notes ||
                    patch.readingStatus
                ) {
                    update.updatedAt = now
                    Object.assign(update, actedAt(actsIn(patch), now))
                }
                const mark = untouched?.get(id)
                if (mark) update.imported = renewedMark(mark, { ...byId.get(id)!, ...update })
                await db.manga.update(id, update)
            }
            if (toWrite.size > 0) await db.manga.bulkPut([...toWrite.values()].map(row => markImported(row, point)))
            await removed.giveTo([...toWrite.keys()])
            return { rows, counts }
        })
    })
    await removed.settled()
    return plan
}

// Additive import used by single-title adds and the AniList list import: new rows only, an existing
// match is left as it is (apart from an anilistId backfill on a distinctive title).
export async function addImportedManga(candidates: LibraryManga[]): Promise<{ imported: number; skipped: number }> {
    const { counts } = await mergeImportedManga(candidates)
    return { imported: counts.new, skipped: candidates.length - counts.new }
}

// Adds one title, or finds the row it already has, by the same matching as an import. `mangaId` is absent when
// the title has no row: a title here only shares its short name, or belongs to another work.
export async function addOrFindTitle(candidate: LibraryManga): Promise<{ mangaId?: string; added: boolean }> {
    const { rows } = await mergeImportedManga([candidate])
    const row = rows[0]
    return { added: row?.group === "new", ...(row?.mangaId !== undefined ? { mangaId: row.mangaId } : {}) }
}

// Whether a title other than the link's own is on the series the link points at: by the site's id for it, or by
// its page's address where a row holds no id.
async function seriesHasTitle({ mangaId, sourceId, sourceMangaId, url }: SourceLinkRecord): Promise<boolean> {
    const page = (address: string | undefined) => address?.replace(/\/$/, "")
    const onSource = await db.manga.where("sourceId").equals(sourceId).toArray()
    return onSource.some(
        m =>
            m.id !== mangaId &&
            !isStillSample(m) &&
            (m.sourceMangaId && sourceMangaId ? m.sourceMangaId === sourceMangaId : page(m.mangaUrl) === page(url))
    )
}

// library:switch - swap a title's source: put the new mirror's chapter rows in the
// place of the old one's (see replaceList), and update the manga's source/latest fields plus
// its source link, all in one transaction. Returns whether it was written: not when the title is gone, or, given
// `onlyIf`, when that refuses the title as it is now or another title is already on the series it would move to.
export async function switchMangaSource(input: {
    mangaId: string
    sourceId: string
    chapters: ChapterRecord[]
    mangaPatch: Partial<LibraryManga>
    numberingUnreliable: boolean
    sourceLink: SourceLinkRecord
    onlyIf?: (manga: LibraryManga) => boolean
    // The site was found, not picked, so undoing the import that added the title still takes it out.
    found?: boolean
}): Promise<boolean> {
    let written = false
    await trackTitles(
        [input.mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                // library:switch fetches the new mirror's list over the network before this write, so
                // re-check: a concurrent library:remove would otherwise leave orphan chapters AND an
                // orphan source link (the latter silently drops the title from update checks).
                const current = await db.manga.get(input.mangaId)
                if (current === undefined) return
                if (input.onlyIf && (!input.onlyIf(current) || (await seriesHasTitle(input.sourceLink)))) return
                const old = (await rowsOfTitle(current)).filter(c => c.sourceId !== input.sourceId)
                await replaceList(current, old, input.chapters)
                const formerIds = formerIdsAfterChange(current, input.mangaPatch)
                await db.manga.update(input.mangaId, { ...input.mangaPatch, formerIds })
                await db.manga.update(input.mangaId, {
                    manualTracking: undefined,
                    latestWas: undefined
                } as unknown as Partial<LibraryManga>)
                await db.manga.update(input.mangaId, {
                    chapterNumberingUnreliable: input.numberingUnreliable ? true : undefined
                } as Partial<LibraryManga>)
                const pickedAt = input.found ? undefined : input.sourceLink.updatedAt
                await db.manga.update(input.mangaId, {
                    ...actedAt(["source", "manualTracking"], pickedAt)
                } as Partial<LibraryManga>)
                await db.sourceLinks.put(input.sourceLink)
                if (current.imported && (!input.found || isAsImported(current))) {
                    const as = readerValues((await db.manga.get(input.mangaId))!)
                    await db.manga.update(input.mangaId, {
                        imported: input.found ? { ...current.imported, as } : touchedMark(current.imported)
                    })
                }
                written = true
            }),
        [...CHAPTER_STORES, "sourceLinks"]
    )
    return written
}

// Whether a list that ends lower than the title's latest still goes on past what was held of it: that latest was a wrong
// chapter, now gone from the list.
function goesOn(
    listed: readonly ChapterRecord[],
    end: ChapterRecord,
    held: readonly ChapterRecord[],
    latestIds: readonly (string | undefined)[]
): boolean {
    const top = held.reduce((top, { sortKey }) => (sortKey > top && sortKey <= end.sortKey ? sortKey : top), -1)
    return top < end.sortKey && listed.some(c => c.sortKey === top) && held.some(row => latestIds.includes(row.id))
}

// updates:check per-title write - store the freshly-listed chapters (optionally
// purging stale MangaHub rows), and re-point the manga's latest-chapter fields on
// an id change. Returns whether the latest chapter genuinely ADVANCED (a higher
// number, or an unnumberable chapter) - the caller uses that to count the title as
// updated. An id change with a same-or-lower number is a
// re-slug / post-merge correction, still written, but not reported as an update.
// purgeStaleMangahub is injected (not imported) to keep the core free of an
// import of features/updates/chapter-cache; it runs inside this transaction.
//
// profileListed: the list came from a site profile, whose regex read of one page can stop short of what the
// title already has (a paginated list, a redesign), and whose titles often began as visits:
//   * visit rows fold into the list row of the same number, so a chapter stays one row
//   * the first list a title ever gets is its baseline, not new chapters (see listBaselinePending)
//   * a list that stops below the known latest never lowers it. Lowering would let the next visit's own
//     list "advance" it again and announce chapters that are not new, over and over. The caller reports it, and a list
//     that stops below the chapter the title was read to, unless that number is one this list's latest was once misread
//     as: that list is complete.
//   * a row filed under a misread number folds into the list row with its address (see foldMisreadRows)
//
// listedFrom: the source link the chapters were read from. A source change (Change source, fix-it "Find
// again") can land while that read is in flight; it keeps the title id but points the title at another
// site and drops the old site's rows. Writing the old list after that would bring those rows back and
// re-point the title at the old site, so nothing is written and the result says superseded.
//
// linksEndAt: the list goes on past this chapter for the first time, where the links of the title's page end. The chapters
// above it have been out for an unknown time, so they are stored without being reported as new, unless the title already
// has a listed chapter up there that was never opened.
//
// matchers: how the source that was read tells a series by an address.
export async function applyUpdateCheckResult(input: {
    mangaId: string
    listedFrom?: ListedFrom
    matchers?: SeriesMatchers
    chapters: ChapterRecord[]
    latest: ChapterRecord | undefined
    previousLatestChapterId: string | undefined
    previousLatestChapterNumber: number | undefined
    purgeStaleMangahub?: (freshChapterIds: Set<string>) => Promise<void>
    profileListed?: boolean
    linksEndAt?: number | undefined
}): Promise<{ advanced: boolean; stoppedShort: boolean; superseded: boolean }> {
    let advanced = false
    let stoppedShort = false
    let superseded = false
    await trackTitles(
        [input.mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                // If the user removed (or merged away) this title during the multi-hundred-ms
                // chapter-list fetch, its chapter rows were deleted with it - writing the freshly
                // fetched chapters back would leave orphan rows with no parent manga. Gate on the
                // manga still existing, same as repairMangahubChapters.
                const current = await db.manga.get(input.mangaId)
                if (current === undefined) return
                if (input.listedFrom && !(await isStillListedFrom(input.mangaId, input.listedFrom))) {
                    superseded = true
                    return
                }
                const stored = input.profileListed
                    ? await db.chapters.where("mangaId").equals(input.mangaId).toArray()
                    : []
                const chapters = underTheirHalves(await filedUnder(input.mangaId, input.chapters), stored)
                if (input.profileListed) await putIdsRight(current, stored, chapters)
                else await foldIdRows(current, chapters)
                const parts = partsFiledWhole(stored, chapters)
                if (parts.length > 0) await dropRenumberedRows(current, stored, parts)
                if (input.profileListed) await foldMisreadList(current, stored, chapters)
                const held = await db.chapters.where("mangaId").equals(input.mangaId).toArray()
                await followRenumbered(input.mangaId, held, chapters)
                await db.chapters.bulkPut(chapters)
                if (input.purgeStaleMangahub) {
                    await input.purgeStaleMangahub(new Set(chapters.map(c => c.id)))
                }
                if (input.profileListed) await foldVisitRows(current, stored, chapters)
                const latest = input.latest && underTheirHalves([input.latest], stored, input.chapters)[0]
                const found = (await db.manga.get(input.mangaId)) ?? current
                const corrected = dropStrayLatest(found, chapters, held)
                if (corrected) await db.manga.update(input.mangaId, corrected)
                const title = { ...found, ...corrected }
                const { latestChapterNumber: shown, latestChapterId: shownId } = title
                const { under, still, from } = compareListEnd(title, latest, held)
                const readRow = title.lastReadChapterId && (await db.chapters.get(title.lastReadChapterId))
                // An id in the place of its number says nothing of where in the list the title stands.
                const isReadHere = readRow && isReadOnSeries(title, readRow, input.matchers)
                const read = isReadHere && !isIdBeside(readRow, chapters) ? readRow.sortKey : undefined
                const isBelow = (known: number | undefined): known is number =>
                    input.profileListed === true &&
                    latest !== undefined &&
                    known !== undefined &&
                    latest.sortKey < known
                const isShortOf = (known: number | undefined): known is number =>
                    isBelow(known) && misreadFrom(latest!.url, known, latest!.sortKey) === undefined
                stoppedShort = isShortOf(shown) || isShortOf(read)
                // The site once listed this chapter far above the others and does not any more: it was taken down, and
                // what comes out below it is news. A list cut short lacks the chapters right behind its end.
                const isTakenDown = (number: number | undefined) =>
                    latest !== undefined &&
                    number !== undefined &&
                    number - latest.sortKey > 1 &&
                    held.some(row => row.sortKey === number && !isVisitRow(row.id)) &&
                    !held.some(row => row.sortKey > latest.sortKey && row.sortKey < number) &&
                    !chapters.some(row => row.sortKey >= number)
                // The latest went below the chapter that was read after that reading.
                const isLowered = (title.latestResetAt ?? 0) > (title.lastReadAt ?? 0) && isTakenDown(read)
                // Gone and followed by a new chapter in one list: the latest that was none held that one back. On an
                // added site the reader takes such a number back himself (see useListedLatest), unless it was read.
                const isReplaced =
                    latest !== undefined &&
                    isTakenDown(shown) &&
                    (!input.profileListed || read === shown) &&
                    goesOn(chapters, latest, held, [shownId, title.latestWas?.id])
                const isReadGone =
                    isLowered ||
                    (isReplaced && read === shown) ||
                    (still === undefined && (under?.number ?? Infinity) < (read ?? -1) && isTakenDown(read))
                // The check began before the account gave the number shown: the chapter is news here all the same.
                const isGivenSince =
                    !input.profileListed &&
                    under?.given === true &&
                    latest?.id !== under.id &&
                    shown !== input.previousLatestChapterNumber
                const isKnownEnd = (still && !isGivenSince) || (!under && latest?.id === shownId)
                // The latest moved while this list was read. One that ends where the title was before, or below the
                // chapter a page or a visit took it to, is older than that: the next check settles it.
                const { previousLatestChapterId: idBefore } = input
                const isOlder =
                    !input.profileListed &&
                    shownId !== idBefore &&
                    latest !== undefined &&
                    (latest.id === idBefore || (shownId !== undefined && latest.sortKey < shown!))
                if (
                    !isLowered &&
                    isShortOf(read) &&
                    (shown === undefined || (read > shown && read - shown <= MAX_GAP))
                ) {
                    // The latest starts at, or goes back up to, the chapter that was opened: by the step a visit may
                    // raise it (see trackExternalChapter).
                    const now = Date.now()
                    const opened = { id: title.lastReadChapterId!, sortKey: read }
                    await db.manga.update(input.mangaId, {
                        ...moveLatest(title, opened, held, now, false),
                        updatedAt: now
                    })
                } else if (isKnownEnd || isOlder) {
                    const kept = still ?? (latest && isTakenAway(title, latest) && { latestWas: undefined })
                    if (kept) await db.manga.update(input.mangaId, kept)
                } else if (latest && (isReplaced || !isBelow(from))) {
                    // What the first list of a title holds was there before it was added.
                    const { latestChapterId: opened } = current
                    const isFirst =
                        lastListEnd(current, stored) === undefined && (!opened || stored.some(row => row.id === opened))
                    const isPastLinks = async (linksEndAt: number) =>
                        latest.sortKey > linksEndAt && !(await hasListedPast(stored, linksEndAt))
                    const isBaseline =
                        current.listBaselinePending === true ||
                        (input.profileListed === true &&
                            (isFirst || (input.linksEndAt !== undefined && (await isPastLinks(input.linksEndAt)))))
                    // Below a chapter that was read and is gone, one that was read itself is still no news.
                    const isReadToo = isReadGone && (await db.progress.get(latest.id))?.completed
                    const knownTo = Math.max(
                        isReadGone && !isReadToo ? -1 : (read ?? -1),
                        ...parts.map(part => part.sortKey)
                    )
                    const isPast =
                        latest.sortKey > from ||
                        isReplaced ||
                        (!input.profileListed && goesOn(chapters, latest, held, [shownId, title.latestWas?.id]))
                    // The source itself may now list a lower latest (a re-slug or a removed chapter), which sync may
                    // then lower too. The new-chapter time is stamped only on a genuine advance, not on a re-slug, so
                    // "recently updated" reflects real releases.
                    const { isNew, patch } = takeListEnd(title, latest, held, {
                        mayBeNew:
                            !isBaseline && (!Number.isFinite(latest.sortKey) || (isPast && latest.sortKey > knownTo)),
                        part: input.profileListed ? chapters : undefined
                    })
                    advanced = isNew
                    await db.manga.update(input.mangaId, patch)
                } else if (
                    latest &&
                    !under &&
                    isShortOf(shown) &&
                    (isTakenDown(shown) || !held.some(row => row.id === shownId || row.sortKey === shown))
                ) {
                    // The number is the account's or one that 0.35.3 left, and no chapter seen here, or its chapter was
                    // taken down: from now on it is known where the list ends.
                    const latestWas = {
                        ...endAt(latest.id, latest.sortKey, chapters),
                        left: shown,
                        given: true as const
                    }
                    await db.manga.update(input.mangaId, { latestWas })
                }
                if (current.listBaselinePending && input.chapters.length > 0) {
                    await db.manga.update(input.mangaId, {
                        listBaselinePending: undefined
                    } as unknown as Partial<LibraryManga>)
                }
            }),
        ["chapters"]
    )
    return { advanced, stoppedShort, superseded }
}

// Whether a list has shown a title's chapters past this one before. Rows of chapters that were opened, or shown on a
// chapter page, do not say so.
async function hasListedPast(rows: ChapterRecord[], number: number): Promise<boolean> {
    const listed = rows.filter(
        row => isNumberedChapter(row.sortKey) && row.sortKey > number && "sourceChapterId" in row
    )
    const opened = await db.progress.bulkGet(listed.map(row => row.id))
    return opened.some(row => row === undefined)
}

// The reader says the latest chapter saved for a title is not real: the title goes back to `number`, the last one its
// site listed, and the chapters above it go, except any that was read or bookmarked. A title read past that number
// stays as it is. Tells whether anything changed.
export async function useListedLatest(mangaId: string, number: number): Promise<boolean> {
    return trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [db.chapters, db.manga, db.progress, db.historyEvents, db.pageBookmarks], async () => {
                const title = await db.manga.get(mangaId)
                if (!title || !(title.latestChapterNumber! > number) || title.lastReadChapterNumber! > number)
                    return false
                const rows = await db.chapters.where("mangaId").equals(mangaId).toArray()
                const marks = [db.progress, db.historyEvents, db.pageBookmarks].map(async table => {
                    const marked = await (table as typeof db.progress).where("mangaId").equals(mangaId).toArray()
                    return marked.map(mark => mark.chapterId)
                })
                const kept = new Set((await Promise.all(marks)).flat())
                const isUnreal = (row: ChapterRecord) =>
                    isNumberedChapter(row.sortKey) && row.sortKey > number && !kept.has(row.id)
                await db.chapters.bulkDelete(rows.filter(isUnreal).map(row => row.id))
                const latest = rows.find(row => row.sortKey === number)
                const now = Date.now()
                await db.manga.update(mangaId, {
                    ...applyLatest(title.latestChapterNumber, { chapterId: latest?.id, number }, now, {
                        isNew: false,
                        resetAt: title.latestResetAt
                    }),
                    ...(latest ? { sourceUrl: latest.url } : {}),
                    latestWas: undefined,
                    updatedAt: now
                } as Partial<LibraryManga>)
                return true
            }),
        ["chapters"]
    )
}

export type SampleEntry = {
    manga: LibraryManga
    chapterUrl: string
    sourceId: string
    chapterTitle: string
    sortKey: number
}

export async function seedDatabase(seedEntries: readonly SampleEntry[]): Promise<void> {
    const seedManga = seedEntries.map(e => e.manga)
    const seedChapters: import("@amr/contracts").ChapterRecord[] = seedEntries.map(e => ({
        id: e.manga.latestChapterId!,
        mangaId: e.manga.id,
        sourceId: e.sourceId,
        title: e.chapterTitle,
        sortKey: e.sortKey,
        url: e.chapterUrl
    }))
    const seedLinks: import("@amr/contracts").SourceLinkRecord[] = seedEntries.map(e => ({
        mangaId: e.manga.id,
        sourceId: e.sourceId,
        ...(e.manga.sourceMangaId ? { sourceMangaId: e.manga.sourceMangaId } : {}),
        url: e.manga.mangaUrl ?? e.chapterUrl,
        title: e.manga.title,
        addedAt: e.manga.addedAt,
        updatedAt: e.manga.updatedAt
    }))
    await db.transaction("rw", db.manga, db.sourceLinks, db.chapters, async () => {
        const staleIds = (await db.manga.where("id").startsWith("seed-").primaryKeys()) as string[]
        await trackTitles(
            [...staleIds, ...seedManga.map(row => row.id)],
            async () => {
                if (staleIds.length > 0) {
                    await db.manga.bulkDelete(staleIds)
                    await db.sourceLinks.bulkDelete(staleIds)
                    await db.chapters.where("mangaId").anyOf(staleIds).delete()
                }
                await db.manga.bulkPut(seedManga)
                await db.sourceLinks.bulkPut(seedLinks)
                await db.chapters.bulkPut(seedChapters)
            },
            ["sourceLinks", "chapters"]
        )
    })
}
