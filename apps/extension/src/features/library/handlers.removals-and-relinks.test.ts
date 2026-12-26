import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, MangaRecord } from "@amr/contracts"
import type { LibraryManga } from "../../core/db/database"
import type { PushResult, SyncItem } from "../account-sync/account"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    resolveCoverFor: vi.fn(),
    listChaptersBySource: vi.fn(),
    findSource: vi.fn()
}))

vi.mock("./covers", async importOriginal => ({
    ...(await importOriginal<typeof import("./covers")>()),
    fetchCoverBlob: vi.fn()
}))

vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))

vi.mock("../anilist/handlers", async importOriginal => ({
    ...(await importOriginal<typeof import("../anilist/handlers")>()),
    removeFromAniList: vi.fn(async () => {})
}))

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests, setProtected } = await import("../../core/protected-store")
const { db } = await import("../../core/db/database")
const { mergeMangaRecords, applyCleanupGroup, setMangaNote } = await import("../../core/repositories/library")
const { restoreBackup, exportDatabase, createBackup } = await import("../../core/repositories/backups")
const { getTombstones, recordTombstone, toSyncItem, removeEverywhere } = await import("../account-sync/account")
const { runAccountSync, resetSyncBaseline, linkAccountWithToken } = await import("../account-sync/account-handlers")
const { libraryHandlers } = await import("./handlers")
const { registerFakeSites } = await import("../../fake-sites")
const { resolveChapterUrl, resolveCoverFor, listChaptersBySource, findSource } = await import("../sources/sources")
const { fetchCoverBlob } = await import("./covers")
const { removeFromAniList } = await import("../anilist/handlers")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const TOMBSTONES_KEY = "accountTombstones"

let unregisterFakeSites: () => void = () => {}
beforeAll(() => {
    unregisterFakeSites = registerFakeSites("demo")
})
afterAll(() => unregisterFakeSites())

// --- a small account with the server's row rules that matter for removals --------------------------------

type Row = SyncItem & { seq: number }

class Account {
    rows = new Map<string, Row>()
    seq = 0
    userId = "u1"
    posts = 0
    failPost: ((n: number, items: SyncItem[]) => Promise<Response | undefined> | Response | undefined) | undefined

    seed(item: SyncItem) {
        this.rows.set(item.clientId, { ...item, seq: ++this.seq })
    }

    live(id: string): boolean {
        const row = this.rows.get(id)
        return !!row && row.deleted !== true
    }

    out(row: Row): SyncItem {
        const { seq: _seq, ...rest } = row
        return rest
    }

    pull(cursor: string | null) {
        const after = Number(cursor ?? 0)
        const items = [...this.rows.values()].filter(r => r.seq > after).sort((a, b) => a.seq - b.seq)
        return {
            items: items.map(r => this.out(r)),
            nextCursor: items.length > 0 ? String(items.at(-1)!.seq) : cursor,
            hasMore: false,
            serverTime: Date.now()
        }
    }

    push(items: SyncItem[]): PushResult {
        const result: PushResult = { accepted: [], rejected: [], adjusted: [], invalid: [], serverTime: Date.now() }
        for (const item of items) {
            const cur = this.rows.get(item.clientId)
            if (item.patch === true) {
                if (!cur) {
                    result.invalid.push({ clientId: item.clientId, issues: ["patch: unknown clientId"] } as never)
                    continue
                }
                if (cur.deleted) {
                    result.rejected.push({ clientId: item.clientId, reason: "deleted", server: this.out(cur) } as never)
                    continue
                }
                if (item.clientUpdatedAt <= cur.clientUpdatedAt) {
                    result.rejected.push({ clientId: item.clientId, reason: "stale", server: this.out(cur) } as never)
                    continue
                }
                const { patch: _p, ...rest } = item
                this.rows.set(item.clientId, { ...cur, ...rest, seq: ++this.seq })
                result.accepted.push(item.clientId)
                continue
            }
            if (cur && item.clientUpdatedAt < cur.clientUpdatedAt) {
                result.rejected.push({ clientId: item.clientId, reason: "stale", server: this.out(cur) } as never)
                continue
            }
            if (item.deleted === true) {
                this.rows.set(item.clientId, {
                    clientId: item.clientId,
                    title: item.clientId,
                    normalizedTitle: item.clientId,
                    deleted: true,
                    clientUpdatedAt: item.clientUpdatedAt,
                    seq: ++this.seq
                })
                result.accepted.push(item.clientId)
                continue
            }
            if (cur?.deleted && item.deleted !== false) {
                result.rejected.push({ clientId: item.clientId, reason: "deleted", server: this.out(cur) } as never)
                continue
            }
            this.rows.set(item.clientId, { ...item, deleted: false, seq: ++this.seq })
            result.accepted.push(item.clientId)
        }
        return result
    }
}

let account: Account
const pushed: SyncItem[] = []

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

let beforePull: (() => Promise<void>) | undefined

function serve() {
    fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        const key = `${init?.method ?? "GET"} ${url.pathname}`
        if (key === "GET /api/sync/status")
            return json({ userId: account.userId, name: "Ryu", image: null, itemCount: 0 })
        if (key === "GET /api/sync/v2") {
            const hook = beforePull
            beforePull = undefined
            await hook?.()
            return json(account.pull(url.searchParams.get("cursor")))
        }
        if (key === "POST /api/sync/v2") {
            const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
            account.posts++
            const failed = await account.failPost?.(account.posts, items)
            if (failed) return failed
            pushed.push(...items)
            return json(account.push(items))
        }
        throw new Error(`unexpected fetch ${key}`)
    })
}

