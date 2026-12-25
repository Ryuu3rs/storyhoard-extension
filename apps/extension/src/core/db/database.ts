import type { ChapterRecord, MangaRecord, ReadingProgress, SourceLinkRecord } from "@amr/contracts"
import { OPAQUE_ID_MIN } from "@amr/source-sdk"
import Dexie, { type EntityTable, type Table } from "dexie"
import { isChapterLink } from "../chapter-link"
import type { SourcePref } from "../source-labels"
import { trackRowWrites } from "../repositories/row-changes"
import type { SyncShadow } from "../repositories/shadows"
import { exportDatabase } from "../repositories/backups"

export interface CoverCacheRecord {
    mangaId: string
    blob: Blob
    cachedAt: number
    // The cover address this image was downloaded from. Absent on rows cached before it was recorded.
    fetchedFrom?: string
}

export type LibraryManga = MangaRecord & {
    sourceId: string
    sourceUrl: string
    sourceMangaId?: string
    mangaUrl?: string
    latestChapterId?: string
    lastReadChapterId?: string
    // Domain-independent progress: the chapter *number* survives mirror/domain
    // changes that invalidate the URL-derived chapter IDs above.
    latestChapterNumber?: number
    lastReadChapterNumber?: number
    // The web address of the read chapter, for this lastReadChapterNumber only: it is cleared whenever the
    // number changes without one (guardMangaOnUpdate). It syncs, so Resume can open a chapter read on
    // another device even when this one holds no row for it.
    lastReadChapterUrl?: string
    // When a genuinely new chapter was last detected for this title (for the "recently
    // updated" sort). Distinct from updatedAt, which also moves on tag/category/relink
    // edits, and from a bare id re-slug that isn't a real advance.
    latestChapterAt?: number
    // When the user last read a chapter of this title (for "recently read" sort),
    // distinct from updatedAt which also moves on source update checks.
    lastReadAt?: number
    // Set when a title starts being listed by a source that never listed it before (a detected title just
    // followed, a recognition-only seed that gained a list). The first list it gets is everything that
    // already existed, so that check takes it as the baseline instead of announcing it as new chapters.
    listBaselinePending?: boolean
    // Manual / "Do Not Scan": skip automatic update checks; the user maintains the
    // available + read chapter numbers by hand (e.g. Asura-style domain-hoppers).
    manualTracking?: boolean
    // On Hold: skip automatic update checks like manualTracking, but also hide from
    // the "reading" filter/pool so a paused title doesn't nag with an unread badge.
    // Unlike manualTracking the source link stays live - un-holding resumes normal checks.
    onHold?: boolean
    // Explicit reading-status override for the states that CAN'T be derived from read
    // progress (reading/completed/unread are derived - see reading-status.ts). Cleared
    // automatically when the user reads a chapter (saveProgress un-pauses/un-drops).
    // Non-indexed, so no Dexie schema/version change is needed - same as onHold/manualTracking.
    readingStatus?: "paused" | "dropped" | "planning"
    // When readingStatus (or a status-changing local action) last changed, in epoch ms.
    // The last-writer tiebreak for bidirectional AniList status sync: compared against the
    // remote list entry's updatedAt so neither side clobbers a newer change. Non-indexed.
    readingStatusUpdatedAt?: number
    // When progress or the latest chapter was last lowered on purpose. Without a newer one, sync only
    // lets them rise.
    progressResetAt?: number
    latestResetAt?: number
    // What the account shows after the server's own title and cover fixes. Read-only here: `title` and
    // `coverUrl` stay as the source gave them, because searches and relinks depend on them.
    displayTitle?: string
    displayCoverUrl?: string
    // User categories / labels for filtering the library.
    categories?: string[]
    // User-flagged adult content (covers blurred when the blur setting is on).
    nsfw?: boolean
    // Free-form per-manga notes the user keeps alongside the title.
    notes?: string
    // Genres fetched from the source (cached to avoid repeat network calls).
    genres?: string[]
    // Metadata-catalog cross-id (AniList media id), resolved once and reused for
    // status/cover/genre enrichment and personal-list sync. Not indexed - read off a
    // manga already fetched by id.
    anilistId?: number
    // When the metadata-enrichment pass last resolved this title, so it can skip
    // recently-checked titles and re-try stale/no-match ones.
    metadataUpdatedAt?: number
    // Per-series reading overrides - when set, the reader uses these instead of
    // the global reading settings for chapters of this title.
    readingDirection?: "ltr" | "rtl" | "vertical"
    pageFit?: "width" | "height" | "contain" | "original" | "actual"
    // Per-series override for the global "Page width" (Fit-width fill percent, 30-100).
    // undefined means "no override, use the global default".
    pageWidthPct?: number
    // Per-series override for the global "no gap continuous" reader setting -
    // undefined means "no override, use the global default".
    noGapContinuous?: boolean
    // Per-series override for the on-site reader's "Continuous scroll" layer and the
    // reading-view theme (Auto/Light/Dark). undefined means "no override, use the default".
    continuousScroll?: boolean
    readerTheme?: "auto" | "light" | "dark"
    // Set by library:switch when moving to a source whose chapter numbering can't be
    // assumed comparable to the previous source's (e.g. MangaHub numbers chapters by
    // its own internal sequential URL slug, which can diverge from the numbering other
    // sources use for the same manga) - a future UI can use this to warn instead of
    // silently comparing chapter counts that don't mean what they look like they mean.
    chapterNumberingUnreliable?: boolean
    // When a source change was last undone. The undo leaves updatedAt alone so progress synced from
    // elsewhere still applies; an account copy older than this cannot bring back the undone source's
    // chapter count.
    sourceRestoredAt?: number
    // Canonical Work id (ecosystem contract C4). Server-authoritative: resolved by weeb.ltd on sync
    // and read back onto the row. The client only copies it from weeb.ltd's own catalog when a title
    // is added from it, and never sends it. Preserved across merges like any stored field.
    workId?: string
    // A title added from a Discover or search title page before any of the user's sites has it: its other
    // names and media type, kept as hints for finding it on a site later. Set only by library:quick-add.
    altTitles?: string[]
    mediaType?: "manga" | "manhwa" | "manhua" | "webtoon" | "novel" | "book"
    // When a visit to a detected site added this title with no click. Only these rows count against the
    // auto-add caps (features/on-page/handlers.ts), so titles synced, imported or added by hand never use them up.
    // Local to this device: dropped on every export (file, gist, backup) and import, never in the account sync.
    autoAddedAt?: number
    // When the user put this title under its id again: a relink to another site, a merge into it, or a restore or
    // import that brought it back. A removal of this id the account holds from before then does not take the title;
    // the push re-adds it. Local to this device like autoAddedAt.
    placedAt?: number
    // The same time when it was a restore or import that put the title back: it goes on from what it held, while one
    // the user placed here starts over. Local to this device too.
    restoredAt?: number
    // On a title an import added: the restore point made before it, when it was added, and what the reader had on it
    // then (see readerValues). Undoing the import takes it out while that still stands. Local to this device.
    imported?: { point: number; at: number; as: string }
    // The name this title's own page gave it where version 0.35.3 would have cut "Read" or "Online" from it. While it is
    // still the title, a title of the same series that arrives under the cut name takes this one along (see
    // joinCutNames). Local to this device too.
    pageName?: string
}

