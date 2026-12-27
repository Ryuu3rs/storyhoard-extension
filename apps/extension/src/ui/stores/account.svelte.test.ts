import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AccountProfile } from "../../features/account-sync/account"

const sendRuntimeMessage = vi.hoisted(() => vi.fn())
const requestSyncData = vi.hoisted(() => vi.fn())
const syncDataSupported = vi.hoisted(() => vi.fn())
vi.mock("../../runtime", async importOriginal => ({
    ...(await importOriginal<typeof import("../../runtime")>()),
    sendRuntimeMessage
}))
vi.mock("../../features/account-sync/sync-data-permission", () => ({ requestSyncData, syncDataSupported }))
vi.stubGlobal("browser", fakeBrowser)

async function freshStore() {
    vi.resetModules()
    return (await import("./account.svelte")).account
}

const linked = (patch: Partial<AccountProfile> = {}) => ({ token: "t", name: "Reader", ...patch }) as AccountProfile

beforeEach(() => {
    fakeBrowser.reset()
    sendRuntimeMessage.mockReset()
    requestSyncData.mockReset().mockResolvedValue(true)
    syncDataSupported.mockReset().mockResolvedValue(true)
    vi.stubGlobal("confirm", () => true)
})

describe("account store", () => {
    it("loads the account and the remembered nudge dismissal", async () => {
        const store = await freshStore()
        await fakeBrowser.storage.local.set({ accountNudgeDismissed: true })
        sendRuntimeMessage.mockResolvedValue(linked())

        expect(store.linked).toBe(false)
        await store.loadAccount()

        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "account:status" })
        expect(store.linked).toBe(true)
        expect(store.nudgeDismissed).toBe(true)
        expect(store.showNudge).toBe(false)
    })

    it("keeps what it had when a status load fails", async () => {
        const store = await freshStore()
        store.profile = linked()
        sendRuntimeMessage.mockRejectedValue(new Error("no background"))

        await store.loadAccount()
        await store.loadSync()
        await store.loadAniList()

        expect(store.profile?.name).toBe("Reader")
        expect(store.syncStatus).toBeUndefined()
        expect(store.anilistStatus).toBeUndefined()
    })

    it("counts sync as in use for any linked service", async () => {
        const store = await freshStore()
        expect(store.syncInUse).toBe(false)
        sendRuntimeMessage.mockResolvedValueOnce({ hasToken: true, autoSync: false, gistId: "g" })
        await store.loadSync()
        expect(store.syncInUse).toBe(true)

        store.syncStatus = undefined
        sendRuntimeMessage.mockResolvedValueOnce({ hasToken: true, autoSync: true, syncMembership: false })
        await store.loadAniList()
        expect(store.syncInUse).toBe(true)
    })

    it("fills the Gist ID field from the status unless asked to keep what was typed", async () => {
        const store = await freshStore()
        sendRuntimeMessage.mockResolvedValue({ hasToken: true, autoSync: false, gistId: "saved" })
        await store.loadSync()
        expect(store.gistIdInput).toBe("saved")

        store.gistIdInput = "typing"
        await store.loadSync(true)
        expect(store.gistIdInput).toBe("typing")
        await store.loadSync()
        expect(store.gistIdInput).toBe("saved")
    })

    it("pushes and pulls the gist, reloading after a pull while still busy", async () => {
        const store = await freshStore()
        sendRuntimeMessage.mockImplementation(async (message: { type: string }) =>
            message.type === "sync:push"
                ? { gistId: "abc" }
                : message.type === "sync:pull"
                  ? { manga: 2, chapters: 9, leftOut: 1 }
                  : { hasToken: true, autoSync: false, gistId: "abc" }
        )
        await store.pushGist()
        expect(requestSyncData).toHaveBeenCalled()
        expect(store.gistMessage).toBe("Pushed to gist abc.")
        expect(store.gistIdInput).toBe("abc")

        let busyDuringReload: boolean | undefined
        await store.pullGist(async () => {
            busyDuringReload = store.gistBusy
        })
        expect(busyDuringReload).toBe(true)
        expect(store.gistMessage).toBe(
            "Pulled 2 manga and 9 chapters. 1 value could not be read and was left out; its title was kept."
        )
        expect(store.gistBusy).toBe(false)

        sendRuntimeMessage.mockRejectedValue(new Error("Bad credentials"))
        const afterPull = vi.fn(async () => {})
        await store.pullGist(afterPull)
        expect(afterPull).not.toHaveBeenCalled()
        expect(store.gistMessage).toBe("Bad credentials")
    })

    it("says what a pull could not read, and that the automatic save stays on hold for it", async () => {
        const store = await freshStore()
        sendRuntimeMessage.mockImplementation(async (message: { type: string }) =>
            message.type === "sync:pull"
                ? { manga: 2, chapters: 9, skipped: [{}, {}] }
                : { hasToken: true, autoSync: true, gistId: "abc", heldBack: true }
        )
        await store.pullGist(async () => {})
        expect(store.gistMessage).toBe(
            "Pulled 2 manga and 9 chapters. 2 skipped (invalid records). " +
                "Auto-sync stays on hold, because not all of the gist could be read. Push to replace it."
        )
    })

    it("asks before a push by hand replaces a copy another device may have written, and only then", async () => {
        const store = await freshStore()
        const ask = vi.fn(() => false)
        vi.stubGlobal("confirm", ask)
        sendRuntimeMessage.mockResolvedValue({ gistId: "abc", hasToken: true, autoSync: true })

        store.syncStatus = { hasToken: true, autoSync: true, gistId: "abc", heldBack: true }
        await store.pushGist()
        expect(ask).toHaveBeenCalledTimes(1)
        expect(sendRuntimeMessage).not.toHaveBeenCalled()

        ask.mockReturnValue(true)
        await store.pushGist()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "sync:push" })

        await store.pushGist()
        expect(ask).toHaveBeenCalledTimes(2)
    })

    it("asks for the data permission before linking, then clears the pasted token", async () => {
        const store = await freshStore()
        store.linkToken = "  device-token  "
        sendRuntimeMessage.mockResolvedValue(linked({ name: "Kai", lastSyncAt: 1 }))

        await store.link()

        expect(requestSyncData).toHaveBeenCalledBefore(sendRuntimeMessage)
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "account:link", token: "device-token" })
        expect(store.linkToken).toBe("")
        expect(store.message).toBe("Linked as Kai. First sync done.")
        expect(store.busy).toBe(false)
    })

    it("does nothing for an empty token and reports a failed link", async () => {
        const store = await freshStore()
        store.linkToken = "   "
        await store.link()
        expect(sendRuntimeMessage).not.toHaveBeenCalled()

        store.linkToken = "weeb_full_length_token"
        sendRuntimeMessage.mockRejectedValue(new Error("Token rejected"))
        await store.link()
        expect(store.message).toBe("Token rejected")
        expect(store.linkToken).toBe("weeb_full_length_token")
        expect(store.busy).toBe(false)
    })

    describe("link failure wording", () => {
        const MALFORMED = "That doesn't look like a full link token. Copy it again from weeb.ltd/account."
        const noRawText = (message: string) => {
            expect(message).not.toMatch(/[[{]"|too_small|too_big|invalid_format|"code"|TypeError|Failed to fetch/)
            expect(message).not.toMatch(/[--]/)
        }

        it("stops a token cut short when copied before asking for any permission or sending it", async () => {
            const store = await freshStore()
            store.linkToken = "weeb_ab"
            await store.link()
            expect(store.message).toBe(MALFORMED)
            expect(requestSyncData).not.toHaveBeenCalled()
            expect(sendRuntimeMessage).not.toHaveBeenCalled()
            expect(store.linkToken).toBe("weeb_ab")
        })

        it("words the background refusing a malformed token the same way", async () => {
            const store = await freshStore()
            const { RuntimeRequestError } = await import("../../runtime")
            store.linkToken = "weeb_full_length_token"
            sendRuntimeMessage.mockRejectedValue(
                new RuntimeRequestError({
                    code: "INVALID_REQUEST",
                    message: "The token is too short.",
                    field: "token",
                    reason: "too_short"
                })
            )
            await store.link()
            expect(store.message).toBe(MALFORMED)
        })

        it("says a token the site refused is no longer valid", async () => {
            const store = await freshStore()
            const { RuntimeRequestError } = await import("../../runtime")
            store.linkToken = "weeb_revoked_token_123"
            sendRuntimeMessage.mockRejectedValue(
                new RuntimeRequestError({ code: "ACCOUNT_AUTH", message: "This link token is no longer valid." })
            )
            await store.link()
            expect(store.message).toBe("This link token is no longer valid.")
        })

        it("says the site could not be reached, never the browser's fetch error", async () => {
            const store = await freshStore()
            const { RuntimeRequestError } = await import("../../runtime")
            store.linkToken = "weeb_full_length_token"
            sendRuntimeMessage.mockRejectedValue(
                new RuntimeRequestError({
                    code: "NETWORK",
                    message: "Could not reach weeb.ltd. Check your connection and try again."
                })
            )
            await store.link()
            expect(store.message).toBe("Could not reach weeb.ltd. Check your connection and try again.")

            vi.spyOn(console, "warn").mockImplementation(() => {})
            for (const raw of [
                new RuntimeRequestError({ code: "REQUEST_FAILED", message: "TypeError: Failed to fetch" }),
                new Error("NetworkError when attempting to fetch resource."),
                new Error("Could not establish connection. Receiving end does not exist.")
            ]) {
                sendRuntimeMessage.mockRejectedValueOnce(raw)
                await store.link()
                expect(store.message).toBe("Could not link this device. Try again in a moment.")
                noRawText(store.message)
            }
        })

        it("says the link may have gone through when the background was stopped before it answered", async () => {
            const store = await freshStore()
            vi.spyOn(console, "warn").mockImplementation(() => {})
            store.linkToken = "weeb_full_length_token"
            sendRuntimeMessage.mockRejectedValueOnce(
                new Error(
                    "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"
                )
            )
            await store.link()
            expect(store.message).toContain("this may or may not have gone through")
            expect(store.linkToken).toBe("weeb_full_length_token")
            noRawText(store.message)
        })
    })

    it("reloads after a sync while still busy, and words each sync problem", async () => {
        const store = await freshStore()
        let busyDuringReload: boolean | undefined
        const reload = vi.fn(async () => {
            busyDuringReload = store.busy
        })
        sendRuntimeMessage.mockResolvedValue(linked({ itemCount: 12 }))
        await store.syncNow(reload)
        expect(busyDuringReload).toBe(true)
        expect(store.message).toBe("Synced 12 titles.")

        sendRuntimeMessage.mockResolvedValue(linked({ syncProblem: "suspended" }))
        await store.syncNow(reload)
        expect(store.message).toContain("suspended")

        sendRuntimeMessage.mockResolvedValue(linked({ invalid: true }))
        await store.syncNow(reload)
        expect(store.message).toContain("revoked")
        expect(store.busy).toBe(false)
    })

    it("names what the account refused, each once", async () => {
        const store = await freshStore()
        store.profile = linked()
        expect(store.notTaken).toBe("")
        const long = "x".repeat(301)
        store.profile = linked({
            notTaken: [
                { title: "Harbor", field: "notes" },
                { title: long, field: "title" },
                { title: long, field: "normalizedTitle" }
            ]
        })
        expect(store.notTaken).toBe(
            `Only on this device, because your account finds it too long or not valid: the note of "Harbor", the name of "${"x".repeat(60)}...".`
        )
    })

    it("cuts a refused name between characters and counts the values it does not name", async () => {
        const store = await freshStore()
        const title = `${"n".repeat(59)}\u{1F600} and more`
        store.profile = linked({ notTaken: [{ title, field: "notes" }], notTakenMore: 5 })
        expect(store.notTaken).toMatch(/: the note of "n{59}\u{1F600}\.\.\." and 5 more\.$/u)
    })

    it("unlinks only when confirmed", async () => {
        const store = await freshStore()
        store.profile = linked()
        vi.stubGlobal("confirm", () => false)
        await store.unlink()
        expect(sendRuntimeMessage).not.toHaveBeenCalled()

        vi.stubGlobal("confirm", () => true)
        sendRuntimeMessage.mockResolvedValue({})
        await store.unlink()
        expect(store.linked).toBe(false)
        expect(store.message).toBe("Unlinked.")
    })

    it("stays linked and says so when the unlink failed", async () => {
        const store = await freshStore()
        store.profile = linked()
        sendRuntimeMessage.mockRejectedValue(new Error("QuotaExceededError: full"))
        vi.spyOn(console, "warn").mockImplementation(() => {})
        await store.unlink()
        expect(store.linked).toBe(true)
        expect(store.message).toBe("This device could not be unlinked. Try again in a moment.")
    })

    it("shows the wallet balance only while linked", async () => {
        const store = await freshStore()
        store.walletBalance = 40
        await store.refreshWallet()
        expect(store.walletBalance).toBe(0)
        expect(sendRuntimeMessage).not.toHaveBeenCalled()

        store.profile = linked()
        sendRuntimeMessage.mockResolvedValue({ linked: true, balance: 25 })
        await store.refreshWallet()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "account:wallet" })
        expect(store.walletBalance).toBe(25)

        sendRuntimeMessage.mockRejectedValue(new Error("offline"))
        await store.refreshWallet()
        expect(store.walletBalance).toBe(0)
    })

    it("remembers a dismissed nudge", async () => {
        const store = await freshStore()
        expect(store.showNudge).toBe(true)
        store.dismissNudge()
        expect(store.showNudge).toBe(false)
        await vi.waitFor(async () =>
            expect((await fakeBrowser.storage.local.get("accountNudgeDismissed"))["accountNudgeDismissed"]).toBe(true)
        )
    })

    it("syncs a linked account once the data permission is allowed", async () => {
        const store = await freshStore()
        requestSyncData.mockResolvedValue(false)
        await store.allowSyncData()
        expect(store.syncDataGranted).toBe(false)

        store.profile = linked()
        requestSyncData.mockResolvedValue(true)
        sendRuntimeMessage.mockResolvedValue(linked({ itemCount: 3 }))
        await store.allowSyncData()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "account:sync" })
        expect(store.profile?.itemCount).toBe(3)

        sendRuntimeMessage.mockRejectedValue(new Error("offline"))
        await store.allowSyncData()
        expect(store.profile?.itemCount).toBe(3)
    })

    it("tells a Firefox that cannot be asked apart from the reader saying no", async () => {
        const store = await freshStore()
        requestSyncData.mockResolvedValue(false)
        await store.allowSyncData()
        expect(store.syncDataUnsupported).toBe(false)

        syncDataSupported.mockResolvedValue(false)
        await store.allowSyncData()
        expect(store.syncDataUnsupported).toBe(true)
        expect(sendRuntimeMessage).not.toHaveBeenCalled()
    })
})