function manga(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "demo",
        sourceUrl: `https://demo.example/manga/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 10,
        ...overrides
    }
}

// On this device and on the account, with what the account showed saved as the shadow.
async function synced(...rows: LibraryManga[]) {
    await db.manga.bulkPut(rows)
    await db.syncShadow.bulkPut(rows.map(row => toSyncItem(row)))
    for (const row of rows) account.seed(toSyncItem(row))
}

async function linked(userId = "u1") {
    await setProtected("account", {
        token: TOKEN,
        userId,
        invalid: false,
        shadowReady: true,
        pullCursor: String(account.seq || "") || undefined
    })
}

const tick = () => vi.setSystemTime(Date.now() + 1000)

async function sync() {
    tick()
    const profile = await runAccountSync()
    expect(profile.syncProblem).toBeUndefined()
}

// Real timers (only Date is faked), so a deadlock shows up as this rejecting instead of a hung test.
function within<T>(promise: Promise<T>, ms = 4000): Promise<T> {
    return Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`deadlock: not settled in ${ms} ms`)), ms))
    ])
}

function mockResolve(id: string, sourceId: string, slug: string) {
    const host = sourceId === "demo" ? "demo.example" : "other.example"
    const chapter = {
        id: `${sourceId}:chapter:${slug}:1`,
        mangaId: id,
        sourceId,
        title: "Ch 1",
        url: `https://${host}/manga/${slug}/ch-1`,
        sortKey: 1
    } as ChapterRecord
    vi.mocked(resolveChapterUrl).mockResolvedValue({
        manga: {
            manga: {
                id,
                title: "Moved",
                normalizedTitle: "moved",
                authors: [],
                status: "ongoing",
                addedAt: Date.now(),
                updatedAt: Date.now()
            } satisfies MangaRecord,
            sourceId,
            sourceMangaId: slug,
            url: `https://${host}/manga/${slug}`
        },
        chapter,
        pages: []
    } as never)
    vi.mocked(findSource).mockReturnValue({ manifest: { id: sourceId } } as never)
    return chapter.url
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(1_800_000_000_000)
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    vi.mocked(removeFromAniList).mockClear()
    pushed.length = 0
    beforePull = undefined
    account = new Account()
    await Promise.all([
        db.manga.clear(),
        db.syncShadow.clear(),
        db.sourceLinks.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.backups.clear()
    ])
    serve()
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe("a relink back onto an id the account already removed", () => {
    it("relink to another site, sync, relink back, sync: the title stays, under the id it now has", async () => {
        const a = "demo:manga:a"
        const b = "other:manga:b"
        await synced(manga({ id: a, title: "Moved", sourceMangaId: "a", mangaUrl: "https://demo.example/manga/a" }))
        await linked()

        tick()
        let url = mockResolve(b, "other", "b")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: a, url } as never, ctx)
        await sync()
        expect(account.live(b)).toBe(true)
        expect(account.live(a)).toBe(false)

        // The user picks the first site again.
        tick()
        url = mockResolve(a, "demo", "a")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: b, url } as never, ctx)
        expect(await db.manga.get(a)).toBeDefined()
        await sync()
        await sync()

        expect((await db.manga.toArray()).map(m => m.id)).toEqual([a])
        expect([account.live(a), account.live(b)]).toEqual([true, false])
        expect(await getTombstones()).toEqual({})
    })

    it("keeps the old row on the account until the account takes the re-added new one", async () => {
        const a = "demo:manga:a"
        const b = "other:manga:b"
        await synced(manga({ id: a, title: "Moved", sourceMangaId: "a", mangaUrl: "https://demo.example/manga/a" }))
        // The account removed the new id before the relink.
        account.seed({ clientId: b, title: b, normalizedTitle: b, deleted: true, clientUpdatedAt: Date.now() - 5000 })
        await linked()

        tick()
        const url = mockResolve(b, "other", "b")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: a, url } as never, ctx)
        // The re-add is refused this time.
        account.failPost = (_n, items) =>
            items.some(i => i.clientId === b && i.deleted === false)
                ? json({
                      accepted: [],
                      rejected: [],
                      invalid: [{ clientId: b, issues: ["try later"] }],
                      serverTime: Date.now()
                  })
                : undefined
        await sync()
        expect([account.live(a), account.live(b)]).toEqual([true, false])
        expect((await getTombstones())[a]).toBeDefined()
        expect(await db.manga.get(b)).toBeDefined()

        account.failPost = undefined
        await sync()
        expect([account.live(a), account.live(b)]).toEqual([false, true])
        expect(await getTombstones()).toEqual({})
        expect((await db.manga.toArray()).map(m => m.id)).toEqual([b])
    })
})

