import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { AccountProfile, SyncItem } from "./account"

// Lets a test run code between updateAccountProfile's read and its write of the profile.
const hooks = vi.hoisted(() => ({
    beforeAccountWrite: undefined as undefined | ((value: unknown) => Promise<void> | void)
}))

vi.mock("../../core/protected-store", async importOriginal => {
    const real = await importOriginal<typeof import("../../core/protected-store")>()
    return {
        ...real,
        setProtected: async (key: string, value: unknown) => {
            if (key === "account") await hooks.beforeAccountWrite?.(value)
            return real.setProtected(key as never, value)
        }
    }
})

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { getAccountProfile } = await import("./account")
const { runAccountSync, applyRemoteItem, resetSyncBaseline } = await import("./account-handlers")

const TOKEN = "weeb_test_token_1234567890"
const ID = "demo:manga:local"
const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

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

const pulled = (extra: Record<string, unknown>): SyncItem =>
    ({
        clientId: ID,
        title: "Local",
        normalizedTitle: "local",
        sourceId: "demo",
        sourceMangaId: "local",
        mangaUrl: "https://demo.example/manga/local",
        clientUpdatedAt: 2000,
        ...extra
    }) as SyncItem

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    hooks.beforeAccountWrite = undefined
    await db.manga.clear()
    await db.syncShadow.clear()
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("local writes racing a sync", () => {
    it("keeps a title added here while its pulled copy is being created", async () => {
        const realGet = fakeBrowser.storage.local.get.bind(fakeBrowser.storage.local)
        let armed = true
        vi.spyOn(fakeBrowser.storage.local, "get").mockImplementation((async (keys: never) => {
            if (armed) {
                armed = false
                // The user adds the title here between the pull's "is it here?" check and its write.
                await db.manga.put(
                    manga({
                        id: ID,
                        title: "Local",
                        categories: ["mine"],
                        lastReadChapterNumber: 20,
                        lastReadAt: 2500,
                        addedAt: 2500,
                        updatedAt: 2500
                    })
                )
            }
            return realGet(keys)
        }) as never)

        await applyRemoteItem(pulled({ lastReadChapterNumber: 3, lastReadAt: 1500, clientUpdatedAt: 2000 }))

        const row = await db.manga.get(ID)
        expect(row?.lastReadChapterNumber).toBe(20)
        expect(row?.categories).toEqual(["mine"])
        // Merged, so what the account showed is recorded and the local add still goes out as an edit.
        expect((await db.syncShadow.get(ID))?.lastReadChapterNumber).toBe(3)
    })

    it("creates a pulled title that is not here", async () => {
        await applyRemoteItem(pulled({ lastReadChapterNumber: 3, lastReadAt: 1500, clientUpdatedAt: 2000 }))
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 3 })
        expect(await db.syncShadow.get(ID)).toBeDefined()
    })

    it("keeps a restore's request for a full re-pull when a sync writes its profile at the same moment", async () => {
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            invalid: false,
            shadowReady: true,
            lastPushAt: 0,
            pullCursor: "c0"
        } satisfies Partial<AccountProfile>)
        const pulledFrom: (string | null)[] = []
        fetchMock.mockImplementation(async (input, init) => {
            const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
            const key = `${init?.method ?? "GET"} ${url.pathname}`
            if (key === "GET /api/sync/status") return json(statusBody)
            if (key === "GET /api/sync/v2") {
                pulledFrom.push(url.searchParams.get("cursor"))
                return json({ items: [], nextCursor: "c1", hasMore: false, serverTime: 5000 })
            }
            return json({ accepted: [], rejected: [], invalid: [], serverTime: 5000 })
        })
        let restore: Promise<unknown> | undefined
        hooks.beforeAccountWrite = async value => {
            // The sync's last profile write has read the profile and is about to save it. A restore lands now,
            // and is given the time to finish first if nothing holds it back.
            if (!(value as AccountProfile).lastPushAt || restore) return
            restore = resetSyncBaseline(async () => ({ undone: [], placed: [] }))
            await Promise.race([restore, new Promise(resolve => setTimeout(resolve, 50))])
        }

        await runAccountSync()
        expect(restore).toBeDefined()
        await restore

        // The restore ended that sync, and the one that took over pulled everything from the start.
        expect(pulledFrom).toEqual(["c0", null])
        expect(await getAccountProfile()).toMatchObject({ shadowReady: true, pullCursor: "c1" })
    })
})
