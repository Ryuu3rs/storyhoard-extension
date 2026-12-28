import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { AccountProfile } from "./account"
import { _resetProtectedStoreForTests, setProtected } from "../../core/protected-store"

beforeEach(() => _resetProtectedStoreForTests())

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()

const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { db } = await import("../../core/db/database")
const { getAccountProfile, getTombstones, recordTombstone, clearTombstones, toSyncItem } = await import("./account")
const { accountHandlers, runAccountSync, applyRemoteItem } = await import("./account-handlers")
const { setRating, setReadingPrefs } = await import("../../core/repositories/titles")
const { trackTitles } = await import("../../core/db/database")
const { importDatabase, libraryChangeSignature } = await import("../../core/repositories/backups")
const { saveProgress } = await import("../../core/repositories/progress")
const { libraryHandlers } = await import("../library/handlers")
const { sourceRegistry } = await import("@amr/sources")
const { fakeSiteAdapter } = await import("../../fake-sites")

const ctx = { sender: {} as never }
const TOKEN = "weeb_test_token_1234567890"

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

const statusBody = { userId: "u1", name: "Ryu", image: null, itemCount: 0 }

function routeFetch(handlers: Record<string, (init?: RequestInit) => Response>) {
    fetchMock.mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const path = new URL(url).pathname + new URL(url).search
        const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`
        const h = handlers[key]
        if (!h) throw new Error(`unexpected fetch ${key}`)
        return h(init)
    })
}

// Until the sync under way has come that far. The limit is only there to end one that never does.
const until = (isThere: () => boolean) =>
    vi.waitFor(() => expect(isThere(), "the sync never came that far").toBe(true), { timeout: 25_000, interval: 5 })
const hasAskedForRows = () => fetchMock.mock.calls.some(([url]) => String(url).includes("/api/sync/v2"))

beforeEach(async () => {
    fakeBrowser.reset()
    fetchMock.mockReset()
    await db.manga.clear()
    await db.syncShadow.clear()
})

describe("account:status", () => {
    beforeEach(async () => {
        await setProtected("account", { token: TOKEN, userId: "u1", name: "Ryu", invalid: false })
    })

    it("hands the device token only to the extension's own pages", async () => {
        const appPage = { sender: { url: fakeBrowser.runtime.getURL("/app.html"), tab: { id: 3 } } as never }
        const res = (await accountHandlers["account:status"]!({ type: "account:status" }, appPage)) as AccountProfile
        expect(res.token).toBe(TOKEN)
    })

    it("never hands the token to a content script, but says whether an account is linked", async () => {
        const bridge = { sender: { url: "https://weeb.ltd/welcome", tab: { id: 7, url: "https://weeb.ltd/welcome" } } }
        const res = (await accountHandlers["account:status"]!({ type: "account:status" }, bridge as never)) as Record<
            string,
            unknown
        >
        expect(res).not.toHaveProperty("token")
        expect(JSON.stringify(res)).not.toContain(TOKEN)
        expect(res.linked).toBe(true)
    })

    it("reports a revoked token as not linked to a content script", async () => {
        await setProtected("account", { token: TOKEN, invalid: true })
        const bridge = { sender: { url: "https://weeb.ltd/", tab: { id: 7 } } }
        const res = (await accountHandlers["account:status"]!({ type: "account:status" }, bridge as never)) as Record<
            string,
            unknown
        >
        expect(res.linked).toBe(false)
    })
})

describe("account:link", () => {
    it("validates the token, stores the profile and runs a first sync", async () => {
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 5000 }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 })
        })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 10 }))

        const profile = await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(profile).toMatchObject({ token: TOKEN, userId: "u1", name: "Ryu", invalid: false, lastSyncAt: 5000 })
        const push = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!
        expect((push[1]!.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
        const sent = JSON.parse(push[1]!.body as string) as { items: Array<{ clientId: string }> }
        expect(sent.items.map(i => i.clientId)).toEqual(["m1"])
    })

    // BUGHUNT (errors/funnel): linkAccountWithToken validates the token (GET status 200), stores
    // it, then runs the first sync. If that first sync hits a 401 (token revoked in the window, or
    // the push endpoint rejecting auth the status endpoint accepted), runAccountSync swallows the
    // AccountAuthError and returns invalid:true WITHOUT throwing. account:link therefore still fires
    // the account_linked funnel event for a link that landed straight in the unusable invalid state,
    // overcounting successful onboardings. (The handoff redeem path shares the same emit-after-link.)
    it("does not emit account_linked when the first sync lands the profile in the invalid state", async () => {
        await db.analyticsEvents.clear()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ error: "Unauthorized" }, 401)
        })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 10 }))

        const profile = (await accountHandlers["account:link"]!(
            { type: "account:link", token: TOKEN },
            ctx
        )) as AccountProfile

        // The link is actually in the invalid state - sync is stopped until the user re-links.
        expect(profile.invalid).toBe(true)
        // So the onboarding funnel must NOT count this as a completed link.
        const events = await db.analyticsEvents.where("event").equals("account_linked").toArray()
        expect(events).toHaveLength(0)
    })

    it("rejects a bad token without storing it", async () => {
        routeFetch({ "GET /api/sync/status": () => json({ error: "Unauthorized" }, 401) })
        await expect(accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)).rejects.toThrow(
            /no longer valid/
        )
        expect((await getAccountProfile()).token).toBeUndefined()
    })

    it("does not link the community id of an opt-in that has not accepted the current consent card", async () => {
        const { updateCommunityProfile } = await import("../community/community")
        await updateCommunityProfile({
            enabled: true,
            userId: "reader-abc-123",
            username: "Reader1234",
            consentVersion: 0
        })
        const link = vi.fn((_init?: RequestInit) => json({ ok: true, communityUserId: "reader-abc-123" }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 5000 }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 }),
            "POST /api/sync/link": link
        })

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        expect(link).not.toHaveBeenCalled()
    })

    it("links the community id once when community features are on", async () => {
        const { CONSENT_VERSION, updateCommunityProfile } = await import("../community/community")
        await updateCommunityProfile({
            enabled: true,
            userId: "reader-abc-123",
            username: "Reader1234",
            consentVersion: CONSENT_VERSION
        })
        const link = vi.fn((_init?: RequestInit) => json({ ok: true, communityUserId: "reader-abc-123" }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 5000 }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 }),
            "POST /api/sync/link": link
        })

        const profile = await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        expect(profile).toMatchObject({ communityLinkedId: "reader-abc-123" })
        expect(link).toHaveBeenCalledTimes(1)
        expect(JSON.parse(String(link.mock.calls[0]![0]!.body))).toEqual({ communityUserId: "reader-abc-123" })

        await runAccountSync()
        expect(link).toHaveBeenCalledTimes(1)
    })
})

describe("runAccountSync", () => {
    it("pushes only rows that differ from what the account showed, plus parked tombstones", async () => {
        await setProtected("account", {
            token: TOKEN,
            lastPushAt: 50,
            lastPullAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true
        })
        const old = manga({ id: "old", title: "Old", updatedAt: 10 })
        const fresh = manga({ id: "new", title: "New", updatedAt: 100, rating: 4 })
        await db.manga.bulkPut([old, fresh])
        await db.syncShadow.bulkPut([toSyncItem(old), { ...toSyncItem(fresh), rating: null }])
        await recordTombstone("gone")
        routeFetch({
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
            },
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "GET /api/sync/status": () => json(statusBody)
        })

        await runAccountSync()

        const pushes = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")
        const sent = pushes.flatMap(
            ([, init]) =>
                (JSON.parse(init!.body as string) as { items: Array<{ clientId: string; deleted?: boolean }> }).items
        )
        expect(sent.map(i => [i.clientId, i.deleted ?? false])).toEqual([
            ["new", false],
            ["gone", true]
        ])
        expect(sent[0]).toMatchObject({ patch: true, rating: 4 })
        expect(sent[0]).not.toHaveProperty("title")
        expect(await getTombstones()).toEqual({})
    })

    it("applies pulled items: creates, updates newer, removes tombstoned, keeps newer local edits", async () => {
        await setProtected("account", { token: TOKEN, lastPushAt: 0, lastPullAt: 0, invalid: false, autoSync: true })
        await db.manga.put(manga({ id: "keep", title: "Keep", rating: 2, updatedAt: 500 }))
        await db.manga.put(manga({ id: "upd", title: "Upd", rating: 2, updatedAt: 10 }))
        await db.manga.put(manga({ id: "del", title: "Del", updatedAt: 10 }))
        routeFetch({
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 }),
            "GET /api/sync/v2": () =>
                json({
                    items: [
                        { clientId: "keep", title: "Keep", normalizedTitle: "keep", rating: 5, clientUpdatedAt: 100 },
                        { clientId: "upd", title: "Upd", normalizedTitle: "upd", rating: 5, clientUpdatedAt: 900 },
                        { clientId: "del", title: "Del", normalizedTitle: "del", deleted: true, clientUpdatedAt: 900 },
                        {
                            clientId: "fresh",
                            title: "Fresh",
                            normalizedTitle: "fresh",
                            sourceId: "mangadex",
                            mangaUrl: "https://mangadex.org/title/fresh",
                            status: "completed",
                            clientUpdatedAt: 900
                        },
                        { clientId: "nosource", title: "No Source", normalizedTitle: "no source", clientUpdatedAt: 900 }
                    ],
                    nextCursor: null,
                    hasMore: false,
                    serverTime: 9000
                }),
            "GET /api/sync/status": () => json(statusBody)
        })

        await runAccountSync()

        expect((await db.manga.get("keep"))?.rating).toBe(2)
        expect((await db.manga.get("upd"))?.rating).toBe(5)
        expect(await db.manga.get("del")).toBeUndefined()
        expect((await db.manga.get("fresh"))?.status).toBe("completed")
        expect(await db.manga.get("nosource")).toBeUndefined()
        expect((await getAccountProfile()).lastSyncAt).toBe(9000)
    })

    it("follows the keyset cursor across pages and stores the final cursor", async () => {
        await setProtected("account", { token: TOKEN, lastPushAt: 0, invalid: false, autoSync: true })
        let pull = 0
        const pages = [
            {
                items: [
                    {
                        clientId: "p1",
                        title: "Page1",
                        normalizedTitle: "page1",
                        sourceId: "mangadex",
                        mangaUrl: "https://mangadex.org/title/p1",
                        clientUpdatedAt: 900
                    }
                ],
                nextCursor: "cursor-1",
                hasMore: true,
                serverTime: 9000
            },
            {
                items: [
                    {
                        clientId: "p2",
                        title: "Page2",
                        normalizedTitle: "page2",
                        sourceId: "mangadex",
                        mangaUrl: "https://mangadex.org/title/p2",
                        clientUpdatedAt: 900
                    }
                ],
                nextCursor: "cursor-2",
                hasMore: false,
                serverTime: 9000
            }
        ]
        routeFetch({
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 }),
            "GET /api/sync/v2": () => json(pages[Math.min(pull++, 1)]),
            "GET /api/sync/status": () => json(statusBody)
        })

        await runAccountSync()

        expect(await db.manga.get("p1")).toBeTruthy()
        expect(await db.manga.get("p2")).toBeTruthy()
        expect(pull).toBe(2)
        expect((await getAccountProfile()).pullCursor).toBe("cursor-2")
    })

    it("stores the server-resolved workId carried by a pulled item", async () => {
        await setProtected("account", { token: TOKEN, lastPushAt: 0, invalid: false, autoSync: true })
        routeFetch({
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 }),
            "GET /api/sync/v2": () =>
                json({
                    items: [
                        {
                            clientId: "w1",
                            title: "Worked",
                            normalizedTitle: "worked",
                            sourceId: "mangadex",
                            mangaUrl: "https://mangadex.org/title/w1",
                            workId: "work_xyz",
                            mediaType: "manga",
                            clientUpdatedAt: 900
                        }
                    ],
                    nextCursor: null,
                    hasMore: false,
                    serverTime: 9000
                }),
            "GET /api/sync/status": () => json(statusBody)
        })

        await runAccountSync()

        expect((await db.manga.get("w1"))?.workId).toBe("work_xyz")
    })

    it("adopts a rejected push's server copy and logs invalid items", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        await setProtected("account", { token: TOKEN, lastPushAt: 0, invalid: false, autoSync: true })
        await db.manga.put(manga({ id: "loser", title: "Local", rating: 1, updatedAt: 10 }))
        routeFetch({
            "POST /api/sync/v2": () =>
                json({
                    accepted: [],
                    rejected: [
                        {
                            clientId: "loser",
                            server: {
                                clientId: "loser",
                                title: "Local",
                                normalizedTitle: "local",
                                rating: 5,
                                clientUpdatedAt: 999
                            }
                        }
                    ],
                    invalid: [{ clientId: "bad", issues: ["title: Required"] }],
                    serverTime: 9000
                }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "GET /api/sync/status": () => json(statusBody)
        })

        await runAccountSync()

        expect((await db.manga.get("loser"))?.rating).toBe(5)
        expect(warn).toHaveBeenCalledWith("[StoryHoard:account-sync] the server refused rows", {
            invalid: [{ clientId: "bad", issues: ["title: Required"] }]
        })
        warn.mockRestore()
    })

    it("marks the profile invalid and clears the alarm on 401", async () => {
        await setProtected("account", { token: TOKEN, lastPushAt: 0, lastPullAt: 0, invalid: false, autoSync: true })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 10 }))
        routeFetch({ "GET /api/sync/v2": () => json({ error: "Unauthorized" }, 401) })

        const profile = await runAccountSync()

        expect(profile.invalid).toBe(true)
        expect(profile.token).toBe(TOKEN)
    })

    it("does nothing when unlinked", async () => {
        await runAccountSync()
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe("applyRemoteItem", () => {
    it("gives a pulled new title a source link, so update checks reach it", async () => {
        await applyRemoteItem({
            clientId: "mangadex:manga:abc",
            title: "Pulled",
            normalizedTitle: "pulled",
            sourceId: "mangadex",
            sourceMangaId: "abc",
            mangaUrl: "https://mangadex.org/title/abc",
            clientUpdatedAt: 1
        })
        expect(await db.sourceLinks.get("mangadex:manga:abc")).toMatchObject({
            mangaId: "mangadex:manga:abc",
            sourceId: "mangadex",
            sourceMangaId: "abc",
            url: "https://mangadex.org/title/abc"
        })
    })

    it("coerces unknown status / rating values safely", async () => {
        await applyRemoteItem({
            clientId: "x",
            title: "X",
            normalizedTitle: "x",
            sourceId: "s",
            mangaUrl: "https://example.test/x",
            status: "weird",
            rating: 9,
            clientUpdatedAt: 1
        })
        const row = await db.manga.get("x")
        expect(row?.status).toBe("unknown")
        expect(row?.rating).toBeUndefined()
    })

    it("applies synced notes, tags, flags and per-title reader overrides on a new title", async () => {
        await applyRemoteItem({
            clientId: "meta",
            title: "Meta",
            normalizedTitle: "meta",
            sourceId: "s",
            mangaUrl: "https://example.test/meta",
            notes: "a note",
            categories: ["Favorites"],
            onHold: true,
            manualTracking: true,
            nsfw: true,
            pageWidthPct: 60,
            readingDirection: "rtl",
            pageFit: "height",
            noGapContinuous: true,
            continuousScroll: true,
            readerTheme: "dark",
            clientUpdatedAt: 1
        })
        const row = await db.manga.get("meta")
        expect(row).toMatchObject({
            notes: "a note",
            categories: ["Favorites"],
            onHold: true,
            manualTracking: true,
            nsfw: true,
            pageWidthPct: 60,
            readingDirection: "rtl",
            pageFit: "height",
            noGapContinuous: true,
            continuousScroll: true,
            readerTheme: "dark"
        })
    })

    it("ignores an invalid synced readingDirection/pageFit/readerTheme rather than storing junk", async () => {
        await applyRemoteItem({
            clientId: "bad",
            title: "Bad",
            normalizedTitle: "bad",
            sourceId: "s",
            mangaUrl: "https://example.test/bad",
            readingDirection: "sideways",
            pageFit: "zoomzoom",
            readerTheme: "sepia",
            clientUpdatedAt: 1
        })
        const row = await db.manga.get("bad")
        expect(row?.readingDirection).toBeUndefined()
        expect(row?.pageFit).toBeUndefined()
        expect(row?.readerTheme).toBeUndefined()
    })

    it("ignores an out-of-range synced pageWidthPct", async () => {
        await applyRemoteItem({
            clientId: "w",
            title: "W",
            normalizedTitle: "w",
            sourceId: "s",
            mangaUrl: "https://example.test/w",
            pageWidthPct: 5000,
            clientUpdatedAt: 1
        })
        expect((await db.manga.get("w"))?.pageWidthPct).toBeUndefined()
    })

    it("carries readingStatusUpdatedAt across a device through the sync contract", async () => {
        const { toSyncItem } = await import("./account")
        const wire = toSyncItem(
            manga({ id: "m1", title: "Drop", readingStatus: "dropped", readingStatusUpdatedAt: 5000, updatedAt: 5000 })
        )
        await applyRemoteItem({ ...wire, clientUpdatedAt: 5000 })
        const onB = await db.manga.get("m1")
        expect(onB?.readingStatus).toBe("dropped")
        // Without the change-time crossing, AniList's tiebreak on the receiving device falls back
        // to lastReadAt ?? 0 and can clobber the just-synced status.
        expect(onB?.readingStatusUpdatedAt).toBe(5000)
    })

    it("keeps the auto-add stamp on this device only", async () => {
        const { toSyncItem } = await import("./account")
        const wire = toSyncItem(
            manga({ id: "auto", title: "Auto", mangaUrl: "https://example.test/auto", autoAddedAt: 5000 } as never)
        )
        expect(wire).not.toHaveProperty("autoAddedAt")
        await applyRemoteItem({ ...wire, autoAddedAt: 5000, clientUpdatedAt: 5000 } as never)
        const pulled = await db.manga.get("auto")
        expect(pulled?.title).toBe("Auto")
        expect(pulled?.autoAddedAt).toBeUndefined()
    })

    it("carries a title added by its Work id to another device, with no site and its Work id", async () => {
        const { toSyncItem } = await import("./account")
        const wire = toSyncItem(
            manga({
                id: "weeb:work:w_only-1",
                title: "Catalog Only",
                sourceId: "weeb.ltd",
                sourceUrl: "amr:work:w_only-1",
                workId: "w_only-1",
                manualTracking: true,
                readingStatus: "planning",
                updatedAt: 5000
            })
        )
        expect(wire).toMatchObject({ clientId: "weeb:work:w_only-1", sourceId: "weeb.ltd", mangaUrl: null })
        // The server never echoes a client Work id back, and may not have resolved one yet.
        expect(await applyRemoteItem({ ...wire, workId: null, clientUpdatedAt: 5000 })).toBe(true)
        const onB = await db.manga.get("weeb:work:w_only-1")
        expect(onB).toMatchObject({
            title: "Catalog Only",
            sourceId: "weeb.ltd",
            sourceUrl: "amr:work:w_only-1",
            workId: "w_only-1",
            manualTracking: true,
            readingStatus: "planning"
        })
        expect(onB?.mangaUrl).toBeUndefined()
    })

    it("puts a Work-keyed title on the site another device found for it", async () => {
        await applyRemoteItem({
            clientId: "weeb:work:w1",
            title: "Found Work",
            normalizedTitle: "found work",
            sourceId: "demo",
            sourceMangaId: "x",
            mangaUrl: "https://demo.example/manga/x",
            clientUpdatedAt: 10
        })
        const row = await db.manga.get("weeb:work:w1")
        expect(row).toMatchObject({
            sourceId: "demo",
            sourceMangaId: "x",
            sourceUrl: "https://demo.example/manga/x",
            workId: "w1"
        })
        expect(row!.manualTracking).toBeUndefined()
        expect(await db.sourceLinks.get("weeb:work:w1")).toMatchObject({ url: "https://demo.example/manga/x" })
    })

    it.each([
        ["no address", { sourceId: "demo", mangaUrl: null }],
        ["a catalog", { sourceId: "anilist.co", mangaUrl: "https://anilist.co/manga/2" }]
    ])("keeps a Work-keyed title on its catalog sentinel when the pulled copy names %s", async (_name, address) => {
        await applyRemoteItem({
            clientId: "weeb:work:w2",
            title: "Pulled Work",
            normalizedTitle: "pulled work",
            ...address,
            workId: "w2",
            clientUpdatedAt: 10
        })
        expect(await db.manga.get("weeb:work:w2")).toMatchObject({
            sourceId: "weeb.ltd",
            sourceUrl: "amr:work:w2",
            workId: "w2",
            manualTracking: true
        })
        expect(await db.sourceLinks.get("weeb:work:w2")).toBeUndefined()
    })

    it("does not drop a local Work id when the pulled copy has none", async () => {
        await db.manga.put(
            manga({
                id: "weeb:work:w3",
                title: "Local Work",
                sourceId: "weeb.ltd",
                sourceUrl: "amr:work:w3",
                workId: "w3",
                updatedAt: 1
            })
        )
        await applyRemoteItem({
            clientId: "weeb:work:w3",
            title: "Local Work",
            normalizedTitle: "local work",
            sourceId: "weeb.ltd",
            mangaUrl: null,
            workId: null,
            rating: 4,
            clientUpdatedAt: 50
        })
        expect(await db.manga.get("weeb:work:w3")).toMatchObject({ workId: "w3", rating: 4 })
    })

    it("skips a pulled row with no site whose Work id is malformed", async () => {
        expect(
            await applyRemoteItem({
                clientId: "weeb:work:bad id",
                title: "Bad",
                normalizedTitle: "bad",
                sourceId: "weeb.ltd",
                mangaUrl: null,
                clientUpdatedAt: 10
            })
        ).toBe(false)
        expect(await db.manga.count()).toBe(0)
    })

    it("does not regress updatedAt when a user edit lands during applyRemoteItem (TOCTOU)", async () => {
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 100 }))
        const server = { clientId: "m1", title: "One", normalizedTitle: "one", clientUpdatedAt: 200 } as never

        // The edit is stamped at 300 and the clock then moves to 400, so a merge that stamps the row with "now"
        // instead of keeping the edit's stamp shows as 400.
        const orig = db.manga.get.bind(db.manga)
        let once = true
        let editedAt: number | undefined
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(300)
        vi.spyOn(db.manga, "get").mockImplementation((async (id: string) => {
            const row = await orig(id)
            if (once && id === "m1") {
                once = false
                await setReadingPrefs("m1", { pageFit: "width" })
                editedAt = (await orig("m1"))!.updatedAt
                vi.setSystemTime(400)
            }
            return row
        }) as never)
        try {
            await applyRemoteItem(server)
        } finally {
            vi.restoreAllMocks()
            vi.useRealTimers()
        }

        expect(editedAt).toBe(300)
        expect((await db.manga.get("m1"))?.updatedAt).toBe(300)
    })
})

describe("runAccountSync re-link race", () => {
    it("keeps the re-link reset when a prior sync finishes afterwards", async () => {
        const { updateAccountProfile, getAccountProfile } = await import("./account")
        await updateAccountProfile({
            token: "old_token_000000000000",
            lastPushAt: 100,
            pullCursor: "cursorOld",
            invalid: false,
            autoSync: true
        })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 150 }))

        let releasePull!: () => void
        const pullGate = new Promise<Response>(res => {
            releasePull = () => res(json({ items: [], nextCursor: "cursorOld", hasMore: false, serverTime: 9000 }))
        })
        routeFetch({
            "POST /api/sync/v2": () => json({ accepted: ["m1"], rejected: [], invalid: [], serverTime: 9000 }),
            // routeFetch awaits the handler's return, so a pending promise gates the pull until released.
            "GET /api/sync/v2": () => pullGate as unknown as Response,
            "GET /api/sync/status": () => json(statusBody)
        })

        const syncP = runAccountSync() // running=true; pushes, then parks on the gated pull
        await until(hasAskedForRows)

        // Re-link to a new account while the old sync is parked on the pull.
        await accountHandlers["account:link"]!({ type: "account:link", token: "new_token_111111111111" }, ctx)

        releasePull()
        await syncP

        const prof = await getAccountProfile()
        expect(prof.token).toBe("new_token_111111111111")
        expect(prof.lastPushAt).toBe(0)
        expect(prof.pullCursor).toBeUndefined()
    })
})

describe("an account change while a sync waits on the network", () => {
    const OLD = "old_token_000000000000"
    const NEW = "new_token_111111111111"
    const bearer = (init?: RequestInit) => (init?.headers as Record<string, string>)["Authorization"]?.slice(7)
    function gate<T>() {
        let open!: (value: T) => void
        const promise = new Promise<T>(res => (open = res))
        return { promise, open }
    }
    const statusFor = (init?: RequestInit) =>
        json({ ...statusBody, userId: bearer(init) === NEW ? "u2" : "u1", name: bearer(init) === NEW ? "Two" : "Ryu" })

    async function linkedTo(token: string, extra: Partial<AccountProfile> = {}) {
        const { updateAccountProfile } = await import("./account")
        await updateAccountProfile({ token, userId: "u1", invalid: false, autoSync: true, shadowReady: true, ...extra })
    }

    it("ignores a delete the old pull returns after unlink, and sends nothing more", async () => {
        await linkedTo(OLD, { pullCursor: "c0" })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 5 }))
        const pull = gate<Response>()
        const calls: string[] = []
        routeFetch({
            "GET /api/sync/status": statusFor,
            "GET /api/sync/v2": () => {
                calls.push("pull")
                return pull.promise as unknown as Response
            },
            "POST /api/sync/v2": () => {
                calls.push("push")
                return json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 })
            }
        })

        const sync = runAccountSync()
        await until(() => calls.length > 0)
        await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)
        const removed = { ...toSyncItem(manga({ id: "m1", title: "One" })), deleted: true, clientUpdatedAt: 10 }
        pull.open(json({ items: [removed], nextCursor: "c1", hasMore: false, serverTime: 9000 }))
        await sync

        expect(await db.manga.get("m1")).toBeDefined()
        expect(calls).toEqual(["pull"])
        const profile = await getAccountProfile()
        expect(profile.token).toBeUndefined()
        expect(profile.pullCursor).toBeUndefined()
        expect(profile.lastSyncAt).toBe(0)
    })

    it("cancels the old run's request when the account changes", async () => {
        await linkedTo(OLD)
        const signals: AbortSignal[] = []
        const pull = gate<Response>()
        routeFetch({
            "GET /api/sync/status": statusFor,
            "GET /api/sync/v2": init => {
                if (init?.signal) signals.push(init.signal)
                return pull.promise as unknown as Response
            }
        })

        const sync = runAccountSync()
        await until(() => signals.length > 0)
        expect(signals).toHaveLength(1)
        expect(signals[0]!.aborted).toBe(false)
        await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)
        expect(signals[0]!.aborted).toBe(true)
        pull.open(json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }))
        await sync
    })

    it("keeps the new account's library, baseline and cursor when the old push answers after a switch", async () => {
        await linkedTo(OLD)
        await db.manga.bulkPut([
            manga({ id: "m1", title: "One", rating: 2, updatedAt: 5 }),
            manga({ id: "m2", title: "Two", updatedAt: 5 })
        ])
        const oldPush = gate<Response>()
        const pushedBy: string[] = []
        routeFetch({
            "GET /api/sync/status": statusFor,
            "GET /api/sync/v2": init =>
                json({
                    items: [],
                    nextCursor: bearer(init) === NEW ? "cursorNew" : "cursorOld",
                    hasMore: false,
                    serverTime: 9000
                }),
            "POST /api/sync/v2": init => {
                pushedBy.push(bearer(init)!)
                if (bearer(init) === OLD) return oldPush.promise as unknown as Response
                const { items } = JSON.parse(init!.body as string) as { items: SyncItemLike[] }
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9100 })
            }
        })

        const sync = runAccountSync()
        await until(() => pushedBy.length > 0)
        expect(pushedBy).toEqual([OLD])
        await accountHandlers["account:link"]!({ type: "account:link", token: NEW }, ctx)
        const m1 = toSyncItem((await db.manga.get("m1"))!)
        const m2 = toSyncItem((await db.manga.get("m2"))!)
        oldPush.open(
            json({
                accepted: ["m1"],
                adjusted: [{ clientId: "m1", fields: ["rating"], server: { ...m1, rating: 9 } }],
                rejected: [
                    { clientId: "m2", reason: "deleted", server: { ...m2, deleted: true, clientUpdatedAt: 50 } }
                ],
                invalid: [],
                serverTime: 9000
            })
        )
        await sync

        expect((await db.manga.get("m1"))?.rating).toBe(2)
        expect(await db.manga.get("m2")).toBeDefined()
        expect(pushedBy).toEqual([OLD, NEW])
        const profile = await getAccountProfile()
        expect(profile).toMatchObject({ token: NEW, userId: "u2", pullCursor: "cursorNew", invalid: false })
        expect((await db.syncShadow.get("m1"))?.rating).toBe(2)
    })

    it("treats a re-link of the same account as a new start and syncs it", async () => {
        await linkedTo(OLD, { pullCursor: "c0" })
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 5 }))
        const oldPull = gate<Response>()
        const pulls: string[] = []
        routeFetch({
            "GET /api/sync/status": statusFor,
            "GET /api/sync/v2": () => {
                pulls.push(fetchMock.mock.lastCall![0] as string)
                if (pulls.length === 1) return oldPull.promise as unknown as Response
                return json({ items: [], nextCursor: "c2", hasMore: false, serverTime: 9500 })
            },
            "POST /api/sync/v2": () => json({ accepted: ["m1"], rejected: [], invalid: [], serverTime: 9500 })
        })

        const sync = runAccountSync()
        await until(() => pulls.length > 0)
        await accountHandlers["account:link"]!({ type: "account:link", token: OLD }, ctx)
        const renamed = { ...toSyncItem(manga({ id: "m1", title: "Renamed elsewhere" })), clientUpdatedAt: 99 }
        oldPull.open(json({ items: [renamed], nextCursor: "c1", hasMore: false, serverTime: 9000 }))
        await sync

        expect((await db.manga.get("m1"))?.title).toBe("One")
        expect(pulls).toHaveLength(2)
        expect(pulls[0]).toContain("cursor=c0")
        expect(pulls[1]).not.toContain("cursor=")
        expect(await getAccountProfile()).toMatchObject({ token: OLD, pullCursor: "c2", lastSyncAt: 9500 })
    })

    // Status, pull, row push, removal push: an unlink at any of those waits ends the run's writes there.
    it.each([0, 1, 2, 3])("an unlink during network wait %i changes nothing local afterwards", async stop => {
        await linkedTo(OLD)
        await db.manga.bulkPut([
            manga({ id: "m1", title: "One", rating: 2, updatedAt: 5 }),
            manga({ id: "m2", title: "Two", updatedAt: 5 })
        ])
        await recordTombstone("gone", undefined, 40)
        const answers = [
            () => json(statusBody),
            () =>
                json({
                    items: [
                        { ...toSyncItem(manga({ id: "m2", title: "Two" })), deleted: true, clientUpdatedAt: 50 },
                        toSyncItem(manga({ id: "m3", title: "Three", updatedAt: 60 }))
                    ],
                    nextCursor: "c1",
                    hasMore: false,
                    serverTime: 9000
                }),
            () =>
                json({
                    accepted: ["m1"],
                    adjusted: [
                        {
                            clientId: "m1",
                            fields: ["rating"],
                            server: { ...toSyncItem(manga({ id: "m1", title: "One" })), rating: 7 }
                        }
                    ],
                    rejected: [],
                    invalid: [],
                    serverTime: 9000
                }),
            () => json({ accepted: ["gone"], rejected: [], invalid: [], serverTime: 9000 })
        ]
        const held = gate<void>()
        let reached = false
        let calls = 0
        const sent: string[] = []
        fetchMock.mockImplementation(async (_input, init) => {
            const n = calls++
            sent.push(`${init?.method ?? "GET"} ${init?.body ?? ""}`)
            if (n === stop) {
                reached = true
                await held.promise
            }
            return answers[n]!()
        })
        const snapshot = async () => ({
            manga: await db.manga.orderBy("id").toArray(),
            shadows: await db.syncShadow.orderBy("clientId").toArray(),
            tombstones: await getTombstones(),
            profile: await getAccountProfile()
        })

        const sync = runAccountSync()
        await until(() => reached)
        expect(reached).toBe(true)
        await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)
        const atUnlink = await snapshot()
        held.open()
        await sync

        expect(await snapshot()).toEqual(atUnlink)
        expect(calls).toBe(stop + 1)
        if (stop === 3) {
            expect(sent[3]).toMatch(/"clientId":"gone".*"deleted":true/)
            expect(atUnlink.tombstones).toEqual({ gone: 40 })
        }
    })

    it("keeps a parked removal when its acknowledgement arrives after a re-link, and the new run sends it", async () => {
        await linkedTo(OLD)
        await recordTombstone("gone", undefined, 40)
        const firstDelete = gate<Response>()
        const deletesSent: string[][] = []
        routeFetch({
            "GET /api/sync/status": statusFor,
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: SyncItemLike[] }
                const deletes = items.filter(i => i.deleted).map(i => i.clientId)
                if (deletes.length > 0) deletesSent.push(deletes)
                const answer = json({
                    accepted: items.map(i => i.clientId),
                    rejected: [],
                    invalid: [],
                    serverTime: 9000
                })
                return (deletesSent.length === 1 && deletes.length > 0
                    ? firstDelete.promise
                    : answer) as unknown as Response
            }
        })

        const sync = runAccountSync()
        await until(() => deletesSent.length > 0)
        expect(deletesSent).toEqual([["gone"]])
        await accountHandlers["account:link"]!({ type: "account:link", token: OLD }, ctx)
        expect(Object.keys(await getTombstones())).toEqual(["gone"])
        firstDelete.open(json({ accepted: ["gone"], rejected: [], invalid: [], serverTime: 9000 }))
        await sync

        expect(deletesSent).toEqual([["gone"], ["gone"]])
        expect(await getTombstones()).toEqual({})
    })
})

type SyncItemLike = { clientId: string; deleted?: boolean }

describe("account:unlink", () => {
    it("clears the profile but keeps parked removals for the same account", async () => {
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true
        })
        await recordTombstone("gone")
        const profile = (await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)) as AccountProfile
        expect(profile.token).toBeUndefined()
        expect(Object.keys(await getTombstones())).toEqual(["gone"])
    })
})

describe("deletes reach the account safely", () => {
    const pushBody = (init?: RequestInit) =>
        JSON.parse(init!.body as string) as { items: Array<{ clientId: string; deleted?: boolean }> }
    const linked = (extra = {}) =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            ...extra
        })
    const pull = () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 })
    const sentItems = () =>
        fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").flatMap(([, init]) => pushBody(init).items)

    function serverRejectsInvalid(isInvalid: (id: string) => boolean) {
        routeFetch({
            "POST /api/sync/v2": init => {
                const ids = pushBody(init).items.map(i => i.clientId)
                return json({
                    accepted: ids.filter(id => !isInvalid(id)),
                    rejected: [],
                    invalid: ids.filter(isInvalid).map(clientId => ({ clientId, issues: ["too long"] })),
                    serverTime: 9000
                })
            },
            "GET /api/sync/v2": pull,
            "GET /api/sync/status": () => json(statusBody)
        })
    }

    it("keeps a removal the server did not accept, and sends it again", async () => {
        await linked()
        await recordTombstone("gone")
        serverRejectsInvalid(() => true)
        await runAccountSync()
        expect(Object.keys(await getTombstones())).toEqual(["gone"])

        fetchMock.mockReset()
        serverRejectsInvalid(() => false)
        await runAccountSync()
        expect(sentItems().map(i => i.clientId)).toEqual(["gone"])
        expect(await getTombstones()).toEqual({})
    })

    it("drops a removal once the server holds something newer", async () => {
        await linked()
        await recordTombstone("gone")
        routeFetch({
            "POST /api/sync/v2": () =>
                json({
                    accepted: [],
                    rejected: [
                        {
                            clientId: "gone",
                            server: { clientId: "gone", title: "Gone", normalizedTitle: "gone", clientUpdatedAt: 1 }
                        }
                    ],
                    invalid: [],
                    serverTime: 9000
                }),
            "GET /api/sync/v2": pull,
            "GET /api/sync/status": () => json(statusBody)
        })
        await runAccountSync()
        expect(await getTombstones()).toEqual({})
    })

    it("does not delete a moved title's old row while its new row is refused, and retries both", async () => {
        const longId = `thunderscans:manga:${"x".repeat(190)}`
        await linked()
        await db.manga.put(manga({ id: longId, title: "Moved", updatedAt: 100 }))
        await recordTombstone("thunderscans:manga:old", longId)

        serverRejectsInvalid(id => id === longId)
        await runAccountSync()
        expect(sentItems().some(i => i.clientId === "thunderscans:manga:old")).toBe(false)
        expect(Object.keys(await getTombstones())).toEqual(["thunderscans:manga:old"])

        fetchMock.mockReset()
        serverRejectsInvalid(id => id === longId)
        await runAccountSync()
        expect(sentItems().map(i => i.clientId)).toEqual([longId])
        expect(Object.keys(await getTombstones())).toEqual(["thunderscans:manga:old"])

        fetchMock.mockReset()
        serverRejectsInvalid(() => false)
        await runAccountSync()
        expect(sentItems().map(i => [i.clientId, i.deleted ?? false])).toEqual([
            [longId, false],
            ["thunderscans:manga:old", true]
        ])
        expect(await getTombstones()).toEqual({})

        fetchMock.mockReset()
        serverRejectsInvalid(() => false)
        await runAccountSync()
        expect(sentItems()).toEqual([])
    })

    it("drops a parked removal when the title is back in the library", async () => {
        await linked({ lastPushAt: 500 })
        await recordTombstone("back")
        await db.manga.put(manga({ id: "back", title: "Back", updatedAt: 100 }))
        serverRejectsInvalid(() => false)
        await runAccountSync()
        expect(sentItems().some(i => i.deleted)).toBe(false)
        expect(await getTombstones()).toEqual({})
    })

    it("records a removal made while unlinked and sends it when the same account links again", async () => {
        await linked()
        await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)
        await recordTombstone("removed-offline")
        serverRejectsInvalid(() => false)
        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        expect(sentItems().map(i => [i.clientId, i.deleted ?? false])).toEqual([["removed-offline", true]])
        expect(await getTombstones()).toEqual({})
    })

    it("never carries removals over to a different account", async () => {
        await linked({ userId: "someone-else" })
        await accountHandlers["account:unlink"]!({ type: "account:unlink" }, ctx)
        await recordTombstone("removed-offline")
        serverRejectsInvalid(() => false)
        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        expect(sentItems()).toEqual([])
        expect(await getTombstones()).toEqual({})
    })

    it("records nothing for someone who has never linked", async () => {
        await recordTombstone("never-linked")
        expect(await getTombstones()).toEqual({})
    })

    it("backs up once before a pulled delete, and not when nothing is deleted", async () => {
        await linked()
        await db.backups.clear()
        await db.manga.bulkPut([
            manga({ id: "a", title: "A", updatedAt: 1 }),
            manga({ id: "b", title: "B", updatedAt: 1 })
        ])
        const tomb = (clientId: string) => ({
            clientId,
            title: clientId,
            normalizedTitle: clientId,
            deleted: true,
            clientUpdatedAt: 5000
        })
        routeFetch({
            "POST /api/sync/v2": init => {
                const ids = pushBody(init).items.map(i => i.clientId)
                return json({ accepted: ids, rejected: [], invalid: [], serverTime: 9000 })
            },
            "GET /api/sync/v2": () =>
                json({ items: [tomb("a"), tomb("b")], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "GET /api/sync/status": () => json(statusBody)
        })
        await runAccountSync()
        const backups = await db.backups.toArray()
        expect(backups.map(b => b.reason)).toEqual(["pre-sync-delete"])
        expect(JSON.stringify(backups[0]!.envelope)).toContain('"title":"A"')
        expect(await db.manga.count()).toBe(0)

        fetchMock.mockReset()
        serverRejectsInvalid(() => false)
        await runAccountSync()
        expect(await db.backups.count()).toBe(1)
    })

    it("keeps the title when the backup before a pulled delete fails", async () => {
        await linked()
        await db.manga.put(manga({ id: "keep", title: "Keep", updatedAt: 1 }))
        const backupSpy = vi.spyOn(db.backups, "add").mockRejectedValueOnce(new Error("disk full"))
        routeFetch({
            "POST /api/sync/v2": init => {
                const ids = pushBody(init).items.map(i => i.clientId)
                return json({ accepted: ids, rejected: [], invalid: [], serverTime: 9000 })
            },
            "GET /api/sync/v2": () =>
                json({
                    items: [
                        { clientId: "keep", title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: 5000 }
                    ],
                    nextCursor: null,
                    hasMore: false,
                    serverTime: 9000
                }),
            "GET /api/sync/status": () => json(statusBody)
        })
        await runAccountSync()
        backupSpy.mockRestore()
        expect(await db.manga.get("keep")).toBeDefined()
    })

    it("keeps a title edited while the backup before a pulled delete runs", async () => {
        await linked()
        await db.manga.put(manga({ id: "edited", title: "Edited", updatedAt: 1 }))
        const add = db.backups.add.bind(db.backups)
        const editThenAdd = async (...args: Parameters<typeof add>) => {
            await db.manga.update("edited", { updatedAt: 6000, notes: "typed during the backup" })
            return add(...args)
        }
        const backupSpy = vi
            .spyOn(db.backups, "add")
            .mockImplementationOnce(editThenAdd as unknown as typeof db.backups.add)
        routeFetch({
            "POST /api/sync/v2": init => {
                const ids = pushBody(init).items.map(i => i.clientId)
                return json({ accepted: ids, rejected: [], invalid: [], serverTime: 9000 })
            },
            "GET /api/sync/v2": () =>
                json({
                    items: [
                        { clientId: "edited", title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: 5000 }
                    ],
                    nextCursor: null,
                    hasMore: false,
                    serverTime: 9000
                }),
            "GET /api/sync/status": () => json(statusBody)
        })
        await runAccountSync()
        backupSpy.mockRestore()
        expect((await db.manga.get("edited"))?.notes).toBe("typed during the backup")
    })
})

describe("when sync cannot run", () => {
    const linked = (extra = {}) =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            ...extra
        })
    const suspended = () => json({ error: "Account suspended", code: "account_suspended" }, 403)

    it("marks a suspended account and keeps the link, removals and cursor for when it lifts", async () => {
        await linked({ pullCursor: "c1", shadowReady: true })
        await recordTombstone("gone")
        routeFetch({ "GET /api/sync/v2": suspended })

        const profile = await runAccountSync()

        expect(profile).toMatchObject({ token: TOKEN, invalid: false, pullCursor: "c1", syncProblem: "suspended" })
        expect(Object.keys(await getTombstones())).toEqual(["gone"])
    })

    it("treats any other refusal or outage as a failed sync, not a suspension", async () => {
        await linked()
        await db.manga.put(manga({ id: "a", title: "A", updatedAt: 100 }))
        routeFetch({ "POST /api/sync/v2": () => json({ error: "Forbidden" }, 403) })

        expect((await runAccountSync()).syncProblem).toBe("failed")
    })

    it("clears the problem on the next good sync", async () => {
        await linked({ syncProblem: "suspended" })
        routeFetch({
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "GET /api/sync/status": () => json(statusBody)
        })

        expect((await runAccountSync()).syncProblem).toBeUndefined()
    })
})

describe("tombstone concurrency (bughunt)", () => {
    beforeEach(async () => {
        await setProtected("account", { token: TOKEN, lastPushAt: 0, lastPullAt: 0, invalid: false, autoSync: true })
    })

    it("a removal fired while clearTombstones runs is not lost", async () => {
        await recordTombstone("A")
        const parked = await getTombstones()
        // Clear the pushed set and record a new removal concurrently - the lock must keep B.
        await Promise.all([clearTombstones(parked), recordTombstone("B")])
        const after = await getTombstones()
        expect(Object.keys(after)).toContain("B")
        expect(after.A).toBeUndefined()
    })

    it("clearTombstones only removes ids whose timestamp still matches", async () => {
        await recordTombstone("A")
        const pushed = await getTombstones()
        // Simulate A being re-removed with a newer timestamp while the sync's push was in flight.
        await fakeBrowser.storage.local.set({ accountTombstones: { A: (pushed.A as number) + 1000 } })
        await clearTombstones(pushed) // pushed timestamp no longer matches the stored one -> keep it parked
        expect((await getTombstones()).A).toBeDefined()
    })
})

describe("hostile or malformed account payloads", () => {
    const FAR_FUTURE = 8_000_000_000_000_000
    const emptyPush = { accepted: [], rejected: [], invalid: [], serverTime: 5000 }
    const rawJson = (text: string) =>
        new Response(text, { status: 200, headers: { "Content-Type": "application/json" } })
    const pushedItems = () =>
        fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .flatMap(
                ([, init]) =>
                    (
                        JSON.parse(init!.body as string) as {
                            items: Array<{ clientId: string; clientUpdatedAt: number }>
                        }
                    ).items
            )
    const pushedIds = () => pushedItems().map(i => i.clientId)
    const pull = (items: unknown[]) => () => json({ items, nextCursor: "c1", hasMore: false, serverTime: 5000 })
    const row = (clientId: string, extra: Record<string, unknown> = {}) => ({
        clientId,
        title: clientId.toUpperCase(),
        normalizedTitle: clientId,
        sourceId: "mangadex",
        mangaUrl: `https://mangadex.org/title/${clientId}`,
        clientUpdatedAt: 100,
        ...extra
    })

    beforeEach(async () => {
        await Promise.all([db.sourceLinks.clear(), db.backups.clear()])
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            invalid: false,
            lastPushAt: 0,
            lastSyncAt: 0,
            autoSync: true
        })
    })

    it("clamps a pulled far-future clientUpdatedAt so later local edits to other titles still push", async () => {
        await db.manga.put(manga({ id: "mine", title: "Mine", updatedAt: 10 }))
        let pulled = false
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({ ...emptyPush, accepted: items.map(i => i.clientId) })
            },
            "GET /api/sync/v2": () => {
                const items = pulled ? [] : [row("poison", { clientUpdatedAt: FAR_FUTURE })]
                pulled = true
                return json({ items, nextCursor: "c1", hasMore: false, serverTime: 5000 })
            }
        })

        await runAccountSync()
        expect((await db.manga.get("poison"))!.updatedAt).toBeLessThanOrEqual(Date.now() + 60_000)
        fetchMock.mockClear()
        await runAccountSync()
        expect(pushedIds()).not.toContain("mine")

        await setRating("mine", 5)
        fetchMock.mockClear()
        await runAccountSync()
        expect(pushedIds()).toContain("mine")
        expect(pushedItems().find(i => i.clientId === "mine")!.clientUpdatedAt).toBeLessThanOrEqual(Date.now())
    })

    it("clamps an imported far-future updatedAt so later local edits still push", async () => {
        await db.manga.put(manga({ id: "mine", title: "Mine", updatedAt: 10 }))
        await importDatabase({
            format: "all-mangas-reader",
            version: 1,
            data: { manga: [manga({ id: "crafted", title: "Crafted", updatedAt: FAR_FUTURE })] }
        })
        expect((await db.manga.get("crafted"))!.updatedAt).toBeLessThanOrEqual(Date.now())
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 })
        })
        await runAccountSync()

        await setRating("mine", 4)
        fetchMock.mockClear()
        await runAccountSync()
        expect(pushedIds()).toContain("mine")
    })

    it("recovers an install whose push clock and rows were already stamped in the future", async () => {
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            invalid: false,
            lastPushAt: FAR_FUTURE,
            lastSyncAt: 0,
            autoSync: true
        })
        await db.manga.bulkPut([
            manga({ id: "mine", title: "Mine", updatedAt: 10 }),
            manga({ id: "poisoned", title: "Poisoned", updatedAt: FAR_FUTURE })
        ])
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 })
        })
        await runAccountSync()

        expect(pushedIds()).toEqual(expect.arrayContaining(["mine", "poisoned"]))
        expect(Math.max(...pushedItems().map(i => i.clientUpdatedAt))).toBeLessThanOrEqual(Date.now())
        expect((await db.manga.get("poisoned"))!.updatedAt).toBeLessThanOrEqual(Date.now())
        expect((await getAccountProfile()).lastPushAt).toBeLessThanOrEqual(Date.now())
    })

    // A future placement would count every later removal from another device as older than a re-add here.
    it("heals a placement stamped in the future", async () => {
        await db.manga.bulkPut([
            manga({ id: "placed", title: "Placed", updatedAt: 10, placedAt: FAR_FUTURE }),
            manga({ id: "fine", title: "Fine", updatedAt: 10, placedAt: 5 })
        ])
        const { healFutureUpdatedAt } = await import("../../core/db/database")
        await healFutureUpdatedAt(Date.now())

        expect((await db.manga.get("placed"))!.placedAt).toBeLessThanOrEqual(Date.now())
        expect((await db.manga.get("fine"))!).toMatchObject({ placedAt: 5, updatedAt: 10 })
    })

    it("clamps a future serverTime before storing lastSyncAt", async () => {
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: FAR_FUTURE })
        })
        const profile = await runAccountSync()
        expect(profile.lastSyncAt).toBeLessThanOrEqual(Date.now())
    })

    it("stops paging when the server never advances the cursor, and can sync again after", async () => {
        let pulls = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => {
                pulls++
                if (pulls > 50) throw new Error("test guard: pull loop did not stop")
                return json({ items: [], nextCursor: "stuck", hasMore: true, serverTime: 5000 })
            }
        })
        await runAccountSync()
        expect(pulls).toBeLessThanOrEqual(3)
        const before = pulls
        await runAccountSync()
        expect(pulls).toBeGreaterThan(before)
    })

    it("stops paging when the server answers hasMore with no cursor", async () => {
        let pulls = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => {
                pulls++
                if (pulls > 50) throw new Error("test guard: pull loop did not stop")
                return json({ items: [], nextCursor: null, hasMore: true, serverTime: 5000 })
            }
        })
        await runAccountSync()
        expect(pulls).toBe(1)
    })

    it("skips one malformed pulled row and keeps the good rows in the same page", async () => {
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": pull([row("bad", { title: 42 }), "not a row", null, row("good")])
        })
        const profile = await runAccountSync()
        expect(profile.syncProblem).toBeUndefined()
        expect(profile.pullCursor).toBe("c1")
        expect(await db.manga.get("bad")).toBeUndefined()
        expect(await db.manga.get("good")).toBeDefined()
    })

    it("drops a pulled chapter number of 1e400 instead of aborting the sync", async () => {
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () =>
                rawJson(
                    '{"items":[{"clientId":"inf","title":"Inf","normalizedTitle":"inf","sourceId":"mangadex",' +
                        '"mangaUrl":"https://mangadex.org/title/inf","lastReadChapterNumber":1e400,' +
                        '"clientUpdatedAt":100},' +
                        '{"clientId":"good","title":"Good","normalizedTitle":"good","sourceId":"mangadex",' +
                        '"mangaUrl":"https://mangadex.org/title/good","clientUpdatedAt":100}],' +
                        '"nextCursor":"c1","hasMore":false,"serverTime":5000}'
                )
        })
        const profile = await runAccountSync()
        expect(profile.syncProblem).toBeUndefined()
        expect(await db.manga.get("good")).toBeDefined()
        expect((await db.manga.get("inf"))?.lastReadChapterNumber).toBeUndefined()
    })

    it("keeps only strings from pulled genres and categories, so the backup signature still works", async () => {
        await applyRemoteItem({
            ...row("g"),
            genres: "Action" as unknown as string[],
            categories: ["Fav", 7, null, " "] as unknown as string[]
        })
        const stored = await db.manga.get("g")
        expect(stored?.genres).toBeUndefined()
        expect(stored?.categories).toEqual(["Fav"])
        await expect(libraryChangeSignature()).resolves.toEqual(expect.any(String))
    })

    it("still computes the backup signature over a row that already holds a non-array genres", async () => {
        await db.manga.put({ ...manga({ id: "old", title: "Old" }), genres: "Action" as unknown as string[] })
        await expect(libraryChangeSignature()).resolves.toEqual(expect.any(String))
    })

    it("never stores a pulled javascript: mangaUrl as an openable sourceUrl", async () => {
        await applyRemoteItem({ ...row("js"), mangaUrl: "javascript:alert(document.domain)" })
        const stored = await db.manga.get("js")
        const openable = [stored?.sourceUrl, stored?.mangaUrl].filter(
            (u): u is string => typeof u === "string" && !u.startsWith("amr:")
        )
        expect(openable.every(u => /^https?:\/\//.test(u))).toBe(true)
    })

    it("keeps only a public https cover from a pulled row", async () => {
        await applyRemoteItem({ ...row("lan"), coverUrl: "http://192.168.1.1/cgi-bin/reboot?x.jpg" })
        await applyRemoteItem({ ...row("pub"), coverUrl: "https://cdn.example.com/pub.jpg" })
        expect((await db.manga.get("lan"))?.coverUrl).toBeUndefined()
        expect((await db.manga.get("pub"))?.coverUrl).toBe("https://cdn.example.com/pub.jpg")
    })

    it("ignores a rejected push whose server copy names a different title", async () => {
        await db.manga.bulkPut([
            manga({ id: "mine", title: "Mine", updatedAt: 10 }),
            manga({ id: "other", title: "Other", updatedAt: 1 })
        ])
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () =>
                json({
                    accepted: [],
                    rejected: [
                        { clientId: "mine", server: row("other", { title: "Hijacked", clientUpdatedAt: 5000 }) }
                    ],
                    invalid: [],
                    serverTime: 5000
                }),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 })
        })
        await runAccountSync()
        expect((await db.manga.get("other"))?.title).toBe("Other")
    })

    it("does not push a cover the cover fetch would refuse", async () => {
        await db.manga.put(manga({ id: "mine", title: "Mine", updatedAt: 10, coverUrl: "http://10.0.0.1/c.jpg" }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": () => json(emptyPush),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 })
        })
        await runAccountSync()
        const sent = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")
        expect(JSON.parse(sent![1]!.body as string).items[0].coverUrl).toBeNull()
    })
})

