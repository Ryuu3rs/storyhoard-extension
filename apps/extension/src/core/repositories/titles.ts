import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga } from "../../database"
import { CAPTURE_KEEPS, type TitleField } from "./title-fields"

type Fields = Record<string, unknown>

// Writes every field of the group from `from`, removing the ones it does not hold, so no field of the
// group is left behind from the row it is written over.
function setGroup(row: Fields, fields: readonly TitleField[], from: Partial<LibraryManga>): void {
    for (const field of fields) {
        const value = from[field]
        if (value === undefined) delete row[field]
        else row[field] = value
    }
}

function setValue(row: Fields, field: TitleField, value: unknown): void {
    if (value === undefined) delete row[field]
    else row[field] = value
}

export type CaptureInput = {
    manga: MangaRecord
    chapter: ChapterRecord
    sourceLink: SourceLinkRecord
}

// A chapter page of a title was visited. What the site says about the series is taken; every field the
// reader owns, the read position, the status with its stamp, the reset stamps, the account's display
// overrides and the row's own bookkeeping stay as stored. The newest chapter only rises within one source:
// revisiting an earlier chapter never lowers it.
export function captureTitle(existing: LibraryManga | undefined, input: CaptureInput): LibraryManga {
    const { manga, chapter, sourceLink } = input
    const numbered = Number.isFinite(chapter.sortKey)
    const row: Fields = {
        ...existing,
        ...manga,
        sourceId: chapter.sourceId,
        sourceUrl: chapter.url,
        ...(sourceLink.sourceMangaId ? { sourceMangaId: sourceLink.sourceMangaId } : {}),
        mangaUrl: sourceLink.url
    }
    if (!existing) {
        row["latestChapterId"] = chapter.id
        if (numbered) row["latestChapterNumber"] = chapter.sortKey
        return row as LibraryManga
    }

    for (const field of CAPTURE_KEEPS) setValue(row, field, existing[field])
    // rating is part of what a site may give; the stored one stays when the site gives none.
    if (manga.rating) row["rating"] = manga.rating
    row["addedAt"] = Math.min(existing.addedAt, manga.addedAt)

    const stored = existing.latestChapterNumber
    const rises =
        existing.sourceId !== chapter.sourceId || stored === undefined || (numbered && chapter.sortKey >= stored)
    if (rises) {
        setGroup(row, ["latestChapterId", "latestChapterNumber"], {
            latestChapterId: chapter.id,
            ...(numbered ? { latestChapterNumber: chapter.sortKey } : {})
        })
    }

    // A chapter page can leak a "<Series> Chapter N" title past the adapter: a clean stored name stays,
    // and a chapter-shaped stored name is replaced by a clean one.
    if (existing.title && looksLikeChapterTitle(manga.title) && !looksLikeChapterTitle(existing.title)) {
        row["title"] = existing.title
    }
    // A chapter page that only knows the series id offers that id as the title.
    if (existing.title && manga.title === sourceLink.sourceMangaId) {
        row["title"] = existing.title
        row["normalizedTitle"] = existing.normalizedTitle
    }
    // A chapter page rarely knows the series' cover or status, and not knowing is not news.
    if (existing.coverUrl && !manga.coverUrl) row["coverUrl"] = existing.coverUrl
    if (existing.status && existing.status !== "unknown" && manga.status === "unknown") row["status"] = existing.status
    return row as LibraryManga
}

// A title that is really just a chapter label ("<Series> Chapter 129", "Ch. 5", "Episode 12")
// leaked from a chapter page - used to stop such a string overwriting a real series name.
export function looksLikeChapterTitle(title: string | undefined): boolean {
    return typeof title === "string" && /\b(?:chapter|chap|ch|episode|ep)\.?\s*\d+(?:[.-]\d+)?\s*$/i.test(title)
}
