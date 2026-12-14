import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SyncItem } from "../account-sync/account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, getProtected, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { getTombstones, recordTombstone, toSyncItem } = await import("../account-sync/account")
const { runAccountSync, resetSyncBaseline } = await import("../account-sync/account-handlers")
const { libraryHandlers } = await import("./handlers")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

function manga(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "demo",
        sourceUrl: `https://demo.example/title/${overrides.id}`,
        mangaUrl: `https://demo.example/title/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 10,
        ...overrides
    }
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
async function until(cond: () => boolean | Promise<boolean>, label: string, tries = 2000): Promise<void> {
    for (let i = 0; i < tries; i++) {
        if (await cond()) return
        await tick()
    }
    throw new Error(`timed out waiting for ${label}`)
}

// A small stateful account: rows by id, deletes kept as deleted rows, a re-add of a deleted row without
// deleted:false is turned away with the server's copy, as the real account does.
type Row = SyncItem & { deleted: boolean }
const account = new Map<string, Row>()
const sent: SyncItem[] = []
type Hooks = {
    beforePull?: () => Promise<void>
    beforePush?: (items: SyncItem[]) => Promise<void>
    pullItems?: () => SyncItem[]
}
let hooks: Hooks = {}

function serveAccount() {
    fetchMock.mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`
        if (key === "GET /api/sync/status") return json(statusBody)
        if (key === "GET /api/sync/v2") {
            if (hooks.beforePull) await hooks.beforePull()
            const items = hooks.pullItems ? hooks.pullItems() : [...account.values()]
            return json({ items, nextCursor: "c-end", hasMore: false, serverTime: 9000 })
        }
        if (key === "POST /api/sync/v2") {
            const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
            sent.push(...items)
            if (hooks.beforePush) await hooks.beforePush(items)
            const accepted: string[] = []
            const rejected: { clientId: string; reason: string; server: SyncItem }[] = []
            for (const item of items) {
                const cur = account.get(item.clientId)
                if (item.deleted === true) {
                    account.set(item.clientId, { ...item, deleted: true })
                    accepted.push(item.clientId)
                } else if (cur?.deleted && item.deleted !== false) {
                    rejected.push({ clientId: item.clientId, reason: "deleted", server: cur })
                } else {
                    const { patch: _patch, ...rest } = item
                    account.set(item.clientId, { ...(cur ?? {}), ...rest, deleted: false } as Row)
                    accepted.push(item.clientId)
                }
            }
            return json({ accepted, rejected, invalid: [], serverTime: 9000 })
        }
        throw new Error(`unexpected fetch ${key}`)
    })
}

async function linked() {
    await setProtected("account", {
        token: TOKEN,
        userId: "u1",
        invalid: false,
        shadowReady: true,
        pullCursor: "c-0"
    })
}

// Local titles the account already holds, with matching shadows.
async function synced(...rows: LibraryManga[]) {
    await db.manga.bulkPut(rows)
    await db.syncShadow.bulkPut(rows.map(row => toSyncItem(row)))
    for (const row of rows) account.set(row.id, { ...toSyncItem(row), deleted: false })
}

const deletesSent = () => sent.filter(i => i.deleted === true).map(i => i.clientId)

// Holds every write of the parked-removal list until released, standing in for storage IPC that has not
// finished yet while the library tables already moved on.
function holdTombstoneWrites() {
    const original = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local)
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let held = 0
    vi.spyOn(fakeBrowser.storage.local, "set").mockImplementation(async (items: Record<string, unknown>) => {
        if ("accountTombstones" in items) {
            held++
            await gate
        }
        return original(items)
    })
    return { release, held: () => held }
}