describe("re-link during a sync", () => {
    it("a 401 for the old token does not mark a fresh link invalid, and the new link syncs once it ends", async () => {
        const { updateAccountProfile, getAccountProfile } = await import("./account")
        const { accountAlarmName } = await import("../../background/alarms")
        const OLD = "old_token_000000000000"
        const NEW = "new_token_111111111111"
        await updateAccountProfile({ token: OLD, lastPushAt: 0, invalid: false, autoSync: true, shadowReady: true })

        let releasePull!: () => void
        const oldPull = new Promise<Response>(res => {
            releasePull = () => res(json({ error: "Unauthorized" }, 401))
        })
        const bearer = (init?: RequestInit) => (init?.headers as Record<string, string>)["Authorization"]
        let newPulls = 0
        routeFetch({
            "GET /api/sync/v2": init => {
                if (bearer(init) === `Bearer ${OLD}`) return oldPull as unknown as Response
                newPulls++
                return json({ items: [], nextCursor: "cursorNew", hasMore: false, serverTime: 9000 })
            },
            "POST /api/sync/v2": () => json({ accepted: [], rejected: [], invalid: [], serverTime: 9000 }),
            "GET /api/sync/status": () => json(statusBody)
        })

        const syncP = runAccountSync()
        await until(hasAskedForRows)
        await accountHandlers["account:link"]!({ type: "account:link", token: NEW }, ctx)

        releasePull()
        await syncP

        const prof = await getAccountProfile()
        expect(prof.token).toBe(NEW)
        expect(prof.invalid).toBe(false)
        expect(await fakeBrowser.alarms.get(accountAlarmName)).toBeTruthy()
        expect(newPulls).toBe(1)
        expect(prof.pullCursor).toBe("cursorNew")
    })
})

