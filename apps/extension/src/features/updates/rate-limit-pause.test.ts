import "fake-indexeddb/auto"
import { SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { safeParseRuntimeRequest } from "../../runtime"
import { groupUpdateProblems, retryTitleIds, waitingCount, waitingLine } from "../sources/fix-it-groups"

const m = vi.hoisted(() => ({
    list: vi.fn(),
    genres: vi.fn(),
    now: 0,
    profile: false,
    notified: [] as string[][]
}))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: () => m.profile,
    isTabListSource: () => false,
    lacksSiteAccess: async () => false,
    rollBackHealedRecipe: vi.fn()
}))
vi.mock("./notifications", () => ({ notifyNewChapters: async (t: string[]) => void m.notified.push(t) }))
vi.mock("../metadata", () => ({ resolveMetadata: vi.fn(async () => null) }))
vi.mock("../sources/sources", () => ({
    listMangaChapters: m.list,
    findMovedSeriesFor: vi.fn(async () => null),
    listChaptersForSource: vi.fn(),
    checkSourcePermission: vi.fn(),
    getMangaChapters: vi.fn(),
    resolveGenresFor: m.genres,
    resolveCoverFor: vi.fn(),
    searchManga: vi.fn(),
    chaptersForLanguage: <T>(c: T[]) => c
}))
vi.mock("../../background/handler-types", async importOriginal => ({
    ...(await importOriginal<typeof import("../../background/handler-types")>()),
    delay: (ms: number) => {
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
const MIN = 60_000
let off = () => {}
beforeAll(() => void (off = registerFakeSites("s-one", "s-two")))
afterAll(() => off())
let store: Map<string, unknown>
let asked: string[]
let answer: (id: string, host: string) => unknown
const limited = (retryAfterMs?: number) => {
    throw new SourceRequestError("Request failed with status 429", 429, { retryAfterMs })
}
beforeEach(async () => {
    await _resetProtectedStoreForTests()
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    invalidateAllViews()
    store = new Map()
    asked = []
    m.profile = false
    m.notified = []
    answer = () => []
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
                },
                remove: async () => {}
            }
        },
        alarms: { create: async () => {} },
        runtime: { getManifest: () => ({ version: "1.0.0" }) }
    }
    m.now = Date.parse("2026-01-01T12:00:00Z")
    vi.spyOn(Date, "now").mockImplementation(() => m.now)
    for (const name of ["warn", "debug", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {})
    m.genres.mockReset()
    m.list.mockReset()
    m.list.mockImplementation(async (item: LibraryManga, link: { url: string }) => {
        m.now += 1000
        asked.push(item.id)
        return answer(item.id, new URL(link.url).host)
    })
})
afterEach(() => vi.restoreAllMocks())
const seed = async (id: string, sourceId = "s-one", host = `${sourceId}.test`, extra: Partial<LibraryManga> = {}) => {
    await db.manga.put({
        id,
        title: id,
        normalizedTitle: id,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId,
        sourceUrl: `https://${host}/${id}/1`,
        ...extra
    } as unknown as LibraryManga)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId,
        sourceMangaId: id,
        url: `https://${host}/title/${id}`,
        addedAt: 1,
        updatedAt: 1
    })
}
type S = {
    failed: number
    failedTitleIds: Record<string, string[]>
    notReachedIds: Record<string, string[]>
    pausedUntil: Record<string, number>
    relinkTitleIds: Record<string, string[]>
    shortLists: Record<string, number>
}
const status = () => store.get("updateStatus") as S
const load = () => import("./handlers")
const chapter = (id: string, n: number) => ({
    id: `${id}-${n}`,
    mangaId: id,
    sourceId: "s-one",
    title: `Ch.${n}`,
    sortKey: n,
    url: `https://s-one.test/${id}/${n}`
})

