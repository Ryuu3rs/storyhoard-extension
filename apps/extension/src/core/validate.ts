// Validation schema for the import/export envelope as the extension actually
// stores it. This mirrors the runtime Dexie shape (LibraryManga + historyEvents +
// pageBookmarks), which is leaner than the aspirational contracts ImportExportEnvelope
// (no preferences/sourceHealth tables here). Built from the contract record schemas
// so record-level rules stay shared.
import {
    chapterRecordSchema,
    idSchema,
    mangaRecordSchema,
    readingProgressSchema,
    sourceLinkRecordSchema
} from "@amr/contracts"
import { UNNUMBERED_SORT_KEY } from "@amr/source-sdk"
import { z } from "zod"

export const libraryMangaSchema = mangaRecordSchema
    .extend({
        sourceId: idSchema,
        sourceUrl: z.string(),
        sourceMangaId: z.string().trim().min(1).optional(),
        mangaUrl: z.string().optional(),
        latestChapterId: z.string().optional(),
        lastReadChapterId: z.string().optional(),
        latestChapterNumber: z.number().finite().optional(),
        lastReadChapterNumber: z.number().finite().optional(),
        lastReadChapterUrl: z.string().optional(),
        latestChapterAt: z.number().int().nonnegative().optional(),
        lastReadAt: z.number().int().nonnegative().optional(),
        manualTracking: z.boolean().optional(),
        categories: z.array(z.string().trim().min(1)).optional(),
        nsfw: z.boolean().optional(),
        notes: z.string().optional(),
        genres: z.array(z.string().trim().min(1)).optional(),
        anilistId: z.number().int().positive().optional(),
        anilistWas: z.array(z.number().int().positive()).max(20).optional(),
        anilistSetAt: z.number().int().nonnegative().optional(),
        metadataUpdatedAt: z.number().int().nonnegative().optional(),
        noGapContinuous: z.boolean().optional(),
        onHold: z.boolean().optional(),
        readingStatus: z.enum(["paused", "dropped", "planning"]).optional(),
        readingStatusUpdatedAt: z.number().int().nonnegative().optional(),
        progressResetAt: z.number().int().nonnegative().optional(),
        latestResetAt: z.number().int().nonnegative().optional(),
        displayTitle: z.string().optional(),
        displayCoverUrl: z.string().optional(),
        readingDirection: z.enum(["ltr", "rtl", "vertical"]).optional(),
        pageFit: z.enum(["width", "height", "contain", "original", "actual"]).optional(),
        pageWidthPct: z.number().min(30).max(100).optional(),
        continuousScroll: z.boolean().optional(),
        readerTheme: z.enum(["auto", "light", "dark"]).optional(),
        // Set by library:switch when moving to a source whose chapter numbering can't be
        // assumed comparable to the previous source's (e.g. MangaHub's internal sequential
        // slug numbering vs. another site's true chapter numbers). See LibraryManga in
        // database.ts.
        chapterNumberingUnreliable: z.boolean().optional(),
        // The first list this title gets is its baseline, not new chapters. See LibraryManga in database.ts.
        listBaselinePending: z.boolean().optional(),
        sourceRestoredAt: z.number().int().nonnegative().optional(),
        autoAddedAt: z.number().int().nonnegative().optional(),
        formerIds: z
            .array(
                z
                    .string()
                    .regex(/^.+?:manga:./)
                    .max(1000)
            )
            .max(20)
            .optional(),
        placedAt: z.number().int().nonnegative().optional(),
        restoredAt: z.number().int().nonnegative().optional(),
        actedAt: z.record(z.string(), z.number().int().nonnegative()).optional(),
        takenOff: z.record(z.string(), z.number()).optional(),
        pageName: z.string().optional(),
        latestWas: z
            .strictObject({
                id: z.string().optional(),
                number: z.number().optional(),
                low: z.number().optional(),
                left: z.number().optional(),
                given: z.literal(true).optional(),
                at: z.number().optional()
            })
            .optional(),
        imported: z
            .object({ point: z.number(), at: z.number(), as: z.string(), from: z.array(z.string()).optional() })
            .optional(),
        fileNote: z.string().optional(),
        workId: z.string().trim().min(1).optional(),
        altTitles: z.array(z.string().trim().min(1)).optional(),
        mediaType: z.enum(["manga", "manhwa", "manhua", "webtoon", "novel", "book"]).optional()
    })
    // mangaRecordSchema is .strict(), so the extend inherits strict mode: an unrecognized key
    // rejected the WHOLE manga record on import, and the import path then cascade-drops that
    // title's chapters/progress/history/bookmarks. LibraryManga carries 24 non-indexed fields
    // whose only tie to this schema is manual - the next field added to the runtime type but
    // not mirrored here would silently vaporize every affected title on restore. Passthrough
    // keeps unknown keys instead of rejecting, so a forward/backward field mismatch preserves
    // the row (and even round-trips the stray field) rather than destroying data.
    .passthrough()

