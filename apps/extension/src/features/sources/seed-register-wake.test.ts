import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// A worker start registers every stored profile once, through the startup gate (initUserSources in
// background.ts). The migration seed then registers only the rows it wrote itself. These pin that a
// seeded profile still resolves on the first wake after an install and on every wake after an update.

vi.stubGlobal("browser", fakeBrowser)
vi.mock("./arch-sources", async importOriginal => {
    const actual = await importOriginal<typeof import("./arch-sources")>()
    return { ...actual, registerStoredArchProfiles: vi.fn(actual.registerStoredArchProfiles) }
})

// seed-register loads first: arch-sources reaches it again through the updates and sources indexes, and a
// copy first loaded from inside the mock factory would hold the unmocked registerStoredArchProfiles.
const { runSourceMigrationSeed, isTier1Profile } = await import("./seed-register")
const { db } = await import("../../core/db/database")
const { getSourceById } = await import("./sources")
const { initUserSources, registerStoredArchProfiles } = await import("./arch-sources")
const { loadSeedProfiles } = await import("./seed-profiles")

// A source the committed seed carries a profile for. Its bundled adapter is unregistered below, as it is
// once the adapter stops shipping, so it can only resolve through the seeded profile.
const SITE = [...loadSeedProfiles()].find(([, profile]) => !isTier1Profile(profile))![0]
const seedRegistrations = vi.mocked(registerStoredArchProfiles)
const originalAdapters = sourceRegistry.list()

async function addLibraryRow(): Promise<void> {
    await db.manga.put({
        id: "m-1",
        title: "Title",
        normalizedTitle: "title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: SITE,
        sourceUrl: "https://example.test/m-1",
        sourceMangaId: "m-1"
    })
}

// A new worker: the in-memory registry starts over, so nothing a profile registered is there any more.
function restartWorker(): void {
    sourceRegistry.unregister(SITE)
}

beforeEach(async () => {
    await Promise.all(db.tables.map(t => t.clear()))
    await fakeBrowser.storage.local.clear()
    for (const adapter of originalAdapters) sourceRegistry.upsert(adapter)
    sourceRegistry.unregister(SITE)
    seedRegistrations.mockClear()
})

afterEach(() => {
    for (const adapter of originalAdapters) sourceRegistry.upsert(adapter)
})

describe("seeded profiles across worker wakes", () => {
    it("registers a profile the seed writes on the first wake after install", async () => {
        await addLibraryRow()

        await initUserSources()
        expect(getSourceById(SITE)).toBeUndefined()

        const result = await runSourceMigrationSeed()

        expect(result.seeded).toEqual([SITE])
        expect(seedRegistrations).toHaveBeenCalledTimes(1)
        expect(getSourceById(SITE)?.manifest.id).toBe(SITE)
    })

    it("registers an already-seeded profile through the startup gate after an update, with no second pass", async () => {
        await addLibraryRow()
        await runSourceMigrationSeed()
        expect(await db.archProfiles.get(SITE)).toBeDefined()

        restartWorker()
        seedRegistrations.mockClear()
        expect(getSourceById(SITE)).toBeUndefined()

        await initUserSources()
        expect(getSourceById(SITE)?.manifest.id).toBe(SITE)

        const result = await runSourceMigrationSeed()
        expect(result.seeded).toEqual([])
        expect(seedRegistrations).not.toHaveBeenCalled()
        expect(getSourceById(SITE)?.manifest.id).toBe(SITE)
    })

    it("still registers it on an idle wake, which runs only the startup gate", async () => {
        await addLibraryRow()
        await runSourceMigrationSeed()

        restartWorker()
        await initUserSources()

        expect(getSourceById(SITE)?.manifest.id).toBe(SITE)
    })

    it("registers a source added to the library after the first run when the next run seeds it", async () => {
        await runSourceMigrationSeed()
        expect(seedRegistrations).not.toHaveBeenCalled()

        await addLibraryRow()
        const result = await runSourceMigrationSeed()

        expect(result.seeded).toEqual([SITE])
        expect(seedRegistrations).toHaveBeenCalledTimes(1)
        expect(getSourceById(SITE)?.manifest.id).toBe(SITE)
    })
})