it("a paused site is asked for nothing by the next check, also when its titles are saved under two addresses", async () => {
    const { checkUpdates } = await load()
    await seed("a1", "s-one", "s-one.test")
    for (const id of ["b1", "b2", "b3"]) await seed(id, "s-one", "www.s-one.test")
    answer = () => limited(120 * MIN)
    await checkUpdates()
    expect(asked).toEqual(["a1"])
    expect(status().notReachedIds).toEqual({ "s-one": ["b1", "b2", "b3"] })
    expect(waitingLine(status().pausedUntil["s-one"]!, m.now)).toContain("Nothing is sent to it before")
    asked.length = 0
    answer = () => []
    const s = status() as never
    await checkUpdates(undefined, retryTitleIds(s, groupUpdateProblems(s)))
    expect(asked, "Retry now, five seconds into a two hour pause").toEqual([])
})

it("a title that is waiting is not also one to relink, and Retry now takes it", async () => {
    const { checkUpdates, checkScheduledUpdates } = await load()
    store.set("settings", { updateIntervalMinutes: 60, autoPauseDays: 0 })
    await seed("a")
    await seed("b")
    answer = id => {
        if (id === "b") throw new Error("The source link cannot be refreshed")
        return []
    }
    await checkUpdates()
    expect(status().relinkTitleIds).toEqual({ "s-one": ["b"] })
    m.now += 61 * MIN
    answer = () => limited()
    await checkScheduledUpdates()
    answer = () => []
    await checkUpdates(undefined, ["a"])
    const s = status() as never
    const groups = groupUpdateProblems(s)
    expect(groups.lost.map(t => t.mangaId).filter(id => status().notReachedIds["s-one"]?.includes(id))).toEqual([])
    expect(waitingCount(groups)).toBe(1)
    const mangaIds = retryTitleIds(s, groups)
    expect(mangaIds).toEqual(["b"])
    expect(safeParseRuntimeRequest({ type: "updates:check", mangaIds }).success, "what the button sends").toBe(true)
})

it("the page does not say nothing is sent before a time once the pause was lifted", async () => {
    const { checkUpdates } = await load()
    for (const id of ["a", "b", "c", "d"]) await seed(id)
    answer = () => limited(300 * MIN)
    await checkUpdates()
    answer = () => []
    await checkUpdates(undefined, ["a"])
    const until = status().pausedUntil["s-one"]!
    expect(waitingLine(until, m.now)).not.toContain("Nothing is sent to it before")
    asked.length = 0
    await checkUpdates(undefined, ["b", "c", "d"])
    expect(asked, "though the retry does send").toEqual(["b", "c", "d"])
})

it("a pause the site asked for outlives another refusal inside it", async () => {
    const { checkUpdates } = await load()
    for (const id of ["a", "b", "c"]) await seed(id)
    answer = () => limited(300 * MIN)
    await checkUpdates()
    answer = () => {
        throw new SourceRequestError("Request failed with status 403", 403)
    }
    await checkUpdates(undefined, ["a"])
    asked.length = 0
    await checkUpdates()
    expect(asked, "check all, ten seconds into a five hour pause").toEqual([])
})

it("the genre lookup's 429 also holds back the update check that follows", async () => {
    const { backfillMangaGenres, checkUpdates } = await load()
    for (const id of ["a", "b", "c"])
        await seed(id, "s-one", "s-one.test", { mangaUrl: `https://s-one.test/title/${id}` })
    m.genres.mockImplementation(async (_s, check) => {
        check?.onRateLimit?.(new SourceRequestError("Request failed with status 429", 429, { retryAfterMs: 120 * MIN }))
        return []
    })
    await backfillMangaGenres()
    expect(m.genres).toHaveBeenCalledTimes(1)
    expect(store.get("updateHostBackoff")).toBeDefined()
    await checkUpdates()
    expect(asked).toEqual([])
})

it("the genre lookup waits for a site only after it really asked it something", async () => {
    const { backfillMangaGenres } = await load()
    for (let i = 0; i < 300; i++) await seed(`t${i}`, i % 2 ? "s-one" : "s-two")
    m.genres.mockResolvedValue([])
    const from = m.now
    await backfillMangaGenres()
    expect(m.now - from).toBeLessThan(300 * 400)

    const sentAt: number[] = []
    m.genres.mockImplementation(async (_s, check) => {
        sentAt.push(m.now)
        check?.onSend?.()
        return []
    })
    await Promise.all([db.manga.clear(), db.sourceLinks.clear()])
    for (const id of ["a", "b", "c"]) await seed(id)
    await backfillMangaGenres()
    expect(sentAt).toHaveLength(3)
    for (const i of [1, 2]) expect(sentAt[i]! - sentAt[i - 1]!).toBeGreaterThanOrEqual(2000)
})

