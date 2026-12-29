import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"
import { changeCategories } from "../../core/repositories/titles"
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
        ["first", [entry(80, { g: "en", c: ["Kites"] }), entry(5, { g: "fr", c: ["Weekly"] })]],
        ["last", [entry(5, { g: "fr", c: ["Weekly"] }), entry(80, { g: "en", c: ["Kites"] })]]
    ])("keeps the further place of a title it lists twice, that one %s", async (_, mangas) => {
        expect(await bring(mangas)).toMatchObject({ skipped: [] })
        expect(await numbers()).toEqual([80])
        const [row] = await db.manga.toArray()
        expect(await db.chapters.get(row!.lastReadChapterId!)).toMatchObject({ url: `${PAGE}chapter-80/` })
        expect(row!.categories?.toSorted()).toEqual(["Kites", "Weekly"])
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

    it("brings the tags of a title along, and adds them to those it has", async () => {
        await bring([entry(3, { c: ["Weekly", "Kites"] })])
        const [row] = await db.manga.toArray()
        expect(row!.categories).toEqual(["Weekly", "Kites"])
        await db.manga.update(row!.id, { categories: ["Mine"] })
        expect(await bring([entry(3, { c: ["Weekly", 5, " "] })])).toMatchObject({ manga: 1, skipped: [] })
        expect((await db.manga.toArray())[0]!.categories).toEqual(["Mine", "Weekly"])
        for (const c of ["Weekly", null, 7, { a: 1 }])
            expect(await bring([entry(3, { c })])).toMatchObject({ manga: 1 })
        expect((await db.manga.toArray())[0]!.categories).toEqual(["Mine", "Weekly"])
    })

    // The old app writes no time of a reading, so the time of the site's last update stands for it.
    it("counts a chapter once when a later file of the same library names it again", async () => {
        await bring([entry(3, { ut: 1000 })])
        await bring([entry(3, { ut: 2000 })])
        expect(await db.historyEvents.count()).toBe(1)
        await bring([entry(4, { ut: 2000 })])
        expect(await db.historyEvents.count()).toBe(2)
    })

    it("counts a chapter once that was read here, under an id of its own", async () => {
        await bring([entry(3, { ut: 1000 })])
        const [row] = await db.manga.toArray()
        await db.chapters.clear()
        await db.historyEvents.clear()
        const chapter = { id: "own:3", mangaId: row!.id, sourceId: row!.sourceId, title: "3", sortKey: 3 }
        await db.chapters.put({ ...chapter, url: `${PAGE}chapter-3/` })
        await db.historyEvents.put({ mangaId: row!.id, chapterId: "own:3", type: "completed", occurredAt: 9000 })
        await bring([entry(3, { ut: 2000 })])
        expect(await db.historyEvents.toArray()).toMatchObject([{ chapterId: "own:3", occurredAt: 9000 }])
    })

    it("leaves a tag off that was taken off here", async () => {
        await bring([entry(3, { c: ["Weekly", "Kites"] })])
        const [row] = await db.manga.toArray()
        await changeCategories(row!.id, { remove: ["Weekly"] })
        await bring([entry(3, { c: ["Weekly", "Kites"] })])
        expect((await db.manga.get(row!.id))!.categories).toEqual(["Kites"])
    })

    it("leaves every tag off that was taken off here, however often the file comes again", async () => {
        const tags = () => db.manga.toArray().then(([row]) => row!.categories ?? [])
        const file = () => [entry(3, { c: ["Weekly", "Kites"] })]
        await bring(file())
        await bring(file())
        expect(await tags()).toEqual(["Weekly", "Kites"])
        const [row] = await db.manga.toArray()
        await changeCategories(row!.id, { remove: ["Weekly"] })
        for (let i = 0; i < 2; i++) {
            await bring(file())
            expect(await tags()).toEqual(["Kites"])
        }
        await changeCategories(row!.id, { remove: ["Kites"] })
        for (let i = 0; i < 2; i++) {
            await bring(file())
            expect(await tags()).toEqual([])
        }
    })

    describe("with titles whose addresses differ only in a part the import does not go by", () => {
        const HOSTS = "https://reader.example"
        const cases = {
            "the language before the name": ["/series/en/paper-kite", "/series/en/glass-harbor"],
            "two words before the name": ["/read/manga/paper-kite", "/read/manga/glass-harbor"],
            "the number of the series after the question mark": ["/series.php?id=12", "/series.php?id=13"]
        }
        const both = ([kite, harbor]: string[]) => [
            { n: "Paper Kite", u: `${HOSTS}${kite}`, l: `${HOSTS}/chapter-12`, cn: { name: "Chapter 12" } },
            { n: "Glass Harbor", u: `${HOSTS}${harbor}`, l: `${HOSTS}/chapter-7`, cn: { name: "Chapter 7" } }
        ]
        const places = async () => (await db.manga.toArray()).map(row => [row.title, row.lastReadChapterNumber]).sort()

        it.each(Object.entries(cases))("keeps each of them, in any order and again: %s", async (_, addresses) => {
            const whole = [
                ["Glass Harbor", 7],
                ["Paper Kite", 12]
            ]
            await bring(both(addresses))
            expect(await places()).toEqual(whole)
            await bring(both(addresses).reverse())
            expect(await places()).toEqual(whole)
        })

        it("puts each bookmark on its own title", async () => {
            const [kite, harbor] = cases["the language before the name"]
            const mark = (n: string, u: string) => ({ n, u: `${HOSTS}${u}`, c: `${HOSTS}${u}/chapter-3`, a: "2" })
            await bring(both([kite!, harbor!]), [mark("Paper Kite", kite!), mark("Glass Harbor", harbor!)])
            const names = new Map((await db.manga.toArray()).map(row => [row.id, row.title]))
            const marks = await db.pageBookmarks.toArray()
            expect(marks.map(row => [row.mangaTitle, names.get(row.mangaId)]).sort()).toEqual([
                ["Glass Harbor", "Glass Harbor"],
                ["Paper Kite", "Paper Kite"]
            ])
        })
    })
})
