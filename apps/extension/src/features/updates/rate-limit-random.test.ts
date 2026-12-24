import "fake-indexeddb/auto"
import { SourceRequestError } from "@amr/source-sdk"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { countFixProblems, groupUpdateProblems, retryTitleIds, type UpdateStatusLike } from "../sources/fix-it-groups"

const m = vi.hoisted(() => ({ list: vi.fn(), now: 0 }))
vi.mock("../sources/arch-sources", () => ({
    isTrackingOnlySource: () => false,
    isProfileSource: (id: string) => id === "s-d",
    isTabListSource: () => false,
    lacksSiteAccess: async () => false,
    rollBackHealedRecipe: vi.fn()
}))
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

// s-a has two hosts; s-b and s-c share one; s-d is alone, and tells when a list stops short.
const HOSTS: Record<string, string[]> = {
    "s-a": ["a.test", "www.a.test"],
    "s-b": ["shared.test"],
    "s-c": ["shared.test"],
    "s-d": ["d.test"]
}
const SOURCES = Object.keys(HOSTS)
let off = () => {}
beforeAll(() => void (off = registerFakeSites(...SOURCES)))
afterAll(() => off())

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}
const MIN = 60_000
type Status = UpdateStatusLike & {
    failed: number
    checked: number
    updated: number
    failuresBySource: Record<string, number>
    failedTitleIds: Record<string, string[]>
    relinkTitleIds: Record<string, string[]>
    notReachedIds: Record<string, string[]>
    pausedUntil: Record<string, number>
}

const SEEDS = Number(process.env["RATE_LIMIT_SEEDS"] ?? 60)
const kinds = new Map<string, { count: number; seeds: Set<number>; first: string }>()
let runs = 0
let requests = 0
let limits = 0
const note = (kind: string, seed: number, text: string) => {
    const row = kinds.get(kind) ?? { count: 0, seeds: new Set<number>(), first: `seed ${seed}: ${text}` }
    row.count += 1
    row.seeds.add(seed)
    kinds.set(kind, row)
}

