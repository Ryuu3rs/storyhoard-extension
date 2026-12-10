import { type PageBookmark, trackKeys, db } from "../../database"

export async function toggleBookmark(data: Omit<PageBookmark, "id" | "addedAt">): Promise<boolean> {
    const id = `${data.chapterId}:${data.pageIndex}`
    // One transaction so the get-then-put/delete is atomic: two concurrent toggles (two reader
    // tabs on the same page, a duplicate message) must alternate, not both "add". Also enforce
    // the anti-orphan invariant (mirrors runChapterDownload/saveProgress) - the reader resolves
    // any URL, so a bookmark for a title not in the library would strand a pageBookmarks row no
    // removeManga/cascade can ever reclaim.
    return trackKeys("pageBookmarks", [id], () =>
        db.transaction("rw", db.pageBookmarks, db.manga, async () => {
            const existing = await db.pageBookmarks.get(id)
            if (existing) {
                await db.pageBookmarks.delete(id)
                return false
            }
            if ((await db.manga.get(data.mangaId)) === undefined) return false
            await db.pageBookmarks.put({ ...data, id, addedAt: Date.now() })
            return true
        })
    )
}

export async function bookmarkedPagesForChapter(chapterId: string): Promise<number[]> {
    const records = await db.pageBookmarks.where("chapterId").equals(chapterId).toArray()
    return records.map(r => r.pageIndex)
}

export async function listBookmarks(): Promise<PageBookmark[]> {
    return db.pageBookmarks.orderBy("addedAt").reverse().toArray()
}

export async function removeBookmark(id: string): Promise<void> {
    await trackKeys("pageBookmarks", [id], () => db.pageBookmarks.delete(id))
}
