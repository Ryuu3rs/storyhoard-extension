import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// A library put back by a restore that was stopped, and a title given another chapter address on its own site, among
// removals from before and after that, on two or three devices in shuffled orders. One device may still be on 0.35.3,
// which sends no times of single values.

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    findSource: vi.fn(),
    listChaptersForSource: vi.fn()
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { getTombstones } = await import("./account")
const { runAccountSync } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { backgroundWorkSettled } = await import("../on-page/capture")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { resolveChapterUrl, findSource } = await import("../sources/sources")

const START = 1_800_000_000_000
const ORDERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const ID = "demo:manga:t"
type Device = { stores: Record<string, unknown[]>; profile: unknown; storage: Record<string, unknown>; client: string }
let account: FakeAccount
let client = ""

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    await db.transaction("rw", db.tables, async () => {
        for (const table of db.tables) {
            await table.clear()
            await table.bulkPut(device.stores[table.name] ?? [])
        }
    })
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
    client = device.client
    vi.setSystemTime(Date.now() + 60_000)
    try {
        return await act()
    } finally {
        await backgroundWorkSettled()
        for (const table of db.tables) device.stores[table.name] = await table.toArray()
        device.profile = await getProtected("account")
        device.storage = await fakeBrowser.storage.local.get()
    }
}
const newDevice = (titles: LibraryManga[] = [], sentAs = ""): Device => ({
    stores: { manga: titles },
    profile: { token: "weeb_test_token", userId: "u1", invalid: false, lastPushAt: 0, lastSyncAt: 0, autoSync: true },
    storage: {},
    client: sentAs
})
const sync = async (device: Device) => {
    const profile = await on(device, runAccountSync)
    expect(profile.syncProblem).toBeUndefined()
}
const send = (handlers: object, message: { type: string } & Record<string, unknown>) =>
    (handlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[message.type]!(message, {
        sender: {}
    })
const rate = (device: Device, rating: number) =>
    on(device, () => send(libraryHandlers, { type: "library:rate", mangaId: ID, rating }))
const remove = (device: Device) =>
    on(device, async () => {
        await send(libraryHandlers, { type: "library:remove", mangaId: ID })
        await vi.waitFor(async () => expect((await getTombstones())[ID]).toBeDefined())
    })
const clear = (device: Device) =>
    on(device, async () => {
        await send(libraryHandlers, { type: "library:clear" })
        await vi.waitFor(async () => expect((await getTombstones())[ID]).toBeDefined())
    })
// The background is stopped as soon as the titles are back: it stores nothing more.
const restore = (device: Device, isStopped: boolean) =>
    on(device, async () => {
        const { id } = (await db.backups.toArray()).find(row => row.reason === "pre-clear")!
        const { set } = fakeBrowser.storage.local
        if (isStopped) {
            fakeBrowser.storage.local.set = async items => {
                if ((await db.manga.count()) > 0) throw new Error("the background was stopped")
                return set(items)
            }
        }
        await send(dataSyncSettingsHandlers, { type: "data:backup:restore", id }).catch(() => undefined)
        fakeBrowser.storage.local.set = set
        expect(await db.manga.count()).toBe(1)
    })
const relinkInPlace = (device: Device) =>
    on(device, () => {
        const url = "https://demo.example/manga/t/ch-3"
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "demo" } } as never)
        vi.mocked(resolveChapterUrl).mockResolvedValueOnce({
            manga: {
                manga: { ...harbor(), sourceId: undefined },
                sourceId: "demo",
                sourceMangaId: "t",
                url: "https://demo.example/manga/t"
            },
            chapter: { id: "demo:chapter:t:3", mangaId: ID, sourceId: "demo", title: "Ch 3", url, sortKey: 3 },
            pages: []
        } as never)
        return send(libraryHandlers, { type: "library:relink", mangaId: ID, url })
    })