it("a chapter found by Retry now, in a title the check never reached, is announced", async () => {
    const { checkUpdates, checkScheduledUpdates } = await load()
    store.set("settings", { updateIntervalMinutes: 60, autoPauseDays: 0 })
    for (const id of ["a", "b"])
        await seed(id, "s-one", "s-one.test", { latestChapterId: `${id}-1`, latestChapterNumber: 1 })
    answer = () => limited(MIN)
    await checkUpdates()
    m.now += 2 * MIN
    answer = id => [chapter(id, 1), chapter(id, id === "b" ? 2 : 1)]
    await checkUpdates(undefined, ["a", "b"])
    expect((await db.manga.get("b"))!.latestChapterNumber).toBe(2)
    m.now += 61 * MIN
    await checkScheduledUpdates()
    expect(m.notified.flat(), "once, by the retry that read it").toEqual(["b"])
})

it("re-checking a site during its pause keeps the known problem on the page", async () => {
    const { checkUpdates } = await load()
    m.profile = true
    for (const id of ["a", "b"])
        await seed(id, "s-one", "s-one.test", { latestChapterId: `${id}-9`, latestChapterNumber: 9 })
    answer = id => [chapter(id, 3)]
    await checkUpdates()
    expect(status().shortLists).toEqual({ "s-one": 2 })
    store.set("updateHostBackoff", { "s-one.test": { until: m.now + 60 * MIN, step: 0, limited: true } })
    asked.length = 0
    await checkUpdates(["s-one"])
    expect(asked).toEqual([])
    expect(status().shortLists).toEqual({ "s-one": 2 })
})

it("a short list is said to be unread while its site is paused, and only a reading takes it away", async () => {
    const { checkUpdates } = await load()
    m.profile = true
    for (const id of ["a", "b"])
        await seed(id, "s-one", "s-one.test", { latestChapterId: `${id}-9`, latestChapterNumber: 9 })
    answer = id => [chapter(id, 3)]
    await checkUpdates()
    answer = () => limited(60 * MIN)
    await checkUpdates()
    const paused = groupUpdateProblems(status() as never)
    expect(paused.short).toEqual([
        { sourceId: "s-one", count: 2, mangaIds: expect.arrayContaining(["a", "b"]), until: expect.any(Number) }
    ])
    expect([paused.waiting, paused.retry, paused.other]).toEqual([[], [], []])
    expect(waitingLine(paused.short[0]!.until!, m.now, true)).toContain("Not checked again")

    m.now += 61 * MIN
    answer = id => [chapter(id, 3), chapter(id, 9)]
    await checkUpdates(["s-one"])
    expect(groupUpdateProblems(status() as never).short).toEqual([])
})

it("a rate limit on a host that two sources share holds back both", async () => {
    const { checkUpdates } = await load()
    await seed("a", "s-one", "shared.test")
    for (const id of ["b1", "b2"]) await seed(id, "s-two", "shared.test")
    await seed("c", "s-two", "own.test")
    answer = () => limited(60 * MIN)
    await checkUpdates()
    expect(asked).toEqual(["a"])
    answer = () => []
    await checkUpdates(["s-two"])
    expect(asked).toEqual(["a"])
    m.now += 61 * MIN
    await checkUpdates(["s-two"])
    expect(asked.slice(1).sort()).toEqual(["b1", "b2", "c"])
})

