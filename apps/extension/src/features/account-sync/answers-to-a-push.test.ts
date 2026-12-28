import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// One device and an account. What the other devices do reaches the account directly.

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

// The removal and its reason come only with the answer to the push: this device pulled before it.
const removedDuringThePush = (at: number, why: "reader" | "clear") => {
    account.duringNextPush = async () => {
        const names = { clientId: "t", title: "Harbor", normalizedTitle: "harbor" }
        const removal = { ...names, deleted: true, clientUpdatedAt: at, removed: { at, why, seenJoined: 0 } }
        expect(account.apply([removal], "ext/2").accepted).toEqual(["t"])
    }
}

describe("a title another device removes while this one sends a change of it", () => {
    beforeEach(() => synced(2))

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

    it("comes back when it is added again here, also by a clock that is behind", async () => {
        const behind = 5 * HOUR
        account.now = () => Date.now() + behind
        vi.setSystemTime(NOW + HOUR)
        await setRating("t", 4)
        vi.setSystemTime(NOW + 3 * HOUR)
        removedDuringThePush(account.now() - HOUR, "reader")
        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()

        vi.setSystemTime(NOW + 4 * HOUR)
        await db.manga.put({ ...harbor, lastReadChapterNumber: 1, addedAt: Date.now(), updatedAt: Date.now() })
        await runAccountSync()
        await runAccountSync()
        expect(await db.manga.get("t")).toBeDefined()
        expect(account.live().has("t")).toBe(true)
    })
})

describe("a value the account shows already", () => {
    beforeEach(() => synced(2))

    it("given here once more stands over an earlier change of another device", async () => {
        vi.setSystemTime(NOW + HOUR)
        await setRating("t", 4)
        await runAccountSync()
        vi.setSystemTime(NOW + 3 * HOUR)
        await setRating("t", 4)
        await runAccountSync()

        const changedAt = NOW + 2 * HOUR
        account.apply(
            [{ clientId: "t", patch: true, rating: 2, clientUpdatedAt: changedAt, at: { rating: changedAt } }],
            "ext/2"
        )
        vi.setSystemTime(NOW + 4 * HOUR)
        await runAccountSync()
        expect(account.live().get("t")).toMatchObject({ rating: 4 })
        expect(await db.manga.get("t")).toMatchObject({ rating: 4 })
    })
})

it.each([1, 2] as const)("a value set here last, by a clock that is behind, stands (rules %i)", async rules => {
    await synced(rules)
    const changedAt = NOW + 2 * HOUR
    const patch = { clientId: "t", patch: true, rating: 2, clientUpdatedAt: changedAt }
    const isTaken = account.apply([rules === 2 ? { ...patch, at: { rating: changedAt } } : patch], `ext/${rules}`)
    expect(isTaken.accepted).toEqual(["t"])
    vi.setSystemTime(changedAt + HOUR)
    await runAccountSync()
    expect(await db.manga.get("t")).toMatchObject({ rating: 2 })

    vi.setSystemTime(changedAt - HOUR)
    await setRating("t", 5)
    await runAccountSync()
    await runAccountSync()
    expect(account.live().get("t")).toMatchObject({ rating: 5 })
    expect(await db.manga.get("t")).toMatchObject({ rating: 5 })
})
// The removal is dated right after what the account showed last, so that a change of any other device comes after it.
describe("an import another device takes back while this one sends a change of a title it brought", () => {
    beforeEach(() => synced(1))
    const takenBackDuringThePush = () => {
        const { clientUpdatedAt } = account.rows.get("t")!
        account.duringNextPush = async () => {
            const names = { clientId: "t", title: "Harbor", normalizedTitle: "harbor" }
            const removal = { ...names, deleted: true, clientUpdatedAt: clientUpdatedAt + 1 }
            expect(account.apply([removal], "ext/1").accepted).toEqual(["t"])
        }
    }

    it("leaves the title the reader changed here", async () => {
        vi.setSystemTime(NOW + HOUR)
        await setRating("t", 4)
        takenBackDuringThePush()
        await runAccountSync()
        await runAccountSync()
        const kept = { rating: 4, lastReadChapterNumber: 12 }
        expect(await db.manga.get("t")).toMatchObject(kept)
        expect(account.live().get("t")).toMatchObject(kept)
    })

    it("takes one with it in which only a check found something", async () => {
        vi.setSystemTime(NOW + HOUR)
        await db.manga.update("t", { latestChapterNumber: 30, coverUrl: "https://demo.example/cover.webp" })
        takenBackDuringThePush()
        await runAccountSync()
        await runAccountSync()
        expect(await db.manga.get("t")).toBeUndefined()
        expect(account.live().has("t")).toBe(false)
    })
})
