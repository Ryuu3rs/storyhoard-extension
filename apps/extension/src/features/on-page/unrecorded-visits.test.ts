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

    it("stay open for others while a caller waits for its turn, and are its own once the tab has moved on", async () => {
        const worker = await freshWorker()
        await worker.noteVisit(1, PAGE, false)
        await worker.noteVisit(2, PAGE, false)
        await worker.noteVisit(3, PAGE, false)
        let start = () => {}
        const turn = new Promise<void>(resolve => (start = resolve))
        const waiting = [1, 2, 3].map(id => worker.takeVisit(id, PAGE, turn))
        expect((await worker.takeVisit(1, PAGE))?.()).toBe(true)
        await worker.noteVisit(2, NEXT, false)
        expect((await (await freshWorker()).takeVisit(3, PAGE))?.()).toBe(true)
        start()
        const [taken, movedOn] = await Promise.all(waiting)
        expect([taken, movedOn?.()]).toEqual([undefined, true])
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

    it("comes before every removal a later worker hears of", async () => {
        const first = await freshWorker()
        for (const id of [2, 3, 4]) await first.noteVisit(id, OTHER, false)
        await first.noteVisit(1, PAGE, false)
        await (await freshWorker()).noteTitlesRemoved([TITLE])
        expect((await (await freshWorker()).takeVisit(1, PAGE))?.()).toBe(false)
    })

    it("is the tab, page, order and two flags, without query or fragment, until the tab leaves or closes", async () => {
        const { forgetVisit, noteTitlesRemoved, noteVisit } = await freshWorker()
        const order = expect.any(Number)
        await noteVisit(1, `${PAGE}?token=abc&ch=9#/route?key=def`, false)
        await noteVisit(2, OTHER, true)
        await noteTitlesRemoved([TITLE])
        expect(await stored()).toEqual({
            openChapterPages: [
                [1, { page: PAGE, order, recorded: false, titleRemoved: true }],
                [2, { page: OTHER, order, recorded: true }]
            ]
        })
        await noteVisit(1, NEXT, false)
        expect(await stored()).toEqual({
            openChapterPages: [
                [1, { page: NEXT, order, recorded: false }],
                [2, { page: OTHER, order, recorded: true }]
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
    async function removedWhile(change: (worker: Worker) => Promise<unknown>, noted = true): Promise<Worker> {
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
        for (const title of [...others, TITLE]) await noteTitlesRemoved([title], listing)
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
        await first.noteTitlesRemoved([others[0]!], listing)
        const opened = first.tabChange(tabId, `${PAGE}#p2`)
        await first.noteTitlesRemoved([TITLE], listing)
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
        await noteTitlesRemoved([others[0]!], listing)
        tabChange(1, url)
        await noteTitlesRemoved([TITLE], listing)
        expect(await stored()).toEqual({})
    })

    it("ask again after the browser did not answer", async () => {
        openTabs = [{ id: 1, url: PAGE }]
        const { noteTitlesRemoved, tabListing } = await freshWorker()
        vi.mocked(fakeBrowser.tabs.query).mockRejectedValueOnce(new Error("busy"))
        const listing = tabListing()
        await noteTitlesRemoved([others[0]!], listing)
        await noteTitlesRemoved([TITLE], listing)
        expect(await stored()).toMatchObject({ openChapterPages: [[1, { titleRemoved: true }]] })
    })
})

describe("a browser that starts with its tabs restored", () => {
    async function browserStarts() {
        await fakeBrowser.storage.session.clear()
        const worker = await freshWorker()
        return { worker, started: worker.startVisits() }
    }

    it("has no page in them that may add a title, in a later worker either, until the tab goes on", async () => {
        openTabs = [
            { id: 1, url: `${PAGE}?ch=9#p3` },
            { id: 2, url: "https://news.example/today" },
            { id: 3, url: NEXT, incognito: true }
        ]
        const { worker, started } = await browserStarts()
        expect((await worker.noteVisit(1, PAGE, true))()).toBe(false)
        await started
        expect(await stored()).toEqual({
            openChapterPages: [[1, { page: PAGE, order: 0, recorded: true, titleRemoved: true }]]
        })
        const next = await freshWorker()
        await next.startVisits()
        expect((await next.visitMayAdd(1, PAGE))()).toBe(false)
        expect((await next.noteVisit(1, NEXT, true))()).toBe(true)
    })

    it("tells them from a chapter opened while a later worker starts", async () => {
        const { started } = await browserStarts()
        await started
        await (await freshWorker()).noteVisit(1, PAGE, false)
        const next = await freshWorker()
        openTabs = [
            { id: 1, url: PAGE },
            { id: 2, url: OTHER }
        ]
        await next.startVisits()
        expect((await next.takeVisit(1, PAGE))?.()).toBe(true)
        expect((await next.noteVisit(2, OTHER, true))()).toBe(true)
    })

    it.each([
        ["its tabs", () => vi.mocked(fakeBrowser.tabs.query).mockRejectedValue(new Error("no tabs"))],
        [
            "its session storage",
            () => vi.spyOn(fakeBrowser.storage.session, "get").mockRejectedValueOnce(new Error("no storage"))
        ]
    ])("goes on when it does not give %s", async (_what, fail) => {
        const worker = await freshWorker()
        fail()
        await worker.startVisits()
        expect((await worker.noteVisit(1, PAGE, true))()).toBe(true)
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

    it.each([
        ["not listed yet", []],
        ["listed already", [{ id: 1, url: PAGE }]]
    ])("count by which was heard first, not by which is handled first, the tab %s", async (_how, tabs) => {
        openTabs = tabs
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        const removing = noteTitlesRemoved([TITLE])
        const noting = noteVisit(1, PAGE, false)
        await removing
        expect((await noting)()).toBe(true)
        await noteVisit(1, `${PAGE}#p2`, false)
        await noteTitlesRemoved([TITLE])
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })
})