describe("shared sync rules (ext/1)", () => {
    const ctx2 = { sender: {} as never }
    const linkedProfile = () =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true
        })
    type Pushed = Record<string, unknown> & { clientId: string; clientUpdatedAt: number }
    const pushes = () =>
        fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .map(([, init]) => (JSON.parse(init!.body as string) as { items: Pushed[] }).items)

    function server(
        options: {
            pull?: unknown[]
            respond?: (items: Pushed[]) => Record<string, unknown>
        } = {}
    ) {
        routeFetch({
            "GET /api/sync/v2": () =>
                json({ items: options.pull ?? [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Pushed[] }
                return json({
                    accepted: items.map(i => i.clientId),
                    rejected: [],
                    invalid: [],
                    serverTime: 9000,
                    ...options.respond?.(items)
                })
            },
            "GET /api/sync/status": () => json(statusBody)
        })
    }

    async function synced(overrides: Partial<LibraryManga> = {}) {
        const row = manga({ id: "r1", title: "Row", updatedAt: 100, ...overrides })
        await db.manga.put(row)
        await db.syncShadow.put(toSyncItem(row))
        return row
    }

    beforeEach(async () => {
        await db.syncShadow.clear()
        await db.backups.clear()
        await linkedProfile()
    })

    it("states its rules on every request, and pulls before it pushes", async () => {
        await db.manga.put(manga({ id: "fresh", title: "Fresh", updatedAt: 100 }))
        server()
        await runAccountSync()
        const calls = fetchMock.mock.calls.map(([, init]) => ({
            method: init?.method ?? "GET",
            rules: (init?.headers as Record<string, string>)["X-SH-Sync"]
        }))
        expect(calls[0]?.method).toBe("GET")
        expect(calls.some(c => c.method === "POST")).toBe(true)
        expect(new Set(calls.map(c => c.rules))).toEqual(new Set(["ext/1"]))
    })

    it("sends one changed field as a patch, and nothing when nothing changed", async () => {
        await synced({ rating: 3 })
        server()
        await runAccountSync()
        expect(pushes()).toEqual([])

        await db.manga.update("r1", { rating: 5 })
        await runAccountSync()
        const [item] = pushes()[0]!
        expect(item).toMatchObject({ clientId: "r1", patch: true, rating: 5 })
        expect(item).not.toHaveProperty("title")

        fetchMock.mockClear()
        await runAccountSync()
        expect(pushes()).toEqual([])
    })

    it("sends a clear as null and one of the note as an empty text, so it reaches other devices", async () => {
        await synced({ notes: "old", rating: 4 })
        server()
        await db.table("manga").update("r1", { notes: undefined, rating: undefined })
        await runAccountSync()
        expect(pushes()[0]![0]).toMatchObject({ patch: true, notes: "", rating: null })
    })

    it("takes a clear made on another device, without losing a local edit", async () => {
        const row = await synced({ notes: "old", rating: 3 })
        await db.manga.update("r1", { rating: 5 })
        server({ pull: [{ ...toSyncItem(row), notes: null, clientUpdatedAt: 500 }] })
        await runAccountSync()
        const stored = await db.manga.get("r1")
        expect(stored?.notes).toBeUndefined()
        expect(stored?.rating).toBe(5)
        expect(pushes()[0]![0]).toMatchObject({ rating: 5 })
        expect(pushes()[0]![0]).not.toHaveProperty("notes")
    })

    it("follows a field the server held back, without marking the row changed", async () => {
        const row = await synced({ lastReadChapterNumber: 10 })
        await db.manga.update("r1", { lastReadChapterNumber: 4 })
        server({
            respond: () => ({
                adjusted: [
                    {
                        clientId: "r1",
                        fields: ["lastReadChapterNumber"],
                        server: { ...toSyncItem(row), lastReadChapterNumber: 10 }
                    }
                ]
            })
        })
        await runAccountSync()
        const stored = await db.manga.get("r1")
        expect(stored?.lastReadChapterNumber).toBe(10)

        fetchMock.mockClear()
        await runAccountSync()
        expect(pushes()).toEqual([])
    })

    it("adopts the server's value when a patch was held", async () => {
        const row = await synced({ rating: 3 })
        await db.manga.update("r1", { rating: 5 })
        server({
            respond: () => ({
                accepted: [],
                rejected: [{ clientId: "r1", reason: "held", server: { ...toSyncItem(row), rating: 3 } }]
            })
        })
        await runAccountSync()
        expect((await db.manga.get("r1"))?.rating).toBe(3)
    })

    it("lowering progress by hand stamps a reset, and blanking clears the time too", async () => {
        await synced({ lastReadChapterNumber: 10, lastReadAt: 50, lastReadChapterId: "c10" })
        await libraryHandlers["library:numbers"]!(
            { type: "library:numbers", mangaId: "r1", lastReadChapterNumber: 4 },
            ctx2
        )
        const lowered = await db.manga.get("r1")
        expect(lowered?.progressResetAt).toBeGreaterThan(0)
        expect(lowered?.lastReadAt).toBeGreaterThan(50)

        await libraryHandlers["library:numbers"]!(
            { type: "library:numbers", mangaId: "r1", lastReadChapterNumber: null },
            ctx2
        )
        const blank = await db.manga.get("r1")
        expect(blank?.lastReadChapterNumber).toBeUndefined()
        expect(blank?.lastReadChapterId).toBeUndefined()
        expect(blank?.lastReadAt).toBeUndefined()

        server()
        await runAccountSync()
        expect(pushes()[0]![0]).toMatchObject({ lastReadChapterNumber: null, progressResetAt: expect.any(Number) })
    })

    it("raising progress by hand is not a reset", async () => {
        await synced({ lastReadChapterNumber: 10 })
        await libraryHandlers["library:numbers"]!(
            { type: "library:numbers", mangaId: "r1", lastReadChapterNumber: 12 },
            ctx2
        )
        expect((await db.manga.get("r1"))?.progressResetAt).toBeUndefined()
    })

    it("shows the server's title and cover without touching the source values or the row's clock", async () => {
        const row = await synced({ coverUrl: "https://a.example/source.jpg" })
        server({
            pull: [
                {
                    ...toSyncItem(row),
                    displayTitle: "Fixed Title",
                    displayCoverUrl: "https://a.example/fixed.jpg",
                    clientUpdatedAt: row.updatedAt
                }
            ]
        })
        await runAccountSync()
        const stored = await db.manga.get("r1")
        expect(stored).toMatchObject({
            title: "Row",
            coverUrl: "https://a.example/source.jpg",
            displayTitle: "Fixed Title",
            updatedAt: row.updatedAt
        })
        expect(pushes()).toEqual([])
        const listed = (await libraryHandlers["library:list"]!({ type: "library:list" }, ctx2)) as LibraryManga[]
        expect(listed[0]).toMatchObject({ title: "Fixed Title", coverUrl: "https://a.example/fixed.jpg" })
    })

    it("does not bring back a removal still waiting to reach the server", async () => {
        const row = manga({ id: "gone", title: "Gone", mangaUrl: "https://a.example/gone", updatedAt: 1 })
        await recordTombstone("gone")
        server({ pull: [{ ...toSyncItem(row), clientUpdatedAt: 1 }] })
        await runAccountSync()
        expect(await db.manga.get("gone")).toBeUndefined()
        expect(
            pushes()
                .flat()
                .some(i => i.clientId === "gone" && i.deleted === true)
        ).toBe(true)
    })

    it("re-adding after a delete elsewhere says so explicitly", async () => {
        await db.manga.put(manga({ id: "back", title: "Back", addedAt: 900, updatedAt: 900 }))
        const tomb = { clientId: "back", title: "back", normalizedTitle: "back", deleted: true, clientUpdatedAt: 500 }
        let first = true
        server({
            respond: items => {
                if (!first) return {}
                first = false
                return {
                    accepted: [],
                    rejected: items.map(i => ({ clientId: i.clientId, reason: "deleted", server: tomb }))
                }
            }
        })
        await runAccountSync()
        expect(pushes()[1]?.[0]).toMatchObject({ clientId: "back", deleted: false })
        expect(await db.manga.get("back")).toBeDefined()
    })

    it("applies a delete from elsewhere when this device only edited an older title", async () => {
        await db.manga.put(manga({ id: "old", title: "Old", addedAt: 100, updatedAt: 900 }))
        const tomb = { clientId: "old", title: "old", normalizedTitle: "old", deleted: true, clientUpdatedAt: 500 }
        server({
            respond: items => ({
                accepted: [],
                rejected: items.map(i => ({ clientId: i.clientId, reason: "deleted", server: tomb }))
            })
        })
        await runAccountSync()
        expect(await db.manga.get("old")).toBeUndefined()
        expect((await db.backups.toArray()).map(b => b.reason)).toEqual(["pre-sync-delete"])
    })

    it("keeps a title edited during the backup before a delete the server answered a push with", async () => {
        await db.manga.put(manga({ id: "old", title: "Old", addedAt: 100, updatedAt: 900 }))
        const tomb = { clientId: "old", title: "old", normalizedTitle: "old", deleted: true, clientUpdatedAt: 500 }
        const add = db.backups.add.bind(db.backups)
        const editThenAdd = async (...args: Parameters<typeof add>) => {
            await db.manga.update("old", { updatedAt: 950, notes: "typed during the backup" })
            return add(...args)
        }
        const backupSpy = vi
            .spyOn(db.backups, "add")
            .mockImplementationOnce(editThenAdd as unknown as typeof db.backups.add)
        let first = true
        server({
            respond: items => {
                if (!first) return {}
                first = false
                return {
                    accepted: [],
                    rejected: items.map(i => ({ clientId: i.clientId, reason: "deleted", server: tomb }))
                }
            }
        })
        await runAccountSync()
        backupSpy.mockRestore()
        expect((await db.manga.get("old"))?.notes).toBe("typed during the backup")
    })

    it("a first sync of 815 rows survives a batch failing partway, and resumes without resending", async () => {
        const rows = Array.from({ length: 815 }, (_, i) =>
            manga({ id: `m${i}`, title: `Title ${i}`, updatedAt: 100 + i })
        )
        await db.manga.bulkPut(rows)
        let posts = 0
        routeFetch({
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                posts += 1
                if (posts === 2) return json({ error: "Server error" }, 500)
                const { items } = JSON.parse(init!.body as string) as { items: Pushed[] }
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
            },
            "GET /api/sync/status": () => json(statusBody)
        })
        expect((await runAccountSync()).syncProblem).toBe("failed")
        expect(await db.syncShadow.filter(shadow => !shadow.outdated).count()).toBe(400)
        expect(pushes()[0]).toHaveLength(400)

        fetchMock.mockClear()
        posts = 10
        const profile = await runAccountSync()
        expect(profile.syncProblem).toBeUndefined()
        expect(await db.syncShadow.filter(shadow => !shadow.outdated).count()).toBe(815)
        const sizes = pushes().map(batch => batch.length)
        expect(sizes).toEqual([400, 15])
        expect(
            new Set(
                pushes()
                    .flat()
                    .map(i => i.clientId)
            ).size
        ).toBe(415)

        fetchMock.mockClear()
        await runAccountSync()
        expect(pushes()).toEqual([])
    })

    it("starts over once on the first sync with these rules", async () => {
        await setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 5,
            lastSyncAt: 5,
            invalid: false,
            autoSync: true,
            pullCursor: "old"
        })
        await db.syncShadow.put({ clientId: "stale", title: "x", clientUpdatedAt: 1 })
        server()
        const profile = await runAccountSync()
        expect(profile.shadowReady).toBe(true)
        const firstUrl = String(fetchMock.mock.calls.find(([url]) => String(url).includes("/api/sync/v2"))?.[0])
        expect(firstUrl).not.toContain("cursor=")
        expect(await db.syncShadow.get("stale")).toBeUndefined()
    })
})

