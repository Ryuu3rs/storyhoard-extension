import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()

const PAGE = "https://reader.example/manga/demo-title/chapter-2"
const NEXT = "https://reader.example/manga/demo-title/chapter-3"
const OTHER = "https://reader.example/manga/other-title/chapter-2"
const TITLE = { id: "reader.example:manga:demo-title", sourceId: "reader.example" }

type OpenTab = { id: number; url: string; incognito?: boolean }
let openTabs: OpenTab[] = []

// A worker of its own: everything held in memory is gone, storage.session is not.
async function freshWorker() {
    await stored()
    vi.resetModules()
    return await import("./unrecorded-visits")
}

async function stored(): Promise<Record<string, unknown>> {
    await new Promise(resolve => setTimeout(resolve, 0))
    return await fakeBrowser.storage.session.get()
}

beforeEach(() => {
    fakeBrowser.reset()
    openTabs = []
    vi.spyOn(fakeBrowser.tabs, "query").mockImplementation(async () => openTabs as never)
})

describe("visits nothing has recorded yet", () => {
    it("are handed out once, to the first that asks", async () => {
        const { noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        const [first, second] = await Promise.all([takeVisit(1, PAGE), takeVisit(1, PAGE)])
        expect([first?.(), second]).toEqual([true, undefined])
    })

    it("are the same visit while only the fragment changes, and a new one on another page", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        await noteVisit(1, `${PAGE}#p4`, false)
        expect((await takeVisit(1, `${PAGE}#p4`))?.()).toBe(false)
        await noteVisit(1, `${PAGE}#p5`, false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
        await noteVisit(1, NEXT, false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
        expect((await takeVisit(1, NEXT))?.()).toBe(true)
    })

    it("learn of a removal after they were handed out", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        const mayAdd = await takeVisit(1, PAGE)
        expect(mayAdd?.()).toBe(true)
        await noteTitlesRemoved([TITLE])
        expect(mayAdd?.()).toBe(false)
    })

    it("are forgotten with their tab", async () => {
        const { forgetVisit, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await forgetVisit(1)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
    })

    it("work without open tabs to ask for, and past a damaged record", async () => {
        await fakeBrowser.storage.session.set({ openChapterPages: "not a list" })
        vi.mocked(fakeBrowser.tabs.query).mockRejectedValue(new Error("no tabs"))
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })
})

describe("what outlasts the worker", () => {
    it("is a visit nothing recorded, handed out once however often the worker stops", async () => {
        await (await freshWorker()).noteVisit(1, PAGE, false)
        await freshWorker()
        const worker = await freshWorker()
        expect((await worker.takeVisit(1, PAGE))?.()).toBe(true)
        expect(await (await freshWorker()).takeVisit(1, PAGE)).toBeUndefined()
    })

    it("is that the page's title was removed", async () => {
        const first = await freshWorker()
        await first.noteVisit(1, PAGE, false)
        await first.noteVisit(2, OTHER, false)
        await (await freshWorker()).noteTitlesRemoved([TITLE])
        const worker = await freshWorker()
        expect((await worker.takeVisit(1, PAGE))?.()).toBe(false)
        expect((await worker.takeVisit(2, OTHER))?.()).toBe(true)
    })

    it("is when the page was opened, against a removal another device made earlier", async () => {
        await (await freshWorker()).noteVisit(1, PAGE, false)
        await (await freshWorker()).noteTitlesRemoved([TITLE], Date.now() - 60_000)
        expect((await (await freshWorker()).takeVisit(1, PAGE))?.()).toBe(true)
    })

    it("is the tab, page, time and two flags, without query or fragment, until the tab leaves or closes", async () => {
        const { forgetVisit, noteTitlesRemoved, noteVisit, tabChange } = await freshWorker()
        const changedAt = (at: number) => ({ ...tabChange(1, PAGE), at })
        await noteVisit(1, `${PAGE}?token=abc&ch=9#/route?key=def`, false, changedAt(1000))
        await noteVisit(2, OTHER, true, changedAt(2000))
        await noteTitlesRemoved([TITLE], 3000)
        expect(await stored()).toEqual({
            openChapterPages: [
                [1, { page: PAGE, at: 1000, recorded: false, titleRemoved: true }],
                [2, { page: OTHER, at: 2000, recorded: true }]
            ]
        })
        await noteVisit(1, NEXT, false, changedAt(4000))
        expect(await stored()).toEqual({
            openChapterPages: [
                [1, { page: NEXT, at: 4000, recorded: false }],
                [2, { page: OTHER, at: 2000, recorded: true }]
            ]
        })
        await forgetVisit(1)
        await forgetVisit(2)
        expect(await stored()).toEqual({ openChapterPages: [] })
    })

    it("is written once for a page however often its address changes, and once more when it is recorded", async () => {
        const { forgetVisit, noteVisit, takeVisit } = await freshWorker()
        const set = vi.spyOn(fakeBrowser.storage.session, "set")
        await noteVisit(1, PAGE, false)
        for (const hash of ["#p2", "#p3", "?page=4"]) await noteVisit(1, `${PAGE}${hash}`, false)
        await forgetVisit(2)
        await stored()
        expect(set).toHaveBeenCalledTimes(1)
        await takeVisit(1, PAGE)
        await takeVisit(1, PAGE)
        await noteVisit(1, `${PAGE}#p5`, true)
        await stored()
        expect(set).toHaveBeenCalledTimes(2)
        set.mockRestore()
    })

    it("has the removal before the caller goes on to delete the title", async () => {
        const { noteTitlesRemoved, noteVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await stored()
        const write = fakeBrowser.storage.session.set
        const set = vi.spyOn(fakeBrowser.storage.session, "set").mockImplementation(async items => {
            await new Promise(resolve => setTimeout(resolve, 20))
            await write(items)
        })
        await noteTitlesRemoved([TITLE])
        set.mockRestore()
        const { openChapterPages } = await fakeBrowser.storage.session.get("openChapterPages")
        expect(openChapterPages).toMatchObject([[1, { titleRemoved: true }]])
    })

    it("is nothing when a removal cannot be written, so the visit is lost and the title stays gone", async () => {
        const { noteTitlesRemoved, noteVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await stored()
        const set = vi.spyOn(fakeBrowser.storage.session, "set").mockRejectedValue(new Error("full"))
        await noteTitlesRemoved([TITLE])
        set.mockRestore()
        expect(await stored()).toEqual({})
        expect(await (await freshWorker()).takeVisit(1, PAGE)).toBeUndefined()
    })

    it.each([
        ["before the removal", async (worker: Worker) => worker],
        ["after the removal", async () => await freshWorker()]
    ])("keeps a rewritten fragment from starting a new visit, the worker stopped %s", async (_when, thenWorker) => {
        openTabs = [{ id: 1, url: PAGE }]
        await (await freshWorker()).noteVisit(1, PAGE, false)
        let worker = await freshWorker()
        await worker.noteTitlesRemoved([TITLE])
        worker = await thenWorker(worker)
        await worker.noteVisit(1, `${PAGE}#p4`, false)
        expect((await worker.takeVisit(1, PAGE))?.()).toBe(false)
    })

    it("leaves private windows out", async () => {
        openTabs = [{ id: 1, url: PAGE, incognito: true }]
        const { noteTitlesRemoved } = await freshWorker()
        await noteTitlesRemoved([TITLE])
        expect(await stored()).toEqual({})
    })
})

describe("a tab that changes while a removal looks its title up", () => {
    async function removedWhile(change: (worker: Worker) => Promise<void>, noted = true): Promise<Worker> {
        const worker = await freshWorker()
        const { db } = await import("../../core/db/database")
        openTabs = [{ id: 1, url: PAGE }]
        if (noted) await worker.noteVisit(1, PAGE, false)
        const lookup = vi.spyOn(db.archProfiles, "get").mockImplementationOnce((async () => {
            await change(worker)
        }) as never)
        await worker.noteTitlesRemoved([TITLE])
        expect(lookup).toHaveBeenCalled()
        lookup.mockRestore()
        return await freshWorker()
    }

    it("keeps the page it moved on to", async () => {
        const worker = await removedWhile(({ noteVisit }) => noteVisit(1, NEXT, false))
        expect((await worker.takeVisit(1, NEXT))?.()).toBe(true)
    })

    it("is not kept once it closed", async () => {
        await removedWhile(({ forgetVisit }) => forgetVisit(1))
        expect(await stored()).toEqual({ openChapterPages: [] })
    })

    it("may not add the title when its page is noted only then", async () => {
        const worker = await removedWhile(({ noteVisit }) => noteVisit(1, PAGE, false), false)
        expect((await worker.takeVisit(1, PAGE))?.()).toBe(false)
    })
})

describe("removals that share one listing of the open tabs", () => {
    const others = Array.from({ length: 50 }, (_, i) => ({ id: `reader.example:manga:shelf-${i}` }))

    it("list the tabs once, and write only when one matches a tab", async () => {
        openTabs = [
            { id: 1, url: PAGE },
            { id: 2, url: OTHER }
        ]
        const { noteTitlesRemoved, tabListing } = await freshWorker()
        vi.mocked(fakeBrowser.tabs.query).mockClear()
        const set = vi.spyOn(fakeBrowser.storage.session, "set")
        const listing = tabListing()
        for (const title of [...others, TITLE]) await noteTitlesRemoved([title], undefined, listing)
        expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
        expect(set).toHaveBeenCalledTimes(1)
        set.mockRestore()
        expect(await stored()).toMatchObject({ openChapterPages: [[1, { page: PAGE, titleRemoved: true }]] })
    })

    it.each([
        ["a new tab", 2],
        ["a tab that showed another page", 1]
    ])("count a page opened in %s since, though it is only noted later", async (_where, tabId) => {
        openTabs = [{ id: 1, url: OTHER }]
        const first = await freshWorker()
        const listing = first.tabListing()
        await first.noteTitlesRemoved([others[0]!], undefined, listing)
        const opened = first.tabChange(tabId, `${PAGE}#p2`)
        await first.noteTitlesRemoved([TITLE], undefined, listing)
        expect(await stored()).toMatchObject({ openChapterPages: [[tabId, { page: PAGE, titleRemoved: true }]] })
        await first.noteVisit(tabId, `${PAGE}#p2`, false, opened)
        const next = await freshWorker()
        await next.noteVisit(tabId, `${PAGE}#p3`, false)
        expect((await next.takeVisit(tabId, PAGE))?.()).not.toBe(true)
    })

    it.each([
        ["closed", undefined],
        ["went to another page", NEXT.replace("demo-title", "third-title")]
    ])("keep nothing of a tab that %s since", async (_what, url) => {
        openTabs = [{ id: 1, url: PAGE }]
        const { noteTitlesRemoved, tabChange, tabListing } = await freshWorker()
        const listing = tabListing()
        await noteTitlesRemoved([others[0]!], undefined, listing)
        tabChange(1, url)
        await noteTitlesRemoved([TITLE], undefined, listing)
        expect(await stored()).toEqual({})
    })

    it("ask again after the browser did not answer", async () => {
        openTabs = [{ id: 1, url: PAGE }]
        const { noteTitlesRemoved, tabListing } = await freshWorker()
        vi.mocked(fakeBrowser.tabs.query).mockRejectedValueOnce(new Error("busy"))
        const listing = tabListing()
        await noteTitlesRemoved([others[0]!], undefined, listing)
        await noteTitlesRemoved([TITLE], undefined, listing)
        expect(await stored()).toMatchObject({ openChapterPages: [[1, { titleRemoved: true }]] })
    })
})

describe("a worker that handles a page late", () => {
    it("keeps nothing of a tab that closed meanwhile", async () => {
        const { forgetVisit, noteVisit, tabChange } = await freshWorker()
        const opened = tabChange(1, PAGE)
        await forgetVisit(1)
        await noteVisit(1, PAGE, false, opened)
        expect(await stored()).toEqual({})
    })

    it("keeps the page the tab went to last", async () => {
        const { noteVisit, tabChange, takeVisit } = await freshWorker()
        const opened = tabChange(1, PAGE)
        await noteVisit(1, NEXT, false)
        await noteVisit(1, PAGE, false, opened)
        expect((await takeVisit(1, NEXT))?.()).toBe(true)
    })

    it("still follows the tab after the computer's clock was set back", async () => {
        const { noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000)
        await noteVisit(1, NEXT, false)
        clock.mockRestore()
        expect((await takeVisit(1, NEXT))?.()).toBe(true)
    })

    it("counts the page as opened before a title of it was removed", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, OTHER, false)
        openTabs = [{ id: 1, url: PAGE }]
        await noteTitlesRemoved([TITLE])
        await noteVisit(1, PAGE, false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
    })
})

describe("a tab the browser gives another number", () => {
    const elsewhere = { id: "shelf.example:manga:demo" }
    it.each([
        ["with a mark of its own", true],
        ["that has none", false]
    ])("%s still may not add a title removed after the tabs were listed", async (_what, noted) => {
        openTabs = [{ id: 1, url: PAGE }]
        const { moveVisit, noteTitlesRemoved, noteVisit, tabListing, takeVisit } = await freshWorker()
        if (noted) await noteVisit(1, PAGE, false)
        const listing = tabListing()
        await noteTitlesRemoved([elsewhere], Date.now(), listing)
        openTabs = [{ id: 2, url: PAGE }]
        await moveVisit(2, 1)
        await noteTitlesRemoved([TITLE], Date.now(), listing)
        await noteVisit(2, `${PAGE}#p4`, false)
        expect((await takeVisit(2, `${PAGE}#p4`))?.() ?? false).toBe(false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
    })

    it("keeps its visit, also across numbers and a stopped worker", async () => {
        const first = await freshWorker()
        await first.noteVisit(1, PAGE, false)
        await first.moveVisit(2, 1)
        await first.moveVisit(3, 2)
        const { takeVisit } = await freshWorker()
        expect(await takeVisit(1, PAGE)).toBeUndefined()
        expect(await takeVisit(2, PAGE)).toBeUndefined()
        expect((await takeVisit(3, PAGE))?.()).toBe(true)
    })
})

describe("a page the browser tells of while it lists the tabs", () => {
    const OTHER_TITLE = { id: "reader.example:manga:other-title" }
    // The tab went from PAGE to OTHER; the list is from before that, or the event from before the list.
    async function toldWhileListed(title: { id: string }, landsOn: string) {
        const { noteTitlesRemoved, noteVisit, tabChange, takeVisit } = await freshWorker()
        let told: ReturnType<typeof tabChange> | undefined
        vi.mocked(fakeBrowser.tabs.query).mockImplementationOnce((async () => {
            told = tabChange(1, OTHER)
            return [{ id: 1, url: PAGE }]
        }) as never)
        await noteTitlesRemoved([title])
        await noteVisit(1, landsOn, false, landsOn === OTHER ? told : tabChange(1, landsOn))
        return (await takeVisit(1, landsOn))?.() ?? false
    }

    it("counts as open, and so does the one in the list", async () => {
        expect(await toldWhileListed(OTHER_TITLE, OTHER)).toBe(false)
        expect(await toldWhileListed(TITLE, PAGE)).toBe(false)
    })

    it("may still add its title when another was removed", async () => {
        expect(await toldWhileListed(TITLE, OTHER)).toBe(true)
        expect(await toldWhileListed(OTHER_TITLE, PAGE)).toBe(true)
    })
})

describe("a page the reader left and came back to before the worker handled either", () => {
    async function leftAndBack(removedAfter: boolean) {
        const before = await freshWorker()
        await before.noteVisit(1, PAGE, false)
        await before.noteTitlesRemoved([TITLE])
        const { noteTitlesRemoved, noteVisit, tabChange, takeVisit } = await freshWorker()
        await new Promise(resolve => setTimeout(resolve, 5))
        tabChange(1, PAGE)
        const left = tabChange(1, NEXT)
        const back = tabChange(1, PAGE)
        const turned = tabChange(1, `${PAGE}#p2`)
        if (removedAfter) await noteTitlesRemoved([TITLE])
        await noteVisit(1, NEXT, false, left)
        await noteVisit(1, PAGE, false, back)
        await noteVisit(1, `${PAGE}#p2`, false, turned)
        return (await takeVisit(1, PAGE))?.() ?? false
    }

    it("is a new visit, which may add a title removed before it", async () => {
        expect(await leftAndBack(false)).toBe(true)
    })

    it("may not add a title removed after it came back", async () => {
        expect(await leftAndBack(true)).toBe(false)
    })

    it("counts from when it was opened, not from when the tab before it closed", async () => {
        const { forgetVisit, noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        await forgetVisit(1)
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000)
        await noteVisit(1, PAGE, false)
        clock.mockRestore()
        await noteTitlesRemoved([TITLE], Date.now() - 60_000)
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })
})

type Worker = Awaited<ReturnType<typeof freshWorker>>

describe("a removed title and a page opened before", () => {
    const address = (path: string) => `https://reader.example${path}`
    const elsewhere = "https://elsewhere.example/manga/demo-title"
    it.each([
        ["under its detected id", { id: "detected:reader.example:manga:demo-title" }, false],
        ["under the site's id", TITLE, false],
        ["whose slug had another hash", { id: "reader.example:manga:demo-title-3f9c2b71" }, false],
        ["stored under an id of its own", { id: "old:manga:77", mangaUrl: address("/manga/demo-title") }, false],
        [
            "known only by its last link",
            { id: "old:manga:77", sourceUrl: address("/manga/demo-title/chapter-1") },
            false
        ],
        [
            "read on the www address",
            { id: "old:manga:77", mangaUrl: "https://www.reader.example/manga/demo-title" },
            false
        ],
        ["whose id names no site", { id: "old:manga:demo-title" }, false],
        ["moved to another site since", { ...TITLE, sourceId: "elsewhere.example", mangaUrl: elsewhere }, false],
        ["of another series", { id: "reader.example:manga:other-title" }, true],
        ["of the same name, its address on another site", { id: "x:manga:demo-title", mangaUrl: elsewhere }, true],
        ["of the same name, its id naming another site", { id: "elsewhere.example:manga:demo-title" }, true],
        ["of the same name, detected on another site", { id: "detected:elsewhere.example:manga:demo-title" }, true]
    ])("decide by site and series for a title %s", async (_what, title, mayAdd) => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([title])
        expect((await takeVisit(1, PAGE))?.()).toBe(mayAdd)
    })

    it("counts only a removal made after the page was opened", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE], Date.now() - 60_000)
        expect((await takeVisit(1, PAGE))?.()).toBe(true)
    })
})
