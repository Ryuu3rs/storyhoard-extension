import { z } from "zod"
import {
    isHttpUrl,
    type TrackedStore,
    type LibraryManga,
    type HistoryEvent,
    type PageBookmark,
    type StoredArchProfile,
    type VersionRecord,
    type WorkOverride,
    db,
    CLOCK_SKEW_MS,
    trackStores,
    trackTitles,
    type LibraryBackup,
    type BackupSummary,
    trackKeys,
    trackAllTitles
} from "../db/database"
import {
    type SourceLinkRecord,
    type ChapterRecord,
    type ReadingProgress,
    sourceLinkRecordSchema,
    readingProgressSchema
} from "@amr/contracts"
import { isNumberedChapter } from "@amr/source-sdk"
import { chapterPage } from "../chapter-urls"
import { type SourcePref, sanitizeSourceName } from "../source-labels"
import { isPublicCoverUrl } from "../cover-url"
import { normalizeTitle } from "@amr/normalize"
import { isDistinctiveName } from "../name-key"
import { isDifferentWork, titleKey, workKeyOf } from "../work-identity"
import {
    libraryMangaSchema,
    envelopeStructureSchema,
    importChapterSchema,
    historyEventSchema,
    pageBookmarkSchema
} from "../validate"
import { FIELD_GROUPS, RESET_STAMPS, isAsImported, markImported, touchedMark } from "./title-fields"
import { lastUses, renewedMark, storedUses, untouchedImports } from "./import-marks"
import { mergeTitleRows } from "./titles"
import { incomingArchProfileRow } from "./sources"
import { sanitizeVersion } from "./versions"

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

