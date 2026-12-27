import "fake-indexeddb/auto"
import type { Table } from "dexie"
import { fakeBrowser } from "wxt/testing"
import { FakeAccount, type Item, type Row } from "../../test-support/fake-account"
import { FakeAniList, refused } from "../../test-support/fake-anilist"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CoverCacheRecord, LibraryManga } from "../../core/db/database"
import type { SyncShadow } from "../../core/repositories/shadows"

// Two devices against one in-memory account, run in seeded shuffled orders and checked against the sync
// invariants (StoryHoard-Ecosystem/docs/RETRO_0.35.1_SYNC.md). The account applies the server's merge rules for
// rows, patches and deletes (weeb-ltd lib/sync/merge-rules.ts), so held and adjusted answers come from the same
// decisions the real account makes. Each device is a snapshot of the library, its shadows, its account profile
// and its parked removals, loaded into the one test database while that device acts.

vi.mock("../sources/sources", async importOriginal => {
    const original = await importOriginal<typeof import("../sources/sources")>()
    return {
        ...original,
        resolveChapterUrl: vi.fn(),
        findSource: vi.fn(),
        listChaptersForSource: vi.fn(),
        resolveCoverFor: vi.fn(original.resolveCoverFor),
        resolveMangaMetadata: vi.fn(original.resolveMangaMetadata)
    }
})
vi.mock("../metadata", async importOriginal => {
    const original = await importOriginal<typeof import("../metadata")>()
    return { ...original, resolveMetadata: vi.fn(original.resolveMetadata) }
})
vi.mock("../titles/source-resolver", () => ({ resolveSource: vi.fn() }))
vi.mock("../library/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("../library/covers")>()),
    fetchCoverBlob: vi.fn()
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn(), tellOf: vi.fn() }))
// A step run while the startup repair takes its backup, between deciding and deleting.
const backupWindow = vi.hoisted(() => ({ during: undefined as (() => Promise<void>) | undefined }))
vi.mock("../../core/repositories/backups", async importOriginal => {
    const original = await importOriginal<typeof import("../../core/repositories/backups")>()
    return {
        ...original,
        createBackup: vi.fn(async (reason: Parameters<typeof original.createBackup>[0]) => {
            const during = backupWindow.during
            backupWindow.during = undefined
            await during?.()
            return original.createBackup(reason)
        })
    }
})
// AniList's network, for the AniList pass run on a device.
const aniList = vi.hoisted(() => ({
    getAniListConfig: vi.fn(),
    setAniListConfig: vi.fn(),
    getViewerProgress: vi.fn(),
    saveViewerProgress: vi.fn(),
    getViewerMangaList: vi.fn(),
    getViewerListEntry: vi.fn(),
    getMediaListEntryId: vi.fn(),
    saveMediaStatus: vi.fn(),
    getKnownMembership: vi.fn(),
    setKnownMembership: vi.fn()
}))
vi.mock("../anilist/anilist", async importOriginal => ({
    ...(await importOriginal<typeof import("../anilist/anilist")>()),
    ...aniList
}))

// A device still on 0.35.3: it takes no site words off a saved name and tells the account of no name given here.
const release = vi.hoisted(() => ({ old: false }))
vi.mock("../on-page", async importOriginal => {
    const original = await importOriginal<typeof import("../on-page")>()
    return {
        ...original,
        cleanSavedNames: async () => (release.old ? undefined : original.cleanSavedNames()),
        isNameGivenHere: (...asked: Parameters<typeof original.isNameGivenHere>) =>
            !release.old && original.isNameGivenHere(...asked)
    }
})
vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { sourceRegistry } = await import("@amr/sources")
const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { getTombstones, toSyncItem } = await import("./account")
const { accountHandlers, hearOtherDevices, resetSyncBaseline, runAccountSync } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { buildPatch } = await import("./sync-merge")
const { resolveChapterUrl, findSource, listChaptersForSource, resolveCoverFor, resolveMangaMetadata } =
    await import("../sources/sources")
const { fetchCoverBlob } = await import("../library/covers")
const { resolveMetadata } = await import("../metadata")
const { cleanSavedNames, refreshExternalMangaMetadata } = await import("../on-page")
const { nameTitleFromPage, repairSiteWideStubs } = await import("../on-page/capture")
const { resolveSource } = await import("../titles/source-resolver")
const { importHandlers } = await import("../imports/handlers")
const { applyUpdateCheckResult, useListedLatest } = await import("../../core/repositories/library")
const titles = await import("../../core/repositories/titles")
const { abortAniListSync, runAniListImport, runAniListSync, runDueAniListSync } = await import("../anilist/handlers")
const { aniListStatusToLocal, resolveStatusSync } = await import("../anilist/anilist")
const { anilistAlarmName, configureAccountAlarm, configureAniListAlarm } = await import("../../background/alarms")
const { detectedPageFor } = await import("../sources")
const { chaptersFromObservedList, recordObservedChapters } = await import("../on-page/observed-chapter-list")
const { linkMangaToUrl, putChapters, saveResolvedChapter, startListReading, trackExternalChapter } =
    await import("../../core/repositories/chapters")
const { saveProgress } = await import("../../core/repositories/progress")
const { setMangaNote } = await import("../../core/repositories/library")
const { createBackup, exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]

// --- the account --------------------------------------------------------------------------------------------

let account: FakeAccount

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function serve() {
    fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        const key = `${init?.method ?? "GET"} ${url.pathname}`
        const client = new Headers(init?.headers).get("X-SH-Sync") ?? undefined
        if (key === "GET /api/sync/status") return json({ userId: "u1", name: "Ryu", image: null, itemCount: 0 })
        if (key === "GET /api/sync/v2") return json(account.pull(url.searchParams.get("cursor"), client))
        if (key === "POST /api/sync/v2") {
            const { items } = JSON.parse(init!.body as string) as { items: Item[] }
            const during = account.duringNextPush
            account.duringNextPush = undefined
            await during?.()
            const answer = account.apply(items, client)
            account.answers.push(answer)
            if (account.loseNextAnswer) {
                account.loseNextAnswer = false
                return json({ error: "gateway timeout" }, 504)
            }
            return json(answer)
        }
        throw new Error(`unexpected fetch ${key}`)
    })
}

// --- devices ------------------------------------------------------------------------------------------------

// What a device holds of the chapters it has seen and read. Never synced, so each device keeps its own.
const READING_TABLES = ["chapters", "progress", "historyEvents"] as const
type ReadingTable = (typeof READING_TABLES)[number]

type Device = {
    name: string
    manga: LibraryManga[]
    covers: CoverCacheRecord[]
    reading: Record<ReadingTable, unknown[]>
    shadows: SyncShadow[]
    profile: unknown
    storage: Record<string, unknown>
    test: number
}

let currentTest = 0
const acting = new Set<Promise<unknown>>()

function newDevice(name: string): Device {
    return {
        name,
        test: currentTest,
        manga: [],
        covers: [],
        reading: { chapters: [], progress: [], historyEvents: [] },
        shadows: [],
        profile: { token: TOKEN, userId: "u1", invalid: false, lastPushAt: 0, lastSyncAt: 0, autoSync: true },
        storage: {}
    }
}

async function load(device: Device) {
    await Promise.all(
        [
            db.manga,
            db.covers,
            db.syncShadow,
            db.sourceLinks,
            db.chapters,
            db.progress,
            db.historyEvents,
            db.backups
        ].map(t => t.clear())
    )
    await db.manga.bulkPut(device.manga)
    await db.covers.bulkPut(device.covers)
    for (const table of READING_TABLES) await db.table(table).bulkPut(device.reading[table])
    await db.syncShadow.bulkPut(device.shadows)
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
}

async function save(device: Device) {
    device.manga = await db.manga.toArray()
    device.covers = await db.covers.toArray()
    for (const table of READING_TABLES) device.reading[table] = await db.table(table).toArray()
    device.shadows = await db.syncShadow.toArray()
    device.profile = await getProtected("account")
    device.storage = await fakeBrowser.storage.local.get()
}

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    if (device.test !== currentTest) throw new Error(`${device.name} belongs to a test that already ended`)
    const step = (async () => {
        await load(device)
        try {
            return await act()
        } finally {
            await save(device)
        }
    })()
    acting.add(step)
    try {
        return await step
    } finally {
        acting.delete(step)
    }
}

// A later moment for every step, so no two edits share a clock.
const tick = () => vi.setSystemTime(Date.now() + 1000)

async function sync(device: Device) {
    tick()
    const profile = await on(device, () => runAccountSync())
    expect(profile.syncProblem, `${device.name} sync`).toBeUndefined()
}

function title(id: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: `Title ${id}`,
        normalizedTitle: `title ${id}`,
        sourceId: "demo",
        sourceMangaId: id,
        sourceUrl: `https://demo.example/manga/${id}`,
        mangaUrl: `https://demo.example/manga/${id}`,
        authors: [],
        status: "ongoing",
        addedAt: Date.now(),
        updatedAt: Date.now(),
        ...extra
    }
}

const chapterUrl = (id: string, n: number) => `https://demo.example/manga/${id}/ch-${n}`

// The fields saveProgress writes when a chapter is read here.
async function readHere(id: string, n: number) {
    tick()
    await db.manga.update(id, {
        lastReadChapterNumber: n,
        lastReadChapterUrl: chapterUrl(id, n),
        lastReadAt: Date.now(),
        updatedAt: Date.now()
    })
}

async function rateHere(id: string, rating: number) {
    tick()
    await libraryHandlers["library:rate"]!({ type: "library:rate", mangaId: id, rating } as never, ctx)
}

async function removeHere(id: string) {
    tick()
    await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
    await vi.waitFor(async () => expect((await getTombstones())[id]).toBeDefined())
}

// Moves the title onto the series `other:manga:n`.
async function relinkHere(id: string) {
    vi.mocked(resolveChapterUrl).mockResolvedValue({
        manga: {
            manga: { ...title("other:manga:n"), sourceId: undefined },
            sourceId: "other",
            sourceMangaId: "n",
            url: "https://other.example/manga/n"
        },
        chapter: {
            id: "other:chapter:n:1",
            mangaId: "other:manga:n",
            sourceId: "other",
            title: "Ch 1",
            url: "https://other.example/manga/n/ch-1",
            sortKey: 1
        },
        pages: []
    } as never)
    vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)
    await libraryHandlers["library:relink"]!(
        { type: "library:relink", mangaId: id, url: "https://other.example/manga/n/ch-1" } as never,
        ctx
    )
}

async function clearHere() {
    tick()
    await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
}

// Both devices hold `titles`, added on A and pulled by B.
async function startWith(...titles: LibraryManga[]): Promise<[Device, Device]> {
    const a = newDevice("A")
    const b = newDevice("B")
    a.manga = titles
    await sync(a)
    await sync(b)
    expect(b.manga.map(m => m.id).sort()).toEqual(titles.map(m => m.id).sort())
    return [a, b]
}

async function converge(a: Device, b: Device) {
    for (const device of [a, b, a, b]) await sync(device)
}

// Nothing either device still has to send, and nothing parked.
async function settled(device: Device) {
    await on(device, async () => {
        for (const manga of await db.manga.toArray()) {
            const shadow = await db.syncShadow.get(manga.id)
            expect(shadow, `${device.name} ${manga.id} shadow`).toBeDefined()
            expect(buildPatch(toSyncItem(manga), shadow!, Date.now()), `${device.name} ${manga.id} dirty`).toBeNull()
        }
        expect(await getTombstones(), `${device.name} parked removals`).toEqual({})
    })
}

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

function shuffle<T>(items: T[], random: () => number): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}

// Every timing under test, each run with every seed.
const cases = <T extends string>(timings: readonly T[]) =>
    timings.flatMap(timing => SEEDS.map(seed => ({ timing, seed })))

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(1_800_000_000_000)
    // fake-indexeddb keeps every transaction a database has run and scans them all for each new one, so a
    // database shared across the file made every test slower than the last.
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    account = new FakeAccount()
    serve()
})

// A test that timed out keeps running. Its devices stop acting here, and what it was doing finishes before the
// next test loads its own devices into the database.
afterEach(async () => {
    const running = [...acting]
    currentTest++
    await Promise.allSettled(running)
    vi.useRealTimers()
})

// --- scenarios ----------------------------------------------------------------------------------------------

describe("two devices, shuffled orders", () => {
    // A reads on while its push is on the network and the account holds back the number it sent, because B had
    // read further. Invariant 1 (no reader value lost) and 7 (convergence): the highest chapter read anywhere,
    // with its own link, ends on the account and on both devices.
    it.each(
        cases(["held during A push", "adjusted during A push", "held after A sync", "adjusted after A sync"] as const)
    )(
        "a chapter read during a push survives a held or adjusted answer ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("t", 5) })
            )

            // B reads to 9 and pushes it while A's push is on the network, as B would send it.
            let bPatch: Item | undefined
            const bReads = async () => {
                await on(b, async () => {
                    await readHere("t", 9)
                    const row = (await db.manga.get("t"))!
                    bPatch = buildPatch(toSyncItem(row), (await db.syncShadow.get("t"))!, Date.now()) as unknown as Item
                })
            }
            const bFirst = random() < 0.5
            if (bFirst) await bReads()
            await on(a, () => readHere("t", 6))
            if (!bFirst) await bReads()
            // With another field changed the account takes the row and adjusts the number. With the number all it
            // sent, it holds the whole row back.
            if (timing.startsWith("adjusted")) await on(a, () => rateHere("t", 4))

            account.duringNextPush = async () => {
                account.apply([bPatch!])
                if (timing.endsWith("during A push")) await readHere("t", 15)
            }
            await sync(a)
            const answer = account.answers.at(-1)!
            if (timing.startsWith("held"))
                expect(answer.rejected).toContainEqual(expect.objectContaining({ reason: "held" }))
            else expect(answer.adjusted?.[0]?.fields).toContain("lastReadChapterNumber")
            if (timing.endsWith("after A sync")) await on(a, () => readHere("t", 15))

            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            const server = account.rows.get("t")!
            expect(server).toMatchObject({ lastReadChapterNumber: 15, lastReadChapterUrl: chapterUrl("t", 15) })
            for (const device of [a, b]) {
                expect(
                    device.manga.find(m => m.id === "t"),
                    device.name
                ).toMatchObject({
                    lastReadChapterNumber: 15,
                    lastReadChapterUrl: chapterUrl("t", 15)
                })
                await settled(device)
            }
        }
    )

    // A removes a title before its sync, while its push of other rows is on the network, or between syncs, while
    // both devices edit other titles and B removes one of its own. Invariant 3 (removals stick), 1 and 7.
    it.each(cases(["before A sync", "during A push", "between syncs"] as const))(
        "a removal made at any point of a sync reaches the account and the other device ($timing, seed $seed)",
        async ({ timing: removeX, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(title("x"), title("y"), title("z"), title("w"))

            const steps = shuffle(
                [
                    "A rates y",
                    "B rates z",
                    "B removes w",
                    "A syncs",
                    "B syncs",
                    ...(removeX === "between syncs" ? ["A removes x"] : [])
                ],
                random
            )
            let pushHookSet = false
            for (const step of steps) {
                if (step === "A rates y") await on(a, () => rateHere("y", 3))
                else if (step === "B rates z") await on(b, () => rateHere("z", 5))
                else if (step === "B removes w") await on(b, () => removeHere("w"))
                else if (step === "A removes x") await on(a, () => removeHere("x"))
                else if (step === "A syncs") {
                    if (removeX === "before A sync" && !pushHookSet) await on(a, () => removeHere("x"))
                    if (removeX === "during A push" && !pushHookSet) {
                        // A push only runs with something to send.
                        await on(a, () => rateHere("y", 3))
                        account.duringNextPush = () => removeHere("x")
                    }
                    pushHookSet = true
                    await sync(a)
                } else await sync(b)
            }
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["y", "z"])
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["y", "z"])
                expect(device.manga.find(m => m.id === "y")?.rating, device.name).toBe(3)
                expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(5)
                await settled(device)
            }
        }
    )

    // B removes a title and A, not yet knowing, merges a copy into it a moment later. Owner ruling: the merge keeps
    // the title, as a relink does, whether the removal reaches A on its pull, meets A's push on the account, or
    // arrives after A has pushed. Invariant 1 (the merged copy's reading and rating are not lost) and 7.
    it.each(cases(["B syncs first", "B removal during A push", "A syncs first"] as const))(
        "a merge onto a title another device removed keeps the merged title everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("p"),
                title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
                title("x")
            )

            await on(b, () => removeHere("p"))
            const removedAt = Date.now()
            tick()
            await on(a, () =>
                libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "p", loserIds: ["l"] } as never,
                    ctx
                )
            )
            for (const step of shuffle(["A rates x", "B rates x"], random)) {
                await on(step === "A rates x" ? a : b, () => rateHere("x", step === "A rates x" ? 2 : 3))
            }

            if (timing === "B syncs first") {
                await sync(b)
                await sync(a)
            } else if (timing === "A syncs first") {
                await sync(a)
                await sync(b)
            } else {
                account.duringNextPush = async () => {
                    account.apply([
                        { clientId: "p", title: "p", normalizedTitle: "p", deleted: true, clientUpdatedAt: removedAt }
                    ])
                }
                await sync(a)
                await sync(b)
            }
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["p", "x"])
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["p", "x"])
                expect(
                    device.manga.find(m => m.id === "p"),
                    device.name
                ).toMatchObject({
                    lastReadChapterNumber: 7,
                    rating: 4
                })
                await settled(device)
            }
        }
    )

    // B reads a title further, then A removes it, adds it again and merges an older copy into it. The merge keeps
    // the copies' earlier add time, but the placement makes it a re-add: the removal goes first and the title starts
    // over at the placement. Invariant 3 (B's reading from before the removal does not come back), 1 and 7. B's read
    // reaches the account before the removal is made, or after A has synced; a patch is clocked when it is sent, so a
    // read sent after the removal was made but before it reached the account is newer than it there by design.
    it.each(cases(["B synced before the removal", "B syncs after A"] as const))(
        "a title removed, added again and merged with an older copy starts over everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("p", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("p", 5) }),
                title("l", { lastReadChapterNumber: 3, lastReadChapterUrl: chapterUrl("l", 3) }),
                title("x")
            )

            await on(b, () => readHere("p", 60))
            if (timing === "B synced before the removal") await sync(b)
            await on(a, async () => {
                await removeHere("p")
                tick()
                await db.manga.put(title("p"))
                tick()
                await libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "p", loserIds: ["l"] } as never,
                    ctx
                )
            })
            for (const step of shuffle(["A rates x", "B rates x"], random)) {
                await on(step === "A rates x" ? a : b, () => rateHere("x", step === "A rates x" ? 2 : 3))
            }
            for (const device of timing === "B syncs after A" ? [a, b] : shuffle([a, b], random)) await sync(device)
            await converge(a, b)

            expect([...account.live().keys()].sort()).toEqual(["p", "x"])
            expect(account.rows.get("p")).toMatchObject({ lastReadChapterNumber: 3 })
            for (const device of [a, b]) {
                expect(device.manga.map(m => m.id).sort(), device.name).toEqual(["p", "x"])
                expect(
                    device.manga.find(m => m.id === "p"),
                    device.name
                ).toMatchObject({
                    lastReadChapterNumber: 3,
                    lastReadChapterUrl: chapterUrl("l", 3)
                })
                await settled(device)
            }
        }
    )

    // Three devices hold a title. C reads it further and has not synced, B removes it, and A, not yet knowing, moves
    // another copy onto it a moment after the removal: a merge into it, or a relink onto it. Owner ruling: the moved
    // title stays, and C's reading from before the removal does not come back with it.
    async function moveOntoRemoved(timing: string, seed: number) {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const relink = timing.startsWith("relink")
        const target = relink ? "other:manga:n" : "p"
        const [a, b] = await startWith(
            title(target, {
                ...(relink ? { sourceId: "other" } : {}),
                lastReadChapterNumber: 5,
                lastReadChapterUrl: chapterUrl(target, 5)
            }),
            title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
            title("x")
        )
        const c = newDevice("C")
        await sync(c)

        await on(c, () => readHere(target, 60))
        const removedAt = await on(b, async () => {
            await removeHere(target)
            return (await getTombstones())[target]!
        })
        tick()
        const moved = await on(a, async () => {
            if (relink) {
                await relinkHere("l")
            } else {
                await libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: target, loserIds: ["l"] } as never,
                    ctx
                )
            }
            return (await db.manga.get(target))!
        })
        for (const step of shuffle(["A rates x", "C rates x"], random)) {
            await on(step === "A rates x" ? a : c, () => rateHere("x", step === "A rates x" ? 2 : 3))
        }

        for (const device of timing.endsWith("A syncs first") ? [a, b] : [b, a]) await sync(device)
        await sync(c)
        for (const device of [a, b, c, a, b, c]) await sync(device)

        const read = moved.lastReadChapterNumber
        expect(read).not.toBe(60)
        expect([...account.live().keys()].sort()).toEqual([target, "x"].sort())
        expect(account.rows.get(target)).toMatchObject({ lastReadChapterNumber: read, rating: 4 })
        expect(account.rows.get(target)?.["progressResetAt"]).toBeGreaterThanOrEqual(removedAt)
        for (const device of [a, b, c]) {
            expect(device.manga.map(m => m.id).sort(), device.name).toEqual([target, "x"].sort())
            expect(
                device.manga.find(m => m.id === target),
                device.name
            ).toMatchObject({
                lastReadChapterNumber: read,
                rating: 4
            })
            await settled(device)
        }
    }

    it.each(cases(["merge, B syncs first", "relink, B syncs first"] as const))(
        "a title moved onto one another device removed keeps the move, without a third device's older reading ($timing, seed $seed)",
        ({ timing, seed }) => moveOntoRemoved(timing, seed)
    )

    // WEEB-77: merge or relink onto a title another device removed is order-dependent with three devices. When the
    // moved row reaches the account before the removal, the removal is refused as stale and no fresh start is
    // stamped, so C's reading from before the removal (60) wins. A fix must not reset titles on every refused
    // removal: see the plain-edit tests below.
    it.fails.each(cases(["merge, A syncs first", "relink, A syncs first"] as const))(
        "a title moved onto one another device removed ends the same when the move reaches the account first ($timing, seed $seed)",
        ({ timing, seed }) => moveOntoRemoved(timing, seed)
    )

    // A plain edit on A after B's removal (a rating, or a background update check) that reaches the account first
    // keeps the title, and nobody put it back: C's reading (60) must survive. Guards a WEEB-77 fix that resets a title
    // on any refused removal.
    async function plainEditAfterRemoval(timing: "A syncs first" | "B syncs first", edit: "rating" | "update check") {
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("t", 5) }),
            title("x")
        )
        const c = newDevice("C")
        await sync(c)
        await on(c, () => readHere("t", 60))
        await on(b, () => removeHere("t"))
        tick()
        await on(a, async () => {
            if (edit === "rating") return rateHere("t", 2)
            tick()
            const listed = {
                id: "demo:chapter:t:6",
                mangaId: "t",
                sourceId: "demo",
                title: "Ch 6",
                url: chapterUrl("t", 6),
                sortKey: 6
            }
            await applyUpdateCheckResult({
                mangaId: "t",
                chapters: [listed],
                latest: listed,
                previousLatestChapterId: undefined,
                previousLatestChapterNumber: undefined
            })
        })
        for (const device of timing === "A syncs first" ? [a, b] : [b, a]) await sync(device)
        await sync(c)
        for (const device of [a, b, c, a, b, c]) await sync(device)
        return { c, row: account.rows.get("t") }
    }

    it.each(["rating", "update check"] as const)(
        "a plain %s on another device after a removal, reaching the account first, keeps a third device's reading",
        async edit => {
            const { c, row } = await plainEditAfterRemoval("A syncs first", edit)
            expect(row?.deleted).toBe(false)
            expect({ reset: row?.["progressResetAt"] ?? null, read: row?.["lastReadChapterNumber"] }).toEqual({
                reset: null,
                read: 60
            })
            expect(c.manga.find(m => m.id === "t")?.lastReadChapterNumber).toBe(60)
        },
        30_000
    )

    // Open, not caused by this branch's moves: a removal and a later plain edit on another device end differently by
    // order. Edit first, the title stays with C's reading; removal first, the edit is refused and the title goes.
    it.fails(
        "a plain rating on another device after a removal ends the same in either order",
        async () => {
            const first = await plainEditAfterRemoval("A syncs first", "rating")
            const outcome = (r: Row | undefined) =>
                r && !r.deleted ? { live: true, read: r["lastReadChapterNumber"] } : { live: false }
            const aFirst = outcome(first.row)
            account = new FakeAccount()
            serve()
            const second = await plainEditAfterRemoval("B syncs first", "rating")
            expect(aFirst).toEqual(outcome(second.row))
        },
        30_000
    )

    // A device puts a removed title back (a merge) and syncs; the remover pulls it, and while the remover's push
    // is on the network the other device reads chapter 70 and its patch reaches the account. That reading is kept.
    it("a chapter read after a removal and synced during the remover's run is kept", async () => {
        const [a, b] = await startWith(
            title("p", { lastReadChapterNumber: 5, lastReadChapterUrl: chapterUrl("p", 5) }),
            title("l", { lastReadChapterNumber: 7, lastReadChapterUrl: chapterUrl("l", 7), rating: 4 }),
            title("other")
        )
        await on(a, () => removeHere("p"))
        // The removal has lost by the time A syncs, so this edit is what A sends.
        await on(a, () => rateHere("other", 2))
        tick()
        await on(b, () =>
            libraryHandlers["library:merge"]!({ type: "library:merge", primaryId: "p", loserIds: ["l"] } as never, ctx)
        )
        await sync(b)
        let bPatch: Item | undefined
        await on(b, async () => {
            await readHere("p", 70)
            const row = (await db.manga.get("p"))!
            bPatch = buildPatch(toSyncItem(row), (await db.syncShadow.get("p"))!, Date.now()) as unknown as Item
        })
        account.duringNextPush = async () => {
            account.apply([bPatch!])
        }
        await sync(a)
        const c = newDevice("C")
        await sync(c)
        expect(account.rows.get("p")?.["lastReadChapterNumber"]).toBe(70)
        expect(c.manga.find(m => m.id === "p")?.lastReadChapterNumber).toBe(70)
    }, 30_000)

    // A clears its library before a sync or while a push of an edit is on the network; B edits titles before or
    // after its pull of the removals. Owner ruling: a clear removes every title everywhere.
    it.each(cases(["before A sync", "during A push"] as const))(
        "a cleared library is removed from the account and the other device ($timing, seed $seed)",
        async ({ timing: clearAt, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(title("x"), title("y"), title("z"))

            const steps = shuffle(["A syncs", "B rates x", "B syncs", "B reads z"], random)
            for (const step of steps) {
                if (step === "B rates x") await on(b, () => rateHere("x", 2))
                else if (step === "B reads z") await on(b, () => readHere("z", 7))
                else if (step === "B syncs") await sync(b)
                else {
                    await on(a, () => rateHere("y", 4))
                    if (clearAt === "before A sync") await on(a, () => clearHere())
                    else account.duringNextPush = () => clearHere()
                    await sync(a)
                }
            }
            await converge(a, b)

            expect([...account.live().keys()]).toEqual([])
            for (const device of [a, b]) {
                expect(device.manga, device.name).toEqual([])
                await settled(device)
            }
        }
    )
})

// WEEB-90. A site that keeps its series under one folder must not have two of them land on one title, on any device.
describe("a chapter page that cannot be read, and a series whose slug changed", () => {
    const series = "https://demo.example/manga/quiet-garden/"
    // /manga/<series>/ with chapters at /<series>-chapter-<n>/, which the source's rule reads no series from.
    const rootSeries = (url: string) => /^\/manga\/([^/]+)\/?$/.exec(new URL(url).pathname)?.[1]
    const visitUnreadable = (n: number) => {
        tick()
        return trackExternalChapter({
            url: `https://demo.example/quiet-garden-chapter-${n}/`,
            sourceId: "demo",
            domains: ["demo.example"],
            number: n,
            matchers: { seriesIdOf: rootSeries, normalizeSlug: slug => slug.toLowerCase() }
        })
    }
    it.each(SEEDS)("unreadable chapter page keeps notes, rating and position everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:quiet-garden"
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "quiet-garden",
                mangaUrl: series,
                sourceUrl: "https://demo.example/quiet-garden-chapter-10/",
                lastReadChapterNumber: 10,
                notes: "my note",
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visitUnreadable(7)),
                () => on(b, () => visitUnreadable(11)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const want = { lastReadChapterNumber: 11, notes: "my note", rating: 4 }
        const got = (r: unknown) => {
            const row = r as Record<string, unknown>
            return { lastReadChapterNumber: row["lastReadChapterNumber"], notes: row["notes"], rating: row["rating"] }
        }
        expect({ a: got(a.manga[0]), b: got(b.manga[0]), account: got(account.rows.get(id)) }).toEqual({
            a: want,
            b: want,
            account: want
        })
    })

    const novel = (slug: string) => `https://demo.example/novel/${slug}`
    const visit = (slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${novel(slug)}/chapter-${n}`,
            sourceId: "demo",
            domains: ["demo.example"],
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: novel(slug) },
            matchers: {
                seriesIdOf: (url: string) => /\/novel\/([^/]+)/.exec(url)?.[1],
                normalizeSlug: (slug: string) => slug.replace(/-[0-9a-f]{8}$/, "").toLowerCase()
            }
        })
    }
    it.each(SEEDS)("a changed hash read on both devices stays one title (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:quiet-1a2b3c4d"
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "quiet-1a2b3c4d",
                mangaUrl: novel("quiet-1a2b3c4d"),
                lastReadChapterNumber: 10,
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet-9f8e7d6c", 12)),
                () => on(b, () => visit("quiet-1a2b3c4d", 11)),
                () => on(b, () => visit("quiet-9f8e7d6c", 13)),
                () => on(a, () => visit("harbor-5a5b5c5d", 3)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const read = (d: Device) => Object.fromEntries(d.manga.map(m => [m.id, m.lastReadChapterNumber]).sort())
        const want = { "demo:manga:harbor-5a5b5c5d": 3, [id]: 13 }
        expect([read(a), read(b)]).toEqual([want, want])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a site read without adding it, on two devices", () => {
    it.each(SEEDS)("two series under one folder of a site not added (seed %i)", async seed => {
        const random = rng(seed)
        const src = "detected:demo.example"
        const url = (s: string) => `https://demo.example/novel/${s}`
        const visit = (s: string, n: number) => {
            tick()
            return trackExternalChapter({
                url: `${url(s)}/chapter-${n}`,
                sourceId: src,
                number: n,
                mangaInfo: { sourceMangaId: s, mangaUrl: url(s) }
            })
        }
        const id = `${src}:manga:quiet`
        const [a, b] = await startWith(
            title(id, { sourceId: src, sourceMangaId: "quiet", mangaUrl: url("quiet"), lastReadChapterNumber: 10 })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet", 11)),
                () => on(a, () => visit("harbor", 40)),
                () => on(b, () => visit("harbor", 41)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const read = (d: Device) => Object.fromEntries(d.manga.map(m => [m.id, m.lastReadChapterNumber]).sort())
        const want = { [`${src}:manga:harbor`]: 41, [id]: 11 }
        expect([read(a), read(b)]).toEqual([want, want])
    })
})

