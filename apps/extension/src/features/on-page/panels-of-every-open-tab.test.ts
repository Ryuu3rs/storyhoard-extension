import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { beginUserSourcesInit } from "../../background/user-sources-ready"
import { fakeSiteAdapter } from "../../fake-sites"
import { injectChapterPrompt } from "./inject-chapter-prompt"
import { injectPanelForTab, renewOpenPanels } from "./panel-injection"
import { popupGuardMain } from "./popup-guard"

vi.mock("../sources/official-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/official-sources")>()),
    getCachedOfficialSites: async () => []
}))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))

// Which tab each script goes into. What the scripts do there is in renew-open-panels.test.ts.

type Injection = { target: { tabId: number }; func: (...args: never[]) => unknown; args?: unknown[]; world?: string }

const chapter = (host: string, number: number) => `https://${host}/manga/moon/ch-${number}`
const injected: Injection[] = []
// The tabs that show a panel of the version before.
const old = new Set<number>()
let tabs: { id?: number; url?: string; status: string; discarded?: boolean }[] = []

// The tabs that got a panel, with the address each was told.
const panels = () =>
    injected.filter(({ func }) => func === injectChapterPrompt).map(({ target, args }) => [target.tabId, args![0]])

beforeEach(() => {
    injected.length = 0
    old.clear()
    vi.stubGlobal("browser", {
        tabs: { query: async () => tabs },
        scripting: {
            executeScript: async (injection: Injection) => {
                injected.push(injection)
                return [{ result: old.has(injection.target.tabId) }]
            }
        }
    })
    sourceRegistry.register(fakeSiteAdapter("here"))
})
afterEach(() => {
    vi.unstubAllGlobals()
    for (const id of ["here", "late"]) sourceRegistry.unregister(id)
})

it("puts a new panel into each open tab that showed one, for the address of that tab", async () => {
    tabs = [
        { id: 3, url: chapter("here.example", 1), status: "complete" },
        { id: 4, url: "https://elsewhere.example/", status: "complete" },
        { id: 5, url: chapter("here.example", 2), status: "complete" },
        { id: 6, url: chapter("here.example", 3), status: "complete" },
        { id: 8, url: chapter("here.example", 4), status: "loading" },
        { id: 9, url: chapter("here.example", 5), status: "complete", discarded: true },
        { url: chapter("here.example", 6), status: "complete" },
        { id: 10, status: "complete" }
    ]
    for (const id of [3, 5, 8, 9, 10]) old.add(id)

    await renewOpenPanels()

    expect(panels().sort()).toEqual([
        [3, chapter("here.example", 1)],
        [5, chapter("here.example", 2)]
    ])
    expect([...new Set(injected.map(({ target }) => target.tabId))].sort()).toEqual([3, 4, 5, 6])
})

it("waits for the added sites, which are not there yet when the background starts", async () => {
    tabs = [{ id: 3, url: chapter("late.example", 1), status: "complete" }]
    old.add(3)
    let load = () => {}
    beginUserSourcesInit(async () => {
        await new Promise<void>(resolve => (load = resolve))
        sourceRegistry.register(fakeSiteAdapter("late"))
    })
    const renewed = renewOpenPanels()
    await new Promise(resolve => setTimeout(resolve, 20))
    load()
    await renewed
    expect(panels()).toEqual([[3, chapter("late.example", 1)]])
})

it("names the panel to the pop-up guard, which leaves the clicks in it alone", async () => {
    await injectPanelForTab(3, chapter("here.example", 1))
    const guard = injected.filter(({ func }) => func === popupGuardMain)
    expect(guard).toMatchObject([{ target: { tabId: 3 }, world: "MAIN", args: ["__amr-chapter-prompt__"] }])
})