describe("a clear racing a sync pull", () => {
    it("keeps the clear when a pulled row lands while its removals are being parked", async () => {
        const id = "demo:manga:r"
        const row = manga({ id, title: "R", updatedAt: 10 })
        await synced(row)
        await linked()
        // Another device rated it after this device's last pull.
        account.seed({ ...toSyncItem(row), rating: 4, clientUpdatedAt: 20 })

        let armed = false
        let hit = false
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => (release = resolve))
        const local = fakeBrowser.storage.local
        const realGet = local.get.bind(local)
        vi.spyOn(local, "get").mockImplementation((async (keys: unknown) => {
            if (armed && keys === TOMBSTONES_KEY) {
                armed = false
                hit = true
                await gate
            }
            return realGet(keys as never)
        }) as never)

        let clearing: Promise<unknown> | undefined
        beforePull = async () => {
            armed = true
            clearing = libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
            await vi.waitFor(() => expect(hit).toBe(true))
        }

        const first = sync()
        await vi.waitFor(() => expect(hit).toBe(true))
        // Room for the pulled row to be applied before the removal is parked.
        for (let i = 0; i < 50; i++) await new Promise(resolve => setTimeout(resolve, 0))
        release()
        await clearing
        await first
        await sync()

        expect(await db.manga.get(id)).toBeUndefined()
        expect(account.live(id)).toBe(false)
    })
})

describe("a removal that cannot be parked", () => {
    function failTombstoneWriteOnce() {
        const local = fakeBrowser.storage.local
        const realSet = local.set.bind(local)
        let failed = false
        vi.spyOn(local, "set").mockImplementation((async (items: Record<string, unknown>) => {
            if (!failed && items && TOMBSTONES_KEY in items) {
                failed = true
                throw new Error("QUOTA_BYTES quota exceeded")
            }
            return realSet(items as never)
        }) as never)
    }

    it("library:cleanup:apply leaves a group it could not tell the account about unapplied", async () => {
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
        await synced(manga({ id: loserId, title: "Read Foo 2", sourceUrl: "https://demo.example/manga/foo/ch-2" }))
        await linked()

        failTombstoneWriteOnce()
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
        )) as { merged: number; failed: unknown[] }
        vi.restoreAllMocks()
        expect({ merged: result.merged, failed: result.failed.length }).toEqual({ merged: 0, failed: 1 })
        expect(await db.manga.get(loserId)).toBeDefined()

        await sync()
        expect(account.live(loserId)).toBe(true)
        expect(await db.manga.get(loserId)).toBeDefined()
    })

    it("library:remove keeps the title when it cannot tell the account", async () => {
        await synced(manga({ id: "demo:manga:r1", title: "R1" }))
        await linked()

        failTombstoneWriteOnce()
        await expect(
            libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: "demo:manga:r1" } as never, ctx)
        ).rejects.toThrow()
        vi.restoreAllMocks()
        expect(await db.manga.get("demo:manga:r1")).toBeDefined()

        await sync()
        expect(account.live("demo:manga:r1")).toBe(true)
        expect(await db.manga.get("demo:manga:r1")).toBeDefined()
    })

    it("library:clear leaves the library as it was when it cannot tell the account", async () => {
        await synced(manga({ id: "demo:manga:c1", title: "C1" }), manga({ id: "demo:manga:c2", title: "C2" }))
        await linked()

        failTombstoneWriteOnce()
        await expect(libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)).rejects.toThrow()
        vi.restoreAllMocks()
        expect(await db.manga.count()).toBe(2)

        await sync()
        expect([account.live("demo:manga:c1"), account.live("demo:manga:c2")]).toEqual([true, true])
        expect(await db.manga.count()).toBe(2)
    })
})

