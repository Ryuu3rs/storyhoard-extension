import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SyncItem } from "./account"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)
vi.stubGlobal("confirm", () => true)

const { _resetProtectedStoreForTests } = await import("../../core/protected-store")
const { db, trackAllTitles } = await import("../../core/db/database")
const { updateAccountProfile } = await import("./account")
const { runAccountSync, accountHandlers } = await import("./account-handlers")
const { account: page } = await import("../../ui/stores/account.svelte")

// What the account buttons say, with the background's real sync behind them and a site that answers late or not.

const TOKEN = "weeb_test_token_1234567890"
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
const title = (name: string): LibraryManga => ({
    id: `reader.example:manga:${name}`,
    title: name,
    normalizedTitle: name,
    sourceId: "reader.example",
    sourceUrl: `https://reader.example/manga/${name}`,
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1000
})
const add = (name: string) => trackAllTitles(() => db.manga.put(title(name)))
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

let onAccount: Set<string>
let pullStatus: number
let siteAnswers: Promise<void>

beforeEach(async () => {
    await _resetProtectedStoreForTests()
    fakeBrowser.reset()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    onAccount = new Set()
    pullStatus = 200
    siteAnswers = Promise.resolve()
    fetchMock.mockImplementation(async (input, init) => {
        const { pathname } = new URL(String(input))
        if (pathname === "/api/sync/status")
            return json({ userId: "u1", name: "Kai", image: null, itemCount: onAccount.size })
        if (pathname !== "/api/sync/v2") throw new Error(`unexpected ${pathname}`)
        if ((init?.method ?? "GET") === "GET") {
            await siteAnswers
            if (pullStatus !== 200) return json({ error: "Internal Server Error" }, pullStatus)
            return json({ items: [], nextCursor: "c1", hasMore: false, serverTime: 5000 })
        }
        const { items } = JSON.parse(init!.body as string) as { items: SyncItem[] }
        for (const item of items) onAccount.add(item.clientId)
        return json({ accepted: items.map(i => i.clientId), rejected: [], invalid: [], serverTime: 5000 })
    })
    vi.spyOn(fakeBrowser.runtime, "sendMessage").mockImplementation((async (request: { type: "account:sync" }) => ({
        ok: true,
        data: await accountHandlers[request.type]!(
            request as never,
            { sender: { url: fakeBrowser.runtime.getURL("/app.html") } } as never
        )
    })) as never)
})

function siteWaits(): () => void {
    let answer = () => {}
    siteAnswers = new Promise(resolve => (answer = resolve))
    return answer
}

describe("linking this device", () => {
    async function link(): Promise<string> {
        page.linkToken = TOKEN
        await page.link()
        return page.message
    }

    it("says the first sync is done once the library is on the account", async () => {
        await add("night")
        expect(await link()).toBe("Linked as Kai. First sync done.")
        expect(onAccount.size).toBe(1)
    })

    it("says the first sync failed when it did", async () => {
        await add("night")
        pullStatus = 500
        expect(await link()).toBe("Linked as Kai. Sync failed. It will try again on its own.")
        expect(onAccount.size).toBe(0)
    })

    it("does not say the first sync is done while an earlier one still keeps it waiting", async () => {
        await updateAccountProfile({ token: "weeb_other_token_123456789", userId: "u0", lastSyncAt: 4000 })
        await add("night")
        const answer = siteWaits()
        const earlier = runAccountSync()
        await settle()
        const said = await link()
        expect(onAccount.size).toBe(0)
        expect(said).toBe("Linked as Kai. The first sync is still running.")
        answer()
        await earlier
        expect(onAccount.size).toBe(1)
    })
})

describe("Sync now while an earlier sync still waits for the site", () => {
    it("answers when the titles are on the account, those added meanwhile too", async () => {
        await updateAccountProfile({ token: TOKEN, userId: "u1", shadowReady: true })
        await add("night")
        const answer = siteWaits()
        const earlier = runAccountSync()
        await settle()
        await add("day")
        const pressed = page.syncNow(async () => undefined)
        await settle()
        expect(page.message).toBe("")
        expect(page.busy).toBe(true)
        answer()
        await pressed
        await earlier
        expect(onAccount.size).toBe(2)
        expect(page.message).toMatch(/^Synced \d titles\.$/)
    })

    it("says that nothing was synced when the device was unlinked meanwhile", async () => {
        await updateAccountProfile({ token: TOKEN, userId: "u1", shadowReady: true })
        const answer = siteWaits()
        const earlier = runAccountSync()
        await settle()
        const pressed = page.syncNow(async () => undefined)
        await page.unlink()
        answer()
        await pressed
        await earlier
        expect(page.message).toBe("This device is not linked to a weeb.ltd account, so nothing was synced.")
    })
})
