import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { latestNumberedChapter } from "@amr/source-sdk"
import { type LibraryManga, db, trackTitles } from "../db/database"
import { hasNoSite } from "../work-identity"
import { foldRowsOnto, rowsOfTitle } from "./chapters"
import { resetAfter } from "./act-times"
import { isOnAnotherSite } from "./titles"

type Site = Pick<SourceLinkRecord, "sourceId" | "sourceMangaId">
const DAY = 86_400_000

// The id of a title names the site it was added on, and Change source keeps the id. `page`: the same series page too.
const isWhereAdded = (mangaId: string, { sourceId, sourceMangaId }: Site, page = false): boolean =>
    page && sourceMangaId ? mangaId === `${sourceId}:manga:${sourceMangaId}` : mangaId.startsWith(`${sourceId}:manga:`)

// The times of a link say when the reader moved the title to its site. Adding a title and converting an old export
// stamp both with one moment, and so did every visit up to version 0.35.3. Changing the source keeps the add time.
const isWrittenOnce = ({ addedAt, updatedAt }: SourceLinkRecord): boolean => Math.abs(updatedAt - addedAt) < 1000

// When the reader moved the title to where its link has it: never, when that is where it was added.
const movedAt = (link: SourceLinkRecord | undefined, page: boolean): number =>
    !link || (isWhereAdded(link.mangaId, link, page) && isWrittenOnce(link)) ? 0 : link.updatedAt

// A link given another address of its site now. The address is newer than the one before, but the reader did not move
// the title by it.
export const atNewAddress = (link: SourceLinkRecord, now = Date.now()): SourceLinkRecord => ({
    ...link,
    addedAt: isWrittenOnce(link) ? now : link.addedAt,
    updatedAt: now
})

// The link a visit leaves. Reading on where the title is already moves it nowhere, so the times stay.
export function linkAfterVisit(link: SourceLinkRecord | undefined, visit: SourceLinkRecord): SourceLinkRecord {
    if (link?.sourceId !== visit.sourceId) return visit
    const seen = { ...visit, addedAt: link.addedAt, updatedAt: link.updatedAt }
    return link.sourceMangaId && link.sourceMangaId !== visit.sourceMangaId ? atNewAddress(seen) : seen
}

