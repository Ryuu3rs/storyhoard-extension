import type { ChapterRecord, MangaRecord, ReadingProgress, SourceLinkRecord } from "@amr/contracts"
import { normalizeTitle } from "@amr/normalize"
import { OPAQUE_ID_MIN, isNumberedChapter } from "@amr/source-sdk"
import Dexie, { type EntityTable, type Table } from "dexie"
import { isChapterLink } from "./core/chapter-link"
import { isDistinctiveName } from "./core/name-key"
import { matchReadChapterId } from "./core/chapter-number"
import { holdPromotion } from "./core/promotion-lock"
import { isStillSample } from "./core/sample-rows"
import type { SourcePref } from "./core/source-labels"
import { afterCommit } from "./core/events"
import { trackRowWrites } from "./core/repositories/row-changes"
import { applyLatest, foldFurtherRead, mergeRelinkedTitle, mergeTitleRows } from "./core/repositories/titles"
import { laterCopyValues, type SyncValues } from "./features/account-sync/sync-merge"
import { libraryMangaSchema } from "./core/validate"
import type { SyncShadow } from "./core/repositories/shadows"
import { exportDatabase, sanitizeMangaRow } from "./core/repositories/backups"
import { sameHostSlug } from "./core/chapter-urls"
import {
    remapExternalChapterProgress,
    findCanonicalChapter,
    fixupDanglingChapterIds,
    foldVisitRows
} from "./core/repositories/chapters"

export interface CoverCacheRecord {
    mangaId: string
    blob: Blob
    cachedAt: number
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
    // auto-add caps (handlers/reader.ts), so titles synced, imported or added by hand never use them up.
    // Local to this device: dropped on every export (file, gist, backup) and import, never in the account sync.
    autoAddedAt?: number
    // When the user moved this title onto its id: a relink to another site, or a merge into it. A removal of
    // this id the account holds from before then does not take the title; the push re-adds it. Local to this
    // device like autoAddedAt.
    placedAt?: number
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
// below and the data:backup:list / data:backup:restore handlers in
// handlers/data-sync-settings.ts.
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
export type StoredArchProfile = {
    id: string
    profile: unknown
    importedAt: number
    origin?: ArchProfileOrigin
    derivedList?: unknown
    previousDerivedList?: unknown
    previousProfile?: unknown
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
        // and schema.ts's `z.number().finite()` then rejects the whole record on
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

const mangaTables = () => [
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
]

async function deleteMangaRows(row: LibraryManga | undefined, mangaId: string): Promise<void> {
    // The title's own ranking row (see versionIdFor); a mirror row for the same work is left alone.
    const ownVersionId = row?.sourceMangaId ? `${row.sourceId}:${row.sourceMangaId}` : mangaId
    const ownVersion = await db.versions.get(ownVersionId)
    if (ownVersion?.observedVia === "own-source") {
        await trackKeys("versions", [ownVersionId], () => db.versions.delete(ownVersionId))
    }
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
            if (next.id === oldId) {
                // Same ID - plain update, no migration needed
                await db.manga.put(next)
                await db.sourceLinks.put(newSourceLink)
                return
            }
            // Check if canonical new ID already exists (duplicate created by a prior capture)
            const existing = await db.manga.get(next.id)
            // Both copies are at the new id now, so they share a source: the moving copy is the primary and
            // the one already there fills and advances it. A title relinked from another site numbers its
            // chapters that site's way, so the copy already there keeps its own positions.
            if (existing) {
                next = relinked
                    ? mergeRelinkedTitle(next, existing)
                    : mergeTitleRows(next, existing, { sameSource: true })
            }
            await db.manga.put(next)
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
                    const chapters = await db.chapters.where("mangaId").equals(oldId).toArray()
                    await rekeyManga(oldId, next, newSourceLink)
                    await db.chapters.bulkPut(chapters.map(chapter => ({ ...chapter, mangaId: next.id })))
                }
            ),
        TITLE_STORES
    )
}

// Re-file the titles tracked from a detected site under the source that now exists for it, once the user
// has followed the site. Ids change (the source id is part of the manga id) but chapter and progress ids
// stay as they are, so reading history, progress and bookmarks all survive; only their owner moves. The
// first list the followed source gives folds those rows into its own (see foldVisitRows). A title the
// followed source already has is merged into it instead. Returns how many titles moved.
// How the followed source names a title, read from one of its chapter addresses. Lets the move file a title
// under the id the followed source's own captures will use, which can differ from the detected slug.
export type PromotedIdentity = (chapterUrl: string) => { sourceMangaId: string; mangaUrl: string } | undefined

