import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type WholeWorker } from "../test-support/whole-worker"

// A day of use with every option off, then on, then off again. Every request is kept and held against what the privacy
// texts (src/ui/privacy-policy.ts) say: who may be asked at all, and who may be sent a note, a tag or a key.
type Row = Record<string, any>
type Sent = { host: string; text: string; init: RequestInit }

const one = siteOf("plain", "one")
const two = siteOf("plain", "two")
const PRIVATE = {
    note: "note-about-a-kestrel",
    tag: "tag-osprey",
    accountKey: "account-key-0123456789",
    anilistKey: "anilist-key-0123456789",
    githubKey: "github-key-0123456789",
    communityKey: "community-key-0123456789"
}
const GIST = "abcdef0123456789abcdef"
const ACCOUNT = "weeb.ltd"
const ANILIST = "graphql.anilist.co"
const GITHUB = "api.github.com"
const COMMUNITY = "community.example"
const USAGE = "usage.example"
// Asked with every option off: the sites of the library, the included official sources, the two catalogs, the image
// host of a cover, the public lists of the community server and the page with new versions.
const ALWAYS = [one.host, two.host, "mangadex.org", "api.mangadex.org", "www.webtoons.com", "img.example"]
const PUBLIC = [ANILIST, ACCOUNT, COMMUNITY, GITHUB]

const OPTIONS = [
    "usageAnalytics",
    "autoAdd",
    "markReadOnVisit",
    "autoFollowDetected",
    "autoBackup",
    "notifyNewChapters"
]
const allOptions = (on: boolean) => ({ settings: Object.fromEntries(OPTIONS.map(option => [option, on])) })
const another = { id: 77, title: { english: "Another" }, genres: [], coverImage: {} }
const media = (id: number, name: string) => ({
    id,
    title: { english: name, romaji: name, native: name },
    synonyms: [],
    genres: ["Drama"],
    status: "RELEASING",
    coverImage: { large: "https://img.example/a.jpg", extraLarge: "https://img.example/a.jpg" },
    relations: { edges: [] },
    recommendations: { nodes: [{ mediaRecommendation: another }] }
})

let sent: Sent[] = []
let grown = false
let worker: WholeWorker
let titleId = ""

function answerOf(host: string, init: RequestInit): unknown {
    if (host === GITHUB) return { id: GIST, updated_at: "2026-12-01", files: {} }
    if (host === COMMUNITY)
        return { userId: "member", secret: PRIVATE.communityKey, announcements: [], leaderboard: [] }
    if (host === USAGE) return {}
    if (host !== ANILIST) return undefined
    const { query, variables } = JSON.parse(String(init.body))
    if (query.includes("Viewer")) return { data: { Viewer: { id: 5, name: "Merlin" } } }
    if (query.includes("MediaListCollection")) return { data: { MediaListCollection: { lists: [] } } }
    return { data: { Page: { media: [media(8, variables?.search ?? one.title)] }, Media: media(8, one.title) } }
}

async function start(): Promise<void> {
    const account = new FakeAccount()
    const page = webOf(
        [one, two],
        site => (grown ? [...site.before, ...site.after] : site.before),
        () => true
    )
    const load = async () => {
        vi.stubEnv("VITE_COMMUNITY_API_URL", `https://${COMMUNITY}`)
        vi.stubEnv("VITE_ANALYTICS_API_URL", `https://${USAGE}`)
        const web = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown, init: RequestInit = {}) => {
            const url = input instanceof Request ? input.url : String(input)
            const { host } = new URL(url)
            const headers = JSON.stringify([...new Headers(init.headers)])
            sent.push({ host, init, text: `${url} ${headers} ${String(init.body ?? "")}` })
            const answer = answerOf(host, init)
            if (answer === undefined) return web(input as never, init)
            return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } })
        })
        return import("../../entrypoints/background")
    }
    worker = await startWorker(load, { page, rendered: page, api: (url, init) => accountAnswer(account, url, init) })
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await fakeBrowser.storage.local.set({ usageNoticeShownAt: Date.now(), usageNoticeDone: true })
    for (const site of [one, two]) {
        const at = site.at(site.before[0]![0])
        await worker.visit(at)
        await worker.add(at)
    }
    titleId = rowsOf<Row>(await worker.save(), "manga").find(({ title }) => title === one.title)!["id"]
}

// Refused where the option it belongs to is off.
const ask = (type: string, more: Row = {}) => worker.ask({ type, ...more }).catch(() => undefined)

const useAccounts = async () => {
    await worker.ask({
        type: "anilist:config",
        config: { token: PRIVATE.anilistKey, autoSync: true, syncMembership: true, statusPush: true, statusPull: true }
    })
    await worker.ask({ type: "sync:config", config: { token: PRIVATE.githubKey, gistId: GIST, autoSync: true } })
    await worker.ask({ type: "community:toggle", enabled: true })
    await worker.ask({ type: "account:link", token: PRIVATE.accountKey })
}
const leaveAccounts = async () => {
    await worker.ask({ type: "anilist:config", config: { token: "" } })
    await worker.ask({ type: "sync:config", config: { token: "", autoSync: false } })
    await worker.ask({ type: "community:toggle", enabled: false })
    await worker.ask({ type: "account:unlink" })
}

