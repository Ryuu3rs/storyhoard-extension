import "fake-indexeddb/auto"
import { SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { invalidateAllViews } from "../../core/views/keyed-view"

const m = vi.hoisted(() => ({ list: vi.fn(), moved: vi.fn(), now: 0, waits: [] as number[] }))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: () => false,
    isTabListSource: () => false,
    lacksSiteAccess: async () => false,
    rollBackHealedRecipe: vi.fn()
}))
vi.mock("../metadata", () => ({ resolveMetadata: vi.fn(async () => null) }))
vi.mock("../sources/sources", () => ({
    listMangaChapters: m.list,
    findMovedSeriesFor: m.moved,
    listChaptersForSource: vi.fn(),
    checkSourcePermission: vi.fn(),
    getMangaChapters: vi.fn(),
    resolveGenresFor: vi.fn(),
    resolveCoverFor: vi.fn(),
    searchManga: vi.fn(),
    chaptersForLanguage: <T>(c: T[]) => c
}))
vi.mock("../../background/handler-types", async importOriginal => ({
    ...(await importOriginal<typeof import("../../background/handler-types")>()),
    delay: (ms: number) => {
        m.waits.push(ms)
        m.now += ms
        return Promise.resolve()
    }
}))
vi.mock("./chapter-cache", () => ({
    purgeStaleMangahubChapterRows: vi.fn(),
    listChaptersViaRenderedTab: vi.fn(),
    ID_SIZED_CHAPTER_MIN: 100_000
}))

vi.stubGlobal("fetch", async () => {
    throw new Error("offline")
})

const SOURCES = ["s-one", "s-two", "s-three"]
let off = () => {}
beforeAll(() => void (off = registerFakeSites(...SOURCES)))
afterAll(() => off())

let store: Map<string, unknown>
let saves: { at: number; map: Record<string, number> }[]
const START = Date.parse("2026-01-01T12:00:00Z")

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    invalidateAllViews()
    store = new Map()
    saves = []
    // @ts-expect-error test shim
    globalThis.browser = {
        storage: {
            local: {
                get: async (key: string | string[]) =>
                    Object.fromEntries(
                        [key]
                            .flat()
                            .filter(k => store.has(k))
                            .map(k => [k, structuredClone(store.get(k))])
                    ),
                set: async (items: Record<string, unknown>) => {
                    for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v))
                    const map = items["updateLastChecked"]
                    if (map) saves.push({ at: m.now, map: structuredClone(map) as Record<string, number> })
                },
                remove: async () => {}
            }
        },
        alarms: { create: async () => {} },
        runtime: { getManifest: () => ({ version: "1.0.0" }) }
    }
    m.now = START
    m.waits = []
    vi.spyOn(Date, "now").mockImplementation(() => m.now)
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "debug").mockImplementation(() => {})
    m.list.mockReset()
    m.moved.mockReset()
    m.moved.mockResolvedValue(null)
})
afterEach(() => vi.restoreAllMocks())

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

