import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

// The library can have two titles on one series: the one of the site itself, and one that was moved there. A chapter is
// one row for both, and what one of them read is not the other one's.

type Site = "old" | "new" | "third"
const MOVED = "old:manga:moon"
const OWN = "new:manga:moon"
const ALSO_MOVED = "third:manga:moon"
const at = (site: Site, page = "") => `https://${site}.example/moon${page}`
const list = (site: Site, mangaId: string): ChapterRecord[] =>
    Array.from({ length: 10 }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/${i + 1}`),
        sortKey: i + 1
    }))
let isUnderOwnId = false

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: async ({ id }: { id: string }, site: Site) =>
        list(site, isUnderOwnId ? `${site}:manga:moon` : id)
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { saveProgress } = await import("../../core/repositories/progress")
const { libraryHandlers } = await import("./handlers")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { removeManga } = await import("../../core/repositories/library")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const ctx = { sender: {} as never }

const add = async (mangaId: string, sourceId: Site) => {
    const page = { sourceId, sourceMangaId: "moon", addedAt: 1000, updatedAt: 1000 }
    await db.manga.put({
        ...page,
        id: mangaId,
        title: `Moon Garden on ${sourceId}`,
        normalizedTitle: `moon garden on ${sourceId}`,
        authors: [],
        status: "ongoing",
        sourceUrl: at(sourceId, "/10"),
        mangaUrl: at(sourceId),
        latestChapterId: `${sourceId}:10`,
        latestChapterNumber: 10
    })
    await db.sourceLinks.put({ ...page, mangaId, url: at(sourceId) })
    await db.chapters.bulkPut(list(sourceId, mangaId))
}
const read = async (mangaId: string, site: Site, numbers: number[], since: number) => {
    const page = { mangaId, pageIndex: 0, pageCount: 1, completed: true }
    for (const n of numbers) await saveProgress({ ...page, chapterId: `${site}:${n}`, updatedAt: since + n })
}
const change = async (site: Site, mangaId = MOVED) => {
    const page = { mangaId, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) }
    const moved = titleSourcesHandlers["title:source-change"]!({ type: "title:source-change", ...page }, ctx)
    return ((await moved) as { backupId: number }).backupId
}
const readOf = async (mangaId: string) => {
    const [marks, events] = [await db.progress.toArray(), await db.historyEvents.toArray()]
    return {
        marks: marks.filter(mark => mark.mangaId === mangaId),
        events: events.filter(event => event.mangaId === mangaId)
    }
}
const numbersRead = async (mangaId: string) => {
    const events = (await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)) as {
        mangaId: string
        type: string
        chapterNumber: number | null
    }[]
    const completed = events.filter(event => event.mangaId === mangaId && event.type === "completed")
    return completed.map(event => event.chapterNumber).sort()
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
    await add(MOVED, "old")
    await add(OWN, "new")
    await read(MOVED, "old", [1, 2, 3, 4, 5], 2000)
    await read(OWN, "new", [1, 2], 1500)
    await read(OWN, "new", [3, 6], 3000)
})

describe.each([
    ["the id of the title that asks", false],
    ["its own id of the series", true]
])("a title moved to a series that another one is on, from a source that files under %s", (_id, isOwn) => {
    beforeEach(() => {
        isUnderOwnId = isOwn
    })

    const routes: Record<string, (Site | "undo")[]> = {
        "and stays": ["new"],
        "and is put back with Undo": ["new", "undo"],
        "and goes on to a third one": ["new", "third"],
        "and comes back over a third one": ["new", "third", "old"],
        "and comes twice": ["new", "old", "new"]
    }
    it.each(Object.keys(routes))("%s: both keep what was read", async route => {
        const own = await readOf(OWN)
        let backupId = 0
        for (const step of routes[route]!) {
            if (step === "undo") {
                await titleSourcesHandlers["title:source-undo"]!(
                    { type: "title:source-undo", mangaId: MOVED, backupId },
                    ctx
                )
            } else {
                backupId = await change(step)
            }
            expect(await readOf(OWN)).toEqual(own)
            expect(await numbersRead(MOVED)).toEqual([1, 2, 3, 4, 5])
            expect((await readOf(MOVED)).marks).toHaveLength(5)
            expect(await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)).toMatchObject({
                completedChapters: 9
            })
        }
    })

    it("on another device that had only that one: both keep what was read when its copy comes in", async () => {
        const own = await readOf(OWN)
        const both = await Promise.all(db.tables.map(async table => [table, await table.toArray()] as const))
        await removeManga(OWN)
        await change("new")
        const copy = await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx)
        for (const [table, rows] of both) {
            await table.clear()
            await table.bulkPut(rows)
        }
        for (const _ of ["first", "second"]) {
            await dataSyncSettingsHandlers["data:import"]!(
                { type: "data:import", envelope: structuredClone(copy) } as never,
                ctx
            )
            expect(await readOf(OWN)).toEqual(own)
            expect(await numbersRead(MOVED)).toEqual([1, 2, 3, 4, 5])
            expect((await readOf(MOVED)).marks).toHaveLength(5)
            expect((await db.manga.get(MOVED))?.sourceId).toBe("new")
        }
    })

    it("on another device that had only that one, when the title has gone on here: the other keeps its list", async () => {
        const both = await Promise.all(db.tables.map(async table => [table, await table.toArray()] as const))
        await removeManga(OWN)
        await change("new")
        await read(MOVED, "new", [7], 5000)
        const copy = await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx)
        for (const [table, rows] of both) {
            await table.clear()
            await table.bulkPut(rows)
        }
        await change("third")
        const own = await readOf(OWN)
        for (const _ of ["first", "second"]) {
            await dataSyncSettingsHandlers["data:import"]!(
                { type: "data:import", envelope: structuredClone(copy) } as never,
                ctx
            )
            expect(await readOf(OWN)).toEqual(own)
            expect(await numbersRead(OWN)).toEqual([1, 2, 3, 6])
            expect(await db.chapters.where("mangaId").equals(OWN).count()).toBe(10)
            expect(await numbersRead(MOVED)).toEqual([1, 2, 3, 4, 5, 7])
            expect((await db.manga.get(MOVED))?.sourceId).toBe("third")
        }
    })

    it.each(["old", "third"] as const)("where a second one was moved too, and the first goes on to %s", async site => {
        await removeManga(OWN)
        await add(ALSO_MOVED, "third")
        await change("new", ALSO_MOVED)
        await read(ALSO_MOVED, "new", [1, 2, 8], 4000)
        await change("new")
        await read(MOVED, "new", [6], 5000)
        const copy = await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx)
        const other = await readOf(ALSO_MOVED)
        await change(site)
        const bothKept = async () => {
            expect(await readOf(ALSO_MOVED)).toEqual(other)
            expect(await numbersRead(ALSO_MOVED)).toEqual([1, 2, 8])
            expect(await numbersRead(MOVED)).toEqual([1, 2, 3, 4, 5, 6])
        }
        await bothKept()
        for (const _ of ["first", "second"]) {
            await dataSyncSettingsHandlers["data:import"]!(
                { type: "data:import", envelope: structuredClone(copy) } as never,
                ctx
            )
            await bothKept()
            expect((await db.manga.get(MOVED))?.sourceId).toBe(site)
        }
    })

    it("and the chapters stay with the title that has their id", async () => {
        await change("new")
        const { mangaId } = (await db.chapters.get("new:1"))!
        expect(mangaId).toBe(isOwn ? OWN : MOVED)
        if (isOwn) expect(await numbersRead(OWN)).toEqual([1, 2, 3, 6])
    })
})
