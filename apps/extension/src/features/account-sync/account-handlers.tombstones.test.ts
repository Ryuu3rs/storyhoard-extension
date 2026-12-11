import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SyncItem } from "./account"
import { _resetProtectedStoreForTests, setProtected } from "../../core/protected-store"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { db } = await import("../../core/db/database")
const { removeManga } = await import("../../core/repositories/library")
const { getTombstones, recordTombstone, toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")

const TOKEN = "weeb_test_token_1234567890"
const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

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

const acceptAll: Handler = init => {
    const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
    return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
}
const emptyPull: Handler = () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 })

const pushedItems = (): SyncItem[] =>
    fetchMock.mock.calls
        .filter(([, init]) => init?.method === "POST")
        .flatMap(([, init]) => (JSON.parse(init!.body as string) as { items: SyncItem[] }).items)

async function linked() {
    await setProtected("account", {
        token: TOKEN,
        userId: "u1",
        invalid: false,
        shadowReady: true,
        pullCursor: "c-end"
    })
}

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    await Promise.all([db.manga.clear(), db.syncShadow.clear()])
})

describe("parked removals settled by a sync", () => {
    it("sends a removal made while the sync is pushing other rows", async () => {
        await linked()
        const keep = manga({ id: "keep", title: "Keep", updatedAt: 10 })
        const edited = manga({ id: "edited", title: "Edited", updatedAt: 20, rating: 4 })
        await db.manga.bulkPut([keep, edited])
        await db.syncShadow.bulkPut([toSyncItem(keep), { ...toSyncItem(edited), rating: null }])

        let removed = false
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": async init => {
                if (!removed) {
                    removed = true
                    // What library:remove does, while the first push is on the network.
                    await removeManga("keep")
                    await recordTombstone("keep")
                }
                return acceptAll(init)
            }
        })

        const profile = await runAccountSync()
        expect(profile.syncProblem).toBeUndefined()
        expect(removed).toBe(true)
        expect(await db.manga.get("keep")).toBeUndefined()
        expect(pushedItems()).toContainEqual(expect.objectContaining({ clientId: "keep", deleted: true }))
        expect((await getTombstones())["keep"]).toBeUndefined()
    })

    it("still drops a parked removal for a title that was back here before the sync started", async () => {
        await linked()
        const back = manga({ id: "back", title: "Back", addedAt: 5, updatedAt: 10 })
        await db.manga.put(back)
        await db.syncShadow.put(toSyncItem(back))
        await recordTombstone("back", undefined, 50)
        // Added again after the removal, so the re-add path sends the delete first and then the title.
        await db.manga.update("back", { addedAt: 60, updatedAt: 60 })
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": acceptAll
        })

        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(await db.manga.get("back")).toBeDefined()
        expect((await getTombstones())["back"]).toBeUndefined()
    })

    it("does not send removals the account already took again after a later batch fails", async () => {
        await linked()
        for (let i = 0; i < 401; i++) await recordTombstone(`gone-${i}`, undefined, 100 + i)
        let posts = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": emptyPull,
            "POST /api/sync/v2": init => {
                posts++
                return posts === 1 ? acceptAll(init) : json({ error: "boom" }, 503)
            }
        })

        const profile = await runAccountSync()
        expect(profile.syncProblem).toBe("failed")
        expect(Object.keys(await getTombstones())).toEqual(["gone-400"])
    })
})