describe("removals the account and the library agree on", () => {
    it("a title added again after a clear and before the sync survives; the rest go", async () => {
        await synced(manga({ id: "demo:manga:keep", title: "Keep" }), manga({ id: "demo:manga:gone", title: "Gone" }))
        await linked()
        tick()
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        tick()
        await db.manga.put(manga({ id: "demo:manga:keep", title: "Keep", addedAt: Date.now(), updatedAt: Date.now() }))
        await sync()
        expect((await db.manga.toArray()).map(m => m.id)).toEqual(["demo:manga:keep"])
        expect(account.live("demo:manga:keep")).toBe(true)
        expect(account.live("demo:manga:gone")).toBe(false)
        expect(await getTombstones()).toEqual({})
    })

    it("restoring the pre-clear backup before any sync keeps every title", async () => {
        await synced(manga({ id: "demo:manga:p", title: "P" }), manga({ id: "demo:manga:q", title: "Q" }))
        await linked()
        tick()
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        tick()
        const backup = (await db.backups.toArray()).find(row => row.reason === "pre-clear")!
        await resetSyncBaseline(side => restoreBackup(backup.id!, side))
        await sync()
        expect((await db.manga.toArray()).map(m => m.id).sort()).toEqual(["demo:manga:p", "demo:manga:q"])
        expect(account.live("demo:manga:p") && account.live("demo:manga:q")).toBe(true)
        expect(await getTombstones()).toEqual({})
    })

    it("a clear made while unlinked does not delete another account's titles on link", async () => {
        await db.manga.bulkPut([manga({ id: "demo:manga:shared", title: "Shared" })])
        await setProtected("account", { token: TOKEN, userId: "u1", invalid: false, shadowReady: true })
        const { clearAccountProfile } = await import("../account-sync/account")
        await clearAccountProfile()
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        expect(Object.keys(await getTombstones())).toEqual(["demo:manga:shared"])

        // Another account that holds a title with the same id.
        account.userId = "u2"
        account.seed(toSyncItem(manga({ id: "demo:manga:shared", title: "Shared" })))
        tick()
        await linkAccountWithToken(TOKEN)
        expect(account.live("demo:manga:shared")).toBe(true)
        expect(await db.manga.get("demo:manga:shared")).toBeDefined()
    })

    it("removals in a batch answered before a later batch fails are cleared; invalid and unsent stay", async () => {
        await linked()
        for (let i = 0; i < 405; i++) await recordTombstone(`gone-${i}`, undefined, 100 + i)
        account.seed({ clientId: "gone-1", title: "g", normalizedTitle: "g", clientUpdatedAt: 50_000 })
        account.failPost = (n, items) => {
            if (n === 1) {
                // gone-2 is refused as invalid by the account.
                const answer = account.push(items.filter(i => i.clientId !== "gone-2"))
                answer.invalid.push({ clientId: "gone-2", issues: ["bad"] } as never)
                return json(answer)
            }
            return json({ error: "boom" }, 503)
        }
        tick()
        const profile = await runAccountSync()
        expect(profile.syncProblem).toBe("failed")
        const left = Object.keys(await getTombstones()).sort()
        // Batch 2 (400..404) was never taken, gone-2 was refused; gone-1 was rejected for a newer row and settled.
        expect(left).toEqual(["gone-2", "gone-400", "gone-401", "gone-402", "gone-403", "gone-404"].sort())
        expect(await db.manga.get("gone-1")).toBeUndefined()
    })

    it("library:merge with the winner among the losers parks no removal for the winner", async () => {
        const p = manga({ id: "demo:manga:win", title: "Same" })
        const l = manga({ id: "demo:manga:lose", title: "Same" })
        await synced(p, l)
        await linked()
        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: [p.id, l.id] } as never,
            ctx
        )
        expect(Object.keys(await getTombstones())).toEqual([l.id])
        await sync()
        expect(account.live(p.id)).toBe(true)
        expect(account.live(l.id)).toBe(false)
        expect(await db.manga.get(p.id)).toBeDefined()
    })

    it("relink onto a title already in the library merges and removes only the old id", async () => {
        const a = "demo:manga:solo"
        const b = "other:manga:there"
        await synced(
            manga({ id: a, title: "Moved", sourceMangaId: "solo" }),
            manga({ id: b, title: "Moved", sourceId: "other" })
        )
        await linked()
        tick()
        const url = mockResolve(b, "other", "there")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: a, url } as never, ctx)
        await sync()
        expect(await db.manga.get(b)).toBeDefined()
        expect(account.live(b)).toBe(true)
        expect(account.live(a)).toBe(false)
    })
})

describe("a removal made while a sync settles its parked removals", () => {
    it("library:remove during a sync's removal phase still removes the title from the account", async () => {
        const id = "demo:manga:race"
        await synced(manga({ id, title: "Race" }))
        await linked()

        const realToArray = db.manga.toArray.bind(db.manga)
        const realGet = db.manga.get.bind(db.manga)
        const realBulkGet = db.manga.bulkGet.bind(db.manga)
        let armed = false
        let blockGet = false
        let releaseOnBulkGet = false
        let hit = false
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => (release = resolve))
        let removing: Promise<unknown> | undefined

        vi.spyOn(db.manga, "get").mockImplementation((async (key: unknown) => {
            if (blockGet && key === id) {
                blockGet = false
                hit = true
                releaseOnBulkGet = true
                // A sync that waits for the removal instead of reading past it never gets there; let it go then.
                setTimeout(release, 100)
                await gate
            }
            return realGet(key as never)
        }) as never)
        vi.spyOn(db.manga, "bulkGet").mockImplementation((async (keys: unknown) => {
            const rows = await realBulkGet(keys as never)
            if (releaseOnBulkGet && Array.isArray(keys) && keys.includes(id)) {
                releaseOnBulkGet = false
                // The sync has read the parked removals and seen the title still here; the removal may finish now.
                release()
            }
            return rows
        }) as never)
        // The sync reads the library right after its last write before the removal phase. The user removes the
        // title then: its removal is parked and the local delete is about to run.
        vi.spyOn(db.manga, "toArray").mockImplementation((async () => {
            if (armed) {
                armed = false
                blockGet = true
                removing = libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
                await vi.waitFor(() => expect(hit).toBe(true))
            }
            return realToArray()
        }) as never)
        beforePull = async () => {
            armed = true
        }

        await sync()
        await removing
        vi.restoreAllMocks()
        expect(await db.manga.get(id)).toBeUndefined()

        await sync()
        await sync()
        // The removal must reach the account (owner ruling: removing one title removes it everywhere).
        expect({ parked: Object.keys(await getTombstones()), live: account.live(id) }).toEqual({
            parked: [],
            live: false
        })
    })

    it("library:relink during a sync's removal phase still removes the old id from the account", async () => {
        const a = "demo:manga:ra"
        const b = "other:manga:rb"
        await synced(manga({ id: a, title: "Moved", sourceMangaId: "ra", mangaUrl: "https://demo.example/manga/ra" }))
        await linked()

        const realToArray = db.manga.toArray.bind(db.manga)
        const realBulkGet = db.manga.bulkGet.bind(db.manga)
        let armed = false
        let releaseOnBulkGet = false
        let parkedSeen = false
        let release: () => void = () => {}
        const gate = new Promise<void>(resolve => (release = resolve))
        let relinking: Promise<unknown> | undefined

        // Hold the relink's local write (inside rekey) until the sync has looked at the parked removals.
        const local = fakeBrowser.storage.local
        const realSet = local.set.bind(local)
        vi.spyOn(local, "set").mockImplementation((async (items: Record<string, unknown>) => {
            await realSet(items as never)
            const list = items?.[TOMBSTONES_KEY] as Record<string, number> | undefined
            if (list && a in list && !parkedSeen) {
                parkedSeen = true
                releaseOnBulkGet = true
                setTimeout(release, 100)
                // Returning from the park is what lets rekey run; block it here, after the park is stored.
                await gate
            }
        }) as never)
        vi.spyOn(db.manga, "bulkGet").mockImplementation((async (keys: unknown) => {
            const rows = await realBulkGet(keys as never)
            if (releaseOnBulkGet && Array.isArray(keys) && keys.includes(a)) {
                releaseOnBulkGet = false
                release()
            }
            return rows
        }) as never)
        vi.spyOn(db.manga, "toArray").mockImplementation((async () => {
            if (armed) {
                armed = false
                const url = mockResolve(b, "other", "rb")
                relinking = libraryHandlers["library:relink"]!(
                    { type: "library:relink", mangaId: a, url } as never,
                    ctx
                )
                await vi.waitFor(() => expect(parkedSeen).toBe(true))
            }
            return realToArray()
        }) as never)
        beforePull = async () => {
            armed = true
        }

        await sync()
        await relinking
        vi.restoreAllMocks()
        expect((await db.manga.toArray()).map(m => m.id)).toEqual([b])

        await sync()
        await sync()
        // Expected: one title on the account, under its new id.
        expect({ a: account.live(a), b: account.live(b), parked: Object.keys(await getTombstones()) }).toEqual({
            a: false,
            b: true,
            parked: []
        })
    })
})