const harbor = (): LibraryManga => ({
    id: ID,
    title: "Harbor",
    normalizedTitle: "harbor",
    sourceId: "demo",
    sourceMangaId: "t",
    sourceUrl: "https://demo.example/manga/t",
    mangaUrl: "https://demo.example/manga/t",
    authors: [],
    status: "ongoing",
    rating: 2,
    lastReadChapterNumber: 2,
    lastReadAt: START - 5000,
    addedAt: START - 10_000,
    updatedAt: START - 5000
})

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}
function shuffled<T>(items: readonly T[], random: () => number): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
}
const ratings = (devices: Device[]) => [
    ...devices.map(({ stores }) => (stores["manga"] as LibraryManga[]).find(({ id }) => id === ID)?.rating ?? "gone"),
    account.live().get(ID)?.["rating"] ?? "gone"
]

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    for (const level of ["debug", "info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    fetchMock.mockImplementation(async (input, init) => {
        // A device on 0.35.3 names no rules.
        const headers = new Headers(init?.headers)
        if (client) headers.set("X-SH-Sync", client)
        const answer = accountAnswer(account, new URL(String(input)), { ...init, headers })
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})
afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

type Played = { a: Device; b: Device; devices: Device[]; random: () => number }
// Every order of one scenario; answers the ratings at its end, by order.
async function play(rules: 1 | 2, withOld: boolean, act: (played: Played) => Promise<unknown>): Promise<unknown[]> {
    const ended: unknown[] = []
    for (const seed of ORDERS) {
        vi.setSystemTime(START)
        await db.delete()
        await db.open()
        await _resetProtectedStoreForTests()
        fakeBrowser.reset()
        vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
        account = new FakeAccount()
        account.rules = rules
        const random = rng(seed)
        const [a, b] = [newDevice([harbor()]), newDevice()]
        const devices = withOld ? [a, b, newDevice([], "ext/1")] : [a, b]
        for (const device of devices) await sync(device)
        await act({ a, b, devices, random })
        for (const device of shuffled(devices, random)) await sync(device)
        for (const device of [...devices, ...devices]) await sync(device)
        ended.push(ratings(devices))
    }
    return ended
}
const all = (value: unknown, withOld: boolean) => ORDERS.map(() => Array(withOld ? 4 : 3).fill(value))

describe.each([
    [1, false],
    [1, true],
    [2, false],
    [2, true]
] as const)("under rules %i, with a device on 0.35.3: %s", (rules, withOld) => {
    const other = ({ b, devices }: Played) => devices[2] ?? b

    it.each([true, false])("a cleared library put back (stopped: %s) stays, whoever syncs first", async isStopped => {
        const ended = await play(rules, withOld, async played => {
            await clear(played.a)
            if (played.random() < 0.4) await sync(played.a)
            if (played.random() < 0.4) await sync(other(played))
            await restore(played.a, isStopped)
        })
        expect(ended).toEqual(all(2, withOld))
    })

    it("a removal after such a restore holds", async () => {
        const ended = await play(rules, withOld, async played => {
            await clear(played.a)
            if (played.random() < 0.4) await sync(played.a)
            await restore(played.a, true)
            if (played.random() < 0.5) await sync(played.a)
            await remove(played.a)
        })
        expect(ended).toEqual(all("gone", withOld))
    })

    it("what another device gave the title before that restore stays", async () => {
        const ended = await play(rules, withOld, async played => {
            await clear(played.a)
            await rate(other(played), 5)
            await sync(other(played))
            await restore(played.a, true)
        })
        expect(ended).toEqual(all(5, withOld))
    })

    it("another chapter address on the same site brings no removed title back, and undoes no restore", async () => {
        const removed = await play(rules, withOld, async played => {
            await clear(played.a)
            await restore(played.a, played.random() < 0.5)
            for (const device of played.devices) await sync(device)
            await relinkInPlace(played.a)
            await sync(played.a)
            await sync(other(played))
            await remove(other(played))
        })
        expect(removed).toEqual(all("gone", withOld))

        const kept = await play(rules, withOld, async played => {
            await remove(played.b)
            await clear(played.a)
            await restore(played.a, played.random() < 0.5)
            if (played.random() < 0.5) await sync(played.a)
            await relinkInPlace(played.a)
        })
        expect(kept.flat()).not.toContain("gone")
    })
})
