import type { LibraryManga } from "../db/database"

export type TitleField = keyof LibraryManga

// Fields that only make sense together. A write keeps each group whole: all of its fields keep the values
// they had, or all take the values of one side. `clock` is when the group last moved; it only ever goes
// forward, so a merge may keep the later of the two sides' clocks instead of the winning side's.
export type FieldGroup = {
    readonly name: string
    readonly fields: readonly TitleField[]
    readonly clock?: TitleField
}

export const READ_GROUP = {
    name: "read",
    fields: ["lastReadChapterNumber", "lastReadChapterUrl", "lastReadChapterId", "lastReadAt"],
    clock: "lastReadAt"
} as const satisfies FieldGroup

export const LATEST_GROUP = {
    name: "latest",
    fields: ["latestChapterNumber", "latestChapterId", "latestChapterAt"],
    clock: "latestChapterAt"
} as const satisfies FieldGroup

// The stamp is the status's own clock in sync and in AniList status sync, so it travels with the status.
export const STATUS_GROUP = {
    name: "status",
    fields: ["readingStatus", "readingStatusUpdatedAt"]
} as const satisfies FieldGroup

type StatusValues = { readingStatus?: string | null | undefined; readingStatusUpdatedAt?: number | null | undefined }

// A "planning" with no stamp is what opening or importing a title gives it, not a status the reader set: every
// choice is stamped. It loses to any status, or clear, the reader did set.
export const isDefaultStatus = (row: StatusValues): boolean =>
    row.readingStatus === "planning" && !row.readingStatusUpdatedAt

// What the account shows after the server's own title and cover fixes.
export const DISPLAY_OVERRIDES = {
    name: "display",
    fields: ["displayTitle", "displayCoverUrl"]
} as const satisfies FieldGroup

export const FIELD_GROUPS: readonly FieldGroup[] = [READ_GROUP, LATEST_GROUP, STATUS_GROUP, DISPLAY_OVERRIDES]

// When progress or the latest chapter was lowered on purpose. Each is kept on its own and only the later
// one counts, so a merge keeps the later stamp of the two sides.
export const RESET_STAMPS = ["progressResetAt", "latestResetAt"] as const satisfies readonly TitleField[]

type FieldKind =
    | "identity"
    | "source"
    | "read"
    | "latest"
    | "status"
    | "reset"
    | "display"
    | "user"
    | "enrichment"
    | "row-state"

// Every field of a title, assigned once. The `satisfies` makes a new LibraryManga field fail to compile until
// it is placed here.
// - identity: the row's key and clocks (`addedAt` keeps the earliest value, `updatedAt` is the row clock).
// - source: what the site says about the series; a capture overwrites it.
// - user / enrichment: set by the reader or looked up for the title; every write keeps them, a merge fills
//   them from the other copy.
// - row-state: this device's bookkeeping about the row; a capture keeps it, a merge does not carry it over
//   from the other copy.
export const TITLE_FIELD_KIND = {
    id: "identity",
    addedAt: "identity",
    updatedAt: "identity",
    title: "source",
    normalizedTitle: "source",
    coverUrl: "source",
    description: "source",
    authors: "source",
    status: "source",
    sourceId: "source",
    sourceUrl: "source",
    sourceMangaId: "source",
    mangaUrl: "source",
    lastReadChapterNumber: "read",
    lastReadChapterUrl: "read",
    lastReadChapterId: "read",
    lastReadAt: "read",
    latestChapterNumber: "latest",
    latestChapterId: "latest",
    latestChapterAt: "latest",
    readingStatus: "status",
    readingStatusUpdatedAt: "status",
    progressResetAt: "reset",
    latestResetAt: "reset",
    displayTitle: "display",
    displayCoverUrl: "display",
    rating: "user",
    notes: "user",
    categories: "user",
    nsfw: "user",
    manualTracking: "user",
    onHold: "user",
    readingDirection: "user",
    pageFit: "user",
    pageWidthPct: "user",
    noGapContinuous: "user",
    continuousScroll: "user",
    readerTheme: "user",
    anilistId: "enrichment",
    genres: "enrichment",
    metadataUpdatedAt: "enrichment",
    workId: "enrichment",
    altTitles: "enrichment",
    mediaType: "enrichment",
    listBaselinePending: "row-state",
    sourceRestoredAt: "row-state",
    autoAddedAt: "row-state",
    formerIds: "row-state",
    anilistWas: "row-state",
    anilistSetAt: "row-state",
    placedAt: "row-state",
    actedAt: "row-state",
    takenOff: "row-state",
    restoredAt: "row-state",
    imported: "row-state",
    fileNote: "row-state",
    pageName: "row-state",
    latestWas: "row-state",
    chapterNumberingUnreliable: "row-state"
} as const satisfies Record<TitleField, FieldKind>