export type HistoryEvent = {
    id?: number
    mangaId: string
    chapterId: string
    type: "started" | "completed"
    occurredAt: number
}

export type ChapterDownload = {
    chapterId: string
    mangaId: string
    pageBlobs: Blob[]
    pageCount: number
    downloadedAt: number
}

export type PageBookmark = {
    id: string
    mangaId: string
    chapterId: string
    pageIndex: number
    mangaTitle: string
    chapterTitle: string
    chapterUrl: string
    addedAt: number
}

export type AnalyticsEvent = {
    id?: number
    event:
        | "capture_ok" // chapter URL auto-captured from a tab
        | "capture_error" // capture failed (CF block, 404, etc.)
        | "reader_opened" // user opened chapter in AMR reader
        | "on_site_track" // marked read while reading on-site (via panel)
        | "panel_action" // any panel button click (detail: { action })
        | "resolve_direct" // chapter resolved via direct HTTP fetch
        | "resolve_tab" // chapter required the tab-fallback (CF-gated site)
        | "install" // H34: fresh install (onInstalled reason "install")
        | "account_linked" // H34: weeb account linked (paste or link handoff)
        | "first_title_added" // H34: first title added to the library, once ever
        | "discover_rail_open" // a weeb.ltd Discover rail item opened (count only, never which title)
    sourceId?: string
    ts: number
    detail?: string // JSON blob for event-specific fields
}