describe("a failure after the local delete committed", () => {
    it("library:remove whose shadow cleanup fails still removes the title from the account", async () => {
        const id = "demo:manga:half"
        await synced(manga({ id, title: "Half" }))
        await linked()

        const realBulkDelete = db.syncShadow.bulkDelete.bind(db.syncShadow)
        let failed = false
        vi.spyOn(db.syncShadow, "bulkDelete").mockImplementation((async (keys: unknown) => {
            if (!failed) {
                failed = true
                throw new Error("AbortError: transaction aborted")
            }
            return realBulkDelete(keys as never)
        }) as never)
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
        vi.restoreAllMocks()

        const here = (await db.manga.get(id)) !== undefined
        await sync()
        await sync()
        // Either the title is still here (nothing removed) or the removal reached the account.
        expect({ here, live: account.live(id) }).not.toEqual({ here: false, live: true })
    })
})

describe("placedAt stays on this device", () => {
    it("is not in exports, backups or pushed rows", async () => {
        const a = "demo:manga:pa"
        const b = "other:manga:pb"
        await synced(manga({ id: a, title: "Moved", sourceMangaId: "pa", mangaUrl: "https://demo.example/manga/pa" }))
        await linked()
        tick()
        const url = mockResolve(b, "other", "pb")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: a, url } as never, ctx)
        expect((await db.manga.get(b))?.placedAt).toBeTypeOf("number")
        await sync()
        expect(pushed.filter(i => "placedAt" in i)).toEqual([])
        const envelope = await exportDatabase()
        expect(JSON.stringify(envelope)).not.toContain("placedAt")
        const backupId = await createBackup("auto")
        const backup = await db.backups.get(backupId)
        expect(JSON.stringify(backup?.envelope)).not.toContain("placedAt")
    })

    it("library:merge stamps placedAt on the primary only, and the losers' removals reach the account", async () => {
        const p = manga({ id: "demo:manga:mp", title: "Same" })
        const l = manga({ id: "demo:manga:ml", title: "Same" })
        await synced(p, l)
        await linked()
        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: [l.id] } as never,
            ctx
        )
        expect((await db.manga.get(p.id))?.placedAt).toBe(Date.now())
        await sync()
        expect([account.live(p.id), account.live(l.id)]).toEqual([true, false])
    })
})