describe("restores and failures after the pull", () => {
    const linkedShadow = (extra = {}) =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true,
            ...extra
        })
    const acceptAll = (init?: RequestInit) => {
        const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
        return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
    }

    it("a restored older row takes the account's newer value instead of pushing its own", async () => {
        const { resetSyncBaseline } = await import("./account-handlers")
        const restored = manga({ id: "r1", title: "R1", updatedAt: 100, notes: "older" })
        await db.manga.put({ ...restored, notes: "newer", updatedAt: 500 })
        await db.syncShadow.put({ ...toSyncItem(restored), notes: "newer", clientUpdatedAt: 500 })
        await linkedShadow({ pullCursor: "c9" })
        await resetSyncBaseline(async () => {
            await db.manga.put(restored)
            return { undone: [], placed: [] }
        })
        const pullUrls: string[] = []
        fetchMock.mockImplementation(async (input, init) => {
            const url = String(input)
            const method = init?.method ?? "GET"
            if (url.includes("/api/sync/status")) return json(statusBody)
            if (method === "POST") return acceptAll(init)
            pullUrls.push(url)
            return json({
                items: [{ ...toSyncItem(restored), notes: "newer", clientUpdatedAt: 500 }],
                nextCursor: "c10",
                hasMore: false,
                serverTime: 9000
            })
        })

        await runAccountSync()

        expect(pullUrls[0]).not.toContain("cursor=")
        expect((await db.manga.get("r1"))?.notes).toBe("newer")
        const pushed = fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .flatMap(
                ([, init]) => (JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }).items
            )
        expect(pushed.some(i => i["notes"] === "older")).toBe(false)
    })

    it("keeps the pulled cursor when the push after it fails", async () => {
        await linkedShadow({ pullCursor: "c1" })
        await db.manga.put(manga({ id: "local-only", title: "Local", updatedAt: 10 }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: "c2", hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": () => json({ error: "down" }, 503)
        })

        const profile = await runAccountSync()

        expect(profile.syncProblem).toBe("failed")
        expect(profile.pullCursor).toBe("c2")
    })

    it("stops paging when the server repeats its cursor", async () => {
        await linkedShadow()
        let pulls = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => {
                pulls++
                return json({ items: [], nextCursor: "same", hasMore: true, serverTime: 9000 })
            },
            "POST /api/sync/v2": acceptAll
        })

        await runAccountSync()

        expect(pulls).toBe(2)
    })

    it("sends nothing while Firefox has not granted the data permission", async () => {
        const permission = await import("./sync-data-permission")
        const spy = vi.spyOn(permission, "syncDataAllowed").mockResolvedValue(false)
        await linkedShadow()
        await db.manga.put(manga({ id: "m1", title: "One", updatedAt: 10 }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": acceptAll
        })

        const profile = await runAccountSync()
        spy.mockRestore()

        expect(profile.syncProblem).toBe("permission")
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/sync/v2"))).toBe(false)
    })

    it("refuses a pulled address that is not a web link and a cover that is not public", async () => {
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () =>
                json({
                    items: [
                        {
                            clientId: "bad",
                            title: "Bad",
                            normalizedTitle: "bad",
                            sourceId: "mangadex",
                            mangaUrl: "javascript:void(0)",
                            clientUpdatedAt: 100
                        },
                        {
                            clientId: "cov",
                            title: "Cov",
                            normalizedTitle: "cov",
                            sourceId: "mangadex",
                            mangaUrl: "https://mangadex.org/title/cov",
                            displayCoverUrl: "http://127.0.0.1/x.png",
                            clientUpdatedAt: 100
                        }
                    ],
                    nextCursor: null,
                    hasMore: false,
                    serverTime: 9000
                }),
            "POST /api/sync/v2": acceptAll
        })

        await runAccountSync()

        expect(await db.manga.get("bad")).toBeUndefined()
        expect(await db.manga.get("cov")).toBeDefined()
        expect((await db.manga.get("cov"))?.displayCoverUrl).toBeUndefined()
    })
})