async function seed(id: string, sourceId: string, host: string) {
    await db.manga.put({
        id,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId,
        sourceUrl: `https://${host}/${id}/1`
    } as LibraryManga)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId,
        sourceMangaId: id,
        url: `https://${host}/title/${id}`,
        addedAt: 1,
        updatedAt: 1
    })
}
const every = (minutes: number) => store.set("settings", { updateIntervalMinutes: minutes, autoPauseDays: 0 })
describe("scheduled-run pacing over shuffled libraries", () => {
    for (const s of Array.from({ length: 10 }, (_, i) => i + 1)) {
        it(`keeps 400 ms per source and 2 s per host, asks each title once, saves in time (seed ${s})`, async () => {
            const random = rng(s)
            const n = 20 + Math.floor(random() * 50)
            const hosts = ["", "www.", "m."]
            for (let i = 0; i < n; i++) {
                const source = SOURCES[Math.floor(random() * 3)]!
                await seed(`t${i}`, source, `${hosts[Math.floor(random() * 3)]}${source}.test`)
            }
            every(1440)
            const asked: { id: string; source: string; host: string; from: number; to: number }[] = []
            let refused: string | undefined
            m.list.mockImplementation(async (item: LibraryManga, link: { url: string }) => {
                const from = m.now
                // What a kill right here would leave: at most 20 titles, or a minute and one title, behind.
                const last = saves.at(-1)
                const unsaved = asked.filter(a => a.source !== refused && !last?.map[a.id])
                expect(unsaved.length).toBeLessThanOrEqual(20)
                m.now += Math.floor(random() * 9_000)
                asked.push({ id: item.id, source: item.sourceId, host: new URL(link.url).host, from, to: m.now })
                const roll = random()
                if (roll < 0.1) throw new SourceRequestError("Request failed with status 500", 500)
                if (roll < 0.13 && !refused) {
                    refused = item.sourceId
                    throw new SourceRequestError("Request failed with status 403", 403)
                }
                return []
            })

            await (await import("./handlers")).checkScheduledUpdates()

            expect(new Set(asked.map(a => a.id)).size).toBe(asked.length)
            if (!refused) expect(asked).toHaveLength(n)
            for (const key of ["source", "host"] as const) {
                const ended = new Map<string, number>()
                for (const a of asked) {
                    const before = ended.get(a[key])
                    if (before !== undefined)
                        expect(a.from - before).toBeGreaterThanOrEqual(key === "host" ? 2000 : 400)
                    ended.set(a[key], a.to)
                }
            }
            for (const a of asked) if (a.source !== refused) expect(saves.at(-1)!.map[a.id]).toBe(a.to)
            expect(Math.max(0, ...m.waits)).toBeLessThanOrEqual(2000)
        })
    }
})

describe("a check started right after another one ended", () => {
    const asked: { from: number; to: number }[] = []
    beforeEach(() => {
        asked.length = 0
        m.list.mockImplementation(async () => {
            const from = m.now
            m.now += 1_000
            asked.push({ from, to: m.now })
            return []
        })
    })

    it("still leaves 400 ms to the source the scheduled run asked last", async () => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        every(60)
        await seed("only", "s-one", "s-one.test")

        await checkScheduledUpdates()
        expect(m.now).toBe(asked[0]!.to)
        await checkUpdates()

        expect(asked).toHaveLength(2)
        expect(asked[1]!.from - asked[0]!.to).toBeGreaterThanOrEqual(400)
    })

    it("waits no longer than that when the clock moved back an hour in between", async () => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        every(60)
        await seed("only", "s-one", "s-one.test")

        await checkScheduledUpdates()
        m.now -= 3_600_000
        const movedTo = m.now
        await checkUpdates()

        expect(asked[1]!.from - movedTo).toBe(400)
    })
})

