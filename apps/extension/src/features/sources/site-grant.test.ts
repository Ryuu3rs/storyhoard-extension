import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
    addSourceFromTab: vi.fn(),
    turnOnSiteFromTab: vi.fn(),
    captureChapter: vi.fn()
}))
vi.mock("./add-source-handlers", () => ({
    addSourceFromTab: mocks.addSourceFromTab,
    turnOnSiteFromTab: mocks.turnOnSiteFromTab
}))
vi.mock("../on-page/capture", () => ({ captureChapter: mocks.captureChapter }))

const { completeSiteGrant, onSiteGrantAdded } = await import("./site-grant")
const { SITE_GRANT_INTENT_KEY, liveSiteGrantIntent } = await import("./site-grant-intent")

let store: Record<string, unknown> = {}
const permissions = { contains: vi.fn(), remove: vi.fn() }
const URL_ = "https://reader-demo.example/series/lantern/chapter-3"
const ORIGINS = ["https://reader-demo.example/*"]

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
    permissions.remove.mockResolvedValue(true)
    mocks.addSourceFromTab.mockResolvedValue({ ok: true, id: "site", name: "Site", updateMode: "auto" })
    mocks.turnOnSiteFromTab.mockResolvedValue({ ok: true, id: "site", name: "Site", updateMode: "auto" })
    mocks.captureChapter.mockResolvedValue(undefined)
})

const intent = (kind: "add" | "turn-on", at = Date.now()) => ({ kind, url: URL_, tabId: 7, origins: ORIGINS, at })

describe("finishing a site the popup asked access for", () => {
    it("adds the site once access is held, as a grant the add may give back, and records the page", async () => {
        store[SITE_GRANT_INTENT_KEY] = { ...intent("add"), granted: ORIGINS }
        await expect(completeSiteGrant()).resolves.toBe(true)
        expect(mocks.addSourceFromTab).toHaveBeenCalledWith({ url: URL_, tabId: 7, grantedOrigins: ORIGINS })
        expect(mocks.captureChapter).toHaveBeenCalledWith(URL_)
        expect(store[SITE_GRANT_INTENT_KEY]).toBeUndefined()
    })

    it("turns a switched-off site back on", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("turn-on")
        await expect(completeSiteGrant()).resolves.toBe(true)
        expect(mocks.turnOnSiteFromTab).toHaveBeenCalledWith({ url: URL_, tabId: 7 })
        expect(mocks.addSourceFromTab).not.toHaveBeenCalled()
    })

    it("does not record the page again when the add carried the visit over", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("add")
        mocks.addSourceFromTab.mockResolvedValue({ ok: true, id: "site", carriedOver: true })
        await completeSiteGrant()
        expect(mocks.captureChapter).not.toHaveBeenCalled()
    })

    it("hands the turn-on the access the click was given, to give back if it fails", async () => {
        store[SITE_GRANT_INTENT_KEY] = { ...intent("turn-on"), granted: ORIGINS }
        mocks.turnOnSiteFromTab.mockResolvedValue({ ok: false, reason: "failed", message: "no" })
        await expect(completeSiteGrant()).resolves.toBe(false)
        expect(mocks.turnOnSiteFromTab).toHaveBeenCalledWith({ url: URL_, tabId: 7, grantedOrigins: ORIGINS })
    })

    it("does nothing when the access is not held, the intent is stale, or there is none", async () => {
        await expect(completeSiteGrant()).resolves.toBe(false)
        store[SITE_GRANT_INTENT_KEY] = intent("add", Date.now() - 10 * 60_000)
        await expect(completeSiteGrant()).resolves.toBe(false)
        store[SITE_GRANT_INTENT_KEY] = intent("add")
        permissions.contains.mockResolvedValue(false)
        await expect(completeSiteGrant()).resolves.toBe(false)
        expect(mocks.addSourceFromTab).not.toHaveBeenCalled()
        expect(store[SITE_GRANT_INTENT_KEY]).toBeUndefined()
    })

    it("runs once when two grant events arrive for one prompt", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("add")
        onSiteGrantAdded({ origins: ORIGINS })
        onSiteGrantAdded({ origins: ["https://reader-demo.example/*", "https://www.reader-demo.example/*"] })
        await completeSiteGrant()
        expect(mocks.addSourceFromTab).toHaveBeenCalledTimes(1)
    })

    it("leaves the intent alone for a grant of other sites", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("add")
        await expect(completeSiteGrant(["https://other.example/*"])).resolves.toBe(false)
        expect(mocks.addSourceFromTab).not.toHaveBeenCalled()
        expect(store[SITE_GRANT_INTENT_KEY]).toBeDefined()
    })

    it("keeps access the site already has on when the turn-on finds it on", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("turn-on")
        mocks.turnOnSiteFromTab.mockResolvedValue({ ok: false, reason: "not-off", message: "on" })
        await expect(completeSiteGrant(ORIGINS)).resolves.toBe(false)
        expect(permissions.remove).not.toHaveBeenCalled()
    })

    it("keeps access a wider grant gave when a leftover turn-on fails", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("turn-on")
        mocks.turnOnSiteFromTab.mockResolvedValue({ ok: false, reason: "failed", message: "no" })
        await expect(completeSiteGrant([...ORIGINS, "https://other.example/*"])).resolves.toBe(false)
        expect(permissions.remove).not.toHaveBeenCalled()
    })

    it("ignores a grant with no origins", async () => {
        store[SITE_GRANT_INTENT_KEY] = intent("add")
        onSiteGrantAdded({})
        onSiteGrantAdded({ origins: [] })
        await Promise.resolve()
        expect(store[SITE_GRANT_INTENT_KEY]).toBeDefined()
    })
})

describe("reading the popup's intent", () => {
    const now = 1_000_000
    it("keeps a fresh, well-formed intent", () => {
        expect(liveSiteGrantIntent({ kind: "add", url: URL_, origins: ORIGINS, at: now - 1000 }, now)).toEqual({
            kind: "add",
            url: URL_,
            origins: ORIGINS,
            at: now - 1000
        })
    })
    it("refuses a stale, future or malformed intent", () => {
        for (const value of [
            null,
            "x",
            { kind: "add", url: URL_, origins: ORIGINS, at: now - 6 * 60_000 },
            { kind: "add", url: URL_, origins: ORIGINS, at: now + 1 },
            { kind: "remove", url: URL_, origins: ORIGINS, at: now },
            { kind: "add", url: URL_, origins: [], at: now },
            { kind: "add", url: URL_, origins: [1], at: now },
            { kind: "add", url: URL_, origins: ORIGINS, at: now, tabId: "7" },
            { kind: "add", origins: ORIGINS, at: now }
        ]) {
            expect(liveSiteGrantIntent(value, now)).toBeUndefined()
        }
    })
})