async function sequence(seed: number) {
    const random = rng(seed)
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
    await _resetProtectedStoreForTests()
    await Promise.all([db.manga.clear(), db.sourceLinks.clear(), db.chapters.clear()])
    invalidateAllViews()
    const store = new Map<string, unknown>()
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
    // Each sequence starts later than any other ends, as the module keeps when it last asked a site.
    m.now = Date.parse("2026-01-01T12:00:00Z") + seed * 100 * 24 * 60 * MIN
    const interval = pick([60, 180, 720])
    store.set("settings", { updateIntervalMinutes: interval, autoPauseDays: 0 })

    // refused: the title's own address always answers 429.
    type Fate = "ok" | "http-404" | "http-500" | "bad-link" | "refused" | "short"
    const titles = new Map<string, { source: string; host: string; fate: Fate }>()
    const put = async (id: string, source: string, host: string) => {
        await db.manga.put({
            id,
            title: id,
            normalizedTitle: id,
            authors: [],
            status: "ongoing",
            addedAt: 1,
            updatedAt: 1,
            sourceId: source,
            sourceUrl: `https://${host}/${id}/1`,
            latestChapterId: `${id}-9`,
            latestChapterNumber: 9
        } as unknown as LibraryManga)
        await db.sourceLinks.put({
            mangaId: id,
            sourceId: source,
            sourceMangaId: id,
            url: `https://${host}/title/${id}`,
            addedAt: 1,
            updatedAt: 1
        })
        titles.set(id, { source, host, fate: titles.get(id)?.fate ?? "ok" })
    }
    const n = 6 + Math.floor(random() * 25)
    for (let i = 0; i < n; i++) {
        const source = pick(SOURCES)
        const id = `t${String(i).padStart(2, "0")}`
        await put(id, source, pick(HOSTS[source]!))
        const roll = random()
        const fates: Array<[number, Fate]> = [
            [0.08, "http-404"],
            [0.16, "http-500"],
            [0.22, "bad-link"],
            [0.27, "refused"],
            [0.5, "short"]
        ]
        titles.get(id)!.fate = fates.find(([below]) => roll < below)?.[1] ?? "ok"
    }
    // Each host answers so many requests per ten minutes, then 429.
    const allowance = new Map<string, { per: number; used: number; since: number }>()
    for (const host of new Set(Object.values(HOSTS).flat()))
        allowance.set(host, { per: random() < 0.4 ? 1e9 : 1 + Math.floor(random() * 8), used: 0, since: m.now })

    // The truth: what the last thing that happened to each title was.
    const truth = new Map<string, "ok" | "failed" | "relink" | "never">()
    for (const id of titles.keys()) truth.set(id, "never")
    // Titles whose list was short when it was last read.
    const short = new Set<string>()
    // When each host and source may be asked again: the soonest, which no second limit brings forward, and the latest,
    // as a site that names no time is left alone for longer each time.
    const pausedUntil = new Map<string, { soonest: number; latest: number }>()
    const isPaused = (host: string, source: string, end: "soonest" | "latest" = "soonest") =>
        [host, source].some(key => (pausedUntil.get(key)?.[end] ?? 0) > m.now)
    const sharing = (host: string, source: string) =>
        new Set([source, ...[...titles.values()].filter(title => title.host === host).map(title => title.source)])
    let asked: string[] = []
    let action = ""
    const log: string[] = []
    let limitedThisRun = new Set<string>()
    let runSize = 0
    m.list.mockReset()
    m.list.mockImplementation(async (item: LibraryManga, link: { url: string; sourceId: string }) => {
        const host = new URL(link.url).host
        requests += 1
        const single = runSize === 1
        if (limitedThisRun.has(host)) note("request to a host after its 429 in the same run", seed, action)
        if (!single && isPaused(host, link.sourceId))
            note("request during a pause", seed, `${action} ${item.id} ${host}`)
        m.now += 200 + Math.floor(random() * 2000)
        asked.push(item.id)
        const limit = allowance.get(host)!
        if (m.now - limit.since > 10 * MIN) {
            limit.since = m.now
            limit.used = 0
        }
        limit.used += 1
        const fate = titles.get(item.id)!.fate
        if (limit.used > limit.per || fate === "refused") {
            limits += 1
            const retryAfterMs = pick([undefined, 1000, 5 * MIN, 40 * MIN, 100 * 60 * MIN])
            truth.set(item.id, "failed")
            limitedThisRun.add(host)
            const least = retryAfterMs === undefined ? 30 * MIN : Math.min(Math.max(retryAfterMs, MIN), 360 * MIN)
            const most = retryAfterMs === undefined ? 360 * MIN : least
            const held = pausedUntil.get(host)
            const soonest = Math.max(m.now + least, held?.soonest ?? 0)
            const latest = Math.max(m.now + most, held?.latest ?? 0)
            for (const key of [host, ...sharing(host, link.sourceId)]) {
                const before = pausedUntil.get(key)
                pausedUntil.set(key, {
                    soonest: Math.max(soonest, before?.soonest ?? 0),
                    latest: Math.max(latest, before?.latest ?? 0)
                })
            }
            throw new SourceRequestError("Request failed with status 429", 429, { retryAfterMs })
        }
        if (fate === "bad-link") {
            truth.set(item.id, "relink")
            throw new Error("The source link cannot be refreshed")
        }
        if (fate.startsWith("http")) {
            truth.set(item.id, "failed")
            throw new SourceRequestError(`Request failed with status ${fate.slice(5)}`, Number(fate.slice(5)))
        }
        truth.set(item.id, "ok")
        for (const key of [host, ...sharing(host, link.sourceId)]) pausedUntil.delete(key)
        const isShort = fate === "short" && link.sourceId === "s-d"
        if (isShort) short.add(item.id)
        else short.delete(item.id)
        const last = isShort ? 3 : 9
        return [
            {
                id: `${item.id}-${last}`,
                mangaId: item.id,
                sourceId: link.sourceId,
                title: `Ch.${last}`,
                sortKey: last,
                url: `https://${host}/${item.id}/${last}`
            }
        ]
    })

    const handlers = await import("./handlers")
    const get = () => store.get("updateStatus") as Status | undefined
    const flat = (ids: Record<string, string[]> | undefined) => Object.values(ids ?? {}).flat()

    const verify = (scope: "all" | "some" | "none", wanted: Set<string>) => {
        const status = get()
        if (!status) return
        const failed = flat(status.failedTitleIds)
        const waiting = flat(status.notReachedIds)
        const relink = flat(status.relinkTitleIds)
        const where = `${action} | ${log.slice(-6).join(" > ")}`
        for (const [name, list] of [
            ["failed", failed],
            ["waiting", waiting],
            ["relink", relink]
        ] as const)
            if (new Set(list).size !== list.length) note(`${name} holds a title twice`, seed, where)
        for (const id of waiting) {
            if (failed.includes(id)) note("title both failed and waiting", seed, `${id} ${where}`)
            if (relink.includes(id)) note("title both to relink and waiting", seed, `${id} ${where}`)
        }
        for (const id of failed)
            if (relink.includes(id)) note("title both failed and to relink", seed, `${id} ${where}`)
        const all = [...failed, ...waiting, ...relink]
        for (const id of all) if (!titles.has(id)) note("a removed title is still listed", seed, `${id} ${where}`)
        if (status.failed < 0 || status.checked < 0 || status.updated < 0) note("negative count", seed, where)
        if (status.failed !== failed.length)
            note("failed count is not its titles", seed, `${status.failed} ${failed.length} ${where}`)
        const sum = Object.values(status.failuresBySource ?? {}).reduce((a, b) => a + b, 0)
        if (sum !== status.failed)
            note("failuresBySource differs from failed", seed, `${sum} ${status.failed} ${where}`)
        for (const [id, state] of truth) {
            if (!titles.has(id)) continue
            const listed = waiting.includes(id)
                ? "waiting"
                : failed.includes(id)
                  ? "failed"
                  : relink.includes(id)
                    ? "relink"
                    : "ok"
            if (listed === "ok" && (state === "failed" || state === "relink"))
                note(`a title whose last try was "${state}" is in no list`, seed, `${id} ${where}`)
            if (scope === "all" && wanted.has(id) && listed === "ok" && !asked.includes(id))
                note("a full check left a title out and lists it nowhere", seed, `${id} ${where}`)
            if (asked.includes(id) && state === "ok" && listed !== "ok")
                note(`a title read well is listed as ${listed}`, seed, `${id} ${where}`)
        }
        const groups = groupUpdateProblems(status)
        const shown = [
            ...[...groups.lost, ...groups.retry, ...groups.tooLong, ...groups.other].map(title => title.mangaId),
            ...groups.sites.flatMap(site => site.titles.map(title => title.mangaId)),
            ...[...groups.waiting, ...groups.short, ...groups.broken].flatMap(row => row.mangaIds)
        ]
        for (const id of titles.keys()) {
            const times = shown.filter(other => other === id).length
            if (times > 1) note("a title is in two groups", seed, `${id} ${where}`)
            if (times === 0 && (all.includes(id) || short.has(id)))
                note("a title with a problem is in no group", seed, `${id} ${where}`)
        }
        const counted = countFixProblems(groups) + groups.short.reduce((n, row) => n + row.count, 0)
        if (countFixProblems(groups) !== shown.length && counted !== shown.length)
            note("the page counts more titles than it has", seed, `${counted} ${shown.length} ${where}`)
        const retry = new Set(retryTitleIds(status, groups))
        for (const row of groups.waiting)
            for (const id of row.mangaIds)
                if (!retry.has(id)) note("Retry now leaves a waiting title out", seed, `${id} ${where}`)
        for (const row of [...groups.waiting, ...groups.short]) {
            if ((row.until ?? 0) <= m.now) continue
            const held = [...waiting, ...failed].some(id => {
                const title = titles.get(id)
                return title?.source === row.sourceId && isPaused(title.host, title.source, "latest")
            })
            if (!held) note("the page names a pause that is over", seed, where)
        }
    }
    const run = async (name: string, wanted: Set<string>, go: () => Promise<unknown>, scope: "all" | "some") => {
        runs += 1
        action = name
        asked = []
        limitedThisRun = new Set()
        runSize = wanted.size
        await go()
        const progress = store.get("updateProgress") as { running: boolean; done: number; total: number } | undefined
        if (progress?.running) note("progress left running", seed, name)
        if (progress && progress.done > progress.total)
            note("done over total", seed, `${name} ${JSON.stringify(progress)}`)
        if (new Set(asked).size !== asked.length) note("asked a title twice in one run", seed, name)
        for (const id of asked) if (!wanted.has(id)) note("asked a title that was not wanted", seed, `${name} ${id}`)
        verify(scope, wanted)
        log.push(`${name}(${asked.length})`)
    }

    const ids = (keep: (t: { source: string }) => boolean = () => true) =>
        new Set([...titles].filter(([, t]) => keep(t)).map(([id]) => id))
    const steps = 8 + Math.floor(random() * 14)
    await run("check all", ids(), () => handlers.checkUpdates(), "all")
    for (let i = 0; i < steps; i++) {
        const roll = random()
        if (roll < 0.15) await run("check all", ids(), () => handlers.checkUpdates(), "all")
        else if (roll < 0.4) {
            const status = get()!
            const wanted = retryTitleIds(status, groupUpdateProblems(status))
            if (wanted.length > 0)
                await run("retry", new Set(wanted), () => handlers.checkUpdates(undefined, wanted), "some")
        } else if (roll < 0.6) {
            runSize = 99
            await run("scheduled", new Set([...ids(), "x", "y"]), () => handlers.checkScheduledUpdates(), "some")
        } else if (roll < 0.7) {
            const source = pick(SOURCES)
            const wanted = ids(t => t.source === source)
            if (wanted.size > 0) await run(`only ${source}`, wanted, () => handlers.checkUpdates([source]), "some")
        } else if (roll < 0.76) {
            const id = pick([...titles.keys()])
            if (titles.size > 3) {
                await db.manga.delete(id)
                await db.sourceLinks.delete(id)
                titles.delete(id)
                truth.delete(id)
                short.delete(id)
                invalidateAllViews()
                log.push(`remove ${id}`)
            }
        } else if (roll < 0.82) {
            const id = pick([...titles.keys()])
            const source = pick(SOURCES)
            await put(id, source, pick(HOSTS[source]!))
            truth.set(id, "never")
            short.delete(id)
            invalidateAllViews()
            log.push(`move ${id} to ${source}`)
        } else {
            const by = pick([MIN, 10 * MIN, 45 * MIN, 400 * MIN, 800 * MIN])
            m.now += by
            log.push(`+${by / MIN}m`)
        }
        action = "open the app"
        asked = []
        await handlers.statusWithSiteOffTitles()
        verify("none", new Set())
    }

    // The sites answer again, apart from the titles that are refused every time: each of those ends two runs on its site,
    // one as the first title and one behind a title that is read.
    for (const limit of allowance.values()) limit.per = Infinity
    const refused = [...titles.values()].filter(title => title.fate === "refused").length
    const due = ids()
    const scheduled = random() < 0.5
    for (let i = 0; i < 2 * refused + 2; i++) {
        m.now += 800 * MIN
        if (scheduled) {
            await run("last scheduled", new Set([...ids(), "x", "y"]), () => handlers.checkScheduledUpdates(), "some")
        } else await run("last check all", ids(), () => handlers.checkUpdates(), "all")
        for (const id of asked) due.delete(id)
    }
    for (const id of due)
        note("a title is never read", seed, `${id} ${titles.get(id)!.fate} ${log.slice(-8).join(" > ")}`)
}

it("keeps to what is true about every site and title through random checks, pauses and library changes", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => m.now)
    for (const name of ["warn", "debug", "error", "info"] as const) vi.spyOn(console, name).mockImplementation(() => {})
    for (let seed = 1; seed <= SEEDS; seed++) await sequence(seed)
    const report = [...kinds]
        .sort((a, b) => b[1].count - a[1].count)
        .map(([kind, row]) => `${kind}: ${row.count} times, ${row.seeds.size} seeds; first ${row.first}`)
    expect(report).toEqual([])
    expect(Math.min(runs, requests, limits)).toBeGreaterThan(SEEDS)
}, 900_000)