beforeEach(async () => {
    vi.restoreAllMocks()
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    account.clear()
    sent.length = 0
    hooks = {}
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

describe("library removals racing a sync", () => {
    // The pulled page comes back while the clear's removals are still being written. It must not bring the
    // cleared titles back, and the removals must still reach the account.
    it("keeps a library clear that lands while a pulled page is applied", async () => {
        const a = manga({ id: "demo:manga:a", title: "Alpha" })
        const b = manga({ id: "demo:manga:b", title: "Beta" })
        await synced(a, b)

        const gate = holdTombstoneWrites()
        let clearing: Promise<unknown> | undefined
        hooks.beforePull = async () => {
            clearing = libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
            await until(() => gate.held() > 0, "removals being written")
        }
        const syncing = runAccountSync()
        await until(() => gate.held() > 0, "removals being written")
        // Room for the pulled page to be applied before the removals finish writing.
        for (let i = 0; i < 50; i++) await tick()
        gate.release()
        await clearing
        expect((await syncing).syncProblem).toBeUndefined()

        const left = (await db.manga.toArray()).map(m => m.id).sort()
        const parked = await getTombstones()
        const onAccount = [...account.values()].filter(r => !r.deleted).map(r => r.clientId)
        expect({ left, deletesSent: deletesSent().sort(), parked, onAccount }).toEqual({
            left: [],
            deletesSent: ["demo:manga:a", "demo:manga:b"],
            parked: {},
            onAccount: []
        })
    })

    it("keeps a merge that lands while a pulled page is applied", async () => {
        const primary = manga({ id: "demo:manga:p", title: "Same" })
        const loser = manga({ id: "demo:manga:l", title: "Same", rating: 3 })
        await synced(primary, loser)

        const gate = holdTombstoneWrites()
        let merging: Promise<unknown> | undefined
        hooks.beforePull = async () => {
            merging = libraryHandlers["library:merge"]!(
                { type: "library:merge", primaryId: primary.id, loserIds: [loser.id] } as never,
                ctx
            )
            await until(() => gate.held() > 0, "removal being written")
        }
        const syncing = runAccountSync()
        await until(() => gate.held() > 0, "removal being written")
        for (let i = 0; i < 50; i++) await tick()
        gate.release()
        await merging
        expect((await syncing).syncProblem).toBeUndefined()

        expect({
            loserHere: !!(await db.manga.get(loser.id)),
            loserOnAccount: account.get(loser.id)?.deleted === false,
            parked: await getTombstones()
        }).toEqual({ loserHere: false, loserOnAccount: false, parked: {} })
    })

    it("a clear whose removals are written before the pulled page lands stays cleared", async () => {
        const a = manga({ id: "demo:manga:a", title: "Alpha" })
        const b = manga({ id: "demo:manga:b", title: "Beta" })
        await synced(a, b)
        hooks.beforePull = async () => {
            await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        }
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(await db.manga.count()).toBe(0)
        expect(deletesSent().sort()).toEqual(["demo:manga:a", "demo:manga:b"])
        expect(await getTombstones()).toEqual({})
        expect(await db.syncShadow.count()).toBe(0)
    })

    it("a clear while rows are pushed still sends every removal and leaves no orphan shadows", async () => {
        const a = manga({ id: "demo:manga:a", title: "Alpha", updatedAt: 20, rating: 4 })
        const b = manga({ id: "demo:manga:b", title: "Beta" })
        await synced(a, { ...b })
        await db.syncShadow.put({ ...toSyncItem(a), rating: null })
        let cleared = false
        hooks.pullItems = () => []
        hooks.beforePush = async items => {
            if (cleared || items.some(i => i.deleted)) return
            cleared = true
            await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        }
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(cleared).toBe(true)
        expect(await db.manga.count()).toBe(0)
        expect(deletesSent().sort()).toEqual(["demo:manga:a", "demo:manga:b"])
        expect(await getTombstones()).toEqual({})
        expect(await db.syncShadow.count()).toBe(0)
    })

    it("a title removed before the sync and added again while rows are pushed converges on the next sync", async () => {
        const keep = manga({ id: "demo:manga:k", title: "Keep", updatedAt: 20, rating: 4 })
        const x = manga({ id: "demo:manga:x", title: "Ex", lastReadChapterNumber: 9 })
        await synced(keep, x)
        await db.syncShadow.put({ ...toSyncItem(keep), rating: null })
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: x.id } as never, ctx)
        await until(async () => (await getTombstones())[x.id] !== undefined, "removal parked")
        const removedAt = (await getTombstones())[x.id]!
        hooks.pullItems = () => []
        let readded = false
        hooks.beforePush = async items => {
            if (readded || items.some(i => i.deleted)) return
            readded = true
            await db.manga.put(manga({ id: x.id, title: "Ex", addedAt: removedAt + 5, updatedAt: removedAt + 5 }))
        }
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(readded).toBe(true)
        expect(await db.manga.get(x.id)).toBeDefined()
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        const row = account.get(x.id)
        expect(row?.deleted).toBe(false)
        // The re-add starts over: the old progress does not come back from the account.
        expect((await db.manga.get(x.id))?.lastReadChapterNumber).toBeUndefined()
        expect(await getTombstones()).toEqual({})
    })

    it("resetSyncBaseline called while a sync push is on the network neither deadlocks nor is overwritten", async () => {
        const a = manga({ id: "demo:manga:a", title: "Alpha", updatedAt: 20, rating: 4 })
        await synced(a)
        await db.syncShadow.put({ ...toSyncItem(a), rating: null })
        hooks.pullItems = () => []
        let reset: Promise<unknown> | undefined
        hooks.beforePush = async () => {
            reset ??= resetSyncBaseline(async () => ({ undone: [], placed: [] }))
        }
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        await reset
        // The sync it interrupted starts over with a pull of everything.
        const pulledFrom = fetchMock.mock.calls.flatMap(([input, init]) => {
            const url = new URL(String(input))
            return url.pathname === "/api/sync/v2" && init?.method !== "POST" ? [url.searchParams.get("cursor")] : []
        })
        expect(pulledFrom).toEqual(["c-0", null])
        const profile = (await getProtected<Record<string, unknown>>("account"))!
        expect(profile["shadowReady"]).toBe(true)
        // A reset from inside a sync's own write would wait for itself; none of the callers do that.
        await expect(
            Promise.race([
                resetSyncBaseline(async () => ({ undone: [], placed: [] })),
                new Promise(r => setTimeout(() => r("hung"), 500))
            ])
        ).resolves.toEqual({ undone: [], placed: [] })
    })

    it("a pulled title added here between the look and the create is merged, not replaced", async () => {
        const server = { ...toSyncItem(manga({ id: "demo:manga:n", title: "New", rating: 2 })), clientUpdatedAt: 10 }
        account.set(server.clientId, { ...server, deleted: false })
        hooks.beforePull = async () => {}
        const { addSyncedManga } = await import("../../core/repositories/shadows")
        const local = manga({ id: "demo:manga:n", title: "New", addedAt: 50, updatedAt: 50, notes: "mine" })
        await db.manga.put(local)
        // addSyncedManga is create-if-absent: the local copy survives a create racing it.
        expect(await addSyncedManga({ ...local, notes: "theirs" })).toBe(false)
        expect((await db.manga.get(local.id))?.notes).toBe("mine")
    })

    it("a merge loser the account never had only sends a harmless removal for an unknown id", async () => {
        const primary = manga({ id: "demo:manga:p", title: "Same" })
        await synced(primary)
        const loser = manga({ id: "demo:manga:l", title: "Same", rating: 3 })
        await db.manga.put(loser)
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: primary.id, loserIds: [loser.id] } as never,
            ctx
        )
        hooks.pullItems = () => []
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect(await db.manga.get(loser.id)).toBeUndefined()
        expect(account.get(loser.id)?.deleted ?? true).toBe(true)
        expect(await getTombstones()).toEqual({})
    })

    it("a removal recorded after settle read the list stays parked for the next sync", async () => {
        const a = manga({ id: "demo:manga:a", title: "Alpha" })
        await synced(a)
        await recordTombstone("demo:manga:gone", undefined, 100)
        hooks.pullItems = () => []
        hooks.beforePush = async items => {
            if (items.some(i => i.clientId === "demo:manga:gone")) {
                await recordTombstone("demo:manga:gone", undefined, 200)
            }
        }
        expect((await runAccountSync()).syncProblem).toBeUndefined()
        expect((await getTombstones())["demo:manga:gone"]).toBe(200)
    })
})
