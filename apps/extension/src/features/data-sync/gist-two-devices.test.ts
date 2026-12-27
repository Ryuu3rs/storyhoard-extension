import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import type { LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"

vi.stubGlobal("browser", fakeBrowser)

const { autoPush, dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const { exportDatabase } = await import("../../core/repositories/backups")
const { exportContentSignature, getSyncConfig, getSyncStatus, setSyncConfig } = await import("./sync")

const GIST = "gist-one"
const FILE = "amr-library.json"
const ctx = { sender: {} } as HandlerContext

type Gist = { content: string | undefined; times: string[]; versions: string[] }

// GitHub as the extension sees it: one gist, with GitHub's own time and revision for every write.
let gist: Gist | undefined
let requests: string[] = []
let truncated = false
let refuse: number | undefined
let clock = 0

function write(content: string | undefined): void {
    clock += 1
    gist ??= { content: undefined, times: [], versions: [] }
    gist.content = content
    gist.times.unshift(new Date(Date.UTC(2026, 0, 1, 0, clock)).toISOString())
    gist.versions.unshift(`revision-${clock}`)
}

function answer(): Response {
    const file =
        gist!.content === undefined
            ? {}
            : {
                  [FILE]: truncated
                      ? {
                            content: gist!.content.slice(0, 20),
                            truncated: true,
                            raw_url: "https://gist.githubusercontent.com/raw"
                        }
                      : { content: gist!.content, truncated: false }
              }
    return Response.json({
        id: GIST,
        updated_at: gist!.times[0],
        history: gist!.versions.map(version => ({ version })),
        files: file
    })
}

const github = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://gist.githubusercontent.com/")) return new Response(gist!.content)
    const method = init?.method ?? "GET"
    requests.push(method)
    if (refuse) return new Response("", { status: refuse })
    if (method === "GET") return gist ? answer() : new Response("", { status: 404 })
    if (method === "PATCH" && !gist) return new Response("", { status: 404 })
    write((JSON.parse(String(init?.body)) as { files: Record<string, { content: string }> }).files[FILE]!.content)
    return answer()
})

function title(name: string, patch: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: `site-a:manga:${name}`,
        title: name,
        normalizedTitle: name,
        authors: [],
        status: "ongoing",
        sourceId: "site-a",
        sourceUrl: `https://site-a.test/manga/${name}`,
        addedAt: 1,
        updatedAt: 1,
        ...patch
    }
}

// What another device with the same gist would write: its own library, holding one title this one does not have.
async function otherDeviceWrites(name = "theirs"): Promise<string> {
    const envelope = (await exportDatabase()) as { data: { manga: LibraryManga[] } }
    const content = JSON.stringify({ ...envelope, data: { ...envelope.data, manga: [title(name)] } }, null, 2)
    write(content)
    return content
}

async function changeHere(): Promise<void> {
    const row = (await db.manga.get("site-a:manga:ours"))!
    await db.manga.update(row.id, { updatedAt: row.updatedAt + 1 })
}

const push = () => dataSyncSettingsHandlers["sync:push"]!({ type: "sync:push" }, ctx)
const pull = () => dataSyncSettingsHandlers["sync:pull"]!({ type: "sync:pull" }, ctx)

beforeEach(async () => {
    fakeBrowser.reset()
    _resetProtectedStoreForTests()
    vi.stubGlobal("fetch", github)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    gist = undefined
    requests = []
    truncated = false
    refuse = undefined
    clock = 0
    await Promise.all(db.tables.map(table => table.clear()))
    await db.manga.add(title("ours"))
    await setSyncConfig({ token: "gh-token", autoSync: true })
})

afterEach(() => vi.restoreAllMocks())

