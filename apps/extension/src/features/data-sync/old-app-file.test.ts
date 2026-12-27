import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"
import { migrateLegacyImport } from "../imports/legacy-import"

vi.stubGlobal("browser", fakeBrowser)

const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const ctx = { sender: {} as never }
const PAGE = "https://reader.example/manga/lantern-street/"

const entry = (chapter: number, more: Record<string, unknown> = {}) => ({
    n: "Lantern Street",
    u: PAGE,
    l: `${PAGE}chapter-${chapter}/`,
    ...more
})
const bring = (mangas: unknown[], bookmarks: unknown[] = []) => {
    const { envelope } = migrateLegacyImport({ mangas, bookmarks })
    const request = { type: "data:import", envelope: JSON.parse(JSON.stringify(envelope)) }
    return dataSyncSettingsHandlers["data:import"]!(request as never, ctx)
}
const numbers = async () => (await db.manga.toArray()).map(row => row.lastReadChapterNumber)

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a file of the old app", () => {
    it.each([
        ["first", [entry(80, { g: "en" }), entry(5, { g: "fr" })]],
        ["last", [entry(5, { g: "fr" }), entry(80, { g: "en" })]]
    ])("keeps the further place of a title it lists twice, that one %s", async (_, mangas) => {
        expect(await bring(mangas)).toMatchObject({ skipped: [] })
        expect(await numbers()).toEqual([80])
        const [row] = await db.manga.toArray()
        expect(await db.chapters.get(row!.lastReadChapterId!)).toMatchObject({ url: `${PAGE}chapter-80/` })
    })

    it("does not take a title of the library back to an earlier chapter", async () => {
        await bring([entry(80)])
        await bring([entry(5)])
        expect(await numbers()).toEqual([80])
    })

    it("reads the good entries beside broken ones", async () => {
        const mangas = [entry(3, { g: 5, ut: "yesterday" }), null, "x", { n: 5 }, { n: "No address" }]
        expect(await bring(mangas, [{ u: 1 }, null])).toMatchObject({ manga: 1, skipped: [] })
        expect(await numbers()).toEqual([3])
    })

    it("keeps the last read page that has no number", async () => {
        const last = "https://mangadex.org/chapter/22222222-2222-4222-8222-222222222222"
        await bring([
            { n: "Paper Kite", u: "https://mangadex.org/title/11111111-1111-4111-8111-111111111111", l: last }
        ])
        expect((await db.chapters.toArray()).map(chapter => chapter.url)).toEqual([last])
    })
})
