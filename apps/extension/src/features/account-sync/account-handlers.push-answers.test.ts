import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { AccountProfile, SyncItem } from "./account"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { saveProgress } = await import("../../core/repositories/progress")
const { toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const ID = "mangadex:manga:inflight"
const CH15 = "mangadex:chapter:inflight-15"
const CH15_URL = "https://mangadex.org/chapter/inflight-15"

function manga(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "mangadex",
        sourceUrl: `https://mangadex.org/title/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

const serverRow = (extra: Record<string, unknown>): SyncItem =>
    ({
        clientId: ID,
        title: "In Flight",
        normalizedTitle: "in flight",
        sourceId: "mangadex",
        sourceMangaId: "inflight",
        mangaUrl: "https://mangadex.org/title/inflight",
        clientUpdatedAt: 2000,
        ...extra
    }) as SyncItem

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

type Handler = (init?: RequestInit) => Response | Promise<Response>
function routeFetch(handlers: Record<string, Handler>) {
    fetchMock.mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`
        const h = handlers[key]
        if (!h) throw new Error(`unexpected fetch ${key}`)
        return h(init)
    })
}

const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }
const emptyPull = () => json({ items: [], nextCursor: "c1", hasMore: false, serverTime: 5000 })
const acceptAll: Handler = init => {
    const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
    return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
}

async function linked(extra: Partial<AccountProfile> = {}) {
    await setProtected("account", {
        token: TOKEN,
        userId: "u1",
        invalid: false,
        shadowReady: true,
        lastPushAt: 0,
        ...extra
    })
}

// Last synced at chapter 5, then read to chapter 6 here, so the next push carries 6.
async function readToSixSinceLastSync() {
    await db.manga.put(manga({ id: ID, title: "In Flight", lastReadChapterNumber: 5, updatedAt: 1000 }))
    await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
    await db.manga.update(ID, {
        lastReadChapterNumber: 6,
        lastReadChapterUrl: "https://a.test/6",
        lastReadAt: 4000,
        updatedAt: 4000
    })
    await db.chapters.put({
        id: CH15,
        mangaId: ID,
        sourceId: "mangadex",
        title: "Chapter 15",
        url: CH15_URL,
        sortKey: 15
    } as never)
}