describe("a chapter in parts, on a device with this version and one with version 0.35.3", () => {
    const site = "https://demo.example"
    const src = "detected:demo.example"
    const part = "/manga/quiet/chapter-5-part-2"
    const visit = (path: string, number: number) => {
        tick()
        return trackExternalChapter({
            url: site + path,
            sourceId: src,
            number,
            mangaInfo: { sourceMangaId: "quiet", mangaUrl: `${site}/manga/quiet` }
        })
    }
    const here = (path: string) => visit(path, detectedPageFor(site + path)!.numberOf(new URL(site + path))!)
    const mangaId = `${src}:manga:quiet`
    const stored = title(mangaId, {
        sourceId: src,
        sourceMangaId: "quiet",
        mangaUrl: `${site}/manga/quiet`,
        sourceUrl: site + part,
        lastReadChapterNumber: 5,
        latestChapterNumber: 5
    })
    const showList = (...paths: string[]) => {
        tick()
        const { allowedOrigins, match, ownerOf, numberOf } = detectedPageFor(site + paths[0]!)!
        const items = paths.map(path => ({ url: site + path, text: "Read" }))
        const page = { sourceId: src, allowedOrigins, match, ownerOf, numberOf, numberFromUrl: true }
        const chapters = chaptersFromObservedList({ ...page, sourceMangaId: "quiet", mangaId, items })
        return recordObservedChapters({ mangaId, chapters })
    }
    const listHere = () =>
        showList(part, "/manga/quiet/chapter-5-part-1", "/manga/quiet/chapter-4", "/manga/quiet/chapter-3")
    const positions = (a: Device, b: Device) =>
        [a.manga[0], b.manga[0], account.rows.get(mangaId)].map(row => row?.["lastReadChapterNumber"])

    it.each(["on this device", "on the other one"])("a position set back %s stays when a list is read", async where => {
        const [a, b] = await startWith(stored)
        await on(a, () => visit(part, 5))
        await converge(a, b)
        tick()
        const setBack = () => titles.setChapterNumbers(mangaId, { lastReadChapterNumber: 3 })
        await on(where === "on this device" ? a : b, setBack)
        await converge(a, b)
        await on(a, listHere)
        await converge(a, b)
        expect(positions(a, b)).toEqual([3, 3, 3])
        await on(a, () => here(part))
        await converge(a, b)
        expect(positions(a, b)).toEqual([5.2, 5.2, 5.2])
    })

    const WORDS = ["chapter", "episode"] as const
    it.each(SEEDS.flatMap(seed => WORDS.map(word => [word, seed] as const)))(
        "%s 5 opened beside its part keeps both, on an older list row of the part (seed %i)",
        async (word, seed) => {
            const [whole, half] = [`/manga/quiet/${word}-5`, `/manga/quiet/${word}-5-part-2`] as const
            const [a, b] = await startWith(stored)
            await on(a, async () => {
                const row = { mangaId, chapterId: `${src}:chapter:quiet:5` }
                await db.chapters.put({
                    ...{ id: row.chapterId, mangaId, sourceId: src },
                    ...{ title: "Ch.5", url: site + half, sortKey: 5 }
                })
                await db.progress.put({ ...row, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 })
                await db.manga.update(mangaId, { lastReadChapterId: row.chapterId })
            })
            const steps = shuffle(
                [
                    () => on(a, () => here(whole)),
                    () => on(a, () => here(half)),
                    () => on(b, () => here(whole)),
                    () => on(b, () => visit(half, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
            const done = (a.reading.progress as { chapterId: string; completed: boolean }[]).filter(p => p.completed)
            const read = held.filter(row => done.some(progress => progress.chapterId === row.id))
            expect(read.map(row => [row.sortKey, row.url]).sort()).toEqual([
                [5, site + whole],
                [5.2, site + half]
            ])
            for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
                expect(row).toMatchObject({ title: stored.title, lastReadChapterNumber: 5.2 })
            }
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)("a part read as 5 and then as 5.2 only goes forward (seed %i)", async seed => {
        const [a, b] = await startWith(stored)
        await on(a, () => visit(part, 5))
        const steps = shuffle(
            [
                () => on(a, () => here(part)),
                () => on(a, listHere),
                () => on(b, () => visit(part, 5)),
                () => on(b, () => here("/manga/quiet/chapter-4")),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
        expect(held.filter(row => row.url === site + part).map(row => row.sortKey)).toEqual([5.2])
        expect(a.manga[0]!.lastReadChapterId).toBe(held.find(row => row.sortKey === 5.2)!.id)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
            expect(row).toMatchObject({
                title: stored.title,
                sourceMangaId: "quiet",
                mangaUrl: stored.mangaUrl,
                lastReadChapterNumber: 5.2
            })
            expect(row?.progressResetAt ?? undefined).toBeUndefined()
        }
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("a half chapter before the site's own words, read as 5 and then as 5.5 (seed %i)", async seed => {
        const at = (number: string) => `/manga/quiet/chapter-${number}-vf`
        const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 4, latestChapterNumber: 5.5 })
        const listVf = () => showList(...["5-5", "5", "4", "3"].map(at))
        await on(a, () => here(at("5-5")))
        const steps = shuffle(
            [
                () => on(a, listVf),
                () => on(a, listVf),
                () => on(b, () => visit(at("5-5"), 5.5)),
                () => on(b, () => visit(at("4"), 4)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
        expect(held.sort((x, y) => x.sortKey - y.sortKey).map(row => [row.url, row.sortKey])).toEqual(
            ["3", "4", "5", "5-5"].map(number => [site + at(number), Number(number.replace("-", "."))])
        )
        const read = (a.reading.progress as { chapterId: string }[]).map(row => row.chapterId)
        expect(read).toEqual([held.find(row => row.sortKey === 5.5)!.id])
        for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 5.5, latestChapterNumber: 5.5 })
        }
        for (const device of [a, b]) await settled(device)
    })

    const NEXT_PARTS = [
        ["5-1-the-gate", 5.1, "5-2-the-gate", 5.2],
        ["5-1-the-gate", 5.1, "5-2-the-key", 5.2],
        ["5-1-the-gate", 5.1, "5-10-the-gate", 5.1],
        ["5-the-gate", 5, "5-2-the-gate", 5.2]
    ] as const
    it.each(
        NEXT_PARTS.flatMap(parts =>
            SEEDS.flatMap(seed =>
                (["this version", "version 0.35.3"] as const).map(other => [...parts, other, seed] as const)
            )
        )
    )(
        "%s read (%d) before %s came out (%d), with %s on the other device (seed %i)",
        async (first, firstNumber, second, secondNumber, other, seed) => {
            const [one, two] = [`/manga/quiet/chapter-${first}`, `/manga/quiet/chapter-${second}`] as const
            const rest = ["/manga/quiet/chapter-4-the-calm", "/manga/quiet/chapter-3-home"]
            const isSame = other === "this version"
            const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 4, latestChapterNumber: 4 })
            await on(a, () => here(one))
            expect(a.manga[0]).toMatchObject({ lastReadChapterNumber: 5, latestChapterNumber: 5 })
            const lists = [
                () => showList(one, ...rest),
                () => showList(two, one, ...rest),
                () => showList(two, ...rest)
            ]
            const steps = shuffle(
                [
                    ...lists.map(list => () => on(a, list)),
                    () => on(a, () => here(one)),
                    () => on(b, () => (isSame ? here(one) : visit(one, firstNumber))),
                    ...(isSame ? lists.map(list => () => on(b, list)) : []),
                    () => sync(a),
                    () => sync(b),
                    () => sync(a)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const device of isSame ? [a, b] : [a]) await on(device, lists[1]!)
            await converge(a, b)
            for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: firstNumber, latestChapterNumber: secondNumber })
                expect(row?.progressResetAt ?? row?.latestResetAt ?? undefined).toBeUndefined()
            }
            for (const device of isSame ? [a, b] : [a]) {
                const rows = device.reading.chapters as { id: string; url: string; sortKey: number }[]
                expect(rows.map(row => [row.url, row.sortKey]).sort()).toEqual([
                    [site + rest[1]!, 3],
                    [site + rest[0]!, 4],
                    ...[
                        [site + one, firstNumber],
                        [site + two, secondNumber]
                    ].sort()
                ])
                const read = rows.find(row => row.url === site + one)!.id
                expect((device.reading.progress as { chapterId: string }[]).map(row => row.chapterId)).toEqual([read])
                const history = device.reading.historyEvents as { chapterId: string }[]
                expect(new Set(history.map(event => event.chapterId))).toEqual(new Set([read]))
                expect(device.manga[0]!.lastReadChapterId).toBe(read)
            }
            for (const device of [a, b]) await settled(device)
        }
    )
})

// A turns a site on, or adds it, while chapters of it are open in other tabs there.
describe("a site added on one device with its chapters open in other tabs", () => {
    const SITE = "reader.example"
    const DETECTED = `detected:${SITE}`
    const seriesUrl = (slug: string) => `https://${SITE}/manga/${slug}`
    const chapterOf = (slug: string, n: number) => `${seriesUrl(slug)}/chapter-${n}`
    const slugOf = (url: URL) => /^\/manga\/([^/]+)\/chapter-/.exec(url.pathname)?.[1]
    const adapter = {
        manifest: { id: SITE, name: "Reader", domains: [SITE] },
        match: (url: URL) => (slugOf(url) ? "chapter" : "none"),
        parseMangaUrl: (url: URL) => {
            const slug = slugOf(url)
            return slug ? { sourceMangaId: slug, mangaUrl: seriesUrl(slug) } : undefined
        }
    } as unknown as NonNullable<ReturnType<typeof findSource>>
    const siteTitle = (sourceId: string, slug: string, n: number) =>
        title(`${sourceId}:manga:${slug}`, {
            sourceId,
            sourceMangaId: slug,
            mangaUrl: seriesUrl(slug),
            sourceUrl: chapterOf(slug, n),
            lastReadChapterNumber: n
        })
    const openTabs = new Map<number, string>()

    beforeEach(async () => {
        const { closeTab } = await import("../on-page/tab-updated")
        for (const id of openTabs.keys()) closeTab(id)
        openTabs.clear()
        vi.mocked(resolveChapterUrl).mockRejectedValue(new Error("offline"))
        vi.spyOn(fakeBrowser.tabs, "query").mockImplementation(
            async () => [...openTabs].map(([id, url]) => ({ id, url, status: "complete" })) as never
        )
    })

    afterEach(() => vi.mocked(fakeBrowser.tabs.query).mockRestore())

    async function openTab(id: number, url: string): Promise<void> {
        const { handleTabUpdated } = await import("../on-page/tab-updated")
        openTabs.set(id, url)
        await handleTabUpdated(id, { url, status: "loading" }, { url })
    }

    async function siteIsOn<T>(act: () => Promise<T>): Promise<T> {
        const { backgroundWorkSettled } = await import("../on-page/capture")
        vi.mocked(findSource).mockImplementation(url => (url.hostname === SITE ? adapter : undefined))
        sourceRegistry.upsert(adapter)
        try {
            const result = await act()
            await backgroundWorkSettled()
            return result
        } finally {
            sourceRegistry.unregister(SITE)
            vi.mocked(findSource).mockReset()
        }
    }

    const joinTabs = async () => {
        const { joinOpenTabs } = await import("../on-page")
        tick()
        await joinOpenTabs(SITE)
    }

    it.each(SEEDS)("leaves each title once on both, under the site (seed %i)", async seed => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        const { readerHandlers } = await import("../on-page/handlers")
        const [a, b] = await startWith(siteTitle(DETECTED, "quiet", 2), siteTitle(DETECTED, "harbor", 5), title("y"))
        await on(a, () => openTab(8, chapterOf("harbor", 6)))
        await on(a, () => openTab(9, chapterOf("meadow", 3)))
        const add = () =>
            on(a, () =>
                siteIsOn(async () => {
                    tick()
                    const moves: [string, string][] = []
                    await promoteDetectedManga(DETECTED, SITE, undefined, (f, t) => moves.push([f, t]))
                    for (const [f, t] of moves) await recordTombstone(f, t)
                })
            )
        const marked = () =>
            on(a, () =>
                siteIsOn(async () => {
                    tick()
                    const url = chapterOf("lantern", 9)
                    const answer = await readerHandlers["work:track-detected"]!(
                        { type: "work:track-detected", url, markRead: true },
                        { sender: { tab: { id: 10, url } } } as never
                    )
                    expect(answer).toMatchObject({ tracked: true })
                })
            )
        const random = rng(seed)
        const joined = () => on(a, () => siteIsOn(joinTabs))
        const steps = shuffle(
            [joined, marked, () => sync(a), () => sync(b), () => on(b, () => rateHere("y", 4))],
            random
        )
        steps.splice(Math.floor(random() * 2), 0, add)
        for (const step of steps) await step()
        await converge(a, b)
        await converge(a, b)

        const read = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        const want = {
            [`${SITE}:manga:harbor`]: 6,
            [`${SITE}:manga:lantern`]: 9,
            [`${SITE}:manga:meadow`]: 3,
            [`${SITE}:manga:quiet`]: 2,
            y: undefined
        }
        expect([read(a.manga), read(b.manga)]).toEqual([want, want])
        expect([...account.live().keys()].sort()).toEqual(Object.keys(want).sort())
        for (const device of [a, b]) await settled(device)
    })

    // The site was added before this version, which left the series under its detected title, on the www address.
    const heldOnTwin = (): LibraryManga => ({
        ...siteTitle(DETECTED, "harbor", 2),
        mangaUrl: `https://www.${SITE}/manga/harbor`,
        sourceUrl: `https://www.${SITE}/manga/harbor/chapter-2`,
        rating: 4
    })
    const readOn = (device: Device, hasSite: boolean) => async (n: number) => {
        const { readerHandlers } = await import("../on-page/handlers")
        const type = hasSite ? "chapter:track" : "work:track-detected"
        const url = chapterOf("harbor", n)
        const read = async () => {
            tick()
            return readerHandlers[type]!({ type, url } as never, { sender: { tab: { id: 10, url } } } as never)
        }
        expect(await on(device, () => (hasSite ? siteIsOn(read) : read()))).toMatchObject({ tracked: true })
    }
    // What an update check of the added site finds on the title, wherever the title is by then.
    const checkedOn = (device: Device) => async (last: number) => {
        const { applyUpdateCheckResult } = await import("../../core/repositories/library")
        await on(device, async () => {
            tick()
            const [held] = await db.manga.toArray()
            const chapters = Array.from({ length: last }, (_, i) => ({
                id: `${SITE}:chapter:harbor:${i + 1}`,
                mangaId: held!.id,
                sourceId: SITE,
                title: `Chapter ${i + 1}`,
                url: chapterOf("harbor", i + 1),
                sortKey: i + 1
            }))
            await applyUpdateCheckResult({
                mangaId: held!.id,
                chapters,
                latest: chapters.at(-1),
                previousLatestChapterId: held!.latestChapterId,
                previousLatestChapterNumber: held!.latestChapterNumber,
                profileListed: true
            })
        })
    }
    const steppedOn = (bHasSite: boolean, a: Device, b: Device) => {
        const syncOn = (device: Device, hasSite: boolean) => () =>
            hasSite ? siteIsOn(() => sync(device)) : sync(device)
        return {
            readA: readOn(a, true),
            readB: readOn(b, bHasSite),
            syncA: syncOn(a, true),
            syncB: syncOn(b, bHasSite)
        }
    }

    it.each(SEEDS.flatMap(seed => [true, false].map(bHasSite => ({ seed, bHasSite }))))(
        "a detected title read on goes on as one title with its rating (seed $seed, B has the site: $bHasSite)",
        async ({ seed, bHasSite }) => {
            const [a, b] = await startWith(heldOnTwin())
            const { readA, readB, syncA, syncB } = steppedOn(bHasSite, a, b)
            const random = rng(seed)
            const steps = shuffle([() => readA(3), () => readB(4), () => readA(5), syncA, syncA, syncB, syncB], random)
            for (const step of steps) {
                await step()
                expect([a.manga.length, b.manga.length]).toEqual([1, 1])
            }
            for (const step of [syncA, syncB, syncA, syncB]) await step()

            const kept = (rows: Partial<LibraryManga>[]) =>
                rows.map(row => [row.id, row.rating, row.lastReadChapterNumber])
            expect(kept(a.manga)).toEqual([[a.manga[0]!.id, 4, 5]])
            expect(kept(b.manga)).toEqual(kept(a.manga))
            expect([...account.live().keys()]).toEqual([a.manga[0]!.id])
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)("checks of a detected title change only its latest chapter (seed %i)", async seed => {
        const after = async (checks: boolean) => {
            account = new FakeAccount()
            const [a, b] = await startWith(heldOnTwin())
            const { readA, readB, syncA, syncB } = steppedOn(true, a, b)
            const checkA = async (last: number) => (checks ? checkedOn(a)(last) : undefined)
            const steps = [() => checkA(8), () => checkA(9), () => readA(3), () => readB(4), syncA, syncA, syncB, syncB]
            for (const step of [...shuffle(steps, rng(seed)), () => checkA(9), syncA, syncB, syncA, syncB]) {
                await step()
                expect([a.manga.length, b.manga.length]).toEqual([1, 1])
            }
            for (const device of [a, b]) await settled(device)
            return [a, b].map(({ manga: [only] }) => ({
                id: only!.id,
                rating: only!.rating,
                read: only!.lastReadChapterNumber,
                latest: only!.latestChapterNumber
            }))
        }
        const [a, b] = await after(true)
        expect(b).toEqual(a)
        expect(await after(false)).toEqual([a, b].map(row => ({ ...row, latest: undefined })))
        expect(a).toMatchObject({ rating: 4, latest: 9 })
    })

    // B adds the site, which moves its detected title under it, while the other devices never add it.
    const movedOn = (device: Device) => async () => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        await on(device, () =>
            siteIsOn(async () => {
                tick()
                const moves: [string, string][] = []
                await promoteDetectedManga(DETECTED, SITE, undefined, (f, t) => moves.push([f, t]))
                for (const [f, t] of moves) await recordTombstone(f, t)
            })
        )
    }
    const harborOn = (...devices: Device[]) =>
        devices.map(({ manga }) => manga.filter(row => row.id !== "y").map(row => [row.id, row.lastReadChapterNumber]))
    const isHarborAt = (n: number, ...devices: Device[]) =>
        expect(harborOn(...devices)).toEqual(devices.map(() => [[`${SITE}:manga:harbor`, n]]))

    it("a detected title first read on A after B moved its own copy does not lower how far B read", async () => {
        const [a, b] = await startWith(title("y"))
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        await syncB()
        await movedOn(b)()
        await syncB()
        await readOn(a, false)(2)
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("early chapters opened on A and C leave the title as far as B read (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = await startWith(title("y"))
        const c = newDevice("C")
        await sync(c)
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        if (random() < 0.5) await syncB()
        const steps = [() => readOn(a, false)(2), () => readOn(c, false)(3), () => sync(a), () => sync(c), syncB]
        for (const step of shuffle([movedOn(b), ...steps, ...steps.slice(2)], random)) await step()
        for (let i = 0; i < 4; i++) for (const step of shuffle(steps.slice(2), random)) await step()
        isHarborAt(5, a, b, c)
        for (const device of [a, b, c]) await settled(device)
    })

    it.each(cases(["before B's move is known", "after the removal was sent", "after the move arrived"]))(
        "removed on A $timing and read again there starts over on both (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
            const syncB = () => siteIsOn(() => sync(b))
            const sent = timing === "after the removal was sent"
            const arrived = timing === "after the move arrived"
            await movedOn(b)()
            if (arrived || (!sent && seed % 2)) await syncB()
            if (arrived) await sync(a)
            await on(a, () => removeHere(a.manga.find(row => row.id !== "y")!.id))
            if (sent) {
                await sync(a)
                await syncB()
            }
            await readOn(a, false)(2)
            for (const step of shuffle([() => sync(a), syncB], rng(seed))) await step()
            for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
            isHarborAt(2, a, b)
        }
    )

    it("a title that started over once does not start over again when B moves it", async () => {
        const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
        const syncB = () => siteIsOn(() => sync(b))
        const both = async () => {
            for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        }
        await on(a, () => removeHere(`${DETECTED}:manga:harbor`))
        await sync(a)
        await readOn(a, false)(8)
        await both()
        await movedOn(b)()
        await syncB()
        await sync(a)
        tick()
        a.manga.push({ ...siteTitle(DETECTED, "harbor", 2), addedAt: Date.now(), updatedAt: Date.now() })
        await both()
        isHarborAt(8, a, b)
    })

    describe("A removes the site's title that B is still using", () => {
        const HARBOR = `${SITE}:manga:harbor`
        const WWW = { mangaUrl: `https://www.${SITE}/manga/harbor`, sourceUrl: heldOnTwin().sourceUrl }
        // B moved the title under the site and A, without the site, has it from the account, read to 8.
        async function heldByBoth(at: Partial<LibraryManga> = {}) {
            const [a, b] = await startWith(title("y"), { ...siteTitle(DETECTED, "harbor", 8), ...at })
            const syncA = () => sync(a)
            const syncB = () => siteIsOn(() => sync(b))
            const settle = async (...steps: (() => Promise<unknown>)[]) => {
                for (let i = 0; i < 4; i++) for (const step of steps) await step()
            }
            await movedOn(b)()
            await settle(syncB, syncA)
            isHarborAt(8, a, b)
            return { a, b, syncA, syncB, settle }
        }
        const onB = {
            "rated it": (b: Device) => on(b, () => rateHere(HARBOR, 4)),
            "opened chapter 9": (b: Device) => readOn(b, true)(9)
        }

        it.each(Object.keys(onB).flatMap(did => SEEDS.flatMap(seed => [{}, WWW].map(at => ({ did, seed, at })))))(
            "and reads chapter 2, B $did and syncs first: it starts over on both (seed $seed, $at)",
            async step => {
                const { a, b, syncA, syncB, settle } = await heldByBoth(step.at)
                const act = () => onB[step.did as keyof typeof onB](b)
                const read = () => readOn(a, false)(2)
                await on(a, () => removeHere(HARBOR))
                const [first, last] = shuffle([act, read], rng(step.seed))
                await first!()
                if (step.seed % 3 === 0) await syncB()
                await last!()
                await settle(syncB, syncA)
                isHarborAt(last === act && step.did === "opened chapter 9" ? 9 : 2, a, b)
                for (const device of [a, b]) await settled(device)
            }
        )

        it("and reads chapter 2 and adds the site before its sync: it starts over on both", async () => {
            const { a, b, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            await readOn(a, false)(2)
            await movedOn(a)()
            await settle(syncB, () => siteIsOn(() => sync(a)))
            isHarborAt(2, a, b)
        })

        it("and adds it back by hand: it starts over on both", async () => {
            const { a, b, syncA, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            tick()
            const { lastReadChapterNumber: _read, ...unread } = siteTitle(SITE, "harbor", 1)
            a.manga.push({ ...unread, addedAt: Date.now(), updatedAt: Date.now() })
            await settle(syncA, syncB)
            expect(harborOn(a, b)).toEqual([[[HARBOR, undefined]], [[HARBOR, undefined]]])
        })

        it("and reads nothing: it goes from B and stays away", async () => {
            const { a, b, syncA, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            await settle(syncA, syncB)
            expect(harborOn(a, b)).toEqual([[], []])
            expect([...account.live().keys()]).toEqual(["y"])
        })

        it.each(["read again", "not read"])(
            "and B's rating brings it back: a copy A opens after that does not start over (%s)",
            async how => {
                const { a, b, syncA, syncB, settle } = await heldByBoth()
                await on(a, () => removeHere(HARBOR))
                await onB["rated it"](b)
                if (how === "read again") await readOn(a, false)(2)
                await settle(syncB, syncA)
                const read = how === "read again" ? 2 : 8
                isHarborAt(read, a, b)
                tick()
                a.manga.push({ ...siteTitle(DETECTED, "harbor", 1), addedAt: Date.now(), updatedAt: Date.now() })
                await settle(syncA, syncB)
                isHarborAt(read, a, b)
            }
        )
    })

    it("a removed detected title that comes back as the site's own does not start over later", async () => {
        const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
        const syncB = () => siteIsOn(() => sync(b))
        await movedOn(b)()
        // What B did with it is why it comes back: a title nobody used goes with the removal.
        await on(b, () => rateHere(`${SITE}:manga:harbor`, 4))
        await on(a, () => removeHere(`${DETECTED}:manga:harbor`))
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
        tick()
        a.manga.push({ ...siteTitle(DETECTED, "harbor", 2), addedAt: Date.now(), updatedAt: Date.now() })
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
    })

    it.each(SEEDS)("a number lowered by hand on the copy A opened stays lowered on both (seed %i)", async seed => {
        const [a, b] = await startWith(title("y"))
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        await syncB()
        await movedOn(b)()
        await syncB()
        await readOn(a, false)(6)
        tick()
        await on(a, () => titles.setChapterNumbers(`${DETECTED}:manga:harbor`, { lastReadChapterNumber: 2 }))
        for (const step of shuffle([() => sync(a), () => sync(a), syncB, syncB], rng(seed))) await step()
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(2, a, b)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("A without the site reads on in B's title, added from the www address (seed %i)", async seed => {
        const [a, b] = await startWith({ ...heldOnTwin(), id: `${SITE}:manga:harbor`, sourceId: SITE })
        const syncB = () => siteIsOn(() => sync(b))
        const reads = [3, 4, 6].map(n => () => readOn(a, false)(n))
        for (const step of shuffle([...reads, () => readOn(b, true)(5), () => sync(a), syncB, syncB], rng(seed))) {
            await step()
            expect([a.manga.length, b.manga.length]).toEqual([1, 1])
        }
        for (const step of [() => sync(a), syncB, () => sync(a), syncB]) await step()
        isHarborAt(6, a, b)
        expect([a, b].map(({ manga }) => manga[0]!.rating)).toEqual([4, 4])
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("a detected title removed on B leaves one title at most, the same on both (seed %i)", async seed => {
        const [a, b] = await startWith(heldOnTwin())
        const { readA, syncA, syncB } = steppedOn(false, a, b)
        const remove = async () => {
            tick()
            await on(b, () => removeHere(b.manga[0]!.id))
        }
        const steps = shuffle([remove, () => readA(3), syncA, syncB], rng(seed))
        for (const step of steps) await step()
        for (const step of [syncA, syncB, syncA, syncB]) await step()

        const ids = (device: Device) => device.manga.map(row => row.id)
        expect(ids(a).length).toBeLessThanOrEqual(1)
        expect(ids(b)).toEqual(ids(a))
        expect([...account.live().keys()]).toEqual(ids(a))
    })

    const HARBOR = `${SITE}:manga:harbor`
    const removals = ["removed there", "added and removed there", "removed here", "not removed"] as const
    it.each(cases(removals))(
        "opened before its title was $timing: turning the site on keeps that (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(
                ...(timing === "added and removed there" ? [] : [siteTitle(SITE, "harbor", 5)]),
                title("y")
            )
            const openedAt = Date.now() + 1000
            const open = () => {
                vi.setSystemTime(openedAt)
                return openTab(8, chapterOf("harbor", 6))
            }
            await on(a, open)
            // Both devices share this worker, so what B's removal does to A's open tab is undone.
            const removeThere = async () => {
                const { closeTab } = await import("../on-page/tab-updated")
                await on(b, () => removeHere(HARBOR))
                const now = Date.now()
                closeTab(8)
                await on(a, open)
                vi.setSystemTime(now)
            }
            const addThere = () =>
                on(b, async () => {
                    tick()
                    await db.manga.put(siteTitle(SITE, "harbor", 5))
                })
            const inOrder: Record<(typeof removals)[number], (() => Promise<unknown>)[]> = {
                "removed there": [removeThere, () => sync(b), () => sync(a)],
                "added and removed there": [addThere, () => sync(b), removeThere, () => sync(b), () => sync(a)],
                "removed here": [() => on(a, () => removeHere(HARBOR))],
                "not removed": []
            }
            const random = rng(seed)
            const steps: (() => Promise<unknown>)[] = shuffle(
                [() => on(b, () => rateHere("y", 4)), () => sync(a), () => sync(b)],
                random
            )
            let at = 0
            for (const step of inOrder[timing]) {
                at += Math.floor(random() * (steps.length - at + 1))
                steps.splice(at++, 0, step)
            }
            for (const step of steps) await step()
            await on(a, () => siteIsOn(joinTabs))
            await converge(a, b)
            await converge(a, b)

            const want = timing === "not removed" ? [HARBOR, "y"] : ["y"]
            expect([a.manga.map(m => m.id).sort(), b.manga.map(m => m.id).sort()]).toEqual([want, want])
            expect([...account.live().keys()].sort()).toEqual(want)
            if (timing === "not removed") {
                expect(b.manga.find(m => m.id === HARBOR)?.lastReadChapterNumber).toBe(6)
            }
        }
    )

    // Minutes B's clock is off by.
    const clocks = { "is right": 0, "is a minute slow": -1, "is an hour slow": -60, "is an hour fast": 60 }
    it.each(cases(Object.keys(clocks) as (keyof typeof clocks)[]))(
        "removed on the other device, whose clock $timing: a page heard of before stays without it, one opened later adds it (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(title("y"))
            let isOpen = false
            let isRemoved = false
            let heardFirst: "page" | "removal" | undefined
            const open = async () => {
                isOpen = true
                heardFirst ??= "page"
                await on(a, () => openTab(8, chapterOf("harbor", 6)))
            }
            const syncA = async () => {
                await sync(a)
                if (isRemoved) heardFirst ??= "removal"
            }
            const thenB = (act: () => Promise<unknown>) => async () => {
                const now = Date.now()
                vi.setSystemTime(now + clocks[timing] * 60_000)
                await act()
                vi.setSystemTime(now + 5000)
                // Both devices share this worker, so what B does to A's open tab is undone.
                const { closeTab } = await import("../on-page/tab-updated")
                closeTab(8)
                if (isOpen) await on(a, () => openTab(8, chapterOf("harbor", 6)))
            }
            const random = rng(seed)
            const steps = [
                thenB(() => on(b, () => db.manga.put(siteTitle(SITE, "harbor", 5)))),
                thenB(() => sync(b)),
                thenB(() => on(b, () => removeHere(HARBOR))),
                thenB(async () => {
                    await sync(b)
                    isRemoved = true
                }),
                syncA
            ]
            for (const step of [open, syncA, syncA]) steps.splice(Math.floor(random() * (steps.length + 1)), 0, step)
            for (const step of steps) await step()
            expect(account.rows.get(HARBOR)?.deleted).toBe(true)

            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual(heardFirst === "page" ? ["y"] : [HARBOR, "y"])
            if (heardFirst !== "page") return
            await converge(a, b)
            expect([a.manga.map(m => m.id), b.manga.map(m => m.id)]).toEqual([["y"], ["y"]])
        }
    )

    it.each(SEEDS)("a removal made here does not count again when the account tells of it (seed %i)", async seed => {
        const [a, b] = await startWith(siteTitle(SITE, "harbor", 5), title("y"))
        await on(a, () => removeHere(HARBOR))
        tick()
        const steps = [() => sync(a), () => sync(a), () => on(a, () => rateHere("y", 4))]
        const open = () => on(a, () => openTab(8, chapterOf("harbor", 6)))
        for (const step of [open, ...shuffle(steps, rng(seed))]) await step()
        await on(a, () => siteIsOn(joinTabs))
        await converge(a, b)
        expect([a.manga.map(m => m.id).sort(), b.manga.map(m => m.id).sort()]).toEqual([
            [HARBOR, "y"],
            [HARBOR, "y"]
        ])
    })

    it.each(["elsewhere.example", "detected:elsewhere.example"])(
        "removing the title of the same name on %s does not count against the one open here, after a sync either",
        async sourceId => {
            const id = `${sourceId}:manga:harbor`
            const mangaUrl = "https://elsewhere.example/manga/harbor"
            const elsewhere = { sourceId, sourceMangaId: "harbor", mangaUrl, sourceUrl: `${mangaUrl}/chapter-5` }
            const [a] = await startWith(title(id, elsewhere), title("y"))
            await on(a, () => openTab(8, chapterOf("harbor", 6)))
            await on(a, () => removeHere(id))
            await sync(a)
            await sync(a)
            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual([HARBOR, "y"])
        }
    )

    it("a removal the account answers a push with keeps the open tab from adding the title", async () => {
        const [a, b] = await startWith(siteTitle(SITE, "harbor", 5), title("y"))
        await on(a, () => openTab(8, chapterOf("harbor", 6)))
        await on(a, () => rateHere(HARBOR, 4))
        tick()
        account.duringNextPush = async () => {
            account.apply([
                { clientId: HARBOR, title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: Date.now() }
            ])
        }
        await sync(a)
        expect(account.answers.flatMap(answer => answer.rejected.map(r => r.reason))).toContain("deleted")
        expect(a.manga.map(m => m.id)).toEqual(["y"])
        await on(a, () => siteIsOn(joinTabs))
        await converge(a, b)
        expect([a.manga.map(m => m.id), b.manga.map(m => m.id)]).toEqual([["y"], ["y"]])
    })

    it.each([
        ["before the page of the removal came keeps its title out", 0, ["y"]],
        ["after it adds its title, though the last page is still to come", 1, [HARBOR, "y"]]
    ])("a chapter of a title removed elsewhere, opened %s", async (_when, page, expected) => {
        const [a, b] = await startWith(title("y"))
        await on(b, () => db.manga.add(siteTitle(SITE, "harbor", 5)))
        for (const change of [() => removeHere(HARBOR), () => rateHere("y", 4)]) {
            await sync(b)
            await on(b, change)
        }
        await sync(b)
        const { handleTabUpdated } = await import("../on-page/tab-updated")
        const url = chapterOf("harbor", 6)
        account.pageSize = 1
        const pull = account.pull.bind(account)
        let pages = 0
        vi.spyOn(account, "pull").mockImplementation(cursor => {
            if (pages++ === page) {
                openTabs.set(8, url)
                void handleTabUpdated(8, { url, status: "loading" }, { url })
            }
            return pull(cursor)
        })
        await sync(a)
        vi.mocked(account.pull).mockRestore()
        expect(pages).toBeGreaterThan(1)
        await on(a, () => siteIsOn(joinTabs))
        expect(a.manga.map(m => m.id).sort()).toEqual(expected)
    })

    describe("many removals in one answer", () => {
        const id = (slug: string) => `${SITE}:manga:${slug}`
        const books = (count: number) => Array.from({ length: count }, (_, i) => `book-${i}`)
        type Marks = [number, { page: string; titleRemoved?: true }][]
        const marks = async (): Promise<Marks> =>
            ((await fakeBrowser.storage.session.get("openChapterPages"))["openChapterPages"] ?? []) as Marks
        const flagged = (held: Marks) => held.filter(([, mark]) => mark.titleRemoved).map(([, mark]) => mark.page)
        const here = async () => (await db.manga.toCollection().primaryKeys()) as string[]

        let begin: (typeof import("../../background/user-sources-ready"))["beginUserSourcesInit"]
        beforeEach(async () => {
            begin = (await import("../../background/user-sources-ready")).beginUserSourcesInit
            account.pageSize = 300
            await fakeBrowser.storage.session.clear()
        })
        afterEach(async () => {
            const { session } = fakeBrowser.storage
            if (vi.isMockFunction(session.set)) vi.mocked(session.set).mockRestore()
            await begin(async () => undefined)
        })

        // Both devices hold the books; B removes them, and only then are chapters of them opened on A.
        async function removedThere(slugs: string[], opened: string[]): Promise<Device> {
            const [a, b] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)), title("y"))
            for (const slug of slugs) await on(b, () => removeHere(id(slug)))
            await sync(b)
            tick()
            for (const [i, slug] of opened.entries()) await on(a, () => openTab(100 + i, chapterOf(slug, 2)))
            await marks()
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            return a
        }

        // Runs `during` before each write of the marks, and leaves the write enough time for a deletion that does not
        // wait for it.
        function watchWrites(during: (next: Marks, nth: number) => Promise<void> = async () => undefined) {
            const write = fakeBrowser.storage.session.set
            let nth = 0
            return vi.spyOn(fakeBrowser.storage.session, "set").mockImplementation(async items => {
                await new Promise(resolve => setTimeout(resolve, 3))
                await during(structuredClone(items["openChapterPages"]) as Marks, ++nth)
                await write(items)
            })
        }

        const staysGone = async (a: Device, left: string[]) => {
            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual(left)
        }

        it("lists the tabs once, and marks each page before its title goes", async () => {
            const slugs = books(30)
            const a = await removedThere(slugs, [...slugs.slice(5, 15), "unrelated"])
            const set = watchWrites(async next => {
                const known = await here()
                const stored = flagged(await marks())
                for (const page of flagged(next).filter(page => !stored.includes(page))) {
                    expect(known).toContain(id(slugOf(new URL(page))!))
                }
            })
            await sync(a)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            expect(set).toHaveBeenCalledTimes(10)
            set.mockRestore()
            expect(flagged(await marks()).sort()).toEqual(
                slugs
                    .slice(5, 15)
                    .map(slug => chapterOf(slug, 2))
                    .sort()
            )
            await staysGone(a, [id("unrelated"), "y"])
        })

        it("lists the tabs once for titles this device cleared itself, and writes nothing more", async () => {
            const slugs = books(30)
            const [a] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)))
            await on(a, () => openTab(100, chapterOf("book-3", 2)))
            await on(a, () => clearHere())
            await sync(a)
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            const set = watchWrites()
            await sync(a)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            expect(set).not.toHaveBeenCalled()
            set.mockRestore()
            await staysGone(a, [])
        })

        it.each(["rates", "removes"])("lists the tabs once when the account turns down what A %s", async what => {
            const slugs = books(6)
            const [a] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)))
            await on(a, () => openTab(100, chapterOf("book-3", 2)))
            for (const slug of slugs) {
                await on(a, () => (what === "rates" ? rateHere(id(slug), 4) : removeHere(id(slug))))
            }
            tick()
            account.duringNextPush = async () => {
                account.apply(
                    slugs.map(slug => ({
                        clientId: id(slug),
                        title: "x",
                        normalizedTitle: "x",
                        deleted: true,
                        clientUpdatedAt: Date.now()
                    }))
                )
            }
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            await sync(a)
            expect(account.answers.at(-1)?.rejected).toHaveLength(6)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            await staysGone(a, [])
        })

        it.each(["handled at once", "handled only after the sync"])(
            "keeps out a title whose page is opened midway, the page %s",
            async when => {
                const a = await removedThere(books(6), ["book-0"])
                let ready!: () => void
                if (when !== "handled at once") {
                    void begin(() => new Promise<void>(resolve => (ready = resolve)))
                }
                let opening: Promise<void> | undefined
                const set = watchWrites(async (_next, nth) => {
                    if (nth > 1) return
                    expect(await here()).toHaveLength(7)
                    opening = openTab(200, chapterOf("book-4", 2))
                })
                await sync(a)
                set.mockRestore()
                expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
                expect(flagged(await marks())).toContain(chapterOf("book-4", 2))
                ready?.()
                await opening
                await staysGone(a, ["y"])
            }
        )

        it("keeps nothing of a private tab opened midway", async () => {
            const a = await removedThere(books(6), ["book-0"])
            const { handleTabUpdated } = await import("../on-page/tab-updated")
            const url = chapterOf("book-4", 2)
            const set = watchWrites(async (_next, nth) => {
                if (nth === 1) await handleTabUpdated(200, { url, status: "loading" }, { url, incognito: true })
            })
            await sync(a)
            set.mockRestore()
            expect((await marks()).map(([tabId]) => tabId)).toEqual([100])
        })

        it("keeps the titles out when no mark can be written, and holds no mark that would add one", async () => {
            const slugs = books(4)
            const a = await removedThere(slugs, slugs)
            expect(await marks()).toHaveLength(4)
            const set = vi.spyOn(fakeBrowser.storage.session, "set").mockRejectedValue(new Error("full"))
            await sync(a)
            expect(await marks()).toEqual([])
            set.mockRestore()
            await staysGone(a, ["y"])
        })

        it("applies removals after the other changes, in the order the account sent them", async () => {
            const [a, b] = await startWith(...books(3).map(slug => siteTitle(SITE, slug, 1)), title("y"), title("z"))
            for (const step of [
                () => removeHere(id("book-0")),
                () => rateHere("y", 4),
                () => removeHere(id("book-1")),
                () => rateHere("z", 5),
                () => removeHere(id("book-2"))
            ]) {
                await on(b, step)
                await sync(b)
            }
            tick()
            for (const [i, slug] of books(3).entries()) await on(a, () => openTab(100 + i, chapterOf(slug, 2)))
            await marks()
            const seen: string[] = []
            const set = watchWrites(async () => {
                const rows = await db.manga.toArray()
                seen.push(rows.map(row => `${row.id.split(":").at(-1)}${row.rating ?? ""}`).join(" "))
            })
            await sync(a)
            set.mockRestore()
            expect(seen).toEqual(["book-0 book-1 book-2 y4 z5", "book-1 book-2 y4 z5", "book-2 y4 z5"])
            await staysGone(a, ["y", "z"])
        })

        it("leaves every title that went marked, and the others whole, when the sync stops halfway", async () => {
            const slugs = books(6)
            const a = await removedThere(slugs, slugs)
            let stopped: Promise<unknown> | undefined
            const set = watchWrites(async (_next, nth) => {
                if (nth === 3) stopped = accountHandlers["account:unlink"]!({ type: "account:unlink" } as never, ctx)
            })
            await on(a, async () => {
                await runAccountSync()
                await stopped
            })
            set.mockRestore()
            const left = a.manga.map(m => m.id)
            expect(left).toEqual([...slugs.slice(3).map(id), "y"])
            expect(flagged(await marks()).sort()).toEqual(slugs.slice(0, 3).map(slug => chapterOf(slug, 2)))
            await staysGone(a, left)
            expect(a.manga.find(m => m.id === id("book-5"))?.lastReadChapterNumber).toBe(2)
        })
    })
})

// Both devices read titles on a site while it was off. A then turns it on from the Library or Sources page; B never does.
describe("a site turned on from the Library on one device, with titles read before", () => {
    const SITE = "reader.example"
    const FROM = `detected:${SITE}`
    const seriesUrl = (slug: string) => `https://${SITE}/manga/${slug}`
    const profile = {
        profileFormat: 2,
        id: SITE,
        name: "Reader",
        engine: "generic",
        origin: `https://${SITE}`,
        domains: [SITE],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${SITE}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" }
    }
    const held = (sourceId: string, slug: string, n: number) =>
        title(`${sourceId}:manga:${slug}`, {
            sourceId,
            sourceMangaId: slug,
            mangaUrl: seriesUrl(slug),
            sourceUrl: `${seriesUrl(slug)}/chapter-${n}`,
            lastReadChapterNumber: n,
            lastReadAt: Date.now()
        })
    const read = (sourceId: string, slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${seriesUrl(slug)}/chapter-${n}`,
            sourceId,
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: seriesUrl(slug) }
        })
    }

    afterEach(async () => {
        sourceRegistry.unregister(SITE)
        await db.archProfiles.clear()
        vi.restoreAllMocks()
    })

    it.each(SEEDS)("leaves each title once on both, with the furthest read (seed %i)", async seed => {
        const { fixItHandlers } = await import("../sources/fix-it-handlers")
        const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
        const { putArchProfile } = await import("../../core/repositories/sources")
        vi.spyOn(fakeBrowser.permissions, "contains").mockImplementation((async () => true) as never)
        vi.spyOn(fakeBrowser.permissions, "getAll").mockImplementation((async () => ({ origins: [] })) as never)
        vi.spyOn(fakeBrowser.tabs, "query").mockImplementation((async () => []) as never)
        const random = rng(seed)
        const [a, b] = await startWith(
            held(FROM, "quiet", 2),
            held(FROM, "harbor", 5),
            held(SITE, "harbor", 3),
            title("y")
        )
        await converge(a, b)
        // Only A has the site, and only once it is turned on.
        let turnedOn = false
        const onA = <T>(act: () => Promise<T>) =>
            on(a, async () => {
                await putArchProfile(SITE, profile as never, "user")
                if (turnedOn) await resyncStoredArchProfiles()
                return act().finally(async () => {
                    sourceRegistry.unregister(SITE)
                    await db.archProfiles.clear()
                })
            })
        const syncA = async () => {
            tick()
            expect((await onA(() => runAccountSync())).syncProblem).toBeUndefined()
        }
        const turnOn = async () => {
            tick()
            turnedOn = true
            const answer = await onA(() =>
                fixItHandlers["fixit:enable-site"]!({ type: "fixit:enable-site", sourceId: SITE } as never, ctx)
            )
            expect(answer).toEqual({ enabled: true })
            expect(a.manga.map(row => row.id).sort()).toEqual([`${SITE}:manga:harbor`, `${SITE}:manga:quiet`, "y"])
        }
        const steps = shuffle(
            [
                turnOn,
                () => onA(() => read(turnedOn ? SITE : FROM, "quiet", 6)),
                () => onA(() => rateHere("y", 4)),
                () => on(b, () => rateHere("y", 5)),
                syncA,
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        for (let i = 0; i < 4; i++) {
            await syncA()
            await sync(b)
        }

        const want = { [`${SITE}:manga:harbor`]: 5, [`${SITE}:manga:quiet`]: 6, y: undefined }
        const numbers = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        expect([numbers(a.manga), numbers(b.manga)]).toEqual([want, want])
        expect([...account.live().keys()].sort()).toEqual(Object.keys(want).sort())
        const sent = account.answers.length
        await syncA()
        await sync(b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

describe("two series of one site opened on two devices", () => {
    const seriesUrl = (slug: string) => `https://demo.example/novel/${slug}`
    const seriesIdOf = (url: string) => /\/novel\/([^/]+)/.exec(url)?.[1]
    const visit = (slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${seriesUrl(slug)}/chapter-${n}`,
            sourceId: "demo",
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: seriesUrl(slug) },
            matchers: { seriesIdOf, normalizeSlug: slug => slug.toLowerCase() }
        })
    }

    it.each(SEEDS)("keeps two titles with their own read position everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = await startWith(
            title("demo:manga:quiet", {
                sourceMangaId: "quiet",
                mangaUrl: seriesUrl("quiet"),
                lastReadChapterNumber: 10,
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet", 11)),
                () => on(a, () => visit("harbor", 40)),
                () => on(b, () => visit("harbor", 41)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)

        const read = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        const expected = { "demo:manga:harbor": 41, "demo:manga:quiet": 11 }
        expect(read(a.manga)).toEqual(expected)
        expect(read(b.manga)).toEqual(expected)
        expect(account.rows.get("demo:manga:quiet")).toMatchObject({ lastReadChapterNumber: 11, rating: 4 })
        expect(account.rows.get("demo:manga:harbor")).toMatchObject({ lastReadChapterNumber: 41 })
        for (const device of [a, b]) await settled(device)
    })
})

// WEEB-89. A title moved with Change source keeps the id of its old site, so reading there once more, on either
// device, must not move it back or mix the two sites' addresses.
describe("a title moved to another site and read once more on the old one", () => {
    const OTHER = { sourceId: "other", sourceMangaId: "s-two", mangaUrl: "https://other.example/manga/s-two" }
    const address = (row: Partial<LibraryManga> | Row | undefined) => ({
        sourceId: row?.sourceId,
        sourceMangaId: row?.sourceMangaId,
        mangaUrl: row?.mangaUrl
    })
    const readOld = (n: number) => {
        tick()
        return trackExternalChapter({
            url: chapterUrl("demo:manga:s", n),
            sourceId: "demo",
            number: n,
            mangaInfo: { sourceMangaId: "s", mangaUrl: "https://demo.example/manga/demo:manga:s" }
        })
    }

    it.each(SEEDS)("stays on the site it was moved to, with the furthest read everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:s"
        const [a, b] = await startWith(title(id, { sourceMangaId: "s", lastReadChapterNumber: 4, rating: 3 }))
        const home = address(b.manga[0])
        vi.mocked(listChaptersForSource).mockResolvedValue(
            [1, 2, 3, 4, 5, 6].map(n => ({
                id: `other:s:${n}`,
                mangaId: id,
                sourceId: "other",
                title: `Chapter ${n}`,
                url: `https://other.example/manga/s/ch-${n}`,
                sortKey: n
            })) as never
        )
        await on(a, async () => {
            tick()
            await libraryHandlers["library:switch"]!({ type: "library:switch", mangaId: id, ...OTHER } as never, ctx)
        })
        if (random() < 0.5) await sync(a)
        const steps = shuffle(
            [
                () => on(a, () => readOld(7)),
                () => on(b, () => readOld(8)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)

        expect(address(a.manga[0])).toEqual(OTHER)
        expect(address(b.manga[0])).toEqual(home)
        expect(address(account.rows.get(id))).toEqual(OTHER)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 8, rating: 5 })
        }
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