// A diagnostic log entry for the user-exportable log (see recordLog + the log:export
// handler). Bounded ring buffer (count-trimmed to LOG_MAX). detail is a JSON blob,
// redacted at export time (formatDiagnosticLog) - never carries a token.
export type LogEntry = {
    id?: number
    ts: number
    level: "debug" | "info" | "warn" | "error"
    scope: string
    message: string
    detail?: string
    sourceId?: string
}

// Full export envelope, snapshotted automatically before any import/sync-pull
// mutation so a bad import can be undone. See createBackup/listBackups/restoreBackup
// in core/repositories/backups.ts and the data:backup:list / data:backup:restore handlers in
// features/data-sync/data-sync-settings-handlers.ts.
export type LibraryBackup = {
    id?: number
    createdAt: number
    reason:
        | "pre-import"
        | "pre-sync-pull"
        | "pre-sync-delete"
        | "pre-clear"
        | "pre-cleanup"
        | "pre-merge"
        | "pre-source-change"
        | "pre-update"
        | "auto"
    // Made before an import that marks the titles it adds, so restoring it can leave every other title alone.
    marksAdded?: true
    envelope: Awaited<ReturnType<typeof exportDatabase>>
}

// Response shape for the `data:backup:list` message: just enough to render a list
// and let the user pick one to restore - deliberately excludes `envelope` (the full
// library snapshot) to keep the response small. Call `data:backup:restore` with the
// chosen `id` to actually apply it.
export type BackupSummary = { id: number; createdAt: number; reason: LibraryBackup["reason"] }

// ARCH TRACK A (experimental): a stored user-imported source profile. `profile` is the raw
// (already-validated) Site Profile JSON; kept opaque here so the DB layer has no dependency on
// the engine's schema.
// `origin` records who wrote the row: "user" for a site the user added, "seed" for the one-time
// migration seed. Additive and optional (older rows have none); it lives in the row, not the schema,
// and is re-validated loosely wherever it is read.
export type ArchProfileOrigin = "seed" | "user"
// derivedList: only on a seed row. The chapter list the add-site probe worked out for a recognition-only
// seed on the user's visit, kept apart from `profile` so that stays byte-equal to the committed seed and
// the site's identity (id, domains, address patterns) never changes. Validated on every registration.
// previousDerivedList / previousProfile: the list a heal on visit replaced, kept so a heal that goes bad soon
// after can be undone. Beside `profile` because the engine's profile schema is strict. Untrusted on read like
// the rest of the row: a restore can write anything there.
// learnedChapter: the profile's chapter address was learned from visited pages, not written by the user or the
// seed. learnedChapters: every chapter address shape learned for the site, oldest first, the profile's own among
// them; a site whose titles use more than one shape is recognised by all of them. Untrusted on read.
export type StoredArchProfile = {
    id: string
    profile: unknown
    importedAt: number
    origin?: ArchProfileOrigin
    derivedList?: unknown
    previousDerivedList?: unknown
    previousProfile?: unknown
    learnedChapter?: boolean
    learnedChapters?: unknown
}

