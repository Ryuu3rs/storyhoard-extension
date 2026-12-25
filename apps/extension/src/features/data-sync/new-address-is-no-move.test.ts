import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"

// A site gives a series another address and the title follows it there. The reader did not move the title to that site
// by it, so a copy of such a library does not undo a move made on another device.

const NEW_SLUG = "moon-222"
vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    findMovedSeriesFor: async () => ({ sourceMangaId: NEW_SLUG, mangaUrl: at("old", NEW_SLUG) }),
    listMangaChapters: async () => list("old", NEW_SLUG, 10)
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { DETECTED_SOURCE_PREFIX } = await import("../../core/config")
const { trackExternalChapter } = await import("../../core/repositories/chapters")
const { promoteDetectedManga } = await import("../../core/repositories/library")
const { restoreSourceLink } = await import("../../core/repositories/shadows")
const { libraryHandlers } = await import("../library/handlers")
const { followMovedSeries } = await import("../sources/moved-series")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")
const ctx = { sender: {} as never }

const START = 1_800_000_000_000
const HOUR = 3_600_000
const ID = "old:manga:moon-111"
const at = (site: string, slug: string, page = "") => `https://${site}.example/manga/${slug}${page}`
const list = (site: string, slug: string, last: number, mangaId = ID): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, slug, `/ch-${i + 1}`),
        sortKey: i + 1
    }))
const link = (over: Partial<SourceLinkRecord> = {}): SourceLinkRecord => ({
    mangaId: ID,
    sourceId: "old",
    sourceMangaId: "moon-111",
    url: at("old", "moon-111"),
    addedAt: START,
    updatedAt: START,
    ...over
})
const row = (over: Partial<LibraryManga> = {}): LibraryManga => ({
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "ongoing",
    addedAt: START,
    updatedAt: START,
    sourceId: "old",
    sourceMangaId: "moon-111",
    sourceUrl: at("old", "moon-111", "/ch-10"),
    mangaUrl: at("old", "moon-111"),
    latestChapterId: "old:10",
    latestChapterNumber: 10,
    ...over
})
const put = async (title: LibraryManga, itsLink: SourceLinkRecord, last = 10) => {
    await db.manga.put(title)
    await db.sourceLinks.put(itsLink)
    await db.chapters.bulkPut(list(title.sourceId, title.sourceMangaId!, last, title.id))
}
const clear = () => Promise.all(db.tables.map(table => table.clear()))
const copy = async () => structuredClone(await dataSyncSettingsHandlers["data:export"]!({ type: "data:export" }, ctx))
const take = (envelope: unknown) =>
    dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)

const openAtNewAddress = async () => {
    const seen = await trackExternalChapter({
        url: at("old", NEW_SLUG, "/ch-6"),
        sourceId: "old",
        completed: true,
        createIfMissing: false,
        mangaInfo: { sourceMangaId: NEW_SLUG, mangaUrl: at("old", NEW_SLUG) },
        matchers: { normalizeSlug: slug => slug.replace(/-\d+$/, "") }
    })
    expect(seen).toMatchObject({ mangaId: ID, created: false })
}

// How a title comes to the new address, and the id it has then.
const ways: Record<string, { id: string; follow: () => Promise<unknown> }> = {
    "a chapter was opened at the new address": {
        id: ID,
        follow: async () => {
            await put(row(), link())
            vi.setSystemTime(START + 2 * HOUR)
            await openAtNewAddress()
        }
    },
    "a second copy at the new address was joined to it": {
        id: ID,
        follow: async () => {
            const there = { sourceMangaId: NEW_SLUG, addedAt: START + HOUR, updatedAt: START + HOUR }
            const id = `old:manga:${NEW_SLUG}`
            const mangaUrl = at("old", NEW_SLUG)
            await put(row({ ...there, id, mangaUrl }), link({ ...there, mangaId: id, url: mangaUrl }))
            await put(row(), link())
            vi.setSystemTime(START + 2 * HOUR)
            await libraryHandlers["library:merge"]!({ type: "library:merge", primaryId: ID, loserIds: [id] }, ctx)
        }
    },
    "an update check found the series there": {
        id: `old:manga:${NEW_SLUG}`,
        follow: async () => {
            await put(row(), link())
            vi.setSystemTime(START + 2 * HOUR)
            expect(await followMovedSeries(row(), link(), "en")).toBeDefined()
        }
    },
    "the site it was only detected on is followed now": {
        id: ID,
        follow: async () => {
            const sourceId = `${DETECTED_SOURCE_PREFIX}old.example`
            const id = `${sourceId}:manga:moon-111`
            await put(row({ id, sourceId }), link({ mangaId: id, sourceId }))
            vi.setSystemTime(START + 2 * HOUR)
            expect(await promoteDetectedManga(sourceId, "old")).toBe(1)
        }
    }
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(START)
    fakeBrowser.reset()
    await clear()
})
afterEach(() => void vi.useRealTimers())

describe.each(Object.entries(ways))("a copy of a library where %s", (_, { id, follow }) => {
    const sites = async () => [(await db.manga.get(id))?.sourceId, (await db.sourceLinks.get(id))?.sourceId]

    it("does not take a title back that the reader moved to another site here", async () => {
        await follow()
        const envelope = await copy()
        await clear()
        const moved = { sourceId: "new", sourceMangaId: "moon" }
        await put(
            row({ ...moved, id, mangaUrl: at("new", "moon"), latestChapterId: "new:12", latestChapterNumber: 12 }),
            link({ ...moved, mangaId: id, url: at("new", "moon"), updatedAt: START + HOUR }),
            12
        )
        await take(envelope)
        expect(await sites()).toEqual(["new", "new"])
    })

    it("still brings a later move along", async () => {
        await follow()
        const moved = { sourceId: "new", sourceMangaId: "moon" }
        await put(
            row({ ...moved, id, mangaUrl: at("new", "moon") }),
            link({ ...(await db.sourceLinks.get(id)), ...moved, url: at("new", "moon"), updatedAt: START + 3 * HOUR })
        )
        const envelope = await copy()
        await clear()
        await put(row({ id }), link({ mangaId: id }))
        await take(envelope)
        expect(await sites()).toEqual(["new", "new"])
    })
})

describe("a copy of a library where the title is at the new address of its site", () => {
    it.each(["a chapter was opened at the new address", "a second copy at the new address was joined to it"])(
        "brings that address along: %s",
        async way => {
            await ways[way]!.follow()
            const envelope = await copy()
            await clear()
            await put(row(), link())
            await take(envelope)
            expect(await db.manga.get(ID)).toMatchObject({ sourceMangaId: NEW_SLUG, mangaUrl: at("old", NEW_SLUG) })
            expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceMangaId: NEW_SLUG, url: at("old", NEW_SLUG) })
        }
    )
})

// Version 0.35.3 could take the link of a moved title from a file and leave the row on the site it was on.
describe("a chapter opened at the new address of a title whose link is on another site", () => {
    it("leaves the link alone, which then tells where the title belongs", async () => {
        const elsewhere = { sourceId: "new", sourceMangaId: "moon", url: at("new", "moon"), updatedAt: START + HOUR }
        await put(row(), link(elsewhere))
        vi.setSystemTime(START + 2 * HOUR)
        await openAtNewAddress()
        expect(await db.sourceLinks.get(ID)).toEqual(link(elsewhere))
        expect(await restoreSourceLink(ID)).toEqual(link(elsewhere))
        expect(await db.manga.get(ID)).toMatchObject({ sourceId: "new", mangaUrl: at("new", "moon") })
    })
})
