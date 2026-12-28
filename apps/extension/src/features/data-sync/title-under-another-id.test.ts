import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { movedSites } from "../../test-support/moved-sites"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/site-approvals")>()),
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
const sites = await movedSites()
const { addSite, capture, changeSource, chapterOf, db, linkTo, putTitle, reading, reset } = sites
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { createBackup, exportDatabase } = await import("../../core/repositories/backups")
const { migrateLegacyImport } = await import("../imports/legacy-import")
const { removeManga } = await import("../../core/repositories/library")
const ctx = { sender: {} as never }

const [ONE, TWO, THREE] = ["one.example", "two.example", "three.example"] as const
const A = `${ONE}:manga:quiet-garden`
const B = `${TWO}:manga:garden`
const NAME = { title: "Quiet Garden", normalizedTitle: "quiet garden" }

const exported = async () => structuredClone(await exportDatabase())
const imported = (envelope: unknown, resolutions = {}) =>
    dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope, resolutions } as never, ctx)
const preview = (envelope: unknown) =>
    dataSyncSettingsHandlers["data:import:preview"]!({ type: "data:import:preview", envelope } as never, ctx)
const undo = (mangaId: string, backupId: number) =>
    titleSourcesHandlers["title:source-undo"]!({ type: "title:source-undo", mangaId, backupId }, ctx)
// The titles that what was read and marked belongs to.
const owners = async () => {
    const rows = [...(await db.progress.toArray()), ...(await db.historyEvents.toArray())]
    return new Set([...rows, ...(await db.pageBookmarks.toArray())].map(row => row.mangaId))
}
async function bookmark(mangaId: string) {
    const chapterId = `${mangaId}:ext:ch-6`
    const page = { chapterTitle: "6", chapterUrl: chapterOf(ONE, "quiet-garden", 6), mangaTitle: "x", addedAt: 5 }
    await db.pageBookmarks.put({ id: `${chapterId}:2`, mangaId, chapterId, pageIndex: 2, ...page })
}

beforeEach(async () => {
    await reset()
    for (const host of [ONE, TWO, THREE]) addSite(host)
    await putTitle(A, ONE, "quiet-garden", 5, { ...NAME, notes: "from the start", addedAt: 10, updatedAt: 10 })
    await capture(chapterOf(ONE, "quiet-garden", 6))
    await bookmark(A)
})

