import { readingProgressSchema, sourceLinkRecordSchema } from "@amr/contracts"
import type { ChapterRecord, MangaRecord, ReadingProgress, SourceLinkRecord } from "@amr/contracts"
import { normalizeTitle } from "@amr/normalize"
import { seriesNameFromSlug } from "@amr/source-engine"
import { OPAQUE_ID_MIN, isNumberedChapter } from "@amr/source-sdk"
import Dexie, { type EntityTable, type Table } from "dexie"
import { z } from "zod"
import { isPublicCoverUrl } from "./background/covers"
import { isChapterLink } from "./chapter-link"
import { chapterNumberInPath } from "./chapter-number-in-address"
import { holdPromotion } from "./promotion-lock"
import { sanitizePageText } from "./page-text"
import { matchReadChapterId } from "./reconcile-match"
import { isDistinctiveName } from "./search-view"
import { isStillSample } from "./sample-rows"
import { sanitizeSourceName, type SourcePref } from "./source-labels"
import { joinNotes, laterCopyValues, type SyncValues } from "./sync-merge"
import {
    envelopeStructureSchema,
    historyEventSchema,
    importChapterSchema,
    libraryMangaSchema,
    pageBookmarkSchema
} from "./schema"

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

const CLAMPED_MANGA_TIMESTAMPS = [
    "addedAt",
    "updatedAt",
    "lastReadAt",
    "latestChapterAt",
    "readingStatusUpdatedAt",
    "progressResetAt",
    "latestResetAt",
    "metadataUpdatedAt"
] as const

// Rows stamped in the future (by an older build that trusted remote clocks) are brought back to now.
export async function healFutureUpdatedAt(now = Date.now()): Promise<number> {
    const limit = now + CLOCK_SKEW_MS
    return db.manga.filter(m => m.updatedAt > limit).modify({ updatedAt: now })
}

const versionRecordImportSchema = z
    .object({
        id: z.string().min(1),
        workKey: z.string().min(1),
        sourceId: z.string().min(1),
        sourceMangaId: z.string().min(1),
        url: z.string().refine(isHttpUrl, "url must be http(s)"),
        languages: z.array(z.string()),
        latestChapterNumber: z.number().finite().optional(),
        latestChapterLabel: z.string().optional(),
        latestChapterAt: z.number().finite().optional(),
        isOfficialAtObservation: z.boolean().optional(),
        health: z.enum(["ok", "degraded", "dead", "unknown"]),
        numberingKind: z.enum(["chapter", "volume", "season", "unreliable"]),
        lastSeenAt: z.number().finite(),
        observedVia: z.enum(["own-source", "search", "mirror-check", "detect-on-visit", "sync"])
    })
    .strict()

const sourcePrefImportSchema = z.object({
    sourceId: z.string().min(1).max(200),
    position: z.number().int().min(0).max(1_000_000),
    name: z.string().max(1000).optional(),
    ranked: z.boolean().optional(),
    updatedAt: z.number().finite()
})

const workOverrideImportSchema = z
    .object({
        id: z.string().min(1),
        type: z.enum(["merge", "split"]),
        members: z.array(z.string()),
        preferredSourceId: z.string().optional(),
        updatedAt: z.number().finite()
    })
    .strict()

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

// ARCH TRACK A (experimental): CRUD for user-imported source profiles.
export async function putArchProfile(id: string, profile: unknown, origin: ArchProfileOrigin = "user"): Promise<void> {
    await db.archProfiles.put({ id, profile, importedAt: Date.now(), origin })
}

// An imported or pulled row must never replace a local one with less: a seed (recognition-only) row
// does not overwrite a source the user added, and a row without a chapter list does not overwrite one
// that has a list. Without this a pull from a device that only has the seed would silently downgrade
// a working added site to tracking-only.
function wouldDowngradeArchProfile(current: StoredArchProfile | undefined, incoming: StoredArchProfile): boolean {
    if (!current) return false
    if (current.origin === "user" && incoming.origin === "seed") return true
    const hasList = (row: StoredArchProfile): boolean =>
        row.derivedList != null ||
        (typeof row.profile === "object" && row.profile !== null && (row.profile as { list?: unknown }).list != null)
    return hasList(current) && !hasList(incoming)
}

// Give a seed row the chapter list derived for it, and hold back the first list of each of its titles from
// counting as new chapters. The check that the row is still that seed shares the transaction with the write:
// an import or restore that landed since the probe began is the user's and is never overwritten. Returns
// whether the list was stored.
export async function storeDerivedSeedList(
    id: string,
    derivedList: unknown,
    isStillSeed: (row: StoredArchProfile) => boolean
): Promise<boolean> {
    return db.transaction("rw", db.archProfiles, db.manga, async () => {
        const row = await db.archProfiles.get(id)
        if (!row || !isStillSeed(row)) return false
        await db.archProfiles.put({ ...row, origin: "seed", derivedList })
        await db.manga.where("sourceId").equals(id).modify({ listBaselinePending: true })
        return true
    })
}

// Replace a user-added site's profile with the one a re-read of its list produced, holding back each title's
// first list from counting as new chapters, in the same transaction as the check that the row is unchanged.
export async function storeReprobedSiteProfile(
    id: string,
    profile: unknown,
    isUnchanged: (row: StoredArchProfile) => boolean
): Promise<boolean> {
    return db.transaction("rw", db.archProfiles, db.manga, async () => {
        const row = await db.archProfiles.get(id)
        if (!row || !isUnchanged(row)) return false
        await db.archProfiles.put({ ...row, profile })
        await db.manga.where("sourceId").equals(id).modify({ listBaselinePending: true })
        return true
    })
}

// Rewrite a profile row's chapter-list recipe, holding back each title's first list from counting as new
// chapters. `change` sees the row as it is inside the transaction and returns undefined to refuse, so a profile
// imported or restored since the caller began is never overwritten.
export async function replaceArchProfileRecipe(
    id: string,
    change: (row: StoredArchProfile) => StoredArchProfile | undefined
): Promise<boolean> {
    return db.transaction("rw", db.archProfiles, db.manga, async () => {
        const row = await db.archProfiles.get(id)
        const next = row ? change(row) : undefined
        if (!next || next.id !== id) return false
        await db.archProfiles.put(next)
        await db.manga.where("sourceId").equals(id).modify({ listBaselinePending: true })
        return true
    })
}

export async function listArchProfiles(): Promise<unknown[]> {
    return (await db.archProfiles.toArray()).map(row => row.profile)
}

export async function listArchProfileRows(): Promise<StoredArchProfile[]> {
    return db.archProfiles.toArray()
}

export async function deleteArchProfile(id: string): Promise<void> {
    await db.archProfiles.delete(id)
}

// ARCH TRACK A: version-pool CRUD. latestChapterNumber is sanitized to finite-or-absent on write,
// so a non-finite value can never poison a comparison or a JSON round-trip (same discipline the
// db.manga tripwire enforces for that table).
function sanitizeVersion(v: VersionRecord): VersionRecord {
    if (v.latestChapterNumber !== undefined && !Number.isFinite(v.latestChapterNumber)) {
        const { latestChapterNumber: _drop, ...rest } = v
        return rest
    }
    return v
}

export async function putVersion(version: VersionRecord): Promise<void> {
    await db.versions.put(sanitizeVersion(version))
}

export async function putVersions(versions: VersionRecord[]): Promise<void> {
    if (versions.length > 0) await db.versions.bulkPut(versions.map(sanitizeVersion))
}

export async function listVersionsByWork(workKey: string): Promise<VersionRecord[]> {
    return db.versions.where("workKey").equals(workKey).toArray()
}

export async function listAllVersions(): Promise<VersionRecord[]> {
    return db.versions.toArray()
}

export async function deleteVersion(id: string): Promise<void> {
    await db.versions.delete(id)
}

// Drop every version row for a source - used when a user-imported source/profile is removed so the
// ranker stops surfacing a version that can no longer be opened.
export async function deleteVersionsForSource(sourceId: string): Promise<void> {
    await db.versions.where("sourceId").equals(sourceId).delete()
}

export async function putWorkOverride(override: WorkOverride): Promise<void> {
    await db.workOverrides.put(override)
}

export async function listWorkOverrides(): Promise<WorkOverride[]> {
    return db.workOverrides.toArray()
}

