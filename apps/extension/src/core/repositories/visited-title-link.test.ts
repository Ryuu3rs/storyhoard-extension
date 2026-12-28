import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../db/database")
const { trackExternalChapter } = await import("./chapters")

beforeEach(async () => {
    fakeBrowser.reset()
    await db.delete()
    await db.open()
})

// The check asks the site of the link for new chapters: a link without its site or series finds none.
it("a title added by a visit is linked to its site, its series and its page", async () => {
    const page = { url: "https://demo.example/manga/harbor/chapter-3", sourceId: "demo" }
    const mangaInfo = { sourceMangaId: "harbor", title: "Harbor", mangaUrl: "https://demo.example/manga/harbor" }
    const { mangaId, created } = await trackExternalChapter({ ...page, mangaInfo })
    expect(created).toBe(true)
    const place = { sourceId: "demo", sourceMangaId: "harbor" }
    expect(await db.manga.get(mangaId)).toMatchObject({ ...place, mangaUrl: mangaInfo.mangaUrl })
    expect(await db.sourceLinks.get(mangaId)).toMatchObject({ ...place, url: mangaInfo.mangaUrl })
})
