import "fake-indexeddb/auto"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { whileStorageFails } from "../test-support/failing-storage"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The browser stops the background at every write of an act, one after another: that write and all after it are lost,
// and nothing more goes over the network. The next background starts with what was stored. The act must be done or not
// done, and once it is done again the library and the account are as if it had never been stopped.
type Row = Record<string, any>
const [one, two, three] = [siteOf("plain", "one"), siteOf("plain", "two"), siteOf("plain", "three")]
const TABLES = ["manga", "sourceLinks", "chapters", "progress", "historyEvents", "pageBookmarks", "sourcePrefs"]
const AWAITS = "list.example:manga:three"

// The search over all sites, answered with the one that has the title.
let idThree = ""
vi.mock("../features/titles/source-resolver", () => ({
    resolveSource: async () => {
        const best = { sourceId: siteIn(idThree), sourceMangaId: three.name, url: three.seriesUrl }
        return { matched: true, confidence: "high", best, candidates: [best] }
    }
}))
const siteIn = (id: string) => id.split(":manga:")[0]!

type Gists = Map<string, { content: string; version: number; made: string }>
type Outside = { account: FakeAccount; gists: Gists }
let outside: Outside = { account: new FakeAccount(), gists: new Map() }
let isDown = false
const copyOf = ({ account, gists }: Outside): Outside => {
    const copy = new FakeAccount()
    copy.rows = structuredClone(account.rows)
    copy.seq = account.seq
    copy.rules = account.rules
    return { account: copy, gists: structuredClone(gists) }
}

const FILE = "amr-library.json"
function github(url: URL, init: RequestInit | undefined): Response {
    const { gists } = outside
    const shown = { description: "StoryHoard library backup" }
    if (url.pathname === "/gists" && init?.method === "GET")
        return Response.json(
            [...gists].map(([id, { made }]) => ({ ...shown, id, created_at: made, files: { [FILE]: {} } }))
        )
    const id = url.pathname.split("/")[2] ?? `gist-${gists.size + 1}`
    if (init?.method === "POST" || init?.method === "PATCH") {
        const { files } = JSON.parse(String(init.body)) as { files: Record<string, { content: string }> }
        gists.set(id, {
            content: files[FILE]!.content,
            version: (gists.get(id)?.version ?? 0) + 1,
            made: gists.get(id)?.made ?? new Date().toISOString()
        })
    }
    const gist = gists.get(id)
    if (!gist) return new Response("", { status: 404 })
    const history = [{ version: `${id}-${gist.version}` }]
    return Response.json({ id, history, files: { [FILE]: { content: gist.content, truncated: false } } })
}

const page = webOf(
    [one, two, three],
    site => site.before,
    () => true
)
const WEB: Web = {
    page: url => (isDown ? undefined : page(url)),
    api: (url, init) => (isDown ? undefined : accountAnswer(outside.account, url, init))
}
async function started(device?: SavedDevice): Promise<WholeWorker> {
    isDown = false
    const worker = await startWorker(() => import("../../entrypoints/background"), WEB, device)
    const web = globalThis.fetch
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        if (isDown) throw new TypeError("Failed to fetch")
        const url = new URL(String(input))
        return url.host === "api.github.com" ? github(url, init) : web(input, init)
    })
    return worker
}

// Times differ from run to run, and so do the numbers of history rows and restore points. The chapter a title was last
// checked through (sourceUrl) is whichever came first.
const plain = (value: unknown): unknown => {
    if (typeof value === "number") return value > 1.5e12 ? "time" : value
    if (Array.isArray(value)) return value.map(plain)
    if (!value || typeof value !== "object") return value
    const entries = Object.entries(value).filter(
        ([key, held]) => held !== undefined && key !== "point" && key !== "sourceUrl"
    )
    return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, held]) => [key, plain(held)]))
}
// What the device holds, by title. Rows of no title are under "".
function libraryOf(device: SavedDevice): Record<string, string[]> {
    const held: Record<string, string[]> = {}
    for (const table of TABLES)
        for (const row of rowsOf<Row>(device, table)) {
            const title = table === "manga" ? row["id"] : (row["mangaId"] ?? "")
            const said = table === "historyEvents" ? { ...row, id: 0 } : row
            ;(held[title] ??= []).push(`${table} ${JSON.stringify(plain(said))}`)
        }
    for (const rows of Object.values(held)) rows.sort()
    return held
}
// The rows only one of the two has, or has more often.
function apart(now: string[], then: string[]): string[] {
    const missing = [...then]
    const more = now.filter(row => {
        const at = missing.indexOf(row)
        if (at >= 0) missing.splice(at, 1)
        return at < 0
    })
    return [...more.map(row => `now: ${row}`), ...missing.map(row => `should: ${row}`)]
}
const accountHolds = () =>
    [...outside.account.live().values()].map(({ seq: _seq, ...row }) => JSON.stringify(plain(row))).sort()