// An older release read "chapter-6-2024-01-06" as 6.2024 and "chapter-14-2-years-later" as 14.2. The read number it
// left on the title is not lowered here, so no device can lose a further read over it.
describe("a chapter filed under a misread number, opened again on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const read = (n: number, tail = "") => {
        tick()
        return trackExternalChapter({
            url: `${series}/chapter-${n}${tail}`,
            sourceId: "demo",
            number: n,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const misread = [
        { timing: "dated", right: 6, wrong: 6.2024, tail: "-2024-01-06" },
        { timing: "titled", right: 14, wrong: 14.2, tail: "-2-years-later" }
    ] as const
    // `on` keeps what an account carries and the settings, so the rows only this device has are kept here.
    const rowTables: Table[] = [db.chapters, db.progress, db.historyEvents]
    const onRows = async <T>(device: Device, held: Map<Device, unknown[][]>, act: () => Promise<T>): Promise<T> =>
        on(device, async () => {
            for (const [i, rows] of (held.get(device) ?? []).entries()) await rowTables[i]!.bulkPut(rows)
            const result = await act()
            held.set(device, await Promise.all(rowTables.map(table => table.toArray())))
            return result
        })
    const fileUnder = async (wrong: number, url: string) => {
        const chapterId = `${id}:ext:ch-${wrong}`
        await db.chapters.put({
            id: chapterId,
            mangaId: id,
            sourceId: "demo",
            title: `Chapter ${wrong}`,
            url,
            sortKey: wrong
        })
        await db.progress.put({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
        await db.historyEvents.add({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        await db.manga.update(id, { lastReadChapterId: chapterId })
    }

    it.each(misread.flatMap(form => SEEDS.flatMap(seed => [false, true].map(further => ({ ...form, seed, further })))))(
        "$timing, one row each and the furthest read everywhere (seed $seed, further read $further)",
        async ({ right, wrong, tail, seed, further }) => {
            const url = `${series}/chapter-${right}${tail}`
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: url,
                    mangaUrl: series,
                    lastReadChapterNumber: wrong,
                    lastReadChapterUrl: url,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = new Map<Device, unknown[][]>()
            for (const device of [a, b]) await onRows(device, held, () => fileUnder(wrong, url))
            const steps = shuffle(
                [
                    () => onRows(a, held, () => read(right, tail)),
                    () => onRows(b, held, () => read(right, tail)),
                    () => onRows(a, held, () => read(right, tail)),
                    ...(further ? [() => onRows(b, held, () => read(right + 3))] : []),
                    () => on(a, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            const position = further ? right + 3 : wrong
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: position, rating: 5 })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
            }
            for (const device of [a, b]) {
                await onRows(device, held, async () => {
                    const rows = (await db.chapters.toArray()).filter(row => row.url === url)
                    expect(rows.map(row => row.sortKey)).toEqual([right])
                    expect(await db.progress.get(rows[0]!.id)).toMatchObject({ completed: true })
                    const finished = (await db.historyEvents.toArray()).filter(
                        event => event.chapterId === rows[0]!.id && event.type === "completed"
                    )
                    expect(finished.map(event => event.occurredAt)).toEqual([5])
                })
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )

    // The misread chapter was also the latest one. A opens it again; B only holds the old number, or reads on.
    it.each(
        misread.flatMap(form =>
            SEEDS.flatMap(seed =>
                [false, true].flatMap(further => [false, true].map(wasRead => ({ ...form, seed, further, wasRead })))
            )
        )
    )(
        "$timing, nothing is left as new and no number goes down (seed $seed, further read $further, read before $wasRead)",
        async ({ right, wrong, tail, seed, further, wasRead }) => {
            const url = `${series}/chapter-${right}${tail}`
            const before = wasRead ? wrong : right - 1
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: url,
                    mangaUrl: series,
                    latestChapterNumber: wrong,
                    lastReadChapterNumber: before,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = new Map<Device, unknown[][]>()
            for (const device of [a, b]) await onRows(device, held, () => fileUnder(wrong, url))
            const steps = shuffle(
                [
                    () => onRows(a, held, () => read(right, tail)),
                    () => onRows(a, held, () => read(right, tail)),
                    ...(further ? [() => onRows(b, held, () => read(right + 3))] : []),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            const position = further ? right + 3 : wrong
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({
                    lastReadChapterNumber: position,
                    latestChapterNumber: position,
                    rating: 5
                })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )
})

// A part that was kept as the whole chapter ("chapter-13-part-2" as 13) is the latest of both devices.
describe("a latest chapter whose number is corrected, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const url = `${series}/chapter-13-part-2`
    const row = (number: number, at = `${series}/chapter-${number}`) => ({
        ...{ id: `demo:chapter:m:${number}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${number}`, url: at, sortKey: number }
    })

    it.each(SEEDS)("both and the account have it, and only the next one is told (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", sourceUrl: url, mangaUrl: series, latestChapterNumber: 13 },
                ...{ lastReadChapterNumber: 12, lastReadAt: Date.now() }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([row(12), row(13, url)])
                const latest = { latestChapterId: row(13).id, latestChapterAt: 7 }
                await db.manga.update(id, { lastReadChapterId: row(12).id, ...latest })
            })
        const list = [row(12), row(13.2, url)]
        const told: string[] = []
        const check = (device: Device) =>
            on(device, async () => {
                tick()
                const before = await db.manga.get(id)
                const { advanced } = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: list, latest: list.at(-1), profileListed: true },
                    previousLatestChapterId: before?.latestChapterId,
                    previousLatestChapterNumber: before?.latestChapterNumber
                })
                if (advanced) told.push(device.name)
            })
        const open = (device: Device) =>
            on(device, () => {
                tick()
                return trackExternalChapter({
                    ...{ url, sourceId: "demo", number: 13.2, createIfMissing: false },
                    mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                })
            })
        const steps = [
            ...[() => check(a), () => check(b), () => open(a), () => sync(a), () => sync(b)],
            ...[() => check(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const title of everywhere()) {
            expect(title).toMatchObject({ latestChapterNumber: 13.2, lastReadChapterNumber: 13.2 })
            expect(title?.latestResetAt ?? title?.progressResetAt ?? undefined).toBeUndefined()
        }
        expect(told).toEqual([])
        for (const { manga } of [a, b])
            expect(manga[0]).toMatchObject({ latestChapterId: row(13.2).id, latestChapterAt: 7 })

        list.push(row(14))
        for (const step of shuffle([() => check(a), () => check(b), () => sync(a), () => sync(b)], rng(seed)))
            await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        for (const title of everywhere()) expect(title).toMatchObject({ latestChapterNumber: 14 })
        expect(told.length).toBeGreaterThan(0)
        expect(new Set(told).size).toBe(told.length)
        await converge(a, b)
        for (const device of [a, b]) await settled(device)
    })
})

// The address holds only an id, and the site gives its newest chapter another number. Both devices have it, a read it.
describe.each([
    [13, 13.5],
    [12.5, 13],
    [13.5, 13]
])("a newest chapter that its site lists as %s and then as %s, on two devices", (wrong, right) => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const url = `${series}/chapter/9475013`
    const LINK = { mangaId: id, sourceId: "demo", sourceMangaId: "m" }
    const row = (number: number, at = `${series}/chapter/${9475000 + number}`) => ({
        ...{ id: `demo:chapter:m:${number}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${number}`, url: at, sortKey: number }
    })

    it.each(SEEDS)("both have it once and read, and only the next one is told (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", sourceUrl: url, mangaUrl: series, latestChapterNumber: wrong },
                ...{ lastReadChapterNumber: 12, lastReadAt: Date.now() }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([row(12), row(wrong, url)])
                const latest = { latestChapterId: row(wrong).id, latestChapterAt: 7 }
                await db.manga.update(id, { lastReadChapterId: row(12).id, ...latest })
            })
        const list = [row(12), row(right, url)]
        const told: string[] = []
        const check = (device: Device) =>
            on(device, async () => {
                tick()
                const before = await db.manga.get(id)
                const { advanced } = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: list, latest: list.at(-1), profileListed: true },
                    previousLatestChapterId: before?.latestChapterId,
                    previousLatestChapterNumber: before?.latestChapterNumber
                })
                if (advanced) told.push(device.name)
            })
        const open = (device: Device) =>
            on(device, async () => {
                tick()
                const now = Date.now()
                const { title, normalizedTitle, authors, status, addedAt } = (await db.manga.get(id))!
                const opened = await saveResolvedChapter({
                    manga: { id, title, normalizedTitle, authors, status, addedAt, updatedAt: now },
                    chapter: { ...row(Number.POSITIVE_INFINITY, url), id: "demo:chapter:m:9475013" },
                    sourceLink: { ...LINK, url: series, addedAt: 1, updatedAt: now }
                })
                if (!opened) throw new Error("the title is gone")
                const page = { pageIndex: 0, pageCount: 1, completed: true, updatedAt: now }
                await saveProgress({ ...page, mangaId: id, chapterId: opened.id }, url)
            })
        await open(a)
        const steps = [
            ...[() => check(a), () => check(b), () => open(b), () => sync(a), () => sync(b)],
            ...[() => check(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        const highest = Math.max(wrong, right)
        for (const device of [a, b])
            await on(device, async () => {
                const rows = (await db.chapters.toArray()).filter(chapter => chapter.url === url)
                expect(rows).toMatchObject([{ id: row(right).id, sortKey: right }])
                expect(await db.progress.get(row(right).id)).toMatchObject({ completed: true })
                const kept = await db.manga.get(id)
                expect(kept).toMatchObject({ lastReadChapterNumber: highest, latestChapterAt: 7 })
                if (right > wrong) expect(kept).toMatchObject({ latestChapterId: row(right).id })
            })
        for (const title of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(title).toMatchObject({ latestChapterNumber: highest, lastReadChapterNumber: highest })
            expect(title?.latestResetAt ?? title?.progressResetAt ?? undefined).toBeUndefined()
        }
        expect(told).toEqual([])

        list.push(row(14))
        for (const step of shuffle([() => check(a), () => check(b), () => sync(a), () => sync(b)], rng(seed)))
            await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        for (const title of [a.manga[0], b.manga[0], account.rows.get(id)])
            expect(title).toMatchObject({ latestChapterNumber: 14 })
        expect(told.length).toBeGreaterThan(0)
        expect(new Set(told).size).toBe(told.length)
        await converge(a, b)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a list check over chapters 0.35.3 misread, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const forms = {
        id: { tail: ["-98600", "-98700", "-98765", "-98801"], wrong: [10.986, 11.987, 12.98765, 13.98801] },
        date: {
            tail: ["-2024-01-05", "-2024-01-12", "-2024-01-19", "-2024-01-26"],
            wrong: [10, 11, 12, 13].map(n => n + 0.2024)
        }
    }
    // Chapters 10 to 12, and 13 once it is out, as each version numbers them.
    const listed = (form: keyof typeof forms, version: "this" | "0.35.3", isOut: boolean) =>
        [10, 11, 12, ...(isOut ? [13] : [])].map((whole, i) => {
            const number = version === "this" ? whole : forms[form].wrong[i]!
            const url = `${series}/chapter-${whole}${forms[form].tail[i]}`
            return {
                id: `demo:chapter:m:${number}`,
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${number}`,
                url,
                sortKey: number
            }
        })

    it.each(
        (["id", "date"] as const).flatMap(form =>
            (["this", "0.35.3"] as const).flatMap(other =>
                [false, true].flatMap(isNew => SEEDS.map(seed => ({ form, other, isNew, seed })))
            )
        )
    )(
        "$form, the other device on $other, new chapter $isNew: one row per chapter, nothing goes back (seed $seed)",
        async ({ form, other, isNew, seed }) => {
            const { wrong } = forms[form]
            const old = listed(form, "0.35.3", false)
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: old[2]!.url,
                    mangaUrl: series,
                    latestChapterNumber: wrong[2]!,
                    lastReadChapterNumber: wrong[1]!,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = async () => {
                await db.chapters.bulkPut(old)
                for (const row of old.slice(0, 2)) {
                    const read = { mangaId: id, chapterId: row.id }
                    await db.progress.put({ ...read, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
                    await db.historyEvents.add({ ...read, type: "completed", occurredAt: row.sortKey })
                }
                await db.manga.update(id, { lastReadChapterId: old[1]!.id, latestChapterId: old[2]!.id })
            }
            await on(a, held)
            await on(b, held)
            let isOut = false
            const check = (device: Device, version: "this" | "0.35.3") =>
                on(device, async () => {
                    tick()
                    const chapters = listed(form, version, isOut)
                    const before = await db.manga.get(id)
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters,
                        latest: chapters.at(-1),
                        previousLatestChapterId: before?.latestChapterId,
                        previousLatestChapterNumber: before?.latestChapterNumber,
                        profileListed: true
                    })
                    if (version === "this") expect(result.stoppedShort, "stops short").toBe(false)
                })
            const read = (device: Device, version: "this" | "0.35.3") =>
                on(device, () => {
                    tick()
                    const { url, sortKey } = listed(form, version, false)[2]!
                    return trackExternalChapter({
                        ...{ url, sourceId: "demo", number: sortKey, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = shuffle(
                [
                    () => check(a, "this"),
                    () => check(a, "this"),
                    () => check(b, other),
                    () => read(a, "this"),
                    () => read(b, other),
                    () => on(b, () => rateHere(id, 5)),
                    ...(isNew ? [async () => void (isOut = true)] : []),
                    () => sync(a),
                    () => sync(b),
                    () => sync(a)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const [device, version] of [
                [a, "this"],
                [b, other]
            ] as const)
                await check(device, version)
            await converge(a, b)

            const [ours, theirs, saved] = [a.manga[0]!, b.manga[0]!, account.rows.get(id)!]
            for (const row of [ours, theirs, saved]) {
                expect(row).toMatchObject({ rating: 5, lastReadChapterNumber: ours.lastReadChapterNumber })
                expect(row).toMatchObject({ latestChapterNumber: ours.latestChapterNumber })
                expect(row.progressResetAt ?? row.latestResetAt ?? undefined).toBeUndefined()
            }
            expect(ours.lastReadChapterNumber).toBeGreaterThanOrEqual(12)
            expect(ours.latestChapterNumber).toBeGreaterThanOrEqual(isNew ? 13 : wrong[2]!)
            for (const [device, version] of [
                [a, "this"],
                [b, other]
            ] as const) {
                const rows = device.reading.chapters as { id: string; url: string; sortKey: number }[]
                const wanted = listed(form, version, isNew)
                expect(rows.map(row => [row.url, row.sortKey]).sort()).toEqual(
                    wanted.map(c => [c.url, c.sortKey]).sort()
                )
                const reads = device.reading.progress as { chapterId: string; completed: boolean }[]
                expect(
                    reads
                        .filter(row => row.completed)
                        .map(row => row.chapterId)
                        .sort()
                ).toEqual(
                    wanted
                        .slice(0, 3)
                        .map(c => c.id)
                        .sort()
                )
                const history = device.reading.historyEvents as { chapterId: string; occurredAt: number }[]
                for (const [i, chapter] of wanted.slice(0, 2).entries()) {
                    expect(history).toContainEqual(
                        expect.objectContaining({ chapterId: chapter.id, occurredAt: wrong[i] })
                    )
                }
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )
})

describe("a half chapter with a title in its address, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const WHOLE = `${series}/chapter-12-the-middle`
    const HALF = `${series}/chapter-12-5-the-extra`
    const half = `${id}:ext:ch-12.5`
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const hold = async (rows: [number, string][]) => {
        for (const [sortKey, url] of rows) {
            const chapterId = `${id}:ext:ch-${sortKey}`
            await db.chapters.put({
                id: chapterId,
                mangaId: id,
                sourceId: "demo",
                title: `Chapter ${sortKey}`,
                url,
                sortKey
            })
            await db.progress.put({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
            await db.historyEvents.add({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        }
    }
    const rowTables: Table[] = [db.chapters, db.progress, db.historyEvents]
    let held: Map<Device, unknown[][]>
    const onRows = async <T>(device: Device, act: () => Promise<T>): Promise<T> =>
        on(device, async () => {
            for (const [i, rows] of (held.get(device) ?? []).entries()) await rowTables[i]!.bulkPut(rows)
            const result = await act()
            held.set(device, await Promise.all(rowTables.map(table => table.toArray())))
            return result
        })
    const numbersOn = (device: Device) =>
        onRows(device, async () => (await db.chapters.toArray()).map(row => row.sortKey).sort((x, y) => x - y))

    beforeEach(() => {
        held = new Map()
    })

    it.each(["A", "B"].flatMap(first => SEEDS.map(seed => ({ first, seed }))))(
        "opened first on the device that has no row for it, then synced ($first first, seed $seed)",
        async ({ first, seed }) => {
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: WHOLE,
                    mangaUrl: series,
                    latestChapterNumber: 12.5,
                    lastReadChapterNumber: 12.5,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            await onRows(a, () =>
                hold([
                    [12, WHOLE],
                    [12.5, HALF]
                ])
            )
            await onRows(b, () => hold([[12, WHOLE]]))
            await onRows(b, () => open(12, HALF))
            for (const device of first === "A" ? [a, b] : [b, a]) await sync(device)
            const steps = shuffle(
                [
                    () => onRows(a, () => open(12, HALF)),
                    () => onRows(b, () => open(12, HALF)),
                    () => onRows(a, () => open(12, WHOLE)),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            expect([await numbersOn(a), await numbersOn(b)]).toEqual([
                [12, 12.5],
                [12, 12.5]
            ])
            await onRows(a, async () => {
                expect((await db.chapters.get(half))?.url).toBe(HALF)
                expect(await db.progress.get(half)).toMatchObject({ completed: true })
                const events = await db.historyEvents.where("chapterId").equals(half).toArray()
                expect(events.filter(event => event.type === "completed").map(event => event.occurredAt)).toEqual([5])
            })
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 12.5, rating: 5 })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )

    // The list reads the half chapter as 12, and the whole one tells it apart. A holds both from visits, B only that one.
    it.each(SEEDS)("keeps every read chapter when both devices refresh the list (seed %i)", async seed => {
        const listedId = (n: number) => `demo:chapter:m:${n}`
        const refresh = async () => {
            tick()
            const listed = [
                { n: 12, url: HALF },
                { n: 13, url: `${series}/chapter-13-the-calm` }
            ].map(({ n, url }) => ({
                id: listedId(n),
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${n}`,
                url,
                sortKey: n
            }))
            await putChapters(listed, { reading: await startListReading(id), counted: listed, foldVisits: true })
        }
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "m",
                sourceUrl: WHOLE,
                mangaUrl: series,
                latestChapterNumber: 12.5,
                lastReadChapterNumber: 12.5,
                lastReadAt: Date.now(),
                rating: 3
            })
        )
        await onRows(a, () =>
            hold([
                [12, WHOLE],
                [12.5, HALF]
            ])
        )
        await onRows(b, () => hold([[12, WHOLE]]))
        const steps = shuffle(
            [
                () => onRows(a, refresh),
                () => onRows(b, refresh),
                () => onRows(a, refresh),
                () => onRows(a, () => open(12, WHOLE)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)

        expect([await numbersOn(a), await numbersOn(b)]).toEqual([
            [12, 12.5, 13],
            [12, 12.5, 13]
        ])
        const readOn = (device: Device) =>
            onRows(device, async () => {
                const rows = new Map((await db.chapters.toArray()).map(row => [row.id, row.sortKey]))
                const done = (await db.progress.toArray()).filter(row => row.completed)
                const events = (await db.historyEvents.toArray()).filter(event => event.type === "completed")
                expect(events.every(event => rows.has(event.chapterId))).toBe(true)
                return done.map(row => rows.get(row.chapterId)).sort()
            })
        expect([await readOn(a), await readOn(b)]).toEqual([[12, 12.5], [12]])
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 13, rating: 5 })
            expect(row?.progressResetAt ?? undefined).toBeUndefined()
            expect(row?.latestResetAt ?? undefined).toBeUndefined()
        }
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a title linked by hand to another site, on two devices", () => {
    const id = "demo:manga:m"
    const oldId = (n: number) => `demo:chapter:m:${n}`
    const newId = (n: number) => `other:chapter:n:${n}`
    const series = "https://other.example/manga/n"
    const link = async () => {
        tick()
        const at = { sourceId: "other", sourceMangaId: "n" }
        await linkMangaToUrl(
            id,
            { ...at, mangaUrl: series, updatedAt: Date.now() },
            { ...at, mangaId: id, url: series, title: "M", addedAt: 1, updatedAt: Date.now() }
        )
    }
    // The new site lists 1 to 8.
    const refresh = async () => {
        tick()
        const listed = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({
            id: newId(n),
            mangaId: id,
            sourceId: "other",
            title: `Ch.${n}`,
            url: `${series}/chapter-${n}`,
            sortKey: n
        }))
        await putChapters(listed, { reading: await startListReading(id), counted: listed })
    }
    // Chapters 1 to 5 and 9 of the old site, of which this device opened `read`.
    const hold = async (read: number[]) => {
        for (const n of [1, 2, 3, 4, 5, 9])
            await db.chapters.put({
                id: oldId(n),
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${n}`,
                url: chapterUrl("m", n),
                sortKey: n
            })
        for (const n of read) {
            const at = { mangaId: id, chapterId: oldId(n) }
            await db.progress.put({ ...at, pageIndex: 0, pageCount: 1, completed: true, updatedAt: n })
            await db.historyEvents.add({ ...at, type: "completed", occurredAt: n })
        }
    }

    // A device keeps its own site for a title, so where B links nothing the other site's list is not taken there.
    it.each(cases(["linked on both", "linked on A"]))(
        "$timing, keeps every read mark and one row a chapter (seed $seed)",
        async ({ timing, seed }) => {
            const both = timing === "linked on both"
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    mangaUrl: "https://demo.example/manga/m",
                    latestChapterNumber: 5,
                    lastReadChapterNumber: 5,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            await on(a, () => hold([3, 5]))
            await on(b, () => hold([2, 9]))
            const steps = shuffle(
                [
                    () => on(a, link),
                    ...(both ? [() => on(b, link)] : []),
                    () => on(a, refresh),
                    () => on(b, refresh),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const device of [a, b]) await on(device, refresh)
            await converge(a, b)

            const kept = (device: Device) =>
                on(device, async () => ({
                    rows: (await db.chapters.orderBy("sortKey").toArray()).map(row => row.id),
                    progress: (await db.progress.orderBy("updatedAt").toArray()).map(row => row.chapterId),
                    history: (await db.historyEvents.orderBy("occurredAt").toArray()).map(event => event.chapterId)
                }))
            const listed = [1, 2, 3, 4, 5, 6, 7, 8].map(newId)
            const onA = [3, 5].map(newId)
            const onB = [both ? newId(2) : oldId(2), oldId(9)]
            const rowsOnB = [...(both ? listed : [1, 2, 3, 4, 5].map(oldId)), oldId(9)]
            expect(await kept(a)).toEqual({ rows: listed, progress: onA, history: onA })
            expect(await kept(b)).toEqual({ rows: rowsOnB, progress: onB, history: onB })
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({
                    lastReadChapterNumber: 5,
                    latestChapterNumber: both || row !== b.manga[0] ? 8 : 5,
                    rating: 5
                })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )
})

describe("a series with numbers in its name, on two devices", () => {
    const id = "demo:manga:2-5-dimensional-demo"
    const series = "https://demo.example/manga/2-5-dimensional-demo"
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "2-5-dimensional-demo", mangaUrl: series }
        })
    }

    it.each(
        ["/chapter-2", "?chapter=2", "#/chapter/2", "/5e8a1b2c9d0f4e7a"].flatMap(page =>
            SEEDS.map(seed => ({ page, seed }))
        )
    )("keeps chapter 2.5 new on both when chapter 2 is read at $page (seed $seed)", async ({ page, seed }) => {
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "2-5-dimensional-demo",
                sourceUrl: series,
                mangaUrl: series,
                latestChapterNumber: 2.5,
                lastReadChapterNumber: 1,
                lastReadAt: Date.now()
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => open(2, `${series}${page}`)),
                () => on(b, () => open(1, `${series}/chapter-1`)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 2, latestChapterNumber: 2.5, rating: 5 })
        }
        for (const device of [a, b]) await settled(device)
    })
})

describe("a misread chapter opened on a device that was offline", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const row = (sortKey: number, url: string) => ({
        id: `demo:chapter:m:${sortKey}`,
        mangaId: id,
        sourceId: "demo",
        title: "Read",
        url,
        sortKey
    })
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const start = (latest: number, read: number) =>
        startWith(
            title(id, {
                sourceMangaId: "m",
                sourceUrl: series,
                mangaUrl: series,
                latestChapterNumber: latest,
                lastReadChapterNumber: read,
                lastReadAt: Date.now()
            })
        )

    it.each(
        [
            { form: "titled", wrong: 14.2, right: 14, url: `${series}/chapter-14-2-years-later` },
            { form: "dated", wrong: 13.2024, right: 13, url: `${series}/chapter-13-2024-01-06` }
        ].flatMap(chapter => (["visit", "list"] as const).map(act => ({ ...chapter, act })))
    )("takes no newer chapter off the others ($form, $act)", async ({ wrong, right, url, act }) => {
        const [a, b] = await start(wrong, right - 1)
        const later = [15, 16, 17, 18, 19, 20].map(n => row(n, `${series}/chapter-${n}`))
        await on(b, () => recordObservedChapters({ mangaId: id, chapters: later }))
        await sync(b)
        await on(a, async () => {
            await db.chapters.put(row(wrong, url))
            if (act === "visit") await open(right, url)
            else await recordObservedChapters({ mangaId: id, chapters: [row(right, url)] })
            // A number that opens a title can be a part or half, so a list leaves the row as it is.
            const held = act === "list" && wrong === 14.2 ? wrong : right
            expect((await db.chapters.toArray()).map(chapter => chapter.sortKey)).toEqual([held])
        })
        await converge(a, b)
        for (const held of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(held).toMatchObject({ latestChapterNumber: 20 })
        }
    })

    it.each(["A", "B"])("an unread half chapter is new until its own page is opened (%s syncs first)", async first => {
        const [whole, half] = [`${series}/chapter-12-the-middle`, `${series}/chapter-12-5-the-extra`]
        const [a, b] = await start(12.5, 11)
        const settle = async () => {
            for (const device of first === "A" ? [a, b] : [b, a]) await sync(device)
            await converge(a, b)
            return [a, b].map(device => [device.manga[0]?.lastReadChapterNumber, device.manga[0]?.latestChapterNumber])
        }
        const onB = (number: number, url: string) =>
            on(b, async () => {
                await db.chapters.put(row(12.5, half))
                await open(number, url)
            })
        await onB(12, whole)
        expect(await settle()).toEqual([
            [12, 12.5],
            [12, 12.5]
        ])
        await onB(12, half)
        expect(await settle()).toEqual([
            [12.5, 12.5],
            [12.5, 12.5]
        ])
    })
})

describe("an AniList completion pulled on one device", () => {
    // A has read past both its latest and AniList's total. Invariant 1: the completion never lowers that read, so
    // nothing lower goes to the account, both devices keep 105 with its link, and A keeps the chapter id it had.
    it.each(SEEDS)("a read past the total stays, with its chapter id here (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const readId = "t:chapter:105"
        const [a, b] = await startWith(
            title("t", {
                lastReadChapterNumber: 105,
                lastReadChapterUrl: chapterUrl("t", 105),
                lastReadChapterId: readId,
                lastReadAt: Date.now(),
                latestChapterNumber: 102
            })
        )

        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 100, Date.now()))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({
            lastReadChapterNumber: 105,
            lastReadChapterUrl: chapterUrl("t", 105)
        })
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "t"),
                device.name
            ).toMatchObject({ lastReadChapterNumber: 105, lastReadChapterUrl: chapterUrl("t", 105) })
            await settled(device)
        }
        expect(a.manga.find(m => m.id === "t")?.lastReadChapterId).toBe(readId)
    })

    // The AniList pass decides from the library as it was when it started, and stamps with that time. A pause set
    // on A after that time is the newer status. Invariant 1: the completion does not clear it, here or on the
    // account, and the row clock never goes back.
    it.each(SEEDS)("a status set after the pass's time survives the completion (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 9, lastReadChapterUrl: chapterUrl("t", 9), lastReadAt: Date.now() })
        )

        tick()
        const passStarted = Date.now()
        tick()
        await on(a, () => titles.setReadingStatus("t", "paused"))
        const pausedAt = Date.now()
        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 20, passStarted))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "paused", readingStatusUpdatedAt: pausedAt })
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "t"),
                device.name
            ).toMatchObject({
                status: "completed",
                lastReadChapterNumber: 20,
                readingStatus: "paused",
                readingStatusUpdatedAt: pausedAt
            })
            await settled(device)
        }
    })

    // A progress reset made after the pass's time, on A or on B and synced to A, lowered the read on purpose.
    // Invariant 1: the completion decided before it does not raise the read back, here or on the account.
    it.each(cases(["on A", "on B"] as const))(
        "a reset made after the pass's time survives the completion ($timing, seed $seed)",
        async ({ timing: resetOn, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const [a, b] = await startWith(
                title("t", {
                    lastReadChapterNumber: 45,
                    lastReadChapterUrl: chapterUrl("t", 45),
                    lastReadAt: Date.now()
                })
            )

            tick()
            const passStarted = Date.now()
            tick()
            if (resetOn === "on A") await on(a, () => titles.setChapterNumbers("t", { lastReadChapterNumber: 10 }))
            else {
                await on(b, () => titles.setChapterNumbers("t", { lastReadChapterNumber: 10 }))
                await sync(b)
                await sync(a)
            }
            tick()
            await on(a, () => titles.markCompletedFromAniList("t", 50, passStarted))
            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            expect(account.rows.get("t")).toMatchObject({ lastReadChapterNumber: 10 })
            for (const device of [a, b]) {
                expect(
                    device.manga.find(m => m.id === "t"),
                    device.name
                ).toMatchObject({ lastReadChapterNumber: 10 })
                await settled(device)
            }
        }
    )

    // A read the completion raises reaches the account and B without a link (no chapter of the total is stored
    // on A), and nothing is left to send.
    it.each(SEEDS)("a raised read reaches the other device (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(
            title("t", { lastReadChapterNumber: 40, lastReadChapterUrl: chapterUrl("t", 40), lastReadAt: Date.now() })
        )

        tick()
        await on(a, () => titles.markCompletedFromAniList("t", 50, Date.now() - 500_000))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ lastReadChapterNumber: 50, lastReadChapterUrl: null })
        for (const device of [a, b]) {
            const row = device.manga.find(m => m.id === "t")
            expect(row, device.name).toMatchObject({ lastReadChapterNumber: 50 })
            expect(row?.lastReadChapterUrl ?? null, device.name).toBeNull()
            await settled(device)
        }
    })
})

// --- the AniList pass ---------------------------------------------------------------------------------------

// One AniList pass on the loaded device, AniList answering `entry` for every title. `during` runs while AniList is
// asked about one.
async function aniListPass(
    directions: { push: boolean; pull: boolean },
    entry: Record<string, unknown>,
    during?: () => Promise<void>
) {
    aniList.getAniListConfig.mockResolvedValue({
        token: "t",
        autoSync: false,
        syncMembership: false,
        statusPush: directions.push,
        statusPull: directions.pull
    })
    aniList.setAniListConfig.mockResolvedValue({})
    aniList.getViewerListEntry.mockImplementation(async () => {
        tick()
        await during?.()
        tick()
        return entry
    })
    aniList.saveMediaStatus.mockReset()
    aniList.saveMediaStatus.mockResolvedValue(undefined)
    const realTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void) => {
        fn()
        return 0
    }) as never
    try {
        return await runAniListSync()
    } finally {
        globalThis.setTimeout = realTimeout
    }
}

const onAniList = (extra: Partial<LibraryManga> = {}) =>
    title("t", {
        anilistId: 7,
        lastReadChapterNumber: 9,
        lastReadChapterUrl: chapterUrl("t", 9),
        lastReadAt: Date.now() - 10_000_000,
        latestChapterNumber: 12,
        ...extra
    })

describe("a status the AniList pass writes, stamped with the pass's time", () => {
    // A pulls DROPPED stamped with the pass's start, older than the moment it is written and pushed. Invariant 7:
    // the account takes it over the older status it holds, and B follows.
    it.each(SEEDS)("an older pass-time stamp still reaches the account and B (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList({ readingStatus: "paused", readingStatusUpdatedAt: Date.now() }))
        tick()
        const passStarted = Date.now()
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor((passStarted - 500) / 1000) }
            )
        )
        expect(a.manga[0]).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // B set a status before A's pass began and synced it; A had not pulled it. The pass's stamp is newer and wins.
    it.each(SEEDS)("a status set on B before the pass loses to the pull (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList())
        tick()
        await on(b, () => titles.setReadingStatus("t", "paused"))
        await sync(b)
        tick()
        const passStarted = Date.now()
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(passStarted / 1000) - 1 }
            )
        )
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // A drop for a title found removed from the list is stamped with the pass's start and still goes out.
    it.each(SEEDS)("a drop at the pass's time reaches the account and B (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = await startWith(onAniList({ readingStatus: "paused", readingStatusUpdatedAt: Date.now() }))
        tick()
        const passStarted = Date.now()
        tick()
        tick()
        await on(a, () => titles.dropRemovedFromAniList("t", passStarted))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)

        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: passStarted })
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ readingStatus: "dropped" })
            await settled(device)
        }
    })

    // WEEB-78: A's pass starts (P), B pauses and syncs (after P), then the reader sets DROPPED on AniList (newest).
    // A's status pass reads DROPPED and stamps it with AniList's own, later time. Stamped P, it would lose to B's PAUSED
    // on the account, and B, with status push only, would push PAUSED over the reader's newest AniList change. One
    // representative seed.
    it("WEEB-78 an AniList change made after the pass started beats a push-only device's older status", async () => {
        account.pageSize = 2
        const [a, b] = await startWith(onAniList())
        tick()
        const passStarted = Date.now()
        vi.setSystemTime(passStarted + 5_000)
        await on(b, () => titles.setReadingStatus("t", "paused"))
        await on(b, () => runAccountSync())
        const droppedOnAniList = passStarted + 20_000
        vi.setSystemTime(passStarted)
        await on(a, () =>
            aniListPass(
                { push: false, pull: true },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(droppedOnAniList / 1000) },
                async () => {
                    vi.setSystemTime(passStarted + 30_000)
                }
            )
        )
        vi.setSystemTime(passStarted + 60_000)
        await sync(a)
        await sync(b)
        await converge(a, b)
        const onAccount = account.rows.get("t")?.["readingStatus"]
        await on(b, () =>
            aniListPass(
                { push: true, pull: false },
                { progress: 9, status: "DROPPED", updatedAt: Math.floor(droppedOnAniList / 1000) }
            )
        )
        expect({ onAccount, pushedByB: aniList.saveMediaStatus.mock.calls }).toEqual({
            onAccount: "dropped",
            pushedByB: []
        })
    })
})

// Both devices sync with one AniList account, each in parts that end anywhere: a busy or silent AniList, or a waiting
// update. Every device keeps its own place, its own token and what it knows of the list.
describe("AniList syncs that are cut off, on two devices of one AniList account", () => {
    const FINISHED = 50
    let server: FakeAniList
    let kept: Map<Device, { config: unknown; round: unknown }>
    const realSetTimeout = globalThis.setTimeout

    beforeEach(async () => {
        const real = await vi.importActual<typeof import("../anilist/anilist")>("../anilist/anilist")
        for (const name of Object.keys(aniList) as (keyof typeof aniList)[]) {
            aniList[name].mockReset().mockImplementation(real[name] as never)
        }
        server = new FakeAniList()
        kept = new Map()
        const other = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) =>
            String(input).startsWith("https://graphql.anilist.co") ? server.answer(init) : other(input, init)
        )
        vi.stubGlobal("setTimeout", (run: () => void) => {
            run()
            return 0
        })
    })
    afterEach(() => {
        vi.stubGlobal("setTimeout", realSetTimeout)
        for (const mock of Object.values(aniList)) mock.mockReset()
    })

    const link = (device: Device, switches: object) =>
        kept.set(device, {
            config: { token: device.name, autoSync: true, syncMembership: false, ...switches },
            round: undefined
        })

    // One part of a sync on `device`, ended by the first `requests` answers when that is given.
    async function part(
        device: Device,
        cut?: { requests: number; how: "busy" | "silent" | "update" },
        during?: () => Promise<void>,
        run: () => Promise<unknown> = runAniListSync
    ) {
        const held = kept.get(device) ?? {
            config: { token: device.name, autoSync: true, syncMembership: true, statusPush: true, statusPull: true },
            round: undefined
        }
        await on(device, async () => {
            await setProtected("anilistConfig", held.config)
            await setProtected("anilistRound", held.round)
            let answered = 0
            server.before = async () => {
                tick()
                if (answered === 1) await during?.()
                if (cut === undefined || answered++ < cut.requests) return
                if (cut.how === "update") abortAniListSync()
                else if (cut.how === "busy") return refused(429, "Too Many Requests.")
                else throw new TypeError("Failed to fetch")
            }
            await run()
            server.before = undefined
            const { round } = (await getProtected("anilistConfig")) as { round?: { waitUntil?: number } }
            // The alarm waits as long as AniList has to be left alone.
            if (round?.waitUntil) vi.setSystemTime(Math.max(Date.now(), round.waitUntil))
            kept.set(device, { config: await getProtected("anilistConfig"), round: await getProtected("anilistRound") })
        })
        return (kept.get(device)!.config as { round?: { done: number } }).round
    }
    // The rounds go on until each device has done every title once more.
    async function finish(device: Device) {
        for (let parts = 0; await part(device); parts++) expect(parts, "a round ends").toBeLessThan(5)
        await part(device)
    }

    const row = (id: string, anilistId: number, extra: Partial<LibraryManga> = {}) =>
        title(id, {
            anilistId,
            lastReadChapterNumber: 9,
            lastReadChapterUrl: chapterUrl(id, 9),
            lastReadAt: Date.now() - 10_000_000,
            latestChapterNumber: 60,
            ...extra
        })
    const library = () => [
        row("reads", 1),
        row("one-status", 2),
        row("two-statuses", 3),
        row("reset", 4, {
            status: "completed",
            latestChapterNumber: FINISHED,
            lastReadChapterNumber: FINISHED,
            lastReadChapterUrl: chapterUrl("reset", FINISHED)
        })
    ]

    // Invariants 1 and 7: the furthest chapter read, the status last set and a reset end on the account, on both
    // devices and on AniList, wherever the parts of a sync ended.
    it.each(cases(["edits between the parts", "a chapter read during a part"] as const))(
        "end the same everywhere ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.totals.set(4, FINISHED)
            for (const id of [1, 2, 3]) server.change(list, id, { progress: 9, status: "CURRENT" })
            server.change(list, 4, { progress: FINISHED, status: "COMPLETED" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const [a, b] = await startWith(...library())

            const cut = () => ({
                requests: Math.floor(random() * 14),
                how: (["busy", "silent", "update"] as const)[Math.floor(random() * 3)]!
            })
            const editor = (["A", "B", "AniList"] as const)[Math.floor(random() * 3)]!
            const onDevice = (name: "A" | "B") => (name === "A" ? a : b)
            const edits: Record<string, () => Promise<unknown>> = {
                "A reads": () => on(a, () => readHere("reads", 20)),
                "B reads": () => on(b, () => readHere("reads", 15)),
                "the one status": async () => {
                    if (editor === "AniList") server.change(list, 2, { status: "DROPPED" })
                    else await on(onDevice(editor), () => titles.setReadingStatus("one-status", "dropped"))
                },
                "A pauses": () => on(a, () => titles.setReadingStatus("two-statuses", "paused")),
                "B drops": () => on(b, () => titles.setReadingStatus("two-statuses", "dropped")),
                "a reset": () =>
                    on(random() < 0.5 ? a : b, () => titles.setChapterNumbers("reset", { lastReadChapterNumber: 10 }))
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (!step.endsWith("part")) await sync(step === "A" ? a : b)
                else {
                    const reads = timing === "a chapter read during a part" && step === "A part"
                    await part(step === "A part" ? a : b, cut(), reads ? () => readHere("reads", 25) : undefined)
                }
            }
            const furthest = Math.max(...[a, b].map(d => d.manga.find(m => m.id === "reads")!.lastReadChapterNumber!))

            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [a, b]) await finish(device)
            }
            await converge(a, b)

            const places = {
                account: [...account.rows].map(([id, row]) => ({ ...row, id }) as Partial<LibraryManga>),
                A: a.manga,
                B: b.manga
            }
            const status = list.get(3)!.status
            expect(["PAUSED", "DROPPED"]).toContain(status)
            for (const [place, rows] of Object.entries(places)) {
                const row = (id: string) => rows.find(m => m.id === id)!
                expect(row("reads").lastReadChapterNumber, place).toBe(furthest)
                expect(row("one-status").readingStatus, place).toBe("dropped")
                expect(row("two-statuses").readingStatus?.toUpperCase(), place).toBe(status)
                expect(row("reset").lastReadChapterNumber, place).toBe(10)
            }
            expect(furthest).toBeGreaterThanOrEqual(20)
            expect([...list].map(([id, e]) => [id, e.progress, e.status])).toEqual([
                [1, furthest, "CURRENT"],
                [2, 9, "DROPPED"],
                [3, 9, status],
                [4, FINISHED, "COMPLETED"]
            ])
            for (const device of [a, b]) await settled(device)
        }
    )

    // A status that B takes from AniList is no change the reader made there and then, so it does not bring back a title
    // that they removed on A before, which B had not heard of. It needs an account that dates every value.
    const found = {
        "is off the list": { switches: { syncMembership: true, statusPush: true, statusPull: true }, there: undefined },
        "has another status there": { switches: { statusPush: false, statusPull: true }, there: "DROPPED" }
    }
    it.each(cases(Object.keys(found) as (keyof typeof found)[]))(
        "a title removed on A stays removed when B then finds that it $timing (seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.rules = 2
            account.pageSize = 1 + Math.floor(random() * 3)
            const { switches, there } = found[timing]
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 5]) server.change(list, id, { progress: 9, status: "CURRENT" })
            if (there) server.change(list, 5, { status: there })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const [a, b] = await startWith(row("stays", 1), row("removed", 5))
            link(b, { ...switches, statusPull: there === undefined })
            await finish(b)
            await on(b, () => titles.setReadingStatus("removed", "paused"))
            await converge(a, b)
            tick()
            if (!there) list.delete(5)
            await on(a, () => removeHere("removed"))
            tick()
            link(b, { ...(kept.get(b)!.config as object), ...switches })
            await finish(b)
            expect(b.manga.find(({ id }) => id === "removed")).toMatchObject({ readingStatus: "dropped" })
            for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
            await converge(a, b)

            expect([...account.live().keys()]).toEqual(["stays"])
            for (const device of [a, b]) {
                expect(
                    device.manga.map(({ id }) => id),
                    device.name
                ).toEqual(["stays"])
                await settled(device)
            }
        }
    )

    // What the reader did last holds, on whichever side they did it: a title taken off the AniList list stays off it
    // and is dropped here, a hold taken back on one device stays taken back, and a drop made on B after a pause on
    // AniList is not lost to that pause, however late A hears of either.
    it.each(SEEDS)(
        "a removal on AniList, a hold taken back and a drop after a pause there last (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 5, 6, 7])
                server.change(list, id, { progress: 9, status: id === 6 ? "PAUSED" : "CURRENT" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const held = { readingStatus: "paused" as const, readingStatusUpdatedAt: Date.now() - 90_000_000 }
            const [a, b] = await startWith(
                row("stays", 1),
                row("taken-off", 5),
                row("taken-back", 6, held),
                row("paused-there", 7)
            )
            for (const device of [a, b]) await finish(device)

            const cut = () => ({
                requests: Math.floor(random() * 14),
                how: (["busy", "silent", "update"] as const)[Math.floor(random() * 3)]!
            })
            const pausedThenDropped = [
                async () => server.change(list, 7, { status: "PAUSED" }),
                () => on(b, () => titles.setReadingStatus("paused-there", "dropped"))
            ]
            const edits: Record<string, () => Promise<unknown>> = {
                "taken off": async () => list.delete(5),
                "taken back": () => on(random() < 0.5 ? a : b, () => titles.setReadingStatus("taken-back", undefined)),
                "paused there": () => pausedThenDropped.shift()!(),
                "then dropped": () => pausedThenDropped.shift()!()
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (step.endsWith("part")) await part(step === "A part" ? a : b, cut())
                else await sync(step === "A" ? a : b)
            }
            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [a, b]) await finish(device)
            }
            await converge(a, b)

            const wanted = {
                stays: undefined,
                "taken-off": "dropped",
                "taken-back": undefined,
                "paused-there": "dropped"
            }
            for (const device of [a, b]) {
                const statuses = device.manga.map(m => [m.id, m.readingStatus])
                expect(Object.fromEntries(statuses), device.name).toEqual(wanted)
                await settled(device)
            }
            expect([...list].map(([id, e]) => [id, e.status])).toEqual([
                [1, "CURRENT"],
                [6, "CURRENT"],
                [7, "DROPPED"]
            ])
        }
    )

    // Every number B sends stamps the entry as changed just now, and neither device may take that for a status the
    // reader chose there.
    it.each(cases(["A has both switches on", "A turns them on in between"] as const))(
        "what is read and set on a device that sends numbers only gets its status through the other one ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            account.pageSize = 1 + Math.floor(random() * 3)
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.totals.set(4, FINISHED)
            server.change(list, 1, { progress: 9, status: "CURRENT" })
            server.change(list, 2, { progress: 0, status: "PLANNING" })
            server.change(list, 3, { progress: 9, status: "CURRENT" })
            server.change(list, 4, { progress: FINISHED, status: "COMPLETED" })
            for (const entry of list.values()) entry.updatedAt -= 100_000
            const ended = { status: "completed", latestChapterNumber: FINISHED } as const
            const { lastReadChapterNumber: _number, lastReadAt: _at, ...planned } = row("begun", 2)
            const [a, b] = await startWith(
                row("read-to-the-end", 1, ended),
                planned as LibraryManga,
                row("paused", 3),
                row("read-again", 4, { ...ended, lastReadChapterNumber: FINISHED })
            )
            const both = { statusPush: true, statusPull: true }
            link(a, timing === "A has both switches on" ? both : {})
            link(b, {})

            const edits: Record<string, () => Promise<unknown>> = {
                "read to the end": () => on(b, () => readHere("read-to-the-end", FINISHED)),
                begun: () => on(b, () => readHere("begun", 3)),
                "read and paused": () =>
                    on(b, async () => {
                        await readHere("paused", 12)
                        tick()
                        await titles.setReadingStatus("paused", "paused")
                    }),
                "read again": async () => server.change(list, 4, { status: "REPEATING" }),
                "both switches": async () => {
                    const held = kept.get(a)!
                    kept.set(a, { ...held, config: { ...(held.config as object), ...both } })
                }
            }
            const syncs = ["A", "B", "A", "B", "A part", "B part", "A part", "B part", "A part", "B part"]
            const cut = () => ({ requests: Math.floor(random() * 14), how: "update" as const })
            for (const step of shuffle([...Object.keys(edits), ...syncs], random)) {
                tick()
                if (edits[step]) await edits[step]()
                else if (step.endsWith("part")) await part(step === "A part" ? a : b, cut())
                else await sync(step === "A" ? a : b)
            }
            for (let round = 0; round < 2; round++) {
                await converge(a, b)
                for (const device of [b, a]) await finish(device)
            }
            await converge(a, b)

            expect([...list].map(([id, e]) => [id, e.progress, e.status])).toEqual([
                [1, FINISHED, "COMPLETED"],
                [2, 3, "CURRENT"],
                [3, 12, "PAUSED"],
                [4, FINISHED, "REPEATING"]
            ])
            for (const device of [a, b]) {
                const statuses = device.manga.filter(m => m.readingStatus).map(m => [m.id, m.readingStatus])
                expect(statuses, device.name).toEqual([["paused", "paused"]])
                await settled(device)
            }
        }
    )

    it("a pause set on B lasts, although A sends an earlier chapter to AniList before it heard of the pause", async () => {
        const list = server.account("A", "reader")
        server.account("B", "reader")
        server.change(list, 7, { progress: 9, status: "CURRENT" })
        const [a, b] = await startWith(row("t", 7))
        for (const device of [a, b]) link(device, { statusPush: true, statusPull: true })
        for (const device of [a, b]) await finish(device)

        await on(a, () => readHere("t", 20))
        tick()
        await on(b, () => titles.setReadingStatus("t", "paused"))
        tick()
        await finish(a)
        expect(list.get(7)?.progress).toBe(20)
        await converge(a, b)
        for (const device of [a, b]) await finish(device)
        await converge(a, b)
        expect([...a.manga, ...b.manga].map(m => m.readingStatus)).toEqual(["paused", "paused"])
        expect(list.get(7)).toMatchObject({ progress: 20, status: "PAUSED" })
    })

    describe("an automatic sync on a device that was off while the reader changed a status on the other one", () => {
        const HOUR = 3_600_000
        const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
        // What a browser that forgets its alarms does in its first hours: it sets them, and they go off in turn.
        const startBrowser = async () => {
            await fakeBrowser.alarms.clearAll()
            const made = new Map<string, number>()
            const create = vi
                .spyOn(fakeBrowser.alarms, "create")
                .mockImplementation(
                    (async (
                        name: string,
                        { delayInMinutes, periodInMinutes }: { delayInMinutes?: number; periodInMinutes: number }
                    ) => void made.set(name, delayInMinutes ?? periodInMinutes)) as never
                )
            await configureAccountAlarm()
            await configureAniListAlarm()
            expect([...made.keys()].sort()).toEqual(["account-sync", anilistAlarmName].sort())
            const started = Date.now()
            for (const [name, minutes] of [...made].sort(([, x], [, y]) => x - y)) {
                vi.setSystemTime(Math.max(Date.now(), started + minutes * 60_000))
                if (name === anilistAlarmName) await runDueAniListSync()
                else await runAccountSync()
            }
            create.mockRestore()
        }
        // Both devices and AniList have title "t" as `was`. In the evening B is closed, and A makes it `now`.
        async function evening(was: "paused" | "dropped", now: "paused" | "dropped", halfway: boolean) {
            const list = server.account("A", "reader")
            server.account("B", "reader")
            for (const id of [1, 2, 7]) server.change(list, id, { progress: 9, status: "CURRENT" })
            const [a, b] = await startWith(
                row("one", 1),
                row("two", 2),
                row("t", 7, { lastReadAt: Date.now() - 20_000_000 })
            )
            link(a, { statusPush: true, statusPull: true })
            link(b, { statusPush: true })
            await on(b, () => titles.setReadingStatus("t", was))
            await converge(a, b)
            for (const device of [b, a]) await finish(device)
            await converge(a, b)
            expect(list.get(7)?.status).toBe(was.toUpperCase())

            later(4 * HOUR)
            if (halfway) expect(await part(b, { requests: 1, how: "update" })).toMatchObject({ total: 3 })
            later(HOUR)
            await on(a, () => titles.setReadingStatus("t", now))
            await sync(a)
            await finish(a)
            expect(list.get(7)?.status).toBe(now.toUpperCase())
            later(10 * HOUR)
            return { a, b, list }
        }

        const CHANGES = [
            ["paused", "dropped"],
            ["dropped", "paused"]
        ] as const
        it.each(CHANGES.flatMap(([was, now]) => [false, true].map(halfway => ({ was, now, halfway }))))(
            "$was made $now is not sent back (a sync was halfway: $halfway)",
            async ({ was, now, halfway }) => {
                const { a, b, list } = await evening(was, now, halfway)
                await part(b, undefined, undefined, startBrowser)
                expect(list.get(7)?.status, "after the start").toBe(now.toUpperCase())

                await converge(a, b)
                for (const device of [a, b]) await finish(device)
                await converge(a, b)
                expect(list.get(7)?.status).toBe(now.toUpperCase())
                for (const device of [a, b]) {
                    expect(device.manga.find(m => m.id === "t")?.readingStatus, device.name).toBe(now)
                    await settled(device)
                }
            }
        )

        it("waits for the account sync that already runs, as when both alarms go off at once", async () => {
            const { b, list } = await evening("paused", "dropped", false)
            const answers = fetchMock.getMockImplementation()!
            fetchMock.mockImplementation(async (input, init) => {
                const isSlow = !String(input).startsWith("https://graphql.anilist.co")
                for (let i = 0; isSlow && i < 300; i++) await new Promise(resolve => setImmediate(resolve))
                return answers(input, init)
            })
            await part(b, undefined, undefined, () => Promise.all([runAccountSync(), runDueAniListSync()]))
            expect(list.get(7)?.status).toBe("DROPPED")
        })

        it.each(["is down", "never answers"])("syncs all the same when the account server %s", async how => {
            const { b } = await evening("paused", "dropped", false)
            const before = server.requests.length
            const answers = fetchMock.getMockImplementation()!
            let giveUp = () => {}
            const silence = new Promise<never>((_, reject) => (giveUp = () => reject(new TypeError("Failed to fetch"))))
            silence.catch(() => {})
            fetchMock.mockImplementation(async (input, init) => {
                if (String(input).startsWith("https://graphql.anilist.co")) return answers(input, init)
                return how === "is down" ? json({ error: "bad gateway" }, 502) : silence
            })
            const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
                const controller = new AbortController()
                setImmediate(() => controller.abort())
                return controller.signal
            })
            await part(b, undefined, undefined, async () => {
                await runDueAniListSync()
                timeout.mockRestore()
                giveUp()
                await hearOtherDevices()
            })
            expect(server.requests.length).toBeGreaterThan(before)
            const { round, lastSyncAt } = kept.get(b)!.config as { round?: unknown; lastSyncAt: number }
            expect(round).toBeUndefined()
            expect(lastSyncAt).toBeGreaterThan(Date.now() - HOUR)
        })
    })

    // Both browsers are open, and every three hours A syncs with AniList some minutes before B does, and before either
    // tells the account. A device that takes over what AniList still has stamps it later than the reader set the status
    // that B is about to send, and B must not send that back as if it were new.
    describe("a status comes to rest, on both devices and on AniList", () => {
        const MINUTE = 60_000
        const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE)
        const BOTH = { statusPush: true, statusPull: true }
        const PUSH = { statusPush: true }
        const PULL = { statusPull: true }
        type Status = LibraryManga["readingStatus"]
        const thereAs = (status: Status) => status?.toUpperCase() ?? "CURRENT"

        // 0.35.3 with statuses going both ways, for the title "t". It goes by the time of the whole entry, which the
        // number it sends first moves, and stamps what it takes over with the start of its sync.
        const oldVersionSync = (device: Device) =>
            on(device, async () => {
                const list = server.account(device.name)
                const startedAt = Date.now()
                const { lastReadChapterNumber = 0, lastReadAt = 0, ...manga } = (await db.manga.get("t"))!
                if (lastReadChapterNumber > list.get(7)!.progress) {
                    tick()
                    server.change(list, 7, { progress: lastReadChapterNumber })
                }
                const { status, updatedAt } = list.get(7)!
                const decision = resolveStatusSync({
                    local: {
                        kind: manga.readingStatus ?? "reading",
                        ts: manga.readingStatusUpdatedAt ?? lastReadAt,
                        explicit: manga.readingStatus !== undefined
                    },
                    remote: { status, ts: updatedAt * 1000 },
                    push: true,
                    pull: true
                })
                if (decision.action === "push") server.change(list, 7, { status: decision.status })
                if (decision.action !== "pullLocal") return
                const { readingStatus } = aniListStatusToLocal(decision.status)
                await titles.setReadingStatus("t", readingStatus ?? undefined, startedAt)
            })

        const syncing = (switches: object) => (device: Device) => {
            if (!kept.has(device)) link(device, switches)
            return part(device, undefined, undefined, runDueAniListSync)
        }
        type AniListSync = (device: Device) => Promise<unknown>

        async function open(was: Status, ...more: LibraryManga[]) {
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.change(list, 7, { progress: 9, status: thereAs(was) })
            list.get(7)!.updatedAt -= 100_000
            const held = was ? { readingStatus: was, readingStatusUpdatedAt: Date.now() - 100_000_000 } : {}
            const [a, b] = await startWith(row("t", 7, { lastReadAt: Date.now() - 200_000_000, ...held }), ...more)
            const state = () => [...[a, b].map(d => d.manga[0]!.readingStatus), list.get(7)!.status]
            // Three hours, as the alarms of both go.
            const threeHours = async (syncA: AniListSync, syncB: AniListSync) => {
                await syncA(a)
                later(5)
                await syncB(b)
                later(5)
                await converge(a, b)
                later(170)
                return state()
            }
            return { a, b, list, state, threeHours }
        }

        const CHANGES: [was: Status, now: Status][] = [
            [undefined, "paused"],
            [undefined, "dropped"],
            ["paused", "dropped"],
            ["dropped", "paused"],
            ["paused", undefined],
            ["dropped", undefined],
            ["planning", "paused"]
        ]
        const PAIRS: [how: string, a: AniListSync, b: AniListSync][] = [
            ["A only takes statuses over, B only sends", syncing(PULL), syncing(PUSH)],
            ["A only takes statuses over, B does both", syncing(PULL), syncing(BOTH)],
            ["A still has 0.35.3, B only sends", oldVersionSync, syncing(PUSH)],
            ["A still has 0.35.3, B does both", oldVersionSync, syncing(BOTH)]
        ]
        const cases = PAIRS.flatMap(([how, syncA, syncB]) =>
            CHANGES.map(([was, now]) => ({
                what: `${was ?? "reading"} made ${now ?? "reading"}, ${how}`,
                syncA,
                syncB,
                was,
                now
            }))
        )
        it.each(cases)("set once: $what", async ({ syncA, syncB, was, now }) => {
            const { a, b, threeHours } = await open(was)
            // Both know what was there before.
            for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
            await on(a, () => readHere("t", 20))
            later(1)
            await on(b, () => titles.setReadingStatus("t", now))
            await converge(a, b)
            later(30)

            await threeHours(syncA, syncB)
            const saved = server.saved.length
            for (let i = 0; i < 6; i++) {
                expect(await threeHours(syncA, syncB), `${(i + 2) * 3} hours after`).toEqual([now, now, thereAs(now)])
            }
            expect(server.saved.length, "nothing more is sent").toBe(saved)
        })

        it("set on both devices before either heard of the other: the last one, dropped, stays", async () => {
            const { a, b, threeHours } = await open(undefined)
            const sync = syncing(BOTH)
            for (let i = 0; i < 2; i++) await threeHours(sync, sync)
            await on(b, () => titles.setReadingStatus("t", "paused"))
            later(40)
            await on(a, () => titles.setReadingStatus("t", "dropped"))
            later(80)
            await sync(b)
            await converge(a, b)
            later(60)
            for (let i = 0; i < 3; i++) await threeHours(sync, sync)
            for (let i = 0; i < 3; i++) {
                expect(await threeHours(sync, sync)).toEqual(["dropped", "dropped", "DROPPED"])
            }
        })

        it.each(["paused", "dropped"] as const)(
            "%s here, then changed on AniList: B, which only sends, takes it back only until it hears of that",
            async was => {
                const now = was === "paused" ? "dropped" : "paused"
                const { a, b, list, threeHours } = await open(undefined)
                for (let i = 0; i < 2; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                await on(b, () => titles.setReadingStatus("t", was))
                for (let i = 0; i < 2; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                server.change(list, 7, { status: thereAs(now) })
                later(60)

                await syncing(BOTH)(a)
                await syncing(PUSH)(b)
                expect([a.manga[0]!.readingStatus, list.get(7)!.status]).toEqual([now, thereAs(was)])
                await converge(a, b)
                later(170)
                for (let i = 0; i < 3; i++) await threeHours(syncing(BOTH), syncing(PUSH))
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncing(BOTH), syncing(PUSH))).toEqual([now, now, thereAs(now)])
                }
            }
        )

        // A has no AniList, so what it took back is the reader's. B cannot tell, but a chapter read after that can.
        it("a pause taken back on A just before B sent it goes from AniList with the next chapter read", async () => {
            const { a, b, state, list, threeHours } = await open(undefined)
            const none = async () => {}
            await threeHours(none, syncing(BOTH))
            await on(b, () => titles.setReadingStatus("t", "paused"))
            await converge(a, b)
            later(60)
            await on(a, () => titles.setReadingStatus("t", undefined))
            later(5)
            await threeHours(none, syncing(BOTH))
            expect(await threeHours(none, syncing(BOTH))).toEqual([undefined, undefined, "PAUSED"])

            await on(a, () => readHere("t", 10))
            await converge(a, b)
            await threeHours(none, syncing(BOTH))
            expect(state()).toEqual([undefined, undefined, "CURRENT"])
            expect(list.get(7)?.progress).toBe(10)
        })

        const SHUFFLED: [how: string, a: AniListSync, b: AniListSync][] = [
            ...PAIRS,
            ["both do both", syncing(BOTH), syncing(BOTH)],
            ["A does both, B only sends", syncing(BOTH), syncing(PUSH)]
        ]
        it.each(SHUFFLED.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "whatever was set, wherever, and in whatever order all synced ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                account.pageSize = 1 + Math.floor(random() * 3)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, threeHours } = await open(pick([undefined, "paused", "dropped"] as const))
                await threeHours(syncA, syncB)

                const set = (status: Status) => () => on(pick([a, b]), () => titles.setReadingStatus("t", status))
                const edits = [
                    set("paused"),
                    set("dropped"),
                    set(undefined),
                    () => on(pick([a, b]), () => readHere("t", 20))
                ]
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                for (const step of shuffle([...edits, ...syncs, ...syncs, ...syncs], random)) {
                    later(1 + Math.floor(random() * 60))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)

                const rest = await threeHours(syncA, syncB)
                const saved = server.saved.length
                expect(new Set(rest.map(it => it?.toUpperCase() ?? "CURRENT")).size, `${rest}`).toBe(1)
                for (let i = 0; i < 3; i++) expect(await threeHours(syncA, syncB)).toEqual(rest)
                expect(server.saved.length).toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        // Set and sent on one device, and set back on the AniList site before the other one looks there again: that one
        // sees Reading, as it did the last time, but hears from the account of the pause in between.
        const HOLDS = (["paused", "dropped"] as const).flatMap(hold =>
            ["looked", "sent a chapter", "sent Reading"].map(before => ({ hold, before }))
        )
        it.each(HOLDS)("$hold on A, sent, and set back on AniList: it stays, B $before before", async cases => {
            const { hold, before } = cases
            const { a, b, list, threeHours } = await open(before === "sent Reading" ? "paused" : undefined)
            const sync = syncing(BOTH)
            for (let i = 0; i < 2; i++) await threeHours(sync, sync)
            if (before === "sent a chapter") await on(b, () => readHere("t", 20))
            if (before === "sent Reading") await on(b, () => titles.setReadingStatus("t", undefined))
            await sync(b)
            await converge(a, b)
            later(60)

            await on(a, () => titles.setReadingStatus("t", hold))
            await sync(a)
            await converge(a, b)
            expect(list.get(7)?.status).toBe(thereAs(hold))
            later(60)
            server.change(list, 7, { status: "CURRENT" })
            const saved = server.saved.length
            later(60)

            await sync(b)
            expect(list.get(7)?.status, "after the sync of B").toBe("CURRENT")
            for (let i = 0; i < 3; i++) {
                expect(await threeHours(sync, sync)).toEqual([undefined, undefined, "CURRENT"])
            }
            expect(server.saved.length, "nothing is sent").toBe(saved)
            for (const device of [a, b]) await settled(device)
        })

        it.each(["paused", "dropped"] as const)(
            "%s on A and not sent yet, then a score given on AniList: it goes there all the same",
            async hold => {
                const { a, b, list, threeHours } = await open(undefined)
                const sync = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(sync, sync)
                await on(a, () => titles.setReadingStatus("t", hold))
                await converge(a, b)
                later(60)
                server.change(list, 7, { score: 8 })
                later(60)
                for (let i = 0; i < 3; i++) expect(await threeHours(sync, sync)).toEqual([hold, hold, thereAs(hold)])
            }
        )

        it.each(SEEDS)(
            "set here and sent, then set on AniList: that stays, in whatever order all sync after it (seed %i)",
            async seed => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, list, threeHours } = await open(undefined)
                const toAniList = syncing(BOTH)
                const all = [() => sync(a), () => sync(b), () => toAniList(a), () => toAniList(b)]
                await threeHours(toAniList, toAniList)
                for (let round = 0; round < 10; round++) {
                    const [here, there] = shuffle([undefined, "paused", "dropped"] as const, random)
                    const device = pick([a, b])
                    await on(device, () => titles.setReadingStatus("t", here))
                    later(20)
                    await toAniList(device)
                    for (const step of shuffle([() => sync(a), () => sync(b)], random).slice(0, pick([0, 1, 2]))) {
                        await step()
                    }
                    later(60)
                    server.change(list, 7, { status: thereAs(there) })
                    for (const step of shuffle(all, random)) {
                        later(1 + Math.floor(random() * 30))
                        await step()
                    }
                    for (let i = 0; i < 2; i++) await threeHours(toAniList, toAniList)
                    expect(await threeHours(toAniList, toAniList), `round ${round}: ${here}, then ${there}`).toEqual([
                        there,
                        there,
                        thereAs(there)
                    ])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        // What another device sends to AniList is as old as the reader's change, not as the sending of it.
        const OTHERS: [how: string, sync: AniListSync][] = [
            ["does both", syncing(BOTH)],
            ["only sends", syncing(PUSH)],
            ["still has 0.35.3", oldVersionSync]
        ]
        it.each(OTHERS.flatMap(([how, syncA]) => (["paused", "dropped"] as const).map(put => ({ how, syncA, put }))))(
            "$put by mistake on B and taken back, but A, which $how, sends it in between: it is not $put",
            async ({ syncA, put }) => {
                const { a, b, list, threeHours } = await open(undefined)
                const syncB = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                await on(b, () => titles.setReadingStatus("t", put))
                await sync(b)
                later(5)
                await on(b, () => titles.setReadingStatus("t", undefined))
                later(5)
                await sync(a)
                await syncA(a)
                expect(list.get(7)?.status).toBe(thereAs(put))
                later(15)
                await sync(b)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncA, syncB)).toEqual([undefined, undefined, "CURRENT"])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        // 0.35.3 never sends that a pause was taken back.
        it.each(OTHERS.slice(0, 2))(
            "paused on A, which was offline, after B took its own pause back, and B %s: the pause stays",
            async (_, syncB) => {
                const { a, b, list, threeHours } = await open(undefined)
                const syncA = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(syncA, syncB)
                await on(b, () => titles.setReadingStatus("t", "paused"))
                await sync(b)
                later(120)
                await syncB(b)
                expect(list.get(7)?.status).toBe("PAUSED")
                later(60)
                await on(b, () => titles.setReadingStatus("t", undefined))
                await sync(b)
                later(60)
                await on(a, () => titles.setReadingStatus("t", "paused"))
                later(150)
                await syncB(b)
                expect(list.get(7)?.status).toBe("CURRENT")
                later(60)
                await sync(a)
                await syncA(a)
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(syncA, syncB)).toEqual(["paused", "paused", "PAUSED"])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        it.each(["paused", "dropped"] as const)(
            "%s and taken back here, and set on AniList once every device knew: it stays",
            async put => {
                const { a, b, list, threeHours } = await open(undefined)
                const toAniList = syncing(BOTH)
                for (let i = 0; i < 2; i++) await threeHours(toAniList, toAniList)
                await on(b, () => titles.setReadingStatus("t", put))
                await converge(a, b)
                later(5)
                await on(b, () => titles.setReadingStatus("t", undefined))
                await converge(a, b)
                later(60)
                server.change(list, 7, { status: thereAs(put) })
                later(60)
                for (const [first, second] of [
                    [b, a],
                    [a, b]
                ] as const) {
                    await toAniList(first)
                    await toAniList(second)
                }
                for (let i = 0; i < 3; i++) {
                    expect(await threeHours(toAniList, toAniList)).toEqual([put, put, thereAs(put)])
                }
                for (const device of [a, b]) await settled(device)
            }
        )

        // The same series from two sites, not merged: two titles on each device, one entry on AniList.
        const TWICE: [how: string, a: AniListSync, b: AniListSync][] = [
            ["both only send", syncing(PUSH), syncing(PUSH)],
            ["A only takes statuses over, B only sends", syncing(PULL), syncing(PUSH)],
            ["A does both, B only sends", syncing(BOTH), syncing(PUSH)],
            ["both do both", syncing(BOTH), syncing(BOTH)]
        ]
        it.each(TWICE.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "a series that is here twice, whatever was set on either copy and either device ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const other = row("u", 7, { sourceId: "other", lastReadAt: Date.now() - 200_000_000 })
                const { a, b, list, threeHours } = await open(undefined, other)
                await threeHours(syncA, syncB)

                const set = (status: Status) => () =>
                    on(pick([a, b]), () => titles.setReadingStatus(pick(["t", "u"]), status))
                const edits = [
                    set("paused"),
                    set("dropped"),
                    set(undefined),
                    () => on(pick([a, b]), () => readHere(pick(["t", "u"]), 20))
                ]
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                for (const step of shuffle([...edits, ...syncs, ...syncs, ...syncs], random)) {
                    later(1 + Math.floor(random() * 60))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)

                const statuses = () =>
                    [a, b].map(d => ["t", "u"].map(id => d.manga.find(m => m.id === id)!.readingStatus))
                const [rest, there, saved] = [statuses(), list.get(7)!.status, server.saved.length]
                expect(rest[0]).toEqual(rest[1])
                for (let i = 0; i < 3; i++) {
                    await threeHours(syncA, syncB)
                    expect([statuses(), list.get(7)!.status]).toEqual([rest, there])
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        const setOn = (device: Device, id: string, status: Status) =>
            on(device, () => titles.setReadingStatus(id, status))
        const HOLD_AGAIN: [what: string, act: (device: Device) => Promise<unknown>][] = [
            ["taken off pause", device => setOn(device, "u", undefined)],
            ["read on", device => on(device, () => readHere("u", 10))]
        ]
        it.each(HOLD_AGAIN)(
            "both only send, one copy dropped, the other %s and paused again before the account hears: it is paused",
            async (_, act) => {
                const put = { readingStatus: "paused", readingStatusUpdatedAt: Date.now() - 150_000_000 } as const
                const other = row("u", 7, { sourceId: "other", lastReadAt: Date.now() - 200_000_000, ...put })
                const { a, b, list, threeHours } = await open("dropped", other)
                const send = syncing(PUSH)
                for (let i = 0; i < 2; i++) await threeHours(send, send)
                expect(list.get(7)?.status).toBe("DROPPED")
                await act(a)
                later(1)
                await setOn(a, "u", "paused")
                for (let i = 0; i < 2; i++) await threeHours(send, send)
                const saved = server.saved.length
                for (let i = 0; i < 3; i++) {
                    await threeHours(send, send)
                    expect(list.get(7)?.status).toBe("PAUSED")
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )

        const unreadCopy = () => {
            const { lastReadChapterNumber: _n, lastReadChapterUrl: _u, lastReadAt: _at, ...rest } = row("u", 7)
            return { ...rest, sourceId: "other" } as LibraryManga
        }
        it.each(
            (["paused", "dropped"] as const).flatMap(put =>
                (["planning", undefined] as const).map(then => ({ put, then, now: then ?? "no status" }))
            )
        )("both only send, a copy never read is $put and then set to $now: AniList is on Reading", async cases => {
            const { put, then } = cases
            const { a, b, list, threeHours } = await open(undefined, unreadCopy())
            const send = syncing(PUSH)
            await threeHours(send, send)
            await setOn(a, "u", put)
            for (let i = 0; i < 2; i++) await threeHours(send, send)
            expect(list.get(7)?.status).toBe(thereAs(put))
            await setOn(b, "u", then)
            for (let i = 0; i < 2; i++) await threeHours(send, send)
            const saved = server.saved.length
            for (let i = 0; i < 3; i++) {
                await threeHours(send, send)
                expect(list.get(7)?.status).toBe("CURRENT")
            }
            expect(server.saved.length, "nothing more is sent").toBe(saved)
            for (const device of [a, b]) await settled(device)
        })

        // Statuses set, taken back and set again within minutes, plans too, on a series with a copy never read.
        it.each(TWICE.flatMap(([how, syncA, syncB]) => SEEDS.map(seed => ({ how, syncA, syncB, seed }))))(
            "changes of mind on either copy and either device come to rest ($how, seed $seed)",
            async ({ syncA, syncB, seed }) => {
                const random = rng(seed)
                const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!
                const { a, b, list, threeHours } = await open(undefined, unreadCopy())
                await threeHours(syncA, syncB)
                const change = async () => {
                    const [device, id] = [pick([a, b]), pick(["t", "u"])]
                    for (let i = pick([1, 2, 3]); i > 0; i--) {
                        await setOn(device, id, pick(["paused", "dropped", "planning", undefined] as const))
                        later(1)
                    }
                }
                const syncs = [() => sync(a), () => sync(b), () => syncA(a), () => syncB(b)]
                const steps = [change, change, change, change, ...syncs, ...syncs, ...syncs]
                for (const step of shuffle(steps, random)) {
                    later(1 + Math.floor(random() * 90))
                    await step()
                }
                for (let i = 0; i < 5; i++) await threeHours(syncA, syncB)
                const statuses = () =>
                    [a, b].map(d => ["t", "u"].map(id => d.manga.find(m => m.id === id)!.readingStatus))
                const [rest, there, saved] = [statuses(), list.get(7)!.status, server.saved.length]
                expect(rest[0]).toEqual(rest[1])
                for (let i = 0; i < 3; i++) {
                    await threeHours(syncA, syncB)
                    expect([statuses(), list.get(7)!.status]).toEqual([rest, there])
                }
                expect(server.saved.length, "nothing more is sent").toBe(saved)
                for (const device of [a, b]) await settled(device)
            }
        )
    })

    it("an AniList that is down for hours is no reason to ask the account server at every try", async () => {
        server.account("A", "reader")
        const [a] = await startWith(row("t", 7))
        link(a, { statusPush: true, statusPull: true })
        const asked = () =>
            fetchMock.mock.calls.filter(([url, init]) => String(url).includes("/api/sync/v2") && !init?.body).length
        vi.setSystemTime(Date.now() + 4 * 3_600_000)
        const before = asked()
        const end = Date.now() + 10 * 3_600_000
        let tries = 0
        for (; Date.now() < end; tries++) await part(a, { requests: 0, how: "silent" }, undefined, runDueAniListSync)
        expect(tries).toBeGreaterThan(50)
        // No more often than the account's own alarm does.
        expect(asked() - before).toBeLessThanOrEqual(20)
    })

    // B still knows the title's entry from its last sync, and is the first to find it gone.
    describe("an entry that is gone from AniList, but not because the reader took the title off", () => {
        async function known(id = "t") {
            const list = server.account("A", "reader")
            server.account("B", "reader")
            server.otherNames.set(7, "Title t")
            for (const media of [1, 7]) server.change(list, media, { progress: 9, status: "CURRENT" })
            const [a, b] = await startWith(row("one", 1), row(id, 7, { title: "Title t" }))
            for (const device of [a, b]) link(device, { syncMembership: true })
            for (const device of [a, b]) await finish(device)
            await converge(a, b)
            vi.setSystemTime(Date.now() + 3_600_000)
            return { a, b, list }
        }
        const statuses = (...devices: Device[]) => devices.map(d => d.manga.map(m => [m.id, m.readingStatus]))

        it("removed on A and added again there from another site: B does not mark it dropped", async () => {
            const { a, b, list } = await known()
            await part(a, undefined, undefined, async () => {
                await removeHere("t")
                await vi.waitFor(() => expect(list.has(7)).toBe(false))
                await new Promise(resolve => setImmediate(resolve))
            })
            await on(a, () => db.manga.put(row("again", 7, { sourceId: "other", lastReadChapterNumber: 12 })))
            await converge(a, b)
            await finish(b)
            await converge(a, b)
            const all = [
                ["again", undefined],
                ["one", undefined]
            ]
            expect(statuses(a, b)).toEqual([all, all])
            expect(list.get(7)).toMatchObject({ progress: 12, status: "CURRENT" })
        })

        // Until the network was not asked for a while. An AniList entry goes some time after its title was removed.
        async function idle() {
            for (let turns = 0, asked = 0; turns < 1000; turns++) {
                if (fetchMock.mock.calls.length > asked) turns = 0
                asked = fetchMock.mock.calls.length
                await new Promise(resolve => setImmediate(resolve))
            }
        }
        // A step on a device and all it starts there.
        const step = (device: Device, run: () => Promise<unknown>, { aniListDown = false } = {}) =>
            part(device, aniListDown ? { requests: 0, how: "silent" } : undefined, undefined, async () => {
                await run()
                await idle()
            })
        // The app's own Add, which does not know the title's AniList id, and a chapter read there.
        async function addHere(site: string) {
            tick()
            const mangaUrl = `https://${site}.example/manga/t`
            const request = { type: "library:add", sourceId: site, sourceMangaId: "t", mangaUrl, title: "Title t" }
            await libraryHandlers["library:add"]!(request as never, ctx)
            await readHere(`${site}:manga:t`, 12)
        }
        const gone = (a: Device, b: Device, list: Map<number, unknown>) => {
            const onlyOne = [["one", undefined]]
            expect(statuses(a, b)).toEqual([onlyOne, onlyOne])
            expect([...account.live().keys()]).toEqual(["one"])
            expect([...list.keys()]).toEqual([1])
        }

        it.each(["hears of it at once", "is down until B has synced with AniList"])(
            "removed on A while the account %s: it does not come back as dropped by B",
            async how => {
                const { a, b, list } = await known()
                const answers = fetchMock.getMockImplementation()!
                if (how.startsWith("is down")) {
                    fetchMock.mockImplementation(async (input, init) =>
                        String(input).includes("/api/sync") ? json({ error: "bad gateway" }, 502) : answers(input, init)
                    )
                }
                await step(a, () => removeHere("t"))
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, runAniListSync)
                fetchMock.mockImplementation(answers)
                for (const device of [b, a, b, a]) await step(device, runAccountSync)
                for (const device of [a, b]) await finish(device)
                for (const device of [a, b]) await step(device, runAccountSync)
                gone(a, b, list)
            }
        )

        it.each([
            ["asks the account, and does not drop it", false, []],
            ["cannot ask the account, and drops it only until it hears of that", true, [["t", "dropped"]]]
        ])("removed on A while a sync of B is halfway: B %s", async (_, down, dropped) => {
            const { a, b, list } = await known()
            const answers = fetchMock.getMockImplementation()!
            await part(b, { requests: 99, how: "silent" }, async () => {
                const at = Date.now()
                account.apply([{ clientId: "t", title: "t", normalizedTitle: "t", deleted: true, clientUpdatedAt: at }])
                list.delete(7)
                if (down) {
                    fetchMock.mockImplementation(async (input, init) =>
                        String(input).includes("/api/sync") ? json({ error: "bad gateway" }, 502) : answers(input, init)
                    )
                }
            })
            fetchMock.mockImplementation(answers)
            expect(statuses(b)).toEqual([[["one", undefined], ...dropped]])
            await converge(b, a)
            for (const device of [a, b]) await finish(device)
            await converge(a, b)
            gone(a, b, list)
        })

        // Invariant 3, for AniList too: both sides sync whenever their alarms go off, and the account can be out of
        // reach at any time.
        it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
            "removed on A: it is gone everywhere in the end, whoever syncs when (seed %i)",
            async seed => {
                const random = rng(seed)
                const { a, b, list } = await known()
                const answers = fetchMock.getMockImplementation()!
                let down = false
                fetchMock.mockImplementation(async (input, init) =>
                    down && String(input).includes("/api/sync")
                        ? json({ error: "bad gateway" }, 502)
                        : answers(input, init)
                )
                const steps: Record<string, () => Promise<unknown>> = {
                    "A removes it": () => step(a, () => removeHere("t")),
                    "the account goes down": async () => (down = true),
                    "the account is back": async () => (down = false),
                    "account sync of A": () => step(a, runAccountSync),
                    "account sync of B": () => step(b, runAccountSync),
                    "AniList sync of A": () => step(a, runAniListSync),
                    "AniList sync of B": () => step(b, runAniListSync),
                    "AniList sync of B by its alarm": () => step(b, runDueAniListSync)
                }
                const order = shuffle([...Object.keys(steps), "AniList sync of B", "account sync of B"], random)
                for (const name of order) {
                    vi.setSystemTime(Date.now() + 60_000 * (1 + Math.floor(random() * 90)))
                    await steps[name]!()
                }
                down = false
                for (let round = 0; round < 2; round++) {
                    for (const device of [b, a, b, a]) await step(device, runAccountSync)
                    for (const device of [a, b]) await finish(device)
                }
                for (const device of [a, b, a]) await step(device, runAccountSync)
                gone(a, b, list)
                for (const device of [a, b]) await settled(device)
            }
        )

        const there = (a: Device, b: Device, list: Map<number, unknown>, id: string) => {
            const both = ["one", id].sort()
            const reading = both.map(held => [held, undefined])
            expect(statuses(a, b)).toEqual([reading, reading])
            expect([...account.live().keys()].sort()).toEqual(both)
            expect(list.get(7)).toMatchObject({ progress: 12, status: "CURRENT" })
        }

        it("added again on B while its entry waits on A for AniList: it stays, also when A does not know yet", async () => {
            const { a, b, list } = await known()
            await step(a, () => removeHere("t"), { aniListDown: true })
            vi.setSystemTime(Date.now() + 300_000)
            await step(b, runAccountSync)
            await step(b, () => addHere("other"))
            await step(b, runAccountSync)
            await step(b, runAniListSync)
            vi.setSystemTime(Date.now() + 300_000)
            await step(a, runAniListSync)
            expect(list.has(7)).toBe(true)
            await finish(b)
            for (const device of [b, a, b, a]) await step(device, runAccountSync)
            there(a, b, list, "other:manga:t")
        })

        it("removed on A and added again there, which only the account knows: B asks it before it drops the title", async () => {
            const { a, b, list } = await known("demo:manga:t")
            await step(a, () => removeHere("demo:manga:t"))
            expect(list.has(7)).toBe(false)
            vi.setSystemTime(Date.now() + 300_000)
            await step(a, () => addHere("demo"), { aniListDown: true })
            await step(a, runAccountSync)
            vi.setSystemTime(Date.now() + 300_000)
            await step(b, runAniListSync)
            for (const device of [b, a, b, a]) await step(device, runAccountSync)
            for (const device of [b, a]) await finish(device)
            for (const device of [a, b, a]) await step(device, runAccountSync)
            there(a, b, list, "demo:manga:t")
        })

        it.each(["demo", "other"])(
            "removed on B and added again from %s while a sync of A is halfway: A does not mark it dropped",
            async site => {
                const { a, b, list } = await known("demo:manga:t")
                // A has the list, with the title on it, and got no further.
                expect(await part(a, { requests: 2, how: "busy" })).toMatchObject({ done: 0 })
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, () => removeHere("demo:manga:t"))
                expect(list.has(7)).toBe(false)
                vi.setSystemTime(Date.now() + 300_000)
                await step(b, () => addHere(site), { aniListDown: true })
                await step(b, runAccountSync)
                await step(a, runAccountSync)
                await finish(a)
                for (const device of [a, b, a]) await step(device, runAccountSync)
                await finish(b)
                for (const device of [b, a, b]) await step(device, runAccountSync)
                there(a, b, list, `${site}:manga:t`)
            }
        )

        // The account and AniList can be out of reach at any time, so the entry of the removed title can still wait to go
        // when the title is back, with or without another device having synced since.
        it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
            "removed on A and added again there: it is no dropped title in the end, whoever syncs when (seed %i)",
            async seed => {
                const random = rng(seed)
                const site = seed % 2 === 0 ? "demo" : "other"
                const { a, b, list } = await known("demo:manga:t")
                const answers = fetchMock.getMockImplementation()!
                let accountDown = false
                let aniListDown = random() < 0.5
                fetchMock.mockImplementation(async (input, init) =>
                    accountDown && String(input).includes("/api/sync")
                        ? json({ error: "bad gateway" }, 502)
                        : answers(input, init)
                )
                const act = (device: Device, run: () => Promise<unknown>) => () =>
                    step(device, run, { aniListDown: aniListDown && device === a })
                const changes = [act(a, () => removeHere("demo:manga:t")), act(a, () => addHere(site))]
                const change = () => changes.shift()!()
                const steps: Record<string, () => Promise<unknown>> = {
                    "A removes it": change,
                    "A adds it again": change,
                    "the account goes down": async () => (accountDown = true),
                    "the account is back": async () => (accountDown = false),
                    "A cannot reach AniList": async () => (aniListDown = true),
                    "A reaches AniList": async () => (aniListDown = false),
                    "account sync of A": act(a, runAccountSync),
                    "account sync of B": act(b, runAccountSync),
                    "AniList sync of A": act(a, runAniListSync),
                    "AniList sync of B": act(b, runAniListSync)
                }
                const order = shuffle([...Object.keys(steps), ...Object.keys(steps).slice(-4)], random)
                for (const name of order) {
                    vi.setSystemTime(Date.now() + 60_000 * (1 + Math.floor(random() * 90)))
                    await steps[name]!()
                }
                accountDown = aniListDown = false
                for (let round = 0; round < 2; round++) {
                    for (const device of [b, a, b, a]) await step(device, runAccountSync)
                    for (const device of shuffle([a, b], random)) await finish(device)
                }
                for (const device of [a, b, a]) await step(device, runAccountSync)
                there(a, b, list, `${site}:manga:t`)
                for (const device of [a, b]) await settled(device)
            }
        )

        it("marked dropped, and set back to Reading on A: B does not drop it again", async () => {
            const { a, b, list } = await known()
            list.delete(7)
            await finish(a)
            await converge(a, b)
            const dropped = [
                ["one", undefined],
                ["t", "dropped"]
            ]
            expect(statuses(a, b)).toEqual([dropped, dropped])

            vi.setSystemTime(Date.now() + 3_600_000)
            await on(a, () => titles.setReadingStatus("t", undefined))
            await converge(a, b)
            await finish(b)
            await converge(a, b)
            const back = [
                ["one", undefined],
                ["t", undefined]
            ]
            expect(statuses(a, b)).toEqual([back, back])
            expect(list.has(7)).toBe(true)
        })
    })
})