// Every real chapter-write path stores `SourceChapter` (packages/source-sdk), which is
// `ChapterRecord & { sourceChapterId: string; language: string }` - a superset of the
// bare, `.strict()` contract schema. Importing real library data through the raw
// `chapterRecordSchema` therefore rejected virtually every chapter on the extra
// `sourceChapterId` field. Mirrors the `libraryMangaSchema` pattern above: extend the
// contract schema at the import/export boundary instead of loosening the contract
// schema itself (which other, stricter consumers rely on).
export const importChapterSchema = chapterRecordSchema.extend({
    sourceChapterId: z.string().optional(),
    // An unnumbered chapter stores sortKey = UNNUMBERED_SORT_KEY
    // (Number.POSITIVE_INFINITY) at runtime. IndexedDB keeps that, but a backup
    // file is JSON, and JSON.stringify turns Infinity into null. The bare contract
    // schema's `sortKey: z.number().finite()` would then reject the whole chapter on
    // restore - cascade-skipping its progress and page bookmarks too. Round-trip it
    // at the import boundary only (the runtime write schema intentionally still
    // allows Infinity): accept null and any non-finite value and map it back to the
    // sentinel. A restore point is no JSON and still holds Infinity, which z.number()
    // refuses. A genuine finite sortKey passes through unchanged.
    sortKey: z
        .custom<number | null>(value => value === null || typeof value === "number", "Expected a number")
        .transform(value => (value === null || !Number.isFinite(value) ? UNNUMBERED_SORT_KEY : value))
})

export const historyEventSchema = z.object({
    id: z.number().int().nonnegative().optional(),
    mangaId: z.string().trim().min(1),
    chapterId: z.string().trim().min(1),
    type: z.enum(["started", "completed"]),
    occurredAt: z.number().int().nonnegative()
})

// Matches database.ts's PageBookmark Dexie record. Previously not exported/imported
// at all - db.pageBookmarks was silently excluded from export/import, and
// clearLibrary() wipes it, so an export -> fresh install -> import cycle used to
// permanently destroy bookmarks with no way to recover them.
export const pageBookmarkSchema = z.object({
    id: z.string().trim().min(1),
    mangaId: z.string().trim().min(1),
    chapterId: z.string().trim().min(1),
    pageIndex: z.number().int().nonnegative(),
    mangaTitle: z.string(),
    chapterTitle: z.string(),
    chapterUrl: z.string(),
    addedAt: z.number().int().nonnegative()
})

// ARCH TRACK A (experimental): an imported source profile record. `profile` is opaque here
// (re-validated against the engine schema on re-register), so this is intentionally lenient.
export const archProfileSchema = z
    .object({
        id: z.string().trim().min(1),
        profile: z.unknown(),
        importedAt: z.number().int().nonnegative().optional()
    })
    .passthrough()

export type RecordSchema<T> = z.ZodType<T> & { readonly shape: Readonly<Record<string, z.ZodType>> }

export type ReadRecord<T> = { row: unknown; leftOut: number; result: z.ZodSafeParseResult<T> }

export const isBlank = (value: unknown): boolean =>
    value === undefined || value === null || (typeof value === "string" && value.trim() === "")

