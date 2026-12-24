import { sendRuntimeMessage } from "../../runtime"
import type { LibraryManga } from "../../core/db/database"

// Marks a title read up to the latest chapter the page shows. The background only ever moves the reading position
// forward; the fields to show are returned when it did, nothing when the title was already read past that chapter.
export async function catchUp(manga: LibraryManga): Promise<Partial<LibraryManga> | undefined> {
    const { id, latestChapterNumber, latestChapterId } = manga
    if (latestChapterNumber === undefined) return
    const read = {
        lastReadChapterNumber: latestChapterNumber,
        ...(latestChapterId ? { lastReadChapterId: latestChapterId } : {})
    }
    if (await sendRuntimeMessage<boolean>({ type: "library:numbers", mangaId: id, ...read, forwardOnly: true }))
        return read
}
