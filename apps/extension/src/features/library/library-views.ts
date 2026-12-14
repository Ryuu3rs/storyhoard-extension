import { ViewSummary, invalidateAllViews } from "../../core/views/keyed-view"
import { titleRows } from "../../core/views/title-rows"
import { db, type LibraryManga } from "../../core/db/database"
import { isCatalogAdd } from "../titles"
import { effectiveReadingStatus, hasNewerChapters, neverRead, wantsUpdates } from "./reading-status"
import { getSettings } from "../../settings"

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
    // How many rows, from the first, have new chapters to point out (see wantsUpdates).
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
    const { autoPauseDays } = await getSettings()
    const now = Date.now()
    const isNew = new Set(
        listed.filter(m => hasNewerChapters(m) && wantsUpdates(effectiveReadingStatus(m, { autoPauseDays, now })))
    )
    const rows = listed
        .filter(m => !(isCatalogAdd(m) && !neverRead(m)))
        .sort(
            (a, b) =>
                Number(isNew.has(b)) - Number(isNew.has(a)) ||
                (b.latestChapterAt ?? b.updatedAt ?? 0) - (a.latestChapterAt ?? a.updatedAt ?? 0)
        )
    return {
        rows: rows.map(withDisplayValues),
        unreadCount: rows.filter(m => isNew.has(m)).length,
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
