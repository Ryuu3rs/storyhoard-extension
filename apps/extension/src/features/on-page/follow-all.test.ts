import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ updateSettings: vi.fn(), recheckTab: vi.fn(), followed: false }))
vi.mock("../../settings", () => ({
    updateSettings: mocks.updateSettings,
    getSettings: async () => ({ autoFollowDetected: mocks.followed })
}))
vi.mock("./tab-updated", () => ({ recheckTab: mocks.recheckTab }))

const { completeFollowAll, followAllHandlers, onPermissionsAdded } = await import("./follow-all")
const { FOLLOW_ALL_INTENT_KEY } = await import("./follow-all-offer")

let store: Record<string, unknown> = {}
const permissions = { contains: vi.fn() }

beforeEach(() => {
    vi.clearAllMocks()
    store = {}
    vi.stubGlobal("browser", {
        permissions,
        storage: {
            local: {
                get: vi.fn(async (key: string) => (key in store ? { [key]: store[key] } : {})),
                remove: vi.fn(async (key: string) => void delete store[key])
            }
        }
    })
    permissions.contains.mockResolvedValue(true)
    mocks.followed = false
    mocks.updateSettings.mockImplementation(async () => void (mocks.followed = true))
    mocks.recheckTab.mockResolvedValue(undefined)
})

const intent = (at = Date.now()) => ({ tabId: 7, at })

describe("finishing the popup's one-click setup", () => {
    it("turns following on and looks at the tab again once all-sites access is held", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent()
        await expect(completeFollowAll()).resolves.toBe(true)
        expect(mocks.updateSettings).toHaveBeenCalledWith({ autoFollowDetected: true })
        expect(mocks.recheckTab).toHaveBeenCalledWith(7)
        expect(store[FOLLOW_ALL_INTENT_KEY]).toBeUndefined()
    })

    it("does nothing without an intent from the popup", async () => {
        await expect(completeFollowAll()).resolves.toBe(false)
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })

    it("drops a stale intent without turning anything on", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent(Date.now() - 10 * 60_000)
        await expect(completeFollowAll()).resolves.toBe(false)
        expect(mocks.updateSettings).not.toHaveBeenCalled()
        expect(store[FOLLOW_ALL_INTENT_KEY]).toBeUndefined()
    })

    it("turns nothing on when the access is not actually held", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent()
        permissions.contains.mockResolvedValue(false)
        await expect(completeFollowAll()).resolves.toBe(false)
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })

    it("runs once when the grant event and the popup's message both arrive", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent()
        onPermissionsAdded({ origins: ["https://*/*"] })
        const reply = await followAllHandlers["source:follow-all"]!({ type: "source:follow-all" }, { sender: {} })
        expect(reply).toEqual({ done: true })
        expect(mocks.updateSettings).toHaveBeenCalledTimes(1)
        expect(mocks.recheckTab).toHaveBeenCalledTimes(1)
    })

    it("answers that it is not done when the run the grant event started could not store it", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent()
        mocks.updateSettings.mockRejectedValue(new Error("the disk is full"))
        onPermissionsAdded({ origins: ["https://*/*"] })
        const reply = await followAllHandlers["source:follow-all"]!({ type: "source:follow-all" }, { sender: {} })
        expect(reply).toEqual({ done: false })
    })

    it("ignores a grant for a single site", async () => {
        store[FOLLOW_ALL_INTENT_KEY] = intent()
        onPermissionsAdded({ origins: ["https://reader.example/*"] })
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(mocks.updateSettings).not.toHaveBeenCalled()
        expect(store[FOLLOW_ALL_INTENT_KEY]).toBeDefined()
    })
})