export async function deleteWorkOverride(id: string): Promise<void> {
    await db.workOverrides.delete(id)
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

export async function cacheCover(mangaId: string, blob: Blob): Promise<void> {
    // Guard against orphaning a covers row for a manga removed between the (often
    // fire-and-forget, network-bound) cover fetch and this write - by now the title may
    // be gone. A bare put() would create a row keyed by a non-existent manga that nothing
    // reconciles, wasting space and able to resurface as a stale image if the id is reused.
    await db.transaction("rw", [db.manga, db.covers], async () => {
        if (!(await db.manga.get(mangaId))) return
        await db.covers.put({ mangaId, blob, cachedAt: Date.now() })
    })
}

export async function dropCachedCover(mangaId: string): Promise<void> {
    await db.covers.delete(mangaId)
}

// A placeholder a site served as the cover is worse than none: without it the library shows the title's initial.
export async function dropPlaceholderCover(mangaId: string): Promise<void> {
    await db.transaction("rw", [db.manga, db.covers], async () => {
        await db.manga.update(mangaId, { coverUrl: undefined })
        await db.covers.delete(mangaId)
    })
}

// A capture re-reads the cover only when it may have changed: a new address, no cached image, or one a week old.
export const COVER_REFRESH_MS = 7 * 86_400_000

export async function hasFreshCover(mangaId: string, coverUrl: string, now = Date.now()): Promise<boolean> {
    const [row, cover] = await Promise.all([db.manga.get(mangaId), db.covers.get(mangaId)])
    if (!row || !cover || row.coverUrl !== coverUrl) return false
    const age = now - cover.cachedAt
    return age >= 0 && age < COVER_REFRESH_MS
}

export async function getCachedCover(mangaId: string): Promise<Blob | undefined> {
    return (await db.covers.get(mangaId))?.blob
}

// Batched lookup for loading a whole library's covers at once - one IndexedDB
// round-trip instead of one per manga, which matters once the library has
// hundreds of entries. Returns the full cover rows (blob + cachedAt) so the
// UI can tell a re-cached blob apart from an unchanged one (capture.ts
// re-caches the cover on every successful capture) without comparing bytes.
export async function getCachedCovers(mangaIds: readonly string[]): Promise<Map<string, CoverCacheRecord>> {
    const records = await db.covers.bulkGet([...mangaIds])
    const out = new Map<string, CoverCacheRecord>()
    records.forEach((record, i) => {
        if (record) out.set(mangaIds[i]!, record)
    })
    return out
}

// Returns the ids of the titles it cleared. What the account showed for them goes too.
export async function clearLibrary(): Promise<string[]> {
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

export async function clearHistory(): Promise<void> {
    await db.transaction("rw", [db.historyEvents, db.progress], async () => {
        await Promise.all([db.historyEvents.clear(), db.progress.clear()])
    })
}

// Account-sync writes (handlers/account.ts). A pulled server copy is applied only after the
// caller has checked it is newer than the local row, so these are plain writes with no merge.
export async function applySyncedManga(mangaId: string, patch: Partial<LibraryManga>): Promise<void> {
    await db.manga.update(mangaId, patch)
}

// What the account last showed for one row. Sync treats a field that differs from it as a local edit.
// `accountSourceId` is the source the account's copy names, kept apart from the address fields, which hold this
// device's own address when the two differ. A chapter count belongs to its source, so it travels only between
// devices on the same one.
export type SyncShadow = SyncValues & { clientId: string; accountSourceId?: string }

export async function saveSyncShadow(shadow: SyncShadow): Promise<void> {
    await db.syncShadow.put(shadow)
}

export async function forgetSyncShadow(clientId: string): Promise<void> {
    await db.syncShadow.delete(clientId)
}

export async function forgetSyncShadows(clientIds: readonly string[]): Promise<void> {
    await db.syncShadow.bulkDelete([...clientIds])
}

export async function clearSyncShadows(): Promise<void> {
    await db.syncShadow.clear()
}

// Untyped table, so `undefined` clears a field. Same idiom as the repair sweeps.
export async function patchSyncedManga(mangaId: string, patch: Record<string, unknown>): Promise<void> {
    await db.table("manga").update(mangaId, patch)
}

// One pulled row: re-reads inside a transaction, because a member's edit can land during a long paged
// pull, and records what the server showed together with the merge. Returns whether the row changed.
export async function mergeSyncedManga(
    mangaId: string,
    shadow: SyncShadow,
    merge: (local: LibraryManga) => Record<string, unknown>
): Promise<boolean> {
    return db.transaction("rw", db.manga, db.syncShadow, async () => {
        const local = await db.manga.get(mangaId)
        if (!local) return false
        const patch = merge(local)
        await db.syncShadow.put(shadow)
        if (Object.keys(patch).length === 0) return false
        await db.table("manga").update(mangaId, patch)
        return true
    })
}

// A push answer for one row: the row and what the account last showed for it are read inside one transaction,
// because a member's edit can land while the push is on the network. `answer` returns the new shadow and the
// local patch. Returns whether the row changed.
export async function applySyncAnswer(
    mangaId: string,
    answer: (
        local: LibraryManga,
        shadow: SyncShadow | undefined
    ) => { shadow: SyncShadow; patch: Record<string, unknown> }
): Promise<boolean> {
    return db.transaction("rw", db.manga, db.syncShadow, async () => {
        const local = await db.manga.get(mangaId)
        if (!local) return false
        const { shadow, patch } = answer(local, await db.syncShadow.get(mangaId))
        await db.syncShadow.put(shadow)
        if (Object.keys(patch).length === 0) return false
        await db.table("manga").update(mangaId, patch)
        return true
    })
}

// The link a row's own address implies. Without a link a title is never checked for updates.
function impliedSourceLink(row: LibraryManga): SourceLinkRecord | undefined {
    const url = row.mangaUrl
    if (!url || !/^https?:\/\//i.test(url)) return undefined
    return {
        mangaId: row.id,
        sourceId: row.sourceId,
        url,
        ...(row.sourceMangaId ? { sourceMangaId: row.sourceMangaId } : {}),
        ...(row.title.trim() ? { title: row.title.trim() } : {}),
        addedAt: row.addedAt,
        updatedAt: Date.now()
    }
}

// A pulled title that is not here. Returns false, writing nothing, when a title with its id was added here
// since the caller looked: that one is merged with the pulled copy instead of replaced by it.
export async function addSyncedManga(record: LibraryManga): Promise<boolean> {
    return db.transaction("rw", db.manga, db.sourceLinks, async () => {
        if (await db.manga.get(record.id)) return false
        await db.manga.put(record)
        const link = impliedSourceLink(record)
        if (link && !(await db.sourceLinks.get(record.id))) await db.sourceLinks.put(link)
        return true
    })
}

// Titles pulled from the account sync before addSyncedManga wrote a link have none. Rebuilds it from the
// row so those titles are checked again instead of each waiting for a manual relink.
export async function restoreSourceLink(mangaId: string): Promise<SourceLinkRecord | undefined> {
    return db.transaction("rw", db.manga, db.sourceLinks, async () => {
        const existing = await db.sourceLinks.get(mangaId)
        if (existing) return existing
        const row = await db.manga.get(mangaId)
        const link = row ? impliedSourceLink(row) : undefined
        if (link) await db.sourceLinks.put(link)
        return link
    })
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
    if (ownVersion?.observedVia === "own-source") await db.versions.delete(ownVersionId)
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
    await db.transaction("rw", mangaTables(), async () => deleteMangaRows(await db.manga.get(mangaId), mangaId))
}

// A pulled delete: re-reads inside the transaction, because the backup taken before it is slow and a
// member's edit can land meanwhile. A row edited after the delete was made stays. Returns whether it went.
export async function removeSyncedMangaUnlessNewer(mangaId: string, deletedAt: number): Promise<boolean> {
    return db.transaction("rw", mangaTables(), async () => {
        const local = await db.manga.get(mangaId)
        if (!local || local.updatedAt > deletedAt) return false
        await deleteMangaRows(local, mangaId)
        return true
    })
}

export async function rekeyManga(oldId: string, next: LibraryManga, newSourceLink: SourceLinkRecord): Promise<void> {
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
            if (existing) {
                // Merge preserved user fields from whichever record has them. Build with
                // conditional spreads so we never assign `undefined` to an optional field
                // (exactOptionalPropertyTypes is on).
                const mergedLastReadNumber = maxDefined(existing.lastReadChapterNumber, next.lastReadChapterNumber)
                const mergedLastReadAt = maxDefined(existing.lastReadAt, next.lastReadAt)
                const lastReadChapterId = next.lastReadChapterId ?? existing.lastReadChapterId
                // The link follows the read number it belongs to: from the copy whose number wins.
                const existingReadAhead =
                    existing.lastReadChapterNumber !== undefined &&
                    (next.lastReadChapterNumber === undefined ||
                        existing.lastReadChapterNumber > next.lastReadChapterNumber)
                const lastReadChapterUrl = existingReadAhead
                    ? existing.lastReadChapterUrl
                    : (next.lastReadChapterUrl ??
                      (existing.lastReadChapterNumber === next.lastReadChapterNumber
                          ? existing.lastReadChapterUrl
                          : undefined))
                const rating = next.rating ?? existing.rating
                // Categories are a list - union them instead of letting one side's tags
                // silently disappear just because the other record also had some set.
                const mergedCategories = [...new Set([...(existing.categories ?? []), ...(next.categories ?? [])])]
                const categories = mergedCategories.length > 0 ? mergedCategories : undefined
                const notes = next.notes ?? existing.notes
                const nsfw = next.nsfw ?? existing.nsfw
                const manualTracking = next.manualTracking ?? existing.manualTracking
                const onHold = next.onHold ?? existing.onHold
                const readingStatus = next.readingStatus ?? existing.readingStatus
                const readingDirection = next.readingDirection ?? existing.readingDirection
                const pageFit = next.pageFit ?? existing.pageFit
                const pageWidthPct = next.pageWidthPct ?? existing.pageWidthPct
                const noGapContinuous = next.noGapContinuous ?? existing.noGapContinuous
                const continuousScroll = next.continuousScroll ?? existing.continuousScroll
                const readerTheme = next.readerTheme ?? existing.readerTheme
                const workId = next.workId ?? existing.workId
                // Enrichment: adopt whichever side has it (see mergeMangaRecords) so a relink-merge
                // into a non-enriched row keeps AniList linkage + cached genres.
                const anilistId = next.anilistId ?? existing.anilistId
                const genres = next.genres ?? existing.genres
                const metadataUpdatedAt = next.metadataUpdatedAt ?? existing.metadataUpdatedAt
                next = {
                    ...withoutChapterLink(next),
                    addedAt: Math.min(existing.addedAt, next.addedAt),
                    ...(mergedLastReadNumber !== undefined ? { lastReadChapterNumber: mergedLastReadNumber } : {}),
                    ...(lastReadChapterUrl !== undefined ? { lastReadChapterUrl } : {}),
                    ...(lastReadChapterId !== undefined ? { lastReadChapterId } : {}),
                    ...(mergedLastReadAt !== undefined ? { lastReadAt: mergedLastReadAt } : {}),
                    ...(rating !== undefined ? { rating } : {}),
                    ...(categories !== undefined ? { categories } : {}),
                    ...(notes !== undefined ? { notes } : {}),
                    ...(nsfw !== undefined ? { nsfw } : {}),
                    ...(manualTracking !== undefined ? { manualTracking } : {}),
                    ...(onHold !== undefined ? { onHold } : {}),
                    ...(readingStatus !== undefined ? { readingStatus } : {}),
                    ...(readingDirection !== undefined ? { readingDirection } : {}),
                    ...(pageFit !== undefined ? { pageFit } : {}),
                    ...(pageWidthPct !== undefined ? { pageWidthPct } : {}),
                    ...(noGapContinuous !== undefined ? { noGapContinuous } : {}),
                    ...(continuousScroll !== undefined ? { continuousScroll } : {}),
                    ...(readerTheme !== undefined ? { readerTheme } : {}),
                    ...(anilistId !== undefined ? { anilistId } : {}),
                    ...(genres !== undefined ? { genres } : {}),
                    ...(metadataUpdatedAt !== undefined ? { metadataUpdatedAt } : {}),
                    ...(workId !== undefined ? { workId } : {})
                }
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
            const chapters = await db.chapters.where("mangaId").equals(oldId).toArray()
            await rekeyManga(oldId, next, newSourceLink)
            await db.chapters.bulkPut(chapters.map(chapter => ({ ...chapter, mangaId: next.id })))
        }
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
    await db.transaction("rw", [db.manga, db.versions, db.sourcePrefs], async () => {
        if ((await db.manga.where("sourceId").equals(fromSourceId).count()) > 0) return
        await db.versions.where("sourceId").equals(fromSourceId).delete()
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
            await db.versions.delete(`${row.sourceId}:${row.sourceMangaId}`)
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
// same-source duplicate instead of being treated as foreign.
export async function mergeMangaRecords(
    primaryId: string,
    loserIds: string[],
    options: { sameSite?: boolean; placedAt?: number } = {}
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
                // Chapter numbers are only comparable within a single source: different
                // sources split/number the same manga's chapters differently (see the
                // chapterNumberingUnreliable comment on LibraryManga). Maxing across sources
                // let a loser's higher-but-differently-numbered count inflate the primary,
                // which the next update check then silently reverted while mis-reporting the
                // title as updated (its id-change branch always fires for a carried foreign
                // chapter id) - see checkUpdates's "advanced" gate for the other half of this
                // fix. So: max within the same source (a true re-added duplicate), but
                // across sources the primary's own number+id pairs win, and a loser's pair
                // is only adopted to fill a slot where the primary has neither a number nor
                // an id. Losers are processed same-source-first (see the sort above this
                // loop) so a later same-source loser's legitimate max can't reintroduce a
                // cross-source dangling id into a slot an earlier cross-source loser filled.
                // Note: lastReadChapterNumber inflated by a past cross-source merge before
                // this fix landed self-heals the next time the user reads any chapter of
                // the title (saveProgress overwrites both the number and id from real
                // progress) - no migration is attempted here.
                const sameSource = options.sameSite === true || loser.sourceId === merged.sourceId
                const fillLastRead =
                    !sameSource && merged.lastReadChapterNumber === undefined && merged.lastReadChapterId === undefined
                const fillLatest =
                    !sameSource && merged.latestChapterNumber === undefined && merged.latestChapterId === undefined
                const mergedLastReadNumber = sameSource
                    ? maxDefined(merged.lastReadChapterNumber, loser.lastReadChapterNumber)
                    : fillLastRead
                      ? loser.lastReadChapterNumber
                      : merged.lastReadChapterNumber
                const mergedLatestNumber = sameSource
                    ? maxDefined(merged.latestChapterNumber, loser.latestChapterNumber)
                    : fillLatest
                      ? loser.latestChapterNumber
                      : merged.latestChapterNumber
                const loserLatestWins = sameSource
                    ? loser.latestChapterId !== undefined &&
                      ((loser.latestChapterNumber ?? 0) > (merged.latestChapterNumber ?? 0) ||
                          merged.latestChapterId === undefined)
                    : fillLatest && loser.latestChapterId !== undefined
                const loserLastReadWins = sameSource
                    ? loser.lastReadChapterId !== undefined &&
                      ((loser.lastReadChapterNumber ?? 0) > (merged.lastReadChapterNumber ?? 0) ||
                          merged.lastReadChapterId === undefined)
                    : fillLastRead && loser.lastReadChapterId !== undefined
                // Same-source: if the number advanced to the loser's higher value but the
                // loser carried no id to bring along, the primary's old id now points at a
                // LOWER chapter than the number claims - clear it (self-heals on next read)
                // rather than leave number and id desynced.
                const clearLatestId =
                    sameSource && !loserLatestWins && mergedLatestNumber !== merged.latestChapterNumber
                const clearLastReadId =
                    sameSource && !loserLastReadWins && mergedLastReadNumber !== merged.lastReadChapterNumber
                const mergedLastReadAt = maxDefined(merged.lastReadAt, loser.lastReadAt)
                // The link follows the read number it belongs to.
                const lastReadChapterUrl =
                    mergedLastReadNumber !== merged.lastReadChapterNumber
                        ? loser.lastReadChapterUrl
                        : (merged.lastReadChapterUrl ??
                          (loser.lastReadChapterNumber === mergedLastReadNumber ? loser.lastReadChapterUrl : undefined))
                const mergedCategories = [...new Set([...(merged.categories ?? []), ...(loser.categories ?? [])])]
                const categories = mergedCategories.length > 0 ? mergedCategories : undefined
                // Notes: if both sides have non-empty notes, join them (never silently drop one side's notes just
                // because the other also had some); otherwise whichever side has notes wins.
                const notes =
                    merged.notes && loser.notes ? joinNotes(merged.notes, loser.notes) : (merged.notes ?? loser.notes)
                const rating = merged.rating ?? loser.rating
                const nsfw = merged.nsfw ?? loser.nsfw
                const manualTracking = merged.manualTracking ?? loser.manualTracking
                const onHold = merged.onHold ?? loser.onHold
                const readingStatus = merged.readingStatus ?? loser.readingStatus
                const readingDirection = merged.readingDirection ?? loser.readingDirection
                const pageFit = merged.pageFit ?? loser.pageFit
                const pageWidthPct = merged.pageWidthPct ?? loser.pageWidthPct
                const noGapContinuous = merged.noGapContinuous ?? loser.noGapContinuous
                const continuousScroll = merged.continuousScroll ?? loser.continuousScroll
                const readerTheme = merged.readerTheme ?? loser.readerTheme
                const workId = merged.workId ?? loser.workId
                // Enrichment fields: adopt the loser's when the primary lacks them, matching
                // mergeManga + saveResolvedChapter - otherwise merging a duplicate into a
                // non-enriched primary loses AniList linkage + cached genres (Discover seeds off them).
                const anilistId = merged.anilistId ?? loser.anilistId
                const genres = merged.genres ?? loser.genres
                const metadataUpdatedAt = merged.metadataUpdatedAt ?? loser.metadataUpdatedAt

                merged = {
                    ...withoutChapterLink(merged),
                    addedAt: Math.min(merged.addedAt, loser.addedAt),
                    ...(mergedLastReadNumber !== undefined ? { lastReadChapterNumber: mergedLastReadNumber } : {}),
                    ...(lastReadChapterUrl !== undefined ? { lastReadChapterUrl } : {}),
                    ...(mergedLatestNumber !== undefined ? { latestChapterNumber: mergedLatestNumber } : {}),
                    ...(loserLatestWins
                        ? { latestChapterId: loser.latestChapterId }
                        : clearLatestId
                          ? { latestChapterId: undefined }
                          : {}),
                    ...(loserLastReadWins
                        ? { lastReadChapterId: loser.lastReadChapterId }
                        : clearLastReadId
                          ? { lastReadChapterId: undefined }
                          : {}),
                    ...(mergedLastReadAt !== undefined ? { lastReadAt: mergedLastReadAt } : {}),
                    ...(categories !== undefined ? { categories } : {}),
                    ...(notes !== undefined ? { notes } : {}),
                    ...(rating !== undefined ? { rating } : {}),
                    ...(nsfw !== undefined ? { nsfw } : {}),
                    ...(manualTracking !== undefined ? { manualTracking } : {}),
                    ...(onHold !== undefined ? { onHold } : {}),
                    ...(readingStatus !== undefined ? { readingStatus } : {}),
                    ...(readingDirection !== undefined ? { readingDirection } : {}),
                    ...(pageFit !== undefined ? { pageFit } : {}),
                    ...(pageWidthPct !== undefined ? { pageWidthPct } : {}),
                    ...(noGapContinuous !== undefined ? { noGapContinuous } : {}),
                    ...(continuousScroll !== undefined ? { continuousScroll } : {}),
                    ...(readerTheme !== undefined ? { readerTheme } : {}),
                    ...(anilistId !== undefined ? { anilistId } : {}),
                    ...(genres !== undefined ? { genres } : {}),
                    ...(metadataUpdatedAt !== undefined ? { metadataUpdatedAt } : {}),
                    ...(workId !== undefined ? { workId } : {})
                }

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

            if (options.placedAt !== undefined) merged = { ...merged, placedAt: options.placedAt }
            await db.manga.put(merged)
            return merged
        }
    )
}

// Re-points one fallback-created "loser" manga's read progress/history onto the
// canonical chapter list, per CHAPTER rather than blindly re-pointing everything to a
// single chapter id - trackExternalChapter can attach a SECOND (or later) external
// chapter read to an already-fallback-created manga record (see its direct-id-lookup
// and slug-match branches), so a loser can carry more than one tracked chapter. Used
// by the library cleanup tool (handlers/library.ts) as part of applyCleanupGroup,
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
function findCanonicalChapter(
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
    const translated: ChapterRecord[] = []
    const loserChapters = await db.chapters.where("mangaId").equals(loserId).toArray()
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
                const newer = extProgress.updatedAt >= existingCanonical.updatedAt ? extProgress : existingCanonical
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
        const dupeIds = canonHistory.filter(e => e.id !== undefined && !keepIds.has(e.id)).map(e => e.id as number)
        if (dupeIds.length > 0) await db.historyEvents.bulkDelete(dupeIds)
    }
    return translated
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
        await db.manga.update(mangaId, patch as Partial<LibraryManga>)
    }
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
            const translatedChapters: ChapterRecord[] = []
            for (const loserId of loserIds) {
                translatedChapters.push(...(await remapExternalChapterProgress(loserId, canonicalChapters)))
            }
            const merged = await mergeMangaRecords(canonicalId, loserIds)
            await fixupDanglingChapterIds(merged.id, canonicalChapters, translatedChapters)
            return (await db.manga.get(merged.id)) ?? merged
        }
    )
}

// A title that is really just a chapter label ("<Series> Chapter 129", "Ch. 5", "Episode 12")
// leaked from a chapter page - used to stop such a string overwriting a real series name.
export function looksLikeChapterTitle(title: string | undefined): boolean {
    return typeof title === "string" && /\b(?:chapter|chap|ch|episode|ep)\.?\s*\d+(?:[.-]\d+)?\s*$/i.test(title)
}

export async function saveResolvedChapter(input: {
    manga: MangaRecord
    chapter: ChapterRecord
    sourceLink: SourceLinkRecord
    chapters?: ChapterRecord[]
}): Promise<void> {
    await db.transaction("rw", db.manga, db.sourceLinks, db.chapters, async () => {
        const existing = await db.manga.get(input.manga.id)
        const manga: LibraryManga = {
            ...input.manga,
            sourceId: input.chapter.sourceId,
            sourceUrl: input.chapter.url,
            ...(input.sourceLink.sourceMangaId ? { sourceMangaId: input.sourceLink.sourceMangaId } : {}),
            mangaUrl: input.sourceLink.url,
            latestChapterId: input.chapter.id,
            ...(Number.isFinite(input.chapter.sortKey) ? { latestChapterNumber: input.chapter.sortKey } : {}),
            // Never let a chapter-page-derived "<Series> Chapter N" title overwrite a good
            // stored series name (Asura's chapter pages leak a chapter-suffixed title past the
            // adapter strip). Asymmetric: when the STORED title is clean and the incoming one is
            // chapter-shaped, keep the stored name; when the stored one is itself chapter-shaped
            // and the incoming is clean, the incoming wins (default), self-healing an already-
            // renamed entry on its next capture.
            ...(existing?.title && looksLikeChapterTitle(input.manga.title) && !looksLikeChapterTitle(existing.title)
                ? { title: existing.title }
                : {}),
            // A chapter page that only knows the series id offers that id as the title.
            ...(existing?.title && input.manga.title === input.sourceLink.sourceMangaId
                ? { title: existing.title, normalizedTitle: existing.normalizedTitle }
                : {}),
            // A chapter page rarely knows the series' cover or status, and not knowing is not news.
            ...(existing?.coverUrl && !input.manga.coverUrl ? { coverUrl: existing.coverUrl } : {}),
            ...(existing?.status && existing.status !== "unknown" && input.manga.status === "unknown"
                ? { status: existing.status }
                : {}),
            // Preserve user-controlled and read-progress fields from the existing record
            // so a re-capture never silently clears ratings, categories, notes, or history.
            ...(existing?.lastReadChapterId ? { lastReadChapterId: existing.lastReadChapterId } : {}),
            ...(existing?.lastReadChapterNumber !== undefined
                ? { lastReadChapterNumber: existing.lastReadChapterNumber }
                : {}),
            ...(existing?.lastReadChapterUrl !== undefined ? { lastReadChapterUrl: existing.lastReadChapterUrl } : {}),
            ...(existing?.lastReadAt !== undefined ? { lastReadAt: existing.lastReadAt } : {}),
            ...(existing?.manualTracking !== undefined ? { manualTracking: existing.manualTracking } : {}),
            ...(existing?.onHold !== undefined ? { onHold: existing.onHold } : {}),
            ...(existing?.readingStatus !== undefined ? { readingStatus: existing.readingStatus } : {}),
            ...(existing?.categories !== undefined ? { categories: existing.categories } : {}),
            ...(existing?.nsfw !== undefined ? { nsfw: existing.nsfw } : {}),
            ...(existing?.notes !== undefined ? { notes: existing.notes } : {}),
            ...(existing?.readingDirection !== undefined ? { readingDirection: existing.readingDirection } : {}),
            ...(existing?.pageFit !== undefined ? { pageFit: existing.pageFit } : {}),
            ...(existing?.pageWidthPct !== undefined ? { pageWidthPct: existing.pageWidthPct } : {}),
            ...(existing?.noGapContinuous !== undefined ? { noGapContinuous: existing.noGapContinuous } : {}),
            ...(existing?.continuousScroll !== undefined ? { continuousScroll: existing.continuousScroll } : {}),
            ...(existing?.readerTheme !== undefined ? { readerTheme: existing.readerTheme } : {}),
            // Enrichment / sort fields that live only on LibraryManga (the incoming source
            // MangaRecord can't carry them): preserve them so a re-capture doesn't break
            // AniList linkage, re-trigger metadata enrichment, or lose the recently-updated
            // sort timestamp.
            ...(existing?.anilistId !== undefined ? { anilistId: existing.anilistId } : {}),
            ...(existing?.genres !== undefined ? { genres: existing.genres } : {}),
            ...(existing?.metadataUpdatedAt !== undefined ? { metadataUpdatedAt: existing.metadataUpdatedAt } : {}),
            ...(existing?.latestChapterAt !== undefined ? { latestChapterAt: existing.latestChapterAt } : {}),
            ...(existing?.chapterNumberingUnreliable !== undefined
                ? { chapterNumberingUnreliable: existing.chapterNumberingUnreliable }
                : {}),
            ...(existing?.workId !== undefined ? { workId: existing.workId } : {}),
            // rating lives in MangaRecord - prefer existing if the source didn't supply one
            ...(!input.manga.rating && existing?.rating !== undefined ? { rating: existing.rating } : {})
        }
        await db.manga.put(manga)
        await db.sourceLinks.put(input.sourceLink)
        await db.chapters.bulkPut(input.chapters ?? [input.chapter])
    })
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
    await db.transaction("rw", [db.chapters, db.manga], async () => {
        // Re-check inside the transaction: reader:resolve runs a network fetch first, so the
        // user may have removed the title (or it was never in the library) by now. Writing the
        // chapter row anyway would orphan it under a mangaId with no parent - the same guard
        // saveProgress/applyUpdateCheckResult use. No manga row -> nothing to track, skip.
        const existing = await db.manga.get(input.mangaId)
        if (existing === undefined) return
        await db.chapters.put(input.chapter)
        if (input.coverUrl && !existing.coverUrl) {
            await db.manga.update(input.mangaId, { coverUrl: input.coverUrl })
        }
    })
}