describe("review fixes (account sync)", () => {
    const linkedShadow = (extra = {}) =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true,
            ...extra
        })
    const posted = () =>
        fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .flatMap(
                ([, init]) => (JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }).items
            )
    const acceptAll = (init?: RequestInit) => {
        const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
        return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
    }
    const pullOf = (items: unknown[]) => () => json({ items, nextCursor: null, hasMore: false, serverTime: 9000 })

    it("a field the server held back does not hide another device's later edit to a different field", async () => {
        const local = manga({ id: "r1", title: "R1", updatedAt: 100, rating: 4, notes: "old" })
        await db.manga.put(local)
        await db.syncShadow.put({ ...toSyncItem(local), rating: null, clientUpdatedAt: 100 })
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([]),
            "POST /api/sync/v2": () =>
                json({
                    accepted: ["r1"],
                    rejected: [],
                    invalid: [],
                    adjusted: [
                        {
                            clientId: "r1",
                            fields: ["rating"],
                            server: { ...toSyncItem(local), rating: 3, notes: "x", clientUpdatedAt: 9500 }
                        }
                    ],
                    serverTime: 9000
                })
        })
        await runAccountSync()
        expect((await db.manga.get("r1"))?.rating).toBe(3)
        expect((await db.syncShadow.get("r1"))?.notes).toBe("old")

        fetchMock.mockReset()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([{ ...toSyncItem(local), rating: 3, notes: "x", clientUpdatedAt: 9500 }]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        expect((await db.manga.get("r1"))?.notes).toBe("x")
        expect(posted().some(i => i["notes"] === "old")).toBe(false)
    })

    it("a new link drops the old account's shadows before its first pull", async () => {
        const unchanged = manga({ id: "a-only", title: "A only", updatedAt: 10 })
        await db.manga.put(unchanged)
        await db.syncShadow.put(toSyncItem(unchanged))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([]),
            "POST /api/sync/v2": acceptAll
        })
        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        const sent = posted().find(i => i["clientId"] === "a-only")
        expect(sent).toBeDefined()
        expect(sent).not.toHaveProperty("patch")
        expect(sent).toHaveProperty("title", "A only")
    })

    it("a pulled row naming another source does not move the title here, and is not sent back", async () => {
        const local = manga({
            id: "s1",
            title: "S1",
            updatedAt: 100,
            mangaUrl: "https://mangadex.org/title/s1",
            latestChapterNumber: 20
        })
        await db.manga.put(local)
        await db.syncShadow.put(toSyncItem(local))
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([
                {
                    ...toSyncItem(local),
                    sourceId: "other",
                    mangaUrl: "https://other.example/s1",
                    latestChapterNumber: 200,
                    clientUpdatedAt: 5000
                }
            ]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        const after = (await db.manga.get("s1"))!
        expect(after.sourceId).toBe("mangadex")
        expect(after.mangaUrl).toBe("https://mangadex.org/title/s1")
        expect(after.latestChapterNumber).toBe(20)
        expect(posted().some(i => i["clientId"] === "s1" && "sourceId" in i)).toBe(false)
    })

    it("a source move made here still reaches the account when a pulled row names another", async () => {
        const before = manga({ id: "s2", title: "S2", updatedAt: 100, mangaUrl: "https://mangadex.org/title/s2" })
        await db.manga.put({ ...before, sourceId: "mine", mangaUrl: "https://mine.example/s2", updatedAt: 200 })
        await db.syncShadow.put(toSyncItem(before))
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([
                {
                    ...toSyncItem(before),
                    sourceId: "other",
                    mangaUrl: "https://other.example/s2",
                    clientUpdatedAt: 5000
                }
            ]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        expect((await db.manga.get("s2"))?.sourceId).toBe("mine")
        expect(posted().find(i => i["clientId"] === "s2")).toMatchObject({
            patch: true,
            sourceId: "mine",
            mangaUrl: "https://mine.example/s2"
        })
    })

    it("a title removed and added again here before a sync starts fresh on the account", async () => {
        const { removeManga } = await import("../../core/repositories/library")
        const old = manga({ id: "re", title: "Re", updatedAt: 100, addedAt: 50, lastReadChapterNumber: 50 })
        await db.manga.put(old)
        await db.syncShadow.put(toSyncItem(old))
        await linkedShadow()
        await removeManga("re")
        await recordTombstone("re", undefined, 1000)
        expect(await db.syncShadow.get("re")).toBeUndefined()
        await db.manga.put(manga({ id: "re", title: "Re", updatedAt: 2000, addedAt: 2000 }))
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([{ ...toSyncItem(old), clientUpdatedAt: 900 }]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        const sent = posted().filter(i => i["clientId"] === "re")
        expect(sent[0]).toMatchObject({ deleted: true, clientUpdatedAt: 1000 })
        expect(sent[1]).toMatchObject({
            deleted: false,
            title: "Re",
            progressResetAt: 2000,
            readingStatusUpdatedAt: 2000
        })
        expect(sent[1]).not.toHaveProperty("patch")
        expect((await db.manga.get("re"))?.lastReadChapterNumber).toBeUndefined()
        expect(await getTombstones()).toEqual({})
    })
})

describe("devices on different sources", () => {
    const linkedShadow = () =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true
        })
    const posted = () =>
        fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .flatMap(
                ([, init]) => (JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }).items
            )

    it("keep their own chapter counts instead of sending them back and forth", async () => {
        const local = manga({
            id: "d1",
            title: "D1",
            updatedAt: 100,
            mangaUrl: "https://mangadex.org/title/d1",
            latestChapterNumber: 120
        })
        await db.manga.put(local)
        await db.syncShadow.put(toSyncItem(local))
        await linkedShadow()
        const accountCopy = {
            ...toSyncItem(local),
            sourceId: "other",
            mangaUrl: "https://other.example/d1",
            latestChapterNumber: 130,
            clientUpdatedAt: 5000
        }
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () =>
                json({ items: [accountCopy], nextCursor: "c1", hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({
                    accepted: items.map(i => i.clientId),
                    rejected: [],
                    invalid: [],
                    adjusted: items.map(i => ({
                        clientId: i.clientId,
                        fields: ["latestChapterNumber"],
                        server: accountCopy
                    })),
                    serverTime: 9000
                })
            }
        })

        await runAccountSync()
        expect((await db.manga.get("d1"))?.latestChapterNumber).toBe(120)
        expect(posted().some(i => i["clientId"] === "d1")).toBe(false)

        // This device's own update check finds a new chapter on its source: still not the account's to take.
        await trackTitles(["d1"], () =>
            db.manga.update("d1", { latestChapterNumber: 125, updatedAt: Date.now() } as Partial<LibraryManga>)
        )
        fetchMock.mockClear()
        await runAccountSync()
        expect(posted().some(i => i["clientId"] === "d1" && "latestChapterNumber" in i)).toBe(false)
        expect((await db.manga.get("d1"))?.latestChapterNumber).toBe(125)
    })

    // Once pulled, the account shows a title again only after it changed there.
    it("also when the account has nothing new to show", async () => {
        const local = manga({ id: "d1", title: "D1", mangaUrl: "https://mangadex.org/title/d1" })
        await db.manga.put({ ...local, latestChapterNumber: 125, updatedAt: 6000 })
        await db.syncShadow.put({
            ...toSyncItem({ ...local, latestChapterNumber: 120 }),
            accountSourceId: "other",
            clientUpdatedAt: 5000
        })
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: "c1", hasMore: false, serverTime: 9000 }),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
            }
        })

        await runAccountSync()
        expect(posted()).toEqual([])

        await setRating("d1", 4)
        await runAccountSync()
        expect(posted()).toMatchObject([{ clientId: "d1", rating: 4 }])
        expect(posted()[0]).not.toHaveProperty("latestChapterNumber")
        expect((await db.manga.get("d1"))?.latestChapterNumber).toBe(125)
    })
})