// "Open in StoryHoard" pressed on both devices before either has synced, or on one that has not pulled the
// title yet. Opening is not an edit: what the reader set on the other device stays (invariant 1), a removal and
// a later reopen both reach the account (3), and both devices end on one row each with nothing to send (7).
describe("a title opened from weeb.ltd on two devices", () => {
    const ID = "anilist:manga:555"
    const opens = (found: boolean) => async () => {
        tick()
        const best = { sourceId: "demo", sourceMangaId: "d", url: "https://demo.example/manga/d" }
        vi.mocked(resolveSource).mockResolvedValue(
            (found
                ? { matched: true, confidence: "high", best, candidates: [best] }
                : { matched: false, confidence: "none", candidates: [] }) as never
        )
        vi.mocked(listChaptersForSource).mockResolvedValue([
            { id: "demo:chapter:7", mangaId: ID, sourceId: "demo", title: "Ch 7", url: chapterUrl("d", 7), sortKey: 7 }
        ] as never)
        return importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: "Opened Title" }, ctx)
    }
    const only = (device: Device) => {
        expect(device.manga, device.name).toHaveLength(1)
        return device.manga[0]!
    }

    it.each(cases(["A found a source", "B found a source", "neither found one"] as const))(
        "opened on both before a sync ends as one title ($timing, seed $seed)",
        async ({ timing, seed }) => {
            const random = rng(seed)
            const [a, b] = [newDevice("A"), newDevice("B")]
            const steps = shuffle(["A opens", "B opens"], random)
            const syncs = shuffle(["A syncs", "B syncs"], random)
            const mixed = random() < 0.5 ? [...steps, ...syncs] : [steps[0]!, syncs[0]!, steps[1]!, syncs[1]!]
            for (const step of mixed) {
                const device = step.startsWith("A") ? a : b
                if (step.endsWith("syncs")) await sync(device)
                else await on(device, opens(timing.startsWith(device.name)))
            }
            await converge(a, b)
            expect([...account.live().keys()]).toEqual([ID])
            for (const device of [a, b]) {
                expect(only(device)).toMatchObject({ id: ID, readingStatus: "planning" })
                await settled(device)
            }
        }
    )

    it.each(SEEDS)("opened on A after B read and dropped it keeps what B set (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(b, opens(false))
        if (random() < 0.5) await sync(b)
        await on(b, async () => {
            await readHere(ID, 12)
            await libraryHandlers["library:status"]!(
                { type: "library:status", mangaId: ID, status: "dropped" } as never,
                ctx
            )
        })
        const openFirst = random() < 0.5
        if (openFirst) await on(a, opens(random() < 0.5))
        await sync(b)
        if (!openFirst) await on(a, opens(random() < 0.5))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ readingStatus: "dropped", lastReadChapterNumber: 12 })
            await settled(device)
        }
    })

    it.each(SEEDS)("removed on A and opened again there comes back fresh on both (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(a, opens(false))
        await on(a, () => readHere(ID, 12))
        await sync(a)
        await sync(b)
        await on(a, () => removeHere(ID))
        const removalSent = random() < 0.5
        if (removalSent) await sync(a)
        if (removalSent && random() < 0.5) await sync(b)
        await on(a, opens(false))
        for (const step of shuffle(["A", "B"], random)) await sync(step === "A" ? a : b)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ id: ID, readingStatus: "planning" })
            expect(only(device).lastReadChapterNumber, device.name).toBeUndefined()
            await settled(device)
        }
    })

    const setsStatus = (id: string, status: string | null) => () => {
        tick()
        return libraryHandlers["library:status"]!({ type: "library:status", mangaId: id, status } as never, ctx)
    }
    // What an AniList list import leaves for a title being read there: no status and no status time.
    const reading = (extra: Partial<LibraryManga> = {}) => {
        const {
            sourceMangaId: _id,
            mangaUrl: _url,
            ...row
        } = title(ID, {
            title: "Opened Title",
            normalizedTitle: "opened title",
            anilistId: 555,
            sourceId: "anilist.co",
            sourceUrl: "https://anilist.co/manga/555",
            manualTracking: true,
            lastReadChapterNumber: 12,
            lastReadAt: Date.now(),
            ...extra
        })
        return row
    }

    // B holds the title from a list import. The status it sets stays, whichever of the two came first and whichever
    // device reaches the account first.
    it.each(
        ["A opens it first", "B sets it first"].flatMap(order =>
            ["A syncs first", "B syncs first"].flatMap(sync =>
                ["dropped", "paused"].map(status => ({ order, sync, status }))
            )
        )
    )("$status set on B stays when A opens the title ($order, $sync)", async ({ order, sync: first, status }) => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [reading()]
        await sync(b)
        const steps = [() => on(a, opens(false)), () => on(b, setsStatus(ID, status))]
        for (const step of order === "A opens it first" ? steps : steps.reverse()) await step()
        await (first === "A syncs first" ? converge(a, b) : converge(b, a))
        expect(account.rows.get(ID)?.["readingStatus"]).toBe(status)
        for (const device of [a, b]) {
            expect(only(device).readingStatus, device.name).toBe(status)
            await settled(device)
        }
    })

    // A list or another app's file gives a status with no time. It is still the reader's, unlike the opened title's.
    it.each(["A syncs first", "B syncs first"])("a status B imported without a time stays (%s)", async first => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [reading({ readingStatus: "dropped" })]
        if (first === "B syncs first") await sync(b)
        await on(a, opens(false))
        await converge(a, b)
        for (const device of [a, b]) expect(only(device).readingStatus, device.name).toBe("dropped")
    })

    it.each(["opened first", "dropped first"])("merged with the copy dropped here, stays dropped (%s)", async order => {
        const a = newDevice("A")
        a.manga = [title("mine", { title: "Its Other Name", normalizedTitle: "its other name" })]
        const steps = [() => on(a, opens(false)), () => on(a, setsStatus("mine", "dropped"))]
        for (const step of order === "opened first" ? steps : steps.reverse()) await step()
        await on(a, async () => {
            tick()
            await libraryHandlers["library:merge"]!(
                { type: "library:merge", primaryId: ID, loserIds: ["mine"] } as never,
                ctx
            )
        })
        expect(only(a).readingStatus).toBe("dropped")
    })

    describe("and then AniList status sync", () => {
        const directions = { "push only": { push: true, pull: false }, "both ways": { push: true, pull: true } }
        const onList = (status: string) => ({
            status,
            updatedAt: 1_700_000_000,
            totalChapters: 40,
            seriesFinished: true
        })

        it.each(
            (Object.keys(directions) as Array<keyof typeof directions>).flatMap(way =>
                ["COMPLETED", "DROPPED", "PAUSED", "CURRENT", "REPEATING"].map(status => ({ way, status }))
            )
        )("$way: leaves $status on AniList", async ({ way, status }) => {
            const a = newDevice("A")
            await on(a, opens(false))
            await on(a, () => aniListPass(directions[way], onList(status)))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([])
        })

        it("leaves it also for a title removed and opened again, here and on the other device", async () => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, opens(false))
            await on(a, setsStatus(ID, "dropped"))
            await converge(a, b)
            await on(a, () => removeHere(ID))
            await on(a, opens(false))
            await converge(a, b)
            for (const device of [a, b]) {
                expect(only(device).readingStatus, device.name).toBe("planning")
                await on(device, () => aniListPass(directions["both ways"], onList("COMPLETED")))
                expect(aniList.saveMediaStatus.mock.calls, device.name).toEqual([])
            }
        })

        const plans = () => {
            tick()
            return libraryHandlers["library:quick-add"]!(
                { type: "library:quick-add", anilistId: 555, title: "Opened Title", mode: "planning" } as never,
                ctx
            )
        }
        const removedThen = async (again: () => Promise<unknown>, id = ID) => {
            const a = newDevice("A")
            a.manga = [title(id)]
            await sync(a)
            await on(a, () => removeHere(id))
            await on(a, again)
            await sync(a)
            expect(only(a)).toMatchObject({ id, readingStatus: "planning" })
            return a
        }

        it.each(Object.keys(directions) as Array<keyof typeof directions>)(
            "%s: a Plan to read chosen for a title removed before is the reader's",
            async way => {
                const a = await removedThen(plans)
                await on(a, () => aniListPass(directions[way], onList("DROPPED")))
                expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
                expect(only(a).readingStatus).toBe("planning")
            }
        )

        it.each(["merge", "relink"].flatMap(move => ["chosen", "default"].map(plan => ({ move, plan }))))(
            "a title moved onto an id removed before keeps its $plan Plan to read ($move)",
            async ({ move, plan }) => {
                const mine = async () => {
                    tick()
                    await db.manga.put(title("mine", { anilistId: 555, readingStatus: "planning" }))
                    if (plan === "chosen") await setsStatus("mine", "planning")()
                    tick()
                }
                const merges = async () => {
                    await opens(false)()
                    await mine()
                    await libraryHandlers["library:merge"]!(
                        { type: "library:merge", primaryId: ID, loserIds: ["mine"] } as never,
                        ctx
                    )
                }
                const relinks = async () => {
                    await mine()
                    await relinkHere("mine")
                }
                const a = await removedThen(
                    move === "merge" ? merges : relinks,
                    move === "merge" ? ID : "other:manga:n"
                )
                await on(a, () => aniListPass(directions["both ways"], onList("DROPPED")))
                expect(aniList.saveMediaStatus.mock.calls).toEqual(plan === "chosen" ? [["t", 555, "PLANNING"]] : [])
            }
        )

        it("still pushes a Plan to read the reader chose, and adds a title AniList does not list", async () => {
            const a = newDevice("A")
            await on(a, opens(false))
            await on(a, () => aniListPass(directions["push only"], {}))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
            await on(a, setsStatus(ID, "planning"))
            await on(a, () => aniListPass(directions["push only"], onList("CURRENT")))
            expect(aniList.saveMediaStatus.mock.calls).toEqual([["t", 555, "PLANNING"]])
        })
    })

    // Random walks over both devices. HUNT_SEEDS widens them for a review.
    const WALKS = Array.from({ length: Number(process.env["HUNT_SEEDS"] ?? 40) }, (_, i) => i + 1)

    it.each(WALKS)("any order of opens, edits, removals and syncs ends the same on both (seed %i)", async seed => {
        const random = rng(seed)
        account.pageSize = 1 + Math.floor(random() * 3)
        const [a, b] = [newDevice("A"), newDevice("B")]
        const trace: string[] = []
        for (let n = 0; n < 10; n++) {
            const device = random() < 0.5 ? a : b
            const acts: Array<[string, () => Promise<unknown>]> = [
                ["opens", opens(random() < 0.5)],
                ["reads", () => readHere(ID, 1 + Math.floor(random() * 30))],
                ["sets", setsStatus(ID, ["paused", "dropped", null][Math.floor(random() * 3)]!)],
                ["removes", () => removeHere(ID)],
                ["rates", () => rateHere(ID, 4)]
            ]
            const pick = Math.floor(random() * 6)
            const act = device.manga.length === 0 ? acts[0] : acts[pick]
            trace.push(`${device.name} ${act?.[0] ?? "syncs"}`)
            await (act ? on(device, act[1]) : sync(device))
        }
        // A removal and a re-add on both devices can take three syncs each to settle.
        await converge(a, b)
        await converge(a, b)
        expect([a.manga.length, b.manga.length], trace.join(", ")).toEqual([account.live().size, account.live().size])
        for (const field of ["readingStatus", "rating", "lastReadChapterNumber"] as const)
            expect(a.manga[0]?.[field], `${field}: ${trace.join(", ")}`).toEqual(b.manga[0]?.[field])
        for (const device of [a, b]) await settled(device)
    })

    it.each(WALKS)("without removals, the last status set and the furthest read stay (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = [newDevice("A"), newDevice("B")]
        if (random() < 0.5) {
            b.manga = [reading()]
            await sync(b)
        }
        let read = b.manga[0]?.lastReadChapterNumber
        let status: string | undefined
        const trace = [read === undefined ? "new" : "B has it"]
        for (let n = 0; n < 8; n++) {
            const device = random() < 0.5 ? a : b
            const pick = device.manga.length === 0 ? 0 : Math.floor(random() * 4)
            trace.push(`${device.name} ${["opens", "reads", "sets", "syncs"][pick]}`)
            if (pick === 0) await on(device, opens(random() < 0.5))
            else if (pick === 1) await on(device, () => readHere(ID, (read = (read ?? 0) + 1)))
            else if (pick === 2) await on(device, setsStatus(ID, (status = random() < 0.5 ? "paused" : "dropped")))
            else await sync(device)
        }
        await (random() < 0.5 ? converge(a, b) : converge(b, a))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device).lastReadChapterNumber, trace.join(", ")).toBe(read)
            if (status) expect(only(device).readingStatus, trace.join(", ")).toBe(status)
        }
    })

    it("rated and noted on B, then opened on A before A pulled it, keeps both", async () => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        await on(b, opens(false))
        await on(b, () => rateHere(ID, 4))
        await on(b, () => setMangaNote(ID, "from B"))
        await sync(b)
        await on(a, opens(false))
        await converge(a, b)
        expect(account.rows.get(ID)).toMatchObject({ rating: 4, notes: "from B" })
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 4, notes: "from B" })
            await settled(device)
        }
    })
})

