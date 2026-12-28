import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// A removal is parked before the title is deleted or merged here. The background stops between the two: the title is
// still here, and its removal waits for the next sync.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { runAccountSync } = await import("./account-handlers")
const { getTombstones, recordTombstones } = await import("./account")
const { libraryHandlers } = await import("../library/handlers")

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
afterEach(() => {
    vi.useRealTimers()
})

// On the same site, so a merge goes on from the furthest of the two.
const other: LibraryManga = {
    ...harbor,
    id: "u",
    sourceMangaId: "u",
    sourceUrl: "https://demo.example/manga/u",
    mangaUrl: "https://demo.example/manga/u",
    notes: "from the other",
    lastReadChapterNumber: 30,
    lastReadChapterUrl: "https://demo.example/manga/u/ch-30",
    lastReadAt: NOW - 24 * HOUR,
    updatedAt: NOW - 24 * HOUR
}
const merge = () =>
    (libraryHandlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)["library:merge"]!(
        { type: "library:merge", primaryId: "t", loserIds: ["u"] },
        { sender: {} }
    )

describe.each([1, 2] as const)("the background stops before a title is deleted here (rules %i)", rules => {
    beforeEach(async () => {
        account = new FakeAccount()
        account.rules = rules
        await db.manga.bulkPut([harbor, other])
        await runAccountSync()
        expect([...account.live().keys()].sort()).toEqual(["t", "u"])
        vi.setSystemTime(NOW + HOUR)
    })
    const syncTwice = async () => {
        vi.setSystemTime(Date.now() + HOUR)
        await runAccountSync()
        await runAccountSync()
    }
    const here = async () => (await db.manga.toArray()).map(row => row.id).sort()
    const there = () => [...account.live().keys()].sort()

    it("a merge loses nothing of either title, and can be made again", async () => {
        await recordTombstones(["u"], "t")
        await syncTwice()
        const furthest = (rows: Iterable<{ lastReadChapterNumber?: number | null }>) =>
            Math.max(...[...rows].map(row => row.lastReadChapterNumber ?? 0))
        const notes = (rows: Iterable<{ notes?: string | null }>) => [...rows].map(row => row.notes).join(" ")
        for (const rows of [await db.manga.toArray(), [...account.live().values()]] as never[][]) {
            expect(furthest(rows)).toBe(30)
            expect(notes(rows)).toContain("before")
            expect(notes(rows)).toContain("from the other")
        }
        expect(await here()).toEqual(there())
        if ((await here()).includes("u")) await merge()
        await syncTwice()
        expect(await here()).toEqual(["t"])
        expect(there()).toEqual(["t"])
        expect((await db.manga.get("t"))?.lastReadChapterNumber).toBe(30)
        expect(account.live().get("t")?.lastReadChapterNumber).toBe(30)
    })

    it.each(["reader", "clear"] as const)("a removal (%s) ends the same here and on the account", async why => {
        await recordTombstones(["u"], undefined, Date.now(), why)
        await syncTwice()
        expect(await here()).toEqual(there())
        expect(await here()).toContain("t")
        expect(await getTombstones()).toEqual({})
    })
})