describe("a title removed and added again elsewhere", () => {
    const linkedShadow = () =>
        setProtected("account", {
            token: TOKEN,
            userId: "u1",
            lastPushAt: 0,
            lastSyncAt: 0,
            invalid: false,
            autoSync: true,
            shadowReady: true
        })
    const pullOf = (items: unknown[]) => () => json({ items, nextCursor: null, hasMore: false, serverTime: 9000 })
    const acceptAll = (init?: RequestInit) => {
        const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
        return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 9000 })
    }
    const reAdded = (old: LibraryManga) => ({
        ...toSyncItem(old),
        rating: null,
        readingStatus: null,
        readingStatusUpdatedAt: 2000,
        lastReadChapterNumber: null,
        lastReadAt: null,
        progressResetAt: 2000,
        clientUpdatedAt: 2000
    })

    it("starts over on a device that never saw the removal", async () => {
        const old = manga({
            id: "ra",
            title: "Ra",
            updatedAt: 900,
            addedAt: 50,
            lastReadChapterNumber: 12,
            lastReadAt: 900,
            readingStatus: "paused",
            readingStatusUpdatedAt: 900
        })
        await db.manga.put(old)
        await db.syncShadow.put(toSyncItem(old))
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([reAdded(old)]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        const after = (await db.manga.get("ra"))!
        expect(after.lastReadChapterNumber).toBeUndefined()
        expect(after.readingStatus).toBeUndefined()
        const posted = fetchMock.mock.calls
            .filter(([, init]) => init?.method === "POST")
            .flatMap(
                ([, init]) => (JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }).items
            )
        expect(posted.some(i => i["clientId"] === "ra" && i["lastReadChapterNumber"] === 12)).toBe(false)
    })

    it("keeps reading done on that device after the re-add", async () => {
        const old = manga({
            id: "rb",
            title: "Rb",
            updatedAt: 2100,
            addedAt: 50,
            lastReadChapterNumber: 3,
            lastReadAt: 2100
        })
        await db.manga.put(old)
        await db.syncShadow.put({
            ...toSyncItem(old),
            lastReadChapterNumber: null,
            lastReadAt: null,
            clientUpdatedAt: 50
        })
        await linkedShadow()
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": pullOf([{ ...reAdded(old), lastReadChapterNumber: null }]),
            "POST /api/sync/v2": acceptAll
        })
        await runAccountSync()
        expect((await db.manga.get("rb"))?.lastReadChapterNumber).toBe(3)
    })
})

