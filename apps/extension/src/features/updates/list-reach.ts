import { isNamedByTheWay } from "@amr/source-engine"
import { latestNumberedChapter, type SourceChapter } from "@amr/source-sdk"
import { isVisitRow } from "../../core/chapter-urls"
import { db } from "../../core/db/database"

// How far a title's list on this site is stored, or -1 when it has no more than a few chapters of it.
export async function listedTo(mangaId: string, sourceId: string): Promise<number> {
    const rows = await db.chapters.where("mangaId").equals(mangaId).toArray()
    const listed = rows.filter(row => row.sourceId === sourceId && !isVisitRow(row.id))
    return listed.length > 3 ? (latestNumberedChapter(listed)?.sortKey ?? -1) : -1
}

// Whether the plain page named only a few chapters by the way and the stored list does not reach them.
export const lacksList = (chapters: SourceChapter[], storedTo: number): boolean =>
    isNamedByTheWay(chapters) && (latestNumberedChapter(chapters)?.sortKey ?? -1) > storedTo + 1
