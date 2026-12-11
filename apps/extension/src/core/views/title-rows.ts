import { KeyedView, titleKeys } from "./keyed-view"
import { db, type LibraryManga } from "../db/database"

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
