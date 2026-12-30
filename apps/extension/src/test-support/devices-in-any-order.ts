import "fake-indexeddb/auto"
import { appendFileSync } from "node:fs"
import { fakeBrowser } from "wxt/testing"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { FakeAccount, accountAnswer } from "./fake-account"
import { storageReturnsCopies } from "./fake-storage"

// Two or three devices act on one title and then sync, in seeded shuffled orders, with clocks apart. The order must
// not decide the outcome: every device and the account end with the same titles and values, the ones the reader's
// acts call for. Each scenario runs all its orders in one test. One marked `open` still ends wrong in some of them
// and names its ticket; its test starts to fail once every order is right, and the mark goes then. Every scenario runs
// against the account as it was until 2026-12-28 and against the one of now, which keeps the time of every value,
// `openThere` being the mark of the second.
// With SYNC_ORDERS=200 and SYNC_ORDERS_FILE=<path> that many orders of each run and the file counts the wrong ones.
// A test file imports this module first and loads the modules it uses itself after it, with `await import`: the mocks
// below only count for what is loaded later.

vi.mock("../features/sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../features/sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    findSource: vi.fn(),
    listChaptersForSource: vi.fn()
}))
vi.mock("../features/updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
export const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { sourceRegistry } = await import("@amr/sources")
const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../core/protected-store")
const { db } = await import("../core/db/database")
const { applyUpdateCheckResult, promoteDetectedManga, setMangaNote } = await import("../core/repositories/library")
const { exportDatabase } = await import("../core/repositories/backups")
const { getTombstones, recordNewId } = await import("../features/account-sync/account")
const { runAccountSync } = await import("../features/account-sync/account-handlers")
const { libraryHandlers } = await import("../features/library/handlers")
const { readerHandlers } = await import("../features/on-page/handlers")
const { backgroundWorkSettled } = await import("../features/on-page/capture")
const { dataSyncSettingsHandlers } = await import("../features/data-sync/data-sync-settings-handlers")
const { resolveChapterUrl, findSource, listChaptersForSource } = await import("../features/sources/sources")

const START = 1_800_000_000_000
export const HOUR = 3_600_000
export const DAY = 24 * HOUR
export const SKEWS = [0, 300_000, -300_000]
const HANG_LIMIT_MS = 600_000
const MORE_ORDERS = Number(process.env["SYNC_ORDERS"] ?? 0)
const COUNTS = process.env["SYNC_ORDERS_FILE"]

// --- devices ------------------------------------------------------------------------------------------------

export type Device = {
    name: string
    stores: Record<string, unknown[]>
    profile: unknown
    storage: Record<string, unknown>
}
export type Row = Record<string, unknown>

export let account: FakeAccount

export const newDevice = (name: string, ...titles: LibraryManga[]): Device => ({
    name,
    stores: { manga: titles },
    profile: { token: "weeb_test_token", userId: "u1", invalid: false, lastPushAt: 0, lastSyncAt: 0, autoSync: true },
    storage: {}
})
export const titlesOf = (device: Device) => device.stores["manga"] as LibraryManga[]

export async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    await db.transaction("rw", db.tables, async () => {
        for (const table of db.tables) {
            await table.clear()
            await table.bulkPut(device.stores[table.name] ?? [])
        }
    })
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
    try {
        return await act()
    } finally {
        await backgroundWorkSettled()
        for (const table of db.tables) device.stores[table.name] = await table.toArray()
        device.profile = await getProtected("account")
        device.storage = await fakeBrowser.storage.local.get()
    }
}

export const tick = (ms = 1000) => vi.setSystemTime(Date.now() + ms)

// An hour later than the act before, on a device whose clock is `skew` off. The account's own clock is right.
export const anHourLater = <T>(skew: number, act: () => Promise<T>) => later(HOUR, skew, act)
let clockOff = 0
export async function later<T>(ms: number, skew: number, act: () => Promise<T>): Promise<T> {
    tick(ms + skew)
    clockOff = skew
    try {
        return await act()
    } finally {
        clockOff = 0
        tick(-skew)
    }
}

export async function sync(device: Device) {
    tick()
    const profile = await on(device, runAccountSync)
    expect(profile.syncProblem, `${device.name} sync`).toBeUndefined()
}

