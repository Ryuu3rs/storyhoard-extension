import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const { trackExternalChapter } = await import("./chapters")

// A chapter read before anything said its number, opened once more when the page does.
const SITE = "reader.example"
const at = (series: string) => ({ sourceMangaId: series, mangaUrl: `https://${SITE}/${series}` })
const open = (series: string, url: string, more: { number?: number; completed?: boolean } = {}) =>
    trackExternalChapter({ url: `https://${SITE}/${url}`, sourceId: SITE, mangaInfo: at(series), ...more })

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
})

it.each([true, false])(
    "moves the place in its title and touches no other title, read on this visit: %s",
    async done => {
        const { mangaId } = await open("tower", "tower/chapter-2")
        await open("tower", "tower/read/xkqa")
        const other = await open("harbor", "harbor/read/xkqa")
        await open("tower", "tower/read/xkqa", { number: 3, completed: done })
        const rows = await db.chapters.where("mangaId").equals(mangaId).toArray()
        expect(rows.map(row => row.sortKey).sort()).toEqual([2, 3])
        expect(await db.manga.get(mangaId)).toMatchObject({
            lastReadChapterNumber: 3,
            lastReadChapterId: rows.find(row => row.sortKey === 3)!.id
        })
        const kept = await db.chapters.where("mangaId").equals(other.mangaId).toArray()
        expect(kept.map(row => row.sortKey)).toEqual([Infinity])
        expect(await db.progress.get(kept[0]!.id)).toMatchObject({ completed: true })
    }
)
