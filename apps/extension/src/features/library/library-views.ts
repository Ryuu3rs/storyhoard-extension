import { KeyedView, ViewSummary, invalidateAllViews, titleKeys } from "../../core/views/keyed-view"
import { db, type LibraryManga } from "../../core/db/database"
import { isCatalogAdd } from "../titles/find-source"
import { hasNewerChapters, neverRead } from "./reading-status"

// Every library title by id, as stored. The views built from the library share it, so the background reads
// the titles table whole once and afterwards only the titles a change names.
export const titleRows = new KeyedView<LibraryManga>({
    tables: ["manga"],
    keysOf: event => titleKeys(event),
    loadAll: async () => new Map((await db.manga.toArray()).map(row => [row.id, row])),
    load: async ids => {
        const rows = await db.manga.bulkGet([...ids])
        return new Map(rows.flatMap(row => (row ? [[row.id, row] as const] : [])))
    }
})

// The library as one full read, newest change first. A page asks for it when it opens or after a change that
// names no titles, so it is also where every view is read again from scratch: a write no event reported is
// picked up no later than the next page that opens.
export async function listTitles(): Promise<LibraryManga[]> {
    invalidateAllViews()
    return db.manga.orderBy("updatedAt").reverse().toArray()
}

// The titles with these ids, in that order; an id with no title is left out. Reads only those rows.
export async function titlesByIds(ids: readonly string[]): Promise<LibraryManga[]> {
    return (await db.manga.bulkGet([...ids])).filter((row): row is LibraryManga => row !== undefined)
}

// What people see: the account's fixed title and cover where it has them, over what the source gave.
export function withDisplayValues(row: LibraryManga): LibraryManga {
    return {
        ...row,
        title: row.displayTitle ?? row.title,
        ...(row.displayCoverUrl ? { coverUrl: row.displayCoverUrl } : {})
    }
}

export type LibraryOverview = {
    // Titles with new chapters first, then the rest by their newest chapter, as pages show them.
    rows: LibraryManga[]
    unreadCount: number
    // Every source a library title is filed under.
    sourceIds: string[]
}

// The toolbar popup's overview. Catalog adds never read are left out: they are not something to open and read
// next. Built again only when a title changed, from the rows the shared title view already holds.
const overview = new ViewSummary([titleRows], async (): Promise<LibraryOverview> => {
    // The order of the full list (newest change first, the later id first on a tie), which the sort below keeps
    // for titles that tie. A row with no numeric updatedAt is not in that list.
    const listed = [...(await titleRows.read()).values()]
        .filter(row => typeof row.updatedAt === "number")
        .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    const rows = listed
        .filter(m => !(isCatalogAdd(m) && !neverRead(m)))
        .sort(
            (a, b) =>
                Number(hasNewerChapters(b)) - Number(hasNewerChapters(a)) ||
                (b.latestChapterAt ?? b.updatedAt ?? 0) - (a.latestChapterAt ?? a.updatedAt ?? 0)
        )
        .map(withDisplayValues)
    return {
        rows,
        unreadCount: rows.filter(hasNewerChapters).length,
        sourceIds: [...new Set(listed.map(row => row.sourceId))]
    }
})

// Read when the popup opens. Like the app's full list, an open page reads the titles afresh, so a write no event
// reported (a browser test seeding the store from a page) shows; the other views keep what they read from the
// other stores.
export function libraryOverview(): Promise<LibraryOverview> {
    titleRows.invalidate()
    return overview.read()
}