// Thin wrapper so handlers never call db.manga.update directly (see the
// no-restricted-syntax guard scoped to handlers/** in eslint.config.js). Passing
// `undefined` for a field clears it, matching Dexie's update() semantics.
export async function updateManga(mangaId: string, patch: Partial<LibraryManga>): Promise<void> {
    await db.manga.update(mangaId, patch)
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
    if (
        existing.readingStatus === undefined &&
        candidate.readingStatus !== undefined &&
        !(candidate.readingStatus === "planning" && hasRead)
    ) {
        // No readingStatusUpdatedAt: a status out of an old file is not a change made now, so status
        // sync falls back to lastReadAt and a newer AniList status still wins.
        patch.readingStatus = candidate.readingStatus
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
        pending.lastReadChapterNumber = read
        pending.latestChapterNumber = Math.max(pending.latestChapterNumber ?? 0, read)
        if (copy.lastReadAt !== undefined)
            pending.lastReadAt = maxDefined(pending.lastReadAt, copy.lastReadAt) as number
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
            }
            if (patch.lastReadChapterNumber !== undefined || patch.categories || patch.notes || patch.readingStatus) {
                update.updatedAt = now
            }
            await db.manga.update(id, update)
        }
        if (toWrite.length > 0) await db.manga.bulkPut(toWrite)
        return { rows, counts }
    })
}

// Additive import used by single-title adds and the AniList list import: new rows only, an existing
// match is left as it is (apart from an anilistId backfill on a distinctive title).
export async function addImportedManga(candidates: LibraryManga[]): Promise<{ imported: number; skipped: number }> {
    const { counts } = await mergeImportedManga(candidates)
    return { imported: counts.new, skipped: candidates.length - counts.new }
}
// Thin wrapper so handlers never call db.chapters.bulkPut directly.
export async function putChapters(chapters: ChapterRecord[]): Promise<void> {
    if (chapters.length === 0) return
    await db.transaction("rw", [db.chapters, db.manga, db.progress, db.historyEvents], async () => {
        // Every caller fetches the chapter list over the network first, then caches it here.
        // If the user removed the title in that window, writing its chapters would orphan them
        // under a parentless mangaId. Only persist rows whose manga still exists (checked in
        // the transaction, per distinct mangaId so a mixed batch is filtered, not all-or-nothing).
        const ids = [...new Set(chapters.map(c => c.mangaId))]
        const present = (await Promise.all(ids.map(id => db.manga.get(id)))).filter(
            (m): m is LibraryManga => m !== undefined
        )
        for (const manga of present) {
            await dropRenumberedRows(
                manga,
                await db.chapters.where("mangaId").equals(manga.id).toArray(),
                chapters.filter(c => c.mangaId === manga.id)
            )
        }
        const live = new Set(present.map(m => m.id))
        const rows = chapters.filter(c => live.has(c.mangaId))
        if (rows.length > 0) await db.chapters.bulkPut(rows)
    })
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
            await rekeyManga(oldId, next, newSourceLink)
            await db.chapters.put(chapter)
        }
    )
}

// library:link-url synchronous part - update the manga's source fields and write
// its source link in one transaction.
export async function linkMangaToUrl(
    mangaId: string,
    mangaPatch: Partial<LibraryManga>,
    sourceLink: SourceLinkRecord
): Promise<void> {
    await db.transaction("rw", db.manga, db.sourceLinks, async () => {
        await db.manga.update(mangaId, mangaPatch)
        await db.sourceLinks.put(sourceLink)
    })
}

// library:link-url background chapter fetch - store the fetched chapters and,
// when a latest patch is supplied, the manga's latest-chapter fields, atomically.
export async function saveLinkedChapters(
    mangaId: string,
    chapters: ChapterRecord[],
    latestPatch: Partial<LibraryManga> | undefined
): Promise<void> {
    await db.transaction("rw", db.chapters, db.manga, async () => {
        // The chapter list is fetched over the network first; if the user removed the title in
        // the meantime, writing its chapters now would orphan them (no parent manga row). Skip.
        if ((await db.manga.get(mangaId)) === undefined) return
        await db.chapters.bulkPut(chapters)
        if (latestPatch) await db.manga.update(mangaId, latestPatch)
    })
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
    await db.transaction("rw", db.manga, db.sourceLinks, db.chapters, async () => {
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
    })
}

// updates:check per-title write - store the freshly-listed chapters (optionally
// purging stale MangaHub rows), and re-point the manga's latest-chapter fields on
// an id change. Returns whether the latest chapter genuinely ADVANCED (a higher
// number, or an unnumberable chapter) - the caller uses that to count the title as
// updated and publish a live event. An id change with a same-or-lower number is a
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
    await db.transaction("rw", [db.chapters, db.manga, db.sourceLinks, db.progress, db.historyEvents], async () => {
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
        const stored = input.profileListed ? await db.chapters.where("mangaId").equals(input.mangaId).toArray() : []
        await db.chapters.bulkPut(input.chapters)
        if (input.purgeStaleMangahub) {
            await input.purgeStaleMangahub(new Set(input.chapters.map(c => c.id)))
        }
        if (input.profileListed) await foldVisitRows(current, stored, input.chapters)
        const latest = input.latest
        const previousNumber = input.profileListed ? current.latestChapterNumber : input.previousLatestChapterNumber
        const previousId = input.profileListed ? current.latestChapterId : input.previousLatestChapterId
        stoppedShort =
            input.profileListed === true &&
            latest !== undefined &&
            previousNumber !== undefined &&
            latest.sortKey < previousNumber
        if (latest && latest.id !== previousId && !stoppedShort) {
            const baseline =
                input.profileListed === true &&
                (current.listBaselinePending === true || (previousNumber === undefined && previousId === undefined))
            advanced = !baseline && (!Number.isFinite(latest.sortKey) || latest.sortKey > (previousNumber ?? -1))
            await db.manga.update(input.mangaId, {
                latestChapterId: latest.id,
                sourceUrl: latest.url,
                ...(Number.isFinite(latest.sortKey) ? { latestChapterNumber: latest.sortKey } : {}),
                // The source itself now lists a lower latest (a re-slug or a removed chapter), so sync may lower it.
                ...(previousNumber !== undefined && Number.isFinite(latest.sortKey) && latest.sortKey < previousNumber
                    ? { latestResetAt: Date.now() }
                    : {}),
                // Stamp the new-chapter time only on a genuine advance, not on a re-slug
                // (id change with a same-or-lower number), so "recently updated" reflects
                // real releases.
                ...(advanced ? { latestChapterAt: Date.now() } : {}),
                updatedAt: Date.now()
            })
        }
        if (current.listBaselinePending && input.chapters.length > 0) {
            await db.manga.update(input.mangaId, {
                listBaselinePending: undefined
            } as unknown as Partial<LibraryManga>)
        }
    })
    return { advanced, stoppedShort, superseded }
}

// The chapters an update check may count for a title. When a title's chapters in the reader's language are taken
// off the site, the source lists every language instead, and those must not show up as new chapters for someone
// who follows it in their own language: the stored chapters in that language stand in, which also brings back down
// a count other languages already raised. A title never seen in the language keeps the fallback, so one followed
// only in another language still updates.
export async function chaptersForUpdateCheck(
    mangaId: string,
    chapters: ChapterRecord[],
    language: string | undefined
): Promise<ChapterRecord[]> {
    if (!language) return chapters
    const matched = chapters.filter(c => !c.language || c.language === language)
    if (matched.length > 0) return matched
    const stored = await db.chapters
        .where("mangaId")
        .equals(mangaId)
        .filter(c => c.language === language)
        .toArray()
    return stored.length > 0 ? stored : chapters
}

// MangaHub stale-chapter repair - like applyUpdateCheckResult but gated on the
// manga still existing (a concurrent remove/merge during the network fetch must
// stick). Returns false when the manga was gone, so the caller skips its
// publishLive. purgeStaleMangahub is injected for the same circular-import reason.
// MangaHub chapter URLs are /chapter/{slug}/chapter-{N} where N is frequently an internal
// id at or above this floor, not the real chapter number. The adapter derives the true
// number from the page's visible span (see INTERNAL_ID_MIN in the mangahub adapter, now in the site lab);
// trackExternalChapter and the repair sweep use this to reject an internal-id-sized number.
const MANGAHUB_INTERNAL_ID_MIN = 100_000

export async function repairMangahubChapters(input: {
    mangaId: string
    chapters: ChapterRecord[]
    latest: ChapterRecord | undefined
    purgeStaleMangahub: (freshChapterIds: Set<string>) => Promise<void>
}): Promise<boolean> {
    return db.transaction("rw", db.chapters, db.manga, async () => {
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
        if ((existing.lastReadChapterNumber ?? 0) >= MANGAHUB_INTERNAL_ID_MIN) {
            await db.table("manga").update(input.mangaId, {
                lastReadChapterNumber: undefined,
                lastReadChapterId: undefined,
                lastReadAt: undefined,
                progressResetAt: Date.now(),
                updatedAt: Date.now()
            })
        }
        return true
    })
}