describe("a pulled title from a site this device has added", () => {
    const SITE = "reader-demo.example"
    const DETECTED = `detected:${SITE}`
    const SITE_ROW = `${SITE}:manga:demo-title`
    const DETECTED_ROW = `${DETECTED}:manga:demo-title`
    const pulledDetected = {
        clientId: DETECTED_ROW,
        title: "Demo Title",
        normalizedTitle: "demo title",
        sourceId: DETECTED,
        sourceMangaId: "demo-title",
        mangaUrl: `https://${SITE}/manga/demo-title`,
        lastReadChapterNumber: 7,
        clientUpdatedAt: 4000
    }
    const linkPulling = (items: unknown[]) =>
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": init => {
                const { items: sent } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({ accepted: sent.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
            },
            "GET /api/sync/v2": () => json({ items, nextCursor: null, hasMore: false, serverTime: 5000 })
        })
    const sourceIds = async () => [...new Set((await db.manga.toArray()).map(m => m.sourceId))]
    const addSite = () => sourceRegistry.register(fakeSiteAdapter(SITE, SITE))

    beforeEach(async () => {
        await Promise.all([db.sourceLinks.clear(), db.chapters.clear(), db.versions.clear(), db.sourcePrefs.clear()])
    })
    afterEach(() => sourceRegistry.unregister(SITE))

    it("is filed under the added site on link, not as a second source for the same host", async () => {
        addSite()
        linkPulling([pulledDetected])

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(await sourceIds()).toEqual([SITE])
        expect(await db.manga.get(DETECTED_ROW)).toBeUndefined()
        expect(await db.manga.get(SITE_ROW)).toMatchObject({ sourceId: SITE, lastReadChapterNumber: 7 })
    })

    it("merges into the title the added site already holds, keeping the further read", async () => {
        addSite()
        await db.manga.put(
            manga({
                id: SITE_ROW,
                title: "Demo Title",
                sourceId: SITE,
                sourceMangaId: "demo-title",
                sourceUrl: `https://${SITE}/manga/demo-title`,
                mangaUrl: `https://${SITE}/manga/demo-title`,
                lastReadChapterNumber: 3,
                updatedAt: 10
            })
        )
        linkPulling([pulledDetected])

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(await db.manga.count()).toBe(1)
        expect(await sourceIds()).toEqual([SITE])
        expect((await db.manga.get(SITE_ROW))?.lastReadChapterNumber).toBe(7)
    })

    it("tells the account the detected copy moved, so other devices do not keep both", async () => {
        addSite()
        const pushed: Array<{ clientId: string; deleted?: boolean }> = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": init => {
                const { items: sent } = JSON.parse(init!.body as string) as { items: typeof pushed }
                pushed.push(...sent)
                return json({ accepted: sent.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
            },
            "GET /api/sync/v2": () =>
                json({ items: [pulledDetected], nextCursor: null, hasMore: false, serverTime: 5000 })
        })

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
        await runAccountSync()

        expect(pushed.find(i => i.clientId === DETECTED_ROW)).toMatchObject({ deleted: true })
        expect(pushed.find(i => i.clientId === SITE_ROW && !i.deleted)).toBeDefined()
    })

    describe("when the account also holds the added site's copy", () => {
        const pulledFollowed = {
            ...pulledDetected,
            clientId: SITE_ROW,
            sourceId: SITE,
            notes: "new note",
            rating: 5,
            lastReadChapterNumber: 9,
            clientUpdatedAt: 4500
        }
        const staleDetected = { ...pulledDetected, notes: "old note", rating: 2, lastReadChapterNumber: 5 }
        const syncPulling = (pages: unknown[][]) => {
            const pushed: Array<Record<string, unknown>> = []
            let round = 0
            routeFetch({
                "GET /api/sync/status": () => json(statusBody),
                "POST /api/sync/v2": init => {
                    const { items: sent } = JSON.parse(init!.body as string) as { items: typeof pushed }
                    pushed.push(...sent)
                    return json({
                        accepted: sent.map(i => i.clientId as string),
                        rejected: [],
                        invalid: [],
                        serverTime: 5000
                    })
                },
                "GET /api/sync/v2": () =>
                    json({ items: pages[round++] ?? [], nextCursor: null, hasMore: false, serverTime: 5000 })
            })
            return pushed
        }

        it("keeps the account's newer edits, and the older copy's notes, when the older copy is pulled first", async () => {
            addSite()
            const pushed = syncPulling([[staleDetected, pulledFollowed]])

            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
            await runAccountSync()

            // The older copy is removed from the account once it folds in, so its notes are kept here, after the
            // newer ones, rather than lost on every device.
            expect(await db.manga.get(SITE_ROW)).toMatchObject({
                notes: "new note\n\nold note",
                rating: 5,
                lastReadChapterNumber: 9
            })
            expect(pushed.filter(i => i.clientId === SITE_ROW && i.notes === "old note")).toEqual([])
            expect(pushed.filter(i => i.clientId === SITE_ROW && i.rating === 2)).toEqual([])
        })

        it("does not repeat notes the added site's copy already took from the old copy", async () => {
            addSite()
            const pushed = syncPulling([[{ ...pulledFollowed, notes: "old note\n\nnew note" }], [staleDetected]])

            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
            await runAccountSync()

            expect(await db.manga.get(SITE_ROW)).toMatchObject({ notes: "old note\n\nnew note", rating: 5 })
            expect(pushed.filter(i => i.clientId === SITE_ROW && "notes" in i)).toEqual([])
        })

        const laterDetected = { ...pulledDetected, notes: "later note", rating: 3, clientUpdatedAt: 4800 }

        it("takes the detected copy's edits made after the added site's copy, and sends them on", async () => {
            addSite()
            const pushed = syncPulling([[pulledFollowed, laterDetected]])

            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
            await runAccountSync()

            expect(await db.manga.get(SITE_ROW)).toMatchObject({
                notes: "new note\n\nlater note",
                rating: 3,
                lastReadChapterNumber: 9
            })
            expect(pushed.filter(i => i.clientId === SITE_ROW && i.rating === 3)).not.toEqual([])
        })

        it("keeps the detected copy's later notes when the added site's copy is pulled after it", async () => {
            addSite()
            await db.manga.put(
                manga({
                    id: SITE_ROW,
                    title: "Demo Title",
                    sourceId: SITE,
                    sourceMangaId: "demo-title",
                    sourceUrl: `https://${SITE}/manga/demo-title`,
                    mangaUrl: `https://${SITE}/manga/demo-title`,
                    updatedAt: 10
                })
            )
            syncPulling([[laterDetected, pulledFollowed]])

            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

            expect(await db.manga.get(SITE_ROW)).toMatchObject({ notes: "new note\n\nlater note", rating: 3 })
        })

        it("keeps a rating changed here since the last sync over a later detected copy", async () => {
            addSite()
            const pushed = syncPulling([[pulledFollowed], [laterDetected]])
            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
            await db.manga.update(SITE_ROW, { rating: 4 })

            await runAccountSync()

            expect((await db.manga.get(SITE_ROW))?.rating).toBe(4)
            expect(pushed.filter(i => i.clientId === SITE_ROW && i.rating === 3)).toEqual([])
        })

        it("keeps a rating cleared here since the last sync instead of taking a later detected copy's", async () => {
            addSite()
            const pushed = syncPulling([[pulledFollowed], [laterDetected]])
            await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)
            await db.manga.update(SITE_ROW, { rating: undefined })

            await runAccountSync()

            expect((await db.manga.get(SITE_ROW))?.rating).toBeUndefined()
            expect(pushed.filter(i => i.clientId === SITE_ROW && i.rating === 3)).toEqual([])
        })
    })

    it("does not bring back a title removed on the account when an older detected copy arrives after", async () => {
        addSite()
        await db.manga.put(
            manga({
                id: SITE_ROW,
                title: "Demo Title",
                sourceId: SITE,
                sourceMangaId: "demo-title",
                sourceUrl: `https://${SITE}/manga/demo-title`,
                mangaUrl: `https://${SITE}/manga/demo-title`,
                addedAt: 10,
                updatedAt: 10
            })
        )
        const removal = {
            clientId: SITE_ROW,
            title: SITE_ROW,
            normalizedTitle: SITE_ROW,
            deleted: true,
            clientUpdatedAt: 5000
        }
        const pushed: Array<Record<string, unknown>> = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": init => {
                const { items: sent } = JSON.parse(init!.body as string) as { items: typeof pushed }
                pushed.push(...sent)
                const live = sent.filter(i => i.clientId === SITE_ROW && !i.deleted)
                return json({
                    accepted: sent.filter(i => !live.includes(i)).map(i => i.clientId as string),
                    rejected: live.map(i => ({ clientId: i.clientId, reason: "deleted", server: removal })),
                    invalid: [],
                    serverTime: 6000
                })
            },
            "GET /api/sync/v2": () =>
                json({ items: [removal, pulledDetected], nextCursor: null, hasMore: false, serverTime: 6000 })
        })

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(await db.manga.get(SITE_ROW)).toBeUndefined()
        expect(await db.manga.get(DETECTED_ROW)).toBeUndefined()
        expect(pushed.filter(i => i.clientId === SITE_ROW && i.deleted === false)).toEqual([])
        expect(pushed.find(i => i.clientId === DETECTED_ROW)).toMatchObject({ deleted: true })
    })

    it("does not bring back a title removed here when an older detected copy is pulled before the removal goes", async () => {
        addSite()
        const pushed = (() => {
            const sent: Array<Record<string, unknown>> = []
            routeFetch({
                "GET /api/sync/status": () => json(statusBody),
                "POST /api/sync/v2": init => {
                    const { items } = JSON.parse(init!.body as string) as { items: typeof sent }
                    sent.push(...items)
                    return json({ accepted: items.map(i => i.clientId as string), rejected: [], invalid: [] })
                },
                "GET /api/sync/v2": () =>
                    json({ items: [pulledDetected], nextCursor: null, hasMore: false, serverTime: 6000 })
            })
            return sent
        })()
        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx).catch(() => undefined)
        await db.manga.clear()
        await db.syncShadow.clear()
        await recordTombstone(SITE_ROW)
        pushed.length = 0

        await runAccountSync()

        expect(await db.manga.get(SITE_ROW)).toBeUndefined()
        expect(await db.manga.get(DETECTED_ROW)).toBeUndefined()
        expect(pushed.find(i => i.clientId === SITE_ROW)).toMatchObject({ deleted: true })
        expect(pushed.filter(i => i.clientId === SITE_ROW && !i.deleted)).toEqual([])
    })

    it("still files a pulled copy under its site when the pull fails on a later page", async () => {
        addSite()
        let gets = 0
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "POST /api/sync/v2": init => {
                const { items } = JSON.parse(init!.body as string) as { items: Array<{ clientId: string }> }
                return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [] })
            },
            "GET /api/sync/v2": () =>
                gets++ === 0
                    ? json({ items: [pulledDetected], nextCursor: "page-2", hasMore: true, serverTime: 5000 })
                    : new Response("down", { status: 503 })
        })

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx).catch(() => undefined)

        expect(gets).toBe(2)
        expect(await sourceIds()).toEqual([SITE])
        expect(await db.manga.get(SITE_ROW)).toMatchObject({ lastReadChapterNumber: 7 })
    })

    it("keeps the detected copy's rating and notes when the copy here has none, even if read here since", async () => {
        addSite()
        await db.manga.put(
            manga({
                id: SITE_ROW,
                title: "Demo Title",
                sourceId: SITE,
                sourceMangaId: "demo-title",
                sourceUrl: `https://${SITE}/manga/demo-title`,
                mangaUrl: `https://${SITE}/manga/demo-title`,
                lastReadChapterNumber: 3,
                updatedAt: 4500
            })
        )
        linkPulling([{ ...pulledDetected, notes: "read on the other device", rating: 5 }])

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(await db.manga.get(SITE_ROW)).toMatchObject({
            notes: "read on the other device",
            rating: 5,
            lastReadChapterNumber: 7
        })
    })

    it("still arrives as a detected title when this device has not added that site", async () => {
        linkPulling([pulledDetected])

        await accountHandlers["account:link"]!({ type: "account:link", token: TOKEN }, ctx)

        expect(await db.manga.get(DETECTED_ROW)).toMatchObject({ sourceId: DETECTED, lastReadChapterNumber: 7 })
        expect(await db.manga.get(SITE_ROW)).toBeUndefined()
    })
})