let start: { device: SavedDevice; outside: Outside }
let idOne = ""
let idTwo = ""

beforeAll(async () => {
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    const worker = await started()
    for (const site of [one, two, three]) {
        const at = site.at(site.before[0]![0])
        await worker.visit(at)
        await worker.add(at)
    }
    const device = await worker.save()
    const idOf = (name: string) => rowsOf<Row>(device, "manga").find(({ title }) => title.includes(name))!["id"]
    ;[idOne, idTwo, idThree] = [idOf("One"), idOf("Two"), idOf("Three")]
    await worker.ask({ type: "library:remove", mangaId: idThree })

    const file = structuredClone(await worker.ask<Row>({ type: "data:export" }))
    const awaits = { ...file["data"].manga[0], id: AWAITS, title: "Plain Three", normalizedTitle: "plain three" }
    for (const key of ["sourceMangaId", "mangaUrl", "latestChapterId", "lastReadChapterId"]) delete awaits[key]
    Object.assign(awaits, { sourceId: "list.example", sourceUrl: "https://list.example/three", manualTracking: true })
    file["data"] = { ...file["data"], manga: [awaits], chapters: [], sourceLinks: [], progress: [], historyEvents: [] }
    await worker.ask({ type: "data:import", envelope: file })

    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
    // What the account has not heard of yet, and what this device has not.
    await worker.ask({ type: "library:rate", mangaId: idOne, rating: 5 })
    await worker.ask({ type: "library:note", mangaId: idTwo, note: "mine" })
    const { account } = outside
    const later = { clientUpdatedAt: Date.now() + 1000 }
    const names = { title: "Kite", normalizedTitle: "kite", sourceId: "far", mangaUrl: "https://far.example/kite" }
    account.apply([
        { clientId: idTwo, patch: true, rating: 2, ...later },
        { ...account.rows.get(idOne)!, ...names, clientId: "far:manga:kite", lastReadChapterNumber: 7, ...later }
    ])
    await worker.ask({ type: "sync:config", config: { token: "made-up-token", autoSync: false } })
    start = { device: await worker.save(), outside: copyOf(outside) }
}, 60_000)

type Act = (worker: WholeWorker) => Promise<unknown>
const from = async (device: SavedDevice, before: Outside) => {
    outside = copyOf(before)
    return started(device)
}
// What there is in the end: the next background, two syncs, and every side holds the same.
async function inTheEnd(worker: WholeWorker) {
    for (let i = 0; i < 2; i++) await worker.ask({ type: "account:sync" })
    const gist = [...outside.gists.values()].at(-1)
    return [
        ...Object.values(libraryOf(await worker.save())).flat(),
        ...accountHolds(),
        ...(gist ? [JSON.stringify(plain(JSON.parse(gist.content).data))] : [])
    ]
}

// The log is no part of what a reader has.
const isLog = (what: readonly string[]) => what.join() === "logs"

