import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"

vi.stubGlobal("browser", fakeBrowser)

const PAGE = "https://reader.example/manga/demo-title/chapter-2"
const NEXT = "https://reader.example/manga/demo-title/chapter-3"
const TITLE = { id: "reader.example:manga:demo-title", sourceId: "reader.example" }

// A worker of its own: everything held in memory is gone, storage.session is not.
async function freshWorker() {
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.resetModules()
    return await import("./unrecorded-visits")
}

beforeEach(() => fakeBrowser.reset())

describe("visits nothing has recorded yet", () => {
    it("are handed out once, to the first that asks", async () => {
        const { noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        expect(await Promise.all([takeVisit(1, PAGE), takeVisit(1, PAGE)])).toEqual([{ mayAdd: true }, undefined])
    })

    it("are still known, recorded, removed or neither, after the worker was stopped", async () => {
        const first = await freshWorker()
        for (const tab of [1, 2, 3]) await first.noteVisit(tab, tab === 3 ? NEXT.replace("demo", "third") : PAGE, false)
        await first.takeVisit(2, PAGE)
        await first.noteTitlesRemoved([TITLE])
        const second = await freshWorker()
        expect(await second.takeVisit(1, PAGE)).toEqual({ mayAdd: false })
        expect(await second.takeVisit(2, PAGE)).toBeUndefined()
        expect(await second.takeVisit(3, NEXT.replace("demo", "third"))).toEqual({ mayAdd: true })
    })

    it("are the same visit while only the fragment changes, and a new one on another page", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        await noteVisit(1, `${PAGE}#p4`, false)
        expect(await takeVisit(1, `${PAGE}#p4`)).toEqual({ mayAdd: false })
        await noteVisit(1, `${PAGE}#p5`, false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
        await noteVisit(1, NEXT, false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
        expect(await takeVisit(1, NEXT)).toEqual({ mayAdd: true })
    })

    it("are forgotten with their tab", async () => {
        const { forgetVisit, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await forgetVisit(1)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
    })

    it("work without session storage, and past a damaged record", async () => {
        await fakeBrowser.storage.session.set({ unrecordedVisits: "not a list" })
        const { noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        expect(await takeVisit(1, PAGE)).toEqual({ mayAdd: true })
    })
})

describe("a removed title and a page opened before", () => {
    const address = (path: string) => `https://reader.example${path}`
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
        ["of another series", { id: "reader.example:manga:other-title" }, true],
        [
            "of the same name on another site",
            { id: "x:manga:demo-title", mangaUrl: "https://elsewhere.example/manga/demo-title" },
            true
        ]
    ])("%s: the page may add it again: %s", async (_what, title, mayAdd) => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([title])
        expect(await takeVisit(1, PAGE)).toEqual({ mayAdd })
    })

    it("counts only a removal made after the page was opened", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE], Date.now() - 60_000)
        expect(await takeVisit(1, PAGE)).toEqual({ mayAdd: true })
    })
})
