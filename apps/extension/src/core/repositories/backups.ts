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
import { type SourcePref, sanitizeSourceName } from "../source-labels"
import { isPublicCoverUrl } from "../cover-url"
import { normalizeTitle } from "@amr/normalize"
import { isNumberedChapter } from "@amr/source-sdk"
import { isSeasonOfSeries, nameOfPiece, titleForms } from "@amr/source-engine"
import { isDistinctiveName } from "../name-key"
import { hasNoSite, isDifferentWork, titleKey, workKeyOf } from "../work-identity"
import {
    type ReadRecord,
    type RecordSchema,
    isBlank,
    libraryMangaSchema,
    envelopeStructureSchema,
    importChapterSchema,
    historyEventSchema,
    pageBookmarkSchema,
    readRecord
} from "../validate"
import { FIELD_GROUPS, RESET_STAMPS, hasReaderValues, isAsImported, markImported, touchedMark } from "./title-fields"
import {
    type ValueAct,
    allPutBack,
    givenByFile,
    laterOfEach,
    resetAfter,
    standingPutBack,
    standingTimes,
    timesPutBack,
    timesTakenOff,
    withTimes
} from "./act-times"
import { lastUses, renewedMark, storedUses, untouchedImports } from "./import-marks"
import { isOnAnotherSite, mergeTitleRows } from "./titles"
import {
    CHAPTER_STORES,
    CHAPTER_TABLES,
    foldRowsOnto,
    foldVisitsOntoList,
    listedAtPage,
    ownSeriesId,
    replaceList,
    rowsOfTitle
} from "./chapters"
import { matchReadings, neverReadHere } from "./history"
import { chapterPage, isVisitRow } from "../chapter-urls"
import { DETECTED_SOURCE_PREFIX } from "../config"
import { incomingArchProfileRow } from "./sources"
import { restoreSourceLink } from "./shadows"
import { impliedSourceLink, isLaterMove, linkToKeep, onSourceOf, settledCopy } from "./title-site"
import { sanitizeVersion } from "./versions"
import { formerIdsAfterUndo, placeAt, siteOf, withFormerId, withPlacesRead } from "./former-ids"
import { removedPlaces } from "./removed-places"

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
            // A row without the list was written by version 0.35.3, which had none (see parseImportData).
            manga: manga.map(m => ({
                ...stripNonFiniteLatestChapterNumber(withoutLocalOnlyFields(m)),
                formerIds: m.formerIds ?? []
            })),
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

const LOCAL_ONLY_FIELDS = [
    "autoAddedAt",
    "placedAt",
    "restoredAt",
    "actedAt",
    "takenOff",
    "imported",
    "fileNote",
    "putBack",
    "pageName"
] as const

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

// A value and the time that says when it was set or taken back. The time alone would say it was cleared then.
const TIME_OF_VALUE = [
    ["readingStatus", "readingStatusUpdatedAt"],
    ["lastReadChapterNumber", "progressResetAt"],
    ["latestChapterNumber", "latestResetAt"]
] as const

// sourceUrl is opened and fetched, so anything other than a web URL or the app's own amr:
// placeholder (tracking-only rows) is replaced rather than kept as a clickable script/data URL.
function isSafeSourceUrl(value: string): boolean {
    return value === "" || isHttpUrl(value) || value.startsWith("amr:")
}

// A cover a row may keep: a public https address, an inlined image, or a file bundled with the extension.
function isKeptCover(url: string): boolean {
    if (url.startsWith("data:image/") || (url.startsWith("/") && !url.startsWith("//"))) return true
    return isPublicCoverUrl(url)
}

// Rows written by another app's importer, an older build, or a hand-edited file can carry an optional value that
// cannot be read or must not be kept (a file:// cover, a blank category, a fractional AniList id). That value is
// left out and the title kept: refusing the title would also drop its progress and history.
function readMangaRow(raw: unknown): ReadRecord<z.infer<typeof libraryMangaSchema>> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return readRecord(libraryMangaSchema, raw)
    const row: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
    const now = Date.now()
    for (const key of CLAMPED_MANGA_TIMESTAMPS) {
        const value = row[key]
        if (typeof value === "number" && value > now + CLOCK_SKEW_MS) row[key] = now
    }
    let refused = 0
    if (!(typeof row["mangaUrl"] === "string" && isHttpUrl(row["mangaUrl"]))) {
        if (!isBlank(row["mangaUrl"])) refused += 1
        delete row["mangaUrl"]
    }
    // <img> loads a cover on every view, so a backup must not point one at the user's own network.
    if (typeof row["coverUrl"] === "string" && !isKeptCover(row["coverUrl"])) {
        if (!isBlank(row["coverUrl"])) refused += 1
        delete row["coverUrl"]
    }
    if (typeof row["sourceUrl"] === "string" && !isSafeSourceUrl(row["sourceUrl"])) {
        const normalized =
            typeof row["normalizedTitle"] === "string" && row["normalizedTitle"].trim()
                ? row["normalizedTitle"]
                : typeof row["title"] === "string"
                  ? normalizeTitle(row["title"])
                  : ""
        row["sourceUrl"] = `amr:import:${encodeURIComponent(normalized)}`
        refused += 1
    }
    const read = readRecord(libraryMangaSchema, row)
    const leftOut = read.leftOut + refused
    const kept = read.row as Record<string, unknown>
    const lost = TIME_OF_VALUE.filter(([value]) => !isBlank(row[value]) && kept[value] === undefined)
    if (lost.length === 0) return { ...read, leftOut }
    for (const [, time] of lost) delete row[time]
    return { ...readRecord(libraryMangaSchema, row), leftOut }
}

export const sanitizeMangaRow = (raw: unknown): unknown => readMangaRow(raw).row

// What was lost while reading a file: whole records, and how many single values were left out of each one it kept.
type Losses = { skipped: ImportSkip[]; leftOut: Map<object, number> }

const itemsOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