// ARCH TRACK A: the best-version ranking system's version pool. A logical "work" (a title the user
// tracks) may exist as several source versions; the ranker needs them stored so it can rank
// offline. VersionRecord is one observed (source, series) pair. Device-local cache rebuildable from
// search/visits, so it is NOT synced across devices (privacy + cursor bloat) but it DOES flow
// through local backup/export/restore like any other table.
export type VersionNumberingKind = "chapter" | "volume" | "season" | "unreliable"
export type VersionHealth = "ok" | "degraded" | "dead" | "unknown"
export type VersionObservedVia = "own-source" | "search" | "mirror-check" | "detect-on-visit" | "sync"

export type VersionRecord = {
    // `${sourceId}:${sourceMangaId}` - stable, matches the manga-id convention.
    id: string
    // The grouping key at observation time (workKeyOf). Indexed for per-work lookups.
    workKey: string
    sourceId: string
    sourceMangaId: string
    url: string
    // From the source adapter manifest / profile. Drives the language tier gate in the ranker.
    languages: string[]
    // Finite only (a non-finite value is stripped on write, same discipline as db.manga).
    latestChapterNumber?: number
    // Raw label as seen (for display/debug), e.g. "Vol. 3 Ch. 100.5".
    latestChapterLabel?: string
    // When this version's latest chapter was released/detected (epoch ms), for the recency term
    // in the ranker. Distinct from lastSeenAt (when WE last observed the version).
    latestChapterAt?: number
    isOfficialAtObservation?: boolean
    health: VersionHealth
    // Permanent fix for volume/season-reset numbering (owner decision): the ranker reads this to
    // avoid treating a volume- or season-numbered source as if it were chapter-numbered.
    numberingKind: VersionNumberingKind
    lastSeenAt: number
    observedVia: VersionObservedVia
}

// A user merge/split decision, or a per-work preferred source. Derived grouping can't remember
// these, so they persist. Small and user-intent, so this table DOES sync (last-writer-wins by
// updatedAt).
export type WorkOverrideType = "merge" | "split"
export type WorkOverride = {
    id: string
    type: WorkOverrideType
    // merge: force these workKeys/version ids into one logical work. split: force a member out.
    members: string[]
    // "Always use this source for this title" - the ranker treats it as an absolute winner.
    preferredSourceId?: string
    updatedAt: number
}

// true for an http(s) URL only. The version pool's url is navigated to by the on-site panel, so a
// non-http scheme (javascript:, data:) must never be trusted from imported/observed data.
export function isHttpUrl(value: string): boolean {
    try {
        const p = new URL(value)
        return p.protocol === "http:" || p.protocol === "https:"
    } catch {
        return false
    }
}

// How far ahead of this device's clock a timestamp from another device, the account or a file may
// be. Anything later is clamped: a far-future updatedAt would otherwise outrank every real edit and
// stop the push clock from ever letting a later edit through.
export const CLOCK_SKEW_MS = 60_000

export function clampTimestamp(value: unknown, now = Date.now()): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
    return Math.min(Math.trunc(value), now + CLOCK_SKEW_MS)
}

// Rows stamped in the future (by an older build that trusted remote clocks) are brought back to now. A future
// placement is too, since it would outrank every later removal.
export async function healFutureUpdatedAt(now = Date.now()): Promise<number> {
    const limit = now + CLOCK_SKEW_MS
    const future = (row: LibraryManga) => row.updatedAt > limit || (row.placedAt !== undefined && row.placedAt > limit)
    const ids = await db.manga.filter(future).primaryKeys()
    if (ids.length === 0) return 0
    return trackTitles(ids, () =>
        db.manga.filter(future).modify(m => {
            if (m.updatedAt > limit) m.updatedAt = now
            if (m.placedAt !== undefined && m.placedAt > limit) m.placedAt = now
        })
    )
}

