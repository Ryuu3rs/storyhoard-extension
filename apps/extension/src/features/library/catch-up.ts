import { sendRuntimeMessage } from "../../runtime"
import type { LibraryManga } from "../../core/db/database"

// Marks a title read up to the latest chapter the page shows. The background only ever moves the reading position
// forward, and brings a paused or dropped title back to reading. The fields to show are returned: none of them when only
// the status changed (the change notice brings that), and undefined when nothing did.
export async function catchUp(manga: LibraryManga): Promise<Partial<LibraryManga> | undefined> {
    const { id, latestChapterNumber, latestChapterId } = manga
    if (latestChapterNumber === undefined) return
    const read = {
        lastReadChapterNumber: latestChapterNumber,
        ...(latestChapterId ? { lastReadChapterId: latestChapterId } : {})
    }
    const request = { type: "library:numbers", mangaId: id, ...read, forwardOnly: true } as const
    const taken = await sendRuntimeMessage<boolean | "status">(request)
    if (taken) return taken === true ? read : {}
}
