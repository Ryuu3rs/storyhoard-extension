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

export async function listDownloads(): Promise<
    Array<{ chapterId: string; mangaId: string; pageCount: number; downloadedAt: number }>
> {
    const all = await db.downloads.orderBy("downloadedAt").reverse().toArray()
    return all.map(({ chapterId, mangaId, pageCount, downloadedAt }) => ({
        chapterId,
        mangaId,
        pageCount,
        downloadedAt
    }))
}

export async function downloadsCount(): Promise<number> {
    return db.downloads.count()
}