export class AmrDatabase extends Dexie {
    manga!: EntityTable<LibraryManga, "id">
    sourceLinks!: EntityTable<SourceLinkRecord, "mangaId">
    chapters!: EntityTable<ChapterRecord, "id">
    progress!: EntityTable<ReadingProgress, "chapterId">
    historyEvents!: EntityTable<HistoryEvent, "id">
    downloads!: EntityTable<ChapterDownload, "chapterId">
    covers!: Table<CoverCacheRecord, string>
    pageBookmarks!: EntityTable<PageBookmark, "id">
    analyticsEvents!: EntityTable<AnalyticsEvent, "id">
    backups!: EntityTable<LibraryBackup, "id">
    logs!: EntityTable<LogEntry, "id">
    // ARCH TRACK A (experimental): user-imported source profiles. First-class storage so they
    // survive like real data and flow into backup/export (and later sync). Additive store only.
    archProfiles!: Table<StoredArchProfile, string>
    // ARCH TRACK A: best-version ranking. Additive stores; the version pool is a device-local
    // cache, the overrides are user intent. Both carried through backup/export/restore.
    versions!: Table<VersionRecord, string>
    workOverrides!: Table<WorkOverride, string>
    sourcePrefs!: Table<SourcePref, string>
    syncShadow!: Table<SyncShadow, string>

