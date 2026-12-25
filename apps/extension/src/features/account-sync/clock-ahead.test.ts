import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer, type Item, type Row } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { setRating } = await import("../../core/repositories/titles")
const { getTombstones, recordTombstone } = await import("./account")
const { runAccountSync } = await import("./account-handlers")

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const DAY = 24 * HOUR

function title(extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: "t",
        title: "Harbor",
        normalizedTitle: "harbor",
        sourceId: "demo",
        sourceMangaId: "t",
        sourceUrl: "https://demo.example/manga/t",
        mangaUrl: "https://demo.example/manga/t",
        authors: [],
        status: "ongoing",
        addedAt: 1000,
        updatedAt: 1000,
        ...extra
    }
}

let account: FakeAccount
let pushed: Item[]

// The time here is NOW and this device's clock is `ahead` of it.
function deviceClockAhead(ahead: number, account: FakeAccount) {
    vi.setSystemTime(NOW + ahead)
    account.now = () => Date.now() - ahead
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    vi.spyOn(fakeBrowser.tabs, "query").mockResolvedValue([])
    await setProtected("account", {
        token: "weeb_test_token",
        userId: "u1",
        invalid: false,
        lastPushAt: 0,
        lastSyncAt: 0,
        autoSync: true
    })
    account = new FakeAccount()
    pushed = []
    fetchMock.mockImplementation(async (input, init) => {
        if (init?.method === "POST") pushed.push(...(JSON.parse(String(init.body)) as { items: Item[] }).items)
        const answer = accountAnswer(account, new URL(String(input)), init)
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})
afterEach(() => {
    vi.useRealTimers()
})

describe("a sync on a device whose clock is a day ahead", () => {
    it("sends and keeps the times of what was done as they were", async () => {
        deviceClockAhead(DAY, account)
        const readAt = NOW + DAY - 2 * HOUR
        await db.manga.put(
            title({ addedAt: 1000, updatedAt: NOW + DAY - HOUR, lastReadAt: readAt, lastReadChapterNumber: 7 })
        )
        await recordTombstone("gone", undefined, NOW + DAY - HOUR)
        await runAccountSync()

        const times = { addedAt: 1000, updatedAt: NOW - HOUR, lastReadAt: NOW - 2 * HOUR }
        expect(await db.manga.get("t")).toMatchObject(times)
        expect(Object.fromEntries(pushed.map(item => [item.clientId, item.clientUpdatedAt]))).toEqual({
            t: NOW - HOUR,
            gone: NOW - HOUR
        })

        pushed = []
        await setRating("t", 4)
        await runAccountSync()
        expect(pushed).toMatchObject([{ clientId: "t", rating: 4, clientUpdatedAt: NOW }])
        expect((await db.manga.get("t"))!.updatedAt).toBe(NOW)
    })

    it("keeps a title that was added again after its removal", async () => {
        account.holds([{ ...pulledRow(), clientUpdatedAt: NOW - 3 * DAY }])
        deviceClockAhead(DAY, account)
        await recordTombstone("t", undefined, NOW - HOUR)
        const addedAt = NOW + HOUR
        await db.manga.put(title({ addedAt, updatedAt: addedAt }))
        await runAccountSync()

        expect(pushed.map(item => item["deleted"] ?? null)).toEqual([true, false])
        expect(account.live().has("t")).toBe(true)
        expect(await db.manga.get("t")).toBeDefined()
        expect(await getTombstones()).toEqual({})
    })

    it.each([
        ["half a minute ahead", 30_000, undefined],
        ["right, and the account answers no time that can be", 0, 9000]
    ])("leaves the times alone when the clock is %s", async (_name, ahead, answered) => {
        deviceClockAhead(ahead, account)
        if (answered) account.now = () => answered
        const updatedAt = Date.now()
        await db.manga.put(title({ addedAt: updatedAt, updatedAt }))
        await runAccountSync()
        expect(await db.manga.get("t")).toMatchObject({ addedAt: updatedAt, updatedAt })
    })
})

function pulledRow(extra: Record<string, unknown> = {}): Row {
    const { id, sourceUrl: _url, authors: _authors, addedAt: _added, updatedAt, ...rest } = title()
    return { ...rest, clientId: id, clientUpdatedAt: updatedAt, deleted: false, seq: 1, ...extra } as Row
}

describe("a title the account holds with times that have not come yet", () => {
    const later = NOW + DAY
    beforeEach(async () => {
        account.holds([
            pulledRow({
                clientUpdatedAt: later,
                readingStatus: "paused",
                readingStatusUpdatedAt: later,
                lastReadChapterNumber: 3,
                lastReadAt: later,
                progressResetAt: later,
                latestChapterNumber: 9,
                latestResetAt: later
            })
        ])
        await runAccountSync()
    })

    it("is shown here with times no later than this device can believe", async () => {
        const { updatedAt, readingStatusUpdatedAt, progressResetAt } = (await db.manga.get("t"))!
        for (const at of [updatedAt, readingStatusUpdatedAt, progressResetAt]) expect(at).toBe(NOW + 60_000)
        expect(pushed).toEqual([])
    })

    it("still takes an edit made here, also when another device touches it first", async () => {
        vi.setSystemTime(NOW + HOUR)
        const edits = { lastReadChapterNumber: 4, readingStatus: "dropped" as const, latestChapterNumber: 10 }
        await db.manga.update("t", {
            ...edits,
            lastReadAt: Date.now(),
            readingStatusUpdatedAt: Date.now(),
            updatedAt: Date.now()
        })
        account.rows.set("t", { ...account.rows.get("t")!, rating: 2, clientUpdatedAt: later + 1, seq: ++account.seq })
        await runAccountSync()

        const wanted = { ...edits, rating: 2 }
        expect(await db.manga.get("t")).toMatchObject(wanted)
        expect(account.rows.get("t")).toMatchObject(wanted)

        pushed = []
        vi.setSystemTime(NOW + 2 * HOUR)
        await setRating("t", 5)
        await runAccountSync()
        await runAccountSync()
        expect(account.rows.get("t")).toMatchObject({ ...edits, rating: 5 })
        expect(await db.manga.get("t")).toMatchObject({ ...edits, rating: 5 })
        expect(pushed).toHaveLength(1)
    })
})