// Purely local heal for a title of any source whose chapter numbers hold a site-wide internal id (at or above
// the floor) instead of a real chapter number. Needs no network. A visit row numbered from an id address
// moves, with its progress and history, onto the listed row for the same address; an id-numbered row with no
// listed twin is deleted with what it carried. The badge comes from the highest real row. The read position
// comes from the row the read visit moved onto, else the furthest completed real chapter, else it is cleared:
// an internal id says nothing about how far the user got. Returns true when it changed anything.
export async function clampIdSizedChapterNumbers(mangaId: string): Promise<boolean> {
    return db.transaction("rw", db.chapters, db.manga, db.progress, db.historyEvents, async () => {
        const existing = await db.manga.get(mangaId)
        if (existing === undefined) return false
        const rows = await db.chapters.where("mangaId").equals(mangaId).toArray()
        const isIdSized = (c: ChapterRecord) => Number.isFinite(c.sortKey) && c.sortKey >= MANGAHUB_INTERNAL_ID_MIN
        const poisoned = rows.filter(isIdSized)
        const real = rows.filter(c => Number.isFinite(c.sortKey) && !isIdSized(c))
        const latestPoisoned = (existing.latestChapterNumber ?? 0) >= MANGAHUB_INTERNAL_ID_MIN
        const lastReadPoisoned = (existing.lastReadChapterNumber ?? 0) >= MANGAHUB_INTERNAL_ID_MIN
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

const MANGA_PATH_MARKERS = ["manga", "comic", "comics", "series", "manhwa", "manhua", "title", "read"]
// First path segments that name a chapter/reading context, never a title. Sites like
// MangaDex address chapters as /chapter/<opaque-id> with no series slug anywhere in the
// path, so the segments[0] fallback below would hand back "chapter" as the "slug" for
// EVERY title on the source - collapsing them all onto one record via sameHostSlug. Treat
// these as "no reliable slug" (null) instead.
const NON_TITLE_SEGMENTS = new Set(["chapter", "chapters", "chap", "viewer", "episode", "episodes", "reader"])
const WEBTOONS_HOSTNAMES = new Set(["www.webtoons.com", "webtoons.com"])

export const EXTERNAL_CHAPTER_TITLE = "External chapter"

// A chapter id with no meaning in it: a UUID or a long hex string. Its digits are never a chapter number.
const OPAQUE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i

// Some readers keep the page in the address (/chapter/<opaque id>/<page>), so it changes on every page turn
// while the chapter stays the same. A readable slug is left alone: /chapter/<series>/12 can be chapter 12.
export function chapterUrlWithoutPage(url: string): string {
    const parsed = new URL(url)
    const segments = parsed.pathname.split("/").filter(Boolean)
    const [marker, id, page] = segments.slice(-3)
    if (
        marker === undefined ||
        id === undefined ||
        page === undefined ||
        !NON_TITLE_SEGMENTS.has(marker.toLowerCase()) ||
        !OPAQUE_ID.test(id) ||
        !/^\d{1,4}$/.test(page)
    ) {
        return url
    }
    parsed.pathname = `/${segments.slice(0, -1).join("/")}`
    parsed.hash = ""
    return parsed.toString()
}

// A placeholder's address can be the whole site. It names no title, so nothing on the site belongs to it.
export function isSiteWideUrl(url: string): boolean {
    try {
        return new URL(url).pathname === "/"
    } catch {
        return false
    }
}

// Returns null when no reliable per-title slug can be derived - callers must treat
// null as "unknown", never as a value that can match another null (see sameHostSlug).
function deriveSlug(u: URL): string | null {
    const segments = u.pathname.split("/").filter(Boolean)
    const markerIndex = segments.findIndex(s => MANGA_PATH_MARKERS.includes(s.toLowerCase()))
    const afterMarker = markerIndex >= 0 ? segments[markerIndex + 1] : undefined
    if (afterMarker) return afterMarker
    const last = segments[segments.length - 1] ?? ""
    const readerStyle = last.match(/^(.*?)-chapter[-_]/i)
    if (readerStyle?.[1]) return readerStyle[1]
    // Webtoons paths are always /<locale>/<genre>/<slug>/... with no MANGA_PATH_MARKERS
    // segment, so falling back to segments[0] degenerates to the locale token ("en") for
    // EVERY Webtoons URL - making sameHostSlug() spuriously match any two Webtoons titles.
    // Use the title_no query param (unique per series, present on both the .../list?title_no=X
    // and .../<series>/episode-N/viewer?title_no=X shapes) instead, and return null - never a
    // spuriously-matchable value - when even that's absent.
    if (WEBTOONS_HOSTNAMES.has(u.hostname)) {
        const titleNo = u.searchParams.get("title_no")
        return titleNo ? `title_no:${titleNo}` : null
    }
    const first = segments[0]
    return first && !NON_TITLE_SEGMENTS.has(first.toLowerCase()) ? first : null
}

// The adapter-normalized (rotation-stable) slug of a URL, or null when no slug can be
// derived or parsing fails. Used only for the rotation-tolerant external-track match.
function normalizedSlugOf(url: string, normalize: (slug: string) => string): string | null {
    try {
        const slug = deriveSlug(new URL(url))
        return slug ? normalize(slug) : null
    } catch {
        return null
    }
}

function deriveMangaUrl(u: URL, slug: string | null): string {
    const segments = u.pathname.split("/").filter(Boolean)
    const markerIndex = segments.findIndex(s => MANGA_PATH_MARKERS.includes(s.toLowerCase()))
    const marker = markerIndex >= 0 ? segments[markerIndex] : undefined
    if (marker && segments[markerIndex + 1]) return `${u.origin}/${marker.toLowerCase()}/${segments[markerIndex + 1]}/`
    return slug ? `${u.origin}/manga/${slug}/` : u.origin
}

function sameHostSlug(a: string, b: string): boolean {
    try {
        const ua = new URL(a)
        const ub = new URL(b)
        if (ua.hostname !== ub.hostname) return false
        const sa = deriveSlug(ua)
        // Boolean(sa) rejects null (and "") so two undeterminable slugs never match.
        return Boolean(sa) && sa === deriveSlug(ub)
    } catch {
        return false
    }
}

// Prefix match with a word-boundary check: the character immediately after the
// matched prefix must be "/" or end-of-string. A raw `url.startsWith(prefix)` treats
// ".../manga/solo-leveling" as a prefix of ".../manga/solo-leveling-ragnarok/chapter-3"
// since the substring matches with no boundary check - this rejects that false match
// while still accepting ".../manga/solo-leveling/chapter-3".
function startsWithUrlPrefix(url: string, prefix: string): boolean {
    const trimmed = prefix.replace(/\/$/, "")
    if (!url.startsWith(trimmed)) return false
    const boundary = url[trimmed.length]
    return boundary === undefined || boundary === "/"
}

// Exported for handlers/library.ts's cleanup tool, which uses this to derive a
// readable placeholder title for a canonical manga record when the resolution
// ladder only has a bare sourceMangaId slug (no scraped title) - see
// resolveGroupFor in handlers/library.ts.
// Webtoons keys a title by its title_no, which reads as "Title No:5656"; the series slug in the path names it.
function placeholderSlug(u: URL, slug: string | null | undefined): string {
    if (WEBTOONS_HOSTNAMES.has(u.hostname)) {
        const series = u.pathname.split("/").filter(Boolean)[2]
        if (series) return series
    }
    return slug ?? ""
}

export function humanizeSlug(slug: string): string {
    return seriesNameFromSlug(slug.replace(/\.\d{4,}$/, ""))
}

// Query params that vary per-visit/per-session without identifying a distinct
// chapter - excluded from the fallback chapter-key's stable-params string below so
// e.g. two visits to the same chapter with different tracking params never get
// treated as different chapters.
const VOLATILE_PARAMS = /^(utm_\w+|fbclid|gclid|ref|referrer|page|p|pg|token|sid|session(_id)?|t|ts)$/i

// Chapter numbers run in small steps. A number more than this past everything else a title knows is a stray
// (a comment link, a widget, a typo), not a new chapter.
export const MAX_GAP = 50

// True for a chapter row recorded from a visit (see trackExternalChapter), as opposed to one a chapter list gave.
export function isVisitRow(chapterId: string): boolean {
    return chapterId.includes(":ext:")
}

// A chapter the user opened was recorded from the visit under its own id, and a title moved over from a
// detected site keeps the ids it had there; the same chapter in a source's list has another. Fold those rows
// into the list row for the same number, so a chapter is one row, carrying the progress and history the visit
// made, and the title's read position keeps pointing at a row that exists. Must run inside a transaction over
// chapters, manga, progress and historyEvents.
export async function foldVisitRows(
    manga: { id: string; lastReadChapterId?: string | undefined; latestChapterId?: string | undefined },
    stored: readonly ChapterRecord[],
    listed: readonly ChapterRecord[]
): Promise<void> {
    const visits = stored.filter(
        chapter => (isVisitRow(chapter.id) || chapter.id.startsWith("detected:")) && isNumberedChapter(chapter.sortKey)
    )
    if (visits.length === 0) return
    const listedByNumber = new Map(
        listed.filter(chapter => isNumberedChapter(chapter.sortKey)).map(c => [c.sortKey, c])
    )
    const moves = new Map<string, string>()
    for (const visit of visits) {
        const target = listedByNumber.get(visit.sortKey)
        if (target && target.id !== visit.id) moves.set(visit.id, target.id)
    }
    await moveChapterRows(manga, moves)
}

// Move each chapter row's progress, history and the title's read/latest pointers onto another row id, then
// delete the old row. Moves can chain (A to B while B moves to C), so every moving row's progress and history
// is read before anything changes, and a row that another move lands on is kept. Must run inside a transaction
// over chapters, manga, progress and historyEvents.
async function moveChapterRows(
    manga: { id: string; lastReadChapterId?: string | undefined; latestChapterId?: string | undefined },
    moves: ReadonlyMap<string, string>
): Promise<void> {
    const targets = new Set(moves.values())
    const carried = new Map<string, { progress: ReadingProgress | undefined; events: number[] }>()
    for (const fromId of moves.keys()) {
        carried.set(fromId, {
            progress: await db.progress.get(fromId),
            events: (await db.historyEvents.where("chapterId").equals(fromId).primaryKeys()) as number[]
        })
    }
    for (const fromId of moves.keys()) {
        await db.progress.delete(fromId)
        if (!targets.has(fromId)) await db.chapters.delete(fromId)
    }
    const patch: { lastReadChapterId?: string; latestChapterId?: string } = {}
    for (const [fromId, toId] of moves) {
        const { progress, events } = carried.get(fromId)!
        if (progress) {
            const onTarget = await db.progress.get(toId)
            const newer = onTarget && onTarget.updatedAt > progress.updatedAt ? onTarget : progress
            // The newest row sets the timestamp, but the resume position is the furthest page either reached,
            // and a chapter once completed stays completed.
            await db.progress.put({
                ...newer,
                chapterId: toId,
                mangaId: manga.id,
                pageIndex: Math.max(progress.pageIndex, onTarget?.pageIndex ?? 0),
                pageCount: Math.max(progress.pageCount, onTarget?.pageCount ?? 0),
                completed: progress.completed || onTarget?.completed === true
            })
        }
        if (events.length > 0) await db.historyEvents.where(":id").anyOf(events).modify({ chapterId: toId })
        if (manga.lastReadChapterId === fromId) patch.lastReadChapterId = toId
        if (manga.latestChapterId === fromId) patch.latestChapterId = toId
    }
    if (Object.keys(patch).length > 0) await db.manga.update(manga.id, patch)
}

// Rows a list now numbers better, moved onto the list's row for the same address with their progress, history
// and the title's pointers:
// - a row an older chapter-number reading filed under the wrong number: same address, same label, another
//   number now (a "Vol.4 - Chapter 26.2" entry once stored as chapter 4). The page relabelled nothing.
// - a row saved with no number (a visit to an address that holds only the site's chapter id), which the
//   list's label now numbers. A read visit then moves the read chapter forward to it.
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
    const moves = new Map<string, string>()
    let readTo: ChapterRecord | undefined
    for (const row of stored) {
        if (isVisitRow(row.id)) continue
        const next = listedByUrl.get(row.url)
        if (!next || next.id === row.id || next.sortKey === row.sortKey) continue
        const renumbered = next.title === row.title
        const numbered = !isNumberedChapter(row.sortKey) && isNumberedChapter(next.sortKey)
        if (!renumbered && !numbered) continue
        moves.set(row.id, next.id)
        if (numbered && (await db.progress.get(row.id))?.completed && next.sortKey > (readTo?.sortKey ?? -1)) {
            readTo = next
        }
    }
    if (moves.size === 0) return
    // The new row has to exist before the pointers move onto it.
    await db.chapters.bulkPut(listed.filter(chapter => [...moves.values()].includes(chapter.id)))
    await moveChapterRows(manga, moves)
    if (readTo && readTo.sortKey > (manga.lastReadChapterNumber ?? -1)) {
        await db.manga.update(manga.id, { lastReadChapterNumber: readTo.sortKey, lastReadChapterId: readTo.id })
    }
}

// The library title of this source a chapter address belongs to, when the address may carry a different
// series slug than the one the title was added under (a site that moves its series to a new address keeps
// the title's own id on the old slug). In order: the one title whose chapter list already holds this exact
// address, a title whose own addresses carry the same slug, then one whose slug normalizes the same (the
// adapter's normalizeSourceMangaId, for a site that rotates a hash in its slugs).
export async function findSameSourceTitle(input: {
    sourceId: string
    url: string
    normalizeSlug?: (slug: string) => string
}): Promise<LibraryManga | undefined> {
    const url = chapterUrlWithoutPage(input.url)
    const listing = new Set(
        (
            await db.chapters
                .where("url")
                .anyOf([...new Set([url, input.url])])
                .toArray()
        )
            .filter(chapter => chapter.sourceId === input.sourceId)
            .map(chapter => chapter.mangaId)
    )
    if (listing.size === 1) {
        const listed = await db.manga.get([...listing][0]!)
        if (listed?.sourceId === input.sourceId) return listed
    }
    const sameSource = await db.manga.where("sourceId").equals(input.sourceId).toArray()
    const bySlug =
        sameSource.find(m => m.mangaUrl && sameHostSlug(m.mangaUrl, url)) ??
        sameSource.find(m => m.sourceUrl && sameHostSlug(m.sourceUrl, url))
    if (bySlug || !input.normalizeSlug) return bySlug
    const normalize = input.normalizeSlug
    const inputBase = normalizedSlugOf(url, normalize)
    if (!inputBase) return undefined
    const alike = sameSource.filter(m => {
        const candidateUrl = m.mangaUrl ?? m.sourceUrl
        return candidateUrl ? normalizedSlugOf(candidateUrl, normalize) === inputBase : false
    })
    // Two tracked titles that share a base slug are two series; the address alone cannot say which one moved.
    return alike.length === 1 ? alike[0] : undefined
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
    completed?: boolean
    // When the source adapter can parse series-level info from the chapter URL, pass it
    // here so we use a stable, correct ID and series prefix URL instead of deriveSlug/deriveMangaUrl.
    // Important for sites like Webtoons where the path alone carries no per-title slug.
    mangaInfo?: { sourceMangaId: string; mangaUrl: string }
    // Optional per-adapter slug normalizer (SourceAdapter.normalizeSourceMangaId). Lets the
    // matcher recognise the same series across a rotated slug hash (Asura) so a rotated
    // chapter URL attaches to the existing entry instead of forking a duplicate.
    normalizeSlug?: (slug: string) => string
    // When false, only mark read if the title already exists in the library; never create a
    // new entry. Used by the mark-read-on-visit path when auto-add is off, so browsing a source
    // still advances progress on titles you already track without adding everything you glance at.
    createIfMissing?: boolean
    // Stamps autoAddedAt on a title this call creates.
    autoAdded?: boolean
    // The chapter number the caller read from the page itself (link text, title), for sites whose URL
    // carries only an internal id. When given it replaces the URL parse, so a text-numbered source
    // records the right sortKey. A non-finite, negative or internal-id-sized value is ignored.
    number?: number
}): Promise<{
    tracked: boolean
    title: string
    chapterNumber: number | null
    mangaId: string
    created: boolean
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
                parsedNumber !== undefined && parsedNumber >= MANGAHUB_INTERNAL_ID_MIN ? undefined : parsedNumber
            const given = input.number
            let number =
                given !== undefined && Number.isFinite(given) && given >= 0 && given < MANGAHUB_INTERNAL_ID_MIN
                    ? given
                    : urlNumber

            // When caller supplies series-level info, try direct ID lookup first - finds the manga
            // even if it was previously added via resolveChapter (which uses a different code path).
            let manga: LibraryManga | undefined
            if (input.mangaInfo) {
                manga = await db.manga.get(`${input.sourceId}:manga:${input.mangaInfo.sourceMangaId}`)
            }

            if (!manga) {
                // Run an indexed same-source query first and check it against the source-scoped
                // matchers before falling back to a full table scan for the cross-source prefix
                // matcher, since this fallback runs on every navigation on tracked/anti-scrape sites
                // and scales with library size. This means precedence flips only in the rare case
                // where a same-source match and a cross-source prefix match would both apply to
                // the same navigation - the indexed same-source match now wins instead of the
                // cross-source prefix match. Hostname-as-sourceId legacy rows are unaffected, since a
                // source-scoped query on a fake hostname sourceId never matches and they always fall
                // through to the full-scan cross-source pass below.
                manga = await findSameSourceTitle({
                    sourceId: input.sourceId,
                    url,
                    ...(input.normalizeSlug ? { normalizeSlug: input.normalizeSlug } : {})
                })

                if (!manga) {
                    const all = await db.manga.toArray()
                    manga = all.find(
                        m => m.mangaUrl && !isSiteWideUrl(m.mangaUrl) && startsWithUrlPrefix(url, m.mangaUrl)
                    )
                }
            }

            const created = !manga
            const slug = manga ? null : deriveSlug(u)
            // Nothing here says which title this is, so it cannot be said whether the library keeps it. A
            // placeholder would be named after the site, and every later chapter on that site would land on it.
            if (!manga && !input.mangaInfo && !slug) {
                return {
                    tracked: false,
                    title: "",
                    chapterNumber: null,
                    mangaId: "",
                    created: false,
                    reason: "unnamed" as const
                }
            }
            if (!manga && input.createIfMissing === false) {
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
                await db.manga.put(manga)
                // Persist sourceMangaId on the link too - listMangaChapters (sources.ts)
                // refuses to refresh a link without it ("The source link cannot be
                // refreshed"), so an external-tracked title added while scraping was blocked
                // could never pick up new chapters through the background update check.
                await db.sourceLinks.put({
                    mangaId: manga.id,
                    sourceId: input.sourceId,
                    url: mangaUrl,
                    ...(input.mangaInfo ? { sourceMangaId: input.mangaInfo.sourceMangaId } : {}),
                    title: manga.title,
                    addedAt: now,
                    updatedAt: now
                })
            } else if (input.mangaInfo && manga.sourceMangaId !== input.mangaInfo.sourceMangaId) {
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
                await db.manga.update(manga.id, {
                    sourceMangaId,
                    ...(nextMangaUrl ? { mangaUrl: nextMangaUrl } : {}),
                    updatedAt: now
                } as Partial<LibraryManga>)
                manga.sourceMangaId = sourceMangaId
                const link = await db.sourceLinks.get(manga.id)
                if (link) {
                    await db.sourceLinks.put({
                        ...link,
                        sourceMangaId,
                        ...(nextMangaUrl ? { url: nextMangaUrl } : {}),
                        updatedAt: now
                    })
                }
            }

            // A number read from the page's text is the page's word, not the site's list: one far past everything
            // the title knows is a series name ("Mob Psycho 100") or a stray, not this chapter.
            if (number !== undefined && number === given && number !== urlNumber && !created) {
                const knownMax = Math.max(
                    ...[manga.latestChapterNumber, manga.lastReadChapterNumber].filter(isNumberedChapter)
                )
                if (Number.isFinite(knownMax) && number - knownMax > MAX_GAP) number = urlNumber
            }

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
            // against it rather than minting a second row for the number. Only when exactly one row has the number.
            const listed =
                number === undefined
                    ? []
                    : (await db.chapters.where("mangaId").equals(manga.id).toArray()).filter(
                          c => c.sortKey === number && !isVisitRow(c.id)
                      )
            const chapterId = listed.length === 1 ? listed[0]!.id : `${manga.id}:ext:${chapterKey}`
            if (listed.length !== 1) {
                await db.chapters.put({
                    id: chapterId,
                    mangaId: manga.id,
                    sourceId: input.sourceId,
                    title: number !== undefined ? `Chapter ${number}` : EXTERNAL_CHAPTER_TITLE,
                    url,
                    sortKey: number ?? Number.POSITIVE_INFINITY
                })
            }
            // A visit recorded against a row the list gave, which may already hold a reading position, keeps the
            // furthest page rather than resetting it.
            const prior = listed.length === 1 ? await db.progress.get(chapterId) : undefined
            await saveProgress({
                mangaId: manga.id,
                chapterId,
                pageIndex: prior?.pageIndex ?? 0,
                pageCount: prior?.pageCount ?? 1,
                completed: input.completed ?? true,
                updatedAt: now
            })
            // A chapter the user opened exists, even when the site's own list stops short of it. It raises a known
            // latest chapter, within the step a list is trusted with. A title with no latest yet is left alone so
            // its first list stays the baseline and announces nothing.
            const known = manga.latestChapterNumber
            if (
                number !== undefined &&
                known !== undefined &&
                Number.isFinite(known) &&
                number > known &&
                number - known <= MAX_GAP
            ) {
                await db.manga.update(manga.id, { latestChapterId: chapterId, latestChapterNumber: number })
            }
            return { tracked: true, title: manga.title, chapterNumber: number ?? null, mangaId: manga.id, created }
        }
    )
    // Outside the transaction (storage is not a Dexie table, and touching it inside would commit the
    // txn early): the first genuine user add fires the onboarding funnel event, once ever.
    if (result.created) void recordFirstTitleAdded()
    return result
}