    constructor() {
        super("all-mangas-reader")
        this.version(1).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed"
        })
        this.version(2).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt"
        })
        this.version(3).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt"
        })
        this.version(4).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId"
        })
        this.version(5).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId",
            pageBookmarks: "id, mangaId, chapterId, addedAt"
        })
        this.version(6).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId",
            pageBookmarks: "id, mangaId, chapterId, addedAt",
            analyticsEvents: "++id, event, ts, sourceId"
        })
        this.version(7).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId",
            pageBookmarks: "id, mangaId, chapterId, addedAt",
            analyticsEvents: "++id, event, ts, sourceId",
            // Pre-import/pre-sync-pull safety-net snapshots - see LibraryBackup.
            backups: "++id, createdAt, reason"
        })
        // Covers used to be inlined as base64 data: URIs directly into
        // LibraryManga.coverUrl, which bloats every library:list response, every
        // export, and every retained backup (see MAX_BACKUPS). This migration moves
        // any already-inlined cover into the covers table (keyed by mangaId, same
        // shape cacheCover() writes) and clears the data: URI off the manga record -
        // the UI already prefers the covers-table blob (via coverSrcs) over raw
        // coverUrl at every render site. Also adds an index on chapters.url so
        // chapter:siblings can do an indexed lookup instead of a full table scan.
        this.version(8)
            .stores({
                manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
                sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
                chapters: "id, mangaId, sourceId, sortKey, url",
                progress: "chapterId, mangaId, updatedAt, completed",
                historyEvents: "++id, mangaId, chapterId, type, occurredAt",
                downloads: "chapterId, mangaId, downloadedAt",
                covers: "mangaId",
                pageBookmarks: "id, mangaId, chapterId, addedAt",
                analyticsEvents: "++id, event, ts, sourceId",
                backups: "++id, createdAt, reason"
            })
            .upgrade(async tx => {
                // Decode every cover BEFORE touching IndexedDB again. Firefox auto-commits
                // (inactivates) a versionchange transaction the moment the microtask queue
                // drains with no pending IDB request, so doing non-IDB async work - atob,
                // Blob construction - between two awaited IDB writes let the transaction
                // close mid-migration and the whole upgrade abort, leaving the DB stuck at
                // the old version and the library unreadable. Read once, transform
                // synchronously, then write in one uninterrupted batch so the only awaits
                // in this callback are back-to-back IDB requests.
                const now = Date.now()
                const allManga = await tx.table("manga").toArray()
                const coverRows: Array<{ mangaId: string; blob: Blob; cachedAt: number }> = []
                const clearedIds: string[] = []
                for (const m of allManga) {
                    if (typeof m.coverUrl !== "string" || !m.coverUrl.startsWith("data:")) continue
                    const match = /^data:([^;]+);base64,(.+)$/.exec(m.coverUrl)
                    const mime = match?.[1]
                    const b64 = match?.[2]
                    if (!mime || !b64) continue
                    try {
                        const binary = atob(b64)
                        const bytes = new Uint8Array(binary.length)
                        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
                        coverRows.push({ mangaId: m.id, blob: new Blob([bytes], { type: mime }), cachedAt: now })
                        clearedIds.push(m.id)
                    } catch {
                        // Malformed data: URI - skip this record, don't abort the migration.
                    }
                }
                if (coverRows.length > 0) await tx.table("covers").bulkPut(coverRows)
                for (const id of clearedIds) await tx.table("manga").update(id, { coverUrl: undefined })
            })
        // Repair migration for the UNNUMBERED_SORT_KEY (Infinity) leak class: pre-fix
        // aggregation bugs (a plain Math.max/reduce over sortKey with no finite filter)
        // could persist a non-finite latestChapterNumber. IndexedDB keeps Infinity
        // (structured clone), but JSON.stringify turns it into null on backup export,
        // and validate.ts's `z.number().finite()` then rejects the whole record on
        // restore - the title silently vanishes from a restored library. Delete the
        // poisoned field entirely (never zero it - 0 is a genuine Chapter 0) so it
        // self-heals via the next real update check instead of staying corrupt forever.
        this.version(9)
            .stores({
                manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
                sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
                chapters: "id, mangaId, sourceId, sortKey, url",
                progress: "chapterId, mangaId, updatedAt, completed",
                historyEvents: "++id, mangaId, chapterId, type, occurredAt",
                downloads: "chapterId, mangaId, downloadedAt",
                covers: "mangaId",
                pageBookmarks: "id, mangaId, chapterId, addedAt",
                analyticsEvents: "++id, event, ts, sourceId",
                backups: "++id, createdAt, reason"
            })
            .upgrade(async tx => {
                await tx
                    .table("manga")
                    .toCollection()
                    .modify(m => {
                        if (m.latestChapterNumber !== undefined && !Number.isFinite(m.latestChapterNumber)) {
                            delete m.latestChapterNumber
                        }
                    })
            })
        // v10: diagnostic log ring buffer (bounded, count-trimmed by recordLog) backing
        // the user-exportable diagnostic log. New table only - no data migration.
        this.version(10).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey, url",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId",
            pageBookmarks: "id, mangaId, chapterId, addedAt",
            analyticsEvents: "++id, event, ts, sourceId",
            backups: "++id, createdAt, reason",
            logs: "++id, ts, level"
        })
        // v11: extend the v9 repair sweep to lastReadChapterNumber. v9 only deleted a
        // non-finite latestChapterNumber; a row that had persisted Infinity in
        // lastReadChapterNumber (from a pre-guard cross-source merge or a bad import)
        // never self-heals, because saveProgress's ratchet gates on
        // `reported >= lastReadChapterNumber` and `>= Infinity` is always false - the
        // read position freezes and the title counts as an inflated completedSeries.
        // Delete the poisoned field entirely (never zero it - 0 is a genuine Chapter 0)
        // so the next real read re-establishes a finite position. Re-sweep
        // latestChapterNumber too, defensively, in case a row slipped past v9.
        this.version(11)
            .stores({
                manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
                sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
                chapters: "id, mangaId, sourceId, sortKey, url",
                progress: "chapterId, mangaId, updatedAt, completed",
                historyEvents: "++id, mangaId, chapterId, type, occurredAt",
                downloads: "chapterId, mangaId, downloadedAt",
                covers: "mangaId",
                pageBookmarks: "id, mangaId, chapterId, addedAt",
                analyticsEvents: "++id, event, ts, sourceId",
                backups: "++id, createdAt, reason",
                logs: "++id, ts, level"
            })
            .upgrade(async tx => {
                await tx
                    .table("manga")
                    .toCollection()
                    .modify(m => {
                        if (m.lastReadChapterNumber !== undefined && !Number.isFinite(m.lastReadChapterNumber)) {
                            delete m.lastReadChapterNumber
                        }
                        if (m.latestChapterNumber !== undefined && !Number.isFinite(m.latestChapterNumber)) {
                            delete m.latestChapterNumber
                        }
                    })
            })
        // ARCH TRACK A (experimental): additive store for user-imported source profiles. No
        // upgrade callback (pure additive, per the migration-safety review); existing stores
        // carry forward unchanged. Frozen DB name is untouched.
        this.version(12).stores({
            archProfiles: "id, importedAt"
        })
        // ARCH TRACK A: best-version ranking stores. Pure additive, no upgrade callback (same
        // migration-safety decision as v12): existing stores carry forward unchanged, the frozen
        // DB name is untouched. `versions` indexed by workKey (per-work lookups) and lastSeenAt
        // (staleness); `workOverrides` by updatedAt (sync last-writer-wins).
        this.version(13).stores({
            versions: "id, workKey, sourceId, lastSeenAt",
            workOverrides: "id, updatedAt"
        })
        // The user's own order and names for sources. Additive, no upgrade callback.
        this.version(14).stores({
            sourcePrefs: "sourceId, position"
        })
        // Additive: what the account last showed for each row, which sync compares against.
        this.version(15).stores({
            syncShadow: "clientId"
        })
        // Choke-point tripwire for the same leak class: a future unguarded aggregation
        // site now fails loudly (throws, so a unit test catches it) instead of silently
        // persisting a sentinel that corrupts backups. Deleting the field (undefined)
        // to heal a record - as the migration above and the repair sweep do - is still
        // allowed; only a genuinely non-finite VALUE is rejected.
        // One subscriber per hook: with two, Dexie chains them through a sloppy-mode function whose
        // minified form reuses the modifications parameter, so in the built extension the second hook
        // receives null (arguments aliasing). Both guards live in these two functions instead.
        this.manga.hook("creating", guardMangaOnCreate)
        this.manga.hook("updating", guardMangaOnUpdate)
    }
}

