import type { ChangeBatch, ChangeTable } from "../core/events"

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

// Past this many titles in one batch, one full read is cheaper than asking for each row.
export const ROW_PATCH_LIMIT = 200

// Which library rows a batch changed: none, the titles it names, or any of them. A row holds only title fields,
// so a change to any other store leaves every row as it was.
export function changedRows(batch: ChangeBatch | undefined): "none" | "all" | readonly string[] {
    if (!batch) return "all"
    const titles = batch.find(event => event.table === "manga")
    if (!titles || backgroundOnly(titles.fields)) return "none"
    if (!titles.ids || titles.ids.length > ROW_PATCH_LIMIT) return "all"
    return titles.ids
}

// Which of the titles open on a page a batch touched, through these stores. A change that names no titles may
// touch any of them.
export function touchedTitles(
    batch: ChangeBatch,
    tables: readonly ChangeTable[],
    open: ReadonlySet<string>
): readonly string[] {
    const named = new Set<string>()
    for (const event of batch) {
        if (!tables.includes(event.table)) continue
        const ids = event.table === "manga" ? event.ids : event.titleIds
        if (!ids) return [...open]
        for (const id of ids) named.add(id)
    }
    return [...open].filter(id => named.has(id))
}

// Whether a batch changed the chapter list of the reader's title. A change that names no titles may touch any.
export function wakesReaderChapters(batch: ChangeBatch, mangaId: string): boolean {
    return batch.some(event => event.table === "chapters" && (!event.titleIds || event.titleIds.includes(mangaId)))
}
