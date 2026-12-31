import type { ReadingProgress } from "@amr/contracts"
import { trackTitles, trackKeys, type HistoryEvent, db } from "../db/database"
import { afterCommit, type RecordChange } from "../events"
import { actedAt } from "./act-times"
import { isStrayAmong, recordRead } from "./titles"
import { isChapterLink } from "../chapter-link"
import { readThrough } from "../chapter-number"
import { isVisitRow } from "../chapter-urls"

// `openedUrl`: the address the reader had open, when the chapter's row may hold another one for it.
export async function saveProgress(progress: ReadingProgress, openedUrl?: string): Promise<void> {
    await trackTitles([progress.mangaId], () =>
        trackKeys("progress", [progress.chapterId], () =>
            afterCommit(record => saveProgressRows(progress, openedUrl, record))
        )
    )
}

// History rows are only ever added here, under a key the store picks, so the add reports itself.
async function addHistoryEvent(event: Omit<HistoryEvent, "id">, record: RecordChange): Promise<void> {
    const id = await db.historyEvents.add(event)
    record({
        table: "historyEvents",
        ids: [String(id)],
        titleIds: [event.mangaId],
        fields: ["id", ...Object.keys(event)]
    })
}

async function saveProgressRows(
    progress: ReadingProgress,
    openedUrl: string | undefined,
    record: RecordChange
): Promise<void> {
    await db.transaction("rw", db.progress, db.manga, db.chapters, db.historyEvents, async () => {
        // Don't write progress/history for a title that isn't in the library: the reader's
        // autosave can fire just after the user removed the title, and db.manga.update on a
        // missing key is a silent no-op, which would leave orphan progress + history rows
        // (inflating stats) with no parent manga. Same anti-resurrection stance as
        // saveReaderResolvedChapter.
        const mangaRecord = await db.manga.get(progress.mangaId)
        if (mangaRecord === undefined) return
        const existing = await db.progress.get(progress.chapterId)
        // completed is a one-way ratchet: once a chapter has been completed, a later
        // report from an earlier page (paging back after finishing, or re-reading from
        // page 1 in a fresh reader session, since the progress reporter is recreated
        // per chapter-load) must not flip it back to false. pageIndex/updatedAt still
        // track the newest report. Mirrors the same regression guard the import path
        // applies to a stale imported completed:false (see importDatabase's progress
        // merge). This also keeps the "completed" historyEvent unique per chapter -
        // without the ratchet, regress-then-recomplete would insert a duplicate event.
        const next = existing?.completed && !progress.completed ? { ...progress, completed: true } : progress
        await db.progress.put(next)
        const chapter = await db.chapters.get(progress.chapterId)
        const rowsOfTitle = () => db.chapters.where("mangaId").equals(progress.mangaId).toArray()
        // A stray number of the site's list is read as any other chapter, and says nothing of how far the title was read.
        const { lastReadChapterNumber: read, latestChapterNumber: latest = Infinity } = mangaRecord
        const isStray =
            chapter !== undefined &&
            Number.isFinite(chapter.sortKey) &&
            chapter.sortKey > latest &&
            !isVisitRow(chapter.id) &&
            isStrayAmong(await rowsOfTitle(), chapter.id, read)
        const reportedNumber =
            chapter && Number.isFinite(chapter.sortKey) && !isStray
                ? await readThrough(
                      { url: openedUrl ?? chapter.url, sortKey: chapter.sortKey },
                      mangaRecord,
                      rowsOfTitle
                  )
                : undefined
        // The furthest-read position only moves forward, and reading clears a paused or dropped status
        // (planning is a "not started" tag the derivation already ignores once a chapter is read).
        await db.manga.update(progress.mangaId, {
            ...recordRead(isStray ? { ...mangaRecord, lastReadChapterNumber: read ?? 0 } : mangaRecord, {
                chapterId: progress.chapterId,
                number: reportedNumber,
                url: isChapterLink(chapter?.url) ? chapter?.url : undefined,
                at: progress.updatedAt
            }),
            ...actedAt(["read"], Math.max(mangaRecord.actedAt?.read ?? 0, progress.updatedAt)),
            updatedAt: progress.updatedAt
        })
        if (!existing) {
            await addHistoryEvent(
                {
                    mangaId: progress.mangaId,
                    chapterId: progress.chapterId,
                    type: "started",
                    occurredAt: progress.updatedAt
                },
                record
            )
        }
        if (next.completed && !existing?.completed) {
            await addHistoryEvent(
                {
                    mangaId: progress.mangaId,
                    chapterId: progress.chapterId,
                    type: "completed",
                    occurredAt: progress.updatedAt
                },
                record
            )
        }
    })
}
