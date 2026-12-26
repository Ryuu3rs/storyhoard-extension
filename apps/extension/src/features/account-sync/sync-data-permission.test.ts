import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests, setProtected } from "../../core/protected-store"

const contains = vi.fn<(permissions: unknown) => Promise<boolean>>()
const request = vi.fn<(permissions: unknown) => Promise<boolean>>()
const getAll = vi.fn<() => Promise<Record<string, string[]>>>()
vi.stubGlobal("browser", { ...fakeBrowser, permissions: { contains, request, getAll } })
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { db } = await import("../../core/db/database")
const { runAccountSync } = await import("./account-handlers")
const { runAniListSync, removeFromAniList } = await import("../anilist/handlers")
const { pushToGist } = await import("../data-sync/sync")
const { requestSyncData, syncDataAllowed, syncDataSupported } = await import("./sync-data-permission")

const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })

beforeEach(async () => {
    fakeBrowser.reset()
    contains.mockReset()
    request.mockReset()
    getAll.mockReset()
    fetchMock.mockReset()
    fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        if (url.pathname === "/api/sync/v2" && init?.method === "POST") {
            return json({ accepted: [], rejected: [], invalid: [], serverTime: 1 })
        }
        if (url.pathname === "/api/sync/v2") return json({ items: [], nextCursor: null, hasMore: false, serverTime: 1 })
        if (url.pathname === "/api/sync/status") return json({ userId: "u1", name: null, image: null, itemCount: 0 })
        return json({ data: {} })
    })
    await db.manga.clear()
    await db.manga.put({
        id: "site-a:manga:1",
        title: "A Title",
        normalizedTitle: "a title",
        sourceId: "site-a",
        sourceUrl: "https://site-a.example/t/1",
        mangaUrl: "https://site-a.example/t/1",
        authors: [],
        status: "ongoing",
        anilistId: 7,
        lastReadChapterNumber: 3,
        addedAt: 1,
        updatedAt: 2
    } as LibraryManga)
    await _resetProtectedStoreForTests()
    await setProtected("account", { token: "weeb_test_token_1234567890", invalid: false, lastPushAt: 0, lastSyncAt: 0 })
    await setProtected("syncConfig", { token: "gh-token", autoSync: true })
    await setProtected("anilistConfig", { token: "al-token", autoSync: true, syncMembership: true })
})

afterEach(() => vi.unstubAllEnvs())

describe("sync on Firefox waits for the browsingActivity data permission", () => {
    beforeEach(() => vi.stubEnv("BROWSER", "firefox"))

    it("asks Firefox for browsing activity only", async () => {
        contains.mockResolvedValue(false)
        expect(await syncDataAllowed()).toBe(false)
        expect(contains).toHaveBeenCalledWith({ data_collection: ["browsingActivity"] })
    })

    it("account sync sends nothing and says why, and still reads the account's analytics opt-out", async () => {
        contains.mockResolvedValue(false)
        const profile = await runAccountSync()
        const calls = fetchMock.mock.calls.map(([url, init]) => ({
            path: new URL(String(url)).pathname,
            method: (init as RequestInit | undefined)?.method ?? "GET",
            body: (init as RequestInit | undefined)?.body
        }))
        expect(calls).toEqual([{ path: "/api/sync/status", method: "GET", body: undefined }])
        expect(profile.syncProblem).toBe("permission")
    })

    it("the GitHub backup sends nothing", async () => {
        contains.mockResolvedValue(false)
        await expect(pushToGist({ manga: [] })).rejects.toThrow(/Firefox/)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("AniList list sync and removal send nothing", async () => {
        contains.mockResolvedValue(false)
        await runAniListSync()
        await removeFromAniList(7, "site-a:manga:1")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("AniList removal goes out once Firefox allows it", async () => {
        contains.mockResolvedValue(true)
        await db.manga.clear()
        const pauses = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => run()) as never)
        await removeFromAniList(7, "site-a:manga:1")
        pauses.mockRestore()
        expect(fetchMock).toHaveBeenCalled()
    })

    it("account sync runs once Firefox allows it", async () => {
        contains.mockResolvedValue(true)
        const profile = await runAccountSync()
        expect(fetchMock).toHaveBeenCalled()
        expect(profile.syncProblem).toBeUndefined()
    })

    it("folds a host grant into the same prompt", async () => {
        request.mockResolvedValue(true)
        await requestSyncData(["https://api.github.com/*"])
        expect(request).toHaveBeenCalledTimes(1)
        expect(request).toHaveBeenCalledWith({
            data_collection: ["browsingActivity"],
            origins: ["https://api.github.com/*"]
        })
    })
})

describe("a permission request that fails on Firefox is not the reader saying no", () => {
    beforeEach(() => vi.stubEnv("BROWSER", "firefox"))

    it("goes by what Firefox holds when the request throws", async () => {
        request.mockRejectedValue(new Error("May only request permissions from a user input handler"))
        contains.mockResolvedValue(true)
        expect(await requestSyncData()).toBe(true)

        contains.mockResolvedValue(false)
        expect(await requestSyncData()).toBe(false)
    })

    it("takes the reader's no as it is", async () => {
        request.mockResolvedValue(false)
        expect(await requestSyncData()).toBe(false)
        expect(contains).not.toHaveBeenCalled()
    })

    it("tells a Firefox without data permissions by the key its getAll leaves out", async () => {
        getAll.mockResolvedValue({ permissions: [], origins: [] })
        expect(await syncDataSupported()).toBe(false)
        getAll.mockResolvedValue({ permissions: [], origins: [], data_collection: [] })
        expect(await syncDataSupported()).toBe(true)
        getAll.mockRejectedValue(new Error("no answer"))
        expect(await syncDataSupported()).toBe(true)
    })

    it("still sends nothing where Firefox cannot be asked", async () => {
        request.mockRejectedValue(new Error("data_collection is not supported"))
        contains.mockRejectedValue(new Error("data_collection is not supported"))
        getAll.mockResolvedValue({ permissions: [], origins: [] })
        expect(await requestSyncData()).toBe(false)
        expect((await runAccountSync()).syncProblem).toBe("permission")
        await expect(pushToGist({ manga: [] })).rejects.toThrow(/Firefox/)
        expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(["/api/sync/status"])
    })
})

describe("sync on Chrome", () => {
    beforeEach(() => vi.stubEnv("BROWSER", "chrome"))

    it("needs no data permission", async () => {
        expect(await syncDataAllowed()).toBe(true)
        expect(contains).not.toHaveBeenCalled()
        expect(await requestSyncData()).toBe(true)
        expect(request).not.toHaveBeenCalled()
        expect(await syncDataSupported()).toBe(true)
        expect(getAll).not.toHaveBeenCalled()
    })
})