// WEEB-80. The same title added on both devices, one before it has pulled the other's. A device that just added the
// title never set its empty fields, so they erase nothing (invariant 1); a field cleared after it held a value still
// clears everywhere; and both devices end the same with nothing left to send (7).
describe("a title added on a device that has not pulled it yet", () => {
    type Way = { id: string; add: () => Promise<unknown>; sets?: Record<string, unknown> }
    const listed = { id: "anilist:manga:555", name: "Added Title" }
    const series = { sourceMangaId: "d", mangaUrl: "https://demo.example/manga/d" }
    const WAYS: Record<string, Way> = {
        "the weeb.ltd button": {
            id: listed.id,
            add: () => {
                vi.mocked(resolveSource).mockResolvedValue({
                    matched: false,
                    confidence: "none",
                    candidates: []
                } as never)
                return importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: listed.name }, ctx)
            }
        },
        "Discover, plan to read": {
            id: listed.id,
            add: () =>
                libraryHandlers["library:quick-add"]!(
                    { type: "library:quick-add", anilistId: 555, title: listed.name, mode: "planning" } as never,
                    ctx
                ),
            // Chosen by the reader with the add, so the newer choice wins.
            sets: { readingStatus: "planning" }
        },
        "Discover, already read": {
            id: listed.id,
            add: () =>
                libraryHandlers["library:quick-add"]!(
                    { type: "library:quick-add", anilistId: 555, title: listed.name, mode: "read" } as never,
                    ctx
                ),
            sets: { status: "completed" }
        },
        "a source's search result": {
            id: "demo:manga:d",
            add: () =>
                libraryHandlers["library:add"]!(
                    {
                        type: "library:add",
                        sourceId: "demo",
                        sourceMangaId: "d",
                        mangaUrl: series.mangaUrl,
                        title: listed.name
                    } as never,
                    ctx
                )
        },
        "reading it on its site": {
            id: "demo:manga:d",
            add: () => trackExternalChapter({ url: chapterUrl("d", 3), sourceId: "demo", number: 3, mangaInfo: series })
        },
        "a backup from another app": {
            id: listed.id,
            add: () =>
                importHandlers["import:reader"]!(
                    {
                        type: "import:reader",
                        format: "tachiyomi-json",
                        dataB64: btoa(
                            JSON.stringify({
                                version: 2,
                                mangas: [{ manga: ["/d", listed.name, 1, 0, 0], track: [{ s: 2, r: 555 }] }],
                                categories: [],
                                extensions: []
                            })
                        )
                    } as never,
                    ctx
                )
        },
        "an AniList list": {
            id: listed.id,
            add: () => {
                aniList.getAniListConfig.mockResolvedValue({ token: "t" })
                aniList.getViewerMangaList.mockResolvedValue([
                    { anilistId: 555, title: listed.name, status: "unknown", progress: 0, genres: [], nsfw: false }
                ])
                return runAniListImport()
            }
        }
    }

    const only = (device: Device) => {
        expect(device.manga, device.name).toHaveLength(1)
        return device.manga[0]!
    }
    const adds = (way: Way) => async () => {
        tick()
        await way.add()
        expect((await db.manga.toArray()).map(m => m.id)).toEqual([way.id])
    }
    // Two devices that synced before either had the title.
    async function pair(): Promise<[Device, Device]> {
        const devices: [Device, Device] = [newDevice("A"), newDevice("B")]
        for (const device of devices) await sync(device)
        return devices
    }

    // One reader edit per field, each through the write the app uses.
    const EDITS: Record<string, { set: (id: string) => Promise<unknown>; clear: (id: string) => Promise<unknown> }> = {
        rating: { set: id => titles.setRating(id, 4), clear: id => titles.setRating(id, undefined) },
        notes: { set: id => setMangaNote(id, "mine"), clear: id => setMangaNote(id, undefined) },
        categories: { set: id => titles.setCategories(id, ["fav"]), clear: id => titles.setCategories(id, []) },
        nsfw: { set: id => titles.setNsfw(id, true), clear: id => titles.setNsfw(id, false) },
        onHold: { set: id => titles.setOnHold(id, true), clear: id => titles.setOnHold(id, false) },
        ...Object.fromEntries(
            Object.entries({
                readingDirection: "rtl",
                pageFit: "height",
                pageWidthPct: 70,
                noGapContinuous: true,
                continuousScroll: true,
                readerTheme: "dark"
            }).map(([field, value]) => [
                field,
                {
                    set: (id: string) => titles.setReadingPrefs(id, { [field]: value }),
                    clear: (id: string) => titles.setReadingPrefs(id, { [field]: undefined })
                }
            ])
        )
    }
    const EDITED = {
        rating: 4,
        notes: "mine",
        categories: ["fav"],
        nsfw: true,
        onHold: true,
        readingDirection: "rtl",
        pageFit: "height",
        pageWidthPct: 70,
        noGapContinuous: true,
        continuousScroll: true,
        readerTheme: "dark"
    }
    const FOUND = {
        coverUrl: "https://covers.example/d.jpg",
        genres: ["Action"],
        status: "ongoing",
        anilistId: 777
    }
    async function setEverything(id: string) {
        for (const { set } of Object.values(EDITS)) {
            tick()
            await set(id)
        }
        tick()
        await titles.recordMetadataLookup(id, FOUND as never, Date.now())
        await readHere(id, 12)
        tick()
        await titles.setReadingStatus(id, "paused")
    }
    const SET = { ...EDITED, ...FOUND, readingStatus: "paused", lastReadChapterNumber: 12 }
    const anilistIdOf = (way: Way) => (way.id === listed.id ? 555 : FOUND.anilistId)

    // Nothing more goes out, however often either device syncs.
    async function quiet(a: Device, b: Device) {
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    }

    const orders = Object.keys(WAYS).flatMap(way => ["A syncs next", "B syncs next"].map(order => ({ way, order })))

    it.each(orders)("keeps every value B set when A adds it later ($way, $order)", async ({ way: name, order }) => {
        const way = WAYS[name]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => setEverything(way.id))
        await sync(b)
        await on(a, adds(way))
        await (order === "A syncs next" ? converge(a, b) : converge(b, a))

        const expected = { ...SET, anilistId: anilistIdOf(way), ...way.sets }
        expect(account.rows.get(way.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    // The other order: A sets the values first and has not synced, and the row B adds later reaches the account first.
    it.each(orders)("keeps every value A set when B adds it later ($way, $order)", async ({ way: name, order }) => {
        const way = WAYS[name]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => setEverything(way.id))
        await on(b, adds(way))
        if (order === "B syncs next") await sync(b)
        await converge(a, b)

        const expected = { ...SET, anilistId: anilistIdOf(way), ...way.sets }
        expect(account.rows.get(way.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    it.each(Object.keys(EDITS))("a %s cleared on purpose after both hold it clears everywhere", async field => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => EDITS[field]!.set(way.id))
        await sync(b)
        await on(a, adds(way))
        await converge(a, b)
        expect(only(a)[field as keyof LibraryManga]).toEqual(EDITED[field as keyof typeof EDITED])

        tick()
        await on(a, () => EDITS[field]!.clear(way.id))
        await converge(b, a)
        expect(account.rows.get(way.id)?.[field] || null).toBeNull()
        for (const device of [a, b]) expect(only(device)[field as keyof LibraryManga], device.name).toBeUndefined()
        await quiet(a, b)
    })

    // A clear made here, then something that costs this device its copy of what the account showed before it synced.
    const unlink = (a: Device) => on(a, () => accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx))
    const link = (a: Device) =>
        on(a, () => accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx))
    async function relink(a: Device) {
        await unlink(a)
        tick()
        await link(a)
    }
    const FORGETS: Record<string, (a: Device) => Promise<unknown>> = {
        "a restore": a => on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] }))),
        "a new link to the same account": relink
    }
    it.each(Object.keys(FORGETS))("a clear made before %s still clears everywhere, and B's rating stays", async how => {
        const [a, b] = await startWith(title("t", { notes: "old", nsfw: true }))
        tick()
        await on(b, () => titles.setRating("t", 5))
        await sync(b)
        tick()
        await on(a, () => setMangaNote("t", undefined))
        tick()
        await on(a, () => titles.setNsfw("t", false))
        await FORGETS[how]!(a)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 5 })
            expect([only(device).notes, only(device).nsfw], device.name).toEqual([undefined, undefined])
        }
        await quiet(a, b)
    })

    it("a clear made after a push whose answer was lost still clears everywhere", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 4))
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(account.rows.get(way.id)).toMatchObject({ rating: 4 })
        await sync(b)
        await on(a, () => rateHere(way.id, 0))
        await converge(a, b)
        for (const device of [a, b]) expect(only(device).rating, device.name).toBeUndefined()
        await quiet(a, b)
    })

    async function failedSync(device: Device) {
        tick()
        expect((await on(device, () => runAccountSync())).syncProblem).toBe("failed")
    }
    // Pushes never reach the account, or the second page of a pull fails, while `act` runs.
    async function offline(what: "push" | "second page", act: () => Promise<unknown>) {
        const online = fetchMock.getMockImplementation()!
        let pages = 0
        fetchMock.mockImplementation(async (input, init) => {
            const push = init?.method === "POST"
            const page = !push && String(input).includes("/api/sync/v2")
            if (what === "push" ? push : page && ++pages === 2) throw new TypeError("offline")
            return online(input, init)
        })
        try {
            await act()
        } finally {
            fetchMock.mockImplementation(online)
        }
    }
    // The account holds a cleared note as an empty text.
    const everywhere = (field: string, id: string, ...devices: Device[]) => [
        ...devices.map(device => device.manga.find(m => m.id === id)?.[field as keyof LibraryManga]),
        (field === "notes" ? account.rows.get(id)?.[field] || null : account.rows.get(id)?.[field]) ?? undefined
    ]

    it("a rating set on a title whose first push failed survives another device adding the title", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 4))
        await offline("push", () => failedSync(a))
        expect(account.rows.size).toBe(0)
        await on(b, adds(way))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", way.id, a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    it("a rating set after a first push whose answer was lost survives B's edit of another field", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(a, adds(way))
        account.loseNextAnswer = true
        await failedSync(a)
        await on(a, () => rateHere(way.id, 4))
        await sync(b)
        tick()
        await on(b, () => setMangaNote(way.id, "from B"))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", way.id, a, b)).toEqual([4, 4, 4])
        expect(everywhere("notes", way.id, a, b)).toEqual(["from B", "from B", "from B"])
        await quiet(a, b)
    })

    it.each(["a restore", "signing out and in"])(
        "a rating set on A before %s survives B's later edit of another field",
        async how => {
            const [a, b] = await startWith(title("t"))
            if (how === "signing out and in") await unlink(a)
            await on(a, () => rateHere("t", 4))
            tick()
            await on(b, () => setMangaNote("t", "from B"))
            await sync(b)
            tick()
            if (how === "a restore") await on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] })))
            else await link(a)
            await converge(a, b)
            expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
            expect(everywhere("notes", "t", a, b)).toEqual(["from B", "from B", "from B"])
            await quiet(a, b)
        }
    )

    it.each([0, 3])(
        "a rating changed 3 to 4 to %i around a push whose answer was lost ends at the last",
        async last => {
            const [a, b] = await startWith(title("t", last ? { rating: 3 } : {}))
            await on(a, () => rateHere("t", 4))
            account.loseNextAnswer = true
            await failedSync(a)
            expect(account.rows.get("t")).toMatchObject({ rating: 4 })
            await on(a, () => rateHere("t", last))
            await converge(a, b)
            expect(everywhere("rating", "t", a, b)).toEqual(Array(3).fill(last || undefined))
            await quiet(a, b)
        }
    )

    it("a clear made before signing out and in stays when B edited another field after it", async () => {
        const [a, b] = await startWith(title("t", { notes: "old" }))
        tick()
        await on(a, () => setMangaNote("t", undefined))
        await on(b, () => rateHere("t", 5))
        await sync(b)
        await relink(a)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual([undefined, undefined, undefined])
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        await quiet(a, b)
    })

    it("a rating B cleared does not come back from A's unchanged copy after a restore and an edit on A", async () => {
        const [a, b] = await startWith(title("t", { rating: 4 }))
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await on(a, () => resetSyncBaseline(async () => ({ undone: [], placed: [] })))
        await on(a, () => readHere("t", 3))
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    })

    it.each(["rating", "notes", "categories", "readerTheme", "a clear on B", "a clear on A"])(
        "both changed a value while A was signed out: B's later edit wins (%s)",
        async what => {
            const field = what.startsWith("a clear") ? "rating" : what
            const values: Record<string, [unknown, unknown, unknown]> = {
                rating: [3, 4, 2],
                notes: ["first", "from A", "from B"],
                categories: [["first"], ["from A"], ["from B"]],
                readerTheme: ["auto", "light", "dark"],
                "a clear on B": [3, 4, undefined],
                "a clear on A": [3, undefined, 5]
            }
            const [shared, fromA, fromB] = values[what]!
            const [a, b] = await startWith(title("t", { [field]: shared }))
            await unlink(a)
            await on(a, () => write("t", field, fromA))
            vi.setSystemTime(Date.now() + 30 * 86_400_000)
            await on(b, () => write("t", field, fromB))
            await sync(b)
            tick()
            await link(a)
            await converge(a, b)
            expect(everywhere(field, "t", a, b)).toEqual([fromB, fromB, fromB])
            await quiet(a, b)
        }
    )

    it("both changed a rating while A was signed out: A's later edit wins", async () => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        await unlink(a)
        await on(b, () => rateHere("t", 2))
        await sync(b)
        await on(a, () => rateHere("t", 4))
        tick()
        await link(a)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    async function backupHere(): Promise<() => Promise<void>> {
        await createBackup("pre-update")
        const backup = (await db.backups.toArray()).at(-1)!
        return async () => {
            await db.backups.put(structuredClone(backup))
            await dataSyncSettingsHandlers["data:backup:restore"]!(
                { type: "data:backup:restore", id: backup.id! } as never,
                ctx
            )
        }
    }
    async function importHere(file: unknown) {
        await dataSyncSettingsHandlers["data:import"]!(
            { type: "data:import", envelope: structuredClone(file), resolutions: {} } as never,
            ctx
        )
    }
    const RESTORES = [
        "a patch is on the network",
        "a push the account only partly takes is on the network",
        "a push the account refuses is on the network",
        "the second page of a pull is on the network"
    ] as const
    it.each(RESTORES)("a backup restored on A while %s does not bring old values back over B's", async when => {
        const [a, b] = await startWith(title("t", { notes: "old", rating: 2 }), title("u"), title("v"))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(b, () => setMangaNote("t", "new"))
        await on(b, () => rateHere("t", 5))
        await sync(b)
        await sync(a)
        expect(a.manga.find(m => m.id === "t")).toMatchObject({ notes: "new", rating: 5 })
        tick()
        if (when === "the second page of a pull is on the network") {
            for (const id of ["t", "u", "v"]) await on(b, () => titles.setCategories(id, ["from B"]))
            await sync(b)
            const online = fetchMock.getMockImplementation()!
            let pages = 0
            fetchMock.mockImplementation(async (input, init) => {
                const page = init?.method !== "POST" && String(input).includes("/api/sync/v2")
                if (page && ++pages === 2) await restore()
                return online(input, init)
            })
            await sync(a)
            expect(pages).toBeGreaterThan(2)
            fetchMock.mockImplementation(online)
        } else {
            await on(a, () => titles.setCategories("t", ["x"]))
            account.duringNextPush = restore
            const apply = account.apply.bind(account)
            vi.spyOn(account, "apply").mockImplementationOnce(items => {
                const answer = apply(items)
                const server = account.item(account.rows.get("t")!)
                if (when === "a patch is on the network") return answer
                if (when === "a push the account refuses is on the network") {
                    return { ...answer, accepted: [], rejected: [{ clientId: "t", reason: "held", server }] }
                }
                return { ...answer, adjusted: [{ clientId: "t", fields: ["categories"], server }] }
            })
            await sync(a)
        }
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual(["new", "new", "new"])
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        await quiet(a, b)
    })

    it("a backup restored on A while the first push of a title is on the network does not undo B's later note", async () => {
        const [a, b] = await pair()
        a.manga = [title("t", { notes: "old" })]
        await on(a, async () => {
            account.duringNextPush = await backupHere()
        })
        tick()
        await on(a, () => setMangaNote("t", "mid"))
        await sync(a)
        await sync(b)
        tick()
        await on(b, () => setMangaNote("t", "new"))
        await sync(b)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual(["new", "new", "new"])
        await quiet(a, b)
    })

    async function staysCleared(field: string, by: string, how: string) {
        const [a, b] = await startWith(title("t", { [field]: EDITED[field as keyof typeof EDITED] }))
        let rewrite = async () => {}
        await on(a, async () => {
            const restore = await backupHere()
            const file = await exportDatabase()
            rewrite = how === "a backup restored" ? restore : () => importHere(file)
        })
        tick()
        await on(by === "A" ? a : b, () => EDITS[field]!.clear("t"))
        await converge(a, b)
        tick()
        await on(a, rewrite)
        await converge(a, b)
        expect(everywhere(field, "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    }
    it.each(
        Object.keys(EDITED).flatMap(field => [
            { field, by: "A", how: "a backup restored" },
            { field, by: "B", how: "a backup restored" },
            { field, by: "A", how: "a file imported" }
        ])
    )("a $field cleared on $by and synced stays cleared after $how on A", ({ field, by, how }) =>
        staysCleared(field, by, how)
    )

    // Open, on every release so far: the merged row is as new as the account's, and the import filled the empty field.
    it.fails("a rating cleared on B and synced stays cleared after a file imported on A", () =>
        staysCleared("rating", "B", "a file imported")
    )

    it("a title removed and added again does not get its old note back from a restore", async () => {
        const [a, b] = await startWith(title("t", { notes: "old" }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(a, () => removeHere("t"))
        await sync(a)
        tick()
        await on(a, async () => void (await db.manga.put(title("t"))))
        await converge(a, b)
        tick()
        await on(a, restore)
        await converge(a, b)
        expect(everywhere("notes", "t", a, b)).toEqual([undefined, undefined, undefined])
        await quiet(a, b)
    })

    it("a re-add whose sync failed does not make a later restore beat what B set since", async () => {
        const [a, b] = await startWith(title("t", { rating: 2 }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(a, () => removeHere("t"))
        tick()
        await on(a, async () => void (await db.manga.put(title("t", { rating: 1 }))))
        await offline("push", () => failedSync(a))
        tick()
        account.apply([
            { clientId: "t", patch: true, rating: 5, notes: "from B", clientUpdatedAt: Date.now() } as unknown as Item
        ])
        tick()
        await on(a, restore)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([5, 5, 5])
        expect(everywhere("notes", "t", a, b)).toEqual(["from B", "from B", "from B"])
        await quiet(a, b)
    })

    // One sync with every kind of push in it: a removal before a re-add, edits, a first push, a re-add of a title
    // removed elsewhere and a parked removal.
    async function busy(): Promise<[Device, Device, () => Promise<void>]> {
        const ids = ["both", "edited", "gone", "readded", "removed"]
        const [a, b] = await startWith(...ids.map(id => title(id, { rating: 2, notes: "old" })))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        await on(b, () => rateHere("both", 5))
        await on(b, () => readHere("edited", 9))
        await on(b, () => removeHere("gone"))
        await sync(b)
        await on(a, async () => {
            await rateHere("edited", 4)
            tick()
            await setMangaNote("both", "from A")
            await removeHere("removed")
            await removeHere("readded")
            tick()
            await db.manga.put(title("readded", { rating: 1 }))
            tick()
            await db.manga.put(title("fresh", { rating: 3 }))
            const now = Date.now()
            await db.manga.update("gone", { addedAt: now, placedAt: now, updatedAt: now, rating: 1 })
            tick()
        })
        return [a, b, restore]
    }
    const MOMENTS = Array.from({ length: 10 }, (_, i) => i + 1).flatMap(at =>
        ["before it arrives", "then it is taken", "after it is answered"].flatMap(when =>
            [1, 2].map(times => ({ at, when, times }))
        )
    )
    it.each(MOMENTS)(
        "a backup restored on A at request $at of a sync, $when ($times times), loses no title and none of B's edits",
        async ({ at, when, times }) => {
            const [a, b, restore] = await busy()
            const online = fetchMock.getMockImplementation()!
            let requests = 0
            fetchMock.mockImplementation(async (input, init) => {
                expect(++requests, "requests in one sync").toBeLessThan(80)
                const here = requests === at || (times === 2 && requests === at + 3)
                const aborted = () => {
                    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError")
                }
                if (here && when !== "after it is answered") await restore()
                if (here && when === "before it arrives") aborted()
                const answer = await online(input, init)
                if (here && when === "after it is answered") await restore()
                aborted()
                return answer
            })
            await sync(a)
            fetchMock.mockImplementation(online)
            await converge(a, b)
            await quiet(a, b)
            for (const device of [a, b]) await settled(device)
            for (const device of [a, b]) {
                const ids = device.manga.map(m => m.id)
                expect(ids, device.name).toEqual(expect.arrayContaining(["both", "edited", "readded"]))
            }
            expect(everywhere("rating", "both", a, b)).toEqual([5, 5, 5])
            expect(everywhere("lastReadChapterNumber", "edited", a, b)).toEqual([9, 9, 9])
        }
    )

    // Open: a value set back to what the account last showed looks unedited, so B's change stands.
    it.fails.each(["signed out", "after a restore"])("a rating set on A %s to the value both had stays", async when => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        let restore = async () => {}
        await on(a, async () => void (restore = await backupHere()))
        if (when === "signed out") await unlink(a)
        await on(b, () => rateHere("t", 5))
        await sync(b)
        tick()
        if (when === "after a restore") await on(a, restore)
        await on(a, () => rateHere("t", 1))
        await on(a, () => rateHere("t", 3))
        tick()
        if (when === "signed out") await link(a)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([3, 3, 3])
    })

    // Open: A cannot tell a first push that was taken, and then cleared on B, from one that never arrived. It sends
    // the value again, since in the second case dropping it would lose it.
    it.fails("a rating B cleared stays cleared when the answer to A's first push of the title was lost", async () => {
        const [a, b] = await pair()
        a.manga = [title("t", { rating: 4 })]
        account.loseNextAnswer = true
        await failedSync(a)
        await sync(b)
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
    })

    // Open: the same doubt for a patch. The account shows what A last sent, so A takes it for its own.
    it.fails("a flag A sent offline and took back, then set on B, stays set", async () => {
        const [a, b] = await startWith(title("t"))
        tick()
        await on(a, () => titles.setOnHold("t", true))
        await offline("push", () => failedSync(a))
        tick()
        await on(a, () => titles.setOnHold("t", false))
        tick()
        await on(b, () => titles.setOnHold("t", true))
        await sync(b)
        await converge(a, b)
        expect(everywhere("onHold", "t", a, b)).toEqual([true, true, true])
    })

    // Open, on every release so far: A still holds what it sent, so B's change made on top of it looks older.
    it.fails("a rating B changed after a patch from A whose answer was lost stays B's", async () => {
        const [a, b] = await startWith(title("t", { rating: 3 }))
        await on(a, () => rateHere("t", 4))
        account.loseNextAnswer = true
        await failedSync(a)
        await sync(b)
        await on(b, () => rateHere("t", 2))
        await sync(b)
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([2, 2, 2])
    })

    it.each([1, 2] as const)("nothing the first account showed counts on another account (rules %i)", async rules => {
        account.rules = rules
        const a = newDevice("A")
        a.manga = [title("t", { notes: "first" })]
        await sync(a)
        tick()
        await on(a, () => setMangaNote("t", undefined))
        await unlink(a)
        account = new FakeAccount()
        account.rules = rules
        account.apply([toSyncItem(title("t", { notes: "second", updatedAt: Date.now() - 60_000 })) as unknown as Item])
        const online = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) =>
            String(input).includes("/api/sync/status")
                ? json({ userId: "u2", name: "Two", image: null, itemCount: 0 })
                : online(input, init)
        )
        await link(a)
        await sync(a)
        expect(everywhere("notes", "t", a)).toEqual(["second", "second"])
    })

    // Invariant 3. A knew the title, removed it and added it again: that starts over, B's values with it.
    it.each(["before the removal synced", "after the removal synced", "after B pulled the removal"])(
        "removed and added again on A %s starts fresh on both",
        async when => {
            const way = WAYS["Discover, plan to read"]!
            const [a, b] = await pair()
            await on(b, adds(way))
            await on(b, () => setEverything(way.id))
            await sync(b)
            await sync(a)
            await on(a, () => removeHere(way.id))
            if (when !== "before the removal synced") await sync(a)
            if (when === "after B pulled the removal") await sync(b)
            await on(a, adds(way))
            await converge(a, b)
            for (const device of [a, b]) {
                expect(only(device), device.name).toMatchObject({ readingStatus: "planning" })
                for (const field of Object.keys(EDITS)) {
                    expect(only(device)[field as keyof LibraryManga], `${device.name} ${field}`).toBeUndefined()
                }
                expect(only(device).lastReadChapterNumber, device.name).toBeUndefined()
            }
            await quiet(a, b)
        }
    )

    // B removed the title for good; A, which never held it, adds it with a rating of its own.
    it("added on A after B removed it keeps A's values and does not bring B's back", async () => {
        const way = WAYS["the weeb.ltd button"]!
        const [a, b] = await pair()
        await on(b, adds(way))
        await on(b, () => setEverything(way.id))
        await sync(b)
        await on(b, () => removeHere(way.id))
        await sync(b)
        await on(a, adds(way))
        await on(a, () => rateHere(way.id, 2))
        await converge(a, b)
        for (const device of [a, b]) {
            expect(only(device), device.name).toMatchObject({ rating: 2 })
            expect(only(device).notes, device.name).toBeUndefined()
        }
        await quiet(a, b)
    })

    // Manual tracking goes with the source: a device that found a site for the title keeps checking it, also when the
    // other one added the title with no site.
    async function staysChecked(finder: "A" | "B") {
        const id = listed.id
        const [a, b] = await pair()
        const best = { sourceId: "demo", sourceMangaId: "d", url: series.mangaUrl }
        const found = async () => {
            tick()
            vi.mocked(resolveSource).mockResolvedValue({
                matched: true,
                confidence: "high",
                best,
                candidates: [best]
            } as never)
            vi.mocked(listChaptersForSource).mockResolvedValue([
                {
                    id: "demo:chapter:7",
                    mangaId: id,
                    sourceId: "demo",
                    title: "Ch 7",
                    url: chapterUrl("d", 7),
                    sortKey: 7
                }
            ] as never)
            await importHandlers["site:open"]!({ type: "site:open", anilistId: 555, title: listed.name }, ctx)
        }
        await on(b, finder === "B" ? found : adds(WAYS["the weeb.ltd button"]!))
        await sync(b)
        await on(a, finder === "A" ? found : adds(WAYS["the weeb.ltd button"]!))
        await converge(a, b)
        const device = finder === "A" ? a : b
        expect(only(device)).toMatchObject({ sourceId: "demo" })
        expect(only(device).manualTracking).toBeUndefined()
    }

    it("a title A found a site for after B added it without one stays checked on A", () => staysChecked("A"))

    it("a title B found a site for before A added it without one stays checked on B", () => staysChecked("B"))

    // B's row reaches the account between A's pull and A's push.
    async function bArrivesDuringAPush(b: Partial<LibraryManga>, rateOnA: boolean) {
        const way = WAYS["the weeb.ltd button"]!
        const [a, other] = await pair()
        const added = Date.now()
        await on(a, adds(way))
        if (rateOnA) await on(a, () => rateHere(way.id, 2))
        account.duringNextPush = async () => {
            account.apply([toSyncItem(title(way.id, { addedAt: added, updatedAt: added, ...b })) as unknown as Item])
        }
        await sync(a)
        await converge(a, other)
        return [only(a).rating, only(other).rating, account.rows.get(way.id)?.["rating"]]
    }

    it("a push refused because B's newer row arrived first keeps the rating set here", async () => {
        expect(await bArrivesDuringAPush({ updatedAt: Date.now() + 10_000 }, true)).toEqual([2, 2, 2])
    })

    // Open: the first push of a title states every field, and the account reads an empty one as a clear. Leaving empty
    // fields out would close it (the account keeps a field a row does not state), but changes the shared full-row
    // payload the site's contract tests pin.
    it.fails("B's rating reaching the account while A's first push of the title is on the way is kept", async () => {
        expect(await bArrivesDuringAPush({ rating: 4 }, false)).toEqual([4, 4, 4])
    })

    // A device's first link. A value set on it wins over an empty one on the account, also one cleared there before;
    // between two values the newer row wins.
    describe.each(["A links first", "B links first"])("values set before the first link (%s)", order => {
        const way = WAYS["the weeb.ltd button"]!
        const linkInTurn = (a: Device, b: Device) => (order === "A links first" ? converge(a, b) : converge(b, a))

        it.each(Object.keys(EDITS))("a %s set on one device survives the other's row without one", async field => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, adds(way))
            tick()
            await on(a, () => EDITS[field]!.set(way.id))
            await on(b, adds(way))
            await linkInTurn(a, b)
            const value = EDITED[field as keyof typeof EDITED]
            expect(everywhere(field, way.id, a, b)).toEqual([value, value, value])
            await quiet(a, b)
        })

        it("the newer row wins between two values", async () => {
            const [a, b] = [newDevice("A"), newDevice("B")]
            await on(a, adds(way))
            await on(a, () => rateHere(way.id, 4))
            await on(b, adds(way))
            await on(b, () => rateHere(way.id, 2))
            await linkInTurn(a, b)
            expect(everywhere("rating", way.id, a, b)).toEqual([2, 2, 2])
            await quiet(a, b)
        })

        it("a whole library keeps what each device set", async () => {
            account.pageSize = 3
            const [a, b] = [newDevice("A"), newDevice("B")]
            const ids = Array.from({ length: 8 }, (_, i) => `t${i}`)
            for (const device of [a, b]) {
                tick()
                device.manga = ids.map(id => title(id))
            }
            for (const [i, id] of ids.entries()) {
                await on(i % 2 ? a : b, () => rateHere(id, (i % 5) + 1))
                tick()
                await on(i % 2 ? b : a, () => setMangaNote(id, `note ${i}`))
            }
            await linkInTurn(a, b)
            for (const [i, id] of ids.entries()) {
                expect(everywhere("rating", id, a, b), id).toEqual(Array(3).fill((i % 5) + 1))
                expect(everywhere("notes", id, a, b), id).toEqual(Array(3).fill(`note ${i}`))
            }
            await quiet(a, b)
        })
    })

    it("a value set before the first link wins over one the account had already cleared", async () => {
        const [a, b] = [newDevice("A"), newDevice("B")]
        b.manga = [title("t", { rating: 3 }), title("u")]
        await sync(b)
        await on(a, async () => db.manga.put(title("t")))
        await on(a, () => rateHere("t", 4))
        await on(b, () => rateHere("t", 0))
        await sync(b)
        expect(account.rows.get("t")).toMatchObject({ rating: null })
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([4, 4, 4])
        await quiet(a, b)
    })

    // Open: the same as a first link from where A stands. It never saw the title, the value comes from the file, and
    // the account only shows an empty field, so the value set on the device wins here too.
    it.fails("a value cleared on B does not come back from a library file imported on A", async () => {
        const [a, b] = await pair()
        b.manga = [title("t")]
        await on(b, () => rateHere("t", 4))
        await sync(b)
        const file = await on(b, () => exportDatabase())
        await on(b, () => rateHere("t", 0))
        await sync(b)
        await on(a, async () => {
            await importDatabase(structuredClone(file))
            await resetSyncBaseline(async () => ({ undone: [], placed: [] }))
        })
        await converge(a, b)
        expect(everywhere("rating", "t", a, b)).toEqual([undefined, undefined, undefined])
    })

    // Every field is edited by one of three devices only, so its last edit is what all of them must end with, however
    // their syncs fall and fail; then they go quiet.
    const CONDITIONS = [
        "nothing else",
        "edits during a push",
        "failed pulls",
        "lost answers",
        "offline pushes",
        "new links",
        "a first link"
    ] as const
    const VALUES: Record<string, readonly unknown[]> = {
        ...Object.fromEntries(Object.entries(EDITED).map(([field, value]) => [field, [value]])),
        rating: [2, 5],
        notes: ["one", "two"],
        categories: [["a"], ["b", "c"]],
        pageWidthPct: [70, 80],
        readerTheme: ["dark", "light"],
        readingStatus: ["paused", "dropped"]
    }
    const write = (id: string, field: string, value: unknown): Promise<unknown> => {
        tick()
        if (field === "readingStatus") return titles.setReadingStatus(id, value as never)
        if (value === undefined) return EDITS[field]!.clear(id)
        if (field === "rating") return titles.setRating(id, value as number)
        if (field === "notes") return setMangaNote(id, value as string)
        if (field === "categories") return titles.setCategories(id, value as string[])
        if (field === "nsfw" || field === "onHold") return EDITS[field]!.set(id)
        return titles.setReadingPrefs(id, { [field]: value })
    }
    it.each([...cases(CONDITIONS), ...cases(CONDITIONS).map(run => ({ ...run, seed: run.seed + 8 }))])(
        "each field ends at its last edit, with $timing (seed $seed)",
        async run => {
            const random = rng(run.seed * 7919 + CONDITIONS.indexOf(run.timing))
            const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!
            const ids = ["t0", "t1", "t2"]
            account.pageSize = 1 + Math.floor(random() * 2)
            const devices = ["A", "B", "C"].map(newDevice)
            const trySync = (device: Device) => {
                tick()
                return on(device, () => runAccountSync())
            }
            if (run.timing !== "a first link") for (const device of devices) await trySync(device)
            // Few fields, so the same one is often edited again before its last edit has arrived.
            const fields = shuffle(Object.keys(VALUES), random).slice(0, 4)
            const owner = new Map(fields.map(field => [field, pick(devices)]))
            const last = new Map(ids.map(id => [id, {} as Record<string, unknown>]))
            const nextEdit = (device: Device) => {
                const mine = [...owner].flatMap(([field, by]) => (by === device ? [field] : []))
                if (mine.length === 0 || device.manga.length === 0) return undefined
                const id = pick(device.manga).id
                const field = pick(mine)
                const value = random() < 0.35 ? undefined : pick(VALUES[field]!)
                return async () => {
                    await write(id, field, value)
                    last.get(id)![field] = value
                }
            }
            const nextAdd = (device: Device) => {
                const missing = ids.filter(id => !device.manga.some(manga => manga.id === id))
                if (missing.length === 0) return undefined
                const id = pick(missing)
                return async () => {
                    tick()
                    await db.manga.put(title(id))
                }
            }
            const disturb = async (device: Device) => {
                if (run.timing === "failed pulls") return offline("second page", () => trySync(device))
                if (run.timing === "offline pushes") return offline("push", () => trySync(device))
                if (run.timing === "new links") return relink(device)
                if (run.timing === "lost answers") account.loseNextAnswer = true
                if (run.timing === "edits during a push") account.duringNextPush = nextEdit(device)
                await trySync(device)
                account.loseNextAnswer = false
                account.duringNextPush = undefined
            }
            // Short runs too: a later edit would hide what an early loss did.
            for (let steps = 8 + Math.floor(random() * 24); steps > 0; steps--) {
                const device = pick(devices)
                const roll = random()
                const change =
                    roll < 0.15 ? nextAdd(device) : roll < 0.55 ? (nextEdit(device) ?? nextAdd(device)) : undefined
                if (change) await on(device, change)
                else if (roll < 0.75) await trySync(device)
                else await disturb(device)
            }
            for (let round = 0; round < 3; round++) for (const device of devices) await sync(device)
            const sent = account.answers.length
            for (const device of devices) {
                await sync(device)
                await settled(device)
                for (const manga of device.manga) {
                    const ended = Object.keys(last.get(manga.id)!).map(field => [
                        field,
                        manga[field as keyof LibraryManga]
                    ])
                    expect(Object.fromEntries(ended), `${device.name} ${manga.id}`).toEqual(last.get(manga.id))
                }
                expect(device.manga).toHaveLength(account.rows.size)
            }
            expect(account.answers.length, "pushes after the devices settled").toBe(sent)
        }
    )

    // Each device adds the title and makes three edits the other never makes, with syncs at random points between.
    // Whatever the order, all six survive on the account and on both devices.
    const SHUFFLES = Array.from({ length: 24 }, (_, i) => i + 1)
    it.each(SHUFFLES)("edits to different fields all survive, in any order (seed %i)", async seed => {
        const random = rng(seed)
        const ways = Object.values(WAYS)
        const first = ways[Math.floor(random() * ways.length)]!
        const sameTitle = ways.filter(way => way.id === first.id)
        const second = sameTitle[Math.floor(random() * sameTitle.length)]!
        const [a, b] = await pair()
        const fields = shuffle(Object.keys(EDITS), random)
        const plan = (device: Device, way: Way, mine: string[]) => [
            { device, act: adds(way) },
            ...mine.map(field => ({ device, act: () => (tick(), EDITS[field]!.set(way.id)) }))
        ]
        const queues = [plan(a, first, fields.slice(0, 3)), plan(b, second, fields.slice(3, 6))]
        while (queues.some(queue => queue.length > 0)) {
            const queue = queues[Math.floor(random() * 2)]!
            const step = queue.shift()
            if (step) {
                // A title already pulled is not added a second time.
                if (step.device.manga.length === 0 || queue.length < 3) await on(step.device, step.act as never)
                tick()
            }
            if (random() < 0.35) await sync(random() < 0.5 ? a : b)
        }
        for (const device of shuffle([a, b], random)) await sync(device)
        await converge(a, b)

        const expected = Object.fromEntries(
            fields.slice(0, 6).map(field => [field, EDITED[field as keyof typeof EDITED]])
        )
        expect(account.rows.get(first.id)).toMatchObject(expected)
        for (const device of [a, b]) expect(only(device), device.name).toMatchObject(expected)
        await quiet(a, b)
    })

    // A page shows the tags it read a while ago and sends only the change, so what a sync brought since stays.
    it.each(SHUFFLES)(
        "tags added and taken away on pages read earlier all count, in any order (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(title("t", { categories: ["old"] }))
            const tags = ["old"]
            for (let n = 0; n < 8; n++) {
                const [device, other] = random() < 0.5 ? [a, b] : [b, a]
                await sync(device)
                const gone = random() < 0.3 ? tags[Math.floor(random() * tags.length)] : undefined
                if (gone) tags.splice(tags.indexOf(gone), 1)
                else tags.push(`tag ${n}`)
                tick()
                await on(device, () =>
                    libraryHandlers["library:categories"]!(
                        {
                            type: "library:categories",
                            mangaId: "t",
                            ...(gone ? { remove: [gone] } : { add: [`tag ${n}`] })
                        },
                        ctx
                    )
                )
                await sync(device)
                if (random() < 0.4) await sync(other)
            }
            await converge(a, b)
            const expected = tags.length > 0 ? tags : undefined
            expect(everywhere("categories", "t", a, b)).toEqual([expected, expected, expected])
            await quiet(a, b)
        }
    )
})

