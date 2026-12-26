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
const { isAsImported, markImported } = await import("../../core/repositories/title-fields")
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

describe("a clock that was a day ahead and is right again before the sync", () => {
    const late = NOW + DAY

    it("leaves no time that beats what is done later on another device", async () => {
        account.holds([pulledRow({ lastReadChapterNumber: 2 }), pulledRow({ clientId: "gone", seq: 2 })])
        await runAccountSync()
        await db.manga.update("t", {
            lastReadChapterNumber: 7,
            lastReadAt: late - 2000,
            readingStatus: "paused",
            readingStatusUpdatedAt: late - 1000,
            updatedAt: late - 1000
        })
        await db.manga.delete("gone")
        await recordTombstone("gone", undefined, late)
        await runAccountSync()

        expect(await db.manga.get("t")).toMatchObject({
            lastReadAt: NOW - 1000,
            readingStatusUpdatedAt: NOW,
            updatedAt: NOW
        })
        const held = { lastReadChapterNumber: 7, readingStatus: "paused", readingStatusUpdatedAt: NOW }
        expect(account.rows.get("t")).toMatchObject({ ...held, clientUpdatedAt: NOW })
        expect(account.rows.get("gone")).toMatchObject({ deleted: true, clientUpdatedAt: NOW + 1 })

        pushed = []
        vi.setSystemTime(NOW + HOUR)
        const there = { readingStatus: "dropped", readingStatusUpdatedAt: Date.now(), clientUpdatedAt: Date.now() }
        account.rows.set("t", { ...account.rows.get("t")!, ...there, seq: ++account.seq })
        account.rows.set("gone", { ...pulledRow({ clientId: "gone", ...there }), seq: ++account.seq })
        await runAccountSync()
        expect((await db.manga.get("t"))!.readingStatus).toBe("dropped")
        expect(await db.manga.get("gone")).toBeDefined()
        expect(pushed).toEqual([])
    })

    it("adds a title fresh that was removed then and added again since", async () => {
        const old = { notes: "old note", readingStatus: "paused" as const, lastReadChapterNumber: 9 }
        account.holds([pulledRow({ ...old, clientUpdatedAt: NOW - HOUR })])
        await runAccountSync()
        await db.manga.delete("t")
        await recordTombstone("t", undefined, late)
        vi.setSystemTime(NOW + 1000)
        await db.manga.put(title({ addedAt: Date.now(), updatedAt: Date.now() }))
        vi.setSystemTime(NOW + 2000)
        await runAccountSync()

        for (const row of [(await db.manga.get("t"))!, account.live().get("t")!] as Record<string, unknown>[])
            for (const field of Object.keys(old)) expect(row[field] ?? null, field).toBeNull()
    })

    it("still lets an import be undone that was made then", async () => {
        vi.setSystemTime(late)
        const { imported } = markImported(title({ lastReadAt: late - HOUR }), 1)
        await db.manga.put(title({ lastReadAt: late - HOUR, imported: imported! }))
        await db.manga.put(title({ id: "rated", rating: 3, imported: imported! }))
        vi.setSystemTime(NOW)
        await runAccountSync()

        const [rated, untouched] = await db.manga.orderBy("id").toArray()
        expect(untouched).toMatchObject({ lastReadAt: NOW - HOUR, imported: { at: NOW } })
        expect([rated!, untouched!].map(isAsImported)).toEqual([false, true])
    })
})

it("takes a removal to be later than what the account last showed, however far the clock is ahead", async () => {
    account.holds([pulledRow({ clientUpdatedAt: NOW - HOUR })])
    await runAccountSync()
    await db.manga.delete("t")
    await recordTombstone("t", undefined, NOW + HOUR)
    deviceClockAhead(DAY, account)
    await runAccountSync()
    expect(account.live().has("t")).toBe(false)
    expect(await db.manga.get("t")).toBeUndefined()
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

describe("a status with a time that has not come yet on a title that has none", () => {
    const later = NOW + DAY
    beforeEach(async () => {
        const status = { readingStatus: "paused", readingStatusUpdatedAt: later }
        account.holds([pulledRow({ ...status, clientUpdatedAt: NOW - HOUR })])
        await runAccountSync()
    })

    it("does not make other edits later than they are, so another device's next one still counts", async () => {
        await setRating("t", 4)
        await runAccountSync()
        expect(pushed).toMatchObject([{ clientId: "t", rating: 4, clientUpdatedAt: NOW }])
    })

    it("still gives way to a status set here, also after other edits", async () => {
        await setRating("t", 4)
        await runAccountSync()
        vi.setSystemTime(NOW + HOUR)
        const at = Date.now()
        await db.manga.update("t", { readingStatus: "dropped", readingStatusUpdatedAt: at, updatedAt: at })
        await runAccountSync()
        expect(account.rows.get("t")).toMatchObject({ readingStatus: "dropped", clientUpdatedAt: NOW + HOUR })
        expect(await db.manga.get("t")).toMatchObject({ readingStatus: "dropped", rating: 4 })
    })
})
