import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// The account keeps the time of every value. Another device removes a title after this one pulled and before it pushes,
// so the removal and its reason come only with the answer to the push.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { setRating } = await import("../../core/repositories/titles")
const { runAccountSync } = await import("./account-handlers")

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
    account = new FakeAccount()
    account.rules = 2
    fetchMock.mockImplementation(async (input, init) => {
        if (init?.method === "POST") {
            const during = account.duringNextPush
            account.duringNextPush = undefined
            await during?.()
        }
        const answer = accountAnswer(account, new URL(String(input)), init)
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
    await db.manga.put(harbor)
    await runAccountSync()
    expect(account.live().has("t")).toBe(true)
})
afterEach(() => {
    vi.useRealTimers()
})

const removedDuringThePush = (at: number, why: "reader" | "clear") => {
    account.duringNextPush = async () => {
        const names = { clientId: "t", title: "Harbor", normalizedTitle: "harbor" }
        const removal = { ...names, deleted: true, clientUpdatedAt: at, removed: { at, why, seenJoined: 0 } }
        expect(account.apply([removal], "ext/2").accepted).toEqual(["t"])
    }
}

describe("a title another device removes while this one sends a change of it", () => {
    it.each(["reader", "clear"] as const)("goes here too when the change was before that (%s)", async why => {
        vi.setSystemTime(NOW + HOUR)
        await setRating("t", 4)
        vi.setSystemTime(NOW + 3 * HOUR)
        removedDuringThePush(NOW + 2 * HOUR, why)
        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()

        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()
        expect(account.live().has("t")).toBe(false)
    })

    it("stays, with all that was read, when the change came after that", async () => {
        vi.setSystemTime(NOW + 2 * HOUR)
        await setRating("t", 4)
        vi.setSystemTime(NOW + 3 * HOUR)
        removedDuringThePush(NOW + HOUR, "reader")
        await runAccountSync()
        await runAccountSync()
        const kept = { rating: 4, lastReadChapterNumber: 12, lastReadAt: harbor.lastReadAt }
        expect(await db.manga.get("t")).toMatchObject(kept)
        expect(account.live().get("t")).toMatchObject(kept)
        // A reset would take back what a third device read.
        expect(account.live().get("t")!["progressResetAt"] ?? null).toBeNull()
    })

    it("goes here with a cleared library, whatever was changed in it since", async () => {
        vi.setSystemTime(NOW + 2 * HOUR)
        await setRating("t", 4)
        vi.setSystemTime(NOW + 3 * HOUR)
        removedDuringThePush(NOW + HOUR, "clear")
        await runAccountSync()
        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()
        expect(account.live().has("t")).toBe(false)
    })

    it("hands on what was read here when it goes, for when it is added again", async () => {
        vi.setSystemTime(NOW + HOUR)
        await db.manga.update("t", {
            lastReadChapterNumber: 15,
            lastReadChapterUrl: "https://demo.example/manga/t/ch-15",
            lastReadAt: Date.now(),
            updatedAt: Date.now()
        })
        vi.setSystemTime(NOW + 3 * HOUR)
        removedDuringThePush(NOW + 2 * HOUR, "reader")
        await runAccountSync()
        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()
        expect(account.rows.get("t")).toMatchObject({ deleted: true, lastReadChapterNumber: 15 })
    })
})
