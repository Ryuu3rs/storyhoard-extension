import type { ChangeBatch, ChangeTable } from "./core/events"

// How long a page waits after the last change in a burst before it refreshes once.
export const PAGE_DEBOUNCE_MS = 250

// The stores the library page shows. It hears settings through storage and site sessions on their own.
export const LIBRARY_TABLES: readonly ChangeTable[] = [
    "manga",
    "sourceLinks",
    "workOverrides",
    "downloads",
    "chapters",
    "progress",
    "pageBookmarks",
    "historyEvents",
    "covers"
]

// Title fields only the background reads. A change to nothing else leaves the library page as it was.
const BACKGROUND_ONLY_TITLE_FIELDS: ReadonlySet<string> = new Set(["listBaselinePending"])

function backgroundOnly(fields: readonly string[] | undefined): boolean {
    return fields !== undefined && fields.every(field => BACKGROUND_ONLY_TITLE_FIELDS.has(field))
}

// Whether a batch changed anything the library page shows.
export function wakesLibrary(batch: ChangeBatch): boolean {
    return batch.some(
        event => LIBRARY_TABLES.includes(event.table) && !(event.table === "manga" && backgroundOnly(event.fields))
    )
}

// Whether a batch changed the chapter list of the reader's title. A change that names no titles may touch any.
export function wakesReaderChapters(batch: ChangeBatch, mangaId: string): boolean {
    return batch.some(event => event.table === "chapters" && (!event.titleIds || event.titleIds.includes(mangaId)))
}
