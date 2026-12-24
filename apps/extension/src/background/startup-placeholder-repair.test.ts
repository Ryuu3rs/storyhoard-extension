import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { skipPauses } from "../test-support/skip-pauses"

// The waits for the repair, and the 5 s the worker waits for the added sources to register.
skipPauses(5000)

vi.stubEnv("VITE_ANALYTICS_API_URL", "")
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

type Listener = (...args: unknown[]) => unknown

const BASE = "chrome-extension://test/"

function installBrowser(): Map<string, Listener[]> {
    const listeners = new Map<string, Listener[]>()
    const node = (path: string): unknown => {
        if (path === "storage.local") return fakeBrowser.storage.local
        return new Proxy(function () {}, {
            get: (_target, key) =>
                key === "then" || typeof key === "symbol" ? undefined : node(path ? `${path}.${key}` : key),
            apply: (_target, _this, args: unknown[]) => {
                if (path.endsWith(".addListener")) {
                    const event = path.slice(0, -".addListener".length)
                    listeners.set(event, [...(listeners.get(event) ?? []), args[0] as Listener])
                    return undefined
                }
                if (path === "runtime.getURL") return BASE + String(args[0] ?? "").replace(/^\//, "")
                return Promise.resolve(undefined)
            }
        })
    }
    vi.stubGlobal("browser", node(""))
    return listeners
}

let mocked: string[] = []
function replaceExport(path: string, name: string, replacement: unknown) {
    mocked.push(path)
    vi.doMock(path, async (importOriginal: () => Promise<Record<string, unknown>>) => ({
        ...(await importOriginal()),
        [name]: replacement
    }))
}

beforeEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    fakeBrowser.reset()
})

afterEach(() => {
    for (const path of mocked) vi.doUnmock(path)
    mocked = []
})

const ORIGIN = "https://added-reader.example"
// A site the user added: its adapter exists only after initUserSources re-registers the stored profile.
const SOURCE_ID = "user:added-reader"
const REPAIR_FLAG = "siteWideStubRepairDone1"

// The placeholder older versions made: named after the site, page turns of real chapters as rows.
async function seedStub(db: typeof import("../core/db/database").db, id: string) {
    await db.manga.put({
        id,
        title: "added-reader.example",
        normalizedTitle: "added-reader.example",
        sourceId: SOURCE_ID,
        sourceUrl: `${ORIGIN}/chapter/abc/1`,
        mangaUrl: ORIGIN,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1
    })
    for (let page = 1; page <= 3; page += 1) {
        await db.chapters.put({
            id: `${id}:ext:${page}`,
            mangaId: id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: `${ORIGIN}/chapter/real-${page}/1`,
            sortKey: Number.POSITIVE_INFINITY
        })
    }
}

// Starts the real entry point. A main() that throws is caught, because then nothing after the failing line ran.
async function startWorkerWithStub(stubId: string) {
    const listeners = installBrowser()
    const { db } = await import("../core/db/database")
    await seedStub(db, stubId)
    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    let threw = false
    try {
        main()
    } catch {
        threw = true
    }
    return { db, listeners, threw }
}

async function repairSettled(db: typeof import("../core/db/database").db, stubId: string, ms = 1500) {
    // Wait for the one-time repair to either finish (flag set) or for the window to pass.
    const until = Date.now() + ms
    while (Date.now() < until) {
        const flag = (await fakeBrowser.storage.local.get(REPAIR_FLAG))[REPAIR_FLAG]
        if (flag) break
        await new Promise(resolve => setTimeout(resolve, 50))
    }
    return {
        flag: (await fakeBrowser.storage.local.get(REPAIR_FLAG))[REPAIR_FLAG],
        stub: await db.manga.get(stubId),
        chapters: await db.chapters.where("mangaId").equals(stubId).count()
    }
}

describe("startup placeholder repair on a registry that never got the added sources", { timeout: 60_000 }, () => {
    it("control: with the added source registered, the repair runs, asks that source nothing and keeps the placeholder", async () => {
        const resolveChapter = vi.fn(async () => {
            throw new Error("blocked")
        })
        replaceExport("../features/sources/arch-sources", "initUserSources", async () => {
            const { sourceRegistry } = await import("@amr/sources")
            sourceRegistry.upsert({
                manifest: { id: SOURCE_ID, name: "Added", version: "1", domains: ["added-reader.example"] },
                match: (url: URL) => (url.hostname === "added-reader.example" ? "chapter" : "none"),
                resolveChapter
            } as never)
        })
        const stubId = "user:added-reader:manga:stub-control"

        const { db } = await startWorkerWithStub(stubId)
        const after = await repairSettled(db, stubId)

        expect(resolveChapter).not.toHaveBeenCalled()
        expect(after.stub, "placeholder removed with its chapters on no other title").toBeDefined()
        expect(after.chapters).toBe(3)
        expect((await fakeBrowser.storage.local.get("siteWideStubRepairKept1"))["siteWideStubRepairKept1"]).toEqual([
            stubId
        ])
    })

    it("added-source registration rejected: the placeholder is kept and the one-time repair is not used up", async () => {
        replaceExport("../features/sources/arch-sources", "initUserSources", () =>
            Promise.reject(new Error("IndexedDB UnknownError"))
        )
        const stubId = "user:added-reader:manga:stub-reject"

        const { db } = await startWorkerWithStub(stubId)
        const after = await repairSettled(db, stubId)

        expect(after.stub, "placeholder removed while its site was not registered").toBeDefined()
        expect(after.chapters).toBe(3)
        expect(after.flag, "repair marked done although it could not recognise the site").toBeFalsy()
    })

    it("added-source registration still running at the 5 s gate cap: the placeholder is kept", async () => {
        replaceExport("../features/sources/arch-sources", "initUserSources", () => new Promise(() => {}))
        const stubId = "user:added-reader:manga:stub-slow"

        const { db } = await startWorkerWithStub(stubId)
        const after = await repairSettled(db, stubId, 7000)

        expect(after.stub, "placeholder removed while its site was not registered").toBeDefined()
        expect(after.flag, "repair marked done although it could not recognise the site").toBeFalsy()
    })

    it("source registration gate step throws: the worker must not run source-dependent repair with no gate", async () => {
        replaceExport("./user-sources-ready", "beginUserSourcesInit", () => {
            throw new Error("step broke")
        })
        const initUserSources = vi.fn(async () => {})
        replaceExport("../features/sources/arch-sources", "initUserSources", initUserSources)
        const stubId = "user:added-reader:manga:stub-gate"

        const { db } = await startWorkerWithStub(stubId)
        const after = await repairSettled(db, stubId)

        expect(initUserSources, "added sources were never registered").not.toHaveBeenCalled()
        expect(after.stub, "placeholder removed by a repair that ran with no registration at all").toBeDefined()
        expect(after.flag, "one-time repair used up with no registration at all").toBeFalsy()
    })
})
