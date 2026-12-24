import "fake-indexeddb/auto"
import { SourceChallengeError, SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { groupUpdateProblems, retryTitleIds, waitingCount, type UpdateStatusLike } from "../sources/fix-it-groups"
import { titleCheckLine, type TitleCheckStatus } from "../sources/title-check-line"
import { mergeSiteOffTitles, mergeSourceStatus } from "./update-status-merge"

const m = vi.hoisted(() => ({ list: vi.fn(), now: 0 }))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: () => false,
    isTabListSource: () => false,
    lacksSiteAccess: async () => false,
    rollBackHealedRecipe: vi.fn()
}))
vi.mock("./notifications", () => ({ notifyNewChapters: vi.fn(async () => {}) }))
vi.mock("../metadata", () => ({ resolveMetadata: vi.fn(async () => null) }))
vi.mock("../sources/sources", () => ({
    listMangaChapters: m.list,
    findMovedSeriesFor: vi.fn(async () => null),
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

const HOUR = 60 * 60_000
let off = () => {}
beforeAll(() => void (off = registerFakeSites("s-one", "s-two")))
afterAll(() => off())

type Status = TitleCheckStatus & {
    failed: number
    needsVerify: NonNullable<UpdateStatusLike["needsVerify"]>
    skippedSources: Record<string, number>
}
type Answer = (id: string, host: string) => void
let store: Map<string, unknown>
let asked: string[]
let answer: Answer
const status = () => store.get("updateStatus") as Status

const challenge: Answer = () => {
    throw new SourceChallengeError("https://s-one.test", 403)
}
const fails = (code: number) => (): void => {
    throw new SourceRequestError(`Request failed with status ${code}`, code)
}

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    invalidateAllViews()
    store = new Map<string, unknown>([["settings", { updateIntervalMinutes: 60, autoPauseDays: 0 }]])
    asked = []
    answer = () => {}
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
    for (const name of ["info", "warn", "debug", "error"] as const) vi.spyOn(console, name).mockImplementation(() => {})
    m.list.mockReset()
    m.list.mockImplementation(async (item: LibraryManga, link: { url: string }) => {
        m.now += 1000
        asked.push(item.id)
        answer(item.id, new URL(link.url).host)
        return []
    })
})
afterEach(() => vi.restoreAllMocks())

const seed = async (id: string, sourceId = "s-one", host = `${sourceId}.test`) => {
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
    } as unknown as LibraryManga)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId,
        sourceMangaId: id,
        url: `https://${host}/title/${id}`,
        title: id,
        addedAt: 1,
        updatedAt: 1
    })
}
const load = () => import("./handlers")
const lineOf = (mangaId: string, sourceId = "s-one") =>
    titleCheckLine(status(), {
        mangaId,
        sourceId,
        manual: false,
        onHold: false,
        visitsOnly: false,
        lastCheckedAt: 1
    })
const VERIFY = "Not checked: the site wants a quick browser check"
const BLOCKED = "Not checked: the site blocks automated checks"
const verifyCount = () => status().needsVerify.reduce((n, row) => n + row.count, 0)
const retryNow = async () => {
    const { checkUpdates } = await load()
    await checkUpdates(undefined, retryTitleIds(status(), groupUpdateProblems(status())))
}
const SEVEN = ["a", "b", "c", "d", "e", "f", "g"]