describe("a site that answers 429", () => {
    const asked: string[] = []
    let limitAfter = Infinity
    let retryAfterMs: number | undefined
    const answered = (count: number, site: string) => asked.filter(id => id.startsWith(site)).length > count
    beforeEach(() => {
        asked.length = 0
        limitAfter = Infinity
        retryAfterMs = undefined
        store.set("updateStatus", { checked: 0, updated: 0, failed: 0, checkedAt: 1 })
        m.list.mockImplementation(async (item: LibraryManga) => {
            m.now += 1_000
            asked.push(item.id)
            if (item.sourceId === "s-one" && answered(limitAfter, "s-one"))
                throw new SourceRequestError("Request failed with status 429", 429, { retryAfterMs })
            return []
        })
    })
    const fill = async (site: string, count: number) => {
        for (let i = 0; i < count; i++) await seed(`${site}-${String(i).padStart(3, "0")}`, site, `${site}.test`)
    }
    const status = () =>
        store.get("updateStatus") as {
            failed: number
            failedTitleIds: Record<string, string[]>
            notReachedIds?: Record<string, string[]>
            pausedUntil?: Record<string, number>
        }

    it("is asked for nothing more in a manual check, and the titles left over are named as not reached", async () => {
        const { checkUpdates } = await import("./handlers")
        await fill("s-one", 91)
        await fill("s-two", 5)
        limitAfter = 65
        retryAfterMs = 10 * 60_000

        await checkUpdates()

        expect(asked.filter(id => id.startsWith("s-one"))).toHaveLength(66)
        expect(asked.filter(id => id.startsWith("s-two"))).toHaveLength(5)
        expect(status().failedTitleIds).toEqual({ "s-one": ["s-one-065"] })
        expect(status().notReachedIds!["s-one"]).toHaveLength(25)
        const until = status().pausedUntil!["s-one"]!
        expect(until - m.now).toBeLessThanOrEqual(10 * 60_000)
        expect(until - m.now).toBeGreaterThan(9 * 60_000)
        expect(store.get("updateProgress")).toMatchObject({ running: false, done: 71, total: 96, checked: 70 })
    })

    it("gets nothing from a retry until its pause ends, then only the titles that are left", async () => {
        const { checkUpdates } = await import("./handlers")
        await fill("s-one", 10)
        limitAfter = 6
        await checkUpdates()
        const left = [...status().failedTitleIds["s-one"]!, ...status().notReachedIds!["s-one"]!].sort()
        expect(left).toEqual(["s-one-006", "s-one-007", "s-one-008", "s-one-009"])
        const until = status().pausedUntil!["s-one"]!

        asked.length = 0
        await checkUpdates(undefined, left)
        expect(asked).toEqual([])
        expect(status()).toMatchObject({ failed: 0, notReachedIds: { "s-one": expect.arrayContaining(left) } })
        expect(status().pausedUntil!["s-one"]).toBe(until)

        limitAfter = Infinity
        await checkUpdates(undefined, [left[3]!])
        expect(asked, "one title asked for by itself goes through").toEqual([left[3]])
        await checkUpdates(undefined, left.slice(0, 3))
        expect(asked.slice(1).sort()).toEqual(left.slice(0, 3))
        expect(status()).toMatchObject({ failed: 0, notReachedIds: {} })
    })

    it.each(["manual", "scheduled"])("has the titles it left out checked first by the next %s run", async kind => {
        const { checkScheduledUpdates, checkUpdates } = await import("./handlers")
        every(720)
        await fill("s-one", 6)
        await checkUpdates()
        asked.length = 0
        m.now += 60_000
        limitAfter = 3
        await checkUpdates()
        const left = status().notReachedIds!["s-one"]!
        expect(left).toHaveLength(2)
        // Refused behind others it only had bad luck, so it is still the one read longest ago.
        const first = kind === "manual" ? [...status().failedTitleIds["s-one"]!, ...left] : left

        m.now += 31 * 60_000
        asked.length = 0
        limitAfter = Infinity
        await (kind === "manual" ? checkUpdates() : checkScheduledUpdates())
        expect(asked.slice(0, first.length).sort()).toEqual([...first].sort())
        if (kind === "scheduled") expect(asked, "the others are not due yet").toHaveLength(2)
    })
})

// The browser is closed 45 seconds into every check, so none gets to its end.
describe("a check that never gets to its end", () => {
    const asked: string[] = []
    let cutAt = 0
    beforeEach(() => {
        asked.length = 0
        every(720)
        m.list.mockImplementation(async (item: LibraryManga) => {
            asked.push(item.id)
            m.now += 3_000
            return []
        })
    })
    // The titles asked for until then. What is stored later never came about.
    const session = async () => {
        const { checkScheduledUpdates } = await import("./handlers")
        const { set } = browser.storage.local
        cutAt = m.now + 45_000
        asked.length = 0
        let seen: string[] = []
        browser.storage.local.set = async items => {
            if (m.now > cutAt) return
            seen = [...asked]
            await set(items)
        }
        await checkScheduledUpdates(true)
        browser.storage.local.set = set
        m.now = cutAt + 60 * 60_000
        return seen
    }

    it("goes on with the next titles in the next session", async () => {
        for (let i = 0; i < 30; i++) await seed(`t-${String(i).padStart(2, "0")}`, "s-one", "s-one.test")
        const seen: string[] = []
        for (let i = 0; i < 5; i++) seen.push(...(await session()))
        expect(new Set(seen).size).toBe(30)
    })

    it("does not ask again and again for titles that an earlier check left out", async () => {
        const ids = Array.from({ length: 12 }, (_, i) => `t-${String(i).padStart(2, "0")}`)
        for (const id of ids) await seed(id, "s-one", "s-one.test")
        for (let i = 0; i < 60; i++) await seed(`u-${String(i).padStart(2, "0")}`, "s-two", "s-two.test")
        store.set("updateLastChecked", Object.fromEntries(ids.map(id => [id, m.now - 60 * 60_000])))
        store.set("updateStatus", {
            checked: 0,
            updated: 0,
            failed: 0,
            checkedAt: m.now - 30 * 60_000,
            notReachedIds: { "s-one": ids }
        })
        const seen: string[] = []
        for (let i = 0; i < 8; i++) seen.push(...(await session()))
        const times = ids.map(id => seen.filter(asked => asked === id).length)
        expect(Math.min(...times)).toBeGreaterThanOrEqual(1)
        expect(Math.max(...times)).toBeLessThanOrEqual(2)
    })
})

