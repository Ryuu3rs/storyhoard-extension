import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../test-support/fake-storage"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, MangaRecord } from "@amr/contracts"
import type { LibraryManga } from "../database"
import type { SyncItem } from "../features/account-sync/account"

vi.mock("../features/sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../features/sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    resolveCoverFor: vi.fn(),
    listChaptersBySource: vi.fn(),
    findSource: vi.fn()
}))

vi.mock("../background/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("../background/covers")>()),
    fetchCoverBlob: vi.fn()
}))

vi.mock("../features/updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../protected-store")
const { db } = await import("../database")
const { getTombstones, getTombstoneMoves, toSyncItem } = await import("../features/account-sync/account")
const { runAccountSync } = await import("../features/account-sync/account-handlers")
const { libraryHandlers } = await import("./library")
const { registerFakeSites } = await import("../fake-sites")
const { resolveChapterUrl, resolveCoverFor, listChaptersBySource, findSource } =
    await import("../features/sources/sources")
const { fetchCoverBlob } = await import("../background/covers")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

let unregisterFakeSites: () => void = () => {}
beforeAll(() => {
    unregisterFakeSites = registerFakeSites("demo")
})
afterAll(() => unregisterFakeSites())

function manga(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "demo",
        sourceUrl: `https://demo.example/manga/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

// A fake account that takes every row and records what it was sent.
const sent: SyncItem[] = []
function serveAccount() {
    fetchMock.mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`
        if (key === "GET /api/sync/status") return json(statusBody)
        if (key === "GET /api/sync/v2") return json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 })
        if (key === "POST /api/sync/v2") {
            const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
            sent.push(...items)
            return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
        }
        throw new Error(`unexpected fetch ${key}`)
    })
}

const deletesSent = () => sent.filter(i => i.deleted === true).map(i => i.clientId)

async function linked() {
    await setProtected("account", {
        token: TOKEN,
        userId: "u1",
        invalid: false,
        shadowReady: true,
        pullCursor: "c-end"
    })
}

async function synced(...rows: LibraryManga[]) {
    await db.manga.bulkPut(rows)
    await db.syncShadow.bulkPut(rows.map(row => toSyncItem(row)))
}

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    sent.length = 0
    await Promise.all([
        db.manga.clear(),
        db.syncShadow.clear(),
        db.sourceLinks.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.backups.clear()
    ])
    await linked()
    serveAccount()
})

