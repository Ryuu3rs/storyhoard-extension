import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { importAs0353 } from "../../test-support/import-as-0353"

// Change source replaces the chapters of the former site. What was read there goes to the chapters of the new one. Up to
// version 0.35.3 it stayed with chapters that the library, and so a copy of it, no longer listed, while a library that
// takes the copy holds those readings under chapters of the new site.

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersForSource: async (_title: unknown, site: Site) =>
        [...list(site, 12).slice(from(site)), ...alsoListed(site)].map(row => filed(site, row))
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { createBackup } = await import("../../core/repositories/backups")
const { clearHistory } = await import("../../core/repositories/history")
const { saveProgress } = await import("../../core/repositories/progress")
const { restoreSourceLink } = await import("../../core/repositories/shadows")
const { libraryHandlers } = await import("../library/handlers")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const ctx = { sender: {} as never }

const ID = "old:manga:moon"
type Site = "old" | "new" | "third"
const at = (site: Site, page = "") => `https://${site}.example/moon${page}`
const list = (site: Site, last: number): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/${i + 1}`),
        sortKey: i + 1,
        language: "en"
    }))
let alsoListed: (site: Site) => ChapterRecord[] = () => []
// The third site lists only its newest chapters.
const from = (site: Site) => (site === "third" ? 2 : 0)
// Some sources file their chapters under their own id of the series, whatever title was moved there.
let isUnderOwnId = false
const ownId = (site: Site) => `${site}:manga:moon`
const filed = (site: Site, row: ChapterRecord) => (isUnderOwnId ? { ...row, mangaId: ownId(site) } : row)
const clear = () => Promise.all(db.tables.map(table => table.clear()))
const library = async () => new Map(await Promise.all(db.tables.map(async t => [t.name, await t.toArray()] as const)))
const open = async (tables: Awaited<ReturnType<typeof library>>) => {
    await clear()
    for (const table of db.tables) await table.bulkPut(tables.get(table.name)!)
}
const copy = async () => structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
const take = (envelope: unknown) =>
    dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)
type Move = (site?: Site) => Promise<unknown>
const changeSource: Move = async (site = "new") =>
    libraryHandlers["library:switch"]!(
        { type: "library:switch", mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) } as never,
        ctx
    )
const asBefore = async <T>(move: () => Promise<T>): Promise<T> => {
    const [progress, events] = [await db.progress.toArray(), await db.historyEvents.toArray()]
    const moved = await move()
    await db.progress.clear()
    await db.progress.bulkPut(progress)
    await db.historyEvents.bulkPut(events)
    return moved
}
const changeSourceAsBefore: Move = site => asBefore(() => changeSource(site))
const changeSourceToOwnIds: Move = site => {
    isUnderOwnId = true
    return changeSource(site)
}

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
    alsoListed = () => []
    isUnderOwnId = false
    await clear()
})

afterEach(() => vi.useRealTimers())

describe.each([
    ["in this version", changeSource],
    ["to a source that files its chapters under its own id", changeSourceToOwnIds],
    ["in version 0.35.3", changeSourceAsBefore]
])("what was read before a title was moved %s is counted once", (_version, changeSource) => {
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
        const { chapterId } = (await db.progress.toArray()).find(row => row.chapterId.endsWith(":3"))!
        await saveProgress({
            mangaId: ID,
            chapterId,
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

// That version knew a reading by its chapter alone, so everything read before the move came in a second time.
describe("what version 0.35.3 took twice from the copy of a moved title is counted once again", () => {
    const twice = [...READ, ...READ].sort()
    const doubled: Record<string, (moved: unknown, former: unknown) => Promise<unknown>> = {
        "it took the copy": moved => importAs0353(moved),
        "it took the copy and moved the title too": async moved => {
            await importAs0353(moved)
            await changeSourceAsBefore()
        },
        "it had moved the title too": async moved => {
            await changeSourceAsBefore()
            await importAs0353(moved)
        },
        "it took the copy, moved the title and took it again": async moved => {
            await importAs0353(moved)
            await changeSourceAsBefore()
            await importAs0353(moved)
        },
        "it had moved the title too and took a copy from before the move first": async (moved, former) => {
            await changeSourceAsBefore()
            await importAs0353(former)
            await importAs0353(moved)
        }
    }
    const libraries = async (way: string) => {
        await onOldSite()
        const [before, former] = [await library(), await copy()]
        await changeSource()
        const [here, moved] = [await library(), await copy()]
        await open(before)
        await doubled[way]!(moved, former)
        expect(await db.historyEvents.count()).toBe(twice.length)
        return { here, moved }
    }

    it.each(Object.keys(doubled))("where the title was moved, when it takes the copy of that device: %s", async way => {
        const { here } = await libraries(way)
        const back = await copy()
        await open(here)
        for (const _ of ["first", "second"]) {
            await take(back)
            expect(await seen()).toMatchObject(allOn("new"))
        }
    })

    it.each(Object.keys(doubled))("on that device, when it is updated and takes the copy again: %s", async way => {
        const { moved } = await libraries(way)
        for (const _ of ["first", "second"]) {
            await take(moved)
            expect(await seen()).toMatchObject(allOn("new"))
        }
    })

    it("on that device, when the update puts the title on one site", async () => {
        await libraries("it took the copy")
        await restoreSourceLink(ID)
        expect(await seen()).toMatchObject(allOn("new"))
    })

    it.each(["old", "new"] as const)("on that device, when it is moved to the site %s after the update", async site => {
        await libraries("it took the copy")
        await changeSource(site)
        expect(await seen()).toMatchObject(allOn(site))
    })

    it("but two uploads read at one moment stay two", async () => {
        const upload = { ...list("old", 1)[0]!, id: "old:1-b", url: at("old", "/1-b") }
        alsoListed = site => (site === "old" ? [upload] : [])
        await onOldSite()
        await db.chapters.put(upload)
        await db.historyEvents.add({ mangaId: ID, chapterId: upload.id, type: "completed", occurredAt: 2001 })
        await changeSource()
        expect((await seen()).events).toEqual(["completed 1", ...READ])
    })
})

// That version left the chapters of such a source under the source's own id of the series, also in the files it wrote.
describe("what was read on a source that files under its own id, in a library or a file of version 0.35.3", () => {
    const READ_THERE = [4, 5, 6]
    const readOn = async (site: Site, numbers: number[]) => {
        const mark = { mangaId: ID, pageIndex: 0, pageCount: 1, completed: true }
        for (const n of numbers) await saveProgress({ ...mark, chapterId: `${site}:${n}`, updatedAt: 4000 + n })
    }
    const change = async (site: Site) => {
        const page = { mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) }
        const moved = titleSourcesHandlers["title:source-change"]!({ type: "title:source-change", ...page }, ctx)
        return ((await moved) as { backupId: number }).backupId
    }
    const under = async (site: Site) => db.chapters.where("mangaId").equals(ownId(site)).toArray()
    const movedAsBefore: Move = async (site = "new") => {
        const left = await under("new")
        await changeSourceAsBefore(site)
        await db.chapters
            .where("mangaId")
            .equals(ID)
            .modify({ mangaId: ownId(site) })
        await db.chapters.bulkPut(left)
    }
    const allOf = (site: Site, numbers: number[]) => ({
        events: numbers.flatMap(n => [`completed ${n}`, `started ${n}`]).sort(),
        progress: numbers.map(n => `${site}:${n} 0 true`),
        stats: { completedChapters: numbers.length }
    })
    const listed = async () => {
        const rows = await db.chapters.where("mangaId").equals(ID).toArray()
        return { sites: [...new Set(rows.map(row => row.sourceId))], last: Math.max(...rows.map(row => row.sortKey)) }
    }

    beforeEach(async () => {
        isUnderOwnId = true
        await onOldSite()
        await clearHistory()
        await movedAsBefore()
        await readOn("new", READ_THERE)
        expect(await under("new")).toHaveLength(12)
    })

    it.each(["third", "old"] as const)("counts once when its file is taken after a move on to %s", async site => {
        const file = await copy()
        await change(site)
        for (const _ of ["first", "second"]) {
            await take(file)
            expect(await seen()).toMatchObject(allOf(site, READ_THERE))
            expect(await listed()).toEqual({ sites: [site], last: 12 })
        }
    })

    it.each(["third", "old"] as const)(
        "keeps its number when it was read there after the title was moved on to %s here",
        async site => {
            const [first, there] = [await copy(), await library()]
            await onOldSite()
            await clearHistory()
            await take(first)
            expect(await seen()).toMatchObject(allOf("new", READ_THERE))
            await change(site)
            const here = await library()
            await open(there)
            await readOn("new", [7, 8])
            const second = await copy()
            await open(here)
            for (const _ of ["first", "second"]) {
                await take(second)
                expect(await seen()).toMatchObject(allOf(site, [...READ_THERE, 7, 8]))
                expect(await listed()).toEqual({ sites: [site], last: 12 })
            }
        }
    )

    it.each(["on an empty device", "from a restore point"])("comes with the chapters of that site, %s", async way => {
        const [id, file] = [await createBackup("auto"), await copy()]
        await clearHistory()
        if (way === "from a restore point") {
            await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id }, ctx)
        } else {
            await clear()
            await take(file)
        }
        expect(await seen()).toMatchObject(allOf("new", READ_THERE))
        expect(await listed()).toEqual({ sites: ["new"], last: 12 })
    })

    it("keeps its number on an empty device when that version had moved the title on", async () => {
        await movedAsBefore("third")
        const file = await copy()
        await clear()
        await take(file)
        expect(await seen()).toMatchObject(allOf("third", READ_THERE))
        expect(await listed()).toEqual({ sites: ["third"], last: 12 })
    })

    it("counts once when the copy of a device that moved the title on is taken before the first update check", async () => {
        const there = await library()
        await change("third")
        const moved = await copy()
        await open(there)
        for (const _ of ["first", "second"]) {
            await take(moved)
            expect(await seen()).toMatchObject(allOf("third", READ_THERE))
            expect(await listed()).toEqual({ sites: ["third"], last: 12 })
        }
    })

    it("is joined by what that version took from a copy of the former site", async () => {
        const there = await library()
        await onOldSite()
        await clearHistory()
        await readOn("old", [1, 2])
        const former = await copy()
        await open(there)
        await importAs0353(former)
        await restoreSourceLink(ID)
        expect(await seen()).toMatchObject(allOf("new", [1, 2, ...READ_THERE]))
    })

    it("moves to the chapters an update check of that version left under the source's id", async () => {
        isUnderOwnId = false
        await onOldSite()
        const there = await library()
        await changeSource()
        const moved = await copy()
        await open(there)
        await importAs0353(moved)
        const ofNew = db.chapters.where("mangaId").equals(ID)
        await ofNew.and(row => row.sourceId === "new").modify({ mangaId: ownId("new") })
        await restoreSourceLink(ID)
        expect(await seen()).toMatchObject(allOn("new"))
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "new", latestChapterId: "new:12" })
        expect(new Set((await db.chapters.toArray()).map(row => row.sourceId))).toEqual(new Set(["new"]))
    })

    it("is back with the chapters of that site after Undo of the next move", async () => {
        const backupId = await change("third")
        await titleSourcesHandlers["title:source-undo"]!({ type: "title:source-undo", mangaId: ID, backupId }, ctx)
        expect(await seen()).toMatchObject(allOf("new", READ_THERE))
        expect(await listed()).toEqual({ sites: ["new"], last: 12 })
    })
})

describe.each([
    ["the title's id", false],
    ["its own id of the series", true]
])("what was read keeps its chapter when the title goes back from a source that files under %s", (_id, isOwn) => {
    beforeEach(() => {
        isUnderOwnId = isOwn
    })
    const moveAway = async (site: Site = "new") => {
        const request = { mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) }
        const moved = titleSourcesHandlers["title:source-change"]!({ type: "title:source-change", ...request }, ctx)
        return ((await moved) as { backupId: number }).backupId
    }
    const read = (chapterId: string, updatedAt: number, completed = false) =>
        saveProgress({ mangaId: ID, chapterId, pageIndex: 1, pageCount: 9, completed, updatedAt })

    const ways: Record<string, (backupId: number) => Promise<unknown>> = {
        "with Change source": () => changeSource("old"),
        "with Undo": async backupId =>
            titleSourcesHandlers["title:source-undo"]!({ type: "title:source-undo", mangaId: ID, backupId }, ctx)
    }
    const copies: Record<string, () => Promise<unknown[]>> = {
        "with no copy taken": async () => [],
        "after a copy from before the move": async () => [await copy()],
        "after copies of two devices": async () => {
            const [here, first] = [await library(), await copy()]
            await read("old:5", 3005)
            const further = await copy()
            await open(here)
            return [first, further, first]
        }
    }
    const table = Object.keys(ways).flatMap(way => Object.keys(copies).map(taken => [way, taken] as const))

    it("and goes along to the site it moves to first", async () => {
        await onOldSite()
        await moveAway()
        expect(await seen()).toMatchObject(allOn("new"))
    })

    it.each(Object.keys(ways))("also in a restore point and on an empty device, %s", async way => {
        await onOldSite()
        await ways[way]!(await moveAway())
        const [id, back] = [await createBackup("auto"), await copy()]
        await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id }, ctx)
        expect(await seen()).toMatchObject(allOn("old"))
        await clear()
        await take(back)
        expect(await seen()).toMatchObject(allOn("old"))
        await read("old:2", 6000, true)
        expect((await seen()).stats).toMatchObject({ completedChapters: 2 })
    })

    it.each(Object.keys(ways))("when version 0.35.3 had moved it, %s", async way => {
        await onOldSite()
        const backupId = await asBefore(() => moveAway())
        if (isOwn)
            await db.chapters
                .where("mangaId")
                .equals(ID)
                .modify({ mangaId: ownId("new") })
        await read("new:4", 4004)
        await ways[way]!(backupId)
        const { events, progress } = await seen()
        expect(events).toEqual([...READ, "started 4"].sort())
        expect(progress).toEqual([...allOn("old").progress, "old:4 1 false"])
    })

    it.each(Object.keys(ways))("in the language it was read in, %s", async way => {
        const inFrench = list("old", 12).map(row => ({
            ...row,
            id: `${row.id}:fr`,
            url: `${row.url}/fr`,
            language: "fr"
        }))
        alsoListed = site => (site === "old" ? inFrench : [])
        await onOldSite()
        await db.chapters.bulkPut(inFrench)
        await ways[way]!(await moveAway())
        expect(await seen()).toMatchObject(allOn("old"))
    })

    describe("with Undo, where the site has a number more than once", () => {
        const others = (ending: string, over: Partial<ChapterRecord> = {}) =>
            list("old", 10).map(row => ({ ...row, id: `${row.id}-${ending}`, url: `${row.url}-${ending}`, ...over }))
        const lists: Record<string, ChapterRecord[]> = {
            uploads: others("b"),
            languages: others("fr", { language: "fr" }),
            seasons: others("s2", { title: "Season 2" })
        }
        const reads: Record<string, string[]> = {
            "one of them": ["old:7"],
            "the other": ["old:7-"],
            "one after the other": ["old:7", "old:7-"],
            "the other first": ["old:7-", "old:7", "old:8"]
        }
        const cases = Object.keys(lists).flatMap(kind => Object.keys(reads).map(which => [kind, which] as const))
        const stored = async () => {
            const { lastReadChapterId, lastReadChapterNumber } = (await db.manga.get(ID))!
            const [events, progress] = [await db.historyEvents.toArray(), await db.progress.toArray()]
            return { lastReadChapterId, lastReadChapterNumber, events, progress }
        }
        const readThere = async (kind: string, which: string) => {
            const rows = lists[kind]!
            alsoListed = site => (site === "old" ? rows : [])
            await onOldSite()
            await db.chapters.bulkPut(rows)
            const ending = rows[0]!.id.split("-")[1]!
            const ids = reads[which]!.map(id => (id.endsWith("-") ? id + ending : id))
            for (const [i, id] of ids.entries()) await read(id, 3000 + i)
            return ids
        }

        it.each(cases)("%s, read %s", async (kind, which) => {
            await readThere(kind, which)
            const before = await stored()
            await ways["with Undo"]!(await moveAway())
            expect(await stored()).toEqual(before)
        })

        it.each(cases)("%s, read %s, and finished before the Undo", async (kind, which) => {
            const ids = await readThere(kind, which)
            const before = await stored()
            const backupId = await moveAway()
            await read("new:7", 5000, true)
            await ways["with Undo"]!(backupId)
            const { events, progress } = await stored()
            const last = ids.findLast(id => id.startsWith("old:7"))!
            expect(events.filter(event => event.occurredAt < 5000)).toEqual(before.events)
            expect(events.at(-1)).toMatchObject({ chapterId: last, type: "completed", occurredAt: 5000 })
            expect(progress.map(mark => mark.chapterId)).toEqual(before.progress.map(mark => mark.chapterId))
            expect(progress.find(mark => mark.chapterId === last)).toMatchObject({ completed: true })
        })

        it("and a history cleared before the Undo stays cleared", async () => {
            await readThere("uploads", "one after the other")
            const backupId = await moveAway()
            await clearHistory()
            await ways["with Undo"]!(backupId)
            expect(await stored()).toMatchObject({ events: [], progress: [] })
        })
    })

    // Of the three chapters read it has the third one only.
    describe("also over a site that lists only its newest chapters", () => {
        const routes = {
            "back from there": ["third", "old"],
            "over another one first": ["new", "third", "old"],
            "over another one after": ["third", "new", "old"],
            "there twice": ["new", "third", "new", "third", "old"],
            "and back to the one before": ["third", "new"]
        } satisfies Record<string, Site[]>
        const cases = Object.keys(routes) as (keyof typeof routes)[]
        const onThird = { ...allOn("third"), progress: ["1 true", "2 true", "3 false"] }
        const numbered = async () => {
            const numbers = new Map((await db.chapters.toArray()).map(row => [row.id, row.sortKey]))
            const progress = await db.progress.toArray()
            return {
                ...(await seen()),
                progress: progress.map(mark => `${numbers.get(mark.chapterId)} ${mark.completed}`).sort()
            }
        }

        it.each(cases)("%s", async route => {
            await onOldSite()
            for (const site of routes[route]) await changeSource(site)
            const last = routes[route].at(-1)!
            expect(await seen()).toMatchObject(allOn(last))
            expect(new Set((await db.chapters.toArray()).map(row => row.sourceId))).toEqual(new Set([last]))
            await read(`${last}:1`, 5000, true)
            expect(await seen()).toMatchObject({ events: READ, stats: { completedChapters: 2 } })
        })

        it.each(["from the first site", "over another one"])("and while it is there, %s", async way => {
            await onOldSite()
            if (way === "over another one") await changeSource()
            await changeSource("third")
            expect(await numbered()).toMatchObject(onThird)
        })

        it("with Undo of the last change, then of both", async () => {
            await onOldSite()
            const [first, second] = [await moveAway(), await moveAway("third")]
            await ways["with Undo"]!(second)
            expect(await seen()).toMatchObject(allOn("new"))
            await ways["with Undo"]!(first)
            expect(await seen()).toMatchObject(allOn("old"))
        })

        it("with Undo of the first change only", async () => {
            await onOldSite()
            const first = await moveAway()
            await moveAway("third")
            await ways["with Undo"]!(first)
            expect(await seen()).toMatchObject(allOn("old"))
        })

        it.each(cases)("%s, with a copy of every step taken on another device", async route => {
            await onOldSite()
            const [there, copies] = [await library(), [await copy()]]
            for (const site of routes[route]) {
                await changeSource(site)
                copies.push(await copy())
            }
            const last = routes[route].at(-1)!
            const here = await library()
            await open(there)
            for (const envelope of [...copies, copies[1]!, copies.at(-1)!]) {
                await take(envelope)
                expect(await numbered()).toMatchObject(onThird)
            }
            const back = await copy()
            await open(here)
            await take(back)
            expect(await seen()).toMatchObject(allOn(last))
        })
    })

    it.each(table)("%s, %s", async (way, taken) => {
        await onOldSite()
        const envelopes = await copies[taken]!()
        const backupId = await moveAway()
        for (const envelope of envelopes) await take(envelope)
        await read("new:4", 4004)
        await ways[way]!(backupId)

        const others = envelopes.length === 3 ? [4, 5] : [4]
        const { events, progress, stats } = await seen()
        expect(events).toEqual([...READ, ...others.map(number => `started ${number}`)].sort())
        expect(progress).toEqual([...allOn("old").progress, ...others.map(number => `old:${number} 1 false`)])
        expect(stats).toMatchObject({ completedChapters: 2 })
        expect(new Set((await db.chapters.toArray()).map(row => row.sourceId))).toEqual(new Set(["old"]))
    })
})

describe("a title that a device on version 0.35.3 follows to another site", () => {
    // That version recorded a chapter read on a built-in site under the id of the title.
    const visited = (n: number): ChapterRecord => ({ ...list("new", 12)[n - 1]!, id: `${ID}:ext:ch-${n}` })
    const READ_THERE = [6, 7, 8]
    const once = {
        events: READ_THERE.flatMap(n => [`completed ${n}`, `started ${n}`]).sort(),
        stats: { completedChapters: 3 }
    }

    it("counts what was read there once after it went back and files went both ways", async () => {
        await onOldSite()
        await clearHistory()
        let here = await library()
        await changeSourceAsBefore()
        await db.chapters.bulkPut(READ_THERE.map(visited))
        for (const n of READ_THERE) {
            const mark = { mangaId: ID, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 4000 + n }
            await saveProgress({ ...mark, chapterId: visited(n).id })
        }
        const away = await copy()
        await changeSourceAsBefore("old")
        const back = await copy()
        const there = await library()

        await open(here)
        await take(away)
        await changeSource("old")
        await take(back)
        expect(await seen()).toMatchObject(once)
        const fromHere = await copy()
        here = await library()

        await open(there)
        await importAs0353(fromHere)
        const both = await copy()
        await open(here)
        for (const _ of ["first", "second"]) {
            await take(both)
            expect(await seen()).toMatchObject(once)
        }
    })

    it("goes along with a move the other device made before the update put it on one site", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        const wait = () => vi.setSystemTime(Date.now() + 60_000)
        await onOldSite()
        const there = await library()
        wait()
        await changeSource()
        const first = await copy()
        wait()
        await changeSource("third")
        const [here, second] = [await library(), await copy()]

        await open(there)
        await importAs0353(first)
        wait()
        await restoreSourceLink(ID)
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "new" })
        const repaired = await copy()
        wait()
        await take(second)
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "third" })
        expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceId: "third" })
        await open(here)
        await take(repaired)
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "third" })
    })
})

describe("two titles on one series", () => {
    const SIDE = "side:manga:moon"

    it("each keep the chapters read when a file lists them under the one that has moved away here", async () => {
        await onOldSite()
        await clearHistory()
        const page = { sourceId: "old", sourceMangaId: "moon" }
        await db.manga.put({ ...(await db.manga.get(ID))!, id: SIDE, title: "Moon Garden 2" })
        await db.sourceLinks.put({ ...page, mangaId: SIDE, url: at("old"), addedAt: 1000, updatedAt: 3000 })
        const here = await library()
        const mark = { pageIndex: 0, pageCount: 1, completed: true, updatedAt: 4000 }
        await saveProgress({ ...mark, mangaId: SIDE, chapterId: "old:2" })
        const file = await copy()
        await open(here)
        await changeSource()
        for (const _ of ["first", "second"]) {
            await take(file)
            expect((await seen()).events).toEqual(["completed 2", "started 2"])
            expect(await db.chapters.get("old:2")).toMatchObject({ mangaId: SIDE, sortKey: 2 })
            expect(await db.chapters.where("mangaId").equals(ID).count()).toBe(12)
        }
    })
})