it("spaces a manual check per site, and lets the other sites go on meanwhile", async () => {
    const { checkUpdates } = await import("./handlers")
    const sites = Array.from({ length: 10 }, (_, i) => `site-${i}`)
    const unregister = registerFakeSites(...sites)
    const took = async (count: number, over: string[]) => {
        await Promise.all([db.manga.clear(), db.sourceLinks.clear()])
        invalidateAllViews()
        for (let i = 0; i < count; i++) {
            const site = over[i % over.length]!
            await seed(`t${i}`, site, `${site}.test`)
        }
        store.delete("updateLastChecked")
        m.now += 10_000
        const from = m.now
        await checkUpdates()
        return (m.now - from) / 1000
    }
    m.list.mockImplementation(async () => {
        m.now += 1_000
        return []
    })

    // With the fixed 400 ms after every title these took 127 s and 420 s.
    expect(await took(91, sites.slice(0, 1))).toBe(271)
    expect(await took(300, sites)).toBe(300)
    unregister()
})

describe("the stored record of a check that was cut off", () => {
    const run = { running: true, done: 3, total: 10 }

    it("is marked as ended when an alarm wakes the background and no title is due", async () => {
        const { checkScheduledUpdates, clearStaleUpdateProgress } = await import("./handlers")
        every(60)
        await seed("only", "s-one", "s-one.test")
        store.set("updateLastChecked", { only: m.now - 60_000 })
        store.set("updateProgress", { ...run, startedAt: m.now - 120_000 })

        // The background starts the clear, and the event that woke it follows in the same turn.
        await Promise.all([clearStaleUpdateProgress(), checkScheduledUpdates()])

        expect(m.list).not.toHaveBeenCalled()
        expect(store.get("updateProgress")).toMatchObject({ ...run, running: false })
    })

    it("counts as dead 15 minutes after its last sign of life, however long ago it started", async () => {
        const { updatesSourcesHandlers } = await import("./handlers")
        const check = () => updatesSourcesHandlers["updates:check"]!({ type: "updates:check" }, { sender: {} })
        const startedAt = m.now - 60 * 60_000
        store.set("updateProgress", { ...run, startedAt, at: m.now - 14 * 60_000 })
        expect(await check()).toEqual({ started: false, alreadyRunning: true })
        store.set("updateProgress", { ...run, startedAt, at: m.now - 16 * 60_000 })
        expect(await check()).toEqual({ started: true })
        await vi.waitFor(() => expect(store.get("updateProgress")).toMatchObject({ running: false, total: 0 }))
    })

    it("shows a sign of life with every title of a check that takes longer than that", async () => {
        const { checkUpdates } = await import("./handlers")
        const { isCheckDead } = await import("./update-schedule")
        for (let i = 0; i < 320; i++) await seed(`t${i}`, "s-one", "s-one.test")
        const from = m.now
        const seen: boolean[] = []
        m.list.mockImplementation(async () => {
            seen.push(isCheckDead(store.get("updateProgress") as { startedAt: number }, m.now))
            m.now += 1_000
            return []
        })
        await checkUpdates()
        expect(m.now - from).toBeGreaterThan(15 * 60_000)
        expect(seen).toHaveLength(320)
        expect(seen).not.toContain(true)
    })
})
