import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"

vi.stubGlobal("browser", fakeBrowser)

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
        await fakeBrowser.storage.session.set({ removedTitlePages: "not a list" })
        vi.mocked(fakeBrowser.tabs.query).mockRejectedValue(new Error("no tabs"))
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })
})

describe("what outlasts the worker", () => {
    it("is nothing of a visit, which is lost and not recorded", async () => {
        const first = await freshWorker()
        await first.noteVisit(1, PAGE, false)
        expect(await stored()).toEqual({})
        const second = await freshWorker()
        expect(await second.takeVisit(1, PAGE)).toBeUndefined()
    })

    it("is the tab and page of a removed title, without query or fragment, until the tab leaves it", async () => {
        const { forgetVisit, noteTitlesRemoved, noteVisit } = await freshWorker()
        await noteVisit(1, `${PAGE}?token=abc&ch=9#/route?key=def`, false)
        await noteVisit(2, OTHER, false)
        await noteVisit(3, PAGE, true)
        await noteTitlesRemoved([TITLE])
        expect(await stored()).toEqual({
            removedTitlePages: [
                [1, PAGE],
                [3, PAGE]
            ]
        })
        await noteVisit(1, NEXT, false)
        expect(await stored()).toEqual({ removedTitlePages: [[3, PAGE]] })
        await forgetVisit(3)
        expect(await stored()).toEqual({ removedTitlePages: [] })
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
        expect(await worker.takeVisit(1, PAGE)).toBeUndefined()
    })

    it("leaves private windows out", async () => {
        openTabs = [{ id: 1, url: PAGE, incognito: true }]
        const { noteTitlesRemoved } = await freshWorker()
        await noteTitlesRemoved([TITLE])
        expect(await stored()).toEqual({})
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