it.each(["manual", "scheduled", "retry"])(
    "a title that always trips the limit lets the others get their turn in a few %s runs",
    async how => {
        const { checkUpdates, checkScheduledUpdates } = await load()
        store.set("settings", { updateIntervalMinutes: 60, autoPauseDays: 0 })
        for (const id of ["a", "bad", "c", "d", "e"]) await seed(id)
        answer = id => (id === "bad" ? limited(MIN) : [])
        if (how === "retry") await checkUpdates()
        for (let i = 0; i < 3; i++) {
            const s = status() as never
            if (how === "manual") await checkUpdates()
            else if (how === "scheduled") await checkScheduledUpdates()
            else await checkUpdates(undefined, retryTitleIds(s, groupUpdateProblems(s)))
            m.now += 400 * MIN
        }
        expect([...new Set(asked)].sort()).toEqual(["a", "bad", "c", "d", "e"])
    }
)

it("a pause the genre lookup met while a check's request was under way is kept when that request succeeds", async () => {
    const { backfillMangaGenres, checkUpdates } = await load()
    await seed("a", "s-one", "s-one.test", { mangaUrl: "https://s-one.test/title/a", genres: ["x"] })
    await seed("b", "s-one", "s-one.test", { mangaUrl: "https://s-one.test/title/b", genres: [] })
    m.genres.mockImplementation(async (_s, check) => {
        check?.onRateLimit?.(new SourceRequestError("Request failed with status 429", 429, { retryAfterMs: 120 * MIN }))
        return []
    })
    m.list.mockImplementation(async (item: LibraryManga) => {
        asked.push(item.id)
        if (asked.length === 1) await backfillMangaGenres()
        return []
    })
    await checkUpdates()
    expect(m.genres).toHaveBeenCalledTimes(1)
    expect(asked, "the next title waits").toHaveLength(1)
})

// ask-order.test.ts tries many limits and schedules. These go through the check itself.
it.each([
    { how: "scheduled", every: 30, count: 20, per: 5, alwaysRefused: undefined, runs: 40 },
    { how: "manual", every: 45, count: 20, per: 5, alwaysRefused: undefined, runs: 40 },
    { how: "scheduled", every: 1440, count: 6, per: 5, alwaysRefused: undefined, runs: 4 },
    { how: "mixed", every: 180, count: 12, per: 4, alwaysRefused: "t05", runs: 24 }
])(
    "every title gets its turn: $how every $every min, $count titles, $per answered an hour, always refused: $alwaysRefused",
    async ({ how, every, count, per, alwaysRefused, runs }) => {
        const { checkScheduledUpdates, checkUpdates } = await load()
        store.set("settings", { updateIntervalMinutes: Math.min(every, 720), autoPauseDays: 0 })
        const ids = Array.from({ length: count }, (_, i) => `t${String(i).padStart(2, "0")}`)
        for (const id of ids) await seed(id)
        const reads = new Map<string, number>()
        let answeredAt: number[] = []
        answer = id => {
            answeredAt = answeredAt.filter(at => m.now - at < 60 * MIN)
            if (id === alwaysRefused || answeredAt.length >= per) return limited(60 * MIN)
            answeredAt.push(m.now)
            reads.set(id, (reads.get(id) ?? 0) + 1)
            return []
        }
        for (let i = 0; i < runs; i++) {
            const at = m.now
            await (how === "manual" || (how === "mixed" && i % 3 === 0) ? checkUpdates() : checkScheduledUpdates())
            m.now = Math.max(m.now, at + every * MIN)
        }
        const times = ids.filter(id => id !== alwaysRefused).map(id => reads.get(id) ?? 0)
        expect(Math.min(...times)).toBeGreaterThan(1)
        expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(2)
    }
)

it("a clock set back does not leave a site stuck on the title it always refuses", async () => {
    const { checkUpdates } = await load()
    for (const id of ["bad", "c", "d", "e", "f"]) await seed(id)
    const read = new Set<string>()
    let answered = 0
    answer = id => {
        if (id === "bad" || ++answered > 1) return limited(30 * MIN)
        read.add(id)
        return []
    }
    const checkHourly = async (times: number) => {
        for (let i = 0; i < times; i++) {
            const at = m.now
            answered = 0
            await checkUpdates()
            m.now = at + 60 * MIN
        }
    }
    const ahead = 400 * 24 * 60 * MIN
    m.now += ahead
    await checkHourly(5)
    m.now -= ahead
    read.clear()
    await checkHourly(60)
    expect([...read].sort()).toEqual(["c", "d", "e", "f"])
})
