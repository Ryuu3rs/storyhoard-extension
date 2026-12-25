import { type ChapterDownload, trackKeys, db } from "../db/database"

export async function saveDownload(d: ChapterDownload): Promise<void> {
    await trackKeys("downloads", [d.chapterId], () => db.downloads.put(d))
}

export async function getDownload(chapterId: string): Promise<ChapterDownload | undefined> {
    return db.downloads.get(chapterId)
}

export async function removeDownload(chapterId: string): Promise<void> {
    await trackKeys("downloads", [chapterId], () => db.downloads.delete(chapterId))
}
