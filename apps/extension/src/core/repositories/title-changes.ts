import type { EntityTable } from "dexie"
import type { ChangeEvent } from "../events"
import type { LibraryManga } from "../../database"
import { changeEventFor, changedFields, trackRowWrites } from "./row-changes"

type TitleTable = EntityTable<LibraryManga, "id">

export const changedTitleFields = changedFields

export function titleChangeEvent(
    before: ReadonlyMap<string, object | undefined>,
    after: ReadonlyMap<string, object | undefined>
): ChangeEvent | null {
    return changeEventFor("manga", before, after)
}

// Runs a write that may change the given title rows and, once it commits, reports the rows that really
// changed with their changed fields (see trackRowWrites).
export function trackTitleWrites<T>(table: TitleTable, ids: Iterable<string>, write: () => Promise<T>): Promise<T> {
    return trackRowWrites([{ table, keys: [...new Set(ids)] }], write)
}

// trackTitleWrites for whole-library writes: compares the whole titles table before and after.
export function trackAllTitleWrites<T>(table: TitleTable, write: () => Promise<T>): Promise<T> {
    return trackRowWrites([{ table, all: true }], write)
}
