import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { db } from "../../core/db/database"
import { detectedPageIn } from "./detected-site"

// A series whose own name is also a language ("It"), under the folder of a language.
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

const held = (path: string): Held => ({
    id: "reader.example:manga:it",
    address: SITE + path,
    sourceId: "reader.example"
})

it.each([
    ["/en/it", "/de/it/chapter-7"],
    ["/en/it/season-2", "/de/it/season-2/chapter-7"],
    ["/manga/en/it/season-2", "/manga/de/it/season-2/chapter-7"]
])("reads %s on in its one title at %s", async (address, opened) => {
    await hold(held(address))
    expect(await read(opened)).toBe("reader.example:manga:it")
})

it.each([
    ["/en/it/season-2", "/en/no/season-2/chapter-7"],
    ["/en/it/season-2", "/de/no/season-2/chapter-7"],
    ["/en/it/season-2", "/de/it/season-3/chapter-7"]
])("keeps %s apart from %s", async (address, opened) => {
    await hold(held(address))
    expect(await read(opened)).not.toBe("reader.example:manga:it")
})
