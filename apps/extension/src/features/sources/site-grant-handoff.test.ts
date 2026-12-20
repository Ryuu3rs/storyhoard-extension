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

const { completeSiteGrant } = await import("./site-grant")
const { SITE_GRANT_INTENT_KEY } = await import("./site-grant-intent")

let store: Record<string, unknown> = {}
const permissions = { contains: vi.fn(), remove: vi.fn() }
const URL_ = "https://reader-demo.example/series/lantern/chapter-3"
const ORIGINS = ["https://reader-demo.example/*", "https://www.reader-demo.example/*"]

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
    mocks.addSourceFromTab.mockResolvedValue({ ok: false, reason: "unverified", message: "no" })
})

describe("Firefox hand-off intents and what an add may give back", () => {
    it("a malformed granted list hands the add nothing to give back", async () => {
        store[SITE_GRANT_INTENT_KEY] = {
            kind: "add",
            url: URL_,
            tabId: 7,
            origins: ORIGINS,
            granted: "x",
            at: Date.now()
        }
        await completeSiteGrant([ORIGINS[1]!])
        expect(mocks.addSourceFromTab.mock.calls[0]?.[0]?.grantedOrigins).toEqual([])
    })

    it("an intent saved by the previous build gives back only what the grant event added", async () => {
        store[SITE_GRANT_INTENT_KEY] = { kind: "add", url: URL_, tabId: 7, origins: ORIGINS, at: Date.now() }
        await completeSiteGrant([ORIGINS[1]!])
        expect(mocks.addSourceFromTab.mock.calls[0]?.[0]?.grantedOrigins).toEqual([ORIGINS[1]])
    })
})