describe("a file with a title the library has under another id by now", () => {
    it("is about that title: nothing comes back beside it, and nothing of either is lost", async () => {
        const file = await exported()
        const id = await linkTo(A, TWO, "garden")
        expect(id).toBe(B)
        await capture(chapterOf(TWO, "garden", 9))
        await db.pageBookmarks.clear()

        for (const _ of ["first", "again"]) {
            await imported(file)
            expect(await reading()).toEqual({ [B]: 9 })
            expect(await db.manga.get(B)).toMatchObject({
                sourceId: TWO,
                sourceMangaId: "garden",
                notes: "from the start"
            })
            expect(await owners()).toEqual(new Set([B]))
            expect(await db.pageBookmarks.count()).toBe(1)
        }
        // An import leaves only the sites that are stored.
        addSite(ONE)
        await capture(chapterOf(ONE, "quiet-garden", 10))
        expect(await reading()).toEqual({ [B]: 10 })
    })

    it("asks about that title, and skips it when told to", async () => {
        const file = await exported()
        await linkTo(A, TWO, "garden")
        await db.manga.update(B, { notes: "later" })
        expect(await preview(file)).toMatchObject([{ mangaId: B }])
        await imported(file, { [B]: "skip" })
        expect(await db.manga.toArray()).toMatchObject([{ id: B, notes: "later" }])
    })

    it("keeps a series apart that was only opened there, once picked by mistake", async () => {
        const iron = `${TWO}:manga:iron-harbor`
        const other = { title: "Iron Harbor", normalizedTitle: "iron harbor" }
        await putTitle(iron, TWO, "iron-harbor", 30, other)
        const file = await exported()
        await removeManga(iron)
        await changeSource(A, TWO, "iron-harbor")
        await capture(chapterOf(TWO, "iron-harbor", 7))
        await changeSource(A, THREE, "garden")
        expect((await db.manga.get(A))!.formerIds).toContain(iron)

        await imported(file)
        expect(await reading()).toEqual({ [A]: 7, [iron]: 30 })
    })

    it.each([
        ["the file has the words of a site around it", "Read Quiet Garden Manga Online", "Quiet Garden"],
        ["the library has them", "Quiet Garden", "Read Quiet Garden Manga Online"],
        ["the season was put behind it here since", "Quiet Garden", "Quiet Garden Season 2"],
        ["the series was put before its season here since", "Season 2", "Quiet Garden Season 2"]
    ])("is about that title when only one of the two names was cleaned: %s", async (_, inFile, here) => {
        await reset()
        for (const host of [ONE, TWO]) addSite(host)
        const at = { mangaUrl: `https://${ONE}/novel/quiet-garden/season-2`, addedAt: 10, updatedAt: 10 }
        const named = (title: string) => ({ title, normalizedTitle: title.toLowerCase() })
        await putTitle(A, ONE, "quiet-garden", 5, { ...named(inFile), ...(here.endsWith("2") ? at : {}) })
        const file = await exported()
        const id = await linkTo(A, TWO, "garden")
        await db.manga.update(id, { ...named(here), pageName: here })
        await imported(file)
        expect(await reading()).toEqual({ [B]: 5 })
        expect(await db.manga.get(B)).toMatchObject({ sourceId: TWO, formerIds: [A] })
    })

    it("comes back alone when an import is undone after it moved and its name was cleaned", async () => {
        await db.manga.update(A, {
            title: "Read Quiet Garden Manga Online",
            normalizedTitle: "read quiet garden manga online"
        })
        await imported(await exported())
        const point = (await db.backups.toArray()).find(({ reason }) => reason === "pre-import")!.id!
        await linkTo(A, TWO, "garden")
        await db.manga.update(B, { ...NAME, pageName: NAME.title })
        await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id: point }, ctx)
        expect(Object.keys(await reading())).toEqual([A])
    })

    it("adds both titles of a file that has the two, and one that two titles were read at", async () => {
        const before = await exported()
        await linkTo(A, TWO, "garden")
        const after = await exported()
        const both = { ...after, data: { ...after.data, manga: [...before.data.manga, ...after.data.manga] } }
        await imported(both)
        expect(Object.keys(await reading()).sort()).toEqual([A, B])

        await db.manga.delete(A)
        await putTitle(`${THREE}:manga:g`, THREE, "g", 2, { ...NAME, formerIds: [A] })
        await imported(before)
        expect(Object.keys(await reading()).sort()).toEqual([A, `${THREE}:manga:g`, B])
    })

    describe("which was merged into another title of the file that is where it was by now", () => {
        const merge = (primaryId: string, ...loserIds: string[]) =>
            libraryHandlers["library:merge"]!({ type: "library:merge", primaryId, loserIds } as never, ctx)
        const merged = async () => {
            await putTitle(B, TWO, "garden", 2, { ...NAME, rating: 4, addedAt: 20, updatedAt: 20 })
            await capture(chapterOf(TWO, "garden", 3))
            const file = await exported()
            await merge(A, B)
            await changeSource(A, TWO, "garden")
            await capture(chapterOf(TWO, "garden", 9))
            return file
        }

        it("is not there twice at one address, and nothing of either is lost", async () => {
            const file = await merged()
            const events = await db.historyEvents.count()
            for (const _ of ["first", "again"]) {
                await imported(file)
                expect(await reading()).toEqual({ [A]: 9 })
                expect(await db.manga.get(A)).toMatchObject({ sourceId: TWO, notes: "from the start", rating: 4 })
                expect(await owners()).toEqual(new Set([A]))
                expect(await db.historyEvents.count()).toBe(events)
            }
        })

        it("takes along what the file has of it and the library lost", async () => {
            const file = await merged()
            await Promise.all([db.historyEvents.clear(), db.progress.clear()])
            await imported(file)
            expect(await reading()).toEqual({ [A]: 9 })
            const readings = (rows: { chapterId: string; type: string }[]) =>
                rows.map(({ chapterId, type }) => `${type} ${chapterId}`).sort()
            const read = readings(await db.historyEvents.toArray())
            expect(read).toEqual(readings(file.data.historyEvents))
            expect(new Set(read).size).toBe(read.length)
        })

        it("is there once when the browser stops halfway, and the same file and its undo still do all", async () => {
            const file = await merged()
            const iron = `${THREE}:manga:iron-harbor`
            file.data.manga.push({
                ...file.data.manga[0]!,
                id: iron,
                title: "Iron Harbor",
                normalizedTitle: "iron harbor"
            })
            await db.historyEvents.clear()
            const point = async () => (await db.backups.orderBy("createdAt").last())!.id!
            const write = db.manga.bulkPut.bind(db.manga)
            const stopping = vi.spyOn(db.manga, "bulkPut").mockImplementationOnce(write as never)
            stopping.mockRejectedValueOnce(new Error("stopped"))
            await expect(imported(file)).rejects.toThrow("stopped")
            stopping.mockRestore()
            expect(await reading()).toEqual({ [A]: 9, [iron]: 6 })
            const first = await point()

            await imported(file)
            expect(await reading()).toEqual({ [A]: 9, [iron]: 6 })
            expect(await db.historyEvents.count()).toBe(file.data.historyEvents.length)
            await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id: first }, ctx)
            expect(await reading()).toEqual({ [A]: 9 })
            expect(await db.historyEvents.count()).toBe(0)
        })

        it("is read out of a file with broken rows too", async () => {
            const { data, ...file } = await merged()
            const broken = Object.fromEntries(
                Object.entries(data).map(([name, rows]) => [name, Array.isArray(rows) ? [null, ...rows, 7, {}] : rows])
            )
            await imported({ ...file, data: { ...broken, sourceLinks: undefined } })
            expect(await reading()).toEqual({ [A]: 9 })
        })

        it("tells of a broken row of it once", async () => {
            const { data, ...file } = await merged()
            const chapters = [...data.chapters, { ...data.chapters.find(row => row.mangaId === B)!, url: 7 }]
            const { skipped } = (await imported({ ...file, data: { ...data, chapters } })) as { skipped: unknown[] }
            expect(skipped).toMatchObject([{ table: "chapters" }])
        })

        it("adds no reading of the old app that the library has", async () => {
            const file = await merged()
            const { data } = file
            const historyEvents = data.historyEvents.map(event => ({ ...event, occurredAt: event.occurredAt - 1e9 }))
            const old = { ...file, data: { ...data, fromOldApp: true, progress: [], historyEvents } }
            const events = await db.historyEvents.count()
            await imported(old)
            expect(await db.historyEvents.count()).toBe(events)
        })

        it("goes into it with the copy of it from before its site was added", async () => {
            const file = await merged()
            const detected = `detected:${B}`
            const copy = file.data.manga.find(title => title.id === B)!
            file.data.manga.push({ ...copy, id: detected, sourceId: `detected:${TWO}` })
            await db.manga.update(A, { formerIds: [detected, ...(await db.manga.get(A))!.formerIds!] })
            await imported(file)
            expect(await reading()).toEqual({ [A]: 9 })
        })

        it("is skipped with that title, and is there again when that one goes back to where it was", async () => {
            const file = await merged()
            await imported(file, { [A]: "skip" })
            expect(await reading()).toEqual({ [A]: 9 })
            await imported(file, { [A]: "overwrite" })
            expect(await reading()).toEqual({ [A]: 6, [B]: 3 })
        })
    })

    // Two devices without an account, which pass a library file on to each other.
    it("is about that title too when the file has the later id: it moves there with what was read since", async () => {
        const before = await exported()
        await linkTo(A, TWO, "garden")
        await db.sourceLinks.update(B, { addedAt: Date.now(), updatedAt: Date.now() })
        await capture(chapterOf(TWO, "garden", 9))
        const after = await exported()
        await Promise.all(db.tables.map(table => table.clear()))
        await imported(before)
        await db.manga.update(A, { rating: 4 })

        expect(await preview(after)).toMatchObject([{ mangaId: A }])
        for (const _ of ["first", "again"]) {
            await imported(after)
            expect(await reading()).toEqual({ [A]: 9 })
            expect(await db.manga.get(A)).toMatchObject({ sourceId: TWO, sourceMangaId: "garden", rating: 4 })
            expect(await owners()).toEqual(new Set([A]))
        }
        for (const host of [ONE, TWO]) addSite(host)
        await capture(chapterOf(ONE, "quiet-garden", 10))
        await capture(chapterOf(TWO, "garden", 11))
        expect(await reading()).toEqual({ [A]: 11 })
        expect((await db.manga.get(A))?.sourceId).toBe(TWO)
    })

    it("adds a series of another name that has left the place of a title here", async () => {
        const iron = { title: "Iron Harbor", normalizedTitle: "iron harbor" }
        const before = await exported()
        const id = await linkTo(A, TWO, "garden")
        await db.manga.update(id, iron)
        const after = await exported()
        await Promise.all(db.tables.map(table => table.clear()))
        await imported(before)
        await imported(after)
        expect(Object.keys(await reading()).sort()).toEqual([A, B])
    })

    it("does not change a restore point, which brings back what was there", async () => {
        const point = await createBackup("auto")
        await linkTo(A, TWO, "garden")
        await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id: point }, ctx)
        expect(await reading()).toEqual({ [A]: 6 })
    })
})

