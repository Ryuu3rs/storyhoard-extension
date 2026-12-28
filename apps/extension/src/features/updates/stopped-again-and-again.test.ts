import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { invalidateAllViews } from "../../core/views/keyed-view"

const m = vi.hoisted(() => ({ list: vi.fn(), now: 0 }))
vi.mock("../sources/arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/arch-sources")>()),
    lacksSiteAccess: async () => false
}))
vi.mock("../metadata", () => ({ resolveMetadata: vi.fn(async () => null) }))
vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listMangaChapters: m.list,
    findMovedSeriesFor: vi.fn(async () => null)
}))
vi.mock("../../background/handler-types", async importOriginal => ({
    ...(await importOriginal<typeof import("../../background/handler-types")>()),
    delay: async (ms: number) => void (m.now += ms)
}))

vi.stubGlobal("browser", fakeBrowser)
const unregister = registerFakeSites("s-one")
afterAll(unregister)

const CONTINUE = "check-manga-updates-continue"
let asked: string[]

beforeEach(async () => {
    fakeBrowser.reset()
    m.now = Date.parse("2026-01-01T12:00:00Z")
    asked = []
    vi.spyOn(Date, "now").mockImplementation(() => m.now)
    for (const level of ["debug", "info", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation(() => undefined)
    }
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    invalidateAllViews()
    await fakeBrowser.storage.local.set({ settings: { updateIntervalMinutes: 720, autoPauseDays: 0 } })
    for (let i = 0; i < 40; i++) {
        const id = `t-${String(i).padStart(2, "0")}`
        await db.manga.put({
            id,
            title: id,
            normalizedTitle: id,
            authors: [],
            status: "ongoing",
            addedAt: 1,
            updatedAt: 1,
            sourceId: "s-one",
            sourceUrl: `https://s-one.test/${id}/1`
        } as LibraryManga)
        await db.sourceLinks.put({
            mangaId: id,
            sourceId: "s-one",
            sourceMangaId: id,
            url: `https://s-one.test/title/${id}`,
            addedAt: 1,
            updatedAt: 1
        })
    }
})
afterEach(() => vi.restoreAllMocks())

// The background is stopped `after` titles, and started again by the next alarm. Nothing is stored after the stop.
async function runStoppedAfter(after: number, titleMs: number): Promise<boolean> {
    vi.resetModules()
    const { checkScheduledUpdates, clearStaleUpdateProgress } = await import("./handlers")
    const { registerFakeSites: register } = await import("../../fake-sites")
    const off = register("s-one")
    const { set } = fakeBrowser.storage.local
    let left = after
    let isStopped = false
    m.list.mockImplementation(async (item: LibraryManga) => {
        if (isStopped) return []
        if (left-- === 0) {
            isStopped = true
            return []
        }
        asked.push(item.id)
        m.now += titleMs
        return []
    })
    fakeBrowser.storage.local.set = async items => {
        if (!isStopped) await set(items)
    }
    await checkScheduledUpdates(true)
    fakeBrowser.storage.local.set = set
    off()

    await fakeBrowser.alarms.clear(CONTINUE)
    await clearStaleUpdateProgress()
    m.now += 60_000
    return (await fakeBrowser.alarms.get(CONTINUE)) !== undefined
}

it("a check that is stopped each time before it saved anything does not go on for ever", async () => {
    let runs = 0
    while (runs < 10 && (await runStoppedAfter(2, 500))) runs += 1
    expect(runs, "it goes on once").toBe(1)
    expect(asked.filter(id => id === "t-00")).toHaveLength(2)
})

it("a check that gets further each time goes on until it is through", async () => {
    let runs = 0
    while (runs < 20 && (await runStoppedAfter(8, 3_000))) runs += 1
    expect(new Set(asked).size).toBe(40)
})
