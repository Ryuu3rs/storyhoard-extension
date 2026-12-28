import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../../core/db/database"

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: vi.fn()
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", vi.fn())

const { db } = await import("../../core/db/database")
const { restoreSourceLink } = await import("../../core/repositories/shadows")
const { libraryHandlers } = await import("../library/handlers")
const { listChaptersForSource } = await import("../sources/sources")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const ctx = { sender: {} as never }

const ID = "old:manga:moon"
type Site = "old" | "new" | "third"
const at = (site: Site, page = "") => `https://${site}.example/moon${page}`

const title = (over: Partial<LibraryManga> = {}): LibraryManga => ({
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: ["Someone"],
    status: "ongoing",
    addedAt: 1000,
    updatedAt: 2000,
    sourceId: "old",
    sourceMangaId: "moon",
    sourceUrl: at("old", "/ch-10"),
    mangaUrl: at("old"),
    latestChapterId: "old:ch:10",
    latestChapterNumber: 10,
    lastReadChapterId: "old:ch:5",
    lastReadChapterNumber: 5,
    lastReadChapterUrl: at("old", "/ch-5"),
    lastReadAt: 1500,
    ...over
})
const withoutSite = (over: Partial<LibraryManga> = {}): LibraryManga => ({
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "unknown",
    addedAt: 3000,
    updatedAt: 3000,
    sourceId: "anilist.co",
    sourceUrl: "https://anilist.co/manga/77",
    anilistId: 77,
    manualTracking: true,
    ...over
})
const list = (site: Site, last: number): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:ch:${i + 1}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/ch-${i + 1}`),
        sortKey: i + 1
    }))
const link = (site: Site) => ({
    mangaId: ID,
    sourceId: site,
    sourceMangaId: "moon",
    url: at(site),
    addedAt: 1000,
    updatedAt: 1000
})

async function onOldSite(over: Partial<LibraryManga> = {}) {
    await db.manga.put(title(over))
    await db.sourceLinks.put(link("old"))
    await db.chapters.bulkPut(list("old", 10))
    await db.progress.put({
        mangaId: ID,
        chapterId: "old:ch:5",
        pageIndex: 0,
        pageCount: 1,
        completed: true,
        updatedAt: 1500
    })
    await db.historyEvents.add({ mangaId: ID, chapterId: "old:ch:5", type: "completed", occurredAt: 1500 })
}
const moveTo = (site: Site) => {
    vi.mocked(listChaptersForSource).mockResolvedValue(list(site, 12) as never)
    return libraryHandlers["library:switch"]!(
        { type: "library:switch", mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) } as never,
        ctx
    )
}
const moveToNewSite = () => moveTo("new")
const exported = async () =>
    structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
const imported = (envelope: unknown, resolution?: "merge" | "overwrite") =>
    dataSyncSettingsHandlers["data:import"]!(
        { type: "data:import", envelope, ...(resolution ? { resolutions: { [ID]: resolution } } : {}) } as never,
        ctx
    )
const clear = () => Promise.all(db.tables.map(table => table.clear()))

// Every place that says which site the title is on.
async function sites() {
    const row = (await db.manga.get(ID))!
    const chapters = await db.chapters.toArray()
    return {
        row: row.sourceId,
        page: new URL(row.mangaUrl!).hostname.split(".")[0],
        newest: chapters.find(c => c.id === row.latestChapterId)?.sourceId,
        link: (await db.sourceLinks.get(ID))?.sourceId,
        chapters: [...new Set(chapters.map(c => c.sourceId))].join()
    }
}
const all = (site: Site) => ({ row: site, page: site, newest: site, link: site, chapters: site })

beforeEach(async () => {
    fakeBrowser.reset()
    await clear()
})

afterEach(() => vi.useRealTimers())

describe("an older file over a title whose series got another address on its site", () => {
    const newAt = "https://old.example/series/moon"

    it("leaves the address it is checked at now", async () => {
        await onOldSite()
        const file = await exported()
        await db.manga.update(ID, { mangaUrl: newAt, updatedAt: 9000 })
        await db.sourceLinks.update(ID, { url: newAt, updatedAt: 9000 })
        await imported(file)
        expect((await db.manga.get(ID))?.mangaUrl).toBe(newAt)
        expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceId: "old", url: newAt })
    })

    it("gives a title without a link the one in the file", async () => {
        await onOldSite()
        const file = await exported()
        await db.sourceLinks.clear()
        await imported(file)
        expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceId: "old", url: at("old") })
    })
})
describe("a file from before a title was moved to another site", () => {
    it.each(["merge", undefined] as const)("leaves the title on the site it was moved to (%s)", async resolution => {
        await onOldSite()
        const file = await exported()
        await moveToNewSite()
        await db.manga.update(ID, { notes: "moved for the better scans" })

        await imported(file, resolution)

        expect(await sites()).toEqual(all("new"))
        const row = await db.manga.get(ID)
        expect(row).toMatchObject({
            latestChapterNumber: 12,
            lastReadChapterNumber: 5,
            lastReadChapterId: "new:ch:5",
            notes: "moved for the better scans"
        })
        expect(await db.chapters.count()).toBe(12)
        expect(await db.progress.count()).toBe(1)
        expect(await db.historyEvents.count()).toBe(1)
        expect(await restoreSourceLink(ID)).toMatchObject({ sourceId: "new" })
    })

    it("takes everything about the site from the file when the reader chose the file's copy", async () => {
        await onOldSite()
        const file = await exported()
        await moveToNewSite()
        await imported(file, "overwrite")
        expect(await sites()).toEqual(all("old"))
        expect(await db.chapters.count()).toBe(10)
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterId: "old:ch:5", latestChapterNumber: 10 })
    })

    it("leaves no link of the other site when the file holds none", async () => {
        await onOldSite()
        const file = (await exported()) as { data: { sourceLinks: unknown[] } }
        await moveToNewSite()
        file.data.sourceLinks = []
        await imported(file, "overwrite")
        expect(await db.sourceLinks.get(ID)).toBeUndefined()
        expect(await restoreSourceLink(ID)).toMatchObject({ sourceId: "old", url: at("old") })
    })

    it("does not stop the checks of the title when the file's copy was kept by hand", async () => {
        await onOldSite({ manualTracking: true })
        const file = await exported()
        await moveToNewSite()
        await imported(file)
        expect((await db.manga.get(ID))?.manualTracking).toBeUndefined()
        expect(await sites()).toEqual(all("new"))
    })

    it("fills a read position the moved title does not have, pointing at a chapter it lists", async () => {
        await onOldSite()
        const file = await exported()
        await moveToNewSite()
        const {
            lastReadChapterId: _i,
            lastReadChapterNumber: _n,
            lastReadChapterUrl: _u,
            ...unread
        } = (await db.manga.get(ID))!
        await db.manga.put(unread)
        await imported(file)
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterId: "new:ch:5" })
        expect(await sites()).toEqual(all("new"))
    })
})

describe("a file from a device that moved the title while its clock was wrong", () => {
    const DAY = 86_400_000
    const movedAhead = async (by: number) => {
        await onOldSite()
        await moveToNewSite()
        const file = (await exported()) as { data: { sourceLinks: { updatedAt: number }[] } }
        file.data.sourceLinks[0]!.updatedAt = Date.now() + by
        await clear()
        await onOldSite()
        return file
    }

    it("moves the title, but does not undo a change of source made here since", async () => {
        const file = await movedAhead(400 * DAY)
        await imported(file)
        expect(await sites()).toEqual(all("new"))
        await moveTo("old")
        for (const _ of ["first", "second"]) {
            await imported(file)
            expect(await sites()).toEqual(all("old"))
        }
    })

    it.each([400, 2])("and later moves of that device come along again (%i days ahead)", async days => {
        vi.useFakeTimers({ toFake: ["Date"] })
        const wait = () => vi.setSystemTime(Date.now() + 60_000)
        const wrong = await movedAhead(days * DAY)
        await imported(wrong)
        const here = await Promise.all(db.tables.map(async table => [table, await table.toArray()] as const))
        expect(await sites()).toEqual(all("new"))

        wait()
        await moveTo("old")
        const right = await exported()
        await clear()
        for (const [table, rows] of here) await table.bulkPut(rows)
        for (const file of [right, wrong, right]) {
            wait()
            await imported(file)
            expect(await sites()).toEqual(all("old"))
        }
    })

    it("still counts as the later move when its clock was only minutes ahead", async () => {
        const file = await movedAhead(5 * 60_000)
        await db.sourceLinks.put({ ...link("old"), updatedAt: Date.now() - DAY })
        await imported(file)
        expect(await sites()).toEqual(all("new"))
    })
})

describe("a file from the same site", () => {
    it("does not put an older address back over the one the title follows now", async () => {
        await onOldSite()
        const file = await exported()
        await db.manga.update(ID, { sourceMangaId: "moon-2", mangaUrl: at("old", "-2") })
        await db.sourceLinks.put({ ...link("old"), sourceMangaId: "moon-2", url: at("old", "-2"), updatedAt: 5000 })
        await imported(file)
        expect(await db.manga.get(ID)).toMatchObject({ sourceMangaId: "moon-2", mangaUrl: at("old", "-2") })
        expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceMangaId: "moon-2", url: at("old", "-2") })
    })

    it("still brings chapters, a missing link and a further read along", async () => {
        await onOldSite({ lastReadChapterNumber: 8, lastReadChapterId: "old:ch:8" })
        const file = await exported()
        await clear()
        await db.manga.put(title())
        await db.chapters.bulkPut(list("old", 6))
        await imported(file)
        expect(await sites()).toEqual(all("old"))
        expect(await db.chapters.count()).toBe(10)
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 8, lastReadChapterId: "old:ch:8" })
    })
})

describe("a title added again from Discover before the file with its site is imported", () => {
    it("gets its site, link and chapters back, and keeps what was set since", async () => {
        await onOldSite({ rating: 2, notes: "from the file" })
        const file = await exported()
        await clear()
        await db.manga.put(withoutSite({ rating: 5, notes: "new device" }))
        await imported(file)
        expect(await sites()).toEqual(all("old"))
        const row = await db.manga.get(ID)
        expect(row).toMatchObject({ rating: 5, anilistId: 77, lastReadChapterNumber: 5, lastReadChapterId: "old:ch:5" })
        expect(row?.manualTracking).toBeUndefined()
        expect(row?.notes).toContain("from the file")
        expect(row?.notes).toContain("new device")
    })

    it("keeps the further read of the two, on a chapter of the site", async () => {
        await onOldSite()
        const file = await exported()
        await clear()
        await db.manga.put(withoutSite({ lastReadChapterNumber: 9, lastReadChapterId: "quick", lastReadAt: 4000 }))
        await imported(file)
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 9, lastReadChapterId: "old:ch:9" })
    })
})

// Version 0.35.3 left such a title with the new site on its row and the old site on its link and in its chapter list.
describe("a library an earlier version mixed", () => {
    const mixed = async () => {
        await onOldSite()
        await moveToNewSite()
        await db.sourceLinks.put(link("old"))
        await db.chapters.bulkPut(list("old", 10))
    }

    it("gets the link of the site the reader chose, and loses the chapters of the other one", async () => {
        await mixed()
        expect(await restoreSourceLink(ID)).toMatchObject({ sourceId: "new", url: at("new") })
        expect(await sites()).toEqual(all("new"))
        expect(await db.progress.count()).toBe(1)
        expect(await db.historyEvents.count()).toBe(1)
    })

    it("is put right by restoring a restore point made of it", async () => {
        await mixed()
        const file = await exported()
        await clear()
        await imported(file)
        await restoreSourceLink(ID)
        expect(await sites()).toEqual(all("new"))
    })

    it("keeps the link it has when the title has no address to make one from", async () => {
        await mixed()
        const { mangaUrl: _mangaUrl, ...row } = (await db.manga.get(ID))!
        await db.manga.put(row)
        expect(await restoreSourceLink(ID)).toMatchObject({ sourceId: "old" })
        expect(await db.chapters.count()).toBe(22)
    })

    it("does not get the other site back from a file written while it was mixed", async () => {
        await mixed()
        const file = await exported()
        await restoreSourceLink(ID)
        expect(await sites()).toEqual(all("new"))
        await imported(file)
        expect(await sites()).toEqual(all("new"))
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterId: "new:ch:5" })
        expect(await db.chapters.count()).toBe(12)
    })

    it("keeps both sites when nothing tells which one is right", async () => {
        await mixed()
        await db.sourceLinks.put({ ...link("third"), updatedAt: Date.now() + 1000 })
        await db.chapters.bulkPut(list("third", 3))
        const before = [await db.manga.get(ID), await db.chapters.toArray(), await db.progress.toArray()]
        expect(await restoreSourceLink(ID)).toMatchObject({ sourceId: "third" })
        expect([await db.manga.get(ID), await db.chapters.toArray(), await db.progress.toArray()]).toEqual(before)
        expect(await db.historyEvents.count()).toBe(1)
    })
})