export async function saveProgress(progress: ReadingProgress): Promise<void> {
    await db.transaction("rw", db.progress, db.manga, db.chapters, db.historyEvents, async () => {
        // Don't write progress/history for a title that isn't in the library: the reader's
        // autosave can fire just after the user removed the title, and db.manga.update on a
        // missing key is a silent no-op, which would leave orphan progress + history rows
        // (inflating stats) with no parent manga. Same anti-resurrection stance as
        // saveReaderResolvedChapter.
        const mangaRecord = await db.manga.get(progress.mangaId)
        if (mangaRecord === undefined) return
        const existing = await db.progress.get(progress.chapterId)
        // completed is a one-way ratchet: once a chapter has been completed, a later
        // report from an earlier page (paging back after finishing, or re-reading from
        // page 1 in a fresh reader session, since the progress reporter is recreated
        // per chapter-load) must not flip it back to false. pageIndex/updatedAt still
        // track the newest report. Mirrors the same regression guard the import path
        // applies to a stale imported completed:false (see importDatabase's progress
        // merge). This also keeps the "completed" historyEvent unique per chapter -
        // without the ratchet, regress-then-recomplete would insert a duplicate event.
        const next = existing?.completed && !progress.completed ? { ...progress, completed: true } : progress
        await db.progress.put(next)
        const chapter = await db.chapters.get(progress.chapterId)
        const reportedNumber = chapter && Number.isFinite(chapter.sortKey) ? chapter.sortKey : undefined
        // Ratchet the furthest-read position: re-reading an earlier chapter (paging back,
        // re-reading an old chapter) must not regress lastReadChapterNumber and its paired
        // id/time, which drive completed/unread/resume/stats. Advance the trio only when the
        // reported chapter is at or beyond the stored furthest number, or none is stored yet.
        // The per-chapter progress row and history above still record every read regardless.
        const advancePosition =
            mangaRecord.lastReadChapterNumber === undefined ||
            (reportedNumber !== undefined && reportedNumber >= mangaRecord.lastReadChapterNumber)
        // Local activity wins: any recorded read un-pauses / un-drops the title, so a
        // stored paused/dropped override never sticks once the user is reading again.
        // (planning is left alone - it's a "not started" tag the derivation already
        // ignores once hasRead is true.) lastReadAt stays tied to the forward-advance
        // path above so re-reading an earlier chapter can't reset the auto-pause clock.
        const clearOverride = mangaRecord.readingStatus === "paused" || mangaRecord.readingStatus === "dropped"
        await db.manga.update(progress.mangaId, {
            ...(advancePosition
                ? {
                      lastReadChapterId: progress.chapterId,
                      ...(reportedNumber !== undefined
                          ? {
                                lastReadChapterNumber: reportedNumber,
                                lastReadChapterUrl: isChapterLink(chapter?.url) ? chapter?.url : undefined
                            }
                          : {}),
                      lastReadAt: progress.updatedAt
                  }
                : {}),
            ...(clearOverride ? { readingStatus: undefined } : {}),
            updatedAt: progress.updatedAt
        } as unknown as Partial<LibraryManga>)
        if (!existing) {
            await db.historyEvents.add({
                mangaId: progress.mangaId,
                chapterId: progress.chapterId,
                type: "started",
                occurredAt: progress.updatedAt
            })
        }
        if (next.completed && !existing?.completed) {
            await db.historyEvents.add({
                mangaId: progress.mangaId,
                chapterId: progress.chapterId,
                type: "completed",
                occurredAt: progress.updatedAt
            })
        }
    })
}

export async function saveDownload(d: ChapterDownload): Promise<void> {
    await db.downloads.put(d)
}

export async function getDownload(chapterId: string): Promise<ChapterDownload | undefined> {
    return db.downloads.get(chapterId)
}

export async function removeDownload(chapterId: string): Promise<void> {
    await db.downloads.delete(chapterId)
}

export async function listDownloads(): Promise<
    Array<{ chapterId: string; mangaId: string; pageCount: number; downloadedAt: number }>
> {
    const all = await db.downloads.orderBy("downloadedAt").reverse().toArray()
    return all.map(({ chapterId, mangaId, pageCount, downloadedAt }) => ({
        chapterId,
        mangaId,
        pageCount,
        downloadedAt
    }))
}

export async function downloadsCount(): Promise<number> {
    return db.downloads.count()
}

// Explicit return type for exportDatabase - LibraryBackup.envelope below is typed
// as `Awaited<ReturnType<typeof exportDatabase>>`, and exportDatabase itself now
// calls db.transaction(), a method whose signature is generic over the WHOLE
// AmrDatabase instance (including db.backups: EntityTable<LibraryBackup, ...>).
// Left inferred, that makes the return type depend on LibraryBackup which depends
// on the return type - a genuine circular type. An explicit annotation breaks the
// cycle without changing the runtime shape at all.
export type LibraryExportEnvelope = {
    format: "all-mangas-reader"
    version: 1
    exportedAt: number
    data: {
        manga: LibraryManga[]
        sourceLinks: SourceLinkRecord[]
        chapters: ChapterRecord[]
        progress: ReadingProgress[]
        historyEvents: HistoryEvent[]
        pageBookmarks: PageBookmark[]
        // ARCH TRACK A (experimental): user-imported source profiles. Optional so older
        // backups (and non-arch builds) restore unchanged.
        archProfiles?: StoredArchProfile[]
        // ARCH TRACK A: best-version ranking pool + user overrides. Optional for the same reason.
        versions?: VersionRecord[]
        workOverrides?: WorkOverride[]
        // The user's source order and names. Optional so older backups restore unchanged.
        sourcePrefs?: SourcePref[]
    }
}

// One "r" (read-only) transaction across all 6 tables so the snapshot is a true
// point-in-time view - 6 independent toArray() calls could interleave with a
// concurrent "rw" write and produce a torn export (e.g. a chapter that references a
// manga id added moments after the manga array was already read).
export async function exportDatabase(): Promise<LibraryExportEnvelope> {
    const exportedAt = Date.now()
    const [
        manga,
        sourceLinks,
        chapters,
        progress,
        historyEvents,
        pageBookmarks,
        archProfiles,
        versions,
        workOverrides,
        sourcePrefs
    ] = await db.transaction(
        "r",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.pageBookmarks,
            db.archProfiles,
            db.versions,
            db.workOverrides,
            db.sourcePrefs
        ],
        async () =>
            [
                await db.manga.toArray(),
                await db.sourceLinks.toArray(),
                await db.chapters.toArray(),
                await db.progress.toArray(),
                await db.historyEvents.toArray(),
                // pageBookmarks round-trip through export/import (previously silently
                // dropped - see schema.ts's pageBookmarkSchema comment). db.downloads is
                // intentionally NOT exported here: it holds full-page Blobs and would bloat
                // a backup file enormously. db.covers is intentionally NOT exported either:
                // covers are re-fetchable from the source on demand, and are also Blobs.
                await db.pageBookmarks.toArray(),
                await db.archProfiles.toArray(),
                await db.versions.toArray(),
                await db.workOverrides.toArray(),
                await db.sourcePrefs.toArray()
            ] as const
    )
    return {
        format: "all-mangas-reader",
        version: 1,
        exportedAt,
        data: {
            manga: manga.map(m => stripNonFiniteLatestChapterNumber(withoutLocalOnlyFields(m))),
            sourceLinks,
            chapters,
            progress,
            historyEvents,
            pageBookmarks,
            archProfiles,
            versions,
            workOverrides,
            sourcePrefs
        }
    } as const
}

function withoutLocalOnlyFields<T>(row: T): T {
    if (!row || typeof row !== "object" || !("autoAddedAt" in row || "placedAt" in row)) return row
    const { autoAddedAt: _added, placedAt: _placed, ...rest } = row as T & { autoAddedAt?: unknown; placedAt?: unknown }
    return rest as T
}

// The tripwire hook keeps a non-finite latestChapterNumber from ever being written to
// db.manga going forward, and the version(9) migration heals already-corrupt rows on
// open - but this is a last line of defense on the export path itself: a sentinel that
// somehow survives to here must never round-trip through JSON.stringify (which turns
// Infinity into null) into a backup file, where schema.ts's `z.number().finite()` would
// then reject the whole record on restore.
function stripNonFiniteLatestChapterNumber(m: LibraryManga): LibraryManga {
    // JSON.stringify turns Infinity into null, which libraryMangaSchema's finite() then
    // rejects on import - dropping the WHOLE title. Strip a non-finite number from either
    // chapter-number field so the record round-trips (the field just heals on next read).
    let out = m
    if (out.latestChapterNumber !== undefined && !Number.isFinite(out.latestChapterNumber)) {
        const { latestChapterNumber: _drop, ...rest } = out
        out = rest
    }
    if (out.lastReadChapterNumber !== undefined && !Number.isFinite(out.lastReadChapterNumber)) {
        const { lastReadChapterNumber: _drop, ...rest } = out
        out = rest
    }
    for (const key of ["genres", "categories"] as const) {
        const value: unknown = out[key]
        if (value !== undefined && !(Array.isArray(value) && value.every(s => typeof s === "string"))) {
            out = { ...out, [key]: Array.isArray(value) ? value.filter(s => typeof s === "string") : [] }
        }
    }
    return out
}

export type ImportResolution = "overwrite" | "skip" | "merge"

export type ImportConflict = {
    mangaId: string
    existingTitle: string
    importedTitle: string
    existingUpdatedAt: number
    importedUpdatedAt: number
}

export type ImportTable = "manga" | "sourceLinks" | "chapters" | "progress" | "historyEvents" | "pageBookmarks"

// Machine-readable reason a single record was left out of an import, so a UI can
// build a human-readable message ("Chapter 3 of 'Witch Hunter' had an invalid URL -
// skipped") without needing to parse raw zod error text itself.
export type ImportSkipCode = "RECORD_INVALID" | "MISSING_REQUIRED_FIELD" | "PARENT_SKIPPED"

export type ImportSkip = {
    table: ImportTable
    index: number
    id?: string
    code: ImportSkipCode
    issue: string
}

function extractId(raw: unknown, ...keys: string[]): string | undefined {
    if (!raw || typeof raw !== "object") return undefined
    const obj = raw as Record<string, unknown>
    for (const key of keys) {
        const value = obj[key]
        if (typeof value === "string" && value.length > 0) return value
    }
    return undefined
}

function classifyIssue(issue: { code?: string; message: string } | undefined): ImportSkipCode {
    // zod v4 issues don't carry a separate "received" field for invalid_type - the
    // fact of "field absent" only shows up in the message text ("received undefined").
    if (issue?.code === "invalid_type" && /received undefined/i.test(issue.message)) {
        return "MISSING_REQUIRED_FIELD"
    }
    return "RECORD_INVALID"
}

type ParsedRecord<T> = { index: number; value: T }

// Optional (or defaulted) manga fields that can be dropped to rescue a row. Required identity
// fields are absent on purpose: a row without a valid id/title/sourceId is genuinely unusable.
const STRIPPABLE_MANGA_FIELDS = new Set([
    "coverUrl",
    "description",
    "rating",
    "authors",
    "status",
    "sourceMangaId",
    "mangaUrl",
    "latestChapterId",
    "lastReadChapterId",
    "latestChapterNumber",
    "lastReadChapterNumber",
    "latestChapterAt",
    "lastReadAt",
    "manualTracking",
    "categories",
    "nsfw",
    "notes",
    "genres",
    "anilistId",
    "metadataUpdatedAt",
    "noGapContinuous",
    "onHold",
    "readingStatus",
    "readingStatusUpdatedAt",
    "readingDirection",
    "pageFit",
    "chapterNumberingUnreliable",
    "listBaselinePending",
    "sourceRestoredAt",
    "autoAddedAt",
    "placedAt"
])

// sourceUrl is opened and fetched, so anything other than a web URL or the app's own amr:
// placeholder (tracking-only rows) is replaced rather than kept as a clickable script/data URL.
function isSafeSourceUrl(value: string): boolean {
    return value === "" || isHttpUrl(value) || value.startsWith("amr:")
}

function cleanStringList(row: Record<string, unknown>, key: string, keepEmpty: boolean): void {
    const value = row[key]
    if (value === undefined) return
    const kept = Array.isArray(value)
        ? value.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : []
    if (kept.length > 0 || keepEmpty) row[key] = kept
    else delete row[key]
}

// A cover a row may keep: a public https address, an inlined image, or a file bundled with the extension.
function isKeptCover(url: string): boolean {
    if (url.startsWith("data:image/") || (url.startsWith("/") && !url.startsWith("//"))) return true
    return isPublicCoverUrl(url)
}

// Rows written by another app's importer, an older build, or a hand-edited file can carry one
// optional field the schema rejects (a file:// cover, a blank category, a fractional AniList id).
// Rejecting the whole row would lose the title and cascade-drop its progress, so the bad field
// is dropped instead and the row kept.
export function sanitizeMangaRow(raw: unknown): unknown {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
    const row: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
    cleanStringList(row, "categories", false)
    cleanStringList(row, "genres", false)
    cleanStringList(row, "authors", true)
    const now = Date.now()
    for (const key of CLAMPED_MANGA_TIMESTAMPS) {
        const value = row[key]
        if (typeof value === "number" && value > now + CLOCK_SKEW_MS) row[key] = now
    }
    if (row["mangaUrl"] !== undefined && !(typeof row["mangaUrl"] === "string" && isHttpUrl(row["mangaUrl"]))) {
        delete row["mangaUrl"]
    }
    // <img> loads a cover on every view, so a backup must not point one at the user's own network.
    if (typeof row["coverUrl"] === "string" && !isKeptCover(row["coverUrl"])) delete row["coverUrl"]
    if (typeof row["sourceUrl"] === "string" && !isSafeSourceUrl(row["sourceUrl"])) {
        const normalized =
            typeof row["normalizedTitle"] === "string" && row["normalizedTitle"].trim()
                ? row["normalizedTitle"]
                : typeof row["title"] === "string"
                  ? normalizeTitle(row["title"])
                  : ""
        row["sourceUrl"] = `amr:import:${encodeURIComponent(normalized)}`
    }
    for (let attempt = 0; attempt < STRIPPABLE_MANGA_FIELDS.size; attempt++) {
        const result = libraryMangaSchema.safeParse(row)
        if (result.success) break
        const bad = result.error.issues
            .map(issue => issue.path[0])
            .filter((key): key is string => typeof key === "string" && STRIPPABLE_MANGA_FIELDS.has(key) && key in row)
        if (bad.length === 0) break
        for (const key of bad) delete row[key]
    }
    return row
}

// Parses one table's array record-by-record instead of through a single z.array(...)
// schema, so one malformed row (future schema drift, a hand-edited file, an old
// export format quirk) is skipped and reported instead of aborting the whole import -
// see the batch notes' Bug 3 ("make it a weak link no more"). `items` may be missing
// or not an array at all (e.g. a legacy export, or a corrupt file); both are treated
// as "no records for this table" rather than a hard failure, matching the previous
// lenient-envelope behavior for missing optional tables.
function parseTable<T>(
    table: ImportTable,
    items: unknown,
    recordSchema: z.ZodType<T>,
    idKeys: string[],
    skipped: ImportSkip[]
): ParsedRecord<T>[] {
    if (!Array.isArray(items)) return []
    const out: ParsedRecord<T>[] = []
    items.forEach((raw, index) => {
        const result = recordSchema.safeParse(raw)
        if (result.success) {
            out.push({ index, value: result.data })
        } else {
            const issue = result.error.issues[0]
            const id = extractId(raw, ...idKeys)
            skipped.push({
                table,
                index,
                ...(id ? { id } : {}),
                code: classifyIssue(issue),
                issue: issue?.message ?? "Invalid record"
            })
        }
    })
    return out
}