// Releases up to 0.35.3 filed every title of a site under the first folder of its addresses.
describe("a file of the old app that 0.35.3 imported before", () => {
    const FOLDER = "reader.example:manga:novel"
    const page = (series: string) => `https://reader.example/novel/${series}`
    const entry = (n: string, series: string, read: number) => ({
        n,
        u: page(series),
        l: `${page(series)}/chapter-${read}`,
        ut: 1
    })
    const old = {
        mangas: [entry("Quiet Garden", "quiet-garden", 4), entry("Iron Harbor", "iron-harbor", 6)],
        bookmarks: [{ u: page("iron-harbor"), c: `${page("iron-harbor")}/chapter-3`, a: "2", n: "Iron Harbor" }]
    }
    const IRON = {
        ...{ title: "Iron Harbor", normalizedTitle: "iron harbor", rating: 5, manualTracking: true },
        ...{ sourceMangaId: "novel", mangaUrl: page("iron-harbor"), sourceUrl: `${page("iron-harbor")}/chapter-9` }
    }

    it("adds the titles it lost, and no second one beside the one it kept", async () => {
        await reset()
        await putTitle(FOLDER, "reader.example", "novel", 9, IRON)
        for (const _ of ["first", "again"]) {
            await imported(migrateLegacyImport(old).envelope)
            expect(await reading()).toEqual({ [FOLDER]: 9, "reader.example:manga:quiet-garden": 4 })
            expect(await db.manga.get(FOLDER)).toMatchObject(IRON)
            expect((await db.pageBookmarks.toArray()).map(row => row.mangaId)).toEqual([FOLDER])
        }
    })

    it("leaves the one it kept alone when that is at another address by now", async () => {
        await reset()
        await putTitle(FOLDER, "reader.example", "novel", 9, { ...IRON, mangaUrl: page("old-castle") })
        await imported(migrateLegacyImport(old).envelope)
        expect(await reading()).toEqual({
            [FOLDER]: 9,
            "reader.example:manga:quiet-garden": 4,
            "reader.example:manga:iron-harbor": 6
        })
    })
})

