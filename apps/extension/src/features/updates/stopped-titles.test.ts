import "fake-indexeddb/auto"
import { SourceChallengeError, SourceRequestError } from "@amr/source-sdk"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { titleRows } from "../../core/views/title-rows"
import { groupUpdateProblems, retryTitleIds, waitingCount, type UpdateStatusLike } from "../sources/fix-it-groups"
import { titleCheckLine, type TitleCheckStatus } from "../sources/title-check-line"
import { dropSettledTitles, mergeSiteOffTitles, mergeSourceStatus } from "./update-status-merge"

const m = vi.hoisted(() => ({ list: vi.fn(), now: 0, off: "" }))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: () => false,
    isTabListSource: () => false,
    lacksSiteAccess: async (id: string) => id === m.off,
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
    m.off = ""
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
        lastCheckedAt: (store.get("updateLastChecked") as Record<string, number> | undefined)?.[mangaId] ?? 1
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
            ["a"],
            new Set(["1", "2"])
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

    const groups = () => groupUpdateProblems(status())
    it.each([
        ["whose page is gone", fails(404), () => groups().lost.map(title => title.mangaId)],
        [
            "whose link cannot be read",
            () => {
                throw new Error("The source link cannot be refreshed")
            },
            () => groups().lost.map(title => title.mangaId)
        ],
        ["that failed", fails(500), () => retryTitleIds(status(), groups())]
    ])(
        "a title %s keeps its place when a scheduled check is stopped before asking for it",
        async (_, trouble, place) => {
            const { checkUpdates, checkScheduledUpdates } = await load()
            for (const refuse of [challenge, fails(403)]) {
                // One title on the address that is dropped, one on the site's other address, which is passed over later.
                for (const id of SEVEN) await seed(id, "s-one", id === "g" ? "www.s-one.test" : "s-one.test")
                answer = id => void (id >= "f" && trouble())
                await checkUpdates()
                expect(place().sort()).toEqual(["f", "g"])
                m.now += 7 * HOUR
                store.set("updateLastChecked", Object.fromEntries(SEVEN.slice(1).map(id => [id, m.now - 7 * HOUR])))
                asked = []
                answer = refuse
                await checkScheduledUpdates()
                expect(asked).toEqual(["a"])
                expect(place().sort()).toEqual(["f", "g"])
                expect(verifyCount() + (status().skippedSources["s-one"] ?? 0)).toBe(5)
                m.now += 13 * HOUR
            }
        }
    )

    it("a title that waits for a pause or for a visit keeps that too", async () => {
        const { checkScheduledUpdates } = await load()
        for (const id of SEVEN) await seed(id)
        store.set("updateStatus", {
            checked: 7,
            updated: 0,
            failed: 0,
            checkedAt: 1,
            notReachedIds: { "s-one": ["f"] },
            listTitles: [{ mangaId: "g", sourceId: "s-one", kind: "visit" }],
            trackingOnly: { "s-one": 1 }
        })
        answer = challenge
        await checkScheduledUpdates()
        expect(asked).toEqual(["a"])
        expect(verifyCount()).toBe(5)
        expect(lineOf("f")).toBe("Not checked yet: the site asked for a pause")
        expect(lineOf("g")).toBe("Updates when you visit")
    })

    it("a site whose titles were dropped with another's replaces its old count without names", async () => {
        const { checkScheduledUpdates } = await load()
        for (const id of ["a", "b"]) await seed(id, "s-one", "s-one.test")
        for (const id of ["x", "y"]) await seed(id, "s-two", "s-one.test")
        // Read just now, so not due.
        for (const id of ["v", "w"]) await seed(id, "s-two")
        store.set("updateLastChecked", { v: m.now, w: m.now })
        const old = { checked: 6, updated: 0, failed: 0, checkedAt: 1 }
        store.set("updateStatus", { ...old, skippedSources: { "s-one": 2, "s-two": 2 } })
        answer = fails(403)
        await checkScheduledUpdates()
        expect(asked).toHaveLength(1)
        expect(status().skippedSources).toEqual({ "s-one": 2, "s-two": 2 })
    })

    it("a status written while the library is being read is not lost", async () => {
        const { statusWithSiteOffTitles } = await load()
        for (const id of SEVEN) await seed(id)
        const written = (checkedAt: number) => ({ checked: 7, updated: 0, failed: 0, checkedAt })
        store.set("updateStatus", written(1))
        let checkedAt = 1
        const read = titleRows.read.bind(titleRows)
        vi.spyOn(titleRows, "read").mockImplementation(() => {
            store.set("updateStatus", written(++checkedAt))
            return read()
        })
        const shown = await statusWithSiteOffTitles()
        expect(checkedAt).toBeGreaterThan(1)
        expect([status().checkedAt, shown?.checkedAt]).toEqual([checkedAt, checkedAt])
    })

    // What Fix updates names and opens.
    const waits = () => {
        const [row] = status().needsVerify
        const ids = Object.values(row!.titleIds!).flat()
        expect(ids).toContain(row!.sampleTitle)
        expect(row!.openUrl).toMatch(new RegExp(`/title/${row!.sampleTitle}$`))
        expect(row!.titleIds![row!.sourceId]).toContain(row!.sampleTitle)
        expect(row!.count).toBe(ids.length)
        return row!
    }
    it("the row about a browser check names and opens a title that still waits", async () => {
        const { checkUpdates, checkScheduledUpdates, statusWithSiteOffTitles } = await load()
        for (const id of SEVEN) await seed(id)
        for (const id of ["x", "y"]) await seed(id, "s-two", "s-one.test")
        answer = challenge
        await checkUpdates()
        expect(waits().count).toBe(9)

        answer = () => {}
        const read = async (run: (id: string) => Promise<unknown>) => {
            const { sampleTitle, count } = waits()
            await run(sampleTitle)
            expect(waits().count).toBe(count - 1)
            expect(waits().sampleTitle).not.toBe(sampleTitle)
        }
        await read(id => checkUpdates(undefined, [id]))
        await read(async id => {
            const stamps = [...SEVEN, "x", "y"].map(title => [title, m.now - (title === id ? 9 : 0) * HOUR])
            store.set("updateLastChecked", Object.fromEntries(stamps))
            asked = []
            await checkScheduledUpdates()
            expect(asked).toEqual([id])
        })
        await read(async id => {
            await db.manga.delete(id)
            invalidateAllViews()
            await statusWithSiteOffTitles()
        })
        await read(async id => {
            await seed(id, "s-two", "s-two.test")
            invalidateAllViews()
            await statusWithSiteOffTitles()
        })
        m.off = "s-one"
        const { siteAccessChanged } = await load()
        siteAccessChanged()
        await statusWithSiteOffTitles()
        expect(waits()).toMatchObject({ sourceId: "s-two", count: 2 })
    })

    it("two sources on one address share one row, and a check of one of them leaves the other's titles", async () => {
        const { checkUpdates } = await load()
        for (const id of ["a", "b"]) await seed(id, "s-one", "s-one.test")
        for (const id of ["x", "y"]) await seed(id, "s-two", "s-one.test")
        for (const [first, second] of [
            ["s-one", "s-two"],
            ["s-two", "s-one"]
        ] as const) {
            const titles = { "s-one": ["a", "b"], "s-two": ["x", "y"] }
            answer = challenge
            await checkUpdates()
            await checkUpdates([first])
            await checkUpdates([second])
            expect(status().needsVerify.map(row => [row.origin, row.count])).toEqual([["https://s-one.test", 4]])
            answer = () => {}
            await checkUpdates([first])
            for (const id of titles[first]) expect(lineOf(id, first), id).toBeUndefined()
            for (const id of titles[second]) expect(lineOf(id, second), id).toBe(VERIFY)
            expect(waits()).toMatchObject({ sourceId: second, count: 2 })
            await checkUpdates([second])
            expect(status().needsVerify).toEqual([])
        }
    })

    it.each([
        ["browser check", challenge, () => status().needsVerify[0]!.titleIds],
        ["block", fails(403), () => status().skippedTitleIds]
    ])(
        "the first check ever counts a title once: a %s at its address, a pause at its source",
        async (_, refuse, stopped) => {
            const { checkScheduledUpdates } = await load()
            await seed("a", "s-one")
            await seed("x", "s-two", "s-one.test")
            await seed("y", "s-two")
            // Asked for in this order: x waits on the address that a is stopped at.
            store.set("updateLastChecked", { x: m.now - 20 * HOUR, y: m.now - 21 * HOUR, a: m.now - 22 * HOUR })
            answer = (id, host) => (host === "s-one.test" ? refuse : fails(429))(id, host)
            await checkScheduledUpdates()
            expect(asked).toEqual(["a", "y"])
            expect(stopped()).toEqual({ "s-one": ["a"], "s-two": ["x"] })
            expect([status().failedTitleIds, status().notReachedIds]).toEqual([{ "s-two": ["y"] }, {}])
        }
    )
    it("two rows for one address, stored by an older version, become one", () => {
        const row = { origin: "https://a.example", openUrl: "", sampleTitle: "1" }
        const needsVerify = [
            { ...row, sourceId: "a", count: 2 },
            { ...row, sourceId: "b", count: 1 }
        ]
        const next = mergeSiteOffTitles({ checked: 0, updated: 0, failed: 0, checkedAt: 1, needsVerify }, [])
        expect(next.needsVerify).toMatchObject([{ ...row, sourceId: "a", count: 3 }])
    })

    it("a count is never more than its named titles and the titles its site has", () => {
        const row = { origin: "https://a.example", openUrl: "", sampleTitle: "1" }
        const counted = (needsVerify: Array<Record<string, unknown>>) =>
            dropSettledTitles(
                { checked: 0, updated: 0, failed: 0, checkedAt: 1, needsVerify },
                { sitesOf: id => [id < "3" ? "a" : "b"], titlesOn: () => 2 }
            ).needsVerify?.map(next => next["count"])
        expect(counted([{ ...row, sourceId: "a", count: 5 }])).toEqual([2])
        expect(counted([{ ...row, sourceId: "a", count: 5, titleIds: { a: ["1"] } }])).toEqual([2])
        expect(counted([{ ...row, sourceId: "a", count: 4, titleIds: { a: ["1", "2"], b: ["3", "4"] } }])).toEqual([4])
    })

    it("a title read by a check that was cut off no longer says it was not checked", async () => {
        const { checkUpdates, checkScheduledUpdates, abortLongRunningTasks } = await load()
        for (const [refuse, line] of [
            [challenge, VERIFY],
            [fails(403), BLOCKED]
        ] as const) {
            for (const id of SEVEN) await seed(id)
            answer = refuse
            await checkUpdates()
            m.now += 13 * HOUR
            asked = []
            answer = () => void (asked.length === 3 && abortLongRunningTasks())
            await checkScheduledUpdates()
            expect(asked).toHaveLength(3)
            expect(lineOf(asked[0]!)).toBeUndefined()
            expect(lineOf(SEVEN.find(id => !asked.includes(id))!)).toBe(line)
            m.now += HOUR
        }
    })
})

