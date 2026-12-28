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

const SEASONS: [string, string, string][] = [
    ["a series named like a language", "/manga/it/season-2", "/manga/no/season-2/chapter-7"],
    ["the same without a folder", "/it/part-2", "/no/part-2/chapter-7"]
]
it.each(SEASONS)("keeps a season of another series apart: %s", async (_, held, opened) => {
    await hold({ id: "reader.example:manga:first", address: SITE + held, sourceId: "reader.example" })
    expect(await read(opened)).not.toBe("reader.example:manga:first")
})

it("reads a season on in the one title of it in another language", async () => {
    const id = "reader.example:manga:tower-season-2"
    await hold({ id, address: `${SITE}/en/tower/season-2`, sourceId: "reader.example" })
    expect(await read("/de/tower/season-2/chapter-7")).toBe(id)
    expect(await read("/de/tower/season-3/chapter-1")).not.toBe(id)
})