// The link a row's own address implies. Without a link a title is never checked for updates. It is no choice of the
// reader made now, so it takes its time from the row.
export function impliedSourceLink(row: LibraryManga): SourceLinkRecord | undefined {
    const url = row.mangaUrl
    if (!url || !/^https?:\/\//i.test(url)) return undefined
    return {
        mangaId: row.id,
        sourceId: row.sourceId,
        url,
        ...(row.sourceMangaId ? { sourceMangaId: row.sourceMangaId } : {}),
        ...(row.title.trim() ? { title: row.title.trim() } : {}),
        addedAt: row.addedAt,
        updatedAt: isWhereAdded(row.id, row) ? row.addedAt : row.updatedAt
    }
}

// Whether the reader moved the title to where the copy in a file has it after it came to where the library has it. A
// time far ahead comes from a wrong clock and cannot be compared: it would win again each time the copy is taken. A copy
// that had another id then, `oldId`, is from before the title got the one it has, by a move or where it was.
export function isLaterMove(
    here: LibraryManga,
    link: SourceLinkRecord | undefined,
    inFile: LibraryManga,
    fileLink: SourceLinkRecord | undefined,
    oldId = inFile.id
): boolean {
    if (hasNoSite(inFile) || fileLink?.sourceId !== inFile.sourceId) return false
    const page = here.sourceId === inFile.sourceId
    const own = link ?? impliedSourceLink(here)
    const isRenamed = oldId !== here.id
    const cameAt = Math.max((isRenamed ? own?.updatedAt : movedAt(own, page)) ?? 0, here.sourceRestoredAt ?? 0)
    const theirs = movedAt({ ...fileLink, mangaId: oldId }, page)
    return theirs > cameAt && (cameAt === 0 || theirs < Date.now() + DAY)
}

// A link from a file as the library keeps it. With a time far ahead no later move could win over it here, so the move
// counts as made now.
export function linkToKeep(link: SourceLinkRecord, now = Date.now()): SourceLinkRecord {
    if (link.updatedAt < now + DAY) return link
    return { ...link, addedAt: isWrittenOnce(link) ? now : Math.min(link.addedAt, now - 1000), updatedAt: now }
}

// The fields a source change writes (library:switch). Undoing one puts back only these.
const SOURCE_FIELDS = [
    "sourceId",
    "sourceUrl",
    "sourceMangaId",
    "mangaUrl",
    "latestChapterId",
    "latestChapterNumber",
    "latestChapterAt",
    "latestWas",
    "manualTracking",
    "chapterNumberingUnreliable"
] as const satisfies ReadonlyArray<keyof LibraryManga>

// The read chapter's id belongs to the source it was read on. After the old chapter list is back, it
// points at that list's chapter of the same number, or is dropped and the number alone carries progress.
function restoredReadChapterId(current: LibraryManga, chapters: readonly ChapterRecord[]): string | undefined {
    if (current.lastReadChapterId && chapters.some(c => c.id === current.lastReadChapterId)) {
        return current.lastReadChapterId
    }
    const number = current.lastReadChapterNumber
    if (number === undefined) return undefined
    return chapters.find(c => c.sortKey === number)?.id
}

// The title on the site `from` names, with everything else of `current` kept. `chapters` is that site's list.
export function onSourceOf(
    from: { readonly [F in keyof LibraryManga]?: LibraryManga[F] | undefined },
    current: LibraryManga,
    chapters: readonly ChapterRecord[]
): LibraryManga {
    const row: Record<string, unknown> = { ...current }
    for (const field of SOURCE_FIELDS) {
        if (from[field] === undefined) delete row[field]
        else row[field] = from[field]
    }
    const readChapterId =
        current.lastReadChapterId === from.lastReadChapterId
            ? from.lastReadChapterId
            : restoredReadChapterId(current, chapters)
    if (readChapterId) row["lastReadChapterId"] = readChapterId
    else delete row["lastReadChapterId"]
    return row as LibraryManga
}

// Version 0.35.3 took the link and the chapters of a title from an imported file while the row kept its site, so the
// two can name different sites. The row is right when the file was from before a change of source, the link when the
// change was in the file: the side that is no longer where the title was added is the one that was moved. Undefined
// when nothing tells: such a title stays as it is, and its checks go on following the link.
function siteOfMixed(title: LibraryManga, link: SourceLinkRecord): SourceLinkRecord | undefined {
    if (hasNoSite(title) || !isOnAnotherSite(title, link)) return undefined
    const byRow = (title.sourceRestoredAt ?? 0) >= link.updatedAt
    if (byRow || isWhereAdded(title.id, link)) {
        return byRow || isWrittenOnce(link) ? impliedSourceLink(title) : undefined
    }
    return isWhereAdded(title.id, title) ? link : undefined
}

// A copy of a title with its row and link on one site, the right one of the two when they name different ones.
// `rows` are its chapters, of both sites. Undefined when there is nothing to put right.
export function settledCopy(
    title: LibraryManga,
    link: SourceLinkRecord | undefined,
    rows: readonly ChapterRecord[]
): { title: LibraryManga; link: SourceLinkRecord } | undefined {
    const right = link && siteOfMixed(title, link)
    if (!right) return undefined
    const { sourceId, sourceMangaId, url } = right
    const at = { ...title, sourceId, sourceMangaId, mangaUrl: url } as LibraryManga
    const listed = rows.filter(row => !isOnAnotherSite(at, row))
    const latest = latestNumberedChapter(listed, title.lastReadChapterNumber)
    const stays = sourceId === title.sourceId
    const from = {
        ...at,
        ...(stays ? {} : { manualTracking: undefined, chapterNumberingUnreliable: undefined }),
        ...(stays && (!latest || listed.some(row => row.id === title.latestChapterId))
            ? {}
            : {
                  sourceUrl: latest?.url ?? url,
                  latestChapterId: latest?.id,
                  latestChapterNumber: latest?.sortKey ?? title.latestChapterNumber,
                  latestWas: undefined
              }),
        lastReadChapterId: undefined
    }
    return { title: onSourceOf(from, title, listed), link: right }
}

// Puts a library title whose row and link name two sites on the right one, and returns the link it has then. The
// chapters of the other site go; what was read of them moves along. sourceRestoredAt does what it does for an undone
// source change: the account hears of the address and an older copy of it does not bring the other count back. The
// reader moved the title when the link says so and not now, so a move made since on another device is the later one. Must
// run inside a transaction over CHAPTER_TABLES and sourceLinks.
export async function settleSite(title: LibraryManga, link: SourceLinkRecord): Promise<SourceLinkRecord> {
    if (link.sourceId === title.sourceId) return link
    const { sourceId, sourceMangaId = title.sourceMangaId } = link
    const onLink = { ...title, sourceId, ...(sourceMangaId ? { sourceMangaId } : {}) }
    const found = [...(await rowsOfTitle(title)), ...(await rowsOfTitle(onLink))]
    const rows = [...new Map(found.map(chapter => [chapter.id, chapter])).values()]
    const settled = settledCopy(title, link, rows)
    if (!settled) return link
    const now = Date.now()
    const sourceRestoredAt = Math.min(now, Math.max(title.sourceRestoredAt ?? 0, settled.link.updatedAt))
    const lowers = (settled.title.latestChapterNumber ?? 0) < (title.latestChapterNumber ?? 0)
    const row = {
        ...settled.title,
        sourceRestoredAt,
        ...(lowers ? { latestResetAt: resetAfter(title.latestResetAt, now) } : {})
    }
    const isOld = (chapter: ChapterRecord) => isOnAnotherSite(row, chapter)
    await trackTitles(
        [row.id],
        async () => {
            await db.manga.put(row)
            await db.sourceLinks.put(settled.link)
            await foldRowsOnto(
                row,
                rows.filter(isOld),
                rows.filter(chapter => !isOld(chapter))
            )
        },
        ["sourceLinks"]
    )
    return settled.link
}