// Both devices look for covers by themselves, on visits and in the cover pass, and what each finds is synced. A cover
// found is no edit of the reader's: it may never count as newer than one, and two devices that see different things
// (another library, an image host only one of them may download from) must not undo each other forever.
describe("covers found on two devices", () => {
    const SITE = "https://demo.example"
    const LOGO = `${SITE}/static/share-card.png`
    const CDN = "https://cdn.demo.example"
    const catalogCover = (id: string) => `https://s4.anilist.co/cover/${id}.jpg`

    // What the site's series page names as the cover of each title, and the titles a catalog has.
    let site: Record<string, string>
    let catalog: string[]
    let cdnReaders: string[]
    let acted: Device

    const clocks = async () => (await db.manga.toArray()).map(m => [m.id, m.updatedAt])
    const keepsClocks = async (look: () => Promise<unknown>) => {
        const before = await clocks()
        await look()
        expect(await clocks(), "clocks after looking for covers").toEqual(before)
    }
    const backfill = () =>
        keepsClocks(() =>
            libraryHandlers["library:covers:backfill"]!(
                { type: "library:covers:backfill", automatic: true } as never,
                ctx
            )
        )
    const visit = (id: string) =>
        keepsClocks(() =>
            refreshExternalMangaMetadata("demo", { sourceMangaId: id, mangaUrl: `${SITE}/manga/${id}` }, id)
        )
    const act = async (device: Device, step: () => Promise<unknown>) => {
        tick()
        acted = device
        await on(device, step)
    }
    const coversOf = (device: Device) => Object.fromEntries(device.manga.map(m => [m.id, m.coverUrl]).sort())

    beforeEach(() => {
        site = {}
        catalog = []
        cdnReaders = ["A", "B"]
        sourceRegistry.upsert({ manifest: { id: "demo", domains: ["demo.example"] }, resolveCover: vi.fn() } as never)
        vi.mocked(resolveCoverFor).mockImplementation(async m => site[m.sourceMangaId!])
        vi.mocked(resolveMangaMetadata).mockImplementation(async m => ({
            title: `Title ${m.sourceMangaId}`,
            ...(site[m.sourceMangaId!] ? { coverUrl: site[m.sourceMangaId!]! } : {})
        }))
        vi.mocked(fetchCoverBlob).mockImplementation(async url =>
            url.startsWith(CDN) && !cdnReaders.includes(acted.name) ? undefined : new Blob([`image of ${url}`])
        )
        vi.mocked(resolveMetadata).mockImplementation(async m =>
            catalog.includes(m.sourceMangaId!) ? { coverUrl: catalogCover(m.sourceMangaId!) } : null
        )
        const sync = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (input, init) => {
            const url = String(input instanceof Request ? input.url : input)
            if (url.includes("/api/sync/")) return await sync(input, init)
            if (url.includes("/api/cover/find")) return json({ coverUrl: null })
            return json({}, 404)
        })
    })

    afterEach(() => sourceRegistry.unregister("demo"))

    async function settle(devices: Device[]) {
        for (let round = 0; round < 3; round++) {
            for (const device of devices) {
                await act(device, backfill)
                await sync(device)
            }
        }
    }

    // Further visits, passes and syncs on both devices send nothing and change nothing.
    async function staysSettled(a: Device, b: Device, random: () => number) {
        const seq = account.seq
        const before = [a, b].map(coversOf)
        for (let round = 0; round < 2; round++) {
            for (const device of shuffle([a, b], random)) {
                for (const m of shuffle(device.manga, random)) await act(device, () => visit(m.id))
                await act(device, backfill)
                await sync(device)
            }
        }
        expect([a, b].map(coversOf)).toEqual(before)
        expect(account.seq, "rows the account took").toBe(seq)
        expect(coversOf(a)).toEqual(coversOf(b))
        for (const device of [a, b]) await settled(device)
    }

    it.each(SEEDS)("settle, without touching an edit made on the other device (seed %i)", async seed => {
        const random = rng(seed)
        // Two titles the site shows its logo for, one of them in the catalog; one with a cover of its own.
        site = { x: LOGO, y: LOGO, z: `${SITE}/covers/z.jpg` }
        catalog = ["y"]
        const [a, b] = await startWith(title("x"), title("y"), title("z"))

        const steps = shuffle(
            [a, b].flatMap(device => [
                ...["x", "y", "z"].map(id => () => act(device, () => visit(id))),
                () => act(device, backfill),
                () => sync(device),
                () => sync(device)
            ]),
            random
        )
        steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
        for (const step of steps) await step()
        await settle(shuffle([a, b], random))

        expect(coversOf(a)).toMatchObject({ y: catalogCover("y"), z: `${SITE}/covers/z.jpg` })
        for (const device of [a, b]) {
            expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(4)
        }
        await staysSettled(a, b, random)
    })

    it.each(SEEDS)("settle when only one device may download from the image host (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${CDN}/x.jpg`, y: `${CDN}/y.jpg` }
        catalog = ["x", "y"]
        cdnReaders = ["A"]
        const contains = vi
            .spyOn(fakeBrowser.permissions, "contains")
            .mockImplementation(
                (async ({ origins }: { origins: string[] }) =>
                    cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
            )
        try {
            const [a, b] = await startWith(title("x", { coverUrl: `${CDN}/x.jpg` }), title("y"))
            const steps = shuffle(
                [a, b].flatMap(device => [
                    () => act(device, () => visit("y")),
                    () => act(device, backfill),
                    () => sync(device)
                ]),
                random
            )
            for (const step of steps) await step()
            await settle(shuffle([a, b], random))
            expect(coversOf(a)["x"]).toBe(`${CDN}/x.jpg`)
            await staysSettled(a, b, random)
        } finally {
            contains.mockRestore()
        }
    })

    it.each(SEEDS)("a cover changed on one device wins, and the other's image follows it (seed %i)", async seed => {
        const random = rng(seed)
        const wrong = `${SITE}/covers/other-series.jpg`
        const right = `${SITE}/covers/x.jpg`
        site = { x: wrong }
        const [a, b] = await startWith(title("x", { coverUrl: wrong }))
        await act(a, backfill)
        await act(b, backfill)
        await act(b, () => titles.setCover("x", right))
        const steps = shuffle(
            [
                () => act(a, () => visit("x")),
                () => act(a, backfill),
                () => sync(a),
                () => act(b, () => visit("x")),
                () => act(b, backfill),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await settle([b, a])
        for (const device of [a, b]) {
            expect(coversOf(device), device.name).toEqual({ x: right })
            expect(await device.covers[0]?.blob.text(), device.name).toBe(`image of ${right}`)
        }
        await staysSettled(a, b, random)
    })

    const down = async () => {
        const { SourceError } = await import("@amr/source-sdk")
        return new SourceError("request-failed", "blocked")
    }

    it.each(SEEDS)(
        "the site's cover survives a blocked series page on the device without access (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { x: `${CDN}/x.jpg` }
            catalog = ["x"]
            cdnReaders = ["A"]
            const contains = vi
                .spyOn(fakeBrowser.permissions, "contains")
                .mockImplementation(
                    (async ({ origins }: { origins: string[] }) =>
                        cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
                )
            try {
                const [a, b] = await startWith(title("x", { coverUrl: `${CDN}/x.jpg` }))
                const error = await down()
                vi.mocked(resolveCoverFor).mockImplementation(async m => {
                    if (acted.name === "B") throw error
                    return site[m.sourceMangaId!]
                })
                const steps = shuffle(
                    [a, b].flatMap(device => [() => act(device, backfill), () => sync(device), () => sync(device)]),
                    random
                )
                for (const step of steps) await step()
                await settle([b, a])
                expect([coversOf(a), coversOf(b)]).toEqual([{ x: `${CDN}/x.jpg` }, { x: `${CDN}/x.jpg` }])
            } finally {
                contains.mockRestore()
            }
        }
    )

    it.each(SEEDS)("random failures: settle, keep a rating, no endless sync (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: LOGO, y: LOGO, z: `${SITE}/covers/z.jpg` }
        catalog = ["y", "z"]
        const [a, b] = await startWith(title("x"), title("y"), title("z"))
        const error = await down()
        const normal = vi.mocked(resolveCoverFor).getMockImplementation()!
        vi.mocked(resolveCoverFor).mockImplementation(async m => {
            if (random() < 0.5) throw error
            return site[m.sourceMangaId!]
        })
        const steps = shuffle(
            [a, b].flatMap(device => [
                ...["x", "y", "z"].map(id => () => act(device, () => visit(id))),
                () => act(device, backfill),
                () => act(device, backfill),
                () => sync(device),
                () => sync(device)
            ]),
            random
        )
        steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
        for (const step of steps) await step()
        vi.mocked(resolveCoverFor).mockImplementation(normal)
        await settle(shuffle([a, b], random))
        for (const device of [a, b]) expect(device.manga.find(m => m.id === "z")?.rating, device.name).toBe(4)
        await staysSettled(a, b, random)
    })

    it.each(SEEDS)(
        "a title removed on one device is not brought back by a cover found on the other (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { x: `${SITE}/covers/x.jpg` }
            const [a, b] = await startWith(title("x"), title("k"))
            await act(a, () => removeHere("x"))
            const steps = shuffle(
                [
                    () => act(b, () => visit("x")),
                    () => act(b, backfill),
                    () => sync(b),
                    () => sync(b),
                    () => sync(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await sync(a)
            await sync(b)
            await sync(a)
            for (const device of [a, b])
                expect(
                    device.manga.map(m => m.id),
                    device.name
                ).toEqual(["k"])
        }
    )

    it("a cover pass on B does not undo a removal made earlier on A", async () => {
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await act(b, backfill)
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it("without the cover pass the removal holds", async () => {
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it.each(SEEDS)("a cover survives on both devices when one cannot reach the site at all (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        catalog = ["x"]
        const [a, b] = await startWith(title("x", { coverUrl: site["x"]! }))
        const error = await down()
        vi.mocked(resolveCoverFor).mockImplementation(async m => {
            if (acted.name === "B") throw error
            return site[m.sourceMangaId!]
        })
        const fetchGood = vi.mocked(fetchCoverBlob).getMockImplementation()!
        vi.mocked(fetchCoverBlob).mockImplementation(async url =>
            acted.name === "B" && url.startsWith(SITE) ? undefined : fetchGood(url)
        )
        const steps = shuffle(
            [a, b].flatMap(device => [() => act(device, backfill), () => sync(device), () => sync(device)]),
            random
        )
        for (const step of steps) await step()
        await settle([b, a])
        expect([coversOf(a), coversOf(b)]).toEqual([{ x: site["x"] }, { x: site["x"] }])
    })

    it.each(SEEDS)("a found cover reaches the other device, whatever its clock says (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg`, y: `${SITE}/covers/y.jpg` }
        const [a, b] = await startWith(title("x"), title("y"))
        const skewed = (ms: number, step: () => Promise<unknown>) => async () => {
            vi.setSystemTime(Date.now() + ms)
            await step()
            vi.setSystemTime(Date.now() - ms)
        }
        const skew = [0, 7_200_000, -7_200_000][seed % 3]!
        const steps = shuffle(
            [
                () => act(a, () => visit("x")),
                () => act(a, backfill),
                () => sync(a),
                () => sync(a),
                skewed(skew, () => act(b, () => rateHere("x", 4))),
                skewed(skew, () => act(b, () => rateHere("y", 3))),
                skewed(skew, () => sync(b)),
                skewed(skew, () => sync(b)),
                skewed(skew, () => act(b, () => visit("y")))
            ],
            random
        )
        for (const step of steps) await step()
        for (let i = 0; i < 3; i++) {
            await act(a, backfill)
            await sync(a)
            await skewed(skew, () => sync(b))()
        }
        vi.setSystemTime(Date.now() + 8_000_000)
        for (let i = 0; i < 2; i++) for (const d of [a, b]) await sync(d)
        for (const d of [a, b]) {
            expect(coversOf(d), d.name).toEqual(site)
            expect(d.manga.map(m => [m.id, m.rating]).sort(), d.name).toEqual([
                ["x", 4],
                ["y", 3]
            ])
        }
        await staysSettled(a, b, random)
    })

    it("a removal holds against a cover found together with genres", async () => {
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        await act(b, backfill)
        await act(b, () => titles.setGenres("x", ["Drama"]))
        await sync(b)
        await sync(a)
        await sync(b)
        for (const device of [a, b])
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
    })

    it.each([...SEEDS, 11, 12, 13, 14, 15, 16])(
        "settle whatever the order of visits, passes, failures and syncs (seed %i)",
        async seed => {
            const random = rng(seed)
            site = { w: `${SITE}/covers/s.jpg`, x: `${SITE}/covers/s.jpg`, y: LOGO, v: LOGO, z: `${CDN}/z.jpg` }
            catalog = random() < 0.5 ? ["v"] : ["v", "z"]
            const list = random() < 0.5 ? ["A"] : ["A", "B"]
            cdnReaders = list
            const contains = vi
                .spyOn(fakeBrowser.permissions, "contains")
                .mockImplementation(
                    (async ({ origins }: { origins: string[] }) =>
                        cdnReaders.includes(acted.name) || !origins[0]!.startsWith(CDN)) as never
                )
            try {
                const [a, b] = await startWith(...["v", "w", "x", "y", "z"].map(id => title(id)))
                const error = await down()
                const normal = vi.mocked(resolveCoverFor).getMockImplementation()!
                vi.mocked(resolveCoverFor).mockImplementation(async m => {
                    if (random() < 0.3) throw error
                    return site[m.sourceMangaId!]
                })
                const steps = shuffle(
                    [a, b].flatMap(d => [
                        ...["v", "w", "x", "y", "z"].map(id => () => act(d, () => visit(id))),
                        () => act(d, backfill),
                        () => act(d, backfill),
                        () => sync(d),
                        () => sync(d),
                        () => sync(d)
                    ]),
                    random
                )
                steps.splice(Math.floor(random() * steps.length), 0, () => act(b, () => rateHere("z", 4)))
                for (const step of steps) await step()
                vi.mocked(resolveCoverFor).mockImplementation(normal)
                for (let i = 0; i < 3; i++) {
                    vi.setSystemTime(Date.now() + 86_400_000)
                    await settle(shuffle([a, b], random))
                }
                for (const d of [a, b])
                    expect(
                        d.manga.find(m => m.id === "z"),
                        d.name
                    ).toMatchObject({
                        rating: 4,
                        coverUrl: expect.stringMatching(catalog.includes("z") ? /z.jpg$/ : /demo.example.z.jpg$/)
                    })
                await staysSettled(a, b, random)
            } finally {
                contains.mockRestore()
            }
        }
    )

    it.each(SEEDS)("a removal holds against everything a lookup finds (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        const steps = shuffle(
            [
                () => act(b, backfill),
                () => act(b, () => titles.setGenres("x", ["Drama"])),
                () => act(b, () => titles.setAnilistId("x", 77)),
                () => act(b, () => titles.recordMetadataLookup("x", { status: "completed" }, Date.now())),
                () => sync(b),
                () => sync(b),
                () => sync(a),
                () => sync(a)
            ],
            random
        )
        for (const step of steps) await step()
        for (const device of [a, b, a]) await sync(device)
        for (const device of [a, b]) {
            expect(
                device.manga.map(m => m.id),
                device.name
            ).toEqual(["k"])
        }
    })

    it.each(SEEDS)("a later edit of the reader's still outranks a removal (seed %i)", async seed => {
        const random = rng(seed)
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"), title("k"))
        await act(a, () => removeHere("x"))
        const steps = shuffle([() => act(b, backfill), () => act(b, () => rateHere("x", 4))], random)
        for (const step of steps) await step()
        for (const device of [b, a, b]) await sync(device)
        for (const device of [a, b]) {
            expect(device.manga.find(m => m.id === "x")?.rating, device.name).toBe(4)
        }
    })

    it("a real cover comes back once the other name of the series is gone", async () => {
        site = { x: `${SITE}/covers/s.jpg`, y: `${SITE}/covers/s.jpg` }
        const [a] = await startWith(title("x", { coverUrl: site["x"]! }), title("y", { coverUrl: site["y"]! }))
        await act(a, backfill)
        await act(a, () => removeHere("y"))
        await act(a, backfill)
        await act(a, backfill)
        expect(coversOf(a)).toEqual({ x: site["x"] })
    })

    it("leave the cover the reader chose on the account alone", async () => {
        const chosen = "https://weeb.example/covers/chosen.jpg"
        site = { x: `${SITE}/covers/x.jpg` }
        const [a, b] = await startWith(title("x"))
        const row = account.rows.get("x")!
        account.rows.set("x", { ...row, displayCoverUrl: chosen, seq: ++account.seq })
        for (const device of [a, b]) await act(device, () => visit("x"))
        await settle([a, b])
        for (const device of [a, b]) {
            expect(device.manga[0], device.name).toMatchObject({ displayCoverUrl: chosen, coverUrl: site["x"] })
        }
        expect(account.rows.get("x")).toMatchObject({ displayCoverUrl: chosen })
        await staysSettled(a, b, rng(1))
    })

    it.each([
        ["another image host", "https://cdn1.demo.example/c/x.jpg", "https://cdn2.demo.example/c/x.jpg"],
        ["another size", `${CDN}/c/x.jpg?w=300`, `${CDN}/c/x.jpg?w=600`],
        ["another file", `${CDN}/c/x-small.jpg`, `${CDN}/c/x.jpg`]
    ])("settle when the site names %s to each device", async (_name, forA, forB) => {
        const contains = vi
            .spyOn(fakeBrowser.permissions, "contains")
            .mockImplementation((async ({ origins }: { origins: string[] }) => !origins[0]!.includes("//cdn")) as never)
        vi.mocked(fetchCoverBlob).mockImplementation(async () => undefined)
        vi.mocked(resolveCoverFor).mockImplementation(async () => (acted.name === "A" ? forA : forB))
        const days = async (count: number) => {
            for (let day = 0; day < count; day++) {
                for (const device of [a, b]) {
                    await act(device, backfill)
                    await sync(device)
                }
                vi.setSystemTime(Date.now() + 86_400_000)
            }
        }
        const [a, b] = await startWith(title("x"))
        try {
            await days(10)
            const seq = account.seq
            await days(20)
            expect(account.seq, "rows the account took").toBe(seq)
            expect(coversOf(a)).toEqual(coversOf(b))
            expect([forA, forB]).toContain(coversOf(a)["x"])
        } finally {
            contains.mockRestore()
        }
    })
})

// WEEB-88. A restore or import puts titles back here after the account took their removal. They come back on the
// account and on every device with what the restore put back, a removal made after the restore still wins, and a
// restore never takes a title off the account (invariants 5 and 7).
describe("a restore or import over removals the account already took", () => {
    const ids = (device: Device) => device.manga.map(m => m.id).sort()
    const live = () => [...account.live().keys()].sort()
    const everywhere = (a: Device, b: Device) => ({ a: ids(a), b: ids(b), account: live() })
    const held = (...titleIds: string[]) => ({ a: titleIds, b: titleIds, account: titleIds })
    async function quiet(a: Device, b: Device) {
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    }

    type Act = () => Promise<unknown>
    const addHere = async (id: string, extra: Partial<LibraryManga> = {}) => {
        tick()
        await db.manga.put(title(id, { addedAt: Date.now(), updatedAt: Date.now(), ...extra }))
    }
    const fileOf = async (...rows: LibraryManga[]) => {
        const envelope = await exportDatabase()
        return { ...envelope, data: { ...envelope.data, manga: rows } }
    }

    // The newest restore point, kept outside the harness, which does not carry them between steps.
    async function newestPoint(): Promise<Act> {
        const backup = structuredClone((await db.backups.toArray()).at(-1)!)
        return async () => {
            tick()
            await db.backups.put(structuredClone(backup))
            return dataSyncSettingsHandlers["data:backup:restore"]!(
                { type: "data:backup:restore", id: backup.id! } as never,
                ctx
            )
        }
    }
    const importFile = (file: unknown, resolutions: Record<string, string> = {}) => {
        tick()
        return dataSyncSettingsHandlers["data:import"]!(
            { type: "data:import", envelope: structuredClone(file), resolutions } as never,
            ctx
        )
    }
    // A backup from another app, naming one title added there long ago.
    function readerFile(name: string): string {
        const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))])
        const bytes = (field: number, body: number[]) => [...varint(field * 8 + 2), ...varint(body.length), ...body]
        const text = (field: number, value: string) => bytes(field, [...new TextEncoder().encode(value)])
        const onAniList = bytes(18, [8, 2, ...varint(2 * 8), ...varint(555), ...varint(100 * 8), ...varint(555)])
        const entry = [
            ...varint(8),
            1,
            ...text(2, "/d"),
            ...text(3, name),
            ...varint(13 * 8),
            ...varint(1.6e12),
            ...onAniList
        ]
        return btoa(String.fromCharCode(...bytes(1, entry)))
    }
    const importReader = (name: string) => {
        tick()
        return importHandlers["import:reader"]!(
            { type: "import:reader", format: "mihon", dataB64: readerFile(name) } as never,
            ctx
        )
    }
    const IMPORTED = "anilist:manga:555"

    const REMOVALS = {
        "Clear library": { gone: ["x", "y"], act: () => clearHere() },
        "removing one title": { gone: ["x"], act: () => removeHere("x") },
        "a merge": {
            gone: ["x"],
            act: () => {
                tick()
                return libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: "y", loserIds: ["x"] } as never,
                    ctx
                )
            }
        }
    }
    const removals = (Object.keys(REMOVALS) as (keyof typeof REMOVALS)[]).flatMap(how =>
        SEEDS.map(seed => ({ how, seed }))
    )

    it.each(removals)("$how, synced, then restored: every title stays (seed $seed)", async ({ how, seed }) => {
        const random = rng(seed)
        const [a, b] = await startWith(
            title("x", { notes: "mine", rating: 5, lastReadChapterNumber: 9, lastReadAt: Date.now() }),
            title("y")
        )
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
            await REMOVALS[how].act()
        })
        await sync(a)
        for (const gone of REMOVALS[how].gone) expect(live()).not.toContain(gone)
        if (random() < 0.5) await sync(b)
        await on(a, async () => {
            expect(await restore()).toEqual({ manga: 2, chapters: 0, skipped: [] })
            if (random() < 0.5) await restore()
        })
        for (const device of shuffle([a, b, a, b], random)) await sync(device)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        for (const device of [a, b]) {
            expect(
                device.manga.find(m => m.id === "x"),
                device.name
            ).toMatchObject({
                notes: "mine",
                rating: 5,
                lastReadChapterNumber: 9
            })
        }
        await quiet(a, b)
    })

    it.each(["before", "after"] as const)(
        "a removed title imported from a file %s another device saw the removal stays",
        async when => {
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const file = await on(a, () => exportDatabase())
            await on(a, () => removeHere("x"))
            await sync(a)
            if (when === "after") await sync(b)
            await on(a, () => importFile(file))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held("x", "y"))
            expect(b.manga.find(m => m.id === "x")).toMatchObject({ notes: "mine" })
            await quiet(a, b)
        }
    )

    it("a title removed and imported again from another app's backup stays, however old its date there", async () => {
        const [a, b] = await startWith(title("y"))
        await on(a, () => importReader("Imported Title"))
        await converge(a, b)
        await on(a, () => removeHere(IMPORTED))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("y"))
        await on(a, () => importReader("Imported Title"))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(IMPORTED, "y"))
        await quiet(a, b)
    })

    it("restored before the removal went out: another device's edit made meanwhile is kept", async () => {
        const [a, b] = await startWith(title("x", { rating: 2 }), title("y"))
        await on(b, () => rateHere("x", 5))
        await sync(b)
        await on(a, async () => {
            await clearHere()
            const restore = await newestPoint()
            await restore()
            expect(await getTombstones()).toEqual({})
        })
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        for (const device of [a, b]) expect(device.manga.find(m => m.id === "x")?.rating, device.name).toBe(5)
        await quiet(a, b)
    })

    it("restored while the removal's answer is still missing: the titles stay", async () => {
        const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            await clearHere()
            restore = await newestPoint()
        })
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(live()).toEqual([])
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        await quiet(a, b)
    })

    it("a title removed on another device after the restore stays removed", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        let restore = async (): Promise<unknown> => undefined
        await on(a, async () => {
            await clearHere()
            restore = await newestPoint()
        })
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        await on(b, () => removeHere("x"))
        for (const device of [b, a, b]) await sync(device)
        expect(everywhere(a, b)).toEqual(held("y"))
        await quiet(a, b)
    })

    // What another device added is never taken off the account by a restore here.
    it.each(["undone before a sync", "undone after a sync"] as const)(
        "undoing an import leaves a title another device had added itself (%s)",
        async when => {
            const [a, b] = await startWith(title("t"))
            await on(b, () => addHere("n1", { notes: "B's own", rating: 5 }))
            await sync(b)
            let undo: Act = async () => undefined
            await on(a, async () => {
                await importFile(await fileOf(title("t"), title("n1")))
                undo = await newestPoint()
            })
            if (when === "undone after a sync") await converge(a, b)
            await on(a, undo)
            await converge(a, b)
            expect(b.manga.find(m => m.id === "n1")).toMatchObject({ notes: "B's own" })
            expect(everywhere(a, b)).toEqual(held("n1", "t"))
        }
    )

    it.each(["restore", "import merge", "import overwrite"] as const)(
        "a removed title added by hand again survives a %s before the next sync",
        async how => {
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            let restore: Act = async () => undefined
            let file: unknown
            await on(a, async () => {
                tick()
                await createBackup("auto")
                restore = await newestPoint()
                file = await exportDatabase()
            })
            await on(a, () => clearHere())
            await converge(a, b)
            expect(live()).toEqual([])
            await on(a, () => addHere("x"))
            if (how === "restore") await on(a, restore)
            else await on(a, () => importFile(file, how === "import overwrite" ? { x: "overwrite" } : {}))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held("x", "y"))
        }
    )

    const READ = { rating: 2, lastReadChapterNumber: 9, lastReadAt: 1_700_000_000_000 }
    const heldBy = (devices: Device[]) =>
        devices.map(d => {
            const x = d.manga.find(m => m.id === "x")
            return [x?.rating, x?.notes, x?.lastReadChapterNumber]
        })
    const editOnB = async () => {
        await rateHere("x", 5)
        tick()
        await setMangaNote("x", "from B")
        await readHere("x", 30)
    }

    it.each(SEEDS)(
        "removed, added by hand and restored before a sync: what another device wrote meanwhile stays (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", READ), title("y"))
            const restore = await on(a, async () => {
                tick()
                await createBackup("auto")
                return newestPoint()
            })
            await on(b, editOnB)
            if (random() < 0.7) await sync(b)
            await on(a, () => removeHere("x"))
            await on(a, () => addHere("x"))
            await on(a, restore)
            if (random() < 0.5) await on(a, restore)
            await (random() < 0.5 ? converge(a, b) : converge(b, a))
            await converge(a, b)
            expect(heldBy([a, b])).toEqual([
                [5, "from B", 30],
                [5, "from B", 30]
            ])
            await quiet(a, b)
        }
    )

    it.each(SEEDS.flatMap(seed => (["cut off", "unanswered"] as const).map(push => [push, seed] as const)))(
        "a removal that lost to another device's edit and a push that was %s: later edits still arrive (seed %i)",
        async (push, seed) => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", READ), title("y"))
            await on(b, () => removeHere("x"))
            await on(b, () => rateHere("y", 3))
            await on(a, async () => {
                tick()
                await setMangaNote("x", "from A")
            })
            await sync(a)
            const serve = fetchMock.getMockImplementation()!
            if (push === "unanswered") account.loseNextAnswer = true
            else {
                fetchMock.mockImplementation(async (url, init) =>
                    init?.method === "POST" ? json({ error: "bad gateway" }, 502) : serve(url, init)
                )
            }
            tick()
            expect((await on(b, () => runAccountSync())).syncProblem).toBe("failed")
            fetchMock.mockImplementation(serve)
            account.loseNextAnswer = false
            await on(a, () => readHere("x", 30))
            await (random() < 0.5 ? converge(a, b) : converge(b, a))
            await converge(a, b)
            expect(heldBy([a, b]).map(([, notes, read]) => [notes, read])).toEqual([
                ["from A", 30],
                ["from A", 30]
            ])
            await quiet(a, b)
        }
    )

    it("removed, added by hand and imported before a sync: another device's note and progress stay", async () => {
        const [a, b] = await startWith(title("x", READ), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(b, editOnB)
        await sync(b)
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        await on(a, () => importFile(file))
        await converge(a, b)
        for (const [, notes, read] of heldBy([a, b])) expect([notes, read]).toEqual(["from B", 30])
        await quiet(a, b)
    })

    it("removed and added by hand, then restored to a point made after that: it still starts over", async () => {
        const [a, b] = await startWith(title("x", { ...READ, notes: "old" }), title("y"))
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        const restore = await on(a, async () => {
            tick()
            await createBackup("auto")
            return newestPoint()
        })
        await on(a, restore)
        await converge(a, b)
        expect(heldBy([a, b])).toEqual([
            [undefined, undefined, undefined],
            [undefined, undefined, undefined]
        ])
        await quiet(a, b)
    })

    it("a title whose copy in the file is skipped still starts over", async () => {
        const [a, b] = await startWith(title("x", { ...READ, notes: "old" }), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        await on(a, () => importFile(file, { x: "skip" }))
        await converge(a, b)
        for (const [rating, notes] of heldBy([a, b])) expect([rating, notes]).toEqual([undefined, undefined])
        await quiet(a, b)
    })

    it.each(["the same device", "another device"] as const)(
        "a point from before a title moved to another site, restored on %s, does not leave it twice",
        async where => {
            const [a, b] = await startWith(title("x"), title("y"))
            const device = where === "the same device" ? a : b
            let restore: Act = async () => undefined
            await on(device, async () => {
                tick()
                await createBackup("auto")
                restore = await newestPoint()
            })
            await on(a, async () => {
                tick()
                await relinkHere("x")
                // The site's own name for it; the other device only has the name to go by.
                if (device === b) await db.manga.update("other:manga:n", { normalizedTitle: "title x" })
            })
            await converge(a, b)
            expect(live()).toEqual(["other:manga:n", "y"])
            for (let again = 0; again < 2; again++) {
                await on(device, restore)
                await converge(a, b)
                expect(everywhere(a, b)).toEqual(held("other:manga:n", "y"))
            }
            await quiet(a, b)
        }
    )

    it("restoring over an unsent move does not lose a title the point never held", async () => {
        const [a, b] = await startWith(title("t"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        await on(a, () => addHere("n1", { notes: "mine" }))
        await converge(a, b)
        await on(a, async () => {
            tick()
            await relinkHere("n1")
        })
        await on(a, restore)
        await converge(a, b)
        expect(live()).toHaveLength(2)
    })

    it("a point from before a site was added does not leave its title twice", async () => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        const at = (source: string) => ({
            sourceId: source,
            sourceMangaId: "s",
            mangaUrl: "https://reader.example/manga/s",
            sourceUrl: "https://reader.example/manga/s/chapter-1"
        })
        const FROM = "detected:reader.example:manga:s"
        const TO = "reader.example:manga:s"
        const [a, b] = await startWith(title(FROM, at("detected:reader.example")), title("y"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
            tick()
            const moves: [string, string][] = []
            await promoteDetectedManga("detected:reader.example", "reader.example", undefined, (f, t) =>
                moves.push([f, t])
            )
            for (const [f, t] of moves) await recordTombstone(f, t)
        })
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(TO, "y"))
        await on(a, restore)
        await converge(a, b)
        await converge(a, b)
        expect(live()).toHaveLength(2)
    })

    it("a title removed and added again, then restored after the removal's answer was lost, stays", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        let restore: Act = async () => undefined
        await on(a, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("x"))
        account.loseNextAnswer = true
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
    })

    async function pointOf(device: Device): Promise<Act> {
        let restore: Act = async () => undefined
        await on(device, async () => {
            tick()
            await createBackup("auto")
            restore = await newestPoint()
        })
        return restore
    }
    const N = "other:manga:n"
    const moveHere = async (id: string) => {
        tick()
        await relinkHere(id)
    }
    const mergeHere = async (primaryId: string, ...loserIds: string[]) => {
        tick()
        await libraryHandlers["library:merge"]!({ type: "library:merge", primaryId, loserIds } as never, ctx)
    }

    it("keeps a restored title whose name another AniList work in the library shares", async () => {
        const same = { title: "Monster", normalizedTitle: "monster" }
        const [a, b] = await startWith(title("x", { ...same, anilistId: 1, notes: "mine" }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, () => addHere("z", { ...same, anilistId: 2 }))
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y", "z"))
    })

    it("keeps an imported title whose name another AniList work in the library shares", async () => {
        const same = { title: "Monster", normalizedTitle: "monster" }
        const [a, b] = await startWith(title("x", { ...same, anilistId: 1 }), title("y"))
        const file = await on(a, () => exportDatabase())
        await on(a, () => removeHere("x"))
        await on(a, () => addHere("z", { ...same, anilistId: 2 }))
        await converge(a, b)
        await on(a, () => importFile(file))
        expect(ids(a)).toEqual(["x", "y", "z"])
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y", "z"))
    })

    it.each(["moved onto it", "added by hand, then merged into it"] as const)(
        "a title %s after its removal still starts over when a file made after that is imported",
        async how => {
            const now = Date.now()
            const old = { sourceId: "other", sourceMangaId: "n", notes: "old", lastReadChapterNumber: 50 }
            const [a, b] = await startWith(
                title(N, { ...old, lastReadAt: now - 1e6 }),
                title("x", { notes: "x", lastReadChapterNumber: 9, lastReadAt: now - 1e9, addedAt: now - 1e9 })
            )
            await on(a, () => removeHere(N))
            if (how === "moved onto it") await on(a, () => moveHere("x"))
            else {
                await on(a, () => addHere(N, { sourceId: "other", sourceMangaId: "n" }))
                await on(a, () => mergeHere(N, "x"))
            }
            const file = await on(a, () => exportDatabase())
            await on(a, () => importFile(file))
            await converge(a, b)
            expect(everywhere(a, b)).toEqual(held(N))
            for (const device of [a, b]) {
                const read = device.manga.find(m => m.id === N)
                expect([read?.lastReadChapterNumber, read?.notes]).toEqual([9, "x"])
            }
        }
    )

    it("does not bring back a title moved and then removed here when an unrelated file is imported", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        await on(a, () => moveHere("x"))
        await on(a, () => removeHere(N))
        await on(a, async () => importFile(await fileOf(title("unrelated"))))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("unrelated", "y"))
    })

    it("does not bring back titles merged and then cleared here when an unrelated file is imported", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        await on(a, () => mergeHere("y", "x"))
        await on(a, () => clearHere())
        await on(a, async () => importFile(await fileOf(title("unrelated"))))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("unrelated"))
    })

    it("has the series once when its second move was never sent", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(live()).toEqual([N, "y"])
        await on(a, async () => {
            await addHere("m")
            await mergeHere("m", N)
        })
        await on(a, restore)
        await converge(a, b)
        const series = live().filter(i => i !== "y")
        expect(series, JSON.stringify(everywhere(a, b))).toHaveLength(1)
    })

    it("has a moved series once after two restores in a row before a sync", async () => {
        const [a, b] = await startWith(title("y"))
        const older = await pointOf(a)
        await on(a, () => addHere("x"))
        const newer = await pointOf(a)
        await converge(a, b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(live()).toEqual([N, "y"])
        await on(a, older)
        await on(a, newer)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
    })

    it("has the series once when another device moved it to a site that spells the name differently", async () => {
        const [a, b] = await startWith(title("x", { workId: "W1" }), title("y"))
        const restore = await pointOf(b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
        const onB = b.manga.find(m => m.id === N)!
        expect(onB.title).toBe("Title x")
        await on(b, restore)
        await converge(a, b)
        expect(everywhere(a, b), `N on B: ${onB.title} / ${onB.normalizedTitle}`).toEqual(held(N, "y"))
    })

    it("keeps the series when its replacement was removed and added again before the restore", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        await on(a, () => removeHere(N))
        await on(a, () => addHere(N))
        await on(a, restore)
        await converge(a, b)
        expect(
            live().filter(i => i !== "y"),
            JSON.stringify(everywhere(a, b))
        ).toHaveLength(1)
    })

    it("leaves a title removed and added again on the account when the point does not hold it", async () => {
        const [a, b] = await startWith(title("t"))
        const restore = await pointOf(a)
        await on(a, () => addHere("n1", { notes: "mine" }))
        await converge(a, b)
        await on(a, () => removeHere("n1"))
        await on(a, () => addHere("n1"))
        await on(a, restore)
        await converge(a, b)
        expect(live()).toEqual(["n1", "t"])
    })

    it("keeps a title, notes included, whose unsent merge the restore undoes", async () => {
        const [a, b] = await startWith(title("y"))
        const restore = await pointOf(a)
        await on(a, () => addHere("x", { notes: "mine", rating: 5 }))
        await converge(a, b)
        await on(a, () => mergeHere("y", "x"))
        await on(a, restore)
        await converge(a, b)
        const notes = [...account.live().values()].map(row => row["notes"])
        expect({ live: live(), notes }).toEqual({ live: ["x", "y"], notes: expect.arrayContaining(["mine"]) })
    })

    it("keeps a removed title when the one with its name never reached the account", async () => {
        const [a, b] = await startWith(title("x"), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, () => addHere("z", { title: "Title x", normalizedTitle: "title x" }))
        account.duringNextPush = async () => {
            throw new Error("network")
        }
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        expect(live()).toEqual(["y"])
        await on(a, restore)
        await converge(a, b)
        expect(
            live().filter(i => i !== "y"),
            JSON.stringify(everywhere(a, b))
        ).toHaveLength(1)
    })

    it("keeps when a restored title was last read", async () => {
        const at = Date.now() - 1e9
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: at }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => clearHere())
        await converge(a, b)
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => d.manga.find(m => m.id === "x")?.lastReadAt)).toEqual([at, at])
    })

    it("forgets a merge once a restore has undone it", async () => {
        const [a, b] = await startWith(title("x"))
        const old = await pointOf(a)
        await on(a, () => addHere("y"))
        const both = await pointOf(a)
        await converge(a, b)
        await on(a, () => mergeHere("y", "x"))
        await converge(a, b)
        await on(a, both)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
        await on(a, () => removeHere("x"))
        await converge(a, b)
        await on(a, old)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held("x", "y"))
    })

    it("many removals do not push out where a title moved to", async () => {
        const [a] = await startWith(title("x"), title("y"))
        await on(a, async () => {
            const { getMovedTitles, recordTombstone, recordTombstones } = await import("./account")
            await recordTombstone("x", "y")
            await recordTombstones(Array.from({ length: 2100 }, (_, i) => `gone:${i}`))
            const moved = await getMovedTitles()
            expect(moved["x"]).toBe("y")
            expect(Object.keys(moved)).toHaveLength(2000)
            expect(moved["gone:2099"]).toBe("")
        })
    })

    it("a removal taken back after a failed merge leaves no moved record", async () => {
        const [a] = await startWith(title("x"), title("y"))
        await on(a, async () => {
            const { removeEverywhere } = await import("./account")
            await removeEverywhere(
                async () => ["x"],
                "y",
                async () => {
                    throw new Error("no")
                }
            ).catch(() => undefined)
            expect((await fakeBrowser.storage.local.get())["accountMovedTitles"] ?? {}).toEqual({})
        })
    })

    const X = (device: Device, id = "x") => device.manga.find(m => m.id === id)
    const libAdd = (id: string) => {
        tick()
        vi.mocked(listChaptersForSource).mockResolvedValue([] as never)
        return libraryHandlers["library:add"]!(
            {
                type: "library:add",
                sourceId: "demo",
                sourceMangaId: id,
                title: `Title ${id}`,
                mangaUrl: `https://demo.example/manga/${id}`
            } as never,
            ctx
        )
    }

    it.each(["library:add", "another app's file"] as const)(
        "a title a restore took out, added again by %s before the sync, keeps its notes, rating and progress",
        async how => {
            const id = how === "library:add" ? "demo:manga:x" : "anilist:manga:555"
            const at = Date.now() - 1e8
            const [a, b] = await startWith(title("y"))
            const restore = await pointOf(a)
            await on(a, () =>
                addHere(id, {
                    notes: "mine",
                    rating: 5,
                    lastReadChapterNumber: 9,
                    lastReadAt: at,
                    categories: ["fav"],
                    ...(how === "library:add" ? {} : { anilistId: 555 })
                })
            )
            await converge(a, b)
            await on(a, restore)
            expect(ids(a)).toEqual(["y"])
            await on(a, () => (how === "library:add" ? libAdd("x") : importReader("Imported Title")))
            expect(ids(a)).toContain(id)
            await converge(a, b)
            for (const d of [a, b])
                expect(X(d, id), d.name).toMatchObject({
                    notes: "mine",
                    rating: 5,
                    lastReadChapterNumber: 9,
                    categories: ["fav"]
                })
        }
    )

    it.each(["bad file", "missing backup"] as const)("a failed %s does not lose an edit not sent yet", async how => {
        const [a, b] = await startWith(title("x", { rating: 2 }), title("y"))
        await on(a, () => rateHere("x", 5))
        await on(b, async () => {
            tick()
            await setMangaNote("x", "from B")
        })
        await sync(b)
        tick()
        await on(a, async () => {
            const run =
                how === "bad file"
                    ? importFile({ nope: 1 })
                    : dataSyncSettingsHandlers["data:backup:restore"]!(
                          { type: "data:backup:restore", id: 999 } as never,
                          ctx
                      )
            await expect(run).rejects.toThrow()
        })
        await converge(a, b)
        expect([X(a)?.rating, X(b)?.rating, X(a)?.notes]).toEqual([5, 5, "from B"])
    })

    it.each([true, false])(
        "removed to start over, then a series moved onto its id: 9 everywhere (B synced first: %s)",
        async seen => {
            const t = Date.now()
            const [a, b] = await startWith(
                title(N, { lastReadChapterNumber: 50, lastReadAt: t - 1e6, sourceId: "other", sourceMangaId: "n" }),
                title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 })
            )
            await on(a, () => removeHere(N))
            await sync(a)
            if (seen) await sync(b)
            await on(a, () => moveHere("x"))
            await converge(a, b)
            expect([X(a, N), X(b, N)].map(row => row?.lastReadChapterNumber)).toEqual([9, 9])
        }
    )

    it.each([true, false])(
        "removed and added again to start over, then an old copy merged in (B synced first: %s)",
        async seen => {
            const t = Date.now()
            const [a, b] = await startWith(
                title("n", { lastReadChapterNumber: 50, lastReadAt: t - 1e6 }),
                title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 })
            )
            await on(a, () => removeHere("n"))
            await sync(a)
            if (seen) await sync(b)
            await on(a, () => addHere("n"))
            await on(a, () => mergeHere("n", "x"))
            await converge(a, b)
            expect([a, b].map(d => X(d, "n")?.lastReadChapterNumber)).toEqual([9, 9])
        }
    )

    it.each(["none", "paused", "planning"] as const)(
        "a status set on B after the removal, unsent, survives A's restore (status at the point: %s)",
        async was => {
            const t = Date.now()
            const [a, b] = await startWith(
                title("x", {
                    rating: 1,
                    ...(was === "none" ? {} : { readingStatus: was }),
                    ...(was === "paused" ? { readingStatusUpdatedAt: t - 1e9 } : {})
                }),
                title("y")
            )
            const restore = await pointOf(a)
            await on(a, () => removeHere("x"))
            await sync(a)
            await on(b, async () => {
                tick()
                await titles.setReadingStatus("x", "dropped")
                await rateHere("x", 5)
            })
            await on(a, restore)
            await converge(a, b)
            expect([a, b].map(d => [X(d)?.rating, X(d)?.readingStatus])).toEqual([
                [5, "dropped"],
                [5, "dropped"]
            ])
        }
    )

    it("a chapter read on B after the removal, unsent, survives A's restore", async () => {
        const t = Date.now()
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await sync(a)
        await on(b, () => readHere("x", 12))
        const at = X(b)!.lastReadAt
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => [X(d)?.lastReadChapterNumber, X(d)?.lastReadAt])).toEqual([
            [12, at],
            [12, at]
        ])
    })

    it("progress lowered on B after the removal, unsent, survives A's restore", async () => {
        const t = Date.now()
        const [a, b] = await startWith(title("x", { lastReadChapterNumber: 9, lastReadAt: t - 1e9 }), title("y"))
        const restore = await pointOf(a)
        await on(a, () => removeHere("x"))
        await sync(a)
        await on(b, async () => {
            tick()
            await titles.setChapterNumbers("x", { lastReadChapterNumber: 3 })
        })
        await on(a, restore)
        await converge(a, b)
        expect([a, b].map(d => X(d)?.lastReadChapterNumber)).toEqual([3, 3])
    })

    it("a moved series is there once after two restores with a sync cut off between them", async () => {
        const [a, b] = await startWith(title("y"))
        const older = await pointOf(a)
        await on(a, () => addHere("x", { notes: "mine" }))
        const newer = await pointOf(a)
        await converge(a, b)
        await on(a, () => moveHere("x"))
        await converge(a, b)
        await on(a, older)
        const real = fetchMock.getMockImplementation()!
        fetchMock.mockImplementation(async (u, init) =>
            String(u).includes("/v2") ? json({ error: "x" }, 502) : real(u, init)
        )
        tick()
        expect((await on(a, () => runAccountSync())).syncProblem).toBe("failed")
        fetchMock.mockImplementation(real)
        await on(a, newer)
        await converge(a, b)
        expect(everywhere(a, b)).toEqual(held(N, "y"))
    })

    // x and its copy N on another site are one series, y another. Device B only syncs.
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
        "moved, merged, removed and restored in any order keeps the series the last step left (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const withX = await pointOf(a)
            const file = await on(a, () => exportDatabase())
            const log: string[] = []
            let followed = true
            let moves = 0
            for (let i = 0; i < 12; i++) {
                const series = ids(a).find(id => id !== "y")
                const roll = random()
                if (roll < 0.4) {
                    await sync(random() < 0.7 ? a : b)
                    log.push("sync")
                } else if (series === "x" && roll < 0.6) {
                    await on(a, () => moveHere("x"))
                    moves++
                    log.push("move")
                } else if (series && roll < 0.75) {
                    await on(a, () => removeHere(series))
                    followed = false
                    log.push(`remove ${series}`)
                } else {
                    const restores = roll < 0.9
                    await on(a, restores ? withX : () => importFile(file))
                    followed = true
                    log.push(restores ? "restore" : "import")
                }
            }
            await converge(a, b)
            await converge(a, b)
            const left = live().filter(id => id !== "y")
            expect(live(), log.join(", ")).toContain("y")
            if (followed) expect(left.length, log.join(", ")).toBeGreaterThan(0)
            else expect(left, log.join(", ")).toEqual([])
            if (moves === 0) expect(left.length, log.join(", ")).toBeLessThan(2)
            expect(everywhere(a, b), log.join(", ")).toEqual(held(...live()))
        }
    )

    // Whatever was done to x last decides.
    it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
        "removed, restored, imported and rated in any order on both devices (seed %i)",
        async seed => {
            const random = rng(seed)
            account.pageSize = 1 + (seed % 3)
            const [a, b] = await startWith(title("x", { notes: "mine" }), title("y"))
            const points = new Map<Device, { restore: Act; file: unknown }>()
            for (const d of [a, b])
                await on(d, async () => {
                    tick()
                    await createBackup("auto")
                    points.set(d, { restore: await newestPoint(), file: await exportDatabase() })
                })
            let here = true
            const log: string[] = []
            for (let i = 0; i < 14; i++) {
                const d = random() < 0.5 ? a : b
                const has = d.manga.some(m => m.id === "x")
                const roll = random()
                if (roll < 0.35) {
                    if (random() < 0.2) {
                        account.loseNextAnswer = true
                        tick()
                        await on(d, () => runAccountSync())
                        account.loseNextAnswer = false
                        log.push(`${d.name} sync lost`)
                    } else {
                        await sync(d)
                        log.push(`${d.name} sync`)
                    }
                } else if (has) {
                    if (roll < 0.75) {
                        await on(d, () => removeHere("x"))
                        here = false
                        log.push(`${d.name} remove`)
                    } else {
                        await on(d, () => rateHere("x", 1 + Math.floor(random() * 5)))
                        log.push(`${d.name} rate`)
                    }
                } else {
                    here = true
                    if (roll < 0.7) {
                        await on(d, points.get(d)!.restore)
                        log.push(`${d.name} restore`)
                    } else {
                        await on(d, () => importFile(points.get(d)!.file))
                        log.push(`${d.name} import`)
                    }
                }
            }
            await converge(a, b)
            await converge(a, b)
            expect(everywhere(a, b), log.join(", ")).toEqual(here ? held("x", "y") : held("y"))
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, log.join(", ")).toBe(sent)
        }
    )
})

