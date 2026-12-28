import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests, getProtected } from "../../core/protected-store"

vi.stubGlobal("browser", fakeBrowser)

const { autoPush, dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const { exportDatabase } = await import("../../core/repositories/backups")
const { getSyncConfig, getSyncStatus, setSyncConfig } = await import("./sync")

// The first push makes a gist, and the background can be stopped, or the answer lost, before the gist's id is stored.
const FILE = "amr-library.json"
const BACKUP = "StoryHoard library backup"
const RAW = "https://gist.githubusercontent.com/"
type Gist = { id: string; description: string; created_at: string; file: string; content: string; revision: number }

let gists: Gist[]
let requests: string[]
let answerIsLost: boolean
let refuses: (request: string) => boolean
let truncated: boolean
// How far GitHub's clock is ahead of this PC's.
let ahead: number

const githubNow = () => Date.now() + ahead
function made(content: string, more: Partial<Gist> = {}): Gist {
    const created_at = new Date(Math.floor(githubNow() / 1000) * 1000).toISOString()
    const gist = {
        id: `gist-${gists.length + 1}`,
        description: BACKUP,
        created_at,
        file: FILE,
        content,
        revision: 1,
        ...more
    }
    gists.unshift(gist)
    return gist
}
const answer = (body: unknown) => Response.json(body, { headers: { Date: new Date(githubNow()).toUTCString() } })
const listed = ({ id, description, created_at, file, content }: Gist) => ({
    id,
    description,
    created_at,
    files: { [file]: { raw_url: `${RAW}${id}`, size: content.length } }
})
const shown = (gist: Gist) => ({
    ...listed(gist),
    history: [{ version: `${gist.id}-${gist.revision}` }],
    files: {
        [gist.file]: truncated
            ? { content: "{", truncated: true, raw_url: `${RAW}${gist.id}` }
            : { content: gist.content, truncated: false }
    }
})

const github = async (url: string, init?: RequestInit) => {
    const id = url.split("/").at(-1)!
    if (url.startsWith(RAW)) return new Response(gists.find(gist => gist.id === id)!.content)
    const method = init?.method ?? "GET"
    const request = `${method} ${new URL(url).pathname}`
    requests.push(request)
    if (refuses(request)) return new Response("", { status: 403 })
    const sent = () =>
        (JSON.parse(String(init?.body)) as { files: Record<string, { content: string }> }).files[FILE]!.content
    if (request === "GET /gists") return answer(gists.map(listed))
    if (method === "POST") {
        const gist = made(sent())
        if (answerIsLost) throw new TypeError("Failed to fetch")
        return answer(shown(gist))
    }
    const gist = gists.find(known => known.id === id)
    if (!gist) return new Response("", { status: 404 })
    if (method === "PATCH") Object.assign(gist, { content: sent(), revision: gist.revision + 1 })
    return answer(shown(gist))
}

const push = () =>
    dataSyncSettingsHandlers["sync:push"]!({ type: "sync:push" }, { sender: {} } as HandlerContext).catch(
        () => undefined
    )
const ways: [string, () => Promise<unknown>][] = [
    ["by hand", push],
    ["by itself", autoPush]
]
async function pushStops(): Promise<void> {
    answerIsLost = true
    await push()
    answerIsLost = false
    requests = []
}
const rate = (rating: number) => db.manga.update("site-a:manga:ours", { rating, updatedAt: rating })
const ofAnotherDevice = async () => {
    const envelope = (await exportDatabase()) as { data: object }
    return JSON.stringify({ ...envelope, data: { ...envelope.data, manga: [] } })
}

beforeEach(async () => {
    fakeBrowser.reset()
    _resetProtectedStoreForTests()
    vi.stubGlobal("fetch", github)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    gists = []
    requests = []
    answerIsLost = false
    refuses = () => false
    truncated = false
    ahead = 0
    await Promise.all(db.tables.map(table => table.clear()))
    await db.manga.add({
        id: "site-a:manga:ours",
        title: "ours",
        normalizedTitle: "ours",
        authors: [],
        status: "ongoing",
        sourceId: "site-a",
        sourceUrl: "https://site-a.test/manga/ours",
        addedAt: 1,
        updatedAt: 1
    })
    await setSyncConfig({ token: "gh-token", autoSync: true })
})
afterEach(() => vi.restoreAllMocks())

describe("the first push to GitHub", () => {
    it.each(ways)("%s asks for nothing but the new gist, and leaves no note", async (_way, pushes) => {
        await pushes()
        expect(requests).toEqual(["POST /gists"])
        expect(await getSyncConfig()).toMatchObject({ gistId: "gist-1" })
        expect((await getSyncConfig()).begun).toBeUndefined()
    })

    it("notes no token, and tells the pages nothing of the note", async () => {
        const before = await getSyncStatus()
        await pushStops()
        const { begun } = (await getProtected<{ begun?: object }>("syncConfig"))!
        expect(begun).toBeDefined()
        expect(JSON.stringify(begun)).not.toContain("gh-token")
        expect(await getSyncStatus()).toEqual(before)
    })
})

describe.each(ways)("a push %s after one that ended before the gist's id was stored", (way, pushes) => {
    const isByHand = way === "by hand"

    it.each([
        ["", 0, false],
        [", on a PC whose clock is an hour ahead", -3_600_000, false],
        [", on a PC whose clock is an hour behind", 3_600_000, false],
        [", with a file GitHub does not send in full", 0, true]
    ])("goes on in the gist that one made%s", async (_when, offset, isLarge) => {
        ahead = offset
        truncated = isLarge
        await pushStops()
        await rate(4)
        await pushes()
        expect(gists).toHaveLength(1)
        expect(gists[0]!.content).toContain('"rating": 4')
        expect(await getSyncConfig()).toMatchObject({ gistId: "gist-1" })
        expect((await getSyncConfig()).begun).toBeUndefined()
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")

        requests = []
        await rate(5)
        await pushes()
        expect(requests).not.toContain("GET /gists")
        expect(gists[0]!.content).toContain('"rating": 5')
    })

    it("makes one when none was made", async () => {
        refuses = request => request.startsWith("POST")
        await push()
        refuses = () => false
        requests = []
        await pushes()
        expect(requests).toEqual(["GET /gists", "POST /gists"])
        expect(gists).toHaveLength(1)
    })

    it("leaves alone what is older, no backup or without its file", async () => {
        const old = new Date(Date.now() - 60_000).toISOString()
        made("old", { created_at: old })
        refuses = request => request.startsWith("POST")
        await push()
        refuses = () => false
        made("mine", { description: "my notes" })
        made("other", { file: "notes.txt" })
        await pushes()
        expect(gists.map(({ content }) => content).slice(1)).toEqual(["other", "mine", "old"])
    })

    it("does not write over one that another device made meanwhile", async () => {
        refuses = request => request.startsWith("POST")
        await push()
        refuses = () => false
        const theirs = await ofAnotherDevice()
        made(theirs)
        await pushes()
        expect(gists.at(-1)!.content).toBe(theirs)
        expect(gists).toHaveLength(isByHand ? 2 : 1)
        expect((await getSyncStatus()).heldBack).toBe(isByHand ? undefined : true)
    })

    it("makes its own when two could be the one, and leaves both as they are", async () => {
        await pushStops()
        const [ours, theirs] = [gists[0]!.content, await ofAnotherDevice()]
        made(theirs)
        await rate(4)
        await pushes()
        expect(gists.map(({ content }) => content).slice(1)).toEqual([theirs, ours])
        expect(gists[0]!.content).toContain('"rating": 4')
    })

    it("does not look for it with another token", async () => {
        await pushStops()
        const [{ content }] = gists as [Gist]
        await setSyncConfig({ token: "another-token" })
        await rate(4)
        await pushes()
        expect(requests).toEqual(["POST /gists"])
        expect(gists.at(-1)!.content).toBe(content)
    })

    it("saves the library when GitHub refuses the list", async () => {
        await pushStops()
        const [{ content }] = gists as [Gist]
        refuses = request => request === "GET /gists"
        await rate(4)
        await pushes()
        expect(gists).toHaveLength(2)
        expect(gists[1]!.content).toBe(content)
        expect(gists[0]!.content).toContain('"rating": 4')
    })

    it("still finds it when GitHub could not be reached at all in between", async () => {
        await pushStops()
        refuses = () => true
        await pushes()
        refuses = () => false
        await pushes()
        expect(gists).toHaveLength(1)
        expect(await getSyncConfig()).toMatchObject({ gistId: "gist-1" })
    })

    it("keeps to a gist the reader named meanwhile", async () => {
        await pushStops()
        made("named", { id: "named" })
        await setSyncConfig({ gistId: "named" })
        await push()
        await setSyncConfig({ gistId: "" })
        requests = []
        await rate(4)
        await pushes()
        expect(requests).toEqual(["POST /gists"])
    })
})
