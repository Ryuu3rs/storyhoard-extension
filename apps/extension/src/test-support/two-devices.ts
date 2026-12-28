import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { FakeAccount, type Item } from "./fake-account"
import { storageReturnsCopies } from "./fake-storage"
import { afterEach, beforeEach, expect, vi } from "vitest"
import type { CoverCacheRecord, LibraryManga } from "../core/db/database"
import type { SyncShadow } from "../core/repositories/shadows"

// Two devices against one in-memory account, run in seeded shuffled orders and checked against the sync
// invariants (StoryHoard-Ecosystem/docs/RETRO_0.35.1_SYNC.md). The account applies the server's merge rules for
// rows, patches and deletes (weeb-ltd lib/sync/merge-rules.ts), so held and adjusted answers come from the same
// decisions the real account makes. Each device is a snapshot of the library, its shadows, its account profile
// and its parked removals, loaded into the one test database while that device acts.
//
// A test file imports this module before any other of the extension's: the mocks below stand in for what is loaded
// after them. It also sets up the account, the clock and an empty database before each test.

vi.mock("../features/sources/sources", async importOriginal => {
    const original = await importOriginal<typeof import("../features/sources/sources")>()
    return {
        ...original,
        resolveChapterUrl: vi.fn(),
        findSource: vi.fn(),
        listChaptersForSource: vi.fn(),
        resolveCoverFor: vi.fn(original.resolveCoverFor),
        resolveMangaMetadata: vi.fn(original.resolveMangaMetadata)
    }
})
vi.mock("../features/metadata", async importOriginal => {
    const original = await importOriginal<typeof import("../features/metadata")>()
    return { ...original, resolveMetadata: vi.fn(original.resolveMetadata) }
})
vi.mock("../features/titles/source-resolver", () => ({ resolveSource: vi.fn() }))
vi.mock("../features/library/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("../features/library/covers")>()),
    fetchCoverBlob: vi.fn()
}))
vi.mock("../features/updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn(), tellOf: vi.fn() }))
// A step run while the startup repair takes its backup, between deciding and deleting.
const backupWindow = vi.hoisted(() => ({ during: undefined as (() => Promise<void>) | undefined }))
vi.mock("../core/repositories/backups", async importOriginal => {
    const original = await importOriginal<typeof import("../core/repositories/backups")>()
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
vi.mock("../features/anilist/anilist", async importOriginal => ({
    ...(await importOriginal<typeof import("../features/anilist/anilist")>()),
    ...aniList
}))

// A device still on 0.35.3: it takes no site words off a saved name and tells the account of no name given here.
const release = vi.hoisted(() => ({ old: false }))
vi.mock("../features/on-page", async importOriginal => {
    const original = await importOriginal<typeof import("../features/on-page")>()
    return {
        ...original,
        cleanSavedNames: async () => (release.old ? undefined : original.cleanSavedNames()),
        isNameGivenHere: (...asked: Parameters<typeof original.isNameGivenHere>) =>
            !release.old && original.isNameGivenHere(...asked)
    }
})
vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
export const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

export const { sourceRegistry } = await import("@amr/sources")
export const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../core/protected-store")
export const { db } = await import("../core/db/database")
export const { getTombstones, toSyncItem } = await import("../features/account-sync/account")
export const { accountHandlers, hearOtherDevices, resetSyncBaseline, runAccountSync } =
    await import("../features/account-sync/account-handlers")
export const { libraryHandlers } = await import("../features/library/handlers")
export const { buildPatch } = await import("../features/account-sync/sync-merge")
export const { resolveChapterUrl, findSource, listChaptersForSource, resolveCoverFor, resolveMangaMetadata } =
    await import("../features/sources/sources")
export const { fetchCoverBlob } = await import("../features/library/covers")
export const { resolveMetadata } = await import("../features/metadata")
export const { cleanSavedNames, refreshExternalMangaMetadata } = await import("../features/on-page")
export const { nameTitleFromPage, repairSiteWideStubs } = await import("../features/on-page/capture")
export const { resolveSource } = await import("../features/titles/source-resolver")
export const { importHandlers } = await import("../features/imports/handlers")
export const { applyUpdateCheckResult, useListedLatest } = await import("../core/repositories/library")
export const titles = await import("../core/repositories/titles")
export const { abortAniListSync, runAniListImport, runAniListSync, runDueAniListSync } =
    await import("../features/anilist/handlers")
export const { aniListStatusToLocal, resolveStatusSync } = await import("../features/anilist/anilist")
export const { anilistAlarmName, configureAccountAlarm, configureAniListAlarm } = await import("../background/alarms")
export const { detectedPageFor } = await import("../features/sources")
export const { chaptersFromObservedList, recordObservedChapters } =
    await import("../features/on-page/observed-chapter-list")
export const { linkMangaToUrl, putChapters, saveResolvedChapter, startListReading, trackExternalChapter } =
    await import("../core/repositories/chapters")
export const { saveProgress } = await import("../core/repositories/progress")
export const { setMangaNote } = await import("../core/repositories/library")
export const { createBackup, exportDatabase, importDatabase } = await import("../core/repositories/backups")
export const { dataSyncSettingsHandlers } = await import("../features/data-sync/data-sync-settings-handlers")

export { aniList, backupWindow, release }

export const ctx = { sender: {} as never }
export const TOKEN = "weeb_test_token_1234567890"
export const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]

// --- the account --------------------------------------------------------------------------------------------

export let account: FakeAccount

export function startNewAccount() {
    account = new FakeAccount()
}

export function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

export function serve() {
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

export type Device = {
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

export function newDevice(name: string): Device {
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

export async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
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
export const tick = () => vi.setSystemTime(Date.now() + 1000)

export async function sync(device: Device) {
    tick()
    const profile = await on(device, () => runAccountSync())
    expect(profile.syncProblem, `${device.name} sync`).toBeUndefined()
}

export function title(id: string, extra: Partial<LibraryManga> = {}): LibraryManga {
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

export const chapterUrl = (id: string, n: number) => `https://demo.example/manga/${id}/ch-${n}`

// The fields saveProgress writes when a chapter is read here.
export async function readHere(id: string, n: number) {
    tick()
    await db.manga.update(id, {
        lastReadChapterNumber: n,
        lastReadChapterUrl: chapterUrl(id, n),
        lastReadAt: Date.now(),
        updatedAt: Date.now()
    })
}

export async function rateHere(id: string, rating: number) {
    tick()
    await libraryHandlers["library:rate"]!({ type: "library:rate", mangaId: id, rating } as never, ctx)
}

export async function removeHere(id: string) {
    tick()
    await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
    await vi.waitFor(async () => expect((await getTombstones())[id]).toBeDefined())
}

// Moves the title onto the series `other:manga:n`.
export async function relinkHere(id: string) {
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

export async function clearHere() {
    tick()
    await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
}

// Both devices hold `titles`, added on A and pulled by B.
export async function startWith(...titles: LibraryManga[]): Promise<[Device, Device]> {
    const a = newDevice("A")
    const b = newDevice("B")
    a.manga = titles
    await sync(a)
    await sync(b)
    expect(b.manga.map(m => m.id).sort()).toEqual(titles.map(m => m.id).sort())
    return [a, b]
}

export async function converge(a: Device, b: Device) {
    for (const device of [a, b, a, b]) await sync(device)
}

// Nothing either device still has to send, and nothing parked.
export async function settled(device: Device) {
    await on(device, async () => {
        for (const manga of await db.manga.toArray()) {
            const shadow = await db.syncShadow.get(manga.id)
            expect(shadow, `${device.name} ${manga.id} shadow`).toBeDefined()
            expect(buildPatch(toSyncItem(manga), shadow!, Date.now()), `${device.name} ${manga.id} dirty`).toBeNull()
        }
        expect(await getTombstones(), `${device.name} parked removals`).toEqual({})
    })
}

export function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

export function shuffle<T>(items: T[], random: () => number): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}

// Every timing under test, each run with every seed.
export const cases = <T extends string>(timings: readonly T[]) =>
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
    startNewAccount()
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