function parseImportData(value: unknown): {
    manga: LibraryManga[]
    sourceLinks: SourceLinkRecord[]
    chapters: ChapterRecord[]
    progress: ReadingProgress[]
    historyEvents: HistoryEvent[]
    pageBookmarks: PageBookmark[]
    archProfiles: StoredArchProfile[]
    versions: VersionRecord[]
    workOverrides: WorkOverride[]
    sourcePrefs: SourcePref[]
    skipped: ImportSkip[]
} {
    // Structure-only check: right format marker, right version, `data` is an object.
    // This is the only thing allowed to hard-fail the whole import - genuinely wrong
    // files (some other tool's export, a future version this build doesn't know about)
    // should still be rejected outright.
    const structure = envelopeStructureSchema.safeParse(value)
    if (!structure.success) {
        const issue = structure.error.issues[0]
        const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : ""
        throw new Error(`Import file is invalid${where}: ${issue?.message ?? "unrecognized format"}`)
    }
    const data = structure.data.data as Record<string, unknown>
    const skipped: ImportSkip[] = []

    const rawManga = Array.isArray(data["manga"])
        ? (data["manga"] as unknown[]).map(row => sanitizeMangaRow(withoutLocalOnlyFields(row)))
        : data["manga"]
    const mangaParsed = parseTable("manga", rawManga, libraryMangaSchema, ["id"], skipped)
    const sourceLinksParsed = parseTable(
        "sourceLinks",
        data["sourceLinks"],
        sourceLinkRecordSchema,
        ["mangaId"],
        skipped
    )
    const chaptersParsed = parseTable("chapters", data["chapters"], importChapterSchema, ["id"], skipped)
    const progressParsed = parseTable("progress", data["progress"], readingProgressSchema, ["chapterId"], skipped)
    const historyEventsParsed = parseTable(
        "historyEvents",
        data["historyEvents"],
        historyEventSchema,
        ["chapterId"],
        skipped
    )
    const pageBookmarksParsed = parseTable("pageBookmarks", data["pageBookmarks"], pageBookmarkSchema, ["id"], skipped)

    // Referential integrity: a manga record that failed validation can still have
    // dependent chapters/sourceLinks/progress/history/bookmarks elsewhere in the
    // envelope that reference its id. Importing those would create orphaned rows
    // with no parent manga, so drop them too and record why - this is the same
    // "skippedIds" idea importDatabase already applies below for user-chosen "skip"
    // resolutions, just triggered by a validation failure instead of a user choice.
    const invalidMangaIds = new Set(
        skipped
            .filter((s): s is ImportSkip & { id: string } => s.table === "manga" && s.id !== undefined)
            .map(s => s.id)
    )

    function dropOrphans<T extends { mangaId: string }>(table: ImportTable, parsed: ParsedRecord<T>[]): T[] {
        if (invalidMangaIds.size === 0) return parsed.map(p => p.value)
        const kept: T[] = []
        for (const { index, value } of parsed) {
            if (invalidMangaIds.has(value.mangaId)) {
                skipped.push({
                    table,
                    index,
                    id: value.mangaId,
                    code: "PARENT_SKIPPED",
                    issue: `Referenced manga "${value.mangaId}" was skipped (invalid record), so this row was skipped too`
                })
            } else {
                kept.push(value)
            }
        }
        return kept
    }

    // ARCH TRACK A (experimental): imported source profiles are opaque {id, profile, importedAt}
    // records with no manga foreign key, so they skip the orphan logic. Kept leniently; each is
    // re-validated against the engine schema when re-registered.
    const archProfilesRaw = Array.isArray(data["archProfiles"]) ? (data["archProfiles"] as unknown[]) : []
    const archProfilesParsed = archProfilesRaw
        .filter(
            (p): p is StoredArchProfile =>
                !!p && typeof p === "object" && typeof (p as { id?: unknown }).id === "string"
        )
        .map(({ origin, ...row }): StoredArchProfile => {
            return origin === "seed" || origin === "user" ? { ...row, origin } : row
        })

    // ARCH TRACK A: version pool + overrides. No manga foreign key, so they skip the orphan logic.
    // Fully zod-validated (not a lenient shape check): a crafted or corrupt backup must not be able
    // to inject a row with a missing languages array (would crash the ranker), a non-finite
    // lastSeenAt (NaN sorts/merges), or a non-http url (the panel's "Open best" navigates to it, so
    // a javascript: url would execute on click). A hard count cap bounds a bloated file; invalid
    // rows are dropped (the pool is a rebuildable cache).
    const MAX_VERSIONS = 50_000
    const MAX_OVERRIDES = 50_000
    const MAX_SOURCE_PREFS = 5_000
    const versionsRaw = Array.isArray(data["versions"]) ? (data["versions"] as unknown[]).slice(0, MAX_VERSIONS) : []
    const versionsParsed = versionsRaw
        .map(v => versionRecordImportSchema.safeParse(v))
        .filter((r): r is { success: true; data: VersionRecord } => r.success)
        .map(r => r.data)
    const overridesRaw = Array.isArray(data["workOverrides"])
        ? (data["workOverrides"] as unknown[]).slice(0, MAX_OVERRIDES)
        : []
    const overridesParsed = overridesRaw
        .map(o => workOverrideImportSchema.safeParse(o))
        .filter((r): r is { success: true; data: WorkOverride } => r.success)
        .map(r => r.data)

    const sourcePrefsRaw = Array.isArray(data["sourcePrefs"])
        ? (data["sourcePrefs"] as unknown[]).slice(0, MAX_SOURCE_PREFS)
        : []
    const sourcePrefsById = new Map<string, SourcePref>()
    for (const raw of sourcePrefsRaw) {
        const parsed = sourcePrefImportSchema.safeParse(raw)
        if (!parsed.success) continue
        const { sourceId, position, ranked, updatedAt } = parsed.data
        const name = sanitizeSourceName(parsed.data.name)
        sourcePrefsById.set(sourceId, {
            sourceId,
            position,
            updatedAt,
            ...(name !== undefined ? { name } : {}),
            ...(ranked === true ? { ranked } : {})
        })
    }

    // A repeated id writes one row (bulkPut, last wins), so collapse it here to keep the
    // reported count and the conflict list honest.
    const mangaById = new Map<string, LibraryManga>()
    for (const p of mangaParsed) mangaById.set(p.value.id, p.value as LibraryManga)

    return {
        manga: [...mangaById.values()],
        sourceLinks: dropOrphans("sourceLinks", sourceLinksParsed) as SourceLinkRecord[],
        chapters: dropOrphans("chapters", chaptersParsed) as ChapterRecord[],
        progress: dropOrphans("progress", progressParsed) as ReadingProgress[],
        historyEvents: dropOrphans("historyEvents", historyEventsParsed) as HistoryEvent[],
        pageBookmarks: dropOrphans("pageBookmarks", pageBookmarksParsed) as PageBookmark[],
        archProfiles: archProfilesParsed,
        versions: versionsParsed,
        workOverrides: overridesParsed,
        sourcePrefs: [...sourcePrefsById.values()],
        skipped
    }
}

// Picks the further-along chapter position (number + id) as a UNIT from the two
// records, so a merge never keeps one record's chapter NUMBER next to the other's
// chapter ID (which desynced "continue reading" from the displayed progress). When
// only one side has a number, that side's id is used; when neither does, the imported
// id is kept.
function furtherPosition(
    existing: LibraryManga,
    imported: LibraryManga,
    numberKey: "lastReadChapterNumber" | "latestChapterNumber",
    idKey: "lastReadChapterId" | "latestChapterId"
): { number: number | undefined; id: string | undefined; from: LibraryManga | undefined } {
    const en = existing[numberKey]
    const im = imported[numberKey]
    if (en !== undefined && im !== undefined) {
        return en >= im
            ? { number: en, id: existing[idKey], from: existing }
            : { number: im, id: imported[idKey], from: imported }
    }
    if (en !== undefined) return { number: en, id: existing[idKey], from: existing }
    if (im !== undefined) return { number: im, id: imported[idKey], from: imported }
    return { number: undefined, id: imported[idKey] ?? existing[idKey], from: undefined }
}

// Merges an imported record onto the live one. EXISTING wins by default (spread last),
// so an older backup can never revert live identity (sourceId/sourceUrl/mangaUrl/
// sourceMangaId set by a relink) or drop live enrichment (anilistId/genres/
// metadataUpdatedAt) - the old `{ ...imported, <allowlist> }` shape did exactly that,
// letting every non-allowlisted field take the imported value. Only the fields that
// genuinely move forward are imported-wins: the furthest chapter position (via
// furtherPosition), max(updatedAt), max(lastReadAt/latestChapterAt), min(addedAt), and
// enrichment gaps filled from the import when the live record has none.
function mergeManga(existing: LibraryManga, imported: LibraryManga): LibraryManga {
    // Categories are a list - union them instead of letting one side's tags silently
    // disappear just because the other record also had some set.
    const mergedCategories = [...new Set([...(existing.categories ?? []), ...(imported.categories ?? [])])]
    const categories = mergedCategories.length > 0 ? mergedCategories : undefined
    const read = furtherPosition(existing, imported, "lastReadChapterNumber", "lastReadChapterId")
    const latest = furtherPosition(existing, imported, "latestChapterNumber", "latestChapterId")
    const lastReadAt = maxDefined(existing.lastReadAt, imported.lastReadAt)
    const latestChapterAt = maxDefined(existing.latestChapterAt, imported.latestChapterAt)
    const merged: LibraryManga = {
        ...withoutChapterLink(imported),
        ...withoutChapterLink(existing),
        // Fill enrichment gaps from the import only when the live record lacks them.
        ...(existing.anilistId === undefined && imported.anilistId !== undefined
            ? { anilistId: imported.anilistId }
            : {}),
        ...(existing.genres === undefined && imported.genres !== undefined ? { genres: imported.genres } : {}),
        ...(existing.metadataUpdatedAt === undefined && imported.metadataUpdatedAt !== undefined
            ? { metadataUpdatedAt: imported.metadataUpdatedAt }
            : {}),
        ...(existing.coverUrl === undefined && imported.coverUrl !== undefined ? { coverUrl: imported.coverUrl } : {}),
        ...(categories !== undefined ? { categories } : {}),
        // Chapter positions move forward (furthest wins), number+id kept in lockstep.
        ...(read.number !== undefined ? { lastReadChapterNumber: read.number } : {}),
        // The read chapter's link comes from the same side as its number.
        ...(read.from?.lastReadChapterUrl !== undefined ? { lastReadChapterUrl: read.from.lastReadChapterUrl } : {}),
        ...(latest.number !== undefined ? { latestChapterNumber: latest.number } : {}),
        ...(read.id !== undefined ? { lastReadChapterId: read.id } : {}),
        ...(latest.id !== undefined ? { latestChapterId: latest.id } : {}),
        ...(lastReadAt !== undefined ? { lastReadAt } : {}),
        ...(latestChapterAt !== undefined ? { latestChapterAt } : {}),
        addedAt: Math.min(existing.addedAt, imported.addedAt),
        updatedAt: Math.max(existing.updatedAt, imported.updatedAt)
    }
    return merged
}

function withoutChapterLink(m: LibraryManga): LibraryManga {
    const { lastReadChapterUrl: _link, ...rest } = m
    return rest
}

export async function previewImport(value: unknown): Promise<ImportConflict[]> {
    const data = parseImportData(value)
    if (data.manga.length === 0) return []
    const ids = data.manga.map(m => m.id)
    const existing = await db.manga.bulkGet(ids)
    const conflicts: ImportConflict[] = []
    for (let i = 0; i < data.manga.length; i++) {
        const ex = existing[i]
        const im = data.manga[i]!
        if (ex) {
            conflicts.push({
                mangaId: im.id,
                existingTitle: ex.title,
                importedTitle: im.title,
                existingUpdatedAt: ex.updatedAt,
                importedUpdatedAt: im.updatedAt
            })
        }
    }
    return conflicts
}

export async function importDatabase(
    value: unknown,
    resolutions: Record<string, ImportResolution> = {}
): Promise<{ manga: number; chapters: number; skipped: ImportSkip[] }> {
    const data = parseImportData(value)

    const skippedIds = new Set<string>()
    const mangaToWrite: LibraryManga[] = []

    if (data.manga.length > 0) {
        const ids = data.manga.map(m => m.id)
        const existing = await db.manga.bulkGet(ids)
        for (let i = 0; i < data.manga.length; i++) {
            const im = data.manga[i]!
            const ex = existing[i]
            // Default to merge (not overwrite) so read progress is never silently lost
            // when no explicit resolution is chosen. Merge takes Math.max of the manga
            // record's own chapter-number fields; the progress table below is merged
            // separately by updatedAt recency, since it isn't covered by mergeManga.
            const resolution = ex ? (resolutions[im.id] ?? "merge") : "overwrite"
            if (resolution === "skip") {
                skippedIds.add(im.id)
            } else if (resolution === "merge" && ex) {
                mangaToWrite.push(mergeManga(ex, im))
            } else {
                mangaToWrite.push(im)
            }
        }
    }

    // parseImportData only drops dependent rows whose parent manga was PRESENT-but-invalid.
    // A dependent row whose mangaId is absent from the envelope entirely AND not in the
    // local library would otherwise be written as an orphan with no parent manga. Gate every
    // dependent write on the final valid manga set: existing local manga ids UNION the manga
    // this import writes (skipped manga stay valid - they already exist locally).
    const validMangaIds = new Set((await db.manga.toCollection().primaryKeys()) as string[])
    for (const m of mangaToWrite) validMangaIds.add(m.id)
    const isValidParent = (mangaId: string): boolean => !skippedIds.has(mangaId) && validMangaIds.has(mangaId)

    const sourceLinksToWrite = data.sourceLinks.filter(sl => isValidParent(sl.mangaId))
    const chaptersToWrite = data.chapters.filter(ch => isValidParent(ch.mangaId))
    const candidateProgress = data.progress.filter(p => isValidParent(p.mangaId))
    // Drop the auto-increment id from imported history events - a backup from a
    // different profile has its own id sequence starting at 1, so bulkPut-ing those
    // ids raw would silently overwrite unrelated local history at the same keys.
    // historyEvents.id isn't referenced as a foreign key anywhere else, so letting
    // Dexie assign fresh ids on insert is safe.
    const historyToWrite = data.historyEvents.filter(h => isValidParent(h.mangaId)).map(({ id: _id, ...rest }) => rest)
    // pageBookmarks use a string primary key (`${chapterId}:${pageIndex}`, see
    // toggleBookmark), which is semantically stable across profiles - unlike
    // historyEvents' arbitrary auto-increment id, the same key really does mean "the
    // same bookmark", so bulkPut-ing it raw (last-write-wins) is correct here.
    const bookmarksToWrite = data.pageBookmarks.filter(b => isValidParent(b.mangaId))

    await db.transaction(
        "rw",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.pageBookmarks,
            db.archProfiles,
            db.versions,
            db.workOverrides,
            db.sourcePrefs
        ],
        async () => {
            if (mangaToWrite.length > 0) await db.manga.bulkPut(mangaToWrite)
            if (sourceLinksToWrite.length > 0) await db.sourceLinks.bulkPut(sourceLinksToWrite)
            if (chaptersToWrite.length > 0) await db.chapters.bulkPut(chaptersToWrite)
            if (candidateProgress.length > 0) {
                // Progress isn't covered by mergeManga's Math.max logic. Take the fresher
                // record by updatedAt, but ratchet `completed` one-way: a chapter marked
                // completed locally must never regress to incomplete from an import (matching
                // saveProgress's own ratchet), even if the imported record is newer.
                const existingProgress = await db.progress.bulkGet(candidateProgress.map(p => p.chapterId))
                const progressToWrite: ReadingProgress[] = []
                candidateProgress.forEach((p, i) => {
                    const existing = existingProgress[i]
                    if (!existing) {
                        progressToWrite.push(p)
                        return
                    }
                    const base = p.updatedAt >= existing.updatedAt ? p : existing
                    const completed = existing.completed || p.completed
                    if (base === existing && completed === existing.completed) return // no change
                    progressToWrite.push({ ...base, completed })
                })
                if (progressToWrite.length > 0) await db.progress.bulkPut(progressToWrite)
            }
            if (historyToWrite.length > 0) {
                // History carries no stable natural key, so re-importing the same backup or a
                // routine sync:pull (both merge without clearing) would multiply events and
                // inflate stats. Dedup against existing rows by their natural identity.
                const key = (h: Omit<HistoryEvent, "id">) => `${h.mangaId}|${h.chapterId}|${h.type}|${h.occurredAt}`
                const seenHistory = new Set((await db.historyEvents.toArray()).map(key))
                const historyDeduped = historyToWrite.filter(h => {
                    const k = key(h)
                    if (seenHistory.has(k)) return false
                    seenHistory.add(k)
                    return true
                })
                if (historyDeduped.length > 0) await db.historyEvents.bulkAdd(historyDeduped)
            }
            if (bookmarksToWrite.length > 0) await db.pageBookmarks.bulkPut(bookmarksToWrite)
            // ARCH TRACK A (experimental): imported source profiles round-trip through backup.
            // last-write-wins on id (a profile id is stable), same as bookmarks.
            if (data.archProfiles.length > 0) {
                const stored = await db.archProfiles.bulkGet(data.archProfiles.map(row => row.id))
                const toWrite = data.archProfiles.filter((row, i) => !wouldDowngradeArchProfile(stored[i], row))
                if (toWrite.length > 0) await db.archProfiles.bulkPut(toWrite)
            }
            // ARCH TRACK A: version pool merges by the fresher lastSeenAt (the pool is a cache,
            // so a newer observation always wins); overrides merge by the fresher updatedAt
            // (user intent, last-writer-wins - same rule the device sync uses).
            if (data.versions.length > 0) {
                const existing = await db.versions.bulkGet(data.versions.map(v => v.id))
                const toWrite = data.versions.filter((v, i) => {
                    const ex = existing[i]
                    return !ex || v.lastSeenAt >= ex.lastSeenAt
                })
                if (toWrite.length > 0) await db.versions.bulkPut(toWrite.map(sanitizeVersion))
            }
            if (data.workOverrides.length > 0) {
                const existing = await db.workOverrides.bulkGet(data.workOverrides.map(o => o.id))
                const toWrite = data.workOverrides.filter((o, i) => {
                    const ex = existing[i]
                    return !ex || o.updatedAt >= ex.updatedAt
                })
                if (toWrite.length > 0) await db.workOverrides.bulkPut(toWrite)
            }
            if (data.sourcePrefs.length > 0) {
                const existing = await db.sourcePrefs.bulkGet(data.sourcePrefs.map(p => p.sourceId))
                const toWrite = data.sourcePrefs.filter((p, i) => {
                    const ex = existing[i]
                    return !ex || p.updatedAt >= ex.updatedAt
                })
                if (toWrite.length > 0) await db.sourcePrefs.bulkPut(toWrite)
            }
        }
    )
    return { manga: mangaToWrite.length, chapters: chaptersToWrite.length, skipped: data.skipped }
}