// What a reader does in a day and every job the browser starts by itself.
// `first` is what the reader changes before it.
async function aDay(number: string, first: () => Promise<unknown> = async () => {}): Promise<Sent[]> {
    await quiet()
    sent = []
    await first()
    const mangaId = titleId
    await worker.visit(one.at(number))
    grown = true
    await ask("library:note", { mangaId, note: PRIVATE.note })
    await ask("library:categories", { mangaId, add: [PRIVATE.tag] })
    await ask("library:rate", { mangaId, rating: 4 })
    await worker.check()
    await ask("library:covers:backfill")
    await ask("library:metadata:backfill")
    await ask("manga:search", { query: "typed words" })
    await ask("catalog:search", { term: "typed words" })
    await ask("search:other-names", { term: "typed words" })
    await ask("catalog:offer", { id: 8 })
    await ask("discover:weeb", { force: true })
    await ask("suggestions:get", { force: true })
    await ask("suggestions:continue")
    await ask("sources:ping")
    await ask("fixit:find", { mangaIds: [mangaId] })
    await ask("source:find-titles", { sourceId: mangaId.split(":manga:")[0] })
    await ask("extension-update:check", { force: true })
    for (const type of ["status", "sync", "trending", "announcements"]) await ask(`community:${type}`)
    await ask("community:rate", { mangaTitle: one.title, rating: 3 })
    for (const type of ["status", "sync", "wallet"]) await ask(`account:${type}`)
    for (const type of ["sync", "import"]) await ask(`anilist:${type}`)
    for (const type of ["push", "pull"]) await ask(`sync:${type}`)
    const jobs = Object.entries(await import("./alarms")).filter(([name]) => name.endsWith("AlarmName"))
    expect(jobs.length).toBeGreaterThan(9)
    for (const [, name] of jobs) await worker.tell("alarms.onAlarm", { name })
    await quiet()
    return sent
}

const hosts = (requests: Sent[]) => [...new Set(requests.map(({ host }) => host))]
const holding = (requests: Sent[], text: string) => hosts(requests.filter(request => request.text.includes(text)))
const everySecret = (requests: Sent[]) =>
    Object.fromEntries(Object.entries(PRIVATE).map(([name, text]) => [name, holding(requests, text).sort()]))
const nobody = Object.fromEntries(Object.keys(PRIVATE).map(name => [name, []]))

afterEach(() => vi.unstubAllEnvs())

describe("what leaves the device", { timeout: 60_000 }, () => {
    it("is only what the reader turned on", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {})
        await start()

        await worker.ask({ type: "settings:update", ...allOptions(false) })
        const off = await aDay("11")
        expect(hosts(off).filter(host => ![...ALWAYS, ...PUBLIC].includes(host))).toEqual([])
        expect(everySecret(off)).toEqual(nobody)
        // Public lists alone, and nothing that tells who asks.
        const asked = off
            .filter(({ host }) => host === COMMUNITY)
            .map(({ text }) => new URL(text.split(" ")[0]!).pathname)
        expect([...new Set(asked)].sort()).toEqual(["/announcements", "/community"])
        expect(holding(off, "/api/sync")).toEqual([])
        expect(holding(off, "/gists")).toEqual([])

        await worker.ask({ type: "settings:update", ...allOptions(true) })
        const on = await aDay("12", useAccounts)
        expect(everySecret(on)).toEqual({
            note: [GITHUB, ACCOUNT],
            tag: [GITHUB, ACCOUNT],
            accountKey: [ACCOUNT],
            anilistKey: [ANILIST],
            githubKey: [GITHUB],
            communityKey: [COMMUNITY]
        })
        expect(
            on.filter(({ text }) => Object.values(PRIVATE).some(secret => text.split(" ")[0]!.includes(secret)))
        ).toEqual([])
        expect(on.filter(({ init }) => init.credentials !== "omit").map(({ host }) => host)).toEqual([])
        const usage = on.filter(({ host }) => host === USAGE)
        expect(usage.length).toBeGreaterThan(0)
        for (const { init } of usage) {
            const { events, ...rest } = JSON.parse(String(init.body))
            expect(Object.keys(rest).sort()).toEqual(["appVersion", "client", "platform"])
            for (const event of events) {
                expect(Object.keys(event).sort()).toEqual(["count", "name", "ts"])
                expect(event.ts % 86_400_000).toBe(0)
            }
        }

        // What the reader can hand on, and what other programs can read, holds no key and nothing private.
        const log = JSON.stringify(await worker.ask({ type: "log:export" }))
        const device = await worker.save()
        const written = [console.debug, console.info, console.warn, console.error].flatMap(
            write => vi.mocked(write).mock.calls
        )
        const kept = { log, logs: rowsOf(device, "logs"), events: rowsOf(device, "analyticsEvents"), written }
        for (const [where, text] of Object.entries(kept))
            for (const [name, secret] of Object.entries(PRIVATE))
                expect(JSON.stringify(text).includes(secret), `${name} in ${where}`).toBe(false)

        await worker.ask({ type: "settings:update", ...allOptions(false) })
        await leaveAccounts()
        const offAgain = await aDay("13")
        expect(hosts(offAgain).filter(host => ![...ALWAYS, ...PUBLIC].includes(host))).toEqual([])
        expect(everySecret(offAgain)).toEqual(nobody)
        expect(holding(offAgain, "/api/sync")).toEqual([])
        expect(holding(offAgain, "/gists")).toEqual([])
    })
})