describe("titles stopped by their site", () => {
    it.each([
        ["met a browser check", challenge, VERIFY],
        ["was refused with 502", fails(502), BLOCKED]
    ])("a title that was read has no line when a later one of its site %s", async (_what, refuse, line) => {
        const { checkUpdates } = await load()
        for (const id of SEVEN) await seed(id)
        answer = (id, host) => void (asked.length > 4 && refuse(id, host))
        await checkUpdates()
        expect(asked).toHaveLength(5)
        for (const id of SEVEN) expect(lineOf(id), id).toBe(asked.slice(0, 4).includes(id) ? undefined : line)
    })

    it("Retry now adds the titles that meet the browser check again to those that still wait", async () => {
        const { checkUpdates } = await load()
        for (const id of [...SEVEN, "h", "i"]) await seed(id)
        answer = (id, host) => (id === "a" || id === "b" ? fails(500)() : challenge(id, host))
        // The two that fail are asked first.
        store.set("updateLastChecked", Object.fromEntries(SEVEN.slice(2).map(id => [id, m.now - HOUR])))
        await checkUpdates()
        const failed = Object.values(status().failedTitleIds ?? {}).flat()
        const waiting = verifyCount()
        expect(waiting + failed.length).toBe(9)
        expect(failed.length).toBeGreaterThan(0)
        answer = challenge
        await retryNow()
        expect(verifyCount()).toBe(9)
        expect(status().needsVerify).toHaveLength(1)
        expect(status().failed).toBe(0)
    })

    it.each([
        ["browser check", challenge, () => verifyCount(), VERIFY],
        ["block", fails(403), () => status().skippedSources["s-one"] ?? 0, BLOCKED]
    ])("a scheduled check counts each title a %s stops once, however often it runs", async (_, refuse, count, line) => {
        const { checkScheduledUpdates, checkUpdates } = await load()
        for (const id of SEVEN) await seed(id, "s-one", id < "d" ? "s-one.test" : "www.s-one.test")
        answer = refuse
        for (let run = 0; run < 3; run++) {
            await checkScheduledUpdates()
            expect(count()).toBe(7)
            for (const id of SEVEN) expect(lineOf(id), id).toBe(line)
            m.now += 7 * HOUR
        }
        expect(asked).toHaveLength(3)
        answer = () => {}
        await checkUpdates(undefined, ["a"])
        expect([count(), lineOf("a")]).toEqual([6, undefined])
        await checkScheduledUpdates()
        expect([count(), lineOf("g")]).toEqual([0, undefined])
    })

    it("a title that was removed or moved to another site leaves the count", async () => {
        const { checkScheduledUpdates, statusWithSiteOffTitles } = await load()
        for (const refuse of [challenge, fails(403)]) {
            for (const id of SEVEN) await seed(id)
            answer = refuse
            await checkScheduledUpdates()
            await db.manga.delete("a")
            await seed("b", "s-two")
            invalidateAllViews()
            await statusWithSiteOffTitles()
            const { needsVerify, skippedSources } = status()
            expect((needsVerify[0]?.count ?? 0) + (skippedSources["s-one"] ?? 0)).toBe(5)
            expect(lineOf("b", "s-two")).toBeUndefined()
            m.now += 7 * HOUR
        }
    })

    it("a status without title ids counts and reads as before, until a check reaches its site", async () => {
        const { checkScheduledUpdates, checkUpdates } = await load()
        for (const id of SEVEN) await seed(id)
        await seed("z", "s-two")
        const row = { origin: "https://s-one.test", sourceId: "s-one", openUrl: "", sampleTitle: "b" }
        const old = {
            checked: 8,
            updated: 0,
            failed: 1,
            checkedAt: 1,
            errors: [{ mangaId: "a", title: "a", message: "", sourceId: "s-one", cause: "http-500" }],
            failedTitleIds: { "s-one": ["a"] },
            failuresBySource: { "s-one": 1 },
            needsVerify: [{ ...row, count: 6 }],
            skippedSources: { "s-two": 1 }
        }
        store.set("updateStatus", old)
        expect([lineOf("b"), lineOf("z", "s-two")]).toEqual([VERIFY, BLOCKED])
        answer = challenge
        await checkUpdates(undefined, ["a"])
        expect([verifyCount(), status().skippedSources]).toEqual([7, { "s-two": 1 }])
        m.now += 7 * HOUR
        answer = () => {}
        await checkScheduledUpdates()
        expect([verifyCount(), lineOf("b"), lineOf("z", "s-two")]).toEqual([0, undefined, undefined])
    })

    it("a check of one site replaces the titles of that site only", () => {
        const base = { checked: 0, updated: 0, failed: 0, checkedAt: 1 }
        const next = mergeSourceStatus(
            { ...base, skippedSources: { a: 2, b: 1 }, skippedTitleIds: { a: ["1", "2"], b: ["3"] } },
            { ...base, skippedSources: { a: 1 }, skippedTitleIds: { a: ["2"] } },
            ["a"]
        )
        expect(next).toMatchObject({ skippedSources: { a: 1, b: 1 }, skippedTitleIds: { a: ["2"], b: ["3"] } })
    })

    it("a title whose site is off now no longer waits for a browser check there", () => {
        const next = mergeSiteOffTitles(
            {
                checked: 0,
                updated: 0,
                failed: 0,
                checkedAt: 1,
                needsVerify: [{ origin: "https://a.example", sourceId: "a", count: 2, titleIds: { a: ["1", "2"] } }]
            },
            [{ mangaId: "1", sourceId: "a", reason: "site-off" }]
        )
        expect(next.needsVerify).toMatchObject([{ count: 1, titleIds: { a: ["2"] } }])
    })
})