describe("a new chapter found by a check", () => {
    const abort = async () => (await load()).abortLongRunningTasks()
    const failToSaveProgress = () => {
        const { local } = browser.storage
        const set = local.set.bind(local)
        local.set = async (items: Record<string, unknown>) => {
            const { currentTitle } = (items["updateProgress"] ?? {}) as { currentTitle?: string }
            if (currentTitle !== "b") return set(items)
            local.set = set
            throw new Error("no room")
        }
    }
    it.each([
        ["that ends", "all", () => {}],
        ["that ends", "alarm", () => {}],
        ["that ends", "retry", () => {}],
        ["that is stopped for an update of the extension", "all", abort],
        ["that is stopped for an update of the extension", "alarm", abort],
        ["that is stopped for an update of the extension", "retry", abort],
        ["that breaks", "all", failToSaveProgress],
        ["of one site, whose reader asked for it and sees it", "site", () => {}]
    ] as const)("%s is announced once (%s)", async (_, kind, end) => {
        const { checkUpdates, checkScheduledUpdates } = await load()
        const { notifyNewChapters } = await import("./notifications")
        vi.mocked(notifyNewChapters).mockClear()
        const announced = () => vi.mocked(notifyNewChapters).mock.calls.flatMap(([titles]) => titles)
        for (const id of ["a", "b"]) {
            await seed(id)
            await db.manga.update(id, { latestChapterId: `${id}-1`, latestChapterNumber: 1 })
        }
        m.list.mockImplementation(async ({ id }: LibraryManga) => {
            asked.push(id)
            if (asked.length === 1) await end()
            return [
                {
                    id: `${id}-2`,
                    mangaId: id,
                    sourceId: "s-one",
                    title: "",
                    url: `https://s-one.test/${id}/2`,
                    sortKey: 2
                }
            ]
        })
        const run = () => {
            if (kind === "alarm") return checkScheduledUpdates()
            return checkUpdates(kind === "site" ? ["s-one"] : undefined, kind === "retry" ? ["a", "b"] : undefined)
        }
        await run()
        const found = (await db.manga.toArray()).filter(title => title.latestChapterNumber === 2)
        expect(found.map(title => title.id)).toEqual(end === abort || end === failToSaveProgress ? ["a"] : ["a", "b"])
        expect(announced()).toEqual(kind === "site" ? [] : found.map(title => title.id))
        m.now += 7 * HOUR
        await run()
        expect(announced()).toEqual(kind === "site" ? [] : ["a", "b"])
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
    // In every third run the two sources share their addresses, so one refusal stands for both.
    const shared = n % 3 === 0
    const moodOf = (id: string) => (shared ? "s-one" : site.get(id)!)
    for (let i = 0; i < 14; i++) {
        const sourceId = i % 2 ? "s-one" : "s-two"
        site.set(`t${i}`, sourceId)
        await seed(`t${i}`, sourceId, `${i % 4 > 1 ? "www." : ""}${shared ? "s-one" : sourceId}.test`)
    }
    const now = new Map<string, Outcome>()
    for (let step = 0; step < 14; step++) {
        const moods = new Map(["s-one", "s-two"].map(id => [id, pick(["read", "verify", "blocked", "waiting"])]))
        const patience = Math.floor(next() * 4)
        const broken = pick([...site.keys()])
        const count = new Map<string, number>()
        const heard = new Map<string, Outcome>()
        asked = []
        answer = (id, host) => {
            const sourceId = moodOf(id)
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
        for (const id of scope) {
            const mood = moods.get(moodOf(id)) as Outcome
            // A scheduled check that is stopped says nothing new about a problem it did not ask about.
            const stands =
                kind === "alarm" &&
                !asked.includes(id) &&
                mood !== "waiting" &&
                /failed|waiting/.test(now.get(id) ?? "")
            now.set(id, heard.get(id) ?? (stands ? now.get(id)! : mood))
        }
        if (next() < 0.25) {
            const gone = pick([...site.keys()])
            await db.manga.delete(gone)
            invalidateAllViews()
            site.delete(gone)
            now.delete(gone)
            if (status()) await statusWithSiteOffTitles()
        }
        if (!shared && next() < 0.25) {
            const moved = pick([...site.keys()])
            const to = site.get(moved) === "s-one" ? "s-two" : "s-one"
            await seed(moved, to)
            invalidateAllViews()
            site.set(moved, to)
            now.delete(moved)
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
        for (const row of status().needsVerify) {
            const waiting = [...now].filter(([, outcome]) => outcome === "verify").map(([id]) => id)
            expect(waiting, `${where}: named`).toContain(row.sampleTitle)
            expect(row.openUrl, `${where}: opened`).toMatch(new RegExp(`/title/${row.sampleTitle}$`))
        }
        expect(new Set(status().needsVerify.map(row => row.origin)).size).toBe(status().needsVerify.length)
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