export function guardMangaOnCreate(_primKey: unknown, obj: Partial<LibraryManga>): void {
    assertFiniteLatestChapterNumber(obj)
    stripIdSizedNumbersOnCreate(obj)
    if (
        obj.lastReadChapterUrl !== undefined &&
        (obj.lastReadChapterNumber === undefined || !isChapterLink(obj.lastReadChapterUrl))
    ) {
        delete obj.lastReadChapterUrl
    }
}

export function guardMangaOnUpdate(
    modifications: object,
    _primKey: unknown,
    current: Partial<LibraryManga>
): Record<string, unknown> | undefined {
    assertFiniteLatestChapterNumber(modifications as Partial<LibraryManga>)
    const kept = stripIdSizedNumbersOnUpdate(modifications, current)
    const link = chapterLinkOnUpdate(modifications as Partial<LibraryManga>, current, kept)
    return kept || link ? { ...kept, ...link } : undefined
}

// The link belongs to the read number: a write that changes the number without naming a link of its own
// clears it, so Resume never opens a chapter other than the one the number says. A link given without a
// number to belong to is dropped, and so is one that came with a number the guard refused: it points at
// that refused chapter, not at the number the title keeps.
function chapterLinkOnUpdate(
    changes: Partial<LibraryManga>,
    current: Partial<LibraryManga>,
    keptNumbers: Record<string, number | undefined> | undefined
): Record<string, string | undefined> | undefined {
    const numberRefused = keptNumbers !== undefined && "lastReadChapterNumber" in keptNumbers
    if (numberRefused && "lastReadChapterUrl" in changes) {
        return { lastReadChapterUrl: current.lastReadChapterUrl }
    }
    const number = numberRefused
        ? current.lastReadChapterNumber
        : "lastReadChapterNumber" in changes
          ? changes.lastReadChapterNumber
          : current.lastReadChapterNumber
    if ("lastReadChapterUrl" in changes) {
        const url = changes.lastReadChapterUrl
        return url !== undefined && (number === undefined || !isChapterLink(url))
            ? { lastReadChapterUrl: undefined }
            : undefined
    }
    if (current.lastReadChapterUrl === undefined || number === current.lastReadChapterNumber) return undefined
    return { lastReadChapterUrl: undefined }
}