// Sites in changing moods, checked in every way there is. What the status counts and what each title says must be what
// happened to that title when it was last checked.
const random = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
}
type Outcome = "read" | "verify" | "blocked" | "waiting" | "failed"
const LINE: Record<Outcome, RegExp> = {
    read: /^none$/,
    verify: /quick browser check$/,
    blocked: /blocks automated checks$/,
    waiting: /asked for a pause$/,
    failed: /^Last check failed/
}

it.each(Array.from({ length: 12 }, (_, i) => i + 1))("counts and lines are what happened, random run %i", async n => {
    const next = random(n * 7919)
    const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!
    const { checkUpdates, checkScheduledUpdates, statusWithSiteOffTitles } = await load()
    const site = new Map<string, string>()
    for (let i = 0; i < 14; i++) {
        const sourceId = i % 2 ? "s-one" : "s-two"
        site.set(`t${i}`, sourceId)
        await seed(`t${i}`, sourceId, `${i % 4 > 1 ? "www." : ""}${sourceId}.test`)
    }
    const now = new Map<string, Outcome>()
    for (let step = 0; step < 14; step++) {
        const moods = new Map(["s-one", "s-two"].map(id => [id, pick(["read", "verify", "blocked", "waiting"])]))
        const patience = Math.floor(next() * 4)
        const broken = pick([...site.keys()])
        const count = new Map<string, number>()
        const heard = new Map<string, Outcome>()
        answer = (id, host) => {
            const sourceId = site.get(id)!
            const mood = moods.get(sourceId)!
            count.set(sourceId, (count.get(sourceId) ?? 0) + 1)
            heard.set(id, "failed")
            if (id === broken) fails(500)()
            if (mood !== "read" && count.get(sourceId)! > patience) {
                if (mood === "waiting") fails(429)()
                heard.delete(id)
                if (mood === "verify") throw new SourceChallengeError(`https://${host}`, 403)
                fails(403)()
            }
            heard.set(id, "read")
        }
        const kind = pick(["all", "site", "retry", "alarm", "alarm"])
        const only = pick(["s-one", "s-two"])
        const retried = status() ? retryTitleIds(status(), groupUpdateProblems(status())) : []
        const scope = [...site.keys()].filter(id =>
            kind === "site" ? site.get(id) === only : kind === "retry" ? retried.includes(id) : true
        )
        if (kind === "all") await checkUpdates()
        else if (kind === "site") await checkUpdates([only])
        else if (kind === "alarm") await checkScheduledUpdates()
        else if (retried.length > 0) await checkUpdates(undefined, retried)
        for (const id of scope) now.set(id, heard.get(id) ?? (moods.get(site.get(id)!) as Outcome))
        if (next() < 0.25) {
            const gone = pick([...site.keys()])
            await db.manga.delete(gone)
            invalidateAllViews()
            site.delete(gone)
            now.delete(gone)
            if (status()) await statusWithSiteOffTitles()
        }
        m.now += 7 * HOUR
        // The first check of one site stands for no status yet.
        if (!status()) {
            now.clear()
            continue
        }
        const where = `step ${step} ${kind}`
        const having = (outcome: Outcome) => [...now.values()].filter(value => value === outcome).length
        for (const [id, outcome] of now)
            expect(lineOf(id, site.get(id)) ?? "none", `${where} ${id}`).toMatch(LINE[outcome])
        const named = [
            ...status().needsVerify.map(row => row.titleIds),
            status().skippedTitleIds,
            status().failedTitleIds,
            status().notReachedIds
        ].flatMap(ids => Object.values(ids ?? {}).flat())
        expect(new Set(named).size, `${where}: a title in two lists`).toBe(named.length)
        expect(
            {
                verify: verifyCount(),
                blocked: Object.values(status().skippedSources).reduce((a, b) => a + b, 0),
                waiting: waitingCount(groupUpdateProblems(status())),
                failed: status().failed
            },
            where
        ).toEqual({
            verify: having("verify"),
            blocked: having("blocked"),
            waiting: having("waiting"),
            failed: having("failed")
        })
    }
})