function splitBy<T>(items: readonly T[], isFirst: (item: T) => boolean): [T[], T[]] {
    const [first, second]: [T[], T[]] = [[], []]
    for (const item of items) (isFirst(item) ? first : second).push(item)
    return [first, second]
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
    read: (raw: unknown) => ReadRecord<T>,
    idKeys: string[],
    losses: Losses
): ParsedRecord<T>[] {
    const out: ParsedRecord<T>[] = []
    itemsOf(items).forEach((raw, index) => {
        const { result, leftOut } = read(raw)
        if (result.success) {
            if (leftOut > 0) losses.leftOut.set(result.data as object, leftOut)
            out.push({ index, value: result.data })
        } else {
            const issue = result.error.issues[0]
            const id = extractId(raw, ...idKeys)
            losses.skipped.push({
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
    fromOldApp: boolean
    leftOutOfFile: number
    oldIds: Readonly<Record<string, string>>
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
} & Losses {
    // Structure-only check: right format marker, right version, `data` is an object.
    // This is the only thing allowed to hard-fail the whole import - genuinely wrong
    // files (some other tool's export, a future version this build doesn't know about)
    // should still be rejected outright.
    const { result: structure, leftOut: leftOutOfFile } = readRecord(envelopeStructureSchema, value)
    if (!structure.success) {
        const issue = structure.error.issues[0]
        const where = issue && issue.path.length > 0 ? ` at ${issue.path.join(".")}` : ""
        throw new Error(`Import file is invalid${where}: ${issue?.message ?? "unrecognized format"}`)
    }
    const data = structure.data.data as Record<string, unknown>
    const losses: Losses = { skipped: [], leftOut: new Map() }
    const { skipped } = losses
    const table = <T>(name: ImportTable, schema: RecordSchema<T>, ...idKeys: string[]) =>
        parseTable(name, data[name], raw => readRecord(schema, raw), idKeys, losses)

    const mangaParsed = parseTable(
        "manga",
        data["manga"],
        raw => readMangaRow(withoutLocalOnlyFields(raw)),
        ["id"],
        losses
    )
    const sourceLinksParsed = table("sourceLinks", sourceLinkRecordSchema, "mangaId")
    const chaptersParsed = table("chapters", importChapterSchema, "id")
    const progressParsed = table("progress", readingProgressSchema, "chapterId")
    const historyEventsParsed = table("historyEvents", historyEventSchema, "chapterId")
    const pageBookmarksParsed = table("pageBookmarks", pageBookmarkSchema, "id")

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
    const archProfilesParsed = itemsOf(data["archProfiles"])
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
    const capped = <T>(items: unknown, max: number, schema: RecordSchema<T>): T[] =>
        itemsOf(items)
            .slice(0, max)
            .flatMap(raw => {
                const { result, leftOut } = readRecord(schema, raw)
                if (!result.success) return []
                if (leftOut > 0) losses.leftOut.set(result.data as object, leftOut)
                return [result.data]
            })
    const versionsParsed = capped(data["versions"], 50_000, versionRecordImportSchema) as VersionRecord[]
    const overridesParsed = capped(data["workOverrides"], 50_000, workOverrideImportSchema) as WorkOverride[]
    const sourcePrefsById = new Map<string, SourcePref>()
    for (const pref of capped(data["sourcePrefs"], 5_000, sourcePrefImportSchema)) {
        const { sourceId, position, ranked, updatedAt } = pref
        const name = sanitizeSourceName(pref.name)
        const row = {
            sourceId,
            position,
            updatedAt,
            ...(name !== undefined ? { name } : {}),
            ...(ranked === true ? { ranked } : {})
        }
        const leftOut = losses.leftOut.get(pref)
        if (leftOut) losses.leftOut.set(row, leftOut)
        sourcePrefsById.set(sourceId, row)
    }

    // A repeated id writes one row (bulkPut, last wins), so collapse it here to keep the
    // reported count and the conflict list honest.
    const mangaById = new Map<string, LibraryManga>()
    for (const p of mangaParsed) mangaById.set(p.value.id, p.value as LibraryManga)

    const progress = dropOrphans("progress", progressParsed) as ReadingProgress[]
    const historyEvents = dropOrphans("historyEvents", historyEventsParsed) as HistoryEvent[]
    const unlisted = [...mangaById.values()].filter(title => title.formerIds === undefined)
    for (const title of unlisted.length > 0 ? withPlacesRead(unlisted, [...progress, ...historyEvents]) : [])
        mangaById.get(title.id)!.formerIds = title.formerIds
    for (const title of mangaById.values()) if (title.formerIds?.length === 0) delete title.formerIds

    return {
        exportedAt: structure.data.exportedAt,
        fromOldApp: data["fromOldApp"] === true,
        leftOutOfFile,
        oldIds: (data["oldIds"] ?? {}) as Record<string, string>,
        manga: [...mangaById.values()],
        sourceLinks: dropOrphans("sourceLinks", sourceLinksParsed) as SourceLinkRecord[],
        chapters: dropOrphans("chapters", chaptersParsed) as ChapterRecord[],
        progress,
        historyEvents,
        pageBookmarks: dropOrphans("pageBookmarks", pageBookmarksParsed) as PageBookmark[],
        archProfiles: archProfilesParsed,
        versions: versionsParsed,
        workOverrides: overridesParsed,
        sourcePrefs: [...sourcePrefsById.values()],
        ...losses
    }
}

// Merges an imported record onto the live one. The live record is the primary, so an older backup can never
// revert live identity (sourceId/sourceUrl/mangaUrl/sourceMangaId set by a relink) or replace live values; a
// field the live record lacks is filled from the file. Field groups follow mergeTitleRows: within one source the
// further chapter position wins whole (a file from before a source change keeps the live position), the later
// reset stamps and read/latest times are kept, the status comes with its stamp. Notes are joined, without
// repeating a note one side already holds, so a note written elsewhere is never dropped.
// When the two are not on the same site and series page, everything that belongs to the site comes from the one that is
// kept (`site`, with its chapter list).
function mergeManga(
    existing: LibraryManga,
    imported: LibraryManga,
    site?: { of: LibraryManga; list: readonly ChapterRecord[] }
): LibraryManga {
    const sameSource = existing.sourceId === imported.sourceId || site?.of === imported
    const filled: Record<string, unknown> = { ...imported, ...existing }
    for (const group of FIELD_GROUPS) for (const field of group.fields) delete filled[field]
    for (const field of [...RESET_STAMPS, "latestWas", "manualTracking", "putBack"]) delete filled[field]
    const merged = {
        ...(filled as LibraryManga),
        ...mergeTitleRows(existing, imported, { sameSource }),
        updatedAt: Math.max(existing.updatedAt, imported.updatedAt)
    }
    return site ? onSourceOf(site.of, merged, site.list) : merged
}

const byId = <T extends { id: string }>(rows: readonly (T | undefined)[]): Map<string, T> =>
    new Map(rows.flatMap(row => (row ? [[row.id, row]] : [])))

// Progress isn't covered by mergeManga's position rules. Take the fresher record by updatedAt, but ratchet `completed`
// one-way: a chapter marked completed locally must never regress to incomplete from an import (matching saveProgress's
// own ratchet), even if the imported record is newer.
function fresherProgress(held: ReadingProgress | undefined, p: ReadingProgress): ReadingProgress {
    if (!held) return p
    const base = p.updatedAt >= held.updatedAt ? p : held
    const completed = held.completed || p.completed
    return base === held && completed === held.completed ? held : { ...base, completed }
}

// A chapter of a file can be here under another id: it was opened before its site was added, or version 0.35.3 read
// another number in its address. What opens the same page is one chapter, so it takes the row of the library with all
// that was read there, and a title read up to it takes the number it has here.
async function takeRowsHere({
    manga,
    chapters,
    progress,
    historyEvents,
    pageBookmarks
}: ReturnType<typeof parseImportData>) {
    const pagesOf = async ({ id }: LibraryManga) => {
        const rows = await db.chapters.where("mangaId").equals(id).toArray()
        const listed = rows.filter(row => !isVisitRow(row.id))
        return {
            ids: new Map(rows.map(row => [row.id, row])),
            listedAt: listedAtPage(listed),
            anyAt: listedAtPage([...rows, ...listed])
        }
    }
    const inFile = Map.groupBy(chapters, row => row.mangaId)
    const rowsNow = new Map<ChapterRecord, ChapterRecord>()
    for (const title of manga) {
        const rows = inFile.get(title.id)
        if (!rows) continue
        const { ids, listedAt, anyAt } = await pagesOf(title)
        if (ids.size === 0) continue
        const urls = new Set(rows.map(row => row.url))
        for (const row of rows) {
            const page = chapterPage(row.url)
            const same = ids.get(row.id)
            if (page === undefined || (same && chapterPage(same.url) === page)) continue
            // A list in the file that the library has not read yet stays: the visits here go onto it.
            const here = (isVisitRow(row.id) ? anyAt : listedAt)(row)
            // The file has that one too, so this is another chapter at its page, as "#part-2". A visit is that only as a
            // part of it: its own number can be the id in its address.
            const isPart = !isVisitRow(row.id) || Math.trunc(row.sortKey) === Math.trunc(here?.sortKey ?? NaN)
            if (here && here.url !== row.url && here.sortKey !== row.sortKey && isPart && urls.has(here.url)) continue
            // One opened here at an address without a number has none to give.
            if (here && (isNumberedChapter(here.sortKey) || !isNumberedChapter(row.sortKey))) rowsNow.set(row, here)
        }
        const numberNow = (id: string | undefined, number: number | undefined) => {
            const row = rows.find(row => row.id === id && row.sortKey === number)
            return row && rowsNow.get(row)
        }
        const [read, latest] = [
            numberNow(title.lastReadChapterId, title.lastReadChapterNumber),
            numberNow(title.latestChapterId, title.latestChapterNumber)
        ]
        if (read) Object.assign(title, { lastReadChapterId: read.id, lastReadChapterNumber: read.sortKey })
        if (latest) Object.assign(title, { latestChapterId: latest.id, latestChapterNumber: latest.sortKey })
    }
    if (rowsNow.size === 0) return
    const idNow = new Map([...rowsNow].map(([row, here]) => [row.id, here.id]))
    for (const row of [...progress, ...historyEvents]) row.chapterId = idNow.get(row.chapterId) ?? row.chapterId
    for (const mark of pageBookmarks) {
        const id = idNow.get(mark.chapterId)
        if (id !== undefined) Object.assign(mark, { id: `${id}:${mark.pageIndex}`, chapterId: id })
    }
    for (const [row, here] of rowsNow) Object.assign(row, here)
}

// The chapter list of each title in a file, and the chapters it read that are in no list of its own (`elsewhere`): two
// titles can be on one series, and a title can have left one. Up to version 0.35.3 the chapters of some sources stayed
// under the source's own id of the series, which need not be a title (see filedUnder). They go to the one that is there.
async function chaptersByTitle({ manga, chapters, progress, historyEvents }: ReturnType<typeof parseImportData>) {
    const titles = new Set([...manga.map(title => title.id), ...(await db.manga.toCollection().primaryKeys())])
    const onSeries = new Map(manga.map(title => [ownSeriesId(title), title.id]))
    for (const row of chapters) if (!titles.has(row.mangaId)) row.mangaId = onSeries.get(row.mangaId) ?? row.mangaId
    const rows = byId(chapters)
    const read = new Map<string, ChapterRecord>()
    for (const { mangaId, chapterId } of [...progress, ...historyEvents]) {
        const row = rows.get(chapterId)
        if (row && row.mangaId !== mangaId) read.set(`${mangaId} ${chapterId}`, { ...row, mangaId })
    }
    const ofTitle = (row: ChapterRecord) => row.mangaId
    return { rows, lists: Map.groupBy(chapters, ofTitle), elsewhere: Map.groupBy(read.values(), ofTitle) }
}

// Whether two titles have the same name, and nothing that says they are different works.
const isSameWork = (a: LibraryManga, b: LibraryManga): boolean => {
    if (isDifferentWork(a, b)) return false
    if ((a.workId ?? a.anilistId) !== undefined && a.workId === b.workId && a.anilistId === b.anilistId) return true
    return sharesName(a, b)
}

// The titles that were read at a place before they moved, by that place.
function titlesByFormerId(titles: readonly LibraryManga[]): Map<string, LibraryManga[]> {
    const byPlace = new Map<string, LibraryManga[]>()
    for (const title of titles)
        for (const place of title.formerIds ?? []) byPlace.set(place, [...(byPlace.get(place) ?? []), title])
    return byPlace
}

// Reads a file that is added to the library `held`. A title that got another id here since takes that one with all its
// rows, or it would be here twice. One of another name can be a series that was only opened there. So does one that got
// its id in the file since, and one of the old app's file, whose title here has the id releases up to 0.35.3 gave its
// address (`oldIds` of the file).
function parseAddedData(
    value: unknown,
    held: ReadonlyMap<string, LibraryManga>
): ReturnType<typeof parseImportData> & { wasId: ReadonlyMap<string, string> } {
    const data = parseImportData(value)
    const inFile = new Set(data.manga.map(title => title.id))
    const others = [...held.values()].filter(own => !inFile.has(own.id))
    const readAt = titlesByFormerId(others)
    const now = new Map<string, string>()
    const wasId = new Map<string, string>()
    const taken = new Set<string>()
    // A detected title goes under its added site by itself.
    const movedInFile = ({ id, formerIds = [] }: LibraryManga) =>
        formerIds.flatMap(place => (inFile.has(place) || siteOf(place) === siteOf(id) ? [] : (held.get(place) ?? [])))
    for (const title of data.manga) {
        if (held.has(title.id)) continue
        const [first, second] = (readAt.get(title.id) ?? []).filter(own => isSameWork(own, title))
        const filed = held.get(data.oldIds[title.id] ?? "")
        const isFiled = filed && !inFile.has(filed.id) && !!filed.mangaUrl && filed.mangaUrl === title.mangaUrl
        const [here, another] = first ? [] : movedInFile(title).filter(own => isSameWork(own, title))
        const own = first ? (second ? undefined : first) : isFiled ? filed : another ? undefined : here
        if (!own || taken.has(own.id)) continue
        now.set(title.id, own.id)
        taken.add(own.id)
        // The file has the later id: its copy went from the one here to where it is.
        if (own === here) title.formerIds = withFormerId(title, title.id)
        else wasId.set(own.id, title.id)
        title.id = own.id
    }
    if (now.size === 0) return { ...data, wasId }
    const { sourceLinks, chapters, progress, historyEvents, pageBookmarks } = data
    for (const row of [sourceLinks, chapters, progress, historyEvents, pageBookmarks].flat())
        row.mangaId = now.get(row.mangaId) ?? row.mangaId
    for (const override of data.workOverrides) override.members = override.members.map(id => now.get(id) ?? id)
    return { ...data, wasId }
}

// Two titles can share the chapters of a series, and the one they are listed under can have left it. A chapter that went
// with its list stays for the other title that read it.
async function keepReadRows(rows: readonly ChapterRecord[]): Promise<void> {
    if (rows.length === 0) return
    const ids = rows.map(row => row.id)
    const held = new Set(await db.chapters.where("id").anyOf(ids).primaryKeys())
    const events = await db.historyEvents.where("chapterId").anyOf(ids).toArray()
    const marks = await db.progress.where("chapterId").anyOf(ids).toArray()
    const read = new Set([...events, ...marks].map(({ mangaId, chapterId }) => `${mangaId} ${chapterId}`))
    await db.chapters.bulkPut(rows.filter(row => !held.has(row.id) && read.has(`${row.mangaId} ${row.id}`)))
}

const isOnOtherPage = (a: LibraryManga, b: LibraryManga): boolean =>
    a.sourceId !== b.sourceId || (!!a.sourceMangaId && !!b.sourceMangaId && a.sourceMangaId !== b.sourceMangaId)

const findsItsSite = (existing: LibraryManga, imported: LibraryManga): boolean =>
    hasNoSite(existing) && !hasNoSite(imported)

export async function previewImport(value: unknown): Promise<ImportConflict[]> {
    const held = byId(await db.manga.toArray())
    const conflicts: ImportConflict[] = []
    for (const im of parseAddedData(value, held).manga) {
        const ex = held.get(im.id)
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
    // How many single values could not be read and were left out of records that were kept.
    leftOut: number
    // How many read marks, readings and bookmarks belong to a title that is neither in the copy nor here.
    strays: number
    // Removals waiting to go to the account that this undid, so they must not be sent.
    undone: string[]
    // The titles put back here for good, which no longer count as moved to another id.
    placed: string[]
    // How many titles an undone import left here that are not in its restore point, and those it had added that it took
    // out again. Only a restore answers them.
    stayed?: number
    takenOut?: string[]
}

// The library a restore empties, read before it does, when its restore point was made, and the point's import marks.
type LibraryBefore = {
    titles: readonly LibraryManga[]
    since: number
    imported?: LibraryBackup["imported"]
    acts?: LibraryBackup["acts"]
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

type Named = Pick<LibraryManga, "title" | "normalizedTitle" | "anilistId" | "workId" | "mangaUrl">

const nameKeysOf = (title: Named): string[] =>
    [titleKey(title.title), titleKey(title.normalizedTitle)].filter(key => key !== "")

// Every name the title can have elsewhere: a site's words are taken off a saved name, and the season or part its address
// names is put behind it, on each device in its own time.
const possibleKeysOf = (title: Named): string[] => {
    const named = [title.title, title.normalizedTitle].flatMap(name => [name, nameOfPiece(name, title.mangaUrl)])
    return [...new Set([...nameKeysOf(title), ...named.flatMap(titleForms).map(titleKey)])].filter(key => key !== "")
}

// For two titles that were read at one place. That any other two are one takes the very same name.
const sharesName = (a: Named, b: Named): boolean => {
    const has = (one: Named, other: Named) => {
        const names = possibleKeysOf(other)
        return nameKeysOf(one).some(name => names.includes(name))
    }
    // "Season 2" is the name a site gives it on its page, until the series' name is put before it.
    const endsIn = (one: Named, other: Named) =>
        isSeasonOfSeries(one.title.trim().replace(/\s+/g, "-")) &&
        titleKey(other.title).endsWith(` ${titleKey(one.title)}`)
    return has(a, b) || has(b, a) || endsIn(a, b) || endsIn(b, a)
}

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
    const readAt = titlesByFormerId(others.flatMap(mangaId => held.get(mangaId) ?? []))
    const works = new Set(others.flatMap(mangaId => held.get(mangaId)?.workId ?? []))
    const anilistIds = new Set(
        others.flatMap(mangaId => held.get(mangaId)?.anilistId ?? onAccount.get(mangaId)?.anilistId ?? [])
    )
    return title =>
        (title.workId !== undefined && works.has(title.workId)) ||
        (title.anilistId !== undefined && anilistIds.has(title.anilistId)) ||
        [...movesOf(title.id, moved)].some(to => onAccount.has(to) && !inFile.has(to)) ||
        (isDistinctiveName(title.title) &&
            nameKeysOf(title).some(key => byKey.get(key)?.some(other => !isDifferentWork(title, other)))) ||
        (readAt.get(title.id) ?? []).some(other => isSameWork(other, title))
}

type FileTables = Pick<
    LibraryExportEnvelope["data"],
    "manga" | "sourceLinks" | "chapters" | "progress" | "historyEvents" | "pageBookmarks"
>

// The rows of a table of a file that belong to some titles, and the others. What is no row is left to the import to tell.
const splitRows = <T extends { mangaId: string }>(rows: readonly T[], ids: ReadonlySet<string>): [T[], T[]] =>
    splitBy(Array.isArray(rows) ? (rows as readonly T[]) : [], row =>
        ids.has((row as Partial<T> | null)?.mangaId ?? "")
    )

// Some titles of a file or a restore point with all they have there.
function ofTitles(data: FileTables, ids: ReadonlySet<string>): FileTables {
    const own = <T extends { mangaId: string }>(rows: readonly T[]) => splitRows(rows, ids)[0]
    const known = data.manga.filter(title => typeof (title as Partial<LibraryManga> | null)?.id === "string")
    const manga = known.filter(title => ids.has(title.id))
    const [progress, historyEvents] = [own(data.progress), own(data.historyEvents)]
    const pageBookmarks = own(data.pageBookmarks)
    // Their chapters can also be rows of the series they are on, or of another title there (see chaptersByTitle).
    const titles = new Set(known.map(title => title.id))
    const series = new Set([...ids, ...manga.map(ownSeriesId).filter(id => !titles.has(id))])
    const used = new Set([...progress, ...historyEvents, ...pageBookmarks].map(row => row.chapterId))
    return {
        manga,
        sourceLinks: own(data.sourceLinks),
        chapters: splitRows(data.chapters, series).flatMap((rows, i) =>
            i === 0 ? rows : rows.filter(row => used.has((row as Partial<ChapterRecord> | null)?.id ?? ""))
        ),
        progress,
        historyEvents,
        pageBookmarks
    }
}

// The titles of a file that were merged here into another one of it which is where they were by now. As titles of their
// own they would be a second one at that address. In turns, as two of a turn that went into one title are not told apart.
async function mergedInto(value: unknown, resolutions: Record<string, ImportResolution>): Promise<Set<string>[]> {
    const held = byId(await db.manga.toArray())
    const { manga } = parseImportData(value)
    const inFile = byId(manga)
    const isMerged = ([place, titles]: [string, LibraryManga[]]) => {
        const [title, another] = titles
        const copy = inFile.get(place)
        if (!title || another || !copy || held.has(place) || !inFile.has(title.id)) return false
        const { sourceId, sourceMangaId = "" } = title
        return (
            siteOf(placeAt(sourceId, sourceMangaId)) === siteOf(place) &&
            resolutions[title.id] !== "overwrite" &&
            isSameWork(title, copy)
        )
    }
    const turns: Set<string>[] = []
    for (const [place, [title]] of [...titlesByFormerId([...held.values()])].filter(isMerged)) {
        const free = turns.find(turn => title!.formerIds!.every(other => !turn.has(other)))
        if (free) free.add(place)
        else turns.push(new Set([place]))
    }
    return turns
}

const NO_SITES = { archProfiles: [], versions: [], workOverrides: [], sourcePrefs: [] }

type ImportOptions = { before?: LibraryBefore; account?: AccountSide; point?: number }

// `before` is the library a restore emptied before this. A title that was not in the library is marked as placed
// here now, or an earlier removal the account holds would take it away again. `point` is the restore point made before
// this import.
export async function importDatabase(
    value: unknown,
    resolutions: Record<string, ImportResolution> = {},
    options: ImportOptions = {}
): Promise<ImportResult> {
    const turns = options.before ? [] : await mergedInto(value, resolutions)
    if (turns.length === 0) return importTables(value, resolutions, options)
    const merged = new Set(turns.flatMap(turn => [...turn]))
    // Alone in a file, such a title is taken for the one it went into.
    const envelope = value as LibraryExportEnvelope
    const { data } = envelope
    const others = <T extends { mangaId: string }>(rows: readonly T[]) => splitRows(rows, merged)[1]
    const rest = {
        ...data,
        manga: data.manga.filter(title => !merged.has((title as Partial<LibraryManga> | null)?.id ?? "")),
        sourceLinks: others(data.sourceLinks),
        progress: others(data.progress),
        historyEvents: others(data.historyEvents),
        pageBookmarks: others(data.pageBookmarks)
    }
    const result = await importTables({ ...envelope, data: rest }, resolutions, options)
    // The chapters of the merged ones are read again with their titles.
    const isReadAgain = ({ table, index }: ImportSkip) =>
        table === "chapters" && merged.has((data.chapters[index] as Partial<ChapterRecord> | null)?.mangaId ?? "")
    result.skipped = result.skipped.filter(skip => !isReadAgain(skip))
    for (const turn of turns) {
        const own = { ...data, ...NO_SITES, ...ofTitles(data, turn) }
        const then = await importTables({ ...envelope, data: own }, resolutions, options)
        result.chapters += then.chapters
        result.skipped.push(...then.skipped)
        result.leftOut += then.leftOut
        result.strays += then.strays
        result.undone = [...new Set([...result.undone, ...then.undone])]
        result.placed.push(...then.placed)
    }
    return result
}

async function importTables(
    value: unknown,
    resolutions: Record<string, ImportResolution>,
    { before, account = NO_ACCOUNT, point }: ImportOptions
): Promise<ImportResult> {
    const held = byId(before?.titles ?? (await db.manga.toArray()))
    const { wasId, ...data } = before ? { ...parseImportData(value), wasId: undefined } : parseAddedData(value, held)
    if (!before) await takeRowsHere(data)
    const { rows: rowsInFile, lists: listsInFile, elsewhere } = await chaptersByTitle(data)
    const placed: string[] = []

    const skippedIds = new Set<string>()
    const mangaToWrite: LibraryManga[] = []
    // A title's row, source link and chapter list come from one side, or it would mix two sites. `linkedHere` keep
    // the link they have, `listedHere` keep their chapter list too, and `movedByFile` leave theirs for the file's.
    // `unlisted` are the file's rows that do not belong to the list that stays.
    const linkedHere = new Set<string>()
    const listedHere = new Set<string>()
    const movedByFile = new Set<string>()
    const unlisted = new Map<string, ChapterRecord[]>()
    const linksInFile = new Map(data.sourceLinks.map(link => [link.mangaId, link]))

    const ids = data.manga.map(m => m.id)
    const inFile = new Set(ids)
    const after = before ? inFile : new Set([...held.keys(), ...ids])
    const written = new Map(data.manga.filter(m => resolutions[m.id] !== "skip").map(m => [m.id, m]))
    const undone = undoneRemovals(account, held, after, written, before?.since, before?.since ?? data.exportedAt)

    const now = Date.now()
    // When the file was made, unless its date cannot be true. The old app gives none, only when a site changed last.
    const { exportedAt = Infinity } = data
    const madeAt = data.fromOldApp || exportedAt > now ? undefined : exportedAt
    // Only two dates are never earlier than what the reader did: the times a restore point has for the values, and when a
    // file was made, for a title that was not changed after it. Any other value has no time here.
    for (const row of data.manga) {
        const fileAt = madeAt !== undefined && row.updatedAt <= madeAt ? madeAt : undefined
        const putBack = allPutBack(row, key => (before ? before.acts?.[row.id]?.[key] : fileAt))
        if (putBack) row.putBack = putBack
    }

    if (data.manga.length > 0) {
        for (const link of await db.sourceLinks.bulkGet(ids)) {
            if (!link || resolutions[link.mangaId] === "skip") continue
            if (held.get(link.mangaId)?.sourceId !== link.sourceId) await restoreSourceLink(link.mangaId)
        }
        const existing = await db.manga.bulkGet(ids)
        const links = await db.sourceLinks.bulkGet(ids)
        const shown = new Map(
            (before ? await db.syncShadow.bulkGet(ids) : []).flatMap(shadow =>
                shadow ? [[shadow.clientId, shadow] as const] : []
            )
        )
        const isFollowedElsewhere = await followedElsewhere(account, held, inFile, undone)
        const changed =
            point === undefined ? [] : existing.flatMap(title => (title && isAsImported(title) ? title : []))
        const untouched = changed.length > 0 ? untouchedImports(changed, await storedUses()) : undefined
        // A page read or bookmarked by a clock a little ahead of this one came with the file all the same.
        const usedInFile = lastUses(data)
        const importedAt = (mangaId: string) => Math.max(now, usedInFile.get(mangaId) ?? 0)
        // The values that are `back` count as given when the file was made. One joined with that of the `copy` in the file
        // is still what the reader gave last.
        const againImported = (
            row: LibraryManga,
            back: readonly ValueAct[] = [],
            copy?: LibraryManga
        ): LibraryManga => {
            const mark = untouched?.get(row.id)
            const marked = mark ? { ...row, imported: renewedMark(mark, row, importedAt(row.id)) } : row
            const was = held.get(row.id)
            if (!was) return marked
            const takenOff = timesTakenOff(was)
            const times = before
                ? timesPutBack(marked, was, before.since, shown.get(row.id))
                : standingTimes(marked, copy ? [was, copy] : [was])
            const timed = {
                ...withTimes(marked, times),
                ...(takenOff ? { takenOff } : {})
            }
            if (back.length === 0 || madeAt === undefined) return timed
            const givenBack = Object.fromEntries(back.map(key => [key, madeAt]))
            return {
                ...timed,
                actedAt: { ...timed.actedAt, ...givenBack },
                updatedAt: Math.max(timed.updatedAt, madeAt)
            }
        }
        // An older add time from the file must not hide when the title was last put here. One added again by hand that
        // the file puts back to before its removal goes on from what it held instead of starting over.
        const keepPlacement = (row: LibraryManga, was: LibraryManga): LibraryManga => {
            if (undone.has(row.id)) {
                // All it holds comes from the file then, so it is as old as that.
                const isBare = !hasReaderValues(was) && was.lastReadChapterNumber === undefined
                const updatedAt = isBare ? written.get(row.id)!.updatedAt : row.updatedAt
                return { ...row, updatedAt, placedAt: now, restoredAt: now }
            }
            const placedAt = Math.max(was.addedAt, was.placedAt ?? 0)
            if (placedAt <= row.addedAt) return row
            return { ...row, placedAt, ...(was.restoredAt !== undefined ? { restoredAt: was.restoredAt } : {}) }
        }
        for (let i = 0; i < data.manga.length; i++) {
            const im = data.manga[i]!
            const ex = existing[i]
            // Default to merge (not overwrite) so read progress is never silently lost
            // when no explicit resolution is chosen. Within one source mergeManga keeps the
            // further chapter position of the two. When the two are on different sites (Change
            // source keeps the id) the later move wins: from the file it brings its position
            // along, and against an older file the live source's position stays. The progress
            // table below is merged separately by updatedAt recency, since it isn't covered by
            // mergeManga.
            const resolution = ex ? (resolutions[im.id] ?? "merge") : "overwrite"
            const read = elsewhere.get(im.id) ?? []
            if (resolution === "skip") {
                skippedIds.add(im.id)
            } else if (resolution === "merge" && ex) {
                const rows = listsInFile.get(im.id) ?? []
                const settled = settledCopy(im, linksInFile.get(im.id), rows)
                // Members import the file of the old app again while they move over: what they took off here stays off.
                const givenAt = data.fromOldApp ? 0 : (madeAt ?? Math.min(im.updatedAt, now))
                const { copy, back } = givenByFile(ex, settled?.title ?? im, givenAt)
                const link = settled?.link ?? linksInFile.get(im.id) ?? impliedSourceLink(copy)
                if (link) linksInFile.set(im.id, link)
                const [listed, others] = splitBy(rows, row => !settled || !isOnAnotherSite(copy, row))
                others.push(...read.filter(row => isOnAnotherSite(copy, row)))
                let site: Parameters<typeof mergeManga>[2]
                if (!isOnOtherPage(ex, copy)) {
                    if (links[i]?.sourceId === ex.sourceId || (link && isOnAnotherSite(copy, link))) {
                        linkedHere.add(im.id)
                    }
                    unlisted.set(im.id, others)
                } else if (findsItsSite(ex, copy) || isLaterMove(ex, links[i], copy, link, wasId?.get(im.id))) {
                    movedByFile.add(im.id)
                    unlisted.set(im.id, others)
                    site = { of: copy, list: listed }
                } else {
                    listedHere.add(im.id)
                    unlisted.set(im.id, [...rows, ...read])
                    site = { of: ex, list: await rowsOfTitle(ex) }
                }
                mangaToWrite.push(againImported(keepPlacement(mergeManga(ex, copy, site), ex), back, copy))
            } else {
                if (ex && isOnOtherPage(ex, im)) movedByFile.add(im.id)
                unlisted.set(
                    im.id,
                    read.filter(row => isOnAnotherSite(im, row))
                )
                const was = held.get(im.id)
                const mark = before?.imported?.[im.id]
                if (mark) im.imported = mark
                if (was) {
                    // The same value of the reader's own can be a later one.
                    const putBack = standingPutBack(im, [im, was])
                    mangaToWrite.push(againImported(keepPlacement({ ...im, putBack }, was)))
                } else {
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

    const sourceLinksToWrite = [...linksInFile.values()]
        .filter(({ mangaId }) => isValidParent(mangaId) && !linkedHere.has(mangaId) && !listedHere.has(mangaId))
        .map(link => linkToKeep(link))
    const notListed = new Set([...unlisted.values()].flat())
    const chaptersToWrite = data.chapters.filter(row => isValidParent(row.mangaId) && !notListed.has(row))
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
    const strays = [data.progress, data.historyEvents, data.pageBookmarks]
        .flat()
        .filter(({ mangaId }) => !validMangaIds.has(mangaId)).length
    const isDamaged = (record: object): boolean => data.leftOut.has(record)
    const leftOut = [
        ...data.manga.filter(m => !skippedIds.has(m.id)),
        ...[data.sourceLinks, data.chapters, data.progress, data.historyEvents, data.pageBookmarks].flatMap(rows =>
            (rows as { mangaId: string }[]).filter(row => isValidParent(row.mangaId))
        ),
        ...data.versions,
        ...data.workOverrides,
        ...data.sourcePrefs
    ].reduce((sum, record) => sum + (data.leftOut.get(record) ?? 0), data.leftOutOfFile)

    const removed = await removedPlaces()
    await trackStores(
        storesWithRows([
            ["sourceLinks", [...sourceLinksToWrite, ...movedByFile]],
            ["chapters", [...chaptersToWrite, ...movedByFile, ...notListed]],
            ["progress", [...candidateProgress, ...historyToWrite]],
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
                [...CHAPTER_TABLES, db.sourceLinks, db.archProfiles, db.versions, db.workOverrides, db.sourcePrefs],
                async () => {
                    if (mangaToWrite.length > 0) {
                        await trackTitles(
                            mangaToWrite.map(row => row.id),
                            () => db.manga.bulkPut(mangaToWrite)
                        )
                        await removed.giveTo(mangaToWrite.map(row => row.id).filter(id => !held.has(id)))
                    }
                    // Told apart before the file's rows take the place of the library's.
                    const stored = historyToWrite.length > 0 ? await db.historyEvents.toArray() : []
                    const readIds = new Set([...stored, ...historyToWrite].map(reading => reading.chapterId))
                    const rowsHere = byId(await db.chapters.bulkGet([...readIds]))
                    const rowInFile = (id: string) => rowsInFile.get(id)
                    const rowHere = (id: string) => rowsHere.get(id)
                    const { added, gone, sameAs } = matchReadings(
                        data.fromOldApp ? neverReadHere(historyToWrite, stored, rowInFile, rowHere) : historyToWrite,
                        stored,
                        rowInFile,
                        rowHere
                    )
                    if (movedByFile.size > 0) await db.sourceLinks.bulkDelete([...movedByFile])
                    if (sourceLinksToWrite.length > 0) await db.sourceLinks.bulkPut(sourceLinksToWrite)
                    // A record that lost a value never takes the place of a whole one.
                    const damaged = chaptersToWrite.filter(isDamaged).map(row => row.id)
                    const storedIds = new Set(await db.chapters.where("id").anyOf(damaged).primaryKeys())
                    const wholeChapters = chaptersToWrite.filter(row => !isDamaged(row) || !storedIds.has(row.id))
                    if (wholeChapters.length > 0) await db.chapters.bulkPut(wholeChapters)
                    if (candidateProgress.length > 0 || sameAs.size > 0) {
                        const ids = [...candidateProgress.map(p => p.chapterId), ...sameAs.keys(), ...sameAs.values()]
                        const held = (await db.progress.bulkGet([...new Set(ids)])).flatMap(p => p ?? [])
                        const heldIds = new Map(held.map(p => [p.chapterId, p]))
                        const merged = new Map<string, ReadingProgress>()
                        // What another title of the library read of a chapter stays: see foldRowsOnto.
                        const isTaken = (id: string, p: ReadingProgress) => {
                            const owner = heldIds.get(id)?.mangaId ?? p.mangaId
                            return owner !== p.mangaId && validMangaIds.has(owner)
                        }
                        for (const p of [...held, ...candidateProgress]) {
                            const same = sameAs.get(p.chapterId) ?? p.chapterId
                            const id = isTaken(same, p) ? p.chapterId : same
                            if (!isTaken(id, p)) merged.set(id, fresherProgress(merged.get(id), p))
                        }
                        await db.progress.bulkDelete([...sameAs.keys()].filter(id => !merged.has(id)))
                        await db.progress.bulkPut(
                            [...merged].flatMap(([chapterId, p]) =>
                                p === heldIds.get(chapterId) ? [] : { ...p, chapterId }
                            )
                        )
                    }
                    if (gone.length > 0) await db.historyEvents.bulkDelete(gone.map(reading => reading.id!))
                    if (added.length > 0) await db.historyEvents.bulkAdd(added)
                    if (bookmarksToWrite.length > 0) await db.pageBookmarks.bulkPut(bookmarksToWrite)
                    // The rows of the site a title is not on, now that everything read of them is in.
                    const fromFile = new Set(chaptersToWrite.map(row => row.id))
                    for (const title of mangaToWrite) {
                        const others = unlisted.get(title.id) ?? []
                        const isMoved = movedByFile.has(title.id)
                        if (others.length === 0 && !isMoved) continue
                        const rows = await rowsOfTitle(held.get(title.id) ?? title)
                        const known = new Set(rows.map(row => row.id))
                        const [listed, left] = splitBy(rows, row => !isMoved || fromFile.has(row.id))
                        const old = [...left, ...others.filter(row => !known.has(row.id))]
                        const isLastRead = (row: ChapterRecord) => row.id === title.lastReadChapterId
                        await db.chapters.bulkPut(await foldRowsOnto(title, old, listed, isLastRead))
                    }
                    const readByOthers = [...elsewhere.values()].flat()
                    await keepReadRows(readByOthers.filter(row => notListed.has(rowsInFile.get(row.id)!)))
                    // ARCH TRACK A (experimental): imported source profiles round-trip through backup.
                    // last-write-wins on id (a profile id is stable), same as bookmarks.
                    if (data.archProfiles.length > 0) {
                        const stored = await db.archProfiles.bulkGet(data.archProfiles.map(row => row.id))
                        const toWrite = data.archProfiles.flatMap(
                            (row, i) => incomingArchProfileRow(stored[i], row) ?? []
                        )
                        if (toWrite.length > 0) await db.archProfiles.bulkPut(toWrite)
                    }
                    const followed = new Set<string>(await db.archProfiles.toCollection().primaryKeys())
                    const isFollowed = ({ sourceId }: LibraryManga) =>
                        followed.has(sourceId) || sourceId.startsWith(DETECTED_SOURCE_PREFIX)
                    const withRows = new Set(chaptersToWrite.map(row => row.mangaId))
                    // A restore point brings back the very rows it held.
                    for (const title of before ? [] : mangaToWrite)
                        if (withRows.has(title.id) && isFollowed(title)) await foldVisitsOntoList(title.id)
                    // ARCH TRACK A: version pool merges by the fresher lastSeenAt (the pool is a cache,
                    // so a newer observation always wins); overrides merge by the fresher updatedAt
                    // (user intent, last-writer-wins - same rule the device sync uses).
                    if (data.versions.length > 0) {
                        const existing = await db.versions.bulkGet(data.versions.map(v => v.id))
                        const toWrite = data.versions.filter((v, i) => {
                            const ex = existing[i]
                            return !ex || (!isDamaged(v) && v.lastSeenAt >= ex.lastSeenAt)
                        })
                        if (toWrite.length > 0) await db.versions.bulkPut(toWrite.map(sanitizeVersion))
                    }
                    if (data.workOverrides.length > 0) {
                        const existing = await db.workOverrides.bulkGet(data.workOverrides.map(o => o.id))
                        const toWrite = data.workOverrides.filter((o, i) => {
                            const ex = existing[i]
                            return !ex || (!isDamaged(o) && o.updatedAt >= ex.updatedAt)
                        })
                        if (toWrite.length > 0) await db.workOverrides.bulkPut(toWrite)
                    }
                    if (data.sourcePrefs.length > 0) {
                        const existing = await db.sourcePrefs.bulkGet(data.sourcePrefs.map(p => p.sourceId))
                        const toWrite = data.sourcePrefs.filter((p, i) => {
                            const ex = existing[i]
                            return !ex || (!isDamaged(p) && p.updatedAt >= ex.updatedAt)
                        })
                        if (toWrite.length > 0) await db.sourcePrefs.bulkPut(toWrite)
                    }
                }
            )
    )
    await removed.settled()
    return {
        manga: mangaToWrite.length,
        chapters: chaptersToWrite.length,
        skipped: data.skipped,
        leftOut,
        strays,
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
    const acts: LibraryBackup["acts"] = {}
    for (const row of await db.manga.toArray()) {
        if (row.imported) imported[row.id] = row.imported
        const times = laterOfEach(row.putBack, row.actedAt)
        if (times) acts[row.id] = times
    }
    const id = await db.backups.add({
        createdAt: Date.now(),
        reason,
        envelope,
        imported,
        acts,
        ...(marksAdded ? { marksAdded } : {})
    })
    await pruneBackups()
    return id!
}

// Each envelope is a whole library, so retention reads only keys and never loads one. The id always counts up while
// the clock can be set back, so the id says which are newest and the one just made is always kept. One transaction,
// so a backup added between the two reads cannot be counted in the wrong pool.
async function pruneBackups(): Promise<void> {
    await db.transaction("rw", db.backups, async () => {
        const autoIds = new Set(await db.backups.where("reason").equals("auto").primaryKeys())
        const newestFirst = await db.backups.reverse().primaryKeys()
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

// Newest first by id, as in pruneBackups. Built from the two index cursors alone, so listing never loads an envelope.
export async function listBackups(): Promise<BackupSummary[]> {
    return db.transaction("r", db.backups, async () => {
        const reasons = new Map<number, LibraryBackup["reason"]>()
        await db.backups.orderBy("reason").eachKey((reason, cursor) => {
            reasons.set(cursor.primaryKey as number, reason as LibraryBackup["reason"])
        })
        const summaries: BackupSummary[] = []
        await db.backups.orderBy("createdAt").eachKey((createdAt, cursor) => {
            const id = cursor.primaryKey as number
            summaries.push({ id, createdAt: createdAt as number, reason: reasons.get(id)! })
        })
        return summaries.sort((a, b) => b.id - a.id)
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

// What was read goes along to another site and back by the number of the chapter. Where the list that is back has a
// number more than once (uploads, languages, seasons), the restore point (`before`) tells which chapter of it was read.
// What was read since goes to the one read last before, so a chapter still counts once.
async function returnToReadChapters(
    listed: readonly ChapterRecord[],
    before: { progress: readonly ReadingProgress[]; historyEvents: readonly HistoryEvent[] }
): Promise<void> {
    const byNumber = Map.groupBy(
        listed.filter(row => isNumberedChapter(row.sortKey)),
        row => row.sortKey
    )
    const shared = [...byNumber.values()].filter(rows => rows.length > 1).flat()
    if (shared.length === 0) return
    const numberOf = new Map(shared.map(row => [row.id, row.sortKey]))
    const ids = [...numberOf.keys()]

    const marks = new Map<string, ReadingProgress>()
    const lastOf = new Map<number | undefined, ReadingProgress>()
    for (const mark of before.progress) {
        const number = numberOf.get(mark.chapterId)
        if (number === undefined) continue
        marks.set(mark.chapterId, mark)
        lastOf.set(number, fresherProgress(lastOf.get(number), mark))
    }
    const chapterOf = (id: string) => lastOf.get(numberOf.get(id))?.chapterId ?? id
    const here = (await db.progress.bulkGet(ids)).flatMap(mark => mark ?? [])
    for (const mark of here) {
        const last = lastOf.get(numberOf.get(mark.chapterId))
        if (last && mark.updatedAt <= last.updatedAt && (last.completed || !mark.completed)) continue
        const chapterId = chapterOf(mark.chapterId)
        marks.set(chapterId, { ...fresherProgress(marks.get(chapterId), mark), chapterId })
    }
    // A number without a mark was cleared from the history since.
    const kept = new Set(here.map(mark => numberOf.get(mark.chapterId)))
    await db.progress.bulkDelete(here.map(mark => mark.chapterId))
    await db.progress.bulkPut([...marks.values()].filter(mark => kept.has(numberOf.get(mark.chapterId))))

    const momentOf = ({ chapterId, type, occurredAt }: HistoryEvent) =>
        `${numberOf.get(chapterId)}|${type}|${occurredAt}`
    const readAt = Map.groupBy(
        before.historyEvents.filter(event => numberOf.has(event.chapterId)),
        momentOf
    )
    const events = await db.historyEvents.where("chapterId").anyOf(ids).toArray()
    await db.historyEvents.bulkPut(
        events.map(event => {
            const was = readAt.get(momentOf(event))?.pop()
            return { ...event, chapterId: was?.chapterId ?? chapterOf(event.chapterId) }
        })
    )
}

// The restore point with a title, and the id the title had then, when it is asked for by the one it has now.
async function pointWithTitle(backupId: number, mangaId: string) {
    const backup = await db.backups.get(backupId)
    if (!backup) throw new Error("That restore point is no longer available")
    const inPoint = new Set(backup.envelope.data.manga.map(title => title.id))
    const own = await db.manga.get(mangaId)
    const id = [mangaId, ...(own?.formerIds ?? [])].find(place => inPoint.has(place))
    if (id === undefined) throw new Error("That title was not in the restore point")
    return { envelope: backup.envelope, id, isHere: own !== undefined && id === mangaId }
}

// Brings one title of a restore point back with all it had there, like from a file: it was removed since, or it has
// another id now and gets what it lacks.
export async function importTitleFromBackup(
    backupId: number,
    mangaId: string,
    account?: AccountSide
): Promise<ImportResult> {
    const { envelope, id } = await pointWithTitle(backupId, mangaId)
    const own = ofTitles(envelope.data, new Set([id]))
    return importDatabase({ ...envelope, data: own }, {}, account ? { account } : {})
}

// Puts one title's source back the way a backup had it: the source fields, source link and chapter list. Answers false,
// with nothing done, for a title that is not in the library any more under the id it had then.
// Reading progress, status, rating and every other edit made since stay as they are now. updatedAt is left
// alone, so progress pulled from the account that is newer than the row still applies; sourceRestoredAt
// keeps an older account copy from bringing back the undone source's chapter count.
export async function restoreTitleFromBackup(backupId: number, mangaId: string): Promise<boolean> {
    const { envelope, isHere } = await pointWithTitle(backupId, mangaId)
    if (!isHere) return false
    const data = parseImportData(envelope)
    const manga = data.manga.find(m => m.id === mangaId)
    if (!manga) throw new Error("That title was not in the restore point")
    const link = data.sourceLinks.find(l => l.mangaId === mangaId)
    const chapters = (await chaptersByTitle(data)).lists.get(mangaId) ?? []
    return trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks, db.versions], async () => {
                const now = Date.now()
                const current = await db.manga.get(mangaId)
                if (!current) return false
                // The source being undone stays one of the title's other sources only if it already was one at the
                // restore point; one it was moved to from a search or a pasted address goes with the undo.
                // The row as it stands now is put back, not the restore point's copy, so a newer count or grouping key stays.
                const leftId = current.sourceMangaId ? `${current.sourceId}:${current.sourceMangaId}` : undefined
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
                await replaceList(current, await rowsOfTitle(current), chapters)
                await returnToReadChapters(chapters, data)
                await db.sourceLinks.delete(mangaId)
                if (link) await db.sourceLinks.put({ ...link, updatedAt: now })
                const readBefore = chapters.filter(c => c.id === manga.lastReadChapterId)
                const restored = { ...onSourceOf(manga, current, [...readBefore, ...chapters]), sourceRestoredAt: now }
                restored.formerIds = formerIdsAfterUndo(current, manga)
                if (current.imported) restored.imported = touchedMark(current.imported)
                restored.actedAt = { ...standingTimes(restored, [current]), source: now, manualTracking: now }
                // The undone source counts its own chapters, so a lower latest is a deliberate reset that sync must carry.
                const restoredLatest = restored.latestChapterNumber
                if (
                    current.latestChapterNumber !== undefined &&
                    (restoredLatest === undefined || restoredLatest < current.latestChapterNumber)
                ) {
                    restored.latestResetAt = resetAfter(current.latestResetAt, now)
                }
                await db.manga.put(restored)
                return true
            }),
        [...CHAPTER_STORES, "sourceLinks"]
    )
}

// Undoing an import takes out what it added and nobody touched since. Every other title that is not in the restore
// point, one the import added that was read or changed since and one that came another way, stays with all it holds. Of
// the latter not one that a title of the restore point became under another id: that one comes back under its old id. Of
// the former not one that only took in titles that come back. `takenOut` are those the import added, for the account to
// be told: another device may have read or changed one since, and then it comes back with the next sync.
async function withOtherTitles(
    { envelope }: LibraryBackup,
    point: number,
    held: readonly LibraryManga[]
): Promise<{
    envelope: LibraryBackup["envelope"]
    stayed: number
    takenOut: string[]
    marks: LibraryBackup["imported"]
}> {
    const { data } = envelope
    const inPoint = new Set(data.manga.map(title => title.id))
    const others = held.filter(title => !inPoint.has(title.id))
    const here = new Set(held.map(title => title.id))
    const back = new Map(data.manga.flatMap(title => (here.has(title.id) ? [] : [[title.id, title] as const])))
    const comingBack = new Set([...back.values()].flatMap(nameKeysOf))
    const wasOne = (title: LibraryManga) =>
        nameKeysOf(title).some(key => comingBack.has(key)) ||
        (title.formerIds ?? []).some(place => back.has(place) && isSameWork(title, back.get(place)!))
    const uses = await storedUses()
    const untouched = untouchedImports(others, uses)
    const isAdded = ({ imported }: LibraryManga) => imported !== undefined && imported.point >= point
    const manga = others.filter(title => {
        if (!isAdded(title)) {
            return !wasOne(title)
        }
        return !untouched.has(title.id) || !(title.imported!.from ?? []).every(id => inPoint.has(id))
    })
    const kept = new Set(manga.map(title => title.id))
    const stays = <T extends { mangaId: string }>(list: readonly T[]) => list.filter(row => kept.has(row.mangaId))
    const progress = stays(uses.progress)
    const historyEvents = stays(uses.historyEvents as readonly HistoryEvent[])
    const pageBookmarks = stays(uses.pageBookmarks)
    // Its chapters can also be rows of the series it is on, or of another title there (see chaptersByTitle).
    const series = new Set([...kept, ...manga.map(ownSeriesId).filter(id => !inPoint.has(id))])
    const used = new Set([...progress, ...historyEvents, ...pageBookmarks].map(row => row.chapterId))
    const works = new Set(manga.flatMap(title => [title.id, workKeyOf(title, title.id)]))
    const added = <T extends { id: string }>(inData: readonly T[] | undefined, list: readonly T[]): T[] => {
        const known = new Set(inData?.map(row => row.id))
        return [...(inData ?? []), ...list.filter(row => !known.has(row.id))]
    }
    const sites = new Set(manga.map(title => title.sourceId))
    return {
        stayed: manga.length,
        takenOut: others.filter(title => isAdded(title) && !kept.has(title.id)).map(title => title.id),
        marks: Object.fromEntries(manga.flatMap(({ id, imported }) => (imported ? [[id, imported]] : []))),
        envelope: {
            ...envelope,
            data: {
                ...data,
                manga: [...data.manga, ...manga],
                sourceLinks: [...data.sourceLinks, ...stays(await db.sourceLinks.toArray())],
                chapters: [
                    ...data.chapters,
                    ...(await db.chapters.toArray()).filter(row => series.has(row.mangaId) || used.has(row.id))
                ],
                progress: [...data.progress, ...progress],
                historyEvents: [...data.historyEvents, ...historyEvents],
                pageBookmarks: [...data.pageBookmarks, ...pageBookmarks],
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
                const { createdAt: since, imported, acts } = backup
                const titles = await db.manga.toArray()
                const { envelope, stayed, takenOut, marks } = backup.marksAdded
                    ? await withOtherTitles(backup, id, titles)
                    : { envelope: backup.envelope, stayed: 0, takenOut: [], marks: {} }
                await clearImportableTables()
                const before = { titles, since, imported: { ...imported, ...marks }, acts }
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
                return { ...result, stayed, takenOut }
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
