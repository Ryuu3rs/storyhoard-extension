import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

const CHAPTER = "https://reader.example/manga/demo-title/chapter-3"
const BARE = "https://reader.example/*"
const WWW = "https://www.reader.example/*"

let held: Set<string>
const order: string[] = []
const permissions = {
    getAll: async () => ({ origins: [...held] }),
    contains: async ({ origins }: { origins: string[] }) => origins.every(origin => held.has(origin)),
    request: vi.fn(),
    remove: vi.fn()
}
let stored: Record<string, unknown>
const storageSet = vi.fn(async (items: Record<string, unknown>) => void Object.assign(stored, items))
const sendMessage = vi.fn()
vi.stubGlobal("browser", {
    runtime: {
        sendMessage,
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions,
    storage: { local: { get: async () => ({ ...stored }), set: storageSet } },
    tabs: { query: async () => [{ id: 7, url: CHAPTER }], create: async () => undefined },
    action: { getBadgeText: async () => "" }
})

type Request = { type: string; grantedOrigins?: string[] }
let turnedOn: unknown
let current: unknown

async function openPopup() {
    const { flushSync, mount } = await import("svelte")
    const { default: Popup } = await import("../entrypoints/popup/App.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    mount(Popup, { target })
    const settle = async () => {
        for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
        flushSync()
    }
    await settle()
    const button = [...target.querySelectorAll("button")].find(b => b.textContent?.trim() === "Turn this site on")!
    order.length = 0
    return {
        target,
        clickTurnOn: async () => {
            press(button)
            const firstCall = order[0]
            await settle()
            return firstCall
        }
    }
}

const turnOnMessage = () =>
    sendMessage.mock.calls.map(([request]) => request as Request).find(request => request.type === "source:turn-on")

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    document.body.innerHTML = ""
    held = new Set()
    stored = {}
    current = { supported: false }
    turnedOn = { ok: true, id: "reader.example", name: "Source 1", updateMode: "auto" }
    permissions.request.mockImplementation(async ({ origins }: { origins: string[] }) => {
        order.push("request")
        for (const origin of origins) held.add(origin)
        return true
    })
    sendMessage.mockImplementation(async (request: Request) => {
        order.push(request.type)
        if (request.type === "source:detect")
            return { ok: true, data: { status: "off", name: "Source 1", permissionOrigins: [BARE, WWW] } }
        if (request.type === "source:turn-on") return { ok: true, data: turnedOn }
        if (request.type === "library:overview") return { ok: true, data: { rows: [], unreadCount: 0, sourceIds: [] } }
        if (request.type === "page:current") return { ok: true, data: current }
        return { ok: true, data: {} }
    })
})
afterEach(() => vi.unstubAllEnvs())

describe("the popup's Turn this site on", { timeout: 30_000 }, () => {
    it("asks for access as the first thing the click does, and names what the click was given", async () => {
        held.add(BARE)
        const popup = await openPopup()

        expect(await popup.clickTurnOn()).toBe("request")
        expect(turnOnMessage()).toMatchObject({ url: CHAPTER, tabId: 7, grantedOrigins: [WWW] })
        expect(popup.target.textContent).toContain("Site turned on.")
    })

    it("is the only thing offered for a chapter of a site that is turned off", async () => {
        current = { supported: true, pageType: "chapter", url: CHAPTER, sourceName: "Source 1" }
        const popup = await openPopup()

        expect(popup.target.textContent).toContain("Turn this site on")
        expect(popup.target.textContent).not.toContain("Add to library")
    })

    it("names nothing as given when all of the access was held before", async () => {
        held = new Set([BARE, WWW])
        const popup = await openPopup()
        await popup.clickTurnOn()

        expect(turnOnMessage()).toMatchObject({ grantedOrigins: [] })
    })

    it("removes no access itself when the turn-on fails, and shows why it failed", async () => {
        held.add(BARE)
        turnedOn = { ok: false, reason: "failed", message: "This site couldn't be turned on. Try again." }
        const popup = await openPopup()
        await popup.clickTurnOn()

        expect(permissions.remove).not.toHaveBeenCalled()
        expect(popup.target.textContent).toContain("This site couldn't be turned on. Try again.")
    })

    it("turns nothing on when the prompt is refused", async () => {
        permissions.request.mockResolvedValue(false)
        const popup = await openPopup()
        await popup.clickTurnOn()

        expect(turnOnMessage()).toBeUndefined()
        expect(permissions.remove).not.toHaveBeenCalled()
        expect(popup.target.textContent).toContain("Permission is needed to read this site.")
    })

    it("on desktop Firefox asks at once, leaves the rest to the background and closes", async () => {
        vi.stubEnv("FIREFOX", "true")
        const close = vi.fn()
        Object.assign(window, { close })
        held.add(BARE)
        const popup = await openPopup()

        expect(await popup.clickTurnOn()).toBe("request")
        expect(storageSet).toHaveBeenCalledWith({
            siteGrantIntent: expect.objectContaining({ kind: "turn-on", origins: [BARE, WWW], granted: [WWW] })
        })
        await vi.waitFor(() => expect(close).toHaveBeenCalled())
        expect(turnOnMessage()).toBeUndefined()
    })

    describe("opened again after Firefox closed it for the prompt", () => {
        const NEEDED = "Permission is needed to read this site."
        const asked = (url: string, minutesAgo = 0) => ({
            siteGrantIntent: { kind: "turn-on", url, origins: [BARE, WWW], at: Date.now() - minutesAgo * 60_000 }
        })

        it("says what is missing when the prompt was refused", async () => {
            stored = asked(CHAPTER)
            expect((await openPopup()).target.textContent).toContain(NEEDED)
        })

        it.each([
            ["the access was given", () => ((held = new Set([BARE, WWW])), asked(CHAPTER))],
            ["it was asked on another page", () => asked("https://other.example/manga/demo/chapter-1")],
            ["it was asked long ago", () => asked(CHAPTER, 10)],
            ["nothing was asked", () => ({})]
        ])("says nothing when %s", async (_name, before) => {
            stored = before()
            expect((await openPopup()).target.textContent).not.toContain(NEEDED)
        })
    })
})