// A copy pulled from the account keeps the account's clock when it moves, so a newer copy of the same title on
// the account still wins over it. `removedHere` holds removals made here that have not reached the account yet,
// by title id: an older pulled copy does not bring such a title back, it goes with the removal.
export type PromoteOptions = { fromSync?: boolean; removedHere?: Readonly<Record<string, number>> }

export async function promoteDetectedManga(
    fromSourceId: string,
    toSourceId: string,
    identify?: PromotedIdentity,
    onMoved?: (fromId: string, toId: string) => void,
    options: PromoteOptions = {}
): Promise<number> {
    return holdPromotion(fromSourceId, async () => {
        let moved = 0
        const seen = new Set<string>()
        // A second look after the first sweep picks up a title a visit created while it ran.
        for (let pass = 0; pass < 3; pass++) {
            const rows = (await db.manga.where("sourceId").equals(fromSourceId).toArray()).filter(
                row => row.sourceMangaId && !seen.has(row.id)
            )
            if (rows.length === 0) break
            for (const row of rows) {
                seen.add(row.id)
                const toId = await promoteOne(row.id, toSourceId, identify, options)
                if (toId === undefined) continue
                moved += 1
                onMoved?.(row.id, toId)
            }
        }
        await retireEmptiedSource(fromSourceId, toSourceId)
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
            // The detected copy's ranking row (see versionIdFor); the moved title gets its own from the library.
            const detectedVersionId = `${row.sourceId}:${row.sourceMangaId}`
            await trackKeys("versions", [detectedVersionId], () => db.versions.delete(detectedVersionId))
            let sourceMangaId = row.sourceMangaId
            let mangaUrl = row.mangaUrl
            if (identify) {
                const own = await db.chapters.where("mangaId").equals(row.id).toArray()
                for (const url of [row.sourceUrl, ...own.map(c => c.url)].slice(0, 5)) {
                    const identity = url ? identify(url) : undefined
                    if (!identity) continue
                    sourceMangaId = identity.sourceMangaId
                    mangaUrl = identity.mangaUrl
                    break
                }
            }
            // If the followed source names the title differently from the detected slug, a list captured
            // later can briefly mint a second `:chapter:` row under the new slug until the visit/list fold runs.
            // Acceptable and self-healing, so it is not reconciled here.
            const nextId = `${toSourceId}:manga:${sourceMangaId}`
            return trackTitles(
                [row.id, nextId],
                () => promoteRow(row, nextId, toSourceId, sourceMangaId, mangaUrl, { fromSync, removedHere }),
                TITLE_STORES
            )
        }
    )
}

