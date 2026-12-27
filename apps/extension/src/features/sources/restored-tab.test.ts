import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The browser is closed while a hidden tab is open, and brings its tabs back at the next start, under other ids. What a
// page kept in its sessionStorage comes back with its tab.

const PAGE = "https://reader.example/manga/title"
const DAY = 24 * 60 * 60_000
type Tab = { id: number; url: string; status: string; active: boolean; discarded?: boolean; kept: Map<string, string> }

let tabs: Tab[]
let isClosing: boolean
const reload = vi.fn(async () => {})

const tabOf = (id: number) => {
    const tab = tabs.find(tab => tab.id === id)
    if (!tab) throw new Error(`No tab with id: ${id}`)
    return tab
}
const newTab = (id: number, more: Partial<Tab> = {}): Tab => ({
    id,
    url: PAGE,
    status: "complete",
    active: false,
    kept: new Map(),
    ...more
})

type Injection = { target: { tabId: number }; args: unknown[]; func: (...args: unknown[]) => unknown }
const executeScript = vi.fn(async ({ target, args, func }: Injection) => {
    const { kept, url } = tabOf(target.tabId)
    vi.stubGlobal("location", new URL(url))
    vi.stubGlobal("document", { documentElement: { outerHTML: "<html>page</html>" } })
    vi.stubGlobal("sessionStorage", {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => kept.set(key, value)
    })
    const result = await func(...args)
    return isClosing ? new Promise(() => {}) : [{ result }]
})

async function browserStarts(now: Tab[]) {
    isClosing = false
    tabs = now
    await fakeBrowser.storage.session.clear()
    executeScript.mockClear()
    vi.resetModules()
    return import("./tab-fetch")
}

// The tab that was open when the browser closed, as it comes back.
async function closedWhileReading(): Promise<Tab> {
    const { fetchChapterHtmlViaTab } = await browserStarts([])
    isClosing = true
    void fetchChapterHtmlViaTab(PAGE)
    await vi.waitFor(() => expect(tabs[0]?.kept.size).toBe(1))
    return { ...tabs[0]!, id: 31 }
}
const recorded = async () => Object.keys(await fakeBrowser.storage.local.get())
const open = () => tabs.map(({ id }) => id)

beforeEach(() => {
    fakeBrowser.reset()
    reload.mockClear()
    vi.stubGlobal("browser", {
        storage: fakeBrowser.storage,
        scripting: { executeScript },
        tabs: {
            create: async ({ url }: { url: string }) => {
                tabs.push(newTab(7, { url }))
                return { id: 7 }
            },
            get: async (id: number) => ({ ...tabOf(id) }),
            query: async () => tabs.map(tab => ({ ...tab })),
            remove: async (id: number) => {
                tabOf(id)
                tabs = tabs.filter(tab => tab.id !== id)
            },
            reload,
            onUpdated: { addListener: () => {}, removeListener: () => {} }
        }
    })
})
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe("a hidden tab that comes back when the browser starts again", () => {
    it("is closed, and a tab of the reader at the same address is not", async () => {
        const ours = await closedWhileReading()
        const { closeLeftoverInternalTabs } = await browserStarts([newTab(30, { kept: new Map([["a", "1"]]) }), ours])
        await closeLeftoverInternalTabs()
        expect(open()).toEqual([30])
        expect(await recorded()).toEqual([])
    })

    it("is closed as well when it is there only later, or was still loading", async () => {
        const ours = await closedWhileReading()
        const { closeLeftoverInternalTabs, closeRestoredTab } = await browserStarts([{ ...ours, status: "loading" }])
        await closeLeftoverInternalTabs()
        expect(open()).toEqual([31])
        expect(executeScript).not.toHaveBeenCalled()

        tabs = [newTab(30), ours]
        for (const tab of [...tabs]) await closeRestoredTab(tab.id, tab)
        expect(open()).toEqual([30])
        expect(await recorded()).toEqual([])
    })

    it("stays when the reader went on to another page in it", async () => {
        const ours = { ...(await closedWhileReading()), url: "https://reader.example/manga/other" }
        const { closeLeftoverInternalTabs, closeRestoredTab } = await browserStarts([ours])
        await closeLeftoverInternalTabs()
        await closeRestoredTab(31, ours)
        expect(open()).toEqual([31])
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("stays when its page cannot be asked", async () => {
        const ours = await closedWhileReading()
        const { closeLeftoverInternalTabs } = await browserStarts([ours])
        executeScript.mockRejectedValueOnce(new Error("Cannot access contents of the page"))
        await closeLeftoverInternalTabs()
        expect(open()).toEqual([31])
        await closeLeftoverInternalTabs()
        expect(open()).toEqual([])
    })

    it("is loaded once when the browser left it asleep, but not while the reader has it in front", async () => {
        const ours = { ...(await closedWhileReading()), discarded: true }
        const other = newTab(30, { url: "https://reader.example/", discarded: true })
        const inFront = { ...newTab(32), discarded: true, active: true }
        const { closeLeftoverInternalTabs } = await browserStarts([other, ours, inFront])
        await closeLeftoverInternalTabs()
        await closeLeftoverInternalTabs()
        expect(reload.mock.calls).toEqual([[31]])
        expect(executeScript).not.toHaveBeenCalled()
        expect(open()).toEqual([30, 31, 32])
    })

    it("is not looked for any more after a week", async () => {
        const ours = await closedWhileReading()
        const { closeLeftoverInternalTabs } = await browserStarts([ours])
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * DAY })
        await closeLeftoverInternalTabs()
        expect(executeScript).not.toHaveBeenCalled()
        expect(await recorded()).toEqual([])
    })
})

describe("a hidden tab that was closed", () => {
    it("leaves nothing to look for", async () => {
        const { fetchChapterHtmlViaTab } = await browserStarts([])
        expect(await fetchChapterHtmlViaTab(PAGE)).toBe("<html>page</html>")
        expect(open()).toEqual([])
        expect(await recorded()).toEqual([])
    })

    it("by the next background leaves nothing to look for either", async () => {
        await closedWhileReading()
        const session = await fakeBrowser.storage.session.get()
        const { closeLeftoverInternalTabs } = await browserStarts([...tabs])
        await fakeBrowser.storage.session.set(session)
        await closeLeftoverInternalTabs()
        expect(open()).toEqual([])
        expect(await recorded()).toEqual([])
    })
})