describe("titles a library action removes here are removed from the account", () => {
    it("library:merge tells the account each merged-away duplicate is gone", async () => {
        const primary = manga({ id: "demo:manga:p", title: "Same", updatedAt: 10 })
        const loser = manga({ id: "demo:manga:l", title: "Same", updatedAt: 10, rating: 3 })
        await synced(primary, loser)

        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: primary.id, loserIds: [loser.id] } as never,
            ctx
        )
        expect(await db.manga.get(loser.id)).toBeUndefined()
        expect(await db.syncShadow.get(loser.id)).toBeUndefined()
        expect(await getTombstoneMoves()).toEqual({ [loser.id]: primary.id })

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(deletesSent()).toEqual([loser.id])
        expect(await getTombstones()).toEqual({})
    })

    it("library:cleanup:apply tells the account each merged-away record is gone", async () => {
        const canonicalChapters: ChapterRecord[] = [1, 2].map(n => ({
            id: `demo:chapter:foo:${n}`,
            mangaId: "demo:manga:foo",
            sourceId: "demo",
            title: `Ch.${n}`,
            url: `https://demo.example/manga/foo/ch-${n}`,
            sortKey: n
        }))
        vi.mocked(listChaptersBySource).mockResolvedValue(canonicalChapters as never)
        vi.mocked(resolveCoverFor).mockResolvedValue(undefined)
        vi.mocked(fetchCoverBlob).mockResolvedValue(undefined)
        const loserId = "demo:manga:read-foo-2"
        await synced(
            manga({ id: loserId, title: "Read Foo 2", sourceUrl: "https://demo.example/manga/foo/ch-2", updatedAt: 10 })
        )

        const result = (await libraryHandlers["library:cleanup:apply"]!(
            {
                type: "library:cleanup:apply",
                groups: [
                    {
                        canonicalId: "demo:manga:foo",
                        sourceId: "demo",
                        sourceMangaId: "foo",
                        mangaUrl: "https://demo.example/manga/foo",
                        representativeChapterUrl: "https://demo.example/manga/foo/ch-2",
                        losers: [{ mangaId: loserId, matchedBy: "adapter" }]
                    }
                ]
            } as never,
            ctx
        )) as { merged: number }
        expect(result.merged).toBe(1)
        expect(await db.manga.get(loserId)).toBeUndefined()
        expect(await db.syncShadow.get(loserId)).toBeUndefined()

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(sent).toContainEqual(expect.objectContaining({ clientId: "demo:manga:foo" }))
        expect(deletesSent()).toEqual([loserId])
    })

    it("library:relink to a new id tells the account the old id is gone", async () => {
        const oldId = "demo:manga:old"
        const newId = "other:manga:new"
        await synced(
            manga({
                id: oldId,
                title: "Moved",
                sourceMangaId: "old",
                mangaUrl: "https://demo.example/manga/old",
                lastReadChapterNumber: 5,
                updatedAt: 10
            })
        )
        const chapter = {
            id: "other:chapter:1",
            mangaId: newId,
            sourceId: "other",
            title: "Ch 1",
            url: "https://other.example/manga/new/ch-1",
            sortKey: 1
        } as ChapterRecord
        vi.mocked(resolveChapterUrl).mockResolvedValue({
            manga: {
                manga: {
                    id: newId,
                    title: "Moved",
                    normalizedTitle: "moved",
                    authors: [],
                    status: "ongoing",
                    addedAt: 50,
                    updatedAt: 50
                } satisfies MangaRecord,
                sourceId: "other",
                sourceMangaId: "new",
                url: "https://other.example/manga/new"
            },
            chapter,
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)

        await libraryHandlers["library:relink"]!(
            { type: "library:relink", mangaId: oldId, url: chapter.url } as never,
            ctx
        )
        expect(await db.manga.get(oldId)).toBeUndefined()
        expect(await db.syncShadow.get(oldId)).toBeUndefined()

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(sent).toContainEqual(expect.objectContaining({ clientId: newId }))
        expect(deletesSent()).toEqual([oldId])
    })

    it("library:relink that keeps the id parks no removal", async () => {
        const id = "demo:manga:same"
        await synced(manga({ id, title: "Same Id", sourceMangaId: "same", updatedAt: 10 }))
        const chapter = {
            id: "demo:chapter:same:2",
            mangaId: id,
            sourceId: "demo",
            title: "Ch 2",
            url: "https://demo.example/manga/same/ch-2",
            sortKey: 2
        } as ChapterRecord
        vi.mocked(resolveChapterUrl).mockResolvedValue({
            manga: {
                manga: {
                    id,
                    title: "Same Id",
                    normalizedTitle: "same id",
                    authors: [],
                    status: "ongoing",
                    addedAt: 50,
                    updatedAt: 50
                } satisfies MangaRecord,
                sourceId: "demo",
                sourceMangaId: "same",
                url: "https://demo.example/manga/same"
            },
            chapter,
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "demo" } } as never)

        await libraryHandlers["library:relink"]!(
            { type: "library:relink", mangaId: id, url: chapter.url } as never,
            ctx
        )
        expect(await getTombstones()).toEqual({})
        expect(await db.syncShadow.get(id)).toBeDefined()
    })

    it("library:clear removes every title from the account too", async () => {
        await synced(
            manga({ id: "a", title: "A", updatedAt: 10, rating: 5 }),
            manga({ id: "b", title: "B", updatedAt: 10 })
        )

        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        expect(await db.manga.count()).toBe(0)
        expect(await db.syncShadow.count()).toBe(0)
        expect(Object.keys(await getTombstones()).sort()).toEqual(["a", "b"])

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(deletesSent().sort()).toEqual(["a", "b"])
        expect(await getTombstones()).toEqual({})
    })

    it("library:remove still removes the one title from the account", async () => {
        await synced(
            manga({ id: "one", title: "One", updatedAt: 10 }),
            manga({ id: "two", title: "Two", updatedAt: 10 })
        )

        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: "one" } as never, ctx)
        await vi.waitFor(async () => expect((await getTombstones())["one"]).toBeDefined())

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(deletesSent()).toEqual(["one"])
        expect(await db.manga.get("two")).toBeDefined()
    })
})
