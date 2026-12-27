import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { movedSites } from "../../test-support/moved-sites"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
const sites = await movedSites()
const { addSite, capture, changeSource, chapterOf, db, linkTo, putTitle, reset } = sites
const { libraryHandlers } = await import("../library/handlers")
const { mergeMangaRecords, promoteDetectedManga } = await import("../../core/repositories/library")
const { createBackup, exportDatabase, importDatabase, restoreTitleFromBackup } =
    await import("../../core/repositories/backups")

const [ONE, TWO, THREE] = ["one.example", "two.example", "three.example"] as const
const A = `${ONE}:manga:quiet-garden`
const B = `${TWO}:manga:garden`
const placesOf = async (id: string) => (await db.manga.get(id))?.formerIds

beforeEach(async () => {
    await reset()
    for (const host of [ONE, TWO, THREE]) addSite(host)
    await putTitle(A, ONE, "quiet-garden", 5)
})

describe("the places a title was read at", () => {
    it("are the one it is named after and every one a chapter was opened at", async () => {
        await changeSource(A, TWO, "garden")
        expect(await placesOf(A)).toEqual([A])
        await capture(chapterOf(TWO, "garden", 6))
        await capture(chapterOf(TWO, "garden", 7))
        await changeSource(A, THREE, "g")
        expect(await placesOf(A)).toEqual([A, B])
    })

    it("have no trace of a source picked by mistake, put right by another change or by undo", async () => {
        await changeSource(A, TWO, "iron-harbor")
        await changeSource(A, TWO, "garden")
        expect(await placesOf(A)).toEqual([A])

        const backup = await createBackup("auto")
        await changeSource(A, THREE, "iron-harbor")
        await capture(chapterOf(THREE, "iron-harbor", 6))
        expect(await placesOf(A)).toEqual([A, `${THREE}:manga:iron-harbor`])
        await restoreTitleFromBackup(backup, A)
        expect(await placesOf(A)).toEqual([A])
    })

    it("go along when the title gets another id", async () => {
        await changeSource(A, TWO, "garden")
        await capture(chapterOf(TWO, "garden", 6))
        const id = await linkTo(A, THREE, "g")
        expect(await placesOf(id)).toEqual([A, B])

        await putTitle(`detected:${TWO}:manga:harbor`, `detected:${TWO}`, "harbor", 3, {
            formerIds: ["x.example:manga:h"]
        })
        await promoteDetectedManga(`detected:${TWO}`, TWO)
        expect(await placesOf(`${TWO}:manga:harbor`)).toEqual(["x.example:manga:h", `detected:${TWO}:manga:harbor`])
    })

    it("are those of both titles after a merge", async () => {
        await changeSource(A, TWO, "garden")
        await putTitle(`${THREE}:manga:g`, THREE, "g", 9, { formerIds: ["x.example:manga:h"] })
        await mergeMangaRecords(A, [`${THREE}:manga:g`])
        expect((await placesOf(A))?.sort()).toEqual([A, `${THREE}:manga:g`, "x.example:manga:h"].sort())
    })

    // They go with the title. Kept with the note of its removal, they would bring it back as one.
    it.fails("bring a removed title back as one when it is read again at two of them", async () => {
        await changeSource(A, TWO, "garden")
        await capture(chapterOf(TWO, "garden", 6))
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: A } as never, {
            sender: {} as never
        })
        await capture(chapterOf(TWO, "garden", 7))
        expect(await db.manga.count()).toBe(1)
        await capture(chapterOf(ONE, "quiet-garden", 8))
        expect(await db.manga.toArray()).toMatchObject([{ lastReadChapterNumber: 8 }])
    })
})

describe("a library file", () => {
    const again = async (file: unknown) => {
        await Promise.all(db.tables.map(table => table.clear()))
        await importDatabase(JSON.parse(JSON.stringify(file)))
    }

    it("has the places of a title, and says so when there are none", async () => {
        await putTitle(B, TWO, "garden", 3)
        await changeSource(A, THREE, "g")
        const file = await exportDatabase()
        expect(Object.fromEntries(file.data.manga.map(title => [title.id, title.formerIds]))).toEqual({
            [A]: [A],
            [B]: []
        })
        await again(file)
        expect([await placesOf(A), await placesOf(B)]).toEqual([[A], undefined])
    })

    it("of version 0.35.3 gives a title the places its reading is from, also when only one title has any", async () => {
        const chapterId = `${THREE}:chapter:g:4`
        await db.progress.put({ chapterId, mangaId: A, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 4 })
        await db.historyEvents.add({ chapterId, mangaId: A, type: "completed", occurredAt: 4 })
        const file = await exportDatabase()
        for (const title of file.data.manga) delete title.formerIds
        await again(file)
        expect(await placesOf(A)).toEqual([`${THREE}:manga:g`])
    })

    it("with places that are none is taken without them", async () => {
        const file = await exportDatabase()
        Object.assign(file.data.manga[0]!, { formerIds: ["nonsense", 4] })
        await again(file)
        expect(await db.manga.count()).toBe(1)
        expect(await placesOf(A)).toBeUndefined()
    })
})
