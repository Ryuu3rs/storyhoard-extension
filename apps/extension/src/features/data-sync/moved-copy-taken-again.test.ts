import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

// Change source drops the chapters of the former site, so what was read there names chapters that a copy of that
// library no longer lists. A library that takes the copy holds those readings under chapters of the new site.

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: async (_title: unknown, site: Site) => list(site, 12)
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { saveProgress } = await import("../../core/repositories/progress")
const { restoreSourceLink } = await import("../../core/repositories/shadows")
const { libraryHandlers } = await import("../library/handlers")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const ctx = { sender: {} as never }

const ID = "old:manga:moon"
type Site = "old" | "new"
const at = (site: Site, page = "") => `https://${site}.example/moon${page}`
const list = (site: Site, last: number): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/${i + 1}`),
        sortKey: i + 1
    }))
const clear = () => Promise.all(db.tables.map(table => table.clear()))
const library = async () => new Map(await Promise.all(db.tables.map(async t => [t.name, await t.toArray()] as const)))
const open = async (tables: Awaited<ReturnType<typeof library>>) => {
    await clear()
    for (const table of db.tables) await table.bulkPut(tables.get(table.name)!)
}
const copy = async () => structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
const take = (envelope: unknown) =>
    dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)
const changeSource = (site: Site = "new") =>
    libraryHandlers["library:switch"]!(
        { type: "library:switch", mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) } as never,
        ctx
    )

// Three chapters read on the old site, one of them only begun.
const onOldSite = async () => {
    await clear()
    await db.manga.put({
        id: ID,
        title: "Moon Garden",
        normalizedTitle: "moon garden",
        authors: [],
        status: "ongoing",
        addedAt: 1000,
        updatedAt: 1000,
        sourceId: "old",
        sourceMangaId: "moon",
        sourceUrl: at("old", "/10"),
        mangaUrl: at("old"),
        latestChapterId: "old:10",
        latestChapterNumber: 10
    })
    const page = { sourceId: "old", sourceMangaId: "moon", url: at("old") }
    await db.sourceLinks.put({ mangaId: ID, ...page, addedAt: 1000, updatedAt: 1000 })
    await db.chapters.bulkPut(list("old", 10))
    for (const n of [1, 2, 3]) {
        const read = { pageIndex: n, pageCount: 9, completed: n < 3, updatedAt: 2000 + n }
        await saveProgress({ mangaId: ID, chapterId: `old:${n}`, ...read })
    }
}
const READ = ["completed 1", "completed 2", "started 1", "started 2", "started 3"]
const seen = async () => {
    const history = await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)
    const events = history as { type: string; chapterNumber: number | null }[]
    const progress = await db.progress.toArray()
    return {
        events: events.map(event => `${event.type} ${event.chapterNumber}`).sort(),
        progress: progress.map(p => `${p.chapterId} ${p.pageIndex} ${p.completed}`).sort(),
        stats: (await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)) as { completedChapters: number }
    }
}
const allOn = (site: Site) => ({
    events: READ,
    progress: [`${site}:1 1 true`, `${site}:2 2 true`, `${site}:3 3 false`],
    stats: { completedChapters: 2 }
})

beforeEach(async () => {
    fakeBrowser.reset()
    await clear()
})

describe("what was read before a title was moved is counted once", () => {
    it("when a device takes the same copy of the one that moved it again", async () => {
        await onOldSite()
        const here = await library()
        await changeSource()
        const moved = await copy()
        await open(here)
        for (const _ of ["first", "second", "third"]) {
            await take(moved)
            expect(await seen()).toMatchObject(allOn("new"))
        }
    })

    it("when the device that moved it takes the copy of the other one back", async () => {
        await onOldSite()
        const there = await library()
        await changeSource()
        const here = await library()
        const moved = await copy()
        await open(there)
        await take(moved)
        const back = await copy()
        await open(here)
        // The numbers of what was read, lost with the chapters of the old site, come back too.
        for (const _ of ["first", "second"]) {
            await take(back)
            expect(await seen()).toMatchObject(allOn("new"))
        }
    })

    it("when a library that 0.35.3 had mixed takes the copy again after its repair", async () => {
        await onOldSite()
        const here = await library()
        await changeSource()
        const moved = await copy()
        await open(here)
        const { sourceLinks, chapters } = (moved as { data: Record<string, never[]> }).data
        await db.sourceLinks.bulkPut(sourceLinks!)
        await db.chapters.bulkPut(chapters!)
        await restoreSourceLink(ID)
        expect(await seen()).toMatchObject(allOn("new"))
        await take(moved)
        expect(await seen()).toMatchObject(allOn("new"))
    })

    it("when both devices moved it and one of them had taken another copy before", async () => {
        await onOldSite()
        const [here, first] = [await library(), await copy()]
        await changeSource()
        const moved = await copy()
        await take(first)
        const folded = await copy()
        await open(here)
        await changeSource()
        for (const envelope of [folded, moved, folded, first, moved]) {
            await take(envelope)
            expect(await seen()).toMatchObject(allOn("new"))
        }
    })

    it("when it was moved back here between two copies", async () => {
        await onOldSite()
        const here = await library()
        await changeSource()
        const moved = await copy()
        await open(here)
        await take(moved)
        await changeSource("old")
        for (const _ of ["first", "second"]) {
            await take(moved)
            expect(await seen()).toMatchObject(allOn("old"))
        }
    })

    it("and a chapter finished since on the other device is finished here", async () => {
        await onOldSite()
        const here = await library()
        await changeSource()
        const moved = await copy()
        await saveProgress({
            mangaId: ID,
            chapterId: "old:3",
            pageIndex: 8,
            pageCount: 9,
            completed: true,
            updatedAt: 5000
        })
        const later = await copy()
        await open(here)
        await take(moved)
        await take(later)
        const { progress, stats } = await seen()
        expect(progress).toEqual(["new:1 1 true", "new:2 2 true", "new:3 8 true"])
        expect(stats).toMatchObject({ completedChapters: 3 })
    })
})
