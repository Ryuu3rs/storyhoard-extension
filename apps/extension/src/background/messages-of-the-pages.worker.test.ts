import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { moveClockTo } from "../test-support/skip-pauses"
import { quiet, rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// Messages of the app's own pages that no other test sends with their answer looked at, on the real background.
type Row = Record<string, any>
const COMMUNITY = "community.example"
const [one, two] = [siteOf("plain", "one"), siteOf("dot", "two")]

let asked: { url: URL; body: Row }[] = []
let communityIsUp = true
const community = (path: string): unknown => {
    if (path === "/register") return { userId: "member", secret: "secret" }
    if (path === "/events") return { rank: 7, recommendations: [], newAchievements: [] }
    if (path === "/announcements") return { announcements: [{ id: "a", title: "News", body: "Text" }] }
    return {}
}

async function start(device?: SavedDevice): Promise<WholeWorker> {
    const load = async () => {
        vi.stubEnv("VITE_COMMUNITY_API_URL", `https://${COMMUNITY}`)
        const web = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
            const url = new URL(input instanceof Request ? input.url : String(input))
            asked.push({ url, body: JSON.parse(String(init.body ?? "{}")) as Row })
            if (url.host !== COMMUNITY) return web(input as never, init)
            return communityIsUp ? Response.json(community(url.pathname)) : new Response("", { status: 500 })
        })
        return import("../../entrypoints/background")
    }
    const page = webOf(
        [one, two],
        site => site.before,
        () => true
    )
    const api = (url: URL) =>
        url.pathname === "/api/ext/redeem" ? { deviceToken: "made-up-token", handle: "merlin" } : undefined
    return startWorker(load, { page, api }, device)
}
async function withTitles(): Promise<WholeWorker> {
    const worker = await start()
    for (const site of [one, two]) {
        const at = site.at(site.before[0]![0])
        await worker.visit(at)
        await worker.add(at)
    }
    asked = []
    return worker
}
const sentTo = (path: string) => asked.filter(({ url }) => url.pathname === path)

beforeEach(() => {
    asked = []
    communityIsUp = true
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {})
})
afterEach(() => vi.unstubAllEnvs())

describe("a message of the app's own pages", { timeout: 60_000 }, () => {
    it("handoff:cancel forgets the account that waits to be linked, also for the next background", async () => {
        const worker = await start()
        const website = { url: "https://weeb.ltd/welcome", tab: { id: 1 } }
        // Off in every build so far, and no page can turn it on.
        await fakeBrowser.storage.local.set({ settings: { linkHandoff: true } })
        const { nonce } = await worker.ask({ type: "handoff:hello" }, website)
        await worker.ask({ type: "handoff:code", nonce, code: "code" }, website)
        expect(await worker.ask({ type: "handoff:pending" })).toEqual({ handle: "merlin" })

        await expect(worker.ask({ type: "handoff:cancel" }, website)).rejects.toThrow("not allowed")
        expect(await worker.ask({ type: "handoff:pending" })).toEqual({ handle: "merlin" })
        await worker.ask({ type: "handoff:cancel" })
        expect(await worker.ask({ type: "handoff:pending" })).toEqual({ handle: null })
        expect(await worker.ask({ type: "handoff:confirm", handle: "merlin" })).toEqual({ linked: false, handle: "" })
        const next = await start(await worker.save())
        expect(await next.ask({ type: "handoff:confirm", handle: "merlin" })).toEqual({ linked: false, handle: "" })
    })

    it("anilist:link and its answer are for the app's own pages, and well-formed", async () => {
        const worker = await start()
        const answer = { type: "anilist:link-answer", mangaId: "t", from: 7, to: 8, answer: "change" }
        for (const url of [one.at("12"), "https://weeb.ltd/welcome"]) {
            for (const message of [{ type: "anilist:link", mangaId: "t" }, answer]) {
                await expect(worker.ask(message, { url, tab: { id: 1 } })).rejects.toThrow("not allowed")
            }
        }
        expect(await worker.ask({ type: "anilist:link", mangaId: "t" })).toBeNull()
        expect(await worker.ask(answer)).toEqual({ question: null })
        for (const wrong of [{ mangaId: "" }, { from: 0 }, { to: 1.5 }, { to: "8" }, { answer: "drop" }]) {
            await expect(worker.ask({ ...answer, ...wrong })).rejects.toThrow()
        }
    })

    it("community:sync sends what was read once, and nothing without the reader's yes", async () => {
        const worker = await withTitles()
        await worker.ask({ type: "community:sync" })
        expect(asked).toEqual([])

        await worker.ask({ type: "community:toggle", enabled: true })
        await quiet()
        asked = []
        await worker.visit(one.at("12"))
        await worker.ask({ type: "community:sync" })
        expect(sentTo("/events").flatMap(({ body }) => body["events"])).toMatchObject([
            { type: "chapter_read", mangaTitle: one.title, chapter: "12" }
        ])
        expect(await worker.ask({ type: "community:status" })).toMatchObject({ communityRank: 7 })
        await worker.ask({ type: "community:sync" })
        expect(sentTo("/events")).toHaveLength(1)
    })

    it("community:announcements names only the browser and the version, and is empty when no answer comes", async () => {
        const worker = await start()
        expect(await worker.ask({ type: "community:announcements" })).toMatchObject([{ id: "a" }])
        expect(sentTo("/announcements").map(({ url }) => [...url.searchParams.keys()])).toEqual([
            ["browser", "version"]
        ])
        communityIsUp = false
        expect(await worker.ask({ type: "community:announcements" })).toEqual([])
    })

    it("analytics:summary counts the last thirty days, or as many as asked for", async () => {
        const worker = await withTitles()
        const summary = (days?: number) => worker.ask({ type: "analytics:summary", ...(days ? { days } : {}) })
        const opened = () => worker.ask({ type: "analytics:record", event: "reader_opened" })
        await opened()
        expect(await summary()).toMatchObject({
            days: 30,
            readerOpened: 1,
            statusBreakdown: [{ status: "unknown", count: 2 }]
        })
        moveClockTo(Date.now() + 10 * 24 * 60 * 60_000)
        await opened()
        expect(await summary()).toMatchObject({ days: 30, readerOpened: 2 })
        expect(await summary(7)).toMatchObject({ days: 7, readerOpened: 1 })
    })

    it("source:find-availability tells whether a site can be searched for the reader's titles", async () => {
        const worker = await withTitles()
        const ids = rowsOf<Row>(await worker.save(), "manga").map(({ sourceId }) => sourceId)
        const said = (sourceId: string) => worker.ask({ type: "source:find-availability", sourceId })
        expect(await Promise.all(ids.map(said))).toEqual([{ availability: "ok" }, { availability: "ok" }])
        expect(await said("nowhere.example")).toEqual({ availability: "unknown" })
    })

    it("source:find-cancel stops the search on that site, and only there", async () => {
        const worker = await withTitles()
        const [first, second] = rowsOf<Row>(await worker.save(), "manga").map(({ sourceId }) => sourceId)
        const search = worker.ask({ type: "source:find-titles", sourceId: first })
        await worker.ask({ type: "source:find-cancel", sourceId: second })
        await worker.ask({ type: "source:find-cancel", sourceId: first })
        expect(await search).toMatchObject({ stopped: "cancelled", checked: 0 })
        expect(await worker.ask({ type: "source:find-titles", sourceId: first })).toMatchObject({ checked: 1 })
    })
})