// The startup repair removes a placeholder older versions made, named after the site, only when every chapter in
// it is already on another title, read there where it is read here. It never writes to that title. It decides
// before its backup, so another device's edit pulled meanwhile, or a removal made there, must be what both
// devices and the account end on.
describe("a placeholder named after a site, repaired on one device while the other changes it", () => {
    const HOST = "stub-reader.example"
    const CHAPTER = "d4de9439-f8b7-44f2-9d50-8dc6ecc50900"
    const ORIGIN = `https://${HOST}`
    const STUB = `stubsite:manga:/chapter/${CHAPTER}/1`
    const REAL = "stubsite:manga:real"
    const placeholder = (): LibraryManga => ({
        id: STUB,
        title: HOST,
        normalizedTitle: HOST,
        sourceId: "stubsite",
        sourceUrl: `${ORIGIN}/chapter/${CHAPTER}/1`,
        mangaUrl: ORIGIN,
        authors: [],
        status: "unknown",
        lastReadChapterId: `${STUB}:ext:1`,
        lastReadAt: Date.now(),
        addedAt: Date.now(),
        updatedAt: Date.now()
    })
    const real = (): LibraryManga => ({
        id: REAL,
        title: "Real Title",
        normalizedTitle: "real title",
        sourceId: "stubsite",
        sourceMangaId: "real",
        sourceUrl: `${ORIGIN}/title/real`,
        mangaUrl: `${ORIGIN}/title/real`,
        authors: [],
        status: "unknown",
        lastReadChapterNumber: 5,
        lastReadAt: Date.now(),
        addedAt: Date.now(),
        updatedAt: Date.now()
    })

    // The harness keeps no chapter rows between steps, so the placeholder's read chapter, and the real title's
    // read chapter at the same address, are laid down each time on the titles the device still has.
    async function seedChapterRows() {
        if (await db.manga.get(STUB)) {
            const id = `${STUB}:ext:1`
            await db.chapters.put({
                id,
                mangaId: STUB,
                sourceId: "stubsite",
                title: "External chapter",
                url: `${ORIGIN}/chapter/${CHAPTER}`,
                sortKey: Number.POSITIVE_INFINITY
            })
            await db.progress.put({
                mangaId: STUB,
                chapterId: id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 1
            })
        }
        if (await db.manga.get(REAL)) {
            const id = `stubsite:chapter:${CHAPTER}`
            await db.chapters.put({
                id,
                mangaId: REAL,
                sourceId: "stubsite",
                title: "Chapter 5",
                url: `${ORIGIN}/chapter/${CHAPTER}`,
                sortKey: 5
            })
            await db.progress.put({
                mangaId: REAL,
                chapterId: id,
                pageIndex: 3,
                pageCount: 20,
                completed: true,
                updatedAt: 2
            })
        }
    }

    const repairOn = (device: Device) =>
        on(device, async () => {
            tick()
            await seedChapterRows()
            await repairSiteWideStubs()
        })

    beforeEach(() => {
        vi.mocked(resolveChapterUrl).mockClear()
    })

    afterEach(() => {
        backupWindow.during = undefined
        expect(vi.mocked(resolveChapterUrl), "the repair opened a chapter page").not.toHaveBeenCalled()
    })

    it.each([
        {
            edit: "renamed",
            change: () =>
                titles.setSeriesDetails(STUB, {
                    name: { title: "My series", normalizedTitle: "my series" }
                })
        },
        { edit: "rated", change: () => rateHere(STUB, 4) }
    ])("an edit B syncs while A's repair takes its backup survives everywhere ($edit)", async ({ edit, change }) => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, change)
        await sync(b)
        const realBefore = account.live().get(REAL)

        backupWindow.during = async () => {
            const profile = await runAccountSync()
            expect(profile.syncProblem).toBeUndefined()
        }
        await repairOn(a)
        await converge(a, b)

        const want = edit === "renamed" ? { title: "My series" } : { title: HOST, rating: 4 }
        const got = (row: unknown) => {
            const r = (row ?? {}) as Record<string, unknown>
            return edit === "renamed" ? { title: r["title"] } : { title: r["title"], rating: r["rating"] }
        }
        expect({
            a: got(a.manga.find(m => m.id === STUB)),
            b: got(b.manga.find(m => m.id === STUB)),
            account: got(account.live().get(STUB))
        }).toEqual({ a: want, b: want, account: want })
        expect(account.live().get(REAL), "the repair wrote to the real title").toEqual(realBefore)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)(
        "rated on B in any order against A's repair, it stays with its rating everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle(
                [
                    async () => {
                        await on(b, () => rateHere(STUB, 4))
                        await sync(b)
                    },
                    () => repairOn(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await converge(a, b)

            const rating = (row: unknown) => (row as Record<string, unknown> | undefined)?.["rating"]
            expect({
                a: rating(a.manga.find(m => m.id === STUB)),
                b: rating(b.manga.find(m => m.id === STUB)),
                account: rating(account.live().get(STUB))
            }).toEqual({ a: 4, b: 4, account: 4 })
            for (const device of [a, b]) await settled(device)
        }
    )

    it("rated on B and pulled by A before A's repair runs, it stays with its rating everywhere", async () => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, () => rateHere(STUB, 4))
        await sync(b)
        await sync(a)
        await repairOn(a)
        await converge(a, b)

        const rating = (row: unknown) => (row as Record<string, unknown> | undefined)?.["rating"]
        expect({
            a: rating(a.manga.find(m => m.id === STUB)),
            b: rating(b.manga.find(m => m.id === STUB)),
            account: rating(account.live().get(STUB))
        }).toEqual({ a: 4, b: 4, account: 4 })
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)(
        "placeholder removed on B in any order against A's repair, it does not come back (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle(
                [
                    async () => {
                        await on(b, () => removeHere(STUB))
                        await sync(b)
                    },
                    () => repairOn(a),
                    () => sync(a)
                ],
                random
            )
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === STUB),
                b: b.manga.some(m => m.id === STUB),
                account: account.live().has(STUB)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    // A device whose real title lists none of the placeholder's chapters yet, on a site the extension can read:
    // the repair still opens nothing and writes nothing, so B's removal of the real title is not undone.
    it.each(SEEDS)(
        "B removes the real title while A's repair could read the site: the removal wins everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            vi.mocked(findSource).mockReturnValue({
                manifest: { id: "stubsite", name: "Stub" },
                match: () => "chapter",
                parseMangaUrl: () => null
            } as never)
            vi.mocked(resolveChapterUrl).mockImplementation(async (url: string) => {
                const chapter = new URL(url).pathname.split("/")[2]!
                return {
                    manga: { manga: real(), sourceId: "stubsite", sourceMangaId: "real", url: `${ORIGIN}/title/real` },
                    chapter: {
                        id: `stubsite:chapter:${chapter}`,
                        mangaId: REAL,
                        sourceId: "stubsite",
                        title: "Chapter 5",
                        url,
                        sortKey: 5
                    },
                    pages: []
                } as never
            })
            const repairWithoutRealChapters = () =>
                on(a, async () => {
                    tick()
                    if (await db.manga.get(STUB)) {
                        await db.chapters.put({
                            id: `${STUB}:ext:1`,
                            mangaId: STUB,
                            sourceId: "stubsite",
                            title: "External chapter",
                            url: `${ORIGIN}/chapter/${CHAPTER}/1`,
                            sortKey: Number.POSITIVE_INFINITY
                        })
                    }
                    await repairSiteWideStubs()
                })
            const steps = shuffle([repairWithoutRealChapters, () => sync(a)], random)
            await on(b, () => removeHere(REAL))
            await sync(b)
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === REAL),
                b: b.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)(
        "B removes the real title in any order against A's repair: the removal wins everywhere (seed %i)",
        async seed => {
            const random = rng(seed)
            const [a, b] = await startWith(placeholder(), real())
            const steps = shuffle([() => repairOn(a), () => sync(a)], random)
            await on(b, () => removeHere(REAL))
            await sync(b)
            for (const step of steps) await step()
            await converge(a, b)

            expect({
                a: a.manga.some(m => m.id === REAL),
                b: b.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            }).toEqual({ a: false, b: false, account: false })
            for (const device of [a, b]) await settled(device)
        }
    )

    it("B removes the real title and A pulls it during the repair's backup: the placeholder stays with its reading", async () => {
        const [a, b] = await startWith(placeholder(), real())
        await on(b, () => removeHere(REAL))
        await sync(b)

        backupWindow.during = async () => {
            await runAccountSync()
        }
        await repairOn(a)
        await converge(a, b)

        expect({
            real: {
                a: a.manga.some(m => m.id === REAL),
                account: account.live().has(REAL)
            },
            placeholder: a.manga.some(m => m.id === STUB)
        }).toEqual({ real: { a: false, account: false }, placeholder: true })
        for (const device of [a, b]) await settled(device)
    })
})

