import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import { registerFakeSites } from "../../fake-sites"
import { db, type LibraryManga } from "../../core/db/database"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { groupUpdateProblems, type UpdateStatusLike } from "../sources/fix-it-groups"

const off = vi.hoisted(() => new Set<string>())
vi.mock("../sources/arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/arch-sources")>()),
    lacksSiteAccess: async (sourceId: string) => off.has(sourceId)
}))
vi.stubGlobal("browser", fakeBrowser)

const { siteAccessChanged, updatesSourcesHandlers } = await import("./handlers")
const unregister = registerFakeSites("site-a", "site-b")
afterAll(unregister)

const TITLES = 300
beforeEach(async () => {
    fakeBrowser.reset()
    off.clear()
    await Promise.all([db.manga.clear(), db.sourceLinks.clear()])
    invalidateAllViews()
    const rows = Array.from({ length: TITLES }, (_, i) => ({
        id: `t-${String(i).padStart(3, "0")}`,
        sourceId: i < TITLES - 1 ? "site-a" : "site-b"
    }))
    await db.manga.bulkPut(
        rows.map(
            ({ id, sourceId }) =>
                ({
                    id,
                    sourceId,
                    title: id,
                    normalizedTitle: id,
                    authors: [],
                    status: "ongoing",
                    addedAt: 1,
                    updatedAt: 1,
                    sourceUrl: `https://${sourceId}.test/${id}`
                }) as LibraryManga
        )
    )
    await db.sourceLinks.bulkPut(
        rows.map(({ id, sourceId }) => ({
            mangaId: id,
            sourceId,
            sourceMangaId: id,
            url: `https://${sourceId}.test/${id}`,
            addedAt: 1,
            updatedAt: 1
        }))
    )
})

const waiting = async () => {
    const answer: unknown = await updatesSourcesHandlers["updates:get"]!({ type: "updates:get" }, { sender: {} })
    const status = answer as UpdateStatusLike & { needsRelink?: Record<string, number> }
    const { sites } = groupUpdateProblems(status)
    return {
        shown: Object.fromEntries(sites.map(site => [site.sourceId, site.titles.length])),
        counted: status.needsRelink
    }
}

it("says of no title that it waits for a site that is on again, however many there were", async () => {
    off.add("site-a").add("site-b")
    const both = { "site-a": TITLES - 1, "site-b": 1 }
    expect(await waiting()).toEqual({ shown: both, counted: both })

    off.delete("site-a")
    siteAccessChanged()
    expect(await waiting()).toEqual({ shown: { "site-b": 1 }, counted: { "site-b": 1 } })
})