// `inParts`: every title for itself is done or not done. `again`: also when the library says it is done. `after` is
// what the background does by itself later, before anything is compared.
type How = { before?: Act; inParts?: true; again?: true; after?: Act }
async function everyStop(act: Act, { before, inParts, again, after }: How): Promise<void> {
    let { device, outside: around } = start
    if (before) {
        const worker = await from(device, around)
        await before(worker)
        device = await worker.save()
        around = copyOf(outside)
    }
    const next = async (worker: WholeWorker) => {
        await after?.(worker)
        return libraryOf(await worker.save())
    }
    const was = await next(await from(device, around))
    let worker = await from(device, around)
    const all = { at: Infinity, counts: (_where: string, what: readonly string[]) => !isLog(what) }
    const { error, writes } = await whileStorageFails(all, () => act(worker).finally(quiet))
    expect(error).toBeUndefined()
    expect(writes.length).toBeGreaterThan(0)
    worker = await started(await worker.save())
    const done = await next(worker)
    const end = await inTheEnd(worker)

    for (let at = 1; at <= writes.length; at++) {
        const where = `stopped at write ${at} (${writes[at - 1]})`
        worker = await from(device, around)
        let count = 0
        const counts = (_where: string, what: readonly string[]) => {
            if (!isLog(what) && ++count >= at) isDown = true
            return isDown || !isLog(what)
        }
        await whileStorageFails({ at, always: true, counts }, () => act(worker).finally(quiet))
        worker = await started(await worker.copy())
        const left = await next(worker)
        const ids = [...new Set([...Object.keys(was), ...Object.keys(done), ...Object.keys(left)])]
        const apartFrom = (state: typeof was) => ids.map(id => apart(left[id] ?? [], state[id] ?? []))
        const [notYet, already] = [apartFrom(was), apartFrom(done)]
        const halfDone = inParts
            ? ids.flatMap((_id, i) => (notYet[i]!.length > 0 && already[i]!.length > 0 ? already[i]! : []))
            : notYet.flat().length > 0
              ? already.flat()
              : []
        expect.soft(halfDone, `${where}, half done`).toEqual([])
        if (again || already.flat().length > 0) await act(worker)
        expect.soft(apart(await inTheEnd(worker), end), `${where}, done again`).toEqual([])
    }
}
const toThree = () => ({ sourceId: siteIn(idThree), sourceMangaId: three.name, mangaUrl: three.seriesUrl })
const toGist: Act = worker => worker.ask({ type: "sync:push" })
const rated: Act = worker => worker.ask({ type: "library:rate", mangaId: idOne, rating: 1 })

// The list of a site's chapters comes later, with the next check for new ones.
const LISTED: How = { before: worker => worker.check(), after: worker => worker.check() }

describe("a background stopped at every write", { timeout: 120_000 }, () => {
    it.each<[string, Act, How?]>([
        ["account:sync", worker => worker.ask({ type: "account:sync" }), { inParts: true }],
        [
            "account:sync that begins to keep the time of each value",
            worker => worker.ask({ type: "account:sync" }),
            { inParts: true, before: async () => void (outside.account.rules = 2) }
        ],
        ["the first sync:push", toGist, { again: true }],
        ["a later sync:push", toGist, { again: true, before: worker => toGist(worker).then(() => rated(worker)) }],
        [
            "sync:pull",
            worker => worker.ask({ type: "sync:pull" }),
            {
                before: async worker => {
                    await toGist(worker)
                    await rated(worker)
                    await worker.ask({ type: "library:remove", mangaId: idTwo })
                }
            }
        ],
        ["library:switch", worker => worker.ask({ type: "library:switch", mangaId: idOne, ...toThree() })],
        [
            "library:relink",
            worker => worker.ask({ type: "library:relink", mangaId: idOne, url: three.at("11") }),
            LISTED
        ],
        ["import:resolve", worker => worker.ask({ type: "import:resolve" }), { inParts: true }],
        ["source:move", worker => worker.ask({ type: "source:move", id: siteIn(idTwo), to: 1 })],
        ["a chapter opened", worker => worker.visit(one.at("12")), LISTED]
    ])("%s loses nothing, and can be done again", (_name, act, how = {}) => everyStop(act, how))

    // The gist is made before its id can be stored.
    it("the first sync:push makes one gist, also when it was stopped before it noted it", async () => {
        let worker = await from(start.device, start.outside)
        const counts = () => outside.gists.size > 0
        await whileStorageFails({ at: 1, always: true, counts }, () => toGist(worker).finally(quiet))
        worker = await started(await worker.copy())
        await toGist(worker)
        expect(outside.gists.size).toBe(1)
    })
})
