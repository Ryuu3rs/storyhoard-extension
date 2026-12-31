import { isNamedByTheWay } from "@amr/source-engine"
import { latestNumberedChapter, type SourceChapter } from "@amr/source-sdk"
import { isVisitRow } from "../../core/chapter-urls"
import { db } from "../../core/db/database"

type Numbered = { sortKey: number }
// `listed`: the title's stored list on this site, empty when it has no more than a few chapters of it.
// `shown`: the chapters its page named when the opened pages showed no list beside them (see namesIn).
export type Reach = { listed: readonly Numbered[]; shown?: string | undefined }

export async function storedList(mangaId: string, sourceId: string): Promise<Numbered[]> {
    const rows = await db.chapters.where("mangaId").equals(mangaId).toArray()
    const listed = rows.filter(row => row.sourceId === sourceId && !isVisitRow(row.id))
    return listed.length > 3 ? listed : []
}

export const namesIn = (chapters: readonly Numbered[]): string => chapters.map(({ sortKey }) => sortKey).join()

const topOf = (chapters: readonly Numbered[]): number => latestNumberedChapter(chapters)?.sortKey ?? -1

// Whether the plain page named only a few chapters by the way and the stored list does not reach them. A short series
// with a gap looks the same, so once opened pages showed no more none is asked for until the names change or a month is over.
export const lacksList = (chapters: SourceChapter[], reach?: Reach): boolean =>
    isNamedByTheWay(chapters) && namesIn(chapters) !== reach?.shown && topOf(chapters) > topOf(reach?.listed ?? []) + 1

// Whether an opened page shows the list that the chapters in `named` are of. One that ends below them does not: then the
// page named a stray number (see withoutStrayNumbers) as its newest chapter, and it stays what the page says.
export const showsList = (chapters: SourceChapter[], named: SourceChapter[]): boolean =>
    chapters.length > named.length && !isNamedByTheWay(chapters) && topOf(chapters) >= topOf(named)

const STRAY_STEP = 2000
const STRAY_TIMES = 10

// The chapters of an opened page without the one number far above the rest, when the rest goes as far as the plain page
// names. A list too short to tell a stray number by itself is judged by that.
export function withoutLoneNumber(chapters: SourceChapter[], named: SourceChapter[]): SourceChapter[] {
    const top = Math.max(...chapters.map(({ sortKey }) => sortKey).filter(Number.isFinite))
    const rest = chapters.filter(({ sortKey }) => sortKey !== top)
    const below = topOf(rest)
    const isStray = top - below >= STRAY_STEP && top >= STRAY_TIMES * below
    return isStray && showsList(rest, named) ? rest : chapters
}