describe("an old placedAt does not undo a later removal from another device", () => {
    it("a merge done long ago, then a removal on another device that lands between pull and push", async () => {
        const id = "demo:manga:old"
        const placedLongAgo = Date.now() - 1_000_000
        await synced(manga({ id, title: "Old", placedAt: placedLongAgo }))
        await linked()
        // Edited here, so a patch goes out.
        tick()
        await db.manga.update(id, { rating: 5, updatedAt: Date.now() })
        // Another device removes it after the edit; this device's pull misses it (it lands mid-run).
        beforePull = async () => {
            vi.setSystemTime(Date.now() + 500)
        }
        account.failPost = (_n, items) => {
            if (items.some(i => i.clientId === id && i.patch === true)) {
                account.seed({
                    clientId: id,
                    title: id,
                    normalizedTitle: id,
                    deleted: true,
                    clientUpdatedAt: Date.now()
                })
            }
            return undefined
        }
        await sync()
        account.failPost = undefined
        expect(await db.manga.get(id)).toBeUndefined()
        expect(account.live(id)).toBe(false)
    })

    it("a relink whose new id another device removed afterwards: the old id's removal is not held", async () => {
        const a = "demo:manga:ha"
        const b = "other:manga:hb"
        await synced(manga({ id: a, title: "Moved", sourceMangaId: "ha", mangaUrl: "https://demo.example/manga/ha" }))
        await linked()
        tick()
        const url = mockResolve(b, "other", "hb")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: a, url } as never, ctx)
        // Another device removed the new id after the relink, before this device synced.
        tick()
        account.seed({ clientId: b, title: b, normalizedTitle: b, deleted: true, clientUpdatedAt: Date.now() })
        await sync()
        await sync()
        expect(await db.manga.toArray()).toEqual([])
        expect([account.live(a), account.live(b)]).toEqual([false, false])
        expect(await getTombstones()).toEqual({})
    })
})

describe("a removal on a device never linked", () => {
    it("parks nothing and still removes the title", async () => {
        const id = "demo:manga:solo"
        await db.manga.put(manga({ id, title: "Solo" }))
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
        expect(await db.manga.get(id)).toBeUndefined()
        expect(await getTombstones()).toEqual({})
    })
})

describe("a failed delete only takes back what it parked", () => {
    it("an earlier parked removal of the same id keeps its own time", async () => {
        const id = "demo:manga:earlier"
        await synced(manga({ id, title: "Earlier" }))
        await linked()
        const { recordTombstone } = await import("../account-sync/account")
        await recordTombstone(id, undefined, 12345)
        tick()
        const realTx = db.transaction.bind(db)
        let failed = false
        vi.spyOn(db, "transaction").mockImplementation(((...args: unknown[]) => {
            if (!failed) {
                failed = true
                return Promise.reject(new Error("boom"))
            }
            return (realTx as (...a: unknown[]) => unknown)(...args)
        }) as never)
        await expect(
            libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
        ).rejects.toThrow()
        vi.restoreAllMocks()
        expect(await db.manga.get(id)).toBeDefined()
        expect(await getTombstones()).toEqual({ [id]: 12345 })
    })
})

describe("removals while a sync holds the account lock", () => {
    it("removals fired during pull, row push and the removal phase all settle, no deadlock", async () => {
        const x = manga({ id: "demo:manga:x", title: "X" })
        const p = manga({ id: "demo:manga:p", title: "Same" })
        const l = manga({ id: "demo:manga:l", title: "Same" })
        const y = manga({ id: "demo:manga:y", title: "Y" })
        const z = manga({ id: "demo:manga:z", title: "Z" })
        await synced(x, p, l, y, z)
        // A local edit so the row phase has something to push.
        await db.manga.update(z.id, { rating: 3, updatedAt: 20 })
        await linked()

        const side: Promise<unknown>[] = []
        beforePull = async () => {
            side.push(libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: x.id } as never, ctx))
        }
        let fired = false
        account.failPost = async () => {
            if (fired) return undefined
            fired = true
            side.push(
                libraryHandlers["library:merge"]!(
                    { type: "library:merge", primaryId: p.id, loserIds: [l.id] } as never,
                    ctx
                )
            )
            return undefined
        }
        // Fired from inside the removal phase's own commit, while the sync holds the account lock.
        const realBulkGet = db.manga.bulkGet.bind(db.manga)
        let inPhase = false
        vi.spyOn(db.manga, "bulkGet").mockImplementation((async (keys: unknown) => {
            if (!inPhase && Array.isArray(keys) && keys.length > 0) {
                inPhase = true
                side.push(libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: y.id } as never, ctx))
            }
            return realBulkGet(keys as never)
        }) as never)

        tick()
        const profile = await within(runAccountSync())
        await within(Promise.all(side))
        vi.restoreAllMocks()
        account.failPost = undefined
        expect(profile.syncProblem).toBeUndefined()
        expect(inPhase).toBe(true)

        await within(runAccountSync())
        tick()
        await within(runAccountSync())
        expect((await db.manga.toArray()).map(m => m.id).sort()).toEqual([p.id, z.id])
        expect({
            x: account.live(x.id),
            l: account.live(l.id),
            y: account.live(y.id),
            p: account.live(p.id),
            z: account.live(z.id)
        }).toEqual({ x: false, l: false, y: false, p: true, z: true })
        expect(await getTombstones()).toEqual({})
    })

    it("a removal parked and deleted during the row push is not cleared as out of date", async () => {
        const a = manga({ id: "demo:manga:a", title: "A" })
        const b = manga({ id: "demo:manga:b", title: "B" })
        await synced(a, b)
        await db.manga.update(b.id, { rating: 2, updatedAt: 20 })
        await linked()
        let fired = false
        account.failPost = async () => {
            if (fired) return undefined
            fired = true
            await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: a.id } as never, ctx)
            return undefined
        }
        await sync()
        account.failPost = undefined
        // a was in this run's library snapshot but is gone by the removal phase, so its removal went out now.
        expect(account.live(a.id)).toBe(false)
        expect(await getTombstones()).toEqual({})
    })
})