// Version 0.35.3 cut "Online" off a name when the address did not spell it. The whole name is for new titles only.
describe("a name an older version cut, on two devices", () => {
    const pageUrl = "https://demo.example/novel/4821-sword-world-online/chapter-5"
    const nameIt = (mangaId: string) => {
        tick()
        const signals = { url: pageUrl, ogTitle: "Sword World Online Chapter 5", heading: "Sword World Online" }
        const executeScript = async () => [{ result: signals }]
        vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript } })
        return nameTitleFromPage({ tabId: 1, pageUrl, mangaId, sourceMangaId: "4821-sword-world-online" }).finally(() =>
            vi.stubGlobal("browser", fakeBrowser)
        )
    }
    const row = (named: string) =>
        title("sword", {
            title: named,
            normalizedTitle: named.toLowerCase(),
            sourceMangaId: "4821-sword-world-online",
            mangaUrl: "https://demo.example/novel/4821-sword-world-online"
        })

    it.each(SEEDS)("keeps the cut name everywhere, and sends nothing (seed %i)", async seed => {
        const [a, b] = await startWith(row("Sword World"))
        const sent = account.answers.length
        const steps = [
            () => on(a, () => nameIt("sword")),
            () => on(b, () => nameIt("sword")),
            () => sync(a),
            () => sync(b)
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const rows of [a.manga, b.manga, [...account.rows.values()]]) {
            expect(rows.map(r => r.title)).toEqual(["Sword World"])
        }
        expect(account.answers.length).toBe(sent)
    })

    it.each(SEEDS)("one device still cutting it, the other not: one title, one name (seed %i)", async seed => {
        const [a, b] = await startWith(row("4821 Sword World Online"))
        const cutIt = () => {
            tick()
            return titles.setSeriesDetails("sword", { name: { title: "Sword World", normalizedTitle: "sword world" } })
        }
        const steps = [() => on(a, cutIt), () => on(b, () => nameIt("sword")), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        const names = [a.manga, b.manga, [...account.rows.values()]].map(rows => rows.map(r => r.title))
        expect(names[0]).toHaveLength(1)
        expect(["Sword World", "Sword World Online"]).toContain(names[0]![0])
        expect(names).toEqual([names[0], names[0], names[0]])
        for (const device of [a, b]) await settled(device)
    })
})

describe("one series on two sites, on a device with this version and one that still cuts the name", () => {
    const nameHere = (id = "here", slug = "55511") => {
        tick()
        const pageUrl = `https://demo.example/novel/${slug}/chapter-5`
        const signals = { url: pageUrl, ogTitle: "Sword World Online Chapter 5", heading: "Sword World Online" }
        vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript: async () => [{ result: signals }] } })
        return nameTitleFromPage({ tabId: 1, pageUrl, mangaId: id, sourceMangaId: slug }).finally(() =>
            vi.stubGlobal("browser", fakeBrowser)
        )
    }
    const unnamed = (id = "here", slug = "55511", sourceId = "demo") =>
        title(id, { title: slug, normalizedTitle: slug, sourceMangaId: slug, sourceId })
    const names = (device: Device) => device.manga.map(row => row.title).sort()
    const cutThere = async () => {
        tick()
        await db.manga.put(title("there", { title: "Sword World", normalizedTitle: "sword world", sourceId: "other" }))
    }

    it.each(SEEDS)("is one entry whichever name came first (seed %i)", async seed => {
        const [a, b] = await startWith(title("here", { title: "55511", normalizedTitle: "55511" }))
        const steps = [() => on(a, () => nameHere()), () => on(b, cutThere), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        const both = [
            ["here", "Sword World"],
            ["there", "Sword World"]
        ]
        for (const { manga } of [a, b]) expect(manga.map(row => [row.id, row.title]).sort()).toEqual(both)
        expect([...account.rows.values()].map(row => [row.clientId, row.title]).sort()).toEqual(both)
        for (const device of [a, b]) await settled(device)
    })

    it.each(["A", "a third device"])(
        "a title removed on B stays removed when the cut name comes from %s",
        async from => {
            const [a, b] = await startWith(unnamed())
            await on(a, () => nameHere())
            await converge(a, b)
            await on(b, () => removeHere("here"))
            const c = from === "A" ? a : newDevice("C")
            if (c !== a) await sync(c)
            await on(c, cutThere)
            if (c !== a) await sync(c)
            await sync(a)
            await converge(a, b)
            for (const { manga } of [a, b]) expect(manga.map(row => row.id)).toEqual(["there"])
            const live = [...account.rows.values()].filter(row => !row.deleted)
            expect(live.map(row => row.clientId)).toEqual(["there"])
        }
    )

    it.each(SEEDS)("two sites each named on another device both take the cut name (seed %i)", async seed => {
        const [a, b] = await startWith(unnamed(), unnamed("second", "66611", "second"))
        const steps = [
            () => on(a, () => nameHere()),
            () => on(b, () => nameHere("second", "66611")),
            () => on(a, () => readHere("here", 7)),
            () => sync(a),
            () => sync(b)
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) expect(names(device)).toEqual(["Sword World Online", "Sword World Online"])
        await on(a, cutThere)
        await converge(a, b)
        await converge(a, b)
        for (const device of [a, b]) {
            expect(names(device)).toEqual(["Sword World", "Sword World", "Sword World"])
            expect(device.manga.find(row => row.id === "here")!.lastReadChapterNumber).toBe(7)
            await settled(device)
        }
        expect([...account.rows.values()].map(row => row.title)).toEqual(names(a))
    })

    it("the whole name given back on another device is not cut again", async () => {
        const [a, b] = await startWith(unnamed())
        await on(a, () => nameHere())
        await on(a, cutThere)
        await converge(a, b)
        expect(names(a)).toEqual(["Sword World", "Sword World"])
        await on(b, () => {
            tick()
            const name = { title: "Sword World Online", normalizedTitle: "sword world online" }
            return titles.setSeriesDetails("here", { name })
        })
        await converge(a, b)
        for (const { manga } of [a, b]) {
            expect(manga.find(row => row.id === "here")!.title).toBe("Sword World Online")
        }
    })

    it.each(["A", "B"])("nor when both devices had it from the page, given back on %s", async on_ => {
        const [a, b] = await startWith(unnamed())
        for (const device of [a, b]) await on(device, () => nameHere())
        await converge(a, b)
        await on(a, cutThere)
        await converge(a, b)
        for (const device of [a, b]) expect(names(device)).toEqual(["Sword World", "Sword World"])
        await on(on_ === "A" ? a : b, () => {
            tick()
            const name = { title: "Sword World Online", normalizedTitle: "sword world online" }
            return titles.setSeriesDetails("here", { name })
        })
        await converge(a, b)
        for (const { manga } of [a, b]) {
            expect(manga.find(row => row.id === "here")!.title).toBe("Sword World Online")
        }
    })
})

describe("a title saved with its site's words around the name", () => {
    const SLUG = "lantern-keeper"
    const SAVED = "[Manga]: Manga Lantern Keeper Read"
    const NAME = "Lantern Keeper"
    const named = (name: string) => ({ title: name, normalizedTitle: name.toLowerCase() })
    const saved = (more: Partial<LibraryManga> = {}) =>
        title(SLUG, { ...named(SAVED), sourceMangaId: SLUG, lastReadChapterNumber: 4, lastReadAt: 1, ...more })
    const nameOn = ({ manga }: Device) => manga.find(row => row.id === SLUG)?.title
    const names = (...devices: Device[]) => [...devices.map(nameOn), account.rows.get(SLUG)?.title]
    const clean = (device: Device) =>
        on(device, () => {
            tick()
            return cleanSavedNames()
        })
    const asReleased = async <T>(act: () => Promise<T>): Promise<T> => {
        release.old = true
        return act().finally(() => (release.old = false))
    }
    const syncReleased = (device: Device) => asReleased(() => sync(device))
    // Both devices hold the saved name, synced by 0.35.3.
    const startReleased = async (...rows: LibraryManga[]) => {
        const devices = await asReleased(() => startWith(saved(), ...rows))
        expect(names(...devices)).toEqual([SAVED, SAVED, SAVED])
        return devices
    }
    // A chapter opened on 0.35.3: a name equal to the address is traded for the one its series page has.
    const visitReleased = (device: Device, chapter: number) =>
        on(device, async () => {
            await readHere(SLUG, chapter)
            if ((await db.manga.get(SLUG))!.title === NAME) await titles.setSeriesDetails(SLUG, { name: named(SAVED) })
        })

    it.each(SEEDS)("gets one real name everywhere, with nothing left to send (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const steps = [
            () => clean(a),
            () => clean(b),
            () => sync(a),
            () => sync(b),
            () => on(b, () => readHere(SLUG, 9))
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        for (const device of [a, b]) {
            expect(device.manga[0]!.lastReadChapterNumber).toBe(9)
            await settled(device)
        }
    })

    it.each(SEEDS)("stays removed when B removes it while A cleans it (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const steps = [() => clean(a), () => on(b, () => removeHere(SLUG)), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect([a.manga.length, b.manga.length, account.live().size]).toEqual([0, 0, 0])
    })

    it("stays removed when the clean name reaches the account before the removal, and after it", async () => {
        for (const removedFirst of [true, false]) {
            account = new FakeAccount()
            const [a, b] = await startReleased()
            await on(b, () => removeHere(SLUG))
            await clean(a)
            for (const device of removedFirst ? [b, a] : [a, b]) await sync(device)
            await converge(b, a)
            const left = [a.manga.length, b.manga.length, account.live().size]
            expect(left, `removal sent first: ${removedFirst}`).toEqual([0, 0, 0])
        }
    })

    it("keeps its place in the list on the other device", async () => {
        const [a, b] = await startReleased(title("later"))
        const placeOn = ({ manga }: Device) => manga.find(row => row.id === SLUG)!.updatedAt
        const before = placeOn(b)
        await clean(a)
        expect(placeOn(a)).toBe(before)
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        expect(placeOn(b)).toBeLessThanOrEqual(before + 1)
    })

    it("is clean again after every sync beside a device on 0.35.3, which sends nothing without a visit", async () => {
        const [a, released] = await startReleased()
        await sync(a)
        await syncReleased(released)
        for (const chapter of [5, 6, 7]) {
            await visitReleased(released, chapter)
            await syncReleased(released)
            await sync(a)
            await syncReleased(released)
            expect(names(a, released), `chapter ${chapter}`).toEqual([NAME, NAME, NAME])
        }
        const sent = account.answers.length
        for (let round = 0; round < 3; round++) {
            await sync(a)
            await syncReleased(released)
        }
        expect(account.answers.length).toBe(sent)
        await converge(a, released)
        expect(names(a, released)).toEqual([NAME, NAME, NAME])
        for (const device of [a, released]) await settled(device)
    })

    it("is cleaned on a device linked afterwards, though the account's row is newer", async () => {
        const [, released] = await startReleased()
        await on(released, () => readHere(SLUG, 9))
        await syncReleased(released)
        const a = newDevice("A")
        a.manga = [saved({ addedAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000 })]
        await clean(a)
        expect(nameOn(a)).toBe(NAME)
        await sync(a)
        await sync(a)
        expect(names(a)).toEqual([NAME, NAME])
        expect(a.manga[0]!.lastReadChapterNumber).toBe(9)
    })

    // The account's own job (weeb-ltd lib/library-titles.ts) gives a title a cleaner name to show, made out of the saved
    // one. The device's own name for the title stays as it was sent.
    const showOnAccount = async () => {
        const { title, displayTitle, ...row } = account.rows.get(SLUG)!
        const shown = String(title)
            .replace(/^read\s+manga\s+/i, "")
            .replace(/\s+-\s+[^-]*scans$/i, "")
        if (row.deleted || displayTitle || shown === title) return
        account.rows.set(SLUG, { ...row, title, displayTitle: shown, seq: ++account.seq })
    }
    const shownOn = ({ manga: [row] }: Device) => row!.displayTitle ?? row!.title
    const OF_THE_ACCOUNT = [
        [`Read Manga ${NAME} Online`, `${NAME} Online`],
        [`[Manga] ${NAME} - Paper Lamp Scans`, `[Manga] ${NAME}`]
    ] as const

    describe.each(OF_THE_ACCOUNT)("%s, which the account shows as %s", (name, shown) => {
        it.each(SEEDS)("gets its real name everywhere, whenever the account names it (seed %i)", async seed => {
            const [a, b] = await asReleased(() => startWith(saved(named(name))))
            const steps = [
                showOnAccount,
                showOnAccount,
                () => clean(a),
                () => clean(b),
                () => sync(a),
                () => sync(b),
                () => on(b, () => readHere(SLUG, 9))
            ]
            for (const step of shuffle(steps, rng(seed))) await step()
            await showOnAccount()
            await converge(a, b)
            await showOnAccount()
            await converge(a, b)
            expect([shownOn(a), shownOn(b)]).toEqual([NAME, NAME])
            expect(new Set(names(a, b)).size).toBe(1)
            for (const device of [a, b]) await settled(device)
        })

        it("gets it at the update when both devices already show the account's name", async () => {
            const devices = await asReleased(async () => {
                const started = await startWith(saved(named(name)))
                await showOnAccount()
                await converge(...started)
                return started
            })
            expect(devices.map(shownOn)).toEqual([shown, shown])
            for (const device of devices) {
                await clean(device)
                expect(shownOn(device)).toBe(NAME)
                expect(device.manga[0]!.displayTitle).toBeUndefined()
            }
            await converge(...devices)
            expect(names(...devices)).toEqual([NAME, NAME, NAME])
            for (const device of devices) await settled(device)
        })

        it("does not show the account's name of before once a device has cleaned it", async () => {
            const [a] = await asReleased(() => startWith(saved(named(name))))
            await clean(a)
            const cleaned = shownOn(a)
            await showOnAccount()
            await sync(a)
            expect(shownOn(a)).toBe(NAME)
            expect(cleaned).toContain(NAME)
        })
    })

    it.each(SEEDS)("leaves a name of the account's that says something else (seed %i)", async seed => {
        const [a, b] = await asReleased(() => startWith(saved()))
        account.rows.set(SLUG, { ...account.rows.get(SLUG)!, displayTitle: "My Lantern", seq: ++account.seq })
        const steps = [() => sync(a), () => clean(a), () => sync(b), () => clean(b)]
        await sync(a)
        await sync(b)
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect([shownOn(a), shownOn(b)]).toEqual(["My Lantern", "My Lantern"])
        expect(names(a, b)).toEqual([SAVED, SAVED, SAVED])
        for (const device of [a, b]) await settled(device)
    })

    // Titles with one name are one entry in the account's list, which then shows the furthest chapter of the two.
    describe("beside another title of its site", () => {
        type Saved = { slug: string; as: string; share?: string; heading: string }
        const visit = (device: Device, { slug, as, share = as, heading }: Saved, chapter: number) =>
            on(device, async () => {
                await readHere(slug, chapter)
                const pageUrl = chapterUrl(slug, chapter)
                const signals = {
                    url: pageUrl,
                    ogTitle: `${share} Chapter ${chapter}`,
                    heading: `${heading} Chapter ${chapter}`
                }
                const executeScript = async () => [{ result: signals }]
                vi.stubGlobal("browser", { ...fakeBrowser, scripting: { executeScript } })
                await nameTitleFromPage({ tabId: 1, pageUrl, mangaId: slug, sourceMangaId: slug }).finally(() =>
                    vi.stubGlobal("browser", fakeBrowser)
                )
            })
        // A title whose page was read once is not read again while the background runs, whichever device it is on.
        const novelOf = (seed: number) => `${SLUG}-novel-3f9c2b7${seed}`
        const mangaOf = (seed: number) => `${SLUG}-3f9c2b6${seed}`
        const pairsOf = (seed: number): [string, [Saved, string], [Saved, string]][] => [
            [
                "a manga and a novel",
                [{ slug: SLUG, as: SAVED, share: `Manga ${NAME} Read`, heading: NAME }, NAME],
                [{ slug: `${SLUG}-novel`, as: `[Novel] ${NAME}`, share: NAME, heading: NAME }, `[Novel] ${NAME}`]
            ],
            [
                "a manga and a novel that only their pages name",
                [{ slug: "48213", as: `${NAME} Manga`, heading: NAME }, `${NAME} Manga`],
                [{ slug: "48214", as: `${NAME} Novel`, heading: NAME }, `${NAME} Novel`]
            ],
            [
                "a series called the same but for an 'Online'",
                [{ slug: "blade-song", as: "Blade Song", heading: "Blade Song" }, "Blade Song"],
                [
                    { slug: "blade-song-online-4821", as: "Blade Song Online Manga", heading: "Blade Song Online" },
                    "Blade Song Online"
                ]
            ],
            [
                "a manga and a novel still called after its address",
                [{ slug: SLUG, as: SAVED, share: `Manga ${NAME} Read`, heading: NAME }, NAME],
                [{ slug: novelOf(seed), as: `${NAME} Novel`, heading: NAME }, `${NAME} Novel`]
            ],
            [
                "a manga that only its page names and a novel still called after its address",
                [{ slug: mangaOf(seed), as: `${NAME} Manga`, heading: NAME }, NAME],
                [{ slug: novelOf(seed), as: `${NAME} Novel`, share: NAME, heading: NAME }, `${NAME} Novel`]
            ]
        ]
        it.each(SEEDS.flatMap(seed => pairsOf(seed).map(([kind, one, two]) => [kind, seed, one, two] as const)))(
            "%s: both keep a name of their own everywhere (seed %i)",
            async (_, seed, [one, oneEnds], [two, twoEnds]) => {
                const rows = [one, two].map(({ slug, as }) => title(slug, { ...named(as), lastReadChapterNumber: 1 }))
                const [a, b] = await asReleased(() => startWith(...rows))
                const steps = [
                    () => clean(a),
                    () => clean(b),
                    () => visit(a, one, 12),
                    () => visit(b, two, 201),
                    () => visit(a, two, 200),
                    () => sync(a),
                    () => sync(b)
                ]
                for (const step of shuffle(steps, rng(seed))) await step()
                await converge(a, b)
                for (const device of [a, b]) {
                    await visit(device, two, 202)
                    await visit(device, one, 13)
                }
                await converge(a, b)
                for (const { manga } of [a, b]) {
                    const nameOf = ({ slug }: Saved) => manga.find(row => row.id === slug)!.title
                    expect([nameOf(one), nameOf(two)]).toEqual([oneEnds, twoEnds])
                }
                const listed = [one, two].map(({ slug }) => account.rows.get(slug)!)
                expect(listed.map(row => row["title"])).toEqual([oneEnds, twoEnds])
                expect(listed.map(row => row["lastReadChapterNumber"])).toEqual([13, 202])
                for (const device of [a, b]) await settled(device)
            }
        )
    })

    // The series page's own heading has a word of the site's that the chapter page's has not.
    it.each(SEEDS)("keeps one name when a site's two pages disagree on it (seed %i)", async seed => {
        const [a, b] = await startReleased()
        const visit = (device: Device, chapter: number) =>
            on(device, async () => {
                await readHere(SLUG, chapter)
                vi.mocked(resolveMangaMetadata).mockResolvedValueOnce({ title: `${NAME} Manga` } as never)
                const mangaUrl = `https://demo.example/manga/${SLUG}`
                await refreshExternalMangaMetadata("demo", { sourceMangaId: SLUG, mangaUrl }, SLUG)
                vi.mocked(resolveMangaMetadata).mockReset()
                const pageUrl = chapterUrl(SLUG, chapter)
                const signals = {
                    url: pageUrl,
                    ogTitle: `${NAME} Manga Chapter ${chapter}`,
                    heading: `${NAME} Chapter ${chapter}`
                }
                vi.stubGlobal("browser", {
                    ...fakeBrowser,
                    scripting: { executeScript: async () => [{ result: signals }] }
                })
                await nameTitleFromPage({ tabId: 1, pageUrl, mangaId: SLUG, sourceMangaId: SLUG }).finally(() =>
                    vi.stubGlobal("browser", fakeBrowser)
                )
            })
        const steps = [5, 6, 7, 8].map(chapter => () => visit(chapter % 2 ? a : b, chapter))
        for (const step of shuffle([...steps, () => sync(a), () => sync(b)], rng(seed))) await step()
        await converge(a, b)
        expect(names(a, b)).toEqual([NAME, NAME, NAME])
        for (const device of [a, b]) await settled(device)
    })
})

describe("Caught up on a title one device read past the newest listed chapter", () => {
    const caughtUp = (device: Device) =>
        on(device, () => {
            tick()
            const request = { type: "library:numbers", mangaId: "t", lastReadChapterNumber: 40, forwardOnly: true }
            return libraryHandlers["library:numbers"]!(request as never, ctx)
        })
    const typed = (device: Device, lastReadChapterNumber: number | null) =>
        on(device, () => {
            tick()
            return titles.setChapterNumbers("t", { lastReadChapterNumber })
        })
    const both = (a: Device, b: Device) =>
        [a.manga[0], b.manga[0], account.rows.get("t")].map(row => row?.["lastReadChapterNumber"])
    const stored = title("t", { lastReadChapterNumber: 38, latestChapterNumber: 40, lastReadAt: 1 })

    it.each(SEEDS)("keeps the furthest chapter on both (seed %i)", async seed => {
        const [a, b] = await startWith(stored)
        await typed(a, 45)
        const steps = [() => caughtUp(a), () => caughtUp(b), () => caughtUp(b), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(both(a, b)).toEqual([45, 45, 45])
        for (const device of [a, b]) {
            expect(device.manga[0]!.progressResetAt).toBeUndefined()
            await settled(device)
        }
    })

    it.each(SEEDS)("brings a dropped title back to reading on both, at the furthest chapter (seed %i)", async seed => {
        const dropped = { readingStatus: "dropped", readingStatusUpdatedAt: 1 } as const
        const [a, b] = await startWith({ ...stored, ...dropped, lastReadChapterNumber: 45 })
        const steps = [() => caughtUp(a), () => caughtUp(b), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(both(a, b)).toEqual([45, 45, 45])
        for (const device of [a, b]) {
            expect(device.manga[0]!.readingStatus ?? null).toBeNull()
            expect(device.manga[0]!.progressResetAt).toBeUndefined()
            await settled(device)
        }
    })

    it.each(SEEDS)("a chapter typed lower by hand still reaches the other device (seed %i)", async seed => {
        const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 45 })
        for (const step of shuffle([() => caughtUp(a), () => caughtUp(b), () => sync(b)], rng(seed))) await step()
        await typed(a, 12)
        await converge(a, b)
        expect(both(a, b)).toEqual([12, 12, 12])
    })

    // B presses Caught up before it has pulled what A did. Clearing the status there is no reading, so the number A
    // set stays: a misread chapter corrected, progress moved back, and Reset progress.
    it.each(
        (["paused", "dropped"] as const).flatMap(status =>
            (
                [
                    [450, 40],
                    [45, 12],
                    [45, null]
                ] as const
            ).flatMap(([from, to]) => SEEDS.map(seed => ({ status, from, to, seed })))
        )
    )(
        "$from lowered to $to on A wins over Caught up on B, $status (seed $seed)",
        async ({ status, from, to, seed }) => {
            const random = rng(seed)
            const putAside = { readingStatus: status, readingStatusUpdatedAt: 1 }
            const [a, b] = await startWith({ ...stored, ...putAside, lastReadChapterNumber: from })
            const lowered = async () => {
                await typed(a, to)
                if (random() < 0.5) await sync(a)
            }
            for (const step of shuffle([lowered, () => caughtUp(b)], random)) await step()
            for (const step of shuffle([() => sync(a), () => sync(b)], random)) await step()
            await converge(a, b)
            expect(both(a, b).map(number => number ?? null)).toEqual([to, to, to])
            for (const device of [a, b]) {
                expect(device.manga[0]!.readingStatus ?? null).toBeNull()
                await settled(device)
            }
        }
    )
})

describe("a site's list that ends below the chapter one device read", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        id: `demo:chapter:m:${n}`,
        mangaId: id,
        sourceId: "demo",
        title: `Ch.${n}`,
        url: `${series}/chapter-${n}`,
        sortKey: n
    })
    it.each([false, true].flatMap(isNew => SEEDS.map(seed => ({ isNew, seed }))))(
        "leaves both at what was read, and announces only a chapter after it: $isNew (seed $seed)",
        async ({ isNew, seed }) => {
            const [a, b] = await startWith(
                title(id, { sourceMangaId: "m", mangaUrl: series, lastReadChapterNumber: 10, lastReadAt: 1 })
            )
            for (const device of [a, b])
                await on(device, async () => {
                    await db.chapters.put(chapter(10))
                    await db.manga.update(id, { lastReadChapterId: chapter(10).id })
                })
            let end = 3
            const announced = new Map<Device, number[]>([
                [a, []],
                [b, []]
            ])
            const check = (device: Device) =>
                on(device, async () => {
                    tick()
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters: [chapter(end)],
                        latest: chapter(end),
                        previousLatestChapterId: undefined,
                        previousLatestChapterNumber: undefined,
                        profileListed: true
                    })
                    if (result.advanced) announced.get(device)!.push(end)
                    expect(result.stoppedShort).toBe(end === 3)
                })
            const read = () =>
                on(a, () => {
                    tick()
                    const { url } = chapter(12)
                    return trackExternalChapter({
                        ...{ url, sourceId: "demo", number: 12, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = [read, () => check(a), () => check(b), () => sync(a), () => sync(b), () => check(b)]
            for (const step of shuffle(steps, rng(seed))) await step()
            await converge(a, b)
            if (isNew) {
                end = 13
                for (const step of shuffle([() => check(a), () => sync(a), () => check(b), () => sync(b)], rng(seed)))
                    await step()
                await converge(a, b)
            }
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 12, latestChapterNumber: isNew ? 13 : 12 })
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
            }
            const told = [...announced.values()]
            expect(told.every(ends => ends.length <= 1 && ends.every(n => n === 13))).toBe(true)
            expect(told.flat().length > 0).toBe(isNew)
            for (const device of [a, b]) await settled(device)
        }
    )
})

// The other device got the reading from the account and holds no row of the chapter, so its own check starts the title at
// the end of the cut list.
describe("a cut list that the device without the read chapter checks first", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        ...{ id: `demo:chapter:m:${n}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${n}`, url: `${series}/chapter-${n}`, sortKey: n }
    })
    it.each(SEEDS)("leaves both at the chapter that was read (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, { sourceMangaId: "m", mangaUrl: series, lastReadChapterNumber: 12, lastReadAt: 1 })
        )
        await on(a, async () => {
            await db.chapters.put(chapter(12))
            await db.manga.update(id, { lastReadChapterId: chapter(12).id })
        })
        const told: number[] = []
        const check = (device: Device, end = 3) =>
            on(device, async () => {
                tick()
                const { advanced } = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: [chapter(end)], latest: chapter(end), profileListed: true },
                    ...{ previousLatestChapterId: undefined, previousLatestChapterNumber: undefined }
                })
                if (advanced) told.push(end)
            })
        await check(b)
        await sync(b)
        const steps = [() => sync(a), () => check(a), () => check(b), () => sync(b), () => sync(a)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await sync(a)
        await check(a)
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const row of everywhere()) {
            expect(row).toMatchObject({ latestChapterNumber: 12, lastReadChapterNumber: 12 })
            expect(row?.latestResetAt ?? undefined).toBeUndefined()
        }
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        for (const row of everywhere()) expect(row).toMatchObject({ latestChapterNumber: 12 })
        expect(told).toEqual([])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a latest chapter the reader takes back to the site's number on one device", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        ...{ id: `demo:chapter:m:${n}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${n}`, url: `${series}/chapter-${n}`, sortKey: n }
    })
    it.each(SEEDS)("is taken back on both, whatever they do meanwhile (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", mangaUrl: series, sourceUrl: chapter(110).url, latestChapterNumber: 110 },
                ...{ lastReadChapterNumber: 11, lastReadAt: 1 }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([11, 12, 110].map(chapter))
                await db.manga.update(id, { lastReadChapterId: chapter(11).id, latestChapterId: chapter(110).id })
            })
        const told: number[] = []
        const check = (device: Device, end = 12) =>
            on(device, async () => {
                tick()
                const result = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: [chapter(11), chapter(12), chapter(end)], latest: chapter(end) },
                    ...{ previousLatestChapterId: undefined, previousLatestChapterNumber: undefined },
                    profileListed: true
                })
                if (result.advanced) told.push(end)
            })
        const read = (device: Device) =>
            on(device, () => {
                tick()
                return trackExternalChapter({
                    ...{ url: chapter(12).url, sourceId: "demo", number: 12, createIfMissing: false },
                    mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                })
            })
        const steps = [
            () => (tick(), on(a, () => useListedLatest(id, 12))),
            ...[() => read(b), () => on(b, () => rateHere(id, 4)), () => check(a), () => check(b)],
            ...[() => sync(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle<() => Promise<unknown>>(steps, rng(seed))) await step()
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const row of everywhere())
            expect(row).toMatchObject({ latestChapterNumber: 12, lastReadChapterNumber: 12, rating: 4 })
        expect(told).toEqual([])
        for (const device of [a, b]) await check(device, 13)
        await converge(a, b)
        for (const row of everywhere())
            expect(row).toMatchObject({ latestChapterNumber: 13, lastReadChapterNumber: 12 })
        expect(told).toEqual([13, 13])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a chapter the site links as 10, 010 and 10.0, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (written: string) => ({
        id: `demo:chapter:m:${written}`,
        mangaId: id,
        sourceId: "demo",
        title: `Ch.${written}`,
        url: `${series}/chapter-${written}`,
        sortKey: Number(written)
    })
    it.each(["10", "010", "10.0"].flatMap(now => SEEDS.map(seed => ({ now, seed }))))(
        "is one read chapter on both, listed as $now (seed $seed)",
        async ({ now, seed }) => {
            const [a, b] = await startWith(
                title(id, {
                    ...{ sourceMangaId: "m", mangaUrl: series, latestChapterNumber: 10 },
                    ...{ lastReadChapterNumber: 9, lastReadAt: 1 }
                })
            )
            // As an older release stored them, each read on one of the devices.
            for (const [device, read] of [
                [a, "010"],
                [b, "10.0"]
            ] as const)
                await on(device, async () => {
                    await db.chapters.bulkPut(["9", "10", "010", "10.0"].map(chapter))
                    const mark = { mangaId: id, chapterId: chapter(read).id }
                    await db.progress.put({ ...mark, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
                    await db.historyEvents.add({ ...mark, type: "completed", occurredAt: 5 })
                    await db.manga.update(id, { lastReadChapterId: mark.chapterId, latestChapterId: mark.chapterId })
                })
            const check = (device: Device) =>
                on(device, async () => {
                    tick()
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters: ["9", now].map(chapter),
                        latest: chapter(now),
                        previousLatestChapterId: undefined,
                        previousLatestChapterNumber: 10,
                        profileListed: true
                    })
                    expect(result).toMatchObject({ advanced: false, stoppedShort: false })
                })
            const visit = (device: Device, written: string) =>
                on(device, () => {
                    tick()
                    return trackExternalChapter({
                        ...{ url: chapter(written).url, sourceId: "demo", number: 10, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = [
                ...[() => check(a), () => check(b), () => visit(a, "10.0"), () => visit(b, "010")],
                ...[() => sync(a), () => sync(b), () => sync(a)]
            ]
            for (const step of shuffle(steps, rng(seed))) await step()
            for (const device of [a, b]) await check(device)
            await converge(a, b)
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 10, latestChapterNumber: 10 })
                expect(row?.latestResetAt ?? row?.progressResetAt ?? undefined).toBeUndefined()
            }
            for (const device of [a, b]) {
                const { chapters, progress, historyEvents } = device.reading as Record<string, any[]>
                expect(chapters!.map(row => row.sortKey).toSorted((x, y) => x - y)).toEqual([9, 10])
                const ten = chapters!.find(row => row.sortKey === 10).id
                expect(progress!.map(row => [row.chapterId, row.completed])).toEqual([[ten, true]])
                expect(new Set(historyEvents!.map(event => event.chapterId))).toEqual(new Set([ten]))
                expect(device.manga[0]!.lastReadChapterId).toBe(ten)
                await settled(device)
            }
        }
    )
})

describe("the two-device harness", () => {
    // A test that times out leaves its sync running. Under CI load one did, and every test after it found the
    // account sync still busy and pulled nothing.
    it.fails(
        "times out while a push is on the network",
        async () => {
            const a = newDevice("A")
            a.manga = [title("o")]
            account.duringNextPush = () => new Promise(resolve => setTimeout(resolve, 300))
            await sync(a)
        },
        50
    )

    it("starts the next test once the timed-out sync has finished", async () => {
        await startWith(title("t"), title("x"))
    })
})
