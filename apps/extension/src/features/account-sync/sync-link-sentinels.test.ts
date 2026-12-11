import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { OPAQUE_ID_MIN } from "@amr/source-sdk"
import type { LibraryManga } from "../../core/db/database"
import type { SyncShadow } from "../../core/repositories/shadows"
import { _resetProtectedStoreForTests, setProtected } from "../../core/protected-store"

beforeEach(() => _resetProtectedStoreForTests())

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()

const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { db } = await import("../../core/db/database")
const { saveProgress } = await import("../../core/repositories/progress")
const { toSyncItem, startAccountRun, isCurrentAccountRun, commitForAccountRun, changeAccount, StaleAccountSyncError } =
    await import("./account")
const { runAccountSync, applyRemoteItem, normalizeRemote, parseSyncItem } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { buildPatch, dirtyFields, mergePulled } = await import("./sync-merge")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"
const ID = "mangadex:manga:sentinel"
const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

function manga(overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: ID,
        title: "Sentinel",
        sourceId: "mangadex",
        sourceUrl: "https://mangadex.org/title/sentinel",
        mangaUrl: "https://mangadex.org/title/sentinel",
        sourceMangaId: "sentinel",
        normalizedTitle: "sentinel",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1000,
        ...overrides
    }
}

const pulled = (extra: Record<string, unknown>) =>
    ({
        clientId: ID,
        title: "Sentinel",
        normalizedTitle: "sentinel",
        sourceId: "mangadex",
        sourceMangaId: "sentinel",
        mangaUrl: "https://mangadex.org/title/sentinel",
        clientUpdatedAt: 2000,
        ...extra
    }) as never

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function routeFetch(handlers: Record<string, (init?: RequestInit) => Response>) {
    fetchMock.mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`
        const h = handlers[key]
        if (!h) throw new Error(`unexpected fetch ${key}`)
        return h(init)
    })
}

const resume = async () =>
    (
        (await libraryHandlers["chapter:resume"]!({ type: "chapter:resume", mangaId: ID } as never, ctx)) as {
            url?: string
        }
    ).url

beforeEach(async () => {
    fakeBrowser.reset()
    fetchMock.mockReset()
    await db.manga.clear()
    await db.syncShadow.clear()
    await db.chapters.clear()
    await db.progress.clear()
})

// A shadow as the version before this change saved it: every merged field except the link.
function legacyShadow(m: LibraryManga): SyncShadow {
    const { lastReadChapterUrl: _link, ...rest } = toSyncItem(m)
    return rest as SyncShadow
}

describe("upgrade: shadows written before the link existed", () => {
    it("does not mark a row dirty when the old shadow has no link key and the row has no link", () => {
        const row = manga({ lastReadChapterNumber: 5, lastReadAt: 900 })
        const shadow = legacyShadow(row)
        expect("lastReadChapterUrl" in shadow).toBe(false)
        expect(toSyncItem(row).lastReadChapterUrl).toBeNull()
        expect(dirtyFields(toSyncItem(row), shadow)).toEqual([])
        expect(buildPatch(toSyncItem(row), shadow, 5000)).toBeNull()
    })

    it("pushes nothing for a whole upgraded library with no links", async () => {
        await setProtected("account", { token: TOKEN, userId: "u1", lastPushAt: 0, invalid: false, shadowReady: true })
        for (let i = 0; i < 50; i++) {
            const row = manga({ id: `mangadex:manga:u${i}`, lastReadChapterNumber: i, lastReadAt: 900 + i })
            await db.manga.put(row)
            await db.syncShadow.put(legacyShadow(row))
        }
        const pushed: unknown[] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: unknown[] }
                pushed.push(...items)
                return json({ accepted: [], rejected: [], invalid: [], serverTime: 5000 })
            }
        })
        await runAccountSync()
        expect(pushed).toEqual([])
    })

    it("treats a missing, undefined and null link alike in a shadow", () => {
        const row = toSyncItem(manga({ lastReadChapterNumber: 5 }))
        const base = legacyShadow(manga({ lastReadChapterNumber: 5 }))
        expect(buildPatch(row, base, 1)).toBeNull()
        expect(buildPatch(row, { ...base, lastReadChapterUrl: undefined } as unknown as SyncShadow, 1)).toBeNull()
        expect(buildPatch(row, { ...base, lastReadChapterUrl: null }, 1)).toBeNull()
    })
})

describe("a pulled row that omits the link (server before the link field)", () => {
    // the shadow is replaced by the pulled values, which have no link key, so the link this device holds
    // reads as a local edit forever and every sync sends it again.
    it("keeps the link in the shadow, so the next sync has nothing to send", async () => {
        const row = manga({
            lastReadChapterNumber: 6,
            lastReadChapterUrl: "https://a.test/6",
            lastReadAt: 1500,
            updatedAt: 1500
        })
        await db.manga.put(row)
        await db.syncShadow.put({ ...toSyncItem(row), clientUpdatedAt: 1500 } as SyncShadow)
        await applyRemoteItem(pulled({ lastReadChapterNumber: 6, lastReadAt: 1500, clientUpdatedAt: 2000 }))
        const local = (await db.manga.get(ID))!
        expect(local.lastReadChapterUrl).toBe("https://a.test/6")
        const shadow = (await db.syncShadow.get(ID))!
        expect(buildPatch(toSyncItem(local), shadow, 9000)).toBeNull()
    })

    it("does not push the same link on every sync against a server that never echoes it", async () => {
        await setProtected("account", { token: TOKEN, userId: "u1", lastPushAt: 0, invalid: false, shadowReady: true })
        const start = manga({ lastReadChapterNumber: 5, lastReadAt: 900, updatedAt: 900 })
        await db.manga.put(start)
        await db.syncShadow.put(toSyncItem(start))
        await db.manga.update(ID, {
            lastReadChapterNumber: 6,
            lastReadChapterUrl: "https://a.test/6",
            lastReadAt: 1500,
            updatedAt: 1500
        })
        // An account that stores everything it is sent except the link, and returns the row on the next pull
        // because the push moved it past the cursor.
        let stored: Record<string, unknown> = { ...toSyncItem(start) }
        delete stored["lastReadChapterUrl"]
        let changedSincePull = false
        const pushesPerSync: number[] = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => {
                const items = changedSincePull ? [stored] : []
                changedSincePull = false
                return json({ items, nextCursor: "c1", hasMore: false, serverTime: 5000 })
            },
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }
                for (const item of items) {
                    const { lastReadChapterUrl: _dropped, patch: _p, ...rest } = item
                    stored = { ...stored, ...rest }
                    changedSincePull = true
                }
                pushesPerSync[pushesPerSync.length - 1]! += items.length
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
            }
        })
        for (let i = 0; i < 4; i++) {
            pushesPerSync.push(0)
            await runAccountSync()
        }
        expect(pushesPerSync[0]).toBe(1)
        expect(pushesPerSync.slice(1)).toEqual([0, 0, 0])
    })
})

describe("the link against an id-sized read number", () => {
    // the update hook refuses the id-sized number but keeps the link that came with it, so the link of
    // another chapter is stored with the old number.
    it("does not store a pulled link whose number the library refuses", async () => {
        await db.manga.put(manga({ lastReadChapterNumber: 10, lastReadAt: 900, updatedAt: 900 }))
        await applyRemoteItem(
            pulled({
                lastReadChapterNumber: OPAQUE_ID_MIN + 7,
                lastReadChapterUrl: "https://b.test/opaque",
                lastReadAt: 1900
            })
        )
        const local = (await db.manga.get(ID))!
        expect(local.lastReadChapterNumber).toBe(10)
        expect(local.lastReadChapterUrl).toBeUndefined()
        expect(await resume()).not.toBe("https://b.test/opaque")
    })

    it("does not pair a chapter read here at an id-sized number with the old number's link", async () => {
        await db.manga.put(manga({ lastReadChapterNumber: 10, lastReadAt: 900, updatedAt: 900 }))
        await db.chapters.put({
            id: "mangadex:chapter:opaque",
            mangaId: ID,
            sourceId: "mangadex",
            title: "Special",
            url: "https://mangadex.org/chapter/opaque",
            sortKey: OPAQUE_ID_MIN + 42
        })
        await saveProgress({
            mangaId: ID,
            chapterId: "mangadex:chapter:opaque",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 4000
        })
        const local = (await db.manga.get(ID))!
        expect(local.lastReadChapterNumber).toBe(10)
        // Whatever the row keeps, the account must not be told chapter 10 lives at the opaque chapter's address.
        const sent = buildPatch(toSyncItem(local), toSyncItem(manga({ lastReadChapterNumber: 10 })), 9000)
        expect(sent?.lastReadChapterUrl ?? null).not.toBe("https://mangadex.org/chapter/opaque")
    })
})

describe("sentinel numbers and times with a link (checks)", () => {
    it("keeps the local link when a pulled number is not finite", async () => {
        await db.manga.put(manga({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: 900 }))
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "12", null]) {
            await applyRemoteItem(
                pulled({ lastReadChapterNumber: bad, lastReadChapterUrl: "https://b.test/x", lastReadAt: 1900 })
            )
            const local = (await db.manga.get(ID))!
            expect(local.lastReadChapterNumber).toBe(5)
            expect(local.lastReadChapterUrl).toBe("https://a.test/5")
        }
    })

    it("carries a link with chapter 0 and with a negative number", () => {
        for (const n of [0, -1]) {
            const item = toSyncItem(manga({ lastReadChapterNumber: n, lastReadChapterUrl: "https://a.test/z" }))
            expect(item.lastReadChapterUrl).toBe("https://a.test/z")
            const values = normalizeRemote(
                parseSyncItem(pulled({ lastReadChapterNumber: n, lastReadChapterUrl: "https://a.test/z" }))!
            )
            expect(values.lastReadChapterUrl).toBe("https://a.test/z")
        }
    })

    it("treats float noise as a higher number and takes its link with it", () => {
        const local = { lastReadChapterNumber: 10, lastReadChapterUrl: "https://a.test/10", lastReadAt: 1000 }
        const remote = {
            lastReadChapterNumber: 10.0000001,
            lastReadChapterUrl: "https://b.test/10",
            lastReadAt: 900,
            clientUpdatedAt: 2000
        }
        const { changes } = mergePulled(local, { ...local, clientUpdatedAt: 500 }, remote, 1000)
        expect(changes).toMatchObject({ lastReadChapterNumber: 10.0000001, lastReadChapterUrl: "https://b.test/10" })
    })

    it("keeps the local link on a null link for the same number, and drops it with a higher number", () => {
        const local = { lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: 1000 }
        const same = mergePulled(
            local,
            legacyShadow(manga({ lastReadChapterNumber: 5, lastReadAt: 900 })),
            {
                lastReadChapterNumber: 5,
                lastReadChapterUrl: null,
                lastReadAt: 1000,
                clientUpdatedAt: 2000
            },
            1000
        )
        expect(same.changes).not.toHaveProperty("lastReadChapterUrl")
        const higher = mergePulled(
            local,
            { ...local },
            {
                lastReadChapterNumber: 6,
                lastReadChapterUrl: null,
                lastReadAt: 1100,
                clientUpdatedAt: 2000
            },
            1000
        )
        expect(higher.changes).toMatchObject({ lastReadChapterNumber: 6, lastReadChapterUrl: null })
    })

    it("bounds a far-future pulled lastReadAt to the clock skew, so it beats only reads in the last minute", async () => {
        const now = Date.now()
        await db.manga.put(
            manga({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: now - 120_000 })
        )
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        await applyRemoteItem(
            pulled({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://b.test/5", lastReadAt: 9e15 })
        )
        const local = (await db.manga.get(ID))!
        expect(local.lastReadChapterUrl).toBe("https://b.test/5")
        expect(local.lastReadAt!).toBeLessThanOrEqual(Date.now() + 60_000)
    })

    it("does not let a missing, zero or string pulled lastReadAt move a link for the same number", async () => {
        for (const at of [undefined, 0, "1900"]) {
            await db.manga.put(
                manga({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: 2000 })
            )
            await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
            await db.manga.update(ID, { lastReadChapterUrl: "https://a.test/5b", lastReadAt: 2100 })
            await applyRemoteItem(
                pulled({
                    lastReadChapterNumber: 5,
                    lastReadChapterUrl: "https://b.test/5",
                    ...(at === undefined ? {} : { lastReadAt: at })
                })
            )
            expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe("https://a.test/5b")
        }
    })

    it("clears the link with a reset to blank from another device", async () => {
        await db.manga.put(manga({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: 900 }))
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        await applyRemoteItem(
            pulled({ lastReadChapterNumber: null, lastReadChapterUrl: null, progressResetAt: 1500, lastReadAt: null })
        )
        const local = (await db.manga.get(ID))!
        expect(local.lastReadChapterNumber).toBeUndefined()
        expect(local.lastReadChapterUrl).toBeUndefined()
    })

    it("clears the link with a local reset that removes the number", async () => {
        await db.manga.put(manga({ lastReadChapterNumber: 5, lastReadChapterUrl: "https://a.test/5", lastReadAt: 900 }))
        await db.table("manga").update(ID, { lastReadChapterNumber: undefined, progressResetAt: 1500 })
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBeUndefined()
        const put = { ...(await db.manga.get(ID))!, lastReadChapterUrl: "https://a.test/5" }
        await db.manga.put(put)
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBeUndefined()
    })
})

describe("account generation (checks)", () => {
    it("refuses a write for a run started before an account change, and accepts one after", async () => {
        const old = await startAccountRun()
        await changeAccount(async () => undefined)
        expect(isCurrentAccountRun(old)).toBe(false)
        expect(old.signal.aborted).toBe(true)
        await expect(commitForAccountRun(old, async () => 1)).rejects.toBeInstanceOf(StaleAccountSyncError)
        const next = await startAccountRun()
        expect(next.signal.aborted).toBe(false)
        await expect(commitForAccountRun(next, async () => 2)).resolves.toBe(2)
    })

    it("keeps the lock usable after a write throws", async () => {
        const run = await startAccountRun()
        await expect(commitForAccountRun(run, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom")
        await expect(commitForAccountRun(run, async () => 3)).resolves.toBe(3)
    })
})

describe("a held answer for the same chapter", () => {
    it("keeps this device's link when the server holds back its own empty one, and does not send it again", async () => {
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            invalid: false,
            shadowReady: true,
            pullCursor: "c"
        })
        const L = "https://reader.example/series/x/ch-10"
        const local = manga({ updatedAt: 100, lastReadChapterNumber: 10, lastReadChapterUrl: L, lastReadAt: 100 })
        await db.manga.put(local)
        await db.syncShadow.put({
            ...toSyncItem(local),
            lastReadChapterNumber: 9,
            lastReadChapterUrl: null,
            lastReadAt: 50
        } as SyncShadow)
        // Another device on an older build read chapter 10 later, without a link. The server keeps its empty
        // link for the same chapter and holds the row this device sends.
        const serverRow = {
            ...toSyncItem(local),
            lastReadChapterNumber: 10,
            lastReadChapterUrl: null,
            lastReadAt: 200,
            clientUpdatedAt: 200
        }
        const pushes: number[] = []
        let pulls = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () =>
                json({ items: pulls++ === 0 ? [serverRow] : [], nextCursor: "c2", hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                pushes.push(items.length)
                return json({
                    accepted: [],
                    rejected: items.map(i => ({ clientId: i.clientId, reason: "held", server: serverRow })),
                    invalid: [],
                    serverTime: 9000
                })
            }
        })

        await runAccountSync()
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(10)
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe(L)

        await runAccountSync()
        expect(pushes).toEqual([1])
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe(L)
    })
})
