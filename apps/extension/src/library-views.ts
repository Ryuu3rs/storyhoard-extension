import { KeyedView, invalidateAllViews, titleKeys } from "./core/views/keyed-view"
import { db, type LibraryManga } from "./database"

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
