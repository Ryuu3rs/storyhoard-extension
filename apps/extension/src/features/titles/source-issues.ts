import type { LibraryManga } from "../../core/db/database"
import { isCatalogAdd } from "./find-source"

type IssueRow = Pick<LibraryManga, "id" | "sourceId" | "manualTracking" | "lastReadChapterId" | "lastReadChapterNumber">

// Whether the Data page's "needs a live source" list shows this title: tracked by hand under a hostname-style
// source (an import whose site could not be matched, or a catalog add). Adapter ids like "madara" hold no dot, so
// a title the user marked manual stays out. So does a catalog title logged as already read: it needs no source,
// and one can be added from the library to read it again.
export function needsLiveSource(manga: IssueRow): boolean {
    const read = manga.lastReadChapterId !== undefined || manga.lastReadChapterNumber !== undefined
    return Boolean(manga.manualTracking) && manga.sourceId.includes(".") && !(isCatalogAdd(manga) && read)
}

// The same, asked of the row as it is now. The list on screen can be older than a source the background just
// found, and removing or searching by it would take that title away from the user or move it off that source.
export async function stillNeedsLiveSource(
    mangaId: string,
    readRows: (ids: string[]) => Promise<IssueRow[]>
): Promise<boolean> {
    const row = (await readRows([mangaId])).find(manga => manga.id === mangaId)
    return row !== undefined && needsLiveSource(row)
}