describe("the automatic push to a gist two devices share", () => {
    it("does not write over what another device pushed after this one", async () => {
        await autoPush()
        const theirs = await otherDeviceWrites()
        await changeHere()
        requests = []

        await autoPush()

        expect(gist!.content).toBe(theirs)
        expect(requests).toEqual(["GET"])
        expect(await getSyncStatus()).toMatchObject({ heldBack: true })
    })

    it("is told once in the event log when it is held back", async () => {
        await autoPush()
        await otherDeviceWrites()
        await changeHere()
        await autoPush()
        await autoPush()
        await vi.waitFor(async () => expect(await db.logs.count()).toBeGreaterThan(0))

        const said = (await db.logs.toArray()).filter(({ message }) => message === "automatic GitHub save held back")
        expect(said).toMatchObject([{ scope: "jobs", detail: JSON.stringify({ why: "newer copy" }) }])
    })

    it("goes on by itself while only this device writes, with one look for each push", async () => {
        await autoPush()
        await changeHere()
        await autoPush()
        await changeHere()
        await autoPush()

        expect(requests).toEqual(["POST", "GET", "PATCH", "GET", "PATCH"])
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")
    })

    it("asks GitHub nothing when the library did not change", async () => {
        await autoPush()
        await otherDeviceWrites()
        requests = []
        await autoPush()
        expect(requests).toEqual([])
    })

    it("goes on after a pull, which brought the other copy here", async () => {
        await autoPush()
        await otherDeviceWrites()
        await changeHere()
        await autoPush()

        await pull()
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")
        await autoPush()

        expect(gist!.content).toContain("site-a:manga:ours")
        expect(gist!.content).toContain("site-a:manga:theirs")
    })

    it("holds back again when the other device writes after the pull", async () => {
        await autoPush()
        await otherDeviceWrites()
        await pull()
        const later = await otherDeviceWrites("later")
        await autoPush()
        expect(gist!.content).toBe(later)
    })

    it("still holds back when the pulled copy could not be taken in", async () => {
        await autoPush()
        write("{ not a backup }")
        await expect(pull()).rejects.toThrow()
        write(JSON.stringify({ format: "something else" }))
        await expect(pull()).rejects.toThrow()
        await changeHere()
        await autoPush()
        expect(gist!.content).toBe(JSON.stringify({ format: "something else" }))
    })

    it("still holds back when the pull could not read all of the copy", async () => {
        await autoPush()
        const envelope = (await exportDatabase()) as { data: object }
        const theirs = JSON.stringify({ ...envelope, data: { ...envelope.data, manga: [title("theirs"), { id: 7 }] } })
        write(theirs)
        await pull()
        await autoPush()
        expect(gist!.content).toBe(theirs)
        expect(await getSyncStatus()).toMatchObject({ heldBack: true })
    })

    it("lets the reader push by hand, and goes on by itself from there", async () => {
        await autoPush()
        await otherDeviceWrites()
        await changeHere()
        await autoPush()

        await push()
        expect(gist!.content).toContain("site-a:manga:ours")
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")

        await changeHere()
        const before = gist!.versions.length
        await autoPush()
        expect(gist!.versions).toHaveLength(before + 1)
    })

    it.each([-400, 400])("does not go by the clock of this PC, here %i days off", async days => {
        const now = Date.now()
        vi.spyOn(Date, "now").mockImplementation(() => now + days * 24 * 60 * 60 * 1000)
        await autoPush()
        await changeHere()
        await autoPush()
        expect(gist!.versions).toHaveLength(2)

        const theirs = await otherDeviceWrites()
        await changeHere()
        await autoPush()
        expect(gist!.content).toBe(theirs)
    })
})

describe("the first automatic push after the update, when no revision is known yet", () => {
    // 0.35.3 stored the id and the signature of its last push, and nothing of GitHub's.
    async function pushedBy0353(): Promise<void> {
        const envelope = await exportDatabase()
        write(JSON.stringify(envelope, null, 2))
        await setSyncConfig({
            gistId: GIST,
            lastPushedAt: 1,
            lastPushedSig: `${GIST}:${await exportContentSignature(envelope)}`
        })
    }

    it("goes on when the gist still holds this device's own last push", async () => {
        await pushedBy0353()
        await changeHere()
        await autoPush()
        expect(requests).toEqual(["GET", "PATCH"])
    })

    it("holds back when another device wrote since", async () => {
        await pushedBy0353()
        const theirs = await otherDeviceWrites()
        await changeHere()
        await autoPush()
        expect(gist!.content).toBe(theirs)
        expect(await getSyncStatus()).toMatchObject({ heldBack: true })
    })

    it("holds back when GitHub cuts the copy short, so nobody can tell whose it is", async () => {
        await pushedBy0353()
        truncated = true
        await changeHere()
        await autoPush()
        expect(requests).toEqual(["GET"])
        expect(await getSyncStatus()).toMatchObject({ heldBack: true })
    })

    it("holds back for the id of a gist typed in by hand, and says nothing about the one after it", async () => {
        const theirs = await otherDeviceWrites()
        await setSyncConfig({ gistId: GIST })
        await autoPush()
        expect(gist!.content).toBe(theirs)
        expect(await getSyncStatus()).toMatchObject({ heldBack: true })

        const config = { gistId: "gist-two" }
        const status = await dataSyncSettingsHandlers["sync:config"]!({ type: "sync:config", config }, ctx)
        expect(status).not.toHaveProperty("heldBack")
    })

    it("writes to a gist that holds no backup yet", async () => {
        write(undefined)
        await setSyncConfig({ gistId: GIST })
        await autoPush()
        expect(gist!.content).toContain("site-a:manga:ours")
    })
})

describe("a look that does not work out", () => {
    it.each([404, 500])("fails the push as before on a %i, and the next one tries again", async status => {
        await autoPush()
        await changeHere()
        refuse = status
        expect(await autoPush()).toBe(false)
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")

        refuse = undefined
        await autoPush()
        expect(gist!.versions).toHaveLength(2)
    })

    it("knows its own copy when the answer to its push never arrived", async () => {
        await autoPush()
        await changeHere()
        const before = await getSyncConfig()
        await autoPush()
        await setSyncConfig(before)
        await autoPush()
        expect(await getSyncStatus()).not.toHaveProperty("heldBack")
        await changeHere()
        await autoPush()
        expect(gist!.content).toContain('"updatedAt": 3')
    })
})
