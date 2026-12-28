import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { db } from "../../core/db/database"
import { detectedPageIn } from "./detected-site"

// A title of the same site in another language takes a chapter only when nothing else in the library is its series.
const SITE = "https://reader.example"
type Held = { id: string; address: string; sourceId: string; formerIds?: string[] }

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
})

const hold = ({ id, address, sourceId, formerIds }: Held) =>
    db.manga.put({
        ...{ id, title: id, normalizedTitle: id, authors: [], status: "unknown", addedAt: 1, updatedAt: 1 },
        ...{ sourceId, sourceMangaId: address.split("/").at(-1)!, sourceUrl: address, mangaUrl: address },
        ...(formerIds ? { formerIds } : {}),
        lastReadChapterNumber: 3
    })
async function read(path: string): Promise<string> {
    const url = SITE + path
    const { sourceId, sourceMangaId, mangaUrl } = (await detectedPageIn({ url }))!
    return (await trackExternalChapter({ url, sourceId, mangaInfo: { sourceMangaId, mangaUrl } })).mangaId
}

const GERMAN: Held = { id: "reader.example:manga:tower", address: `${SITE}/de/tower`, sourceId: "reader.example" }
const MOVED: Record<string, Held> = {
    "under its first id": {
        id: "detected:reader.example:manga:tower",
        address: "https://other.example/tower",
        sourceId: "detected:other.example"
    },
    "under the id of its new site": {
        id: "other.example:manga:tower",
        address: "https://other.example/tower",
        sourceId: "other.example",
        formerIds: ["detected:reader.example:manga:tower"]
    }
}
it.each(Object.entries(MOVED))("reads on in the title that was moved to another site, %s", async (_, moved) => {
    await hold(GERMAN)
    await hold(moved)
    expect(await read("/en/tower/chapter-6")).toBe(moved.id)
    expect(await read("/de/tower/chapter-4")).toBe(GERMAN.id)
})