// Reads one record. What cannot be read and is not required is left out alone, so it never costs the record: an item
// of a list, an optional field, or a field this version does not know. A record whose required values cannot be read
// is refused. `leftOut` counts what was lost, so a value that held nothing is not in it.
export function readRecord<T>(schema: RecordSchema<T>, raw: unknown): ReadRecord<T> {
    const result = schema.safeParse(raw)
    if (result.success || !raw || typeof raw !== "object" || Array.isArray(raw)) return { row: raw, leftOut: 0, result }
    const bad = new Map<string, Set<unknown>>()
    for (const issue of result.error.issues) {
        const [field, item] = issue.path
        for (const name of issue.code === "unrecognized_keys" && field === undefined ? issue.keys : [String(field)]) {
            bad.set(name, (bad.get(name) ?? new Set()).add(item))
        }
    }
    const row: Record<string, unknown> = { ...raw }
    let leftOut = 0
    for (const [field, items] of bad) {
        const list = items.has(undefined) || !Array.isArray(row[field]) ? undefined : row[field]
        const kept = list?.filter((_, at) => !items.has(at))
        leftOut += (list?.filter((_, at) => items.has(at)) ?? [row[field]]).filter(value => !isBlank(value)).length
        const known = Object.hasOwn(schema.shape, field) ? schema.shape[field] : undefined
        const unset = known?.safeParse(undefined)
        if (kept && (kept.length > 0 || unset?.success === false)) row[field] = kept
        else if (unset?.success && unset.data !== undefined) row[field] = unset.data
        else if (unset?.success !== false) delete row[field]
    }
    return { row, leftOut, result: schema.safeParse(row) }
}

// Envelope is intentionally non-strict on the data object so a future export with
// extra tables still imports (unknown keys are dropped, known tables validated).
// Accepts both strict v1 format and legacy loose format for backward compatibility.
//
// NOTE: this schema validates a *whole array* per table in one shot - if any single
// record in `data.chapters` (etc.) fails, the whole array (and therefore the whole
// envelope) fails to parse. That's intentional for these "is this a well-formed
// envelope shape" tests, but the real import path (core/repositories/backups.ts's parseImportData)
// does NOT use this schema to decide what to write: it validates records one at a
// time via the per-record schemas above so a single malformed record is skipped and
// reported instead of aborting the entire import. See envelopeStructureSchema below
// for the lenient structural check that path uses instead.
export const exportEnvelopeSchema = z
    .object({
        format: z.literal("all-mangas-reader"),
        version: z.literal(1),
        exportedAt: z.number().int().nonnegative().optional(),
        data: z.object({
            manga: z.array(libraryMangaSchema).optional(),
            sourceLinks: z.array(sourceLinkRecordSchema).optional(),
            chapters: z.array(importChapterSchema).optional(),
            progress: z.array(readingProgressSchema).optional(),
            historyEvents: z.array(historyEventSchema).optional(),
            pageBookmarks: z.array(pageBookmarkSchema).optional(),
            archProfiles: z.array(archProfileSchema).optional()
        })
    })
    .passthrough()
    .transform(envelope => ({
        ...envelope,
        data: {
            manga: envelope.data.manga ?? [],
            sourceLinks: envelope.data.sourceLinks ?? [],
            chapters: envelope.data.chapters ?? [],
            progress: envelope.data.progress ?? [],
            historyEvents: envelope.data.historyEvents ?? [],
            pageBookmarks: envelope.data.pageBookmarks ?? [],
            archProfiles: envelope.data.archProfiles ?? []
        }
    }))

export type ExportEnvelope = z.infer<typeof exportEnvelopeSchema>

// Lenient structural check used by the real import path (core/repositories/backups.ts's
// parseImportData): only confirms this is genuinely an AMR envelope (right format
// marker, right version, `data` is an object) and hard-fails on anything else - a
// JSON file from some other tool, or a future version this build doesn't understand.
// It deliberately does NOT validate the shape of the arrays inside `data`; that is
// done per-record so one bad row never takes down the whole import (see Bug 3 in the
// batch notes: "make it a weak link no more").
export const envelopeStructureSchema = z
    .object({
        format: z.literal("all-mangas-reader"),
        version: z.literal(1),
        exportedAt: z.number().int().nonnegative().optional(),
        data: z.object({}).passthrough()
    })
    .passthrough()
