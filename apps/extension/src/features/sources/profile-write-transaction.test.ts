import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"

// A profile is stored from inside a Dexie transaction in two places. Storage answers over IPC in a browser, so
// anything in that transaction that waits for it outlives the transaction.

const host = (n: number) => `reader${n}.example`
const profileOf = (n: number) => ({
    profileFormat: 2,
    id: `reader${n}`,
    name: "Reader",
    engine: "generic",
    origin: `https://${host(n)}`,
    domains: [host(n)],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`https://${host(n)}/*`],
    match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/ch-([0-9.]+)/?$" },
    series: { urlTemplate: "/manga/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" }
})
const seeds = new Map<string, unknown>()
vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => seeds,
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))
vi.mock("wxt/browser", () => ({ browser: { permissions: { contains: async () => true } } }))

const { runSourceMigrationSeed } = await import("./seed-register")
const { fixItHandlers } = await import("./fix-it-handlers")
const { sourceRegistry } = await import("@amr/sources")

const later = () => new Promise(r => setTimeout(r, 20))
const row = (n: number) => ({
    id: `m${n}`,
    title: "Demo",
    normalizedTitle: "demo",
    authors: [],
    status: "ongoing" as const,
    sourceId: `reader${n}`,
    sourceUrl: `https://${host(n)}/manga/demo/ch-3`,
    mangaUrl: `https://${host(n)}/manga/demo`,
    sourceMangaId: "demo",
    addedAt: 1,
    updatedAt: 1
})

beforeEach(async () => {
    await Promise.all(db.tables.map(t => t.clear()))
    seeds.clear()
    let store: Record<string, unknown> = {}
    vi.stubGlobal("browser", {
        permissions: { contains: async () => true, getAll: async () => ({ origins: [] }) },
        runtime: { getManifest: () => ({ host_permissions: [] }) },
        storage: {
            local: {
                get: async (key: string) => (await later(), key in store ? { [key]: store[key] } : {}),
                set: async (items: Record<string, unknown>) => {
                    await later()
                    store = { ...store, ...items }
                }
            }
        }
    })
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
    for (const n of [1, 2, 3]) sourceRegistry.unregister(`reader${n}`)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe("storing a profile inside a transaction, with storage that takes a while to answer", () => {
    it("turning on a library site that has no stored profile works at the first try", async () => {
        await db.manga.put(row(1))
        expect(
            await fixItHandlers["fixit:enable-site"]!(
                { type: "fixit:enable-site", sourceId: "reader1" } as never,
                {} as never
            )
        ).toEqual({ enabled: true })
    })

    it("one start seeds every site the library uses", async () => {
        for (const n of [1, 2, 3]) {
            await db.manga.put(row(n))
            seeds.set(`reader${n}`, profileOf(n))
        }
        const result = await runSourceMigrationSeed().catch((error: Error) => error.name)
        expect({ result, rows: (await db.archProfiles.toArray()).map(r => r.id).sort() }).toEqual({
            result: { seeded: ["reader1", "reader2", "reader3"], alreadyDone: false },
            rows: ["reader1", "reader2", "reader3"]
        })
    })
})