// Like it, but the connection is gone after that many pages of the pull.
export async function syncBreaksAfter(pages: number, device: Device) {
    const pull = account.pull.bind(account)
    let left = pages
    account.pull = (cursor, client) => {
        if (left-- <= 0) throw new TypeError("offline")
        return pull(cursor, client)
    }
    await on(device, runAccountSync)
    account.pull = pull
}

export async function syncTimes(times: number, ...devices: Device[]) {
    for (let i = 0; i < times; i++) for (const device of devices) await sync(device)
}

// Devices that hold the same synced titles.
export async function sharing(names: readonly string[], ...titles: LibraryManga[]): Promise<Device[]> {
    const devices = names.map((name, i) => newDevice(name, ...(i === 0 ? titles : [])))
    await syncTimes(1, ...devices)
    return devices
}

// --- titles and acts ----------------------------------------------------------------------------------------

const chapterUrl = (id: string, n: number) => `https://demo.example/manga/${id}/ch-${n}`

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

export const SITE = "reader.example"
export const DETECTED = `detected:${SITE}`
export const HARBOR = `${SITE}:manga:harbor`
export const HARBOR_DETECTED = `${DETECTED}:manga:harbor`
const seriesUrl = `https://${SITE}/manga/harbor`
export const harborChapter = (n: number) => `${seriesUrl}/chapter-${n}`

export const harbor = (sourceId: string, lastRead: number) =>
    title(`${sourceId}:manga:harbor`, {
        sourceId,
        sourceMangaId: "harbor",
        mangaUrl: seriesUrl,
        sourceUrl: harborChapter(lastRead),
        lastReadChapterNumber: lastRead,
        lastReadAt: Date.now()
    })

const isHarborChapter = (url: URL) => url.hostname === SITE && /^\/manga\/harbor\/chapter-/.test(url.pathname)
const adapter = {
    manifest: { id: SITE, name: "Reader", domains: [SITE] },
    match: (url: URL) => (isHarborChapter(url) ? "chapter" : "none"),
    parseMangaUrl: (url: URL) => (isHarborChapter(url) ? { sourceMangaId: "harbor", mangaUrl: seriesUrl } : undefined)
} as unknown as NonNullable<ReturnType<typeof findSource>>

export async function withSiteAdded<T>(act: () => Promise<T>): Promise<T> {
    vi.mocked(findSource).mockImplementation(url => (url.hostname === SITE ? adapter : undefined))
    sourceRegistry.upsert(adapter)
    try {
        return await act()
    } finally {
        sourceRegistry.unregister(SITE)
        vi.mocked(findSource).mockReset()
    }
}