// The reader saving chapter 15 while the push is on the network.
const readChapter15 = () =>
    saveProgress({ mangaId: ID, chapterId: CH15, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 6000 })

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    await db.manga.clear()
    await db.syncShadow.clear()
    await db.chapters.clear()
    await db.progress.clear()
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("a push answer applied after a local edit made while the push was on the network", () => {
    it("keeps a chapter read during the push when the account holds back the read number", async () => {
        await linked()
        await readToSixSinceLastSync()
        const pushes: SyncItem[][] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": async init => {
                const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
                pushes.push(items)
                if (pushes.length > 1) return acceptAll(init)
                await readChapter15()
                return json({
                    accepted: [ID],
                    rejected: [],
                    invalid: [],
                    adjusted: [
                        {
                            clientId: ID,
                            fields: ["lastReadChapterNumber"],
                            server: serverRow({
                                lastReadChapterNumber: 9,
                                lastReadChapterUrl: "https://b.test/9",
                                lastReadAt: 4500,
                                clientUpdatedAt: 4000
                            })
                        }
                    ],
                    serverTime: 5000
                })
            }
        })

        await runAccountSync()
        // The sent row said 6. The read of 15 came after it, so the account never saw it.
        expect(pushes[0]).toEqual([expect.objectContaining({ clientId: ID, lastReadChapterNumber: 6 })])
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 15, lastReadChapterUrl: CH15_URL })

        await runAccountSync()
        expect(pushes.slice(1).flat()).toContainEqual(
            expect.objectContaining({ clientId: ID, lastReadChapterNumber: 15, lastReadChapterUrl: CH15_URL })
        )
    })

    it("keeps a chapter read during the push when the account holds back the whole row", async () => {
        await linked()
        await readToSixSinceLastSync()
        const pushes: SyncItem[][] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": async init => {
                const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
                pushes.push(items)
                if (pushes.length > 1) return acceptAll(init)
                await readChapter15()
                return json({
                    accepted: [],
                    rejected: [
                        {
                            clientId: ID,
                            reason: "held",
                            server: serverRow({
                                lastReadChapterNumber: 9,
                                lastReadChapterUrl: "https://b.test/9",
                                lastReadAt: 4500,
                                clientUpdatedAt: 4500
                            })
                        }
                    ],
                    invalid: [],
                    serverTime: 5000
                })
            }
        })

        await runAccountSync()
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 15, lastReadChapterUrl: CH15_URL })

        await runAccountSync()
        expect(pushes.slice(1).flat()).toContainEqual(
            expect.objectContaining({ clientId: ID, lastReadChapterNumber: 15, lastReadChapterUrl: CH15_URL })
        )
    })

    it("sends a link read during the push for the same chapter after the account kept its empty link", async () => {
        await linked()
        await db.manga.put(manga({ id: ID, title: "In Flight", lastReadChapterNumber: 6, updatedAt: 1000 }))
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        await db.manga.update(ID, { lastReadChapterUrl: "https://a.test/6", updatedAt: 4000 })
        const pushes: SyncItem[][] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": async init => {
                const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
                pushes.push(items)
                if (pushes.length > 1) return acceptAll(init)
                // The same chapter read again here, from another link, while the push is on the network.
                await db.manga.update(ID, { lastReadChapterUrl: "https://c.test/6", updatedAt: 6000 })
                return json({
                    accepted: [ID],
                    rejected: [],
                    invalid: [],
                    adjusted: [
                        {
                            clientId: ID,
                            fields: ["lastReadChapterUrl"],
                            server: serverRow({
                                lastReadChapterNumber: 6,
                                lastReadChapterUrl: null,
                                clientUpdatedAt: 4000
                            })
                        }
                    ],
                    serverTime: 5000
                })
            }
        })

        await runAccountSync()
        expect(pushes[0]).toEqual([expect.objectContaining({ clientId: ID, lastReadChapterUrl: "https://a.test/6" })])
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe("https://c.test/6")
        expect((await db.syncShadow.get(ID))?.lastReadChapterUrl).toBe("https://a.test/6")

        await runAccountSync()
        expect(pushes.slice(1).flat()).toContainEqual(
            expect.objectContaining({ clientId: ID, lastReadChapterUrl: "https://c.test/6" })
        )
    })

    it("still follows the account for a held field nobody edited here during the push", async () => {
        await linked()
        await readToSixSinceLastSync()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": () =>
                json({
                    accepted: [],
                    rejected: [
                        {
                            clientId: ID,
                            reason: "held",
                            server: serverRow({
                                lastReadChapterNumber: 9,
                                lastReadChapterUrl: "https://b.test/9",
                                lastReadAt: 4500,
                                clientUpdatedAt: 4500
                            })
                        }
                    ],
                    invalid: [],
                    serverTime: 5000
                })
        })

        await runAccountSync()
        expect(await db.manga.get(ID)).toMatchObject({
            lastReadChapterNumber: 9,
            lastReadChapterUrl: "https://b.test/9"
        })
    })

    it("keeps the stamp of a progress reset made during the push when the account adjusts another field", async () => {
        await linked()
        await db.manga.put(
            manga({ id: ID, title: "In Flight", lastReadChapterNumber: 10, lastReadAt: 900, updatedAt: 1000 })
        )
        await db.syncShadow.put({ ...toSyncItem((await db.manga.get(ID))!), progressResetAt: 1000 })
        await db.manga.update(ID, { rating: 4, progressResetAt: 1000, updatedAt: 3000 })
        const pushes: SyncItem[][] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": async init => {
                const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
                pushes.push(items)
                if (pushes.length > 1) return acceptAll(init)
                // The user lowers the read number by hand, which stamps a reset now.
                await libraryHandlers["library:numbers"]!(
                    { type: "library:numbers", mangaId: ID, lastReadChapterNumber: 2 } as never,
                    ctx
                )
                return json({
                    accepted: [ID],
                    rejected: [],
                    invalid: [],
                    adjusted: [
                        {
                            clientId: ID,
                            fields: ["rating"],
                            server: serverRow({
                                rating: 5,
                                lastReadChapterNumber: 10,
                                lastReadAt: 900,
                                progressResetAt: 1000,
                                clientUpdatedAt: 3000
                            })
                        }
                    ],
                    serverTime: 5000
                })
            }
        })

        await runAccountSync()
        const row = await db.manga.get(ID)
        expect(row?.lastReadChapterNumber).toBe(2)
        // The reset was stamped at Date.now(), long after the account's 1000.
        expect(row?.progressResetAt).toBeGreaterThan(1000)

        await runAccountSync()
        expect(pushes.slice(1).flat()).toContainEqual(
            expect.objectContaining({ clientId: ID, lastReadChapterNumber: 2, progressResetAt: row?.progressResetAt })
        )
    })
})
