import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// A title removed here and added again by hand, before the account heard of either, and then a file or restore point from
// before the removal is put over it.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { runAccountSync } = await import("./account-handlers")
const { getTombstones } = await import("./account")
const { exportDatabase } = await import("../../core/repositories/backups")
const { libraryHandlers } = await import("../library/handlers")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")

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
async function synced(rules: 1 | 2, title = harbor) {
    account = new FakeAccount()
    account.rules = rules
    await db.manga.put(title)
    await runAccountSync()
    expect(account.live().has("t")).toBe(true)
}
afterEach(() => {
    vi.useRealTimers()
})

type Handlers = Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>
const send = (handlers: object, message: { type: string }) =>
    (handlers as Handlers)[message.type]!(message, { sender: {} })

const { rating: _rating, notes: _notes, lastReadChapterNumber: _read, ...unread } = harbor
const { lastReadChapterUrl: _url, lastReadAt: _at, ...bare } = unread

// Removed at two hours and added again at three. Answers what puts the file of one hour over it.
async function addedAgain(own: Partial<LibraryManga> = {}): Promise<() => Promise<unknown>> {
    vi.setSystemTime(NOW + HOUR)
    const envelope = await exportDatabase()
    vi.setSystemTime(NOW + 2 * HOUR)
    await send(libraryHandlers, { type: "library:remove", mangaId: "t" } as never)
    await vi.waitFor(async () => expect((await getTombstones())["t"]).toBeDefined())
    vi.setSystemTime(NOW + 3 * HOUR)
    await db.manga.put({ ...bare, addedAt: Date.now(), updatedAt: Date.now(), ...own })
    vi.setSystemTime(NOW + 4 * HOUR)
    return () => send(dataSyncSettingsHandlers, { type: "data:import", envelope, resolutions: {} } as never)
}

describe.each([1, 2] as const)("an older file over a title that was removed and added again (rules %i)", rules => {
    beforeEach(() => synced(rules))

    it("goes on from what the title held before, here and on the account", async () => {
        const importFile = await addedAgain()
        await importFile()
        await runAccountSync()
        await runAccountSync()
        const held = { rating: 4, notes: "before", lastReadChapterNumber: 12 }
        expect(await db.manga.get("t")).toMatchObject(held)
        expect(account.live().get("t")).toMatchObject(held)
        expect(await getTombstones()).toEqual({})
    })

    it("leaves what another device changed after the file was made", async () => {
        const importFile = await addedAgain()
        const changedAt = NOW + 2.5 * HOUR
        const patch = { clientId: "t", patch: true, rating: 2, clientUpdatedAt: changedAt, at: { rating: changedAt } }
        expect(account.apply([patch], rules === 2 ? "ext/2" : "ext/1").accepted).toEqual(["t"])
        await importFile()
        await runAccountSync()
        await runAccountSync()
        const held = { rating: 2, notes: "before", lastReadChapterNumber: 12 }
        expect(await db.manga.get("t")).toMatchObject(held)
        expect(account.live().get("t")).toMatchObject(held)
    })

    it("keeps what was done with the title since it was added again", async () => {
        const importFile = await addedAgain({ rating: 5, lastReadChapterNumber: 14, lastReadAt: NOW + 3 * HOUR })
        await importFile()
        await runAccountSync()
        await runAccountSync()
        const held = { rating: 5, notes: "before", lastReadChapterNumber: 14 }
        expect(await db.manga.get("t")).toMatchObject(held)
        expect(account.live().get("t")).toMatchObject(held)
    })
})

// What the account gives changes a title too. Only a value it takes off is one that was taken off here.
describe.each([1, 2] as const)("an older file over a title that another device read on since (rules %i)", rules => {
    async function pulled(patch: Partial<LibraryManga>) {
        const at = NOW + 2 * HOUR
        const row = { clientId: "t", patch: true, ...patch, clientUpdatedAt: at }
        const times = { read: at, rating: at }
        const { accepted } = account.apply([rules === 2 ? { ...row, at: times } : row], rules === 2 ? "ext/2" : "ext/1")
        expect(accepted).toEqual(["t"])
        vi.setSystemTime(NOW + 3 * HOUR)
        await runAccountSync()
    }
    const read = { lastReadChapterNumber: 13, lastReadChapterUrl: "https://demo.example/manga/t/ch-13" }
    const importWith = async (own: Partial<LibraryManga>) => {
        vi.setSystemTime(NOW + HOUR)
        const envelope = await exportDatabase()
        envelope.data.manga = [{ ...harbor, ...own }]
        return () => send(dataSyncSettingsHandlers, { type: "data:import", envelope, resolutions: {} } as never)
    }

    it("gives it what it never had", async () => {
        const { rating: _rating, ...unrated } = harbor
        await synced(rules, unrated)
        const importFile = await importWith({ rating: 4, categories: ["Weekly"] })
        await pulled(read)
        expect(await db.manga.get("t")).toMatchObject({ lastReadChapterNumber: 13 })
        await importFile()
        expect(await db.manga.get("t")).toMatchObject({ rating: 4, categories: ["Weekly"], lastReadChapterNumber: 13 })
    })

    it("does not give back what that device took off", async () => {
        await synced(rules)
        const importFile = await importWith({})
        await pulled({ ...read, rating: null } as never)
        expect((await db.manga.get("t"))?.rating).toBeUndefined()
        await importFile()
        const after = await db.manga.get("t")
        expect(after?.rating).toBeUndefined()
        expect(after).toMatchObject({ notes: "before", lastReadChapterNumber: 13 })
    })
})
