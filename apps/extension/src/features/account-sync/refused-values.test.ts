import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer, type Item } from "../../test-support/fake-account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { setMangaNote } = await import("../../core/repositories/library")
const { setRating } = await import("../../core/repositories/titles")
const { libraryHandlers } = await import("../library/handlers")
const { runAccountSync } = await import("./account-handlers")

const LONG = "n".repeat(5001)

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
let requests: Item[][]

async function sync() {
    requests = []
    return runAccountSync()
}

beforeEach(async () => {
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
    account.limits = { title: 300, normalizedTitle: 300, notes: 5000 }
    fetchMock.mockImplementation(async (input, init) => {
        if (init?.method === "POST") requests.push((JSON.parse(String(init.body)) as { items: Item[] }).items)
        const answer = accountAnswer(account, new URL(String(input)), init)
        return new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
    })
})

describe("a value the account refuses", () => {
    it("holds back nothing else of its title, and is named and kept here", async () => {
        await db.manga.put(title())
        await sync()
        await setMangaNote("t", LONG)
        await setRating("t", 4)
        const profile = await sync()

        expect(requests.map(items => items.map(item => Object.keys(item).includes("notes")))).toEqual([[true], [false]])
        expect(account.rows.get("t")).toMatchObject({ rating: 4, notes: null })
        expect(profile.syncProblem).toBeUndefined()
        expect(profile.notTaken).toEqual([{ title: "Harbor", field: "notes" }])
        expect((await db.manga.get("t"))!.notes).toBe(LONG)
    })

    it("is asked about once a sync, without a write, until it fits", async () => {
        await db.manga.put(title())
        await sync()
        await setMangaNote("t", LONG)
        await sync()
        const { seq } = account
        expect((await sync()).notTaken).toHaveLength(1)
        expect(requests).toHaveLength(1)
        expect(account.seq).toBe(seq)

        await setMangaNote("t", "short")
        expect((await sync()).notTaken).toBeUndefined()
        expect(account.rows.get("t")!["notes"]).toBe("short")
        await sync()
        expect(requests).toEqual([])
    })

    it("does not keep a new title off the account", async () => {
        await db.manga.bulkPut([title({ notes: LONG, rating: 3 }), title({ id: "other", rating: 2 })])
        const profile = await sync()
        expect(account.rows.get("t")).toMatchObject({ title: "Harbor", rating: 3 })
        expect(account.rows.get("other")).toMatchObject({ rating: 2 })
        expect(profile.notTaken).toEqual([{ title: "Harbor", field: "notes" }])
    })

    it("is named when the title cannot go without it", async () => {
        const name = "x".repeat(301)
        await db.manga.put(title({ title: name, normalizedTitle: name }))
        const profile = await sync()
        expect(requests).toHaveLength(1)
        expect(account.rows.has("t")).toBe(false)
        expect(profile.notTaken?.map(({ field }) => field)).toEqual(["title", "normalizedTitle"])
        expect((await db.manga.get("t"))!.title).toBe(name)
    })

    it("holds back nothing else when it is the new name of a title or its plain form", async () => {
        for (const extra of ["", "!"]) {
            const id = `t${extra}`
            await db.manga.put(title({ id }))
            await sync()
            const name = "x".repeat(extra ? 300 : 301)
            await db.manga.update(id, { title: name + extra, normalizedTitle: name })
            await setRating(id, 4)
            const { notTaken } = await sync()
            expect(notTaken?.length).toBeGreaterThan(0)
            expect(account.rows.get(id)).toMatchObject({ title: "Harbor", normalizedTitle: "harbor", rating: 4 })
        }
    })

    it("does not keep a title that was merged into its own on the account", async () => {
        await db.manga.bulkPut([title(), title({ id: "u", title: "Harbour", normalizedTitle: "harbour" })])
        await sync()
        await setMangaNote("t", LONG)
        const merge = { type: "library:merge", primaryId: "t", loserIds: ["u"] } as never
        await libraryHandlers["library:merge"]!(merge, { sender: {} as never })
        await sync()
        expect([...account.live().keys()]).toEqual(["t"])
    })

    it("is counted when there are more than are named", async () => {
        const many = Array.from({ length: 25 }, (_, i) => title({ id: `t${i}`, title: `Harbor ${i}`, notes: LONG }))
        await db.manga.bulkPut(many)
        expect(await sync()).toMatchObject({ notTaken: { length: 20 }, notTakenMore: 5 })
    })

    it("is not taken from an answer about the message itself", async () => {
        await db.manga.put(title())
        await sync()
        account.rows.delete("t")
        await setRating("t", 5)
        const profile = await sync()
        expect(requests).toHaveLength(1)
        expect(profile.notTaken).toBeUndefined()
    })
})

it("sends a name with its plain form when only its capitals changed", async () => {
    await db.manga.put(title())
    await sync()
    await db.manga.update("t", { title: "HARBOR" })
    await setRating("t", 4)
    await sync()
    expect(account.rows.get("t")).toMatchObject({ title: "HARBOR", normalizedTitle: "harbor", rating: 4 })
})