// Retention is partitioned by kind so the two backup populations never evict each
// other: the daily "auto" snapshots and the pre-operation safety snapshots are
// pruned independently. Keep the newest AUTO_MAX autos AND the newest SAFETY_MAX
// pre-op snapshots; without the split a burst of daily autos would silently push the
// pre-import/pre-sync-pull safety net out of the pool (and vice versa).
const AUTO_MAX = 7
const SAFETY_MAX = 5

// Automatic, silent safety-net snapshot. Taken before any import/sync-pull mutation
// (see the data:import and sync:pull handlers in handlers/data-sync-settings.ts) and,
// with reason "auto", once a day by the daily backup alarm. No user prompt - zero
// friction by design.
export async function createBackup(reason: LibraryBackup["reason"]): Promise<number> {
    const envelope = await exportDatabase()
    const id = await db.backups.add({ createdAt: Date.now(), reason, envelope })
    await pruneBackups()
    return id!
}

// Each envelope is a whole library, so retention reads only index keys and never loads one. One
// transaction, so a backup added between the two reads cannot be counted in the wrong pool.
async function pruneBackups(): Promise<void> {
    await db.transaction("rw", db.backups, async () => {
        const autoIds = new Set(await db.backups.where("reason").equals("auto").primaryKeys())
        const newestFirst = await db.backups.orderBy("createdAt").reverse().primaryKeys()
        const autos = newestFirst.filter(id => autoIds.has(id))
        const safety = newestFirst.filter(id => !autoIds.has(id))
        const stale = [...autos.slice(AUTO_MAX), ...safety.slice(SAFETY_MAX)]
        if (stale.length > 0) await db.backups.bulkDelete(stale)
    })
}

const listText = (value: unknown): string =>
    Array.isArray(value) ? value.filter(s => typeof s === "string").join(",") : ""

// Cheap fingerprint of the library used by the daily backup job to skip snapshotting
// on idle days (nothing added, updated, or removed since the last auto backup). The
// manga count catches additions/removals; the max updatedAt catches in-place edits
// and update-check advances. Returns "0:0" for an empty library.
export async function libraryChangeSignature(): Promise<string> {
    const all = await db.manga.toArray()
    if (all.length === 0) return "0:0"
    let maxUpdatedAt = 0
    let maxMetadataUpdatedAt = 0
    let hash = 0
    for (const m of all) {
        if (m.updatedAt > maxUpdatedAt) maxUpdatedAt = m.updatedAt
        if (m.sourceRestoredAt !== undefined && m.sourceRestoredAt > maxUpdatedAt) maxUpdatedAt = m.sourceRestoredAt
        if (m.metadataUpdatedAt !== undefined && m.metadataUpdatedAt > maxMetadataUpdatedAt) {
            maxMetadataUpdatedAt = m.metadataUpdatedAt
        }
        // Fold a cheap rolling hash of the enrichable metadata so a metadata-only change
        // (genres/covers/status/title/nsfw via updateManga, which deliberately does NOT
        // bump updatedAt - the library:list sort keys off updatedAt) still flips the
        // signature and earns a fresh auto restore-point.
        const meta = `${m.id} ${m.title} ${m.status ?? ""} ${m.coverUrl ?? ""} ${listText(m.genres)} ${listText(
            m.categories
        )} ${m.nsfw ? 1 : 0}`
        for (let i = 0; i < meta.length; i++) {
            hash = (Math.imul(31, hash) + meta.charCodeAt(i)) | 0
        }
    }
    return `${all.length}:${maxUpdatedAt}:${maxMetadataUpdatedAt}:${hash >>> 0}`
}

// Built from the two index cursors alone, so listing never loads an envelope.
export async function listBackups(): Promise<BackupSummary[]> {
    return db.transaction("r", db.backups, async () => {
        const reasons = new Map<number, LibraryBackup["reason"]>()
        await db.backups.orderBy("reason").eachKey((reason, cursor) => {
            reasons.set(cursor.primaryKey as number, reason as LibraryBackup["reason"])
        })
        const summaries: BackupSummary[] = []
        await db.backups
            .orderBy("createdAt")
            .reverse()
            .eachKey((createdAt, cursor) => {
                const id = cursor.primaryKey as number
                summaries.push({ id, createdAt: createdAt as number, reason: reasons.get(id)! })
            })
        return summaries
    })
}

// Clears exactly the tables covered by the export/import envelope - unlike
// clearLibrary(), this deliberately leaves db.downloads and db.covers untouched
// (neither is part of a backup/import envelope, so wiping them on restore would
// destroy data the restore has no way to bring back) and leaves db.backups untouched
// (restoring must not delete the very backups list it's operating on).
async function clearImportableTables(): Promise<void> {
    await db.transaction(
        "rw",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.pageBookmarks,
            db.archProfiles,
            db.versions,
            db.workOverrides,
            db.sourcePrefs
        ],
        async () => {
            await Promise.all([
                db.manga.clear(),
                db.sourceLinks.clear(),
                db.chapters.clear(),
                db.progress.clear(),
                db.historyEvents.clear(),
                db.pageBookmarks.clear(),
                db.archProfiles.clear(),
                db.versions.clear(),
                db.workOverrides.clear(),
                db.sourcePrefs.clear()
            ])
        }
    )
}

// The fields a source change writes (library:switch). Undoing one puts back only these.
const SOURCE_FIELDS = [
    "sourceId",
    "sourceUrl",
    "sourceMangaId",
    "mangaUrl",
    "latestChapterId",
    "latestChapterNumber",
    "latestChapterAt",
    "manualTracking",
    "chapterNumberingUnreliable"
] as const satisfies ReadonlyArray<keyof LibraryManga>

// The read chapter's id belongs to the source it was read on. After the old chapter list is back, it
// points at that list's chapter of the same number, or is dropped and the number alone carries progress.
function restoredReadChapterId(current: LibraryManga, chapters: readonly ChapterRecord[]): string | undefined {
    if (current.lastReadChapterId && chapters.some(c => c.id === current.lastReadChapterId)) {
        return current.lastReadChapterId
    }
    const number = current.lastReadChapterNumber
    if (number === undefined) return undefined
    return chapters.find(c => c.sortKey === number)?.id
}

// Puts one title's source back the way a backup had it: the source fields, source link and chapter list.
// Reading progress, status, rating and every other edit made since stay as they are now. updatedAt is left
// alone, so progress pulled from the account that is newer than the row still applies; sourceRestoredAt
// keeps an older account copy from bringing back the undone source's chapter count.
export async function restoreTitleFromBackup(backupId: number, mangaId: string): Promise<void> {
    const backup = await db.backups.get(backupId)
    if (!backup) throw new Error("That restore point is no longer available")
    const data = parseImportData(backup.envelope)
    const manga = data.manga.find(m => m.id === mangaId)
    if (!manga) throw new Error("That title was not in the restore point")
    const link = data.sourceLinks.find(l => l.mangaId === mangaId)
    const chapters = data.chapters.filter(c => c.mangaId === mangaId)
    await db.transaction("rw", [db.manga, db.sourceLinks, db.chapters, db.versions], async () => {
        const now = Date.now()
        const current = await db.manga.get(mangaId)
        // The source being undone stays one of the title's other sources only if it already was one at the
        // restore point; one it was moved to from a search or a pasted address goes with the undo.
        // The row as it stands now is put back, not the restore point's copy, so a newer count or grouping key stays.
        const leftId = current?.sourceMangaId ? `${current.sourceId}:${current.sourceMangaId}` : undefined
        const restoredId = manga.sourceMangaId ? `${manga.sourceId}:${manga.sourceMangaId}` : manga.id
        const leftBefore = leftId && leftId !== restoredId ? data.versions.find(v => v.id === leftId) : undefined
        if (leftBefore && leftBefore.observedVia !== "own-source") {
            const live = await db.versions.get(leftBefore.id)
            await db.versions.put({ ...(live ?? leftBefore), observedVia: leftBefore.observedVia })
        }
        const back = await db.versions.get(restoredId)
        if (back && back.observedVia !== "own-source") await db.versions.put({ ...back, observedVia: "own-source" })
        await db.chapters.where("mangaId").equals(mangaId).delete()
        await db.chapters.bulkPut(chapters)
        await db.sourceLinks.delete(mangaId)
        if (link) await db.sourceLinks.put({ ...link, updatedAt: now })
        if (!current) {
            await db.manga.put({ ...manga, updatedAt: now })
            return
        }
        const restored: Record<string, unknown> = { ...current, sourceRestoredAt: now }
        for (const field of SOURCE_FIELDS) {
            if (manga[field] === undefined) delete restored[field]
            else restored[field] = manga[field]
        }
        const readChapterId = restoredReadChapterId(current, chapters)
        if (readChapterId) restored["lastReadChapterId"] = readChapterId
        else delete restored["lastReadChapterId"]
        // The undone source counts its own chapters, so a lower latest is a deliberate reset that sync must carry.
        const restoredLatest = restored["latestChapterNumber"]
        if (
            current.latestChapterNumber !== undefined &&
            (typeof restoredLatest !== "number" || restoredLatest < current.latestChapterNumber)
        ) {
            restored["latestResetAt"] = now
        }
        await db.manga.put(restored as LibraryManga)
    })
}

export async function restoreBackup(id: number): Promise<{ manga: number; chapters: number; skipped: ImportSkip[] }> {
    const backup = await db.backups.get(id)
    if (!backup) throw new Error(`No backup found with id ${id}`)
    // Read the envelope out into a local variable before taking the pre-restore
    // snapshot below. createBackup() prunes to MAX_BACKUPS, which could delete this
    // very backup row (if the user has done 3+ restore cycles) - reading it first
    // means that pruning can never invalidate the data we're about to restore.
    const envelope = backup.envelope
    // Restoring must actually undo, not merge - snapshot current state first (so the
    // restore itself is undoable), then replace current state with the backup's
    // snapshot wholesale instead of importDatabase's default merge-mode resolution
    // (existing-wins on most fields, Math.max on chapter numbers), which would leave
    // a bad import's junk data and clobbered values sitting alongside the restore.
    // createBackup writes db.backups, a table deliberately outside the transaction
    // below - its own completion is safe/idempotent on its own. clearImportableTables
    // and importDatabase are wrapped TOGETHER in one transaction so an SW restart
    // between them can never leave an emptied library with no way back: both
    // functions' own internal transactions already declare exactly this table set,
    // so they join this one instead of committing independently (Dexie's subset-join
    // rule). importDatabase's own parsing/validation (parseImportData's zod
    // safeParse loop) is fully synchronous - no awaits that would hold this
    // transaction open idle.
    await createBackup("pre-import")
    // db.covers/db.downloads are added to the table set purely for the post-restore orphan
    // sweep below; clearImportableTables/importDatabase declare a strict subset (the 6
    // envelope tables) so they still join this transaction rather than open their own.
    return await db.transaction(
        "rw",
        [
            db.manga,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.pageBookmarks,
            db.archProfiles,
            db.versions,
            db.workOverrides,
            db.sourcePrefs,
            db.covers,
            db.downloads
        ],
        async () => {
            await clearImportableTables()
            const result = await importDatabase(envelope)
            // Covers/downloads are deliberately outside the backup envelope (see
            // clearImportableTables), so a title present locally but absent from the backup
            // keeps its cover/download rows after the wholesale replace - orphans whose
            // parent manga/chapter is now gone, and which a later same-slug re-add would
            // wrongly reuse. Drop any cover/download whose parent no longer exists.
            const validMangaIds = new Set(await db.manga.toCollection().primaryKeys())
            const validChapterIds = new Set(await db.chapters.toCollection().primaryKeys())
            const orphanCoverIds = (await db.covers.toArray())
                .filter(c => !validMangaIds.has(c.mangaId))
                .map(c => c.mangaId)
            if (orphanCoverIds.length > 0) await db.covers.bulkDelete(orphanCoverIds)
            const orphanDownloadIds = (await db.downloads.toArray())
                .filter(d => !validMangaIds.has(d.mangaId) || !validChapterIds.has(d.chapterId))
                .map(d => d.chapterId)
            if (orphanDownloadIds.length > 0) await db.downloads.bulkDelete(orphanDownloadIds)
            return result
        }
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
        if (staleIds.length > 0) {
            await db.manga.bulkDelete(staleIds)
            await db.sourceLinks.bulkDelete(staleIds)
            await db.chapters.where("mangaId").anyOf(staleIds).delete()
        }
        await db.manga.bulkPut(seedManga)
        await db.sourceLinks.bulkPut(seedLinks)
        await db.chapters.bulkPut(seedChapters)
    })
}