describe("the read chapter's link through sync", () => {
    const ID = "mangadex:manga:link"
    const pulled = (extra: Record<string, unknown>) =>
        ({
            clientId: ID,
            title: "Linked",
            normalizedTitle: "linked",
            sourceId: "mangadex",
            sourceMangaId: "link",
            mangaUrl: "https://mangadex.org/title/link",
            clientUpdatedAt: 2000,
            ...extra
        }) as never
    const resume = async () =>
        (
            (await libraryHandlers["chapter:resume"]!({ type: "chapter:resume", mangaId: ID } as never, ctx)) as {
                url?: string
            }
        ).url

    beforeEach(async () => {
        await db.chapters.clear()
        await db.progress.clear()
    })

    it("keeps the link a pulled title was read at, and Resume opens it with no chapter rows here", async () => {
        await applyRemoteItem(
            pulled({ lastReadChapterNumber: 12, lastReadChapterUrl: "https://reader.test/linked/12", lastReadAt: 1500 })
        )
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe("https://reader.test/linked/12")
        expect(await resume()).toBe("https://reader.test/linked/12")
    })

    it("never keeps a link that is not a web address", async () => {
        await applyRemoteItem(pulled({ lastReadChapterNumber: 12, lastReadChapterUrl: "javascript:alert(1)" }))
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBeUndefined()
        expect(await resume()).not.toContain("javascript")
    })

    it("moves to the link a higher pulled number brings, and drops it when that number has none", async () => {
        await db.manga.put(
            manga({
                id: ID,
                title: "Linked",
                lastReadChapterNumber: 5,
                lastReadChapterUrl: "https://a.test/5",
                updatedAt: 1000
            })
        )
        await applyRemoteItem(
            pulled({ lastReadChapterNumber: 8, lastReadChapterUrl: "https://b.test/8", lastReadAt: 1900 })
        )
        expect(await db.manga.get(ID)).toMatchObject({
            lastReadChapterNumber: 8,
            lastReadChapterUrl: "https://b.test/8"
        })
        await applyRemoteItem(
            pulled({ lastReadChapterNumber: 9, lastReadChapterUrl: null, lastReadAt: 2500, clientUpdatedAt: 3000 })
        )
        const row = await db.manga.get(ID)
        expect(row?.lastReadChapterNumber).toBe(9)
        expect(row?.lastReadChapterUrl).toBeUndefined()
    })

    it("keeps the link here when the pulled row does not state one", async () => {
        await db.manga.put(
            manga({
                id: ID,
                title: "Linked",
                lastReadChapterNumber: 5,
                lastReadChapterUrl: "https://a.test/5",
                updatedAt: 1000
            })
        )
        await applyRemoteItem(pulled({ lastReadChapterNumber: 5, lastReadAt: 1500 }))
        expect((await db.manga.get(ID))?.lastReadChapterUrl).toBe("https://a.test/5")
    })

    it("takes the link the account keeps with a read number it held back", async () => {
        await setProtected("account", { token: TOKEN, userId: "u1", lastPushAt: 0, invalid: false, shadowReady: true })
        await db.manga.put(manga({ id: ID, title: "Linked", lastReadChapterNumber: 5, updatedAt: 1000 }))
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        await db.manga.update(ID, {
            lastReadChapterNumber: 6,
            lastReadChapterUrl: "https://a.test/6",
            lastReadAt: 4000,
            updatedAt: 4000
        })
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 }),
            "POST /api/sync/v2": () =>
                json({
                    accepted: [ID],
                    rejected: [],
                    invalid: [],
                    adjusted: [
                        {
                            clientId: ID,
                            fields: ["lastReadChapterNumber"],
                            server: pulled({
                                lastReadChapterNumber: 9,
                                lastReadChapterUrl: "https://b.test/9",
                                lastReadAt: 4500,
                                clientUpdatedAt: 4000
                            })
                        }
                    ],
                    serverTime: 5000
                })
        })
        await runAccountSync()
        expect(await db.manga.get(ID)).toMatchObject({
            lastReadChapterNumber: 9,
            lastReadChapterUrl: "https://b.test/9"
        })
        expect(await db.syncShadow.get(ID)).toMatchObject({
            lastReadChapterNumber: 9,
            lastReadChapterUrl: "https://b.test/9"
        })
    })
    it("sends a chapter read here with its number and read time, in the same push", async () => {
        await setProtected("account", { token: TOKEN, userId: "u1", lastPushAt: 0, invalid: false, shadowReady: true })
        await db.manga.put(manga({ id: ID, title: "Linked", lastReadChapterNumber: 5, updatedAt: 1000 }))
        await db.syncShadow.put(toSyncItem((await db.manga.get(ID))!))
        await db.chapters.put({
            id: "mangadex:chapter:link-6",
            mangaId: ID,
            sourceId: "mangadex",
            title: "Chapter 6",
            url: "https://mangadex.org/chapter/link-6",
            sortKey: 6
        })
        await saveProgress({
            mangaId: ID,
            chapterId: "mangadex:chapter:link-6",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 4000
        })
        const pushes: Array<{ items: Array<Record<string, unknown>> }> = []
        routeFetch({
            "GET /api/sync/status": () => json(statusBody),
            "GET /api/sync/v2": () => json({ items: [], nextCursor: null, hasMore: false, serverTime: 5000 }),
            "POST /api/sync/v2": init => {
                const body = JSON.parse(init!.body as string) as { items: Array<Record<string, unknown>> }
                pushes.push(body)
                return json({ accepted: body.items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
            }
        })
        await runAccountSync()
        expect(pushes.flatMap(p => p.items)).toEqual([
            expect.objectContaining({
                clientId: ID,
                patch: true,
                lastReadChapterNumber: 6,
                lastReadChapterUrl: "https://mangadex.org/chapter/link-6",
                lastReadAt: 4000
            })
        ])
    })
})
