import Dexie from "dexie"
import type { ReadingProgress } from "@amr/contracts"
import { type HistoryEvent, type LibraryManga, type PageBookmark, type WorkOverride, db } from "../db/database"
import { workKeyOf } from "../work-identity"
import { isAsImported, readerValues } from "./title-fields"

type Uses = {
    progress: readonly ReadingProgress[]
    historyEvents: readonly Omit<HistoryEvent, "id">[]
    pageBookmarks: readonly PageBookmark[]
    workOverrides: readonly WorkOverride[]
}

// Built from Dexie's own promises: also read inside transactions, which an async function here could let commit.
export const storedUses = () =>
    Dexie.Promise.all([
        db.progress.toArray(),
        db.historyEvents.toArray(),
        db.pageBookmarks.toArray(),
        db.workOverrides.toArray()
    ]).then(([progress, historyEvents, pageBookmarks, workOverrides]) => ({
        progress,
        historyEvents,
        pageBookmarks,
        workOverrides
    }))

// When each title was last read, bookmarked or given a site to prefer. That last one goes by the title's work.
export function lastUses(uses: Uses): Map<string, number> {
    const last = new Map<string, number>()
    const used = (key: string, at: number) => last.set(key, Math.max(at, last.get(key) ?? 0))
    for (const { mangaId, updatedAt } of uses.progress) used(mangaId, updatedAt)
    for (const { mangaId, occurredAt } of uses.historyEvents) used(mangaId, occurredAt)
    for (const { mangaId, addedAt } of uses.pageBookmarks) used(mangaId, addedAt)
    for (const { members, updatedAt } of uses.workOverrides) for (const member of members) used(member, updatedAt)
    return last
}

// The titles an import added and nobody touched since.
export function untouchedImports(
    rows: readonly LibraryManga[],
    uses: Uses
): Map<string, NonNullable<LibraryManga["imported"]>> {
    const last = lastUses(uses)
    return new Map(
        rows.filter(isAsImported).flatMap(row => {
            const isUsed = [row.id, workKeyOf(row, row.id)].some(key => (last.get(key) ?? 0) > row.imported!.at)
            return isUsed ? [] : [[row.id, row.imported!] as const]
        })
    )
}

// The mark of an untouched title that another import changed: it is as untouched as before.
export const renewedMark = (
    mark: NonNullable<LibraryManga["imported"]>,
    row: LibraryManga,
    at = Date.now()
): NonNullable<LibraryManga["imported"]> => ({ ...mark, at: Math.max(mark.at, at), as: readerValues(row) })