describe("shadows after a removal", () => {
    it("remove and clear forget the removed ids' shadows, merge and relink once the account knows", async () => {
        const r = manga({ id: "demo:manga:r", title: "R" })
        const p = manga({ id: "demo:manga:p", title: "Same" })
        const l = manga({ id: "demo:manga:l", title: "Same" })
        const m = manga({
            id: "demo:manga:m",
            title: "Moved",
            sourceMangaId: "m",
            mangaUrl: "https://demo.example/manga/m"
        })
        await synced(r, p, l, m)
        await linked()

        tick()
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: r.id } as never, ctx)
        expect(await db.syncShadow.get(r.id)).toBeUndefined()

        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: [l.id] } as never,
            ctx
        )
        expect(await db.syncShadow.get(l.id)).toBeDefined()
        expect(await db.syncShadow.get(p.id)).toBeDefined()

        tick()
        const url = mockResolve("other:manga:m2", "other", "m2")
        await libraryHandlers["library:relink"]!({ type: "library:relink", mangaId: m.id, url } as never, ctx)
        expect(await db.syncShadow.get(m.id)).toBeDefined()

        await sync()
        for (const { id } of [r, l, m]) expect(await db.syncShadow.get(id)).toBeUndefined()
        await sync()
        expect((await db.manga.toArray()).map(x => x.id).sort()).toEqual([p.id, "other:manga:m2"])
        expect([r.id, l.id, m.id].map(id => account.live(id))).toEqual([false, false, false])

        tick()
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        expect(await db.syncShadow.count()).toBe(0)
        await sync()
        await sync()
        expect(await db.manga.count()).toBe(0)
        expect([...account.rows.values()].filter(row => row.deleted !== true)).toEqual([])
    })

    it("library:remove whose shadow cleanup fails after the delete reports success and still mirrors to AniList", async () => {
        const id = "demo:manga:al"
        const mangaUrl = "https://demo.example/manga/al"
        await synced(manga({ id, title: "AL", anilistId: 4242, mangaUrl }))
        await linked()
        const realBulkDelete = db.syncShadow.bulkDelete.bind(db.syncShadow)
        let failed = false
        vi.spyOn(db.syncShadow, "bulkDelete").mockImplementation((async (keys: unknown) => {
            if (!failed) {
                failed = true
                throw new Error("AbortError: transaction aborted")
            }
            return realBulkDelete(keys as never)
        }) as never)
        const outcome = await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: id } as never, ctx)
            .then(() => "ok")
            .catch((error: Error) => `threw: ${error.message}`)
        vi.restoreAllMocks()
        // The removal itself happened and is parked for the account.
        expect(await db.manga.get(id)).toBeUndefined()
        expect((await getTombstones())[id]).toBeDefined()
        // Expected: the caller is told it worked and the AniList mirror runs, as for any removal that went.
        expect({ outcome, anilist: vi.mocked(removeFromAniList).mock.calls }).toEqual({
            outcome: "ok",
            anilist: [[4242, id, mangaUrl, "al"]]
        })
    })
    it("a note cleared after library:cleanup:apply folded its title in does not come back", async () => {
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
        const address = { sourceUrl: "https://demo.example/manga/foo/ch-2" }
        await linked()
        await synced(manga({ id: loserId, title: "Read Foo 2", notes: "old", ...address }))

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
        )) as { merged: number; failed: unknown[] }
        expect({ merged: result.merged, failed: result.failed.length }).toEqual({ merged: 1, failed: 0 })
        const note = async () => (await db.manga.get("demo:manga:foo"))?.notes
        expect(await note()).toBe("old")
        tick()
        await setMangaNote("demo:manga:foo", undefined)

        await sync()
        await sync()
        expect(await note()).toBeUndefined()
        expect(account.rows.get("demo:manga:foo")?.notes || null).toBeNull()
        expect(await db.manga.get(loserId)).toBeUndefined()
        expect(account.live(loserId)).toBe(false)
    })
})

describe("removeEverywhere's answer and the delete-only contract", () => {
    it("removeEverywhere answers removed and value; a delete that throws takes the park back", async () => {
        const id = "demo:manga:rv"
        await synced(manga({ id, title: "RV" }))
        await linked()
        const answer = await removeEverywhere(
            async () => [id],
            undefined,
            async () => {
                await db.manga.delete(id)
                return { removed: [id], value: 7 }
            }
        )
        expect(answer).toEqual({ removed: [id], value: 7 })
        expect((await getTombstones())[id]).toBeDefined()

        const other = "demo:manga:rv2"
        await synced(manga({ id: other, title: "RV2" }))
        await expect(
            removeEverywhere(
                async () => [other],
                undefined,
                async () => {
                    throw new Error("delete failed")
                }
            )
        ).rejects.toThrow("delete failed")
        expect((await getTombstones())[other]).toBeUndefined()
        expect(await db.manga.get(other)).toBeDefined()
    })

    it("library:merge whose primary is gone throws, keeps the losers and takes their parks back", async () => {
        const l = manga({ id: "demo:manga:lonely", title: "Same" })
        await synced(l)
        await linked()
        await expect(
            libraryHandlers["library:merge"]!(
                { type: "library:merge", primaryId: "demo:manga:missing", loserIds: [l.id] } as never,
                ctx
            )
        ).rejects.toThrow()
        expect(await db.manga.get(l.id)).toBeDefined()
        expect(await getTombstones()).toEqual({})
        expect(await db.syncShadow.get(l.id)).toBeDefined()
    })
})