const fieldsOf = (...kinds: FieldKind[]): TitleField[] =>
    (Object.keys(TITLE_FIELD_KIND) as TitleField[]).filter(field => kinds.includes(TITLE_FIELD_KIND[field]))

export const SOURCE_FIELDS: readonly TitleField[] = fieldsOf("source")

// Fields the reader sets by hand or that were looked up for the title.
export const USER_FIELDS: readonly TitleField[] = fieldsOf("user", "enrichment")

// Fields only the reader sets: their own values and the progress they lowered on purpose.
const READER_SET_FIELDS: readonly TitleField[] = fieldsOf("user", "reset")

// Reader settings where off is a choice for this series over the reader's general setting, not the default.
const OFF_IS_SET: readonly TitleField[] = ["noGapContinuous", "continuousScroll"]

// Whether the reader made this title their own: any value they set, or a status they chose or cleared. A clean-up
// never treats such a title as leftover.
export function hasReaderValues(row: Partial<LibraryManga>): boolean {
    if (row.readingStatus !== undefined && row.readingStatus !== null && !isDefaultStatus(row)) return true
    if ((row.readingStatus === undefined || row.readingStatus === null) && row.readingStatusUpdatedAt) return true
    return READER_SET_FIELDS.some(field => {
        const value: unknown = row[field]
        if (value === false) return OFF_IS_SET.includes(field)
        if (value === undefined || value === null || value === "") return false
        return !Array.isArray(value) || value.length > 0
    })
}

// Fields that change without the reader: found, checked or paired with another.
const NOT_BY_READER: readonly TitleField[] = ["manualTracking", "lastReadChapterId", "lastReadChapterUrl"]
const TOUCHED_FIELDS = [...fieldsOf("read", "status", "user"), "progressResetAt"].filter(
    field => !NOT_BY_READER.includes(field as TitleField)
) as TitleField[]

// What the reader has on a title, to tell later whether they did anything to it since. Not its site, which also changes
// by itself: one the reader picks says so in the mark (see touchedMark).
export const readerValues = (row: Partial<LibraryManga>): string =>
    JSON.stringify(
        TOUCHED_FIELDS.map(field => [field, row[field]] as const).filter(
            ([, value]) =>
                value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && !value.length)
        )
    )

// Whether the reader did nothing to a title since an import added it, as far as the title itself says.
export const isAsImported = (row: Partial<LibraryManga>): boolean => row.imported?.as === readerValues(row)

// The mark of an imported title the reader did something to that its values do not tell. A mark is never taken away: a
// title without one counts as one that came another way, and goes when a title of the same name comes back.
export const touchedMark = (mark: NonNullable<LibraryManga["imported"]>): NonNullable<LibraryManga["imported"]> => ({
    ...mark,
    as: ""
})

// A title an import adds, marked with the restore point made before it. Without one the import cannot be undone.
export const markImported = (row: LibraryManga, point: number | undefined, at = Date.now()): LibraryManga =>
    point === undefined ? row : { ...row, imported: { point, at, as: readerValues(row) } }

// What a chapter capture must keep from the stored row: everything except what the site says about the
// series and the newest chapter, which follows its own rule (it only rises within one source).
export const CAPTURE_KEEPS: readonly TitleField[] = fieldsOf(
    "read",
    "status",
    "reset",
    "display",
    "user",
    "enrichment",
    "row-state"
)

// What a merge of two copies of a title must not lose: a value either copy holds ends up on the result.
export const MERGE_KEEPS: readonly TitleField[] = fieldsOf("status", "reset", "display", "user", "enrichment")
