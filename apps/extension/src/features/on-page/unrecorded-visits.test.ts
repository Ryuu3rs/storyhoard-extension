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
const CHAPTER = { mangaId: TITLE.id, sourceId: TITLE.sourceId, title: "", language: "en", sortKey: 1 }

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

    it("learn of the removal of a title that was read there before it moved", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteVisit(2, OTHER, false)
        const moved = { sourceMangaId: "g", mangaUrl: "https://new.example/manga/g", formerIds: [TITLE.id] }
        await noteTitlesRemoved([{ id: "new.example:manga:g", sourceId: "new.example", ...moved }])
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
        expect((await takeVisit(2, OTHER))?.()).toBe(true)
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

    it("goes on when a tab whose title was removed goes to an address of any length", async () => {
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        await noteTitlesRemoved([TITLE])
        for (const folder of ["/a", "/en", "/volume-1", "/1"]) {
            const long = `https://reader.example/manga${folder.repeat(20_000)}/86/3`
            await noteVisit(1, long, false)
            expect((await takeVisit(1, long))?.()).toBe(true)
            await noteVisit(1, PAGE, false)
            await noteTitlesRemoved([TITLE])
        }
    })

    it("is the tab, page, order and two flags, without query or fragment, until the tab leaves or closes", async () => {
        const { forgetVisit, noteTitlesRemoved, noteVisit } = await freshWorker()
        const order = expect.any(Number)
        await noteVisit(1, `${PAGE}?token=abc&ch=9#/route?key=def`, false)
        await noteVisit(2, `${OTHER}?token=abc#key`, true)
        await noteTitlesRemoved([TITLE])
        const kept = await stored()
        expect(kept).toEqual({
            openChapterPages: [
                [1, { page: expect.any(String), order, recorded: false, titleRemoved: true }],
                [2, { page: OTHER, order, recorded: true }]
            ]
        })
        expect(JSON.stringify(kept)).not.toMatch(/abc|def|ch=|route/)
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

    it("is on disk only that a page open now lost its title, without its address, and as long as it is open", async () => {
        const onDisk = async () => {
            await stored()
            return (await fakeBrowser.storage.local.get())["openPagesOfRemovedTitles"]
        }
        const { forgetVisit, noteTitlesRemoved, noteVisit } = await freshWorker()
        await noteVisit(1, PAGE, true)
        await noteVisit(2, OTHER, true)
        expect(await onDisk()).toBeUndefined()
        await noteTitlesRemoved([TITLE])
        expect(await onDisk()).toEqual([expect.stringMatching(/^\w{1,7}$/)])
        // The browser closing looks like a window closing, and it opens the same tabs again.
        await forgetVisit(1, undefined, true)
        expect(await onDisk()).toHaveLength(1)
        await noteVisit(2, NEXT, true)
        expect(await onDisk()).toEqual([])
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

    it("may not add the title from the next page of that chapter", async () => {
        const worker = await removedWhile(({ noteVisit }) => noteVisit(1, `${PAGE}/2`, false))
        expect((await worker.takeVisit(1, `${PAGE}/2`))?.()).toBe(false)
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

    it("has pages in them that may add their title, unless it was removed before, in a later worker too", async () => {
        const before = await freshWorker()
        await before.noteVisit(11, PAGE, true)
        await before.noteVisit(12, OTHER, true)
        await before.noteTitlesRemoved([TITLE])
        openTabs = [
            { id: 1, url: `${PAGE}#p3` },
            { id: 2, url: OTHER },
            { id: 3, url: "https://news.example/today" },
            { id: 4, url: NEXT, incognito: true }
        ]
        const { worker, started } = await browserStarts()
        const told = [`${PAGE}#p4`, `${PAGE}#p5`].map(url => worker.noteVisit(1, url, true))
        told.push(worker.noteVisit(2, OTHER, true))
        expect((await Promise.all(told)).map(mayAdd => mayAdd())).toEqual([false, false, true])
        await started
        expect(await stored()).toEqual({
            openChapterPages: [
                [1, { page: PAGE, order: 0, recorded: true, titleRemoved: true }],
                [2, { page: OTHER, order: 0, recorded: true }]
            ]
        })
        const next = await freshWorker()
        await next.startVisits()
        expect((await next.visitMayAdd(1, PAGE))()).toBe(false)
        expect((await next.noteVisit(1, NEXT, true))()).toBe(true)
    })

    it("hands out a page in them that nothing recorded, and not one the library has a visit to", async () => {
        openTabs = [
            { id: 1, url: PAGE },
            { id: 2, url: NEXT },
            { id: 3, url: OTHER }
        ]
        await fakeBrowser.storage.session.clear()
        const worker = await freshWorker()
        const { db } = await import("../../core/db/database")
        const row = (id: string, url: string) => ({ ...CHAPTER, id, url })
        await db.chapters.bulkPut([row("visit:ext:3", NEXT), row("listed", PAGE)])
        await worker.startVisits()
        const taken = await Promise.all([
            worker.takeVisit(1, PAGE),
            worker.takeVisit(2, NEXT),
            worker.takeVisit(3, OTHER)
        ])
        await db.chapters.clear()
        expect(taken.map(mayAdd => mayAdd?.())).toEqual([true, undefined, true])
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
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })

    it("lets a page the tab has left since add its title, whatever other title was removed", async () => {
        const { noteTitlesRemoved, noteVisit, tabChange, whileRecording } = await freshWorker()
        let read = () => {}
        const reading = new Promise<void>(resolve => (read = resolve))
        const [page, other] = [PAGE, OTHER].map(url =>
            whileRecording(tabChange(1, url).visit!, async mayAdd => {
                await reading
                return mayAdd()
            })
        )
        await noteVisit(1, NEXT.replace("demo-title", "third-title"), false)
        await noteTitlesRemoved([TITLE])
        read()
        expect(await Promise.all([page, other])).toEqual([false, true])
    })

    it("knows a page its site has to tell for a chapter as the one the tab was on, before the sites are there", async () => {
        const page = "https://reader.example/c/5f3a"
        openTabs = [{ id: 1, url: page }]
        const first = await freshWorker()
        await first.noteVisit(1, page, true)
        const { db } = await import("../../core/db/database")
        await db.chapters.put({ ...CHAPTER, id: "listed", url: page })
        await first.noteTitlesRemoved([TITLE])
        await db.chapters.clear()
        const { noteVisit, tabChange } = await freshWorker()
        const told = [`${page}#p4`, `${page}#p5`].map(url => ({ url, change: tabChange(1, url) }))
        const rights = await Promise.all(told.map(({ url, change }) => noteVisit(1, url, true, change)))
        expect(rights.map(mayAdd => mayAdd())).toEqual([false, false])
    })

    it("does not trip over a tab on a page of the browser", async () => {
        const { noteTitlesRemoved, noteVisit, tabChange, takeVisit } = await freshWorker()
        await noteVisit(1, PAGE, false)
        for (const [i, url] of ["chrome://newtab/", "about:newtab", "chrome-extension://amr-id/app.html"].entries()) {
            tabChange(2 + i, url)
        }
        await noteTitlesRemoved([TITLE])
        expect((await takeVisit(1, PAGE))?.()).toBe(false)
    })
})

describe("a chapter told from the others by the query of its address", () => {
    const chapter = (n: number, more = "") => `https://reader.example/manga/demo-title/1?ch=${n}${more}`

    it("is a visit of its own, and the same one when only the page or how it is shown changes", async () => {
        const { noteTitlesRemoved, noteVisit } = await freshWorker()
        await noteVisit(1, chapter(5), true)
        await noteTitlesRemoved([TITLE])
        for (const more of ["&page=2", "&token=a1b2", "#p4"]) {
            expect((await noteVisit(1, chapter(5, more), true))()).toBe(false)
        }
        expect((await noteVisit(1, chapter(6), true))()).toBe(true)
        expect((await noteVisit(1, chapter(5), true))()).toBe(true)
    })

    it("does not lose its right with a title that holds another chapter at that path", async () => {
        const viewer = (n: number) => `https://reader.example/viewer/1?ep=${n}`
        const { noteTitlesRemoved, noteVisit } = await freshWorker()
        const { db } = await import("../../core/db/database")
        await db.chapters.put({ ...CHAPTER, id: "listed", url: viewer(5) })
        const [its, another] = await Promise.all([noteVisit(1, viewer(5), true), noteVisit(2, viewer(6), true)])
        await noteTitlesRemoved([{ id: TITLE.id }])
        await db.chapters.clear()
        expect([its!(), another!()]).toEqual([false, true])
    })
})

// The rule itself, through any order of events: an open page may add its title unless a removal of that title was heard
// since the page was opened. The next event can come before the one before it is handled.
describe("the right of every open page", () => {
    const random = (seed: number) => () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const SLUGS = ["demo-title", "other-title"]
    const pagesOf = (slug: string) => [
        `https://reader.example/manga/${slug}/chapter-1`,
        `https://reader.example/manga/${slug}/chapter-2`,
        `https://reader.example/manga/${slug}/1?ch=3`,
        `https://reader.example/manga/${slug}/1?ch=4`
    ]
    const chapterOf = (url: string) => url.replace(/(\/chapter-\d).*/, "$1")

    it.each(Array.from({ length: 60 }, (_, i) => i + 1))("holds in random order %i", async seed => {
        const next = random(seed * 7919)
        const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
        let worker = await freshWorker()
        await worker.startVisits()
        // What the browser has open, and whether its title was removed since.
        let tabs = new Map<number, { slug: string; url: string; removed: boolean }>()
        const steps: string[] = []
        const underWay: Promise<unknown>[] = []
        const finish = async () => {
            await Promise.all(underWay.splice(0))
            await stored()
        }
        const tell = (id: number, hash = "") => {
            openTabs = [...tabs].map(([id, { url }]) => ({ id, url }))
            const tab = tabs.get(id)
            underWay.push(tab ? worker.noteVisit(id, tab.url + hash, true) : worker.forgetVisit(id))
        }
        const DOES: Record<string, () => unknown> = {
            open: () => {
                const id = pick([1, 2, 3])
                const slug = pick(SLUGS)
                const url = pick(pagesOf(slug))
                const tab = tabs.get(id)
                if (tab && chapterOf(tab.url) === url) tab.url = url
                else if (tab?.url !== url) tabs.set(id, { slug, url, removed: false })
                tell(id)
            },
            // Another page of the chapter: the same visit, as far as the title goes.
            turn: () => {
                const [id, tab] = pick([...tabs].filter(([, { url }]) => url.includes("/chapter-"))) ?? []
                if (!tab) return
                tab.url = chapterOf(tab.url) + pick(["", "/1", "/2", "/page/3", "/page-4"])
                tell(id!)
            },
            scroll: () => tabs.size > 0 && tell(pick([...tabs.keys()]), `#p${steps.length}`),
            leave: () => {
                const id = pick([1, 2, 3])
                tabs.delete(id)
                tell(id)
            },
            remove: () => {
                const slug = pick(SLUGS)
                for (const tab of tabs.values()) if (tab.slug === slug) tab.removed = true
                underWay.push(worker.noteTitlesRemoved([{ id: `reader.example:manga:${slug}` }]))
            },
            "stop the worker": async () => {
                await finish()
                worker = await freshWorker()
                void worker.startVisits()
            },
            "restart the browser": async () => {
                await finish()
                await fakeBrowser.storage.session.clear()
                // The same page can be open twice, and only its address is left to know it by.
                const removed = new Set([...tabs.values()].flatMap(tab => (tab.removed ? [tab.url] : [])))
                const restored = [...tabs.values()].map(tab => ({ ...tab, removed: removed.has(tab.url) }))
                tabs = new Map(restored.map((tab, i) => [i + 1, tab]))
                openTabs = [...tabs].map(([id, { url }]) => ({ id, url }))
                worker = await freshWorker()
                void worker.startVisits()
                for (const id of tabs.keys()) tell(id)
            }
        }
        const names = Object.keys(DOES)
        for (let i = 0; i < 30; i++) {
            const step = pick(["open", "open", "scroll", "scroll", "turn", "remove", ...names])
            steps.push(step)
            await DOES[step]!()
            if (next() < 0.4) await finish()
        }
        await finish()
        const rights = []
        for (const [id, { url }] of tabs) rights.push([id, url, (await worker.visitMayAdd(id, url))()])
        expect(rights, steps.join(", ")).toEqual([...tabs].map(([id, { url, removed }]) => [id, url, !removed]))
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
        await noteTitlesRemoved([elsewhere], listing)
        openTabs = [{ id: 2, url: PAGE }]
        await moveVisit(1, 2)
        await noteTitlesRemoved([TITLE], listing)
        await noteVisit(2, `${PAGE}#p4`, false)
        expect((await takeVisit(2, `${PAGE}#p4`))?.() ?? false).toBe(false)
        expect(await takeVisit(1, PAGE)).toBeUndefined()
    })

    it("keeps its visit, also across numbers and a stopped worker", async () => {
        const first = await freshWorker()
        await first.noteVisit(1, PAGE, false)
        await first.moveVisit(1, 2)
        await first.moveVisit(2, 3)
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
        const { noteTitlesRemoved, noteVisit, tabChange, tabListing, takeVisit } = await freshWorker()
        let told: ReturnType<typeof tabChange> | undefined
        vi.mocked(fakeBrowser.tabs.query).mockImplementationOnce((async () => {
            told = tabChange(1, OTHER)
            return [{ id: 1, url: PAGE }]
        }) as never)
        const listing = tabListing()
        await noteTitlesRemoved([{ id: "shelf.example:manga:demo" }], listing)
        await noteTitlesRemoved([title], listing)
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
        await noteTitlesRemoved([TITLE])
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

    // Every series of a site can have a folder of that name, which releases up to 0.35.3 took for its series.
    const season = (series: string) => address(`/manga/${series}/season-2`)
    it.each([
        ["by its series", { id: "reader.example:manga:demo-title-season-2" }, false],
        ["by that folder", { id: "reader.example:manga:season-2", mangaUrl: season("demo-title") }, false],
        ["by that folder, its address unknown", { id: "reader.example:manga:season-2" }, false],
        [
            "by that folder, known only by its last link",
            { id: "reader.example:manga:season-2", lastReadChapterUrl: `${season("demo-title")}/chapter-1` },
            false
        ],
        ["for another season", { id: "reader.example:manga:demo-title-season-3" }, true],
        ["by that folder of another series", { id: "reader.example:manga:season-2", mangaUrl: season("other") }, true],
        ["for another series", { id: "reader.example:manga:other-season-2", mangaUrl: season("other") }, true]
    ])("decide for a season by the series it is of, the title named %s", async (_what, title, mayAdd) => {
        const page = `${season("demo-title")}/chapter-2`
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, page, false)
        await noteTitlesRemoved([title])
        expect((await takeVisit(1, page))?.()).toBe(mayAdd)
    })

    // The same for the word "issue" in front of the number.
    const issues = (series: string) => address(`/manga/${series}/issue`)
    it.each([
        ["by its series", { id: "reader.example:manga:demo-title" }, false],
        ["by its series on the site, added since", { id: "x:manga:7", mangaUrl: address("/manga/demo-title") }, false],
        ["by that word", { id: "reader.example:manga:issue", mangaUrl: issues("demo-title") }, false],
        ["by that word, its address unknown", { id: "reader.example:manga:issue" }, false],
        ["by that word, of another series", { id: "reader.example:manga:issue", mangaUrl: issues("other") }, true],
        ["for another series", { id: "reader.example:manga:other", mangaUrl: issues("other") }, true]
    ])(
        "decide for a chapter behind the word for it by its series, the title named %s",
        async (_what, title, mayAdd) => {
            const page = `${issues("demo-title")}/2`
            const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
            await noteVisit(1, page, false)
            await noteTitlesRemoved([title])
            expect((await takeVisit(1, page))?.()).toBe(mayAdd)
        }
    )

    it.each([
        ["its season", "season-2", true],
        ["its part", "part-2", true],
        ["it, read in one language", "en", false],
        ["it, read behind the word for its chapters", "issue", false]
    ])("keep a page of a series apart from %s", async (_what, folder, mayAdd) => {
        const page = address("/manga/demo-title/chapter-2")
        const mangaUrl = address(`/manga/demo-title/${folder}`)
        const { noteTitlesRemoved, noteVisit, takeVisit } = await freshWorker()
        await noteVisit(1, page, false)
        await noteTitlesRemoved([
            { id: `reader.example:manga:${folder}`, mangaUrl, lastReadChapterUrl: `${mangaUrl}/chapter-3` }
        ])
        expect((await takeVisit(1, page))?.()).toBe(mayAdd)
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
