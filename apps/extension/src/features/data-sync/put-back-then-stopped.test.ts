import "fake-indexeddb/auto"
import Dexie from "dexie"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// A library that was cleared is put back, and the background stops right after the titles are written: what it notes
// after that, that their removals are not to be sent any more, never comes to be.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { runAccountSync } = await import("../account-sync/account-handlers")
const { getTombstones } = await import("../account-sync/account")
const { exportDatabase } = await import("../../core/repositories/backups")
const { libraryHandlers } = await import("../library/handlers")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

const harbor: LibraryManga = {
    id: "t",
    title: "Harbor",
    normalizedTitle: "harbor",
    sourceId: "demo",
    sourceMangaId: "t",
    sourceUrl: "https://demo.example/manga/t",
    mangaUrl: "https://demo.example/manga/t",
    authors: [],
    status: "ongoing",
    rating: 4,
    notes: "before",
    lastReadChapterNumber: 12,
    lastReadChapterUrl: "https://demo.example/manga/t/ch-12",
    lastReadAt: NOW - 48 * HOUR,
    addedAt: NOW - 72 * HOUR,
    updatedAt: NOW - 48 * HOUR
}

let account: FakeAccount

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
    const times = { lastPushAt: 0, lastSyncAt: 0 }
    await setProtected("account", { token: "weeb_test_token", userId: "u1", invalid: false, autoSync: true, ...times })
    fetchMock.mockImplementation(async (input, init) => {
        if (init?.method === "POST") {
            const during = account.duringNextPush
            account.duringNextPush = undefined
            await during?.()
        }
        const answer = accountAnswer(account, new URL(String(input)), init)
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})
async function synced(rules: 1 | 2) {
    account = new FakeAccount()
    account.rules = rules
    await db.manga.put(harbor)
    await runAccountSync()
    expect(account.live().has("t")).toBe(true)
}
afterEach(() => {
    vi.useRealTimers()
})

type Handlers = Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>
const send = (handlers: object, message: { type: string }) =>
    (handlers as Handlers)[message.type]!(message, { sender: {} })

const isBack = async () => (await db.manga.count()) > 0

// Nothing is read or written any more from the first time that `at` asks for it with the titles back in the library.
function stopOnceBack(at: "before it looks at them" | "before it notes anything") {
    const stopped = new Error("the background was stopped")
    const local = fakeBrowser.storage.local
    const [write, all] = [local.set.bind(local), db.manga.toArray.bind(db.manga)]
    let stops = 0
    vi.spyOn(local, "set").mockImplementation(async items => {
        if (!(await isBack())) return write(items)
        stops++
        throw stopped
    })
    if (at === "before it looks at them") {
        const look = async () => {
            if (!(await isBack())) return all()
            stops++
            throw stopped
        }
        vi.spyOn(db.manga, "toArray").mockImplementation((() => (Dexie.currentTransaction ? all() : look())) as never)
    }
    return () => stops
}

describe.each([1, 2] as const)("a cleared library that is put back, and the background stops (rules %i)", rules => {
    beforeEach(() => synced(rules))

    it.each(
        (["a restore point", "a file"] as const).flatMap(from =>
            (["before it looks at them", "before it notes anything"] as const).map(at => [from, at] as const)
        )
    )("from %s, %s: it stays, here and on the account", async (from, at) => {
        vi.setSystemTime(NOW + HOUR)
        const envelope = await exportDatabase()
        vi.setSystemTime(NOW + 2 * HOUR)
        await send(libraryHandlers, { type: "library:clear" })
        await vi.waitFor(async () => expect((await getTombstones())["t"]).toBeDefined())
        const { id } = (await db.backups.toArray()).find(row => row.reason === "pre-clear")!
        vi.setSystemTime(NOW + 3 * HOUR)
        const stops = stopOnceBack(at)
        const putBack = {
            "a restore point": { type: "data:backup:restore", id },
            "a file": { type: "data:import", envelope, resolutions: {} }
        }
        await send(dataSyncSettingsHandlers, putBack[from]).catch(() => undefined)
        expect(stops()).toBeGreaterThan(0)
        vi.restoreAllMocks()
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
        expect(await db.manga.count()).toBe(1)

        vi.setSystemTime(NOW + 4 * HOUR)
        await runAccountSync()
        await runAccountSync()
        const held = { rating: 4, notes: "before", lastReadChapterNumber: 12 }
        expect(await db.manga.get("t")).toMatchObject(held)
        expect(account.live().get("t")).toMatchObject(held)
        expect(await getTombstones()).toEqual({})
    })
})