// The stores a bulk write has rows for.
function storesWithRows(pairs: readonly (readonly [TrackedStore, readonly unknown[]])[]): TrackedStore[] {
    return pairs.filter(([, rows]) => rows.length > 0).map(([store]) => store)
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
                // dropped - see validate.ts's pageBookmarkSchema comment). db.downloads is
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

const LOCAL_ONLY_FIELDS = ["autoAddedAt", "placedAt", "restoredAt", "imported", "fileNote", "pageName"] as const

function withoutLocalOnlyFields<T>(row: T): T {
    if (!row || typeof row !== "object" || !LOCAL_ONLY_FIELDS.some(field => field in row)) return row
    const rest = { ...row } as Record<string, unknown>
    for (const field of LOCAL_ONLY_FIELDS) delete rest[field]
    return rest as T
}

// The tripwire hook keeps a non-finite latestChapterNumber from ever being written to
// db.manga going forward, and the version(9) migration heals already-corrupt rows on
// open - but this is a last line of defense on the export path itself: a sentinel that
// somehow survives to here must never round-trip through JSON.stringify (which turns
// Infinity into null) into a backup file, where validate.ts's `z.number().finite()` would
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
    "placedAt",
    "restoredAt",
    "pageName",
    "latestWas"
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
    exportedAt: number | undefined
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
        exportedAt: structure.data.exportedAt,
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

// Merges an imported record onto the live one. The live record is the primary, so an older backup can never
// revert live identity (sourceId/sourceUrl/mangaUrl/sourceMangaId set by a relink) or replace live values; a
// field the live record lacks is filled from the file. Field groups follow mergeTitleRows: within one source the
// further chapter position wins whole (a file from before a source change keeps the live position), the later
// reset stamps and read/latest times are kept, the status comes with its stamp. Notes are joined, without
// repeating a note one side already holds, so a note written elsewhere is never dropped.
function mergeManga(existing: LibraryManga, imported: LibraryManga): LibraryManga {
    const filled: Record<string, unknown> = { ...imported, ...existing }
    for (const group of FIELD_GROUPS) for (const field of group.fields) delete filled[field]
    for (const field of [...RESET_STAMPS, "latestWas", "manualTracking"]) delete filled[field]
    return {
        ...(filled as LibraryManga),
        ...mergeTitleRows(existing, imported, { sameSource: existing.sourceId === imported.sourceId }),
        updatedAt: Math.max(existing.updatedAt, imported.updatedAt)
    }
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

type ImportResult = {
    manga: number
    chapters: number
    skipped: ImportSkip[]
    // Removals waiting to go to the account that this undid, so they must not be sent.
    undone: string[]
    // The titles put back here for good, which no longer count as moved to another id.
    placed: string[]
    // How many titles an undone import left here that are not in its restore point. Only a restore answers it.
    stayed?: number
}

// The library a restore empties, read before it does, when its restore point was made, and the point's import marks.
type LibraryBefore = {
    titles: readonly LibraryManga[]
    since: number
    imported?: LibraryBackup["imported"]
}

// What account sync holds about titles that left the library here.
export type AccountSide = {
    // When each title was removed whose removal is still to be sent.
    parked: Readonly<Record<string, number>>
    // The id each of those moved to, for the ones that were moved or merged.
    parkedMoves: Readonly<Record<string, string>>
    // The id each title moved to on this device, kept after its removal was sent.
    moved: Readonly<Record<string, string>>
}

const NO_ACCOUNT: AccountSide = { parked: {}, parkedMoves: {}, moved: {} }

// The ids a title that moved went on under, one after the other.
export function movesOf(mangaId: string, moved: Readonly<Record<string, string>>): Set<string> {
    const seen = new Set<string>()
    for (let next = moved[mangaId]; next !== undefined && !seen.has(next); next = moved[next]) seen.add(next)
    return seen
}

// The removals still to be sent that a rewrite undoes: of a title it puts back, of one added again here that it takes
// out or puts back to before the removal, and of one moved or merged into a title it takes out or puts back to before
// the move. Sending the last kind alone would leave neither title on the account. `madeAt` is when the copy that is
// put back was made: one made after the removal already holds the title as it was started over.
function undoneRemovals(
    { parked, parkedMoves }: AccountSide,
    held: ReadonlyMap<string, LibraryManga>,
    after: ReadonlySet<string>,
    written: ReadonlyMap<string, LibraryManga>,
    since: number | undefined,
    madeAt: number | undefined
): Set<string> {
    const undone = Object.entries(parked).filter(([mangaId, at]) => {
        if (held.has(mangaId) !== after.has(mangaId)) return true
        if (held.has(mangaId)) {
            const copy = written.get(mangaId)
            return copy !== undefined && copy.addedAt <= at && (madeAt === undefined || madeAt < at)
        }
        return [...movesOf(mangaId, parkedMoves)].some(
            to => held.has(to) && (!after.has(to) || (since !== undefined && at > since))
        )
    })
    return new Set(undone.map(([mangaId]) => mangaId))
}

type Named = Pick<LibraryManga, "title" | "normalizedTitle" | "anilistId" | "workId">

const nameKeysOf = (title: Named): string[] =>
    [titleKey(title.title), titleKey(title.normalizedTitle)].filter(key => key !== "")

// Answers whether a title is followed under another id by now: moved to another site since, here or on another device,
// or added there. Bringing the old id back for good would leave the series in the library twice. Only titles the
// account shows count, since those come back by the next sync even when the rewrite takes them out, and only those
// outside the file. When the names alone cannot tell, the title is kept.
async function followedElsewhere(
    { parked, moved }: AccountSide,
    held: ReadonlyMap<string, LibraryManga>,
    inFile: ReadonlySet<string>,
    undone: ReadonlySet<string>
): Promise<(title: LibraryManga) => boolean> {
    const onAccount = new Map<string, Named | undefined>()
    for (const shadow of await db.syncShadow.toArray()) {
        if (typeof shadow.title !== "string" || (parked[shadow.clientId] !== undefined && !undone.has(shadow.clientId)))
            continue
        onAccount.set(shadow.clientId, {
            title: shadow.title,
            normalizedTitle: shadow.normalizedTitle ?? "",
            ...(typeof shadow.anilistId === "number" ? { anilistId: shadow.anilistId } : {})
        })
    }
    for (const mangaId of undone) if (!onAccount.has(mangaId)) onAccount.set(mangaId, undefined)
    const byKey = new Map<string, Named[]>()
    for (const [mangaId, shown] of onAccount) {
        const title = held.get(mangaId) ?? shown
        if (!title || inFile.has(mangaId)) continue
        for (const key of new Set(nameKeysOf(title))) byKey.set(key, [...(byKey.get(key) ?? []), title])
    }
    const others = [...onAccount.keys()].filter(mangaId => !inFile.has(mangaId))
    const works = new Set(others.flatMap(mangaId => held.get(mangaId)?.workId ?? []))
    const anilistIds = new Set(
        others.flatMap(mangaId => held.get(mangaId)?.anilistId ?? onAccount.get(mangaId)?.anilistId ?? [])
    )
    return title =>
        (title.workId !== undefined && works.has(title.workId)) ||
        (title.anilistId !== undefined && anilistIds.has(title.anilistId)) ||
        [...movesOf(title.id, moved)].some(to => onAccount.has(to) && !inFile.has(to)) ||
        (isDistinctiveName(title.title) &&
            nameKeysOf(title).some(key => byKey.get(key)?.some(other => !isDifferentWork(title, other))))
}

// `before` is the library a restore emptied before this. A title that was not in the library is marked as placed
// here now, or an earlier removal the account holds would take it away again. `point` is the restore point made before
// this import.
export async function importDatabase(
    value: unknown,
    resolutions: Record<string, ImportResolution> = {},
    { before, account = NO_ACCOUNT, point }: { before?: LibraryBefore; account?: AccountSide; point?: number } = {}
): Promise<ImportResult> {
    const data = parseImportData(value)
    const placed: string[] = []

    const skippedIds = new Set<string>()
    const mangaToWrite: LibraryManga[] = []

    const ids = data.manga.map(m => m.id)
    const inFile = new Set(ids)
    const held = new Map((before?.titles ?? (await db.manga.toArray())).map(title => [title.id, title]))
    const after = before ? inFile : new Set([...held.keys(), ...ids])
    const written = new Map(data.manga.filter(m => resolutions[m.id] !== "skip").map(m => [m.id, m]))
    const undone = undoneRemovals(account, held, after, written, before?.since, before?.since ?? data.exportedAt)

    if (data.manga.length > 0) {
        const existing = await db.manga.bulkGet(ids)
        const isFollowedElsewhere = await followedElsewhere(account, held, inFile, undone)
        const now = Date.now()
        const changed =
            point === undefined ? [] : existing.flatMap(title => (title && isAsImported(title) ? title : []))
        const untouched = changed.length > 0 ? untouchedImports(changed, await storedUses()) : undefined
        // A page read or bookmarked by a clock a little ahead of this one came with the file all the same.
        const usedInFile = lastUses(data)
        const importedAt = (mangaId: string) => Math.max(now, usedInFile.get(mangaId) ?? 0)
        const againImported = (row: LibraryManga): LibraryManga => {
            const mark = untouched?.get(row.id)
            return mark ? { ...row, imported: renewedMark(mark, row, importedAt(row.id)) } : row
        }
        // An older add time from the file must not hide when the title was last put here. One added again by hand that
        // the file puts back to before its removal goes on from what it held instead of starting over.
        const keepPlacement = (row: LibraryManga, was: LibraryManga): LibraryManga => {
            if (undone.has(row.id)) return { ...row, placedAt: now, restoredAt: now }
            const placedAt = Math.max(was.addedAt, was.placedAt ?? 0)
            if (placedAt <= row.addedAt) return row
            return { ...row, placedAt, ...(was.restoredAt !== undefined ? { restoredAt: was.restoredAt } : {}) }
        }
        for (let i = 0; i < data.manga.length; i++) {
            const im = data.manga[i]!
            const ex = existing[i]
            // Default to merge (not overwrite) so read progress is never silently lost
            // when no explicit resolution is chosen. Within one source mergeManga keeps the
            // further chapter position of the two; when the live title moved to another source
            // since the file (Change source keeps the id), the numbers do not compare and the
            // live source's position stays. The progress table below is merged separately by
            // updatedAt recency, since it isn't covered by mergeManga.
            const resolution = ex ? (resolutions[im.id] ?? "merge") : "overwrite"
            if (resolution === "skip") {
                skippedIds.add(im.id)
            } else if (resolution === "merge" && ex) {
                mangaToWrite.push(againImported(keepPlacement(mergeManga(ex, im), ex)))
            } else {
                const was = held.get(im.id)
                const mark = before?.imported?.[im.id]
                if (mark) im.imported = mark
                if (was) mangaToWrite.push(againImported(keepPlacement(im, was)))
                else {
                    const row = markImported(im, point, importedAt(im.id))
                    if (isFollowedElsewhere(im)) mangaToWrite.push(row)
                    else {
                        placed.push(im.id)
                        mangaToWrite.push({ ...row, placedAt: now, restoredAt: now })
                    }
                }
            }
        }
    }

    for (const row of mangaToWrite) {
        const was = held.get(row.id)
        if (!row.notes || row.notes !== written.get(row.id)?.notes) continue
        const isNew = before ? !was : row.notes !== was?.notes
        if (isNew || row.notes === was?.fileNote) row.fileNote = row.notes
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

    await trackStores(
        storesWithRows([
            ["sourceLinks", sourceLinksToWrite],
            ["chapters", chaptersToWrite],
            ["progress", candidateProgress],
            ["historyEvents", historyToWrite],
            ["pageBookmarks", bookmarksToWrite],
            ["workOverrides", data.workOverrides],
            ["archProfiles", data.archProfiles],
            ["versions", data.versions],
            ["sourcePrefs", data.sourcePrefs]
        ]),
        () =>
            db.transaction(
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
                    if (mangaToWrite.length > 0) {
                        await trackTitles(
                            mangaToWrite.map(row => row.id),
                            () => db.manga.bulkPut(mangaToWrite)
                        )
                    }
                    if (sourceLinksToWrite.length > 0) await db.sourceLinks.bulkPut(sourceLinksToWrite)
                    // Read before the file's rows take the place of the library's.
                    const stored = historyToWrite.length > 0 ? await db.historyEvents.toArray() : []
                    const heldRows = await db.chapters.bulkGet(stored.map(h => h.chapterId))
                    if (chaptersToWrite.length > 0) await db.chapters.bulkPut(chaptersToWrite)
                    if (candidateProgress.length > 0) {
                        // Progress isn't covered by mergeManga's position rules. Take the fresher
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
                        // inflate stats. An event of the file is a stored one of the same title, type and moment
                        // when it names the same chapter: by its id, or by its page or number, as the library can
                        // hold that chapter under another id by now. Without a chapter row only the id can tell.
                        // Two events of the file are the same by id only, so a stored event stands for one of
                        // them, and for the one with its own id when the file has that.
                        const namesOf = (h: Omit<HistoryEvent, "id">, row?: ChapterRecord) =>
                            [h.chapterId]
                                .concat((row && chapterPage(row.url)) ?? [])
                                .concat(isNumberedChapter(row?.sortKey) ? String(row!.sortKey) : [])
                                .map(name => `${h.mangaId}|${h.type}|${h.occurredAt}|${name}`)
                        const inFile = new Set(historyToWrite.flatMap(h => namesOf(h)))
                        const known = new Map<string, string[]>()
                        stored.forEach((h, at) => {
                            const names = namesOf(h, inFile.has(namesOf(h)[0]!) ? undefined : heldRows[at])
                            for (const name of names) known.set(name, names)
                        })
                        const fileRows = new Map(data.chapters.map(row => [row.id, row]))
                        const historyDeduped = historyToWrite.filter(h => {
                            const names = namesOf(h, fileRows.get(h.chapterId))
                            if (!inFile.delete(names[0]!)) return false
                            const same = names.map(name => known.get(name)).find(Boolean)
                            for (const name of same ?? []) known.delete(name)
                            return !same
                        })
                        if (historyDeduped.length > 0) await db.historyEvents.bulkAdd(historyDeduped)
                    }
                    if (bookmarksToWrite.length > 0) await db.pageBookmarks.bulkPut(bookmarksToWrite)
                    // ARCH TRACK A (experimental): imported source profiles round-trip through backup.
                    // last-write-wins on id (a profile id is stable), same as bookmarks.
                    if (data.archProfiles.length > 0) {
                        const stored = await db.archProfiles.bulkGet(data.archProfiles.map(row => row.id))
                        const toWrite = data.archProfiles.flatMap(
                            (row, i) => incomingArchProfileRow(stored[i], row) ?? []
                        )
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
    )
    return {
        manga: mangaToWrite.length,
        chapters: chaptersToWrite.length,
        skipped: data.skipped,
        undone: [...undone],
        placed
    }
}

// Retention is partitioned by kind so the two backup populations never evict each
// other: the daily "auto" snapshots and the pre-operation safety snapshots are
// pruned independently. Keep the newest AUTO_MAX autos AND the newest SAFETY_MAX
// pre-op snapshots; without the split a burst of daily autos would silently push the
// pre-import/pre-sync-pull safety net out of the pool (and vice versa).
const AUTO_MAX = 7
const SAFETY_MAX = 5

// Automatic, silent safety-net snapshot. Taken before any import/sync-pull mutation
// (see the data:import and sync:pull handlers in features/data-sync/data-sync-settings-handlers.ts) and,
// with reason "auto", once a day by the daily backup alarm. No user prompt - zero
// friction by design.
export async function createBackup(reason: LibraryBackup["reason"], marksAdded = false): Promise<number> {
    const envelope = await exportDatabase()
    const imported: LibraryBackup["imported"] = {}
    for (const row of await db.manga.toArray()) if (row.imported) imported[row.id] = row.imported
    const id = await db.backups.add({
        createdAt: Date.now(),
        reason,
        envelope,
        imported,
        ...(marksAdded ? { marksAdded } : {})
    })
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
        // (genres/covers/status/title via setGenres, setCover, recordMetadataLookup or setSeriesDetails,
        // which deliberately do NOT bump updatedAt - the library:list sort keys off updatedAt) still flips the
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
    "latestWas",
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
    await trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [db.manga, db.sourceLinks, db.chapters, db.versions], async () => {
                const now = Date.now()
                const current = await db.manga.get(mangaId)
                // The source being undone stays one of the title's other sources only if it already was one at the
                // restore point; one it was moved to from a search or a pasted address goes with the undo.
                // The row as it stands now is put back, not the restore point's copy, so a newer count or grouping key stays.
                const leftId = current?.sourceMangaId ? `${current.sourceId}:${current.sourceMangaId}` : undefined
                const restoredId = manga.sourceMangaId ? `${manga.sourceId}:${manga.sourceMangaId}` : manga.id
                const leftBefore =
                    leftId && leftId !== restoredId ? data.versions.find(v => v.id === leftId) : undefined
                if (leftBefore && leftBefore.observedVia !== "own-source") {
                    const live = await db.versions.get(leftBefore.id)
                    await trackKeys("versions", [leftBefore.id], () =>
                        db.versions.put({ ...(live ?? leftBefore), observedVia: leftBefore.observedVia })
                    )
                }
                const back = await db.versions.get(restoredId)
                if (back && back.observedVia !== "own-source") {
                    await trackKeys("versions", [restoredId], () =>
                        db.versions.put({ ...back, observedVia: "own-source" })
                    )
                }
                await db.chapters.where("mangaId").equals(mangaId).delete()
                await db.chapters.bulkPut(chapters)
                await db.sourceLinks.delete(mangaId)
                if (link) await db.sourceLinks.put({ ...link, updatedAt: now })
                if (!current) {
                    await db.manga.put({ ...manga, updatedAt: now })
                    return
                }
                const restored: Record<string, unknown> = { ...current, sourceRestoredAt: now }
                if (current.imported) restored["imported"] = touchedMark(current.imported)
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
            }),
        ["sourceLinks", "chapters"]
    )
}

// Undoing an import takes out what it added and nobody touched since. Every other title that is not in the restore
// point, one the import added that was read or changed since and one that came another way, stays with all it holds. Of
// the latter not one that a title of the restore point became under another id: that one comes back under its old id. Of
// the former not one that only took in titles that come back. The account is not
// told: another device may have read or changed the title since, and the account cannot say so yet, so a title it holds
// comes back with the next sync.
async function withOtherTitles(
    { envelope }: LibraryBackup,
    point: number,
    held: readonly LibraryManga[]
): Promise<{ envelope: LibraryBackup["envelope"]; stayed: number; marks: LibraryBackup["imported"] }> {
    const { data } = envelope
    const inPoint = new Set(data.manga.map(title => title.id))
    const others = held.filter(title => !inPoint.has(title.id))
    const here = new Set(held.map(title => title.id))
    const comingBack = new Set(data.manga.filter(title => !here.has(title.id)).flatMap(nameKeysOf))
    const uses = await storedUses()
    const untouched = untouchedImports(others, uses)
    const manga = others.filter(title => {
        if (title.imported === undefined || title.imported.point < point) {
            return !nameKeysOf(title).some(key => comingBack.has(key))
        }
        return !untouched.has(title.id) || !(title.imported.from ?? []).every(id => inPoint.has(id))
    })
    const kept = new Set(manga.map(title => title.id))
    const stays = <T extends { mangaId: string }>(list: readonly T[]) => list.filter(row => kept.has(row.mangaId))
    const works = new Set(manga.flatMap(title => [title.id, workKeyOf(title, title.id)]))
    const added = <T extends { id: string }>(inData: readonly T[] | undefined, list: readonly T[]): T[] => {
        const known = new Set(inData?.map(row => row.id))
        return [...(inData ?? []), ...list.filter(row => !known.has(row.id))]
    }
    const sites = new Set(manga.map(title => title.sourceId))
    return {
        stayed: manga.length,
        marks: Object.fromEntries(manga.flatMap(({ id, imported }) => (imported ? [[id, imported]] : []))),
        envelope: {
            ...envelope,
            data: {
                ...data,
                manga: [...data.manga, ...manga],
                sourceLinks: [...data.sourceLinks, ...stays(await db.sourceLinks.toArray())],
                chapters: [...data.chapters, ...stays(await db.chapters.toArray())],
                progress: [...data.progress, ...stays(uses.progress)],
                historyEvents: [...data.historyEvents, ...stays(uses.historyEvents as readonly HistoryEvent[])],
                pageBookmarks: [...data.pageBookmarks, ...stays(uses.pageBookmarks)],
                archProfiles: added(
                    data.archProfiles,
                    (await db.archProfiles.toArray()).filter(site => sites.has(site.id))
                ),
                versions: added(
                    data.versions,
                    (await db.versions.toArray()).filter(version => works.has(version.workKey))
                ),
                workOverrides: added(
                    data.workOverrides,
                    uses.workOverrides.filter(({ members }) => members.some(member => works.has(member)))
                )
            }
        }
    }
}

export async function restoreBackup(id: number, account: AccountSide = NO_ACCOUNT): Promise<ImportResult> {
    const backup = await db.backups.get(id)
    if (!backup) throw new Error(`No backup found with id ${id}`)
    // The row is read before taking the pre-restore snapshot below. createBackup() prunes to MAX_BACKUPS, which could delete this
    // very backup row (if the user has done 3+ restore cycles) - reading it first
    // means that pruning can never invalidate the data we're about to restore.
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
            db.syncShadow,
            db.covers,
            db.downloads
        ],
        () =>
            trackAllTitles(async () => {
                const { createdAt: since, imported } = backup
                const titles = await db.manga.toArray()
                const { envelope, stayed, marks } = backup.marksAdded
                    ? await withOtherTitles(backup, id, titles)
                    : { envelope: backup.envelope, stayed: 0, marks: {} }
                await clearImportableTables()
                const before = { titles, since, imported: { ...imported, ...marks } }
                const result = await importDatabase(envelope, {}, { before, account })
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
                return { ...result, stayed }
            }, [
                "sourceLinks",
                "chapters",
                "progress",
                "historyEvents",
                "pageBookmarks",
                "workOverrides",
                "downloads",
                "covers",
                "archProfiles",
                "versions",
                "sourcePrefs"
            ])
    )
}