export async function getLocalStats() {
    // Only completed reads count anywhere below, so history is read through its type index and only the
    // chapters a completed progress row points at are fetched.
    const [manga, progress, history, downloadedChapters] = await Promise.all([
        db.manga.toArray(),
        db.progress.toArray(),
        db.historyEvents.where("type").equals("completed").toArray(),
        db.downloads.count()
    ])
    const completedChapterIds = [...new Set(progress.filter(item => item.completed).map(item => item.chapterId))]
    const chapters = await db.chapters.bulkGet(completedChapterIds)
    const mangaCount = manga.length
    // Count DISTINCT completed chapters, not raw progress rows: a leftover placeholder row
    // or a duplicate library entry (both from the Asura slug-rotation class) otherwise
    // inflates the total. Key by (mangaId, chapter number) when the number is known, else the
    // chapter URL, so the same logical chapter counts once across ext-rows and re-slugs.
    const chapterById = new Map(completedChapterIds.map((id, i) => [id, chapters[i]]))
    const completedKeys = new Set<string>()
    for (const item of progress) {
        if (!item.completed) continue
        const ch = chapterById.get(item.chapterId)
        const key =
            ch && Number.isFinite(ch.sortKey) ? `${item.mangaId}:${ch.sortKey}` : `url:${ch?.url ?? item.chapterId}`
        completedKeys.add(key)
    }
    const completedChapters = completedKeys.size

    const ratedCount = manga.filter(m => m.rating !== undefined).length
    const categoriesCount = new Set(manga.flatMap(m => m.categories ?? [])).size
    const sourcesUsed = new Set(manga.map(m => m.sourceId)).size
    const manualCount = manga.filter(m => m.manualTracking === true).length
    const completedSeries = manga.filter(
        m =>
            m.latestChapterNumber !== undefined &&
            m.lastReadChapterNumber !== undefined &&
            m.lastReadChapterNumber >= m.latestChapterNumber
    ).length
    // Count only COMPLETED reads toward reading-days and streaks, matching the activity
    // calendar and pace metrics (which already filter to "completed"). A bare "started"
    // event from merely opening a chapter must not manufacture a streak day the heatmap
    // shows as empty.
    const dayKeys = [
        ...new Set(
            history.filter(event => event.type === "completed").map(event => localDayKey(new Date(event.occurredAt)))
        )
    ].sort()
    const readingDays = dayKeys.length

    const dayMs = 86_400_000
    const asDay = (key: string) => Date.parse(`${key}T00:00:00Z`)
    let longestStreak = 0
    let run = 0
    let prev: number | null = null
    for (const key of dayKeys) {
        const t = asDay(key)
        run = prev !== null && t - prev === dayMs ? run + 1 : 1
        longestStreak = Math.max(longestStreak, run)
        prev = t
    }
    // Current streak: consecutive days ending today or yesterday.
    let currentStreak = 0
    const todayKey = localDayKey(new Date())
    let cursor = asDay(todayKey)
    const daySet = new Set(dayKeys.map(asDay))
    if (!daySet.has(cursor) && daySet.has(cursor - dayMs)) cursor -= dayMs
    while (daySet.has(cursor)) {
        currentStreak += 1
        cursor -= dayMs
    }
    const weekAgo = Date.now() - 7 * dayMs
    const chaptersThisWeek = history.filter(e => e.type === "completed" && e.occurredAt >= weekAgo).length
    const chaptersToday = history.filter(
        e => e.type === "completed" && localDayKey(new Date(e.occurredAt)) === todayKey
    ).length

    const ACHIEVEMENT_DEFS: Array<{
        id: string
        title: string
        description: string
        category: string
        metric: number
        target: number
    }> = [
        {
            id: "first-chapter",
            title: "First Chapter",
            description: "Complete one chapter",
            category: "Chapters",
            metric: completedChapters,
            target: 1
        },
        {
            id: "chapters-10",
            title: "Just Warming Up",
            description: "Complete ten chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 10
        },
        {
            id: "chapters-50",
            title: "Bookworm",
            description: "Complete 50 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 50
        },
        {
            id: "chapters-100",
            title: "Page Turner",
            description: "Complete 100 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 100
        },
        {
            id: "chapters-250",
            title: "Voracious",
            description: "Complete 250 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 250
        },
        {
            id: "chapters-500",
            title: "Marathon",
            description: "Complete 500 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 500
        },
        {
            id: "chapters-1000",
            title: "Living Library",
            description: "Complete 1000 chapters",
            category: "Chapters",
            metric: completedChapters,
            target: 1000
        },
        {
            id: "manga-1",
            title: "First Title",
            description: "Save your first manga",
            category: "Library",
            metric: mangaCount,
            target: 1
        },
        {
            id: "manga-5",
            title: "Shelf Starter",
            description: "Save five manga",
            category: "Library",
            metric: mangaCount,
            target: 5
        },
        {
            id: "manga-10",
            title: "Collector",
            description: "Save ten manga",
            category: "Library",
            metric: mangaCount,
            target: 10
        },
        {
            id: "manga-25",
            title: "Curator",
            description: "Save 25 manga",
            category: "Library",
            metric: mangaCount,
            target: 25
        },
        {
            id: "manga-50",
            title: "Archivist",
            description: "Save 50 manga",
            category: "Library",
            metric: mangaCount,
            target: 50
        },
        {
            id: "manga-100",
            title: "Hoarder",
            description: "Save 100 manga",
            category: "Library",
            metric: mangaCount,
            target: 100
        },
        {
            id: "streak-3",
            title: "Consistent",
            description: "Keep a three-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 3
        },
        {
            id: "streak-7",
            title: "Dedicated",
            description: "Reach a seven-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 7
        },
        {
            id: "streak-14",
            title: "Committed",
            description: "Reach a fourteen-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 14
        },
        {
            id: "streak-30",
            title: "Unstoppable",
            description: "Reach a thirty-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 30
        },
        {
            id: "streak-60",
            title: "Relentless",
            description: "Reach a sixty-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 60
        },
        {
            id: "streak-100",
            title: "Centurion",
            description: "Reach a hundred-day reading streak",
            category: "Streaks",
            metric: longestStreak,
            target: 100
        },
        {
            id: "active-days-7",
            title: "Explorer",
            description: "Read on seven different days",
            category: "Activity",
            metric: readingDays,
            target: 7
        },
        {
            id: "active-days-30",
            title: "Regular",
            description: "Read on 30 different days",
            category: "Activity",
            metric: readingDays,
            target: 30
        },
        {
            id: "active-days-100",
            title: "Veteran",
            description: "Read on 100 different days",
            category: "Activity",
            metric: readingDays,
            target: 100
        },
        {
            id: "weekly-reader",
            title: "Weekly Reader",
            description: "Complete ten chapters in a week",
            category: "Pace",
            metric: chaptersThisWeek,
            target: 10
        },
        {
            id: "binge-week",
            title: "Binge Week",
            description: "Complete 30 chapters in a week",
            category: "Pace",
            metric: chaptersThisWeek,
            target: 30
        },
        {
            id: "day-blitz",
            title: "Day Blitz",
            description: "Complete ten chapters in a single day",
            category: "Pace",
            metric: chaptersToday,
            target: 10
        },
        {
            id: "rate-5",
            title: "Critic",
            description: "Rate five titles",
            category: "Curation",
            metric: ratedCount,
            target: 5
        },
        {
            id: "rate-25",
            title: "Reviewer",
            description: "Rate 25 titles",
            category: "Curation",
            metric: ratedCount,
            target: 25
        },
        {
            id: "categories-3",
            title: "Organizer",
            description: "Create three categories",
            category: "Curation",
            metric: categoriesCount,
            target: 3
        },
        {
            id: "manual-1",
            title: "Hands On",
            description: "Mark a title for manual tracking",
            category: "Curation",
            metric: manualCount,
            target: 1
        },
        {
            id: "complete-series-1",
            title: "The End",
            description: "Catch up to the latest chapter of a series",
            category: "Curation",
            metric: completedSeries,
            target: 1
        },
        {
            id: "complete-series-5",
            title: "Caught Up",
            description: "Catch up on five full series",
            category: "Curation",
            metric: completedSeries,
            target: 5
        },
        {
            id: "offline-5",
            title: "Going Offline",
            description: "Download five chapters for offline reading",
            category: "Offline",
            metric: downloadedChapters,
            target: 5
        },
        {
            id: "offline-25",
            title: "Stocked Up",
            description: "Download 25 chapters for offline reading",
            category: "Offline",
            metric: downloadedChapters,
            target: 25
        },
        {
            id: "sources-3",
            title: "Source Hopper",
            description: "Read from three distinct sources",
            category: "Sources",
            metric: sourcesUsed,
            target: 3
        },
        {
            id: "sources-5",
            title: "Source Connoisseur",
            description: "Read from five distinct sources",
            category: "Sources",
            metric: sourcesUsed,
            target: 5
        }
    ]

    return {
        mangaCount,
        completedChapters,
        readingDays,
        currentStreak,
        longestStreak,
        chaptersThisWeek,
        chaptersToday,
        ratedCount,
        categoriesCount,
        downloadedChapters,
        sourcesUsed,
        completedSeries,
        estimatedMinutes: completedChapters * 5,
        minutesThisWeek: chaptersThisWeek * 5,
        achievements: ACHIEVEMENT_DEFS.map(def => ({
            id: def.id,
            title: def.title,
            description: def.description,
            category: def.category,
            target: def.target,
            progress: Math.min(def.metric, def.target),
            unlocked: def.metric >= def.target
        }))
    }
}

function localDayKey(d: Date): string {
    const year = d.getFullYear()
    const month = `${d.getMonth() + 1}`.padStart(2, "0")
    const day = `${d.getDate()}`.padStart(2, "0")
    return `${year}-${month}-${day}`
}

export async function getActivityCalendar(days = 120): Promise<Array<{ date: string; count: number }>> {
    const events = await db.historyEvents.where("type").equals("completed").toArray()
    const perDay = new Map<string, Set<string>>()
    for (const event of events) {
        const key = localDayKey(new Date(event.occurredAt))
        const seen = perDay.get(key)
        if (seen) seen.add(event.chapterId)
        else perDay.set(key, new Set([event.chapterId]))
    }
    const result: Array<{ date: string; count: number }> = []
    const cursor = new Date()
    cursor.setHours(0, 0, 0, 0)
    cursor.setDate(cursor.getDate() - (days - 1))
    for (let i = 0; i < days; i += 1) {
        const key = localDayKey(cursor)
        result.push({ date: key, count: perDay.get(key)?.size ?? 0 })
        cursor.setDate(cursor.getDate() + 1)
    }
    return result
}

// The flush and the Stats page read the whole window into memory, so the table is bounded by count as
// well as by age.
export const ANALYTICS_MAX = 20_000
export const ANALYTICS_MAX_AGE_MS = 90 * 86_400_000

export async function recordAnalyticsEvent(event: Omit<AnalyticsEvent, "id">): Promise<void> {
    await db.analyticsEvents.add(event)
}

// Runs on the 6 h analytics alarm rather than on every event.
export async function pruneAnalyticsEvents(now = Date.now()): Promise<void> {
    await db.analyticsEvents
        .where("ts")
        .below(now - ANALYTICS_MAX_AGE_MS)
        .delete()
    const count = await db.analyticsEvents.count()
    if (count > ANALYTICS_MAX) {
        const excess = await db.analyticsEvents
            .orderBy("id")
            .limit(count - ANALYTICS_MAX)
            .primaryKeys()
        if (excess.length > 0) await db.analyticsEvents.bulkDelete(excess)
    }
}

// H34 onboarding funnel: emit `first_title_added` exactly once, the first time the user adds a
// title to their library through normal use. Guarded by a storage flag so the many add call sites
// (and repeat adds) never re-fire it; a sync pull of an existing library uses other paths and
// never reaches here.
const FIRST_TITLE_FLAG = "firstTitleEventSent"
// In-memory, synchronous guard. storage.local is an async cross-process read, so two near-
// simultaneous adds on a fresh install both see the flag unset before either writes it and both
// emit. The service worker is single-threaded, so claiming this flag synchronously (no await
// before it is set) lets only the first caller through within a worker lifetime; the persisted
// flag still covers the next worker. Reset on a storage error so a genuine failure can retry.
let firstTitleClaimed = false
export async function recordFirstTitleAdded(): Promise<void> {
    if (firstTitleClaimed) return
    firstTitleClaimed = true
    try {
        if ((await browser.storage.local.get(FIRST_TITLE_FLAG))[FIRST_TITLE_FLAG]) return
        await browser.storage.local.set({ [FIRST_TITLE_FLAG]: true })
        await recordAnalyticsEvent({ event: "first_title_added", ts: Date.now() })
    } catch {
        firstTitleClaimed = false
        // storage unavailable; the funnel event is best-effort
    }
}

// Test-only: clear the in-memory once-guard so a test can exercise the first-add emit without the
// module-scope flag leaking in from an earlier case.
export function _resetFirstTitleGuardForTests(): void {
    firstTitleClaimed = false
}

// Bounded diagnostic-log ring buffer. Appends then count-trims to the newest LOG_MAX
// entries (by insertion id) - same append-then-prune shape as recordAnalyticsEvent but
// count- rather than age-bounded. Backs the user-exportable log (log:export).
export const LOG_MAX = 1000

export async function recordLog(entry: Omit<LogEntry, "id">): Promise<void> {
    await db.logs.add(entry)
    const count = await db.logs.count()
    if (count > LOG_MAX) {
        const excess = await db.logs
            .orderBy("id")
            .limit(count - LOG_MAX)
            .primaryKeys()
        if (excess.length > 0) await db.logs.bulkDelete(excess)
    }
}

// All log entries, newest-first, for the export.
export async function getLogs(): Promise<LogEntry[]> {
    return (await db.logs.orderBy("id").toArray()).reverse()
}

export async function getAnalyticsSummary(days = 30) {
    const since = Date.now() - days * 86_400_000
    const [events, allManga] = await Promise.all([
        db.analyticsEvents.where("ts").above(since).toArray(),
        db.manga.toArray()
    ])

    const sourceErrors = new Map<string, number>()
    const sourceCaptures = new Map<string, number>()
    const panelActions = new Map<string, number>()
    const errorTypeCount = new Map<string, number>()
    let captureOk = 0,
        captureErrors = 0,
        readerOpened = 0,
        onSiteTrack = 0,
        directResolves = 0,
        tabResolves = 0

    for (const ev of events) {
        if (ev.event === "capture_ok") {
            captureOk++
            if (ev.sourceId) sourceCaptures.set(ev.sourceId, (sourceCaptures.get(ev.sourceId) ?? 0) + 1)
        } else if (ev.event === "capture_error") {
            captureErrors++
            if (ev.sourceId) sourceErrors.set(ev.sourceId, (sourceErrors.get(ev.sourceId) ?? 0) + 1)
            try {
                const d = ev.detail ? (JSON.parse(ev.detail) as { errorType?: string }) : null
                const type = d?.errorType ?? "unknown"
                errorTypeCount.set(type, (errorTypeCount.get(type) ?? 0) + 1)
            } catch {
                errorTypeCount.set("unknown", (errorTypeCount.get("unknown") ?? 0) + 1)
            }
        } else if (ev.event === "reader_opened") {
            readerOpened++
        } else if (ev.event === "on_site_track") {
            onSiteTrack++
        } else if (ev.event === "resolve_direct") {
            directResolves++
        } else if (ev.event === "resolve_tab") {
            tabResolves++
        } else if (ev.event === "panel_action" && ev.detail) {
            try {
                const d = JSON.parse(ev.detail) as { action?: string }
                const a = d.action ?? "unknown"
                panelActions.set(a, (panelActions.get(a) ?? 0) + 1)
            } catch {
                // ignore malformed detail
            }
        }
    }

    const readerRate = captureOk > 0 ? Math.round((readerOpened / captureOk) * 100) : 0
    const errorRate =
        captureOk + captureErrors > 0 ? Math.round((captureErrors / (captureOk + captureErrors)) * 100) : 0

    // Aggregate genre, author, and status distributions from the full library.
    // Genres are only counted for manga that have had their genres fetched and cached.
    const genreCounts = new Map<string, number>()
    const authorCounts = new Map<string, number>()
    const statusCounts = new Map<string, number>()

    for (const m of allManga) {
        for (const g of m.genres ?? []) {
            genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1)
        }
        for (const a of m.authors ?? []) {
            authorCounts.set(a, (authorCounts.get(a) ?? 0) + 1)
        }
        const st = m.status ?? "unknown"
        statusCounts.set(st, (statusCounts.get(st) ?? 0) + 1)
    }

    return {
        days,
        captureOk,
        captureErrors,
        readerOpened,
        onSiteTrack,
        directResolves,
        tabResolves,
        readerRate,
        errorRate,
        topSources: [...sourceCaptures.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([sourceId, count]) => ({ sourceId, count })),
        topErrors: [...sourceErrors.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([sourceId, count]) => ({ sourceId, count })),
        panelActions: [...panelActions.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([action, count]) => ({ action, count })),
        topGenres: [...genreCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([genre, count]) => ({ genre, count })),
        topAuthors: [...authorCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([author, count]) => ({ author, count })),
        statusBreakdown: [...statusCounts.entries()].map(([status, count]) => ({ status, count })),
        errorTypes: [...errorTypeCount.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count }))
    }
}

export async function toggleBookmark(data: Omit<PageBookmark, "id" | "addedAt">): Promise<boolean> {
    const id = `${data.chapterId}:${data.pageIndex}`
    // One transaction so the get-then-put/delete is atomic: two concurrent toggles (two reader
    // tabs on the same page, a duplicate message) must alternate, not both "add". Also enforce
    // the anti-orphan invariant (mirrors runChapterDownload/saveProgress) - the reader resolves
    // any URL, so a bookmark for a title not in the library would strand a pageBookmarks row no
    // removeManga/cascade can ever reclaim.
    return db.transaction("rw", db.pageBookmarks, db.manga, async () => {
        const existing = await db.pageBookmarks.get(id)
        if (existing) {
            await db.pageBookmarks.delete(id)
            return false
        }
        if ((await db.manga.get(data.mangaId)) === undefined) return false
        await db.pageBookmarks.put({ ...data, id, addedAt: Date.now() })
        return true
    })
}

export async function bookmarkedPagesForChapter(chapterId: string): Promise<number[]> {
    const records = await db.pageBookmarks.where("chapterId").equals(chapterId).toArray()
    return records.map(r => r.pageIndex)
}

export async function listBookmarks(): Promise<PageBookmark[]> {
    return db.pageBookmarks.orderBy("addedAt").reverse().toArray()
}

export async function removeBookmark(id: string): Promise<void> {
    await db.pageBookmarks.delete(id)
}