// The writes of promoteOne once the moved title's new id is known, inside promoteOne's transaction.
async function promoteRow(
    row: LibraryManga,
    nextId: string,
    toSourceId: string,
    sourceMangaId: string,
    mangaUrl: string | undefined,
    { fromSync = false, removedHere = {} }: PromoteOptions
): Promise<string> {
    const here = await db.manga.get(nextId)
    if (here) {
        // A copy pulled from the account keeps a value it changed later than the title here did.
        const later = fromSync
            ? laterCopyValues(
                  here as unknown as SyncValues,
                  await db.syncShadow.get(nextId),
                  { ...row, clientUpdatedAt: row.updatedAt } as unknown as SyncValues,
                  here.updatedAt
              )
            : {}
        // The detected site and the followed one are the same site with the same numbering, so a
        // title the followed source already has takes what the detected copy read further, and the
        // chapters and progress it holds are carried over rather than dropped with the old row.
        const kept = await db.chapters.where("mangaId").equals(nextId).toArray()
        await remapExternalChapterProgress(row.id, kept)
        for (const chapter of await db.chapters.where("mangaId").equals(row.id).toArray()) {
            if (findCanonicalChapter(chapter, kept)) continue
            await db.chapters.update(chapter.id, { mangaId: nextId, sourceId: toSourceId })
        }
        await mergeMangaRecords(nextId, [row.id], { sameSite: true })
        await db.manga.update(nextId, { ...(later as Partial<LibraryManga>), listBaselinePending: true })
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
    const now = Date.now()
    const link = await db.sourceLinks.get(row.id)
    await db.manga.delete(row.id)
    await db.manga.put({
        ...row,
        id: nextId,
        sourceId: toSourceId,
        sourceMangaId,
        ...(mangaUrl !== undefined ? { mangaUrl } : {}),
        listBaselinePending: true,
        updatedAt: fromSync ? row.updatedAt : now
    })
    await db.sourceLinks.delete(row.id)
    await db.sourceLinks.put({
        mangaId: nextId,
        sourceId: toSourceId,
        url: mangaUrl ?? link?.url ?? row.sourceUrl,
        sourceMangaId,
        title: row.title,
        addedAt: link?.addedAt ?? row.addedAt,
        updatedAt: now
    })
    await db.chapters.where("mangaId").equals(row.id).modify({ mangaId: nextId, sourceId: toSourceId })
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
// same-source duplicate instead of being treated as foreign.
export async function mergeMangaRecords(
    primaryId: string,
    loserIds: string[],
    options: { sameSite?: boolean; placedAt?: number } = {}
): Promise<LibraryManga> {
    return trackTitles([primaryId, ...loserIds], () => mergeRows(primaryId, loserIds, options), TITLE_STORES)
}

async function mergeRows(
    primaryId: string,
    loserIds: string[],
    options: { sameSite?: boolean; placedAt?: number }
): Promise<LibraryManga> {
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
            // Sorting relative to the PRIMARY's sourceId (which never changes) avoids that.
            loserRecords.sort(
                (a, b) =>
                    Number(options.sameSite === true || b.sourceId === primary.sourceId) -
                    Number(options.sameSite === true || a.sourceId === primary.sourceId)
            )

            for (const loser of loserRecords) {
                const loserId = loser.id
                // Chapter numbers are only comparable within a single source (see chapterNumberingUnreliable):
                // within one, the further position wins; across sources the primary's stays and a loser's only
                // fills a title with none (mergeTitleRows).
                const sameSource = options.sameSite === true || loser.sourceId === merged.sourceId
                merged = mergeTitleRows(merged, loser, { sameSource })

                // A same-source copy numbers its chapters like the primary: carry each chapter's read mark and
                // history onto the primary's matching chapter, and keep the copy's chapters the primary does not
                // list (often the newest ones, read at the series' new address) instead of deleting them.
                const primaryChapters = await db.chapters.where("mangaId").equals(primaryId).toArray()
                if (sameSource) {
                    await remapExternalChapterProgress(loserId, primaryChapters)
                    for (const chapter of await db.chapters.where("mangaId").equals(loserId).toArray()) {
                        if (!findCanonicalChapter(chapter, primaryChapters)) {
                            await db.chapters.update(chapter.id, { mangaId: primaryId })
                        }
                    }
                }

                // A copy started at the series' new address holds the address that still works; the primary
                // keeps its id but follows the series there, so the next visit and update check land on it.
                if (loser.sourceId === primary.sourceId && loser.mangaUrl && loser.mangaUrl !== merged.mangaUrl) {
                    const readLater =
                        loser.lastReadAt !== undefined &&
                        (primary.lastReadAt === undefined || loser.lastReadAt > primary.lastReadAt)
                    const listedThere = primaryChapters.some(chapter => sameHostSlug(chapter.url, loser.mangaUrl!))
                    const addedLater = loser.addedAt > primary.addedAt && primary.lastReadAt === undefined
                    if (readLater || listedThere || addedLater) {
                        merged = {
                            ...merged,
                            mangaUrl: loser.mangaUrl,
                            ...(loser.sourceMangaId ? { sourceMangaId: loser.sourceMangaId } : {}),
                            ...(loser.sourceUrl ? { sourceUrl: loser.sourceUrl } : {})
                        }
                        const link = await db.sourceLinks.get(primaryId)
                        if (link) {
                            await db.sourceLinks.put({
                                ...link,
                                url: loser.mangaUrl,
                                ...(loser.sourceMangaId ? { sourceMangaId: loser.sourceMangaId } : {}),
                                updatedAt: Date.now()
                            })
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
                    const byNumber =
                        number !== undefined ? survivingChapters.find(c => c.sortKey === number) : undefined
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

            // A merge the user made is an edit of the whole row, as a relink is: its clock moves with the placement,
            // so a re-add of it after another device's removal is newer than that removal on the account too.
            if (options.placedAt !== undefined) {
                merged = {
                    ...merged,
                    placedAt: options.placedAt,
                    updatedAt: Math.max(merged.updatedAt, options.placedAt)
                }
            }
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
                    const translatedChapters: ChapterRecord[] = []
                    for (const loserId of loserIds) {
                        translatedChapters.push(...(await remapExternalChapterProgress(loserId, canonicalChapters)))
                    }
                    const merged = await mergeMangaRecords(canonicalId, loserIds)
                    await fixupDanglingChapterIds(merged.id, canonicalChapters, translatedChapters)
                    return (await db.manga.get(merged.id)) ?? merged
                }
            ),
        TITLE_STORES
    )
}

// Thin wrapper so handlers never call db.manga.update directly (see the
// no-restricted-syntax guard scoped to handlers/** in eslint.config.js). Passing
// `undefined` for a field clears it, matching Dexie's update() semantics.
export async function updateManga(mangaId: string, patch: Partial<LibraryManga>): Promise<void> {
    await trackTitles([mangaId], () => db.manga.update(mangaId, patch))
}

// Sets or clears (undefined) a title's note, stamping updatedAt so the account-sync push selects it.
// Reports the change once it commits; a title that is gone writes and reports nothing.
export async function setMangaNote(mangaId: string, note: string | undefined): Promise<void> {
    await afterCommit(async record => {
        const updated = await db.manga.update(mangaId, { notes: note, updatedAt: Date.now() } as Partial<LibraryManga>)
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
}

const finitePositive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0

// Rows of one file that land on the same id collapse into one, keeping the furthest progress, so a
// title listed twice never imports as two rows or loses the further read.
function collapseImportBatch(candidates: LibraryManga[]): LibraryManga[] {
    const byId = new Map<string, LibraryManga>()
    for (const c of candidates) {
        const prev = byId.get(c.id)
        if (!prev) {
            byId.set(c.id, c)
            continue
        }
        const further = (c.lastReadChapterNumber ?? -1) > (prev.lastReadChapterNumber ?? -1) ? c : prev
        const categories = [...new Set([...(prev.categories ?? []), ...(c.categories ?? [])])]
        byId.set(c.id, {
            ...further,
            ...(categories.length > 0 ? { categories } : {})
        })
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

// Both rows carry an AniList id or a Work id and they differ: two works that share a name.
function differentWork(a: LibraryManga, b: LibraryManga): boolean {
    return (
        (a.anilistId !== undefined && b.anilistId !== undefined && a.anilistId !== b.anilistId) ||
        (a.workId !== undefined && b.workId !== undefined && a.workId !== b.workId)
    )
}

// Merge a later copy of a title from the same file into the row about to be written.
function foldIntoPending(pending: LibraryManga, copy: LibraryManga): void {
    const read = copy.lastReadChapterNumber
    if (finitePositive(read) && (pending.lastReadChapterNumber === undefined || read > pending.lastReadChapterNumber)) {
        foldFurtherRead(pending, copy)
    }
    const categories = [...new Set([...(pending.categories ?? []), ...(copy.categories ?? [])])]
    if (categories.length > 0) pending.categories = categories
    if (pending.anilistId === undefined && copy.anilistId !== undefined) pending.anilistId = copy.anilistId
    if (pending.coverUrl === undefined && copy.coverUrl !== undefined) pending.coverUrl = copy.coverUrl
}

// Plan an import against the live library and, unless dryRun, write it. The preview and the real
// import run this same code, so what the preview shows is what the import does. Matching: row id,
// anilistId or workId first, then a distinctive normalized title. A short shared name ("86") is too
// weak to call the same work, so it is reported as a possible match and left alone.
export async function mergeImportedManga(
    candidates: LibraryManga[],
    options: ImportMergeOptions = {}
): Promise<ImportPlan> {
    const { dryRun = false, mergeMatches = false, raiseProgress = false } = options
    return db.transaction("rw", [db.manga, db.chapters], async () => {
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
        const batchAnilistIds = new Set<number>()
        const batchWorkIds = new Set<string>()
        const batchByTitle = new Map<string, LibraryManga>()
        const toWrite: LibraryManga[] = []
        const patches = new Map<string, Partial<LibraryManga>>()
        const rows: ImportPlanRow[] = []
        const now = Date.now()

        const applyMatch = (match: LibraryManga, candidate: LibraryManga) => {
            if (!mergeMatches) {
                rows.push({ title: candidate.title, group: "unchanged" })
                return
            }
            const { patch, progress } = importPatch(
                { ...match, ...patches.get(match.id) } as LibraryManga,
                candidate,
                raiseProgress
            )
            if (Object.keys(patch).length === 0) {
                rows.push({ title: candidate.title, group: "unchanged" })
                return
            }
            patches.set(match.id, { ...patches.get(match.id), ...patch })
            rows.push(
                progress
                    ? { title: candidate.title, group: "progress", ...progress }
                    : { title: candidate.title, group: "updated" }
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
            if (
                (candidate.anilistId !== undefined && batchAnilistIds.has(candidate.anilistId)) ||
                (candidate.workId !== undefined && batchWorkIds.has(candidate.workId))
            ) {
                rows.push({ title: candidate.title, group: "unchanged" })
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
                if (!isDistinctiveName(candidate.title) || differentWork(titleMatch, candidate)) {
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
            const pending = batchByTitle.get(titleKey)
            // Two different works that share a name in one file (a manga and its novel) both import.
            if (pending && isDistinctiveName(candidate.title) && !differentWork(pending, candidate)) {
                foldIntoPending(pending, candidate)
                if (pending.anilistId !== undefined) batchAnilistIds.add(pending.anilistId)
                rows.push({ title: candidate.title, group: "unchanged" })
                continue
            }
            toWrite.push(candidate)
            if (!batchByTitle.has(titleKey)) batchByTitle.set(titleKey, candidate)
            rows.push({ title: candidate.title, group: "new" })
            if (candidate.anilistId !== undefined) batchAnilistIds.add(candidate.anilistId)
            if (candidate.workId !== undefined) batchWorkIds.add(candidate.workId)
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

        return trackTitles([...patches.keys(), ...toWrite.map(row => row.id)], async () => {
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
                    // A raised latest takes the id of its own chapter, or none.
                    const latestNumber = patch.latestChapterNumber
                    if (latestNumber !== undefined) {
                        const chapterId = chapters.find(c => c.sortKey === latestNumber)?.id
                        Object.assign(
                            update,
                            applyLatest(undefined, { chapterId, number: latestNumber }, now, { isNew: false })
                        )
                    }
                }
                if (
                    patch.lastReadChapterNumber !== undefined ||
                    patch.categories ||
                    patch.notes ||
                    patch.readingStatus
                ) {
                    update.updatedAt = now
                }
                await db.manga.update(id, update)
            }
            if (toWrite.length > 0) await db.manga.bulkPut(toWrite)
            return { rows, counts }
        })
    })
}

// Additive import used by single-title adds and the AniList list import: new rows only, an existing
// match is left as it is (apart from an anilistId backfill on a distinctive title).
export async function addImportedManga(candidates: LibraryManga[]): Promise<{ imported: number; skipped: number }> {
    const { counts } = await mergeImportedManga(candidates)
    return { imported: counts.new, skipped: candidates.length - counts.new }
}

// library:switch - swap a title's source: drop the old mirror's now-stale chapter
// rows, write the new mirror's, and update the manga's source/latest fields plus
// its source link, all in one transaction.
export async function switchMangaSource(input: {
    mangaId: string
    sourceId: string
    chapters: ChapterRecord[]
    mangaPatch: Partial<LibraryManga>
    numberingUnreliable: boolean
    sourceLink: SourceLinkRecord
}): Promise<void> {
    await trackTitles(
        [input.mangaId],
        () =>
            db.transaction("rw", db.manga, db.sourceLinks, db.chapters, async () => {
                // library:switch fetches the new mirror's list over the network before this write, so
                // re-check: a concurrent library:remove would otherwise leave orphan chapters AND an
                // orphan source link (the latter silently drops the title from update checks).
                if ((await db.manga.get(input.mangaId)) === undefined) return
                await db.chapters
                    .where("mangaId")
                    .equals(input.mangaId)
                    .and(c => c.sourceId !== input.sourceId)
                    .delete()
                await db.chapters.bulkPut(input.chapters)
                await db.manga.update(input.mangaId, input.mangaPatch)
                await db.manga.update(input.mangaId, {
                    manualTracking: undefined
                } as unknown as Partial<LibraryManga>)
                await db.manga.update(input.mangaId, {
                    chapterNumberingUnreliable: input.numberingUnreliable ? true : undefined
                } as Partial<LibraryManga>)
                await db.sourceLinks.put(input.sourceLink)
            }),
        ["chapters", "sourceLinks"]
    )
}

// updates:check per-title write - store the freshly-listed chapters (optionally
// purging stale MangaHub rows), and re-point the manga's latest-chapter fields on
// an id change. Returns whether the latest chapter genuinely ADVANCED (a higher
// number, or an unnumberable chapter) - the caller uses that to count the title as
// updated. An id change with a same-or-lower number is a
// re-slug / post-merge correction, still written, but not reported as an update.
// purgeStaleMangahub is injected (not imported) to keep database.ts free of a
// circular import on background/chapter-cache; it runs inside this transaction.
//
// profileListed: the list came from a site profile, whose regex read of one page can stop short of what the
// title already has (a paginated list, a redesign), and whose titles often began as visits:
//   * visit rows fold into the list row of the same number, so a chapter stays one row
//   * the first list a title ever gets is its baseline, not new chapters (see listBaselinePending)
//   * a list that stops below the known latest never lowers it. Lowering would let the next visit's own
//     list "advance" it again and announce chapters that are not new, over and over. The caller reports it.
//
// listedFrom: the source link the chapters were read from. A source change (Change source, fix-it "Find
// again") can land while that read is in flight; it keeps the title id but points the title at another
// site and drops the old site's rows. Writing the old list after that would bring those rows back and
// re-point the title at the old site, so nothing is written and the result says superseded.
export async function applyUpdateCheckResult(input: {
    mangaId: string
    listedFrom?: Pick<SourceLinkRecord, "sourceId" | "sourceMangaId" | "url">
    chapters: ChapterRecord[]
    latest: ChapterRecord | undefined
    previousLatestChapterId: string | undefined
    previousLatestChapterNumber: number | undefined
    purgeStaleMangahub?: (freshChapterIds: Set<string>) => Promise<void>
    profileListed?: boolean
}): Promise<{ advanced: boolean; stoppedShort: boolean; superseded: boolean }> {
    let advanced = false
    let stoppedShort = false
    let superseded = false
    await trackTitles(
        [input.mangaId],
        () =>
            db.transaction("rw", [db.chapters, db.manga, db.sourceLinks, db.progress, db.historyEvents], async () => {
                // If the user removed (or merged away) this title during the multi-hundred-ms
                // chapter-list fetch, its chapter rows were deleted with it - writing the freshly
                // fetched chapters back would leave orphan rows with no parent manga. Gate on the
                // manga still existing, same as repairMangahubChapters.
                const current = await db.manga.get(input.mangaId)
                if (current === undefined) return
                if (input.listedFrom) {
                    const link = await db.sourceLinks.get(input.mangaId)
                    if (
                        link?.sourceId !== input.listedFrom.sourceId ||
                        link.url !== input.listedFrom.url ||
                        (link.sourceMangaId ?? "") !== (input.listedFrom.sourceMangaId ?? "")
                    ) {
                        superseded = true
                        return
                    }
                }
                const stored = input.profileListed
                    ? await db.chapters.where("mangaId").equals(input.mangaId).toArray()
                    : []
                await db.chapters.bulkPut(input.chapters)
                if (input.purgeStaleMangahub) {
                    await input.purgeStaleMangahub(new Set(input.chapters.map(c => c.id)))
                }
                if (input.profileListed) await foldVisitRows(current, stored, input.chapters)
                const latest = input.latest
                const previousNumber = input.profileListed
                    ? current.latestChapterNumber
                    : input.previousLatestChapterNumber
                const previousId = input.profileListed ? current.latestChapterId : input.previousLatestChapterId
                stoppedShort =
                    input.profileListed === true &&
                    latest !== undefined &&
                    previousNumber !== undefined &&
                    latest.sortKey < previousNumber
                if (latest && latest.id !== previousId && !stoppedShort) {
                    const baseline =
                        input.profileListed === true &&
                        (current.listBaselinePending === true ||
                            (previousNumber === undefined && previousId === undefined))
                    advanced =
                        !baseline && (!Number.isFinite(latest.sortKey) || latest.sortKey > (previousNumber ?? -1))
                    // The source itself may now list a lower latest (a re-slug or a removed chapter), which sync may
                    // then lower too. The new-chapter time is stamped only on a genuine advance, not on a re-slug, so
                    // "recently updated" reflects real releases.
                    const now = Date.now()
                    await db.manga.update(input.mangaId, {
                        ...applyLatest(
                            previousNumber,
                            {
                                chapterId: latest.id,
                                number: Number.isFinite(latest.sortKey) ? latest.sortKey : undefined
                            },
                            now,
                            { isNew: advanced }
                        ),
                        sourceUrl: latest.url,
                        updatedAt: now
                    })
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
