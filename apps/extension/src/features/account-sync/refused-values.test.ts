import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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
const { createBackup, exportDatabase } = await import("../../core/repositories/backups")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { runAccountSync } = await import("./account-handlers")

const LONG = "n".repeat(5001)
const LINKED = {
    token: "weeb_test_token",
    userId: "u1",
    invalid: false,
    lastPushAt: 0,
    lastSyncAt: 0,
    autoSync: true
}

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
    await setProtected("account", LINKED)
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

// The account never had such a value, so what it shows is no later version of it, whatever rewrote the library here.
describe("a value too long for the account stays here", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] })
        account.limits["categories"] = 100
    })
    afterEach(() => {
        vi.useRealTimers()
    })
    const tick = () => vi.setSystemTime(Date.now() + 1000)
    const send = (handlers: object, message: { type: string } & Record<string, unknown>) => {
        tick()
        const handler = (handlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[
            message.type
        ]!
        return handler(message, { sender: {} })
    }
    const importTitle = async (row: LibraryManga) => {
        const file = await exportDatabase()
        const envelope = { ...file, data: { ...file.data, manga: [row] } }
        await send(dataSyncSettingsHandlers, { type: "data:import", envelope, resolutions: {} })
    }
    const goBack = async (reason: "auto" | "pre-import") => {
        const point = (await db.backups.toArray()).filter(backup => backup.reason === reason).at(-1)!
        await send(dataSyncSettingsHandlers, { type: "data:backup:restore", id: point.id })
    }
    const syncLater = () => (tick(), sync())

    const TAG = "g".repeat(101)
    type Value = string | string[]
    type Kind = { field: "notes" | "categories"; write: (value: Value) => Promise<unknown> } & Record<
        "short" | "long" | "none" | "oops" | "file" | "added" | "fits",
        Value
    >
    const note: Kind = {
        field: "notes",
        write: value => send(libraryHandlers, { type: "library:note", mangaId: "t", note: value }),
        short: "short",
        long: LONG,
        none: "",
        oops: "oops",
        file: "from the file",
        added: `${LONG}\n\nfrom the file`,
        fits: "fits"
    }
    const tags: Kind = {
        field: "categories",
        write: value => send(libraryHandlers, { type: "library:categories", mangaId: "t", categories: value }),
        short: ["old"],
        long: ["old", TAG],
        none: [],
        oops: ["oops"],
        file: ["file"],
        added: ["old", TAG, "file"],
        fits: ["old", "new"]
    }
    const takenBack = async (mistake: () => Promise<unknown>) => {
        await createBackup("auto")
        await mistake()
        await goBack("auto")
    }
    const importMore = async ({ field, file }: Kind) => importTitle({ ...(await db.manga.get("t"))!, [field]: file })
    const rewrites: Record<string, { act: (kind: Kind) => Promise<unknown>; ends?: "added" }> = {
        "cleared by mistake and taken back": { act: ({ write, none }) => takenBack(() => write(none)) },
        "overwritten by mistake and taken back": { act: ({ write, oops }) => takenBack(() => write(oops)) },
        "cleared by mistake, synced and taken back": {
            act: ({ write, none }) => takenBack(() => write(none).then(syncLater))
        },
        "put back with a library cleared by mistake": {
            act: () => takenBack(() => send(libraryHandlers, { type: "library:clear" }))
        },
        "put back with a title removed by mistake": {
            act: () => takenBack(() => send(libraryHandlers, { type: "library:remove", mangaId: "t" }))
        },
        "added to by a file": { act: importMore, ends: "added" },
        "added to by a file, undone": { act: kind => importMore(kind).then(() => goBack("pre-import")) }
    }
    for (const [name, { act, ends = "long" }] of Object.entries(rewrites)) {
        for (const [kind, held] of [note, tags].flatMap(kind => [[kind, false] as const, [kind, true] as const])) {
            const { field, write } = kind
            it(`${field} ${name}, with ${held ? "shorter" : "no"} ${field} on the account`, async () => {
                const here = async () => (await db.manga.get("t"))![field]
                await db.manga.put(title(held ? { [field]: kind.short } : {}))
                await syncLater()
                await write(kind.long)
                await send(libraryHandlers, { type: "library:rate", mangaId: "t", rating: 4 })
                await syncLater()
                expect(account.rows.get("t")).toMatchObject({ rating: 4, [field]: held ? kind.short : null })

                await act(kind)
                expect(await here()).toEqual(kind[ends])
                for (let i = 0; i < 2; i++) {
                    expect((await syncLater()).notTaken).toEqual([{ title: "Harbor", field }])
                    expect(await here()).toEqual(kind[ends])
                }
                await write(kind.fits)
                await syncLater()
                expect(account.rows.get("t")).toMatchObject({ rating: 4, [field]: kind.fits })
            })
        }
    }
    it("a note a file brings to a new device of the account", async () => {
        await db.manga.put(title({ notes: "short" }))
        await sync()
        await note.write(LONG)
        await send(libraryHandlers, { type: "library:rate", mangaId: "t", rating: 4 })
        await syncLater()
        const row = (await db.manga.get("t"))!
        await db.manga.clear()
        await db.syncShadow.clear()
        await setProtected("account", LINKED)
        await importTitle(row)
        await syncLater()
        expect(await db.manga.get("t")).toMatchObject({ notes: LONG, rating: 4 })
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
