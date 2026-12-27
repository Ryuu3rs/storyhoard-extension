import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { accountAnswer, FakeAccount } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// The reader clears values on one device, and a file from before is imported on either, in shuffled orders.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()

let account: FakeAccount
vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const answer = accountAnswer(account, new URL(input instanceof Request ? input.url : String(input)), init)
        return answer === undefined ? new Response("", { status: 404 }) : Response.json(answer)
    })
)

const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { setMangaNote } = await import("../../core/repositories/library")
const { changeCategories, setOnHold, setRating } = await import("../../core/repositories/titles")
const { runAccountSync } = await import("./account-handlers")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const ctx = { sender: {} as never }

type Device = { tables: Record<string, unknown[]>; storage: Record<string, unknown>; profile: unknown }
const newDevice = (): Device => ({
    tables: {},
    storage: {},
    profile: {
        token: "weeb_test_token_1234567890",
        userId: "u1",
        invalid: false,
        lastPushAt: 0,
        lastSyncAt: 0,
        autoSync: true
    }
})

async function on<T>(device: Device, act: () => Promise<T>): Promise<T> {
    for (const table of db.tables) {
        await table.clear()
        await table.bulkPut(device.tables[table.name] ?? [])
    }
    await setProtected("account", device.profile)
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(device.storage)
    vi.setSystemTime(Date.now() + 1000)
    try {
        return await act()
    } finally {
        for (const table of db.tables) device.tables[table.name] = await table.toArray()
        device.storage = await fakeBrowser.storage.local.get()
        device.profile = await getProtected("account")
    }
}
const sync = (device: Device) =>
    on(device, async () => {
        expect((await runAccountSync()).syncProblem).toBeUndefined()
    })

const ID = "old:manga:moon"
const title: LibraryManga = {
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "ongoing",
    addedAt: 1000,
    updatedAt: 1000,
    sourceId: "old",
    sourceMangaId: "moon",
    sourceUrl: "https://old.example/moon",
    mangaUrl: "https://old.example/moon",
    notes: "mine",
    rating: 4,
    categories: ["Weekly", "Kite"]
}

function shuffled<T>(list: readonly T[], seed: number): T[] {
    let state = seed * 2_654_435_761
    const next = () => (state = (state * 48_271 + 11) % 2_147_483_647) / 2_147_483_647
    return list
        .map(item => ({ item, place: next() }))
        .sort((a, b) => a.place - b.place)
        .map(({ item }) => item)
}

const takeCopy = () => dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx)
const bring = (envelope: unknown) =>
    dataSyncSettingsHandlers["data:import"]!(
        { type: "data:import", envelope: structuredClone(envelope), resolutions: {} } as never,
        ctx
    )
const valuesOf = (device: Device) =>
    on(device, async () => {
        const [row, another] = await db.manga.toArray()
        expect(another).toBeUndefined()
        return { rating: row!.rating, notes: row!.notes, categories: row!.categories, onHold: row!.onHold }
    })
const onAccount = () => {
    const { rating, notes, categories, onHold } = account.live().get(ID)!
    return { rating, notes: notes || null, categories, onHold }
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(1_800_000_000_000)
    await db.delete()
    await db.open()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    account = new FakeAccount()
})
afterEach(() => {
    vi.useRealTimers()
})

describe.each([1, 2] as const)("with an account of rules %i", { timeout: 30_000 }, rules => {
    let [a, b] = [newDevice(), newDevice()]
    let old: unknown
    beforeEach(async () => {
        account.rules = rules
        ;[a, b] = [newDevice(), newDevice()]
        await on(a, async () => {
            await db.manga.put(title)
            old = structuredClone(await takeCopy())
        })
        await sync(a)
        await sync(b)
    })
    const clear = async () => {
        await setRating(ID, undefined)
        await setMangaNote(ID, undefined)
        await changeCategories(ID, { remove: ["Weekly"] })
    }
    const settle = async () => {
        for (const device of [a, b, a, b]) await sync(device)
        const { seq } = account
        for (const device of [a, b]) await sync(device)
        expect(account.seq).toBe(seq)
    }

    it.each(Array.from({ length: 24 }, (_, i) => i + 1))(
        "what was cleared stays so on both and there, whoever imports an older file (%i)",
        async seed => {
            const work = [
                () => on(a, clear),
                () => on(a, () => bring(old)),
                () => on(a, () => bring(old)),
                () => on(b, () => bring(old)),
                () => on(b, () => bring(old)),
                () => on(b, () => setOnHold(ID, true)),
                ...[a, b, a, b].map(device => () => sync(device))
            ]
            for (const act of shuffled<() => Promise<unknown>>(work, seed)) await act()
            await settle()
            await on(seed % 2 ? a : b, () => bring(old))
            await settle()
            const left = { categories: ["Kite"], onHold: true }
            expect(await valuesOf(a)).toEqual({ ...left, rating: undefined, notes: undefined })
            expect(await valuesOf(b)).toEqual({ ...left, rating: undefined, notes: undefined })
            expect(onAccount()).toEqual({ ...left, rating: null, notes: null })
        }
    )

    it.each(["a", "b"])("a file made after the clearing brings the values back everywhere, on %s", async where => {
        await on(a, clear)
        await sync(a)
        await sync(b)
        vi.setSystemTime(Date.now() + 60_000)
        const later = { ...(old as object), exportedAt: Date.now() }
        await on(where === "a" ? a : b, () => bring(later))
        await settle()
        for (const values of [await valuesOf(a), await valuesOf(b), onAccount()]) {
            expect(values).toMatchObject({ rating: 4, notes: "mine" })
            expect((values.categories as string[]).toSorted()).toEqual(["Kite", "Weekly"])
        }
    })
})