describe("a file of the old app with a site that has all its series on one page", () => {
    const HOST = "reader.example"
    const page = (series: number) => `https://${HOST}/series.php?id=${series}`
    const entry = (n: string, series: number, c: string) => ({ n, u: page(series), c: [c], ut: 1 })
    const old = {
        mangas: [entry("Quiet Garden", 12, "calm"), entry("Iron Harbor", 13, "war")],
        bookmarks: [12, 13].map(id => ({ u: page(id), c: `https://${HOST}/read.php?id=${id}&n=3`, a: "2", n: "x" }))
    }
    const shown = async () => {
        const marks = await db.pageBookmarks.toArray()
        const titles = await db.manga.toArray()
        return titles
            .map(({ id, title, categories }) => [title, categories, marks.filter(mark => mark.mangaId === id).length])
            .sort()
    }
    const BOTH = [
        ["Iron Harbor", ["war"], 1],
        ["Quiet Garden", ["calm"], 1]
    ]

    it("has a title, its tags and its bookmark for each, also the second time", async () => {
        await reset()
        for (const _ of ["first", "again"]) {
            await imported(migrateLegacyImport(old).envelope)
            expect(await shown()).toEqual(BOTH)
        }
    })

    it("goes on with the one that 0.35.3 kept", async () => {
        await reset()
        const kept = `${HOST}:manga:series.php`
        const iron = { title: "Iron Harbor", normalizedTitle: "iron harbor", mangaUrl: page(13) }
        await putTitle(kept, HOST, "series.php", 9, iron)
        for (const _ of ["first", "again"]) {
            await imported(migrateLegacyImport(old).envelope)
            expect(await shown()).toEqual(BOTH)
            expect((await db.manga.get(kept))?.lastReadChapterNumber).toBe(9)
        }
    })
})