describe("placedAt from mergeMangaRecords", () => {
    it("library:merge with no loser present leaves placedAt alone", async () => {
        const p = manga({ id: "demo:manga:np", title: "Same", placedAt: 5 })
        await synced(p)
        await linked()
        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: ["demo:manga:gone"] } as never,
            ctx
        )
        expect((await db.manga.get(p.id))?.placedAt).toBe(5)
        expect(await getTombstones()).toEqual({})
    })

    it("other mergeMangaRecords callers (no option) do not stamp or drop placedAt", async () => {
        await db.manga.bulkPut([
            manga({ id: "demo:manga:cp", title: "Same", placedAt: 9 }),
            manga({ id: "demo:manga:cl", title: "Same" }),
            manga({ id: "demo:manga:gp", title: "Same" }),
            manga({ id: "demo:manga:gl", title: "Same" })
        ])
        tick()
        const merged = await mergeMangaRecords("demo:manga:cp", ["demo:manga:cl"], { sameSite: true })
        expect(merged.placedAt).toBe(9)
        expect((await db.manga.get("demo:manga:cp"))?.placedAt).toBe(9)
        const cleaned = await applyCleanupGroup("demo:manga:gp", ["demo:manga:gl"], [])
        expect(cleaned.placedAt).toBeUndefined()
    })

    // Ruling: a merge onto an id another device removed keeps the merged title, as a relink does. The merge stamp
    // makes the title a real re-add when the push meets the removal (features/account-sync/account-handlers.ts
    // pushRows, reason "deleted"), and the merge moves the row clock with it, so the re-add is newer than the removal
    // on the account (lib/sync/merge-rules.ts mergeFullRow) instead of being refused and taking the merged title
    // away everywhere.
    it("library:merge onto an id another device removed, met at push: the re-added title is kept", async () => {
        const p = manga({ id: "demo:manga:mp", title: "Same" })
        const l = manga({ id: "demo:manga:ml", title: "Same", lastReadChapterNumber: 7, rating: 4 })
        await synced(p, l)
        await linked()
        // Another device removes P now; this device merges L into P a second later and syncs. The removal reaches
        // the account after this device's pull, while it pushes.
        const removedAt = Date.now()
        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: [l.id] } as never,
            ctx
        )
        expect((await db.manga.get(p.id))?.placedAt).toBeGreaterThan(removedAt)
        let removedMidRun = false
        account.failPost = () => {
            if (!removedMidRun) {
                removedMidRun = true
                account.seed({
                    clientId: p.id,
                    title: p.id,
                    normalizedTitle: p.id,
                    deleted: true,
                    clientUpdatedAt: removedAt
                })
            }
            return undefined
        }
        await sync()
        account.failPost = undefined
        const reAdd = pushed.find(i => i.clientId === p.id && i.deleted === false)
        await sync()
        await sync()
        expect({
            reAddClock: reAdd?.clientUpdatedAt,
            local: (await db.manga.toArray()).map(m => [m.id, m.lastReadChapterNumber, m.rating]),
            live: [p.id, l.id].filter(id => account.live(id))
        }).toEqual({
            reAddClock: expect.any(Number),
            local: [[p.id, 7, 4]],
            live: [p.id]
        })
        expect(reAdd!.clientUpdatedAt).toBeGreaterThan(removedAt)
    })

    // The merge takes the earlier add time of the two copies, so a copy from before a removal made here would hide
    // that the title was added again since. The placement counts as the add: the removal still goes first and the
    // title starts over, keeping only the merged copy's own reading, not the removed title's.
    it("a title removed here, added again and merged with an older copy still goes as a re-add", async () => {
        const p = manga({ id: "demo:manga:rp", title: "Same", lastReadChapterNumber: 50, readingStatus: "dropped" })
        await synced(p)
        await linked()
        tick()
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: p.id } as never, ctx)
        await vi.waitFor(async () => expect((await getTombstones())[p.id]).toBeDefined())
        const removedAt = (await getTombstones())[p.id]!
        tick()
        await db.manga.bulkPut([
            manga({ id: p.id, title: "Same", addedAt: Date.now(), updatedAt: Date.now() }),
            manga({ id: "demo:manga:rl", title: "Same", lastReadChapterNumber: 3 })
        ])
        tick()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: p.id, loserIds: ["demo:manga:rl"] } as never,
            ctx
        )
        expect((await db.manga.get(p.id))?.addedAt).toBeLessThan(removedAt)
        await sync()
        await sync()
        expect(pushed.find(i => i.clientId === p.id && i.deleted === true)?.clientUpdatedAt).toBe(removedAt)
        const row = account.rows.get(p.id)
        expect({
            local: (await db.manga.toArray()).map(m => [m.id, m.lastReadChapterNumber, m.readingStatus]),
            account: [row?.deleted, row?.lastReadChapterNumber, row?.readingStatus ?? undefined],
            parked: await getTombstones()
        }).toEqual({
            local: [[p.id, 3, undefined]],
            account: [false, 3, undefined],
            parked: {}
        })
    })
})