const COUNT_FIELDS = ["latestChapterNumber", "lastReadChapterNumber"] as const

const isIdSized = (value: unknown): boolean => typeof value === "number" && value >= OPAQUE_ID_MIN

// The last line against a site-wide chapter id ("/chapter-664275") reaching a title's counts, whatever path
// read it: no real series reaches OPAQUE_ID_MIN chapters, so the number is dropped before it is stored and
// the title keeps the counts it had. Existing poison is healed by clampIdSizedChapterNumbers.
function stripIdSizedNumbersOnCreate(obj: Partial<LibraryManga>): void {
    for (const field of COUNT_FIELDS) if (isIdSized(obj[field])) delete obj[field]
}

function stripIdSizedNumbersOnUpdate(
    modifications: object,
    current: Partial<LibraryManga>
): Record<string, number | undefined> | undefined {
    const changes = modifications as Partial<LibraryManga>
    const kept: Record<string, number | undefined> = {}
    for (const field of COUNT_FIELDS) if (isIdSized(changes[field])) kept[field] = current[field]
    return Object.keys(kept).length > 0 ? kept : undefined
}

function assertFiniteLatestChapterNumber(candidate: Partial<LibraryManga>): void {
    for (const field of ["latestChapterNumber", "lastReadChapterNumber"] as const) {
        const value = candidate[field]
        if (value !== undefined && !Number.isFinite(value)) {
            throw new Error(
                `[AMR] Refusing to persist a non-finite ${field} (${value}) on db.manga - filter to a finite chapter (isNumberedChapter/latestNumberedChapter) before writing.`
            )
        }
    }
}

export const db = new AmrDatabase()

// The stores a library page shows, besides the titles themselves. Every write to one of them runs through a
// tracker below that names it, so it reports the rows and fields it changed once it commits.
export type TrackedStore =
    | "chapters"
    | "progress"
    | "historyEvents"
    | "pageBookmarks"
    | "downloads"
    | "sourceLinks"
    | "covers"
    | "workOverrides"
    | "sourcePrefs"
    | "versions"
    | "archProfiles"
export type TitleStore = Exclude<TrackedStore, "workOverrides" | "sourcePrefs" | "versions" | "archProfiles">
export const TITLE_STORES: readonly TitleStore[] = [
    "sourceLinks",
    "chapters",
    "progress",
    "historyEvents",
    "downloads",
    "pageBookmarks",
    "covers"
]

// The given titles' rows, plus their rows in each listed store.
export function trackTitles<T>(
    ids: Iterable<string>,
    write: () => Promise<T>,
    stores: readonly TitleStore[] = []
): Promise<T> {
    const titles = [...new Set(ids)]
    if (titles.length === 0) return write()
    return trackRowWrites(
        [{ table: db.manga, keys: titles }, ...stores.map(store => ({ table: db[store], titles }))],
        write
    )
}

// Whole-library writes: the titles table is compared whole, each listed store is reported as broadly changed.
export function trackAllTitles<T>(write: () => Promise<T>, stores: readonly TrackedStore[] = []): Promise<T> {
    return trackRowWrites(
        [{ table: db.manga, all: true }, ...stores.map(store => ({ table: db[store], broad: true }))],
        write
    )
}

// Bulk writes to stores too large to compare: each listed store is reported as broadly changed.
export function trackStores<T>(stores: readonly TrackedStore[], write: () => Promise<T>): Promise<T> {
    return trackRowWrites(
        stores.map(store => ({ table: db[store], broad: true })),
        write
    )
}

// Rows of one store by primary key.
export function trackKeys<T>(store: TrackedStore, keys: Iterable<string>, write: () => Promise<T>): Promise<T> {
    return trackRowWrites([{ table: db[store], keys: [...new Set(keys)] }], write)
}