describe("the undo of a source change", () => {
    it("brings a title that was removed meanwhile back with all it had, and as old as it was", async () => {
        const point = await createBackup("pre-source-change")
        const [title, read] = [(await db.manga.get(A))!, await db.progress.count()]
        await changeSource(A, TWO, "garden")
        await removeManga(A)
        await undo(A, point)
        expect(await db.manga.toArray()).toMatchObject([
            { id: A, sourceId: ONE, notes: "from the start", lastReadChapterNumber: 6, updatedAt: title.updatedAt }
        ])
        expect(read).toBeGreaterThan(0)
        expect(await db.progress.count()).toBe(read)
        expect(await db.historyEvents.count()).toBeGreaterThan(0)
        expect(await db.pageBookmarks.count()).toBe(1)
        expect(await db.chapters.where("mangaId").equals(A).count()).toBeGreaterThan(0)
    })

    it("leaves the other titles of the restore point as they are now", async () => {
        await putTitle(B, TWO, "iron-harbor", 2, { title: "Iron Harbor", normalizedTitle: "iron harbor" })
        const point = await createBackup("pre-source-change")
        await db.manga.update(B, { lastReadChapterNumber: 40, notes: "later" })
        await putTitle(`${THREE}:manga:new`, THREE, "new", 1)
        await removeManga(A)
        await undo(A, point)
        expect(await reading()).toEqual({ [A]: 6, [B]: 40, [`${THREE}:manga:new`]: 1 })
    })

    it.each([
        ["its old", A],
        ["its new", B]
    ])("starts no second title when it has another id since, asked by %s one", async (_, asked) => {
        const point = await createBackup("pre-source-change")
        await changeSource(A, THREE, "garden")
        await linkTo(A, TWO, "garden")
        await undo(asked, point)
        expect(await reading()).toEqual({ [B]: 6 })
        expect(await owners()).toEqual(new Set([B]))
    })

    it("still says when the restore point does not have the title", async () => {
        const point = await createBackup("pre-source-change")
        await expect(undo(`${THREE}:manga:new`, point)).rejects.toThrow("not in the restore point")
        await expect(undo(A, point + 1)).rejects.toThrow("no longer available")
    })
})