export const send = (handlers: object, message: { type: string } & Row, sender: Row = {}) =>
    (handlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[message.type]!(message, {
        sender
    })

export const rate = (device: Device, mangaId: string, rating: number) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:rate", mangaId, rating })))
export const note = (device: Device, id: string, text: string) => on(device, () => (tick(), setMangaNote(id, text)))
export const tag = (device: Device, mangaId: string, ...categories: string[]) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:categories", mangaId, categories })))
export const hold = (device: Device, mangaId: string, onHold: boolean) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:hold", mangaId, onHold })))
export const setStatus = (device: Device, mangaId: string, status: string) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:status", mangaId, status })))
export const clearLibrary = (device: Device) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:clear" })))
export const merge = (device: Device, primaryId: string, ...loserIds: string[]) =>
    on(device, () => (tick(), send(libraryHandlers, { type: "library:merge", primaryId, loserIds })))
export const remove = (device: Device, mangaId: string) =>
    on(device, async () => {
        tick()
        await send(libraryHandlers, { type: "library:remove", mangaId })
        await vi.waitFor(async () => expect((await getTombstones())[mangaId]).toBeDefined())
    })

// The fields a finished chapter writes.
export const readTo = (device: Device, id: string, n: number) =>
    on(device, () => {
        tick()
        return db.manga.update(id, {
            lastReadChapterNumber: n,
            lastReadChapterUrl: chapterUrl(id, n),
            lastReadAt: Date.now(),
            updatedAt: Date.now()
        })
    })

// Harbor's chapter opened in a tab, on a device that has added the site or only detects it.
export const openHarbor = (device: Device, siteAdded: boolean, n: number) => {
    const url = harborChapter(n)
    const open = () => {
        tick()
        const type = siteAdded ? "chapter:track" : "work:track-detected"
        return send(readerHandlers, { type, url }, { tab: { id: 10, url } })
    }
    return on(device, () => (siteAdded ? withSiteAdded(open) : open()))
}

// The site is added on the device: its detected titles move under it.
export const addSite = (device: Device) =>
    on(device, () =>
        withSiteAdded(async () => {
            tick()
            const moves: [string, string][] = []
            await promoteDetectedManga(DETECTED, SITE, undefined, (from, to) => moves.push([from, to]))
            for (const [from, to] of moves) await recordNewId(from, to)
        })
    )

// Moves the title onto the series `other:manga:n`.
export const RELINKED = "other:manga:n"
export const relink = (device: Device, mangaId: string) =>
    on(device, () => {
        tick()
        const url = "https://other.example/manga/n/ch-1"
        vi.mocked(resolveChapterUrl).mockResolvedValueOnce({
            manga: {
                manga: { ...title(RELINKED), sourceId: undefined },
                sourceId: "other",
                sourceMangaId: "n",
                url: "https://other.example/manga/n"
            },
            chapter: { id: "other:chapter:n:1", mangaId: RELINKED, sourceId: "other", title: "Ch 1", url, sortKey: 1 },
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)
        return send(libraryHandlers, { type: "library:relink", mangaId, url })
    })

// The reader picks another site for the title.
export const pickSite = (device: Device, mangaId: string, series = "p") =>
    on(device, () => {
        tick()
        const url = `https://other.example/manga/${series}/ch-1`
        vi.mocked(listChaptersForSource).mockResolvedValueOnce([
            { id: `other:chapter:${series}:1`, mangaId, sourceId: "other", title: "Ch 1", url, sortKey: 1 }
        ] as never)
        return send(libraryHandlers, {
            type: "library:switch",
            mangaId,
            sourceId: "other",
            sourceMangaId: series,
            mangaUrl: `https://other.example/manga/${series}`
        })
    })

export const checkFindsChapter = (device: Device, mangaId: string, n: number) =>
    on(device, () => {
        tick()
        const listed = {
            id: `demo:chapter:${mangaId}:${n}`,
            mangaId,
            sourceId: "demo",
            title: `Ch ${n}`,
            url: chapterUrl(mangaId, n),
            sortKey: n
        }
        return applyUpdateCheckResult({
            mangaId,
            chapters: [listed],
            latest: listed,
            previousLatestChapterId: undefined,
            previousLatestChapterNumber: n - 1
        })
    })

export const fileWith = async (device: Device, ...titles: LibraryManga[]) => {
    const file = await on(device, exportDatabase)
    return { ...file, data: { ...file.data, manga: titles } }
}
export const importFile = (device: Device, envelope: unknown) =>
    on(device, () => (tick(), send(dataSyncSettingsHandlers, { type: "data:import", envelope, resolutions: {} })))
// Restores the last restore point made for that reason.
export const goBack = (device: Device, reason: "auto" | "pre-import") =>
    on(device, async () => {
        tick()
        const point = (await db.backups.toArray()).filter(backup => backup.reason === reason).at(-1)!
        await send(dataSyncSettingsHandlers, { type: "data:backup:restore", id: point.id })
    })

// A title added from the catalog, on no site yet, and the same title on one.
export const CATALOG = "anilist:manga:555"
export const catalogTitle = (extra: Partial<LibraryManga> = {}): LibraryManga => {
    const { mangaUrl: _url, sourceMangaId: _series, ...row } = title(CATALOG)
    const address = { sourceId: "anilist.co", sourceUrl: "https://anilist.co/manga/555", manualTracking: true }
    return { ...row, anilistId: 555, ...address, ...extra }
}
export const onSite = (extra: Partial<LibraryManga> = {}) =>
    title(CATALOG, { anilistId: 555, sourceMangaId: "d", mangaUrl: "https://demo.example/manga/d", ...extra })

// --- endings ------------------------------------------------------------------------------------------------

// A field on every device and on the account.
export const everywhere = (id: string, field: string, ...devices: Device[]): unknown[] => [
    ...devices.map(device => {
        const row = titlesOf(device).find(manga => manga.id === id) as Row | undefined
        return row ? (row[field] ?? null) : "no title"
    }),
    account.live().has(id) ? (account.rows.get(id)![field] ?? null) : "no title"
]
// The titles on every device and on the account, without `y`, which only stands by.
export const titlesEverywhere = (...devices: Device[]): string[][] =>
    [...devices.map(device => titlesOf(device).map(manga => manga.id)), [...account.live().keys()]].map(ids =>
        ids.filter(id => id !== "y").sort()
    )
export const all = (values: unknown[], wanted: unknown) =>
    values.every(value => JSON.stringify(value) === JSON.stringify(wanted))

// The chapters of Harbor the device still has a read mark and a history entry of.
export function harborRead(device: Device): Set<number> {
    const chapters = device.stores["chapters"] as { id: string; url: string }[]
    const numbers = new Map(chapters.map(({ id, url }) => [id, Number(/chapter-(\d+)$/.exec(url)?.[1])]))
    const of = (store: string) =>
        new Set((device.stores[store] as { chapterId: string }[]).map(row => numbers.get(row.chapterId)))
    const history = of("historyEvents")
    return new Set([...of("progress")].filter((n): n is number => n !== undefined && history.has(n)))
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

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}

export async function startOver() {
    vi.setSystemTime(START)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
    vi.mocked(resolveChapterUrl).mockReset().mockRejectedValue(new Error("offline"))
    vi.mocked(findSource).mockReset()
    vi.mocked(listChaptersForSource).mockReset()
    account = new FakeAccount()
    account.now = () => Date.now() - clockOff
}

// The account takes the next push, but the device never hears back.
let losePush = false
export const loseNextPush = (isLost: boolean) => void (losePush = isLost)

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    fetchMock.mockImplementation(async (input, init) => {
        if (losePush && init?.method === "POST") {
            losePush = false
            account.loseNextAnswer = true
        }
        if (init?.method === "POST") {
            const during = account.duringNextPush
            account.duringNextPush = undefined
            await during?.()
        }
        const answer = accountAnswer(account, new URL(String(input)), init)
        if (account.loseNextAnswer) {
            account.loseNextAnswer = false
            return new Response("{}", { status: 504 })
        }
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})
afterEach(() => {
    vi.useRealTimers()
})

export const MANY = Array.from({ length: 16 }, (_, i) => i + 1)
export type Ending = { right: boolean; ended: unknown }
type Orders = { open?: string; openThere?: string; orders?: readonly number[] }
export const stopped: string[] = []
// So such an order fails its file, also when the scenario is one that is expected to fail.
afterAll(() => expect(stopped).toEqual([]))

// `act` plays one order and answers how it ended. An order that breaks off counts as stopped, never as an ending.
export type Act = (random: () => number, seed: number) => Promise<Ending>
export function scenario(name: string, act: Act, { open, openThere, orders }: Orders = {}) {
    const [some, more] = [
        [1, 2, 3, 4],
        [1, 2, 3, 4, 5, 6, 7, 8]
    ]
    const were = { orders: orders ?? (open ? some : more) }
    play(name, act, 1, open === undefined ? were : { ...were, open })
    const there = { orders: orders ?? (openThere ? some : more) }
    play(`every value dated: ${name}`, act, 2, openThere === undefined ? there : { ...there, open: openThere })
}

export function play(name: string, act: Act, rules: 1 | 2, { open, orders = [] }: Orders) {
    const seeds = MORE_ORDERS ? Array.from({ length: MORE_ORDERS }, (_, i) => i + 1) : orders
    const test = open ? it.fails : it
    test(
        open ? `${name} (${open})` : name,
        async () => {
            const wrong: unknown[] = []
            for (const seed of seeds) {
                await startOver()
                account.rules = rules
                const random = rng(seed)
                account.pageSize = 1 + Math.floor(random() * 3)
                try {
                    const { right, ended } = await act(random, seed)
                    if (!right) wrong.push({ seed, ended })
                } catch (error) {
                    stopped.push(`${name}, order ${seed}: ${String(error)}`)
                }
            }
            if (COUNTS) appendFileSync(COUNTS, `${wrong.length} of ${seeds.length} wrong: ${name}\n`)
            expect(wrong.map(w => JSON.stringify(w))).toEqual([])
        },
        HANG_LIMIT_MS
    )
}

// An account that keeps the time of every value takes longer notes.
export function noteLimit(): number {
    const notes = account.rules === 2 ? 20_000 : 5000
    account.limits = { notes }
    return notes
}

export const ends = (values: unknown[], wanted: unknown): Ending => ({ right: all(values, wanted), ended: values })
