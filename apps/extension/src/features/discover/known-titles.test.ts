import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { Suggestion } from "./suggestions"

vi.stubGlobal("browser", fakeBrowser)
vi.mock("../metadata/anilist", () => ({
    anilistProvider: { getRecommendations: vi.fn(), browseByGenre: vi.fn(), getSequels: vi.fn() }
}))

const { db } = await import("../../core/db/database")
const { suggestionsHandlers } = await import("./suggestions-handlers")
const { withoutKnown } = await import("./known-titles")

const ctx = { sender: {} as never }

function held(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "example",
        sourceUrl: `https://reader.example/title/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

const pick = (anilistId: number, title: string, searchTitles: string[] = []): Suggestion => ({
    anilistId,
    title,
    frequency: 1,
    overlapScore: 0,
    community: false,
    score: 1,
    reasons: [],
    searchTitles
})

const rail = (anilistId: number, title: string, altTitles: string[] = []) => [
    {
        rail: "trending" as const,
        label: "Trending",
        note: null,
        genre: null,
        items: [
            {
                anilistId,
                workId: null,
                title,
                altTitles,
                cover: null,
                mediaType: null,
                genres: [],
                metric: "1K follows"
            }
        ]
    }
]

async function picksShown(list: Suggestion[]): Promise<string[]> {
    await fakeBrowser.storage.local.set({ suggestions: { suggestions: list, updatedAt: Date.now() } })
    const shown = (await suggestionsHandlers["suggestions:get"]!({ type: "suggestions:get" }, ctx)) as Suggestion[]
    return shown.map(s => s.title)
}

const railShown = async (rails: ReturnType<typeof rail>) =>
    (await withoutKnown({ rails, source: "discover", fetchedAt: 1 })).rails.flatMap(r => r.items.map(i => i.title))

beforeEach(async () => {
    fakeBrowser.reset()
    await db.manga.clear()
    await db.sourceLinks.clear()
})

describe("Discover leaves out what the reader knows already", () => {
    it.each(["planning", "dropped", "paused", undefined] as const)("in both lists, with status %s", async status => {
        await db.manga.add(held({ id: "a", title: "Iron Garden", ...(status ? { readingStatus: status } : {}) }))
        expect(await railShown(rail(1, "Iron Garden"))).toEqual([])
        expect(await picksShown([pick(1, "Iron Garden")])).toEqual([])
    })

    it("in the weeb.ltd rails, a title marked Not interested", async () => {
        await suggestionsHandlers["suggestions:hide"]!({ type: "suggestions:hide", anilistId: 7 }, ctx)
        expect(await picksShown([pick(7, "Glass Harbour")])).toEqual([])
        expect(await railShown(rail(7, "Glass Harbour"))).toEqual([])
    })

    it("in the weeb.ltd rails, a title another of its sites names differently", async () => {
        await db.manga.add(held({ id: "a", title: "Tetsu no Niwa" }))
        await db.sourceLinks.add({
            id: "l",
            mangaId: "a",
            sourceId: "other",
            sourceUrl: "https://other.example/iron-garden",
            title: "Iron Garden",
            createdAt: 1,
            updatedAt: 1
        } as never)
        expect(await picksShown([pick(1, "Iron Garden")])).toEqual([])
        expect(await railShown(rail(1, "Iron Garden"))).toEqual([])
    })

    it.each([
        ["The Iron Garden", "Iron Garden"],
        ["Iron-Garden", "Iron Garden"],
        ["Iron Garden (Official)", "Iron Garden"],
        ["Iron Garden’s End", "Iron Garden's End"]
    ])("in the picks, %s held and %s offered", async (mine, offered) => {
        await db.manga.add(held({ id: "a", title: mine }))
        expect(await railShown(rail(1, offered))).toEqual([])
        expect(await picksShown([pick(1, offered)])).toEqual([])
    })

    it("not another work that shares only a short other name", async () => {
        await db.manga.add(held({ id: "a", title: "Silver Lake", anilistId: 20, altTitles: ["SL", "Gin no Mizuumi"] }))
        const other = (id: number, name: string) => pick(id, "Salt Lighthouse", ["Salt Lighthouse", name])
        expect(await picksShown([other(21, "SL")])).toEqual(["Salt Lighthouse"])
        expect(await railShown(rail(21, "Salt Lighthouse", ["SL"]))).toEqual(["Salt Lighthouse"])
        expect(await picksShown([other(21, "Gin no Mizuumi")])).toEqual([])
        expect(await picksShown([pick(21, "SL")])).toEqual([])
        await db.manga.update("a", { title: "SL" })
        expect(await picksShown([other(21, "SL")])).toEqual([])
    })

    it("a short other name still counts when AniList does not tell the two apart", async () => {
        await db.manga.add(held({ id: "a", title: "Silver Lake", altTitles: ["SL"] }))
        expect(await picksShown([pick(21, "Salt Lighthouse", ["SL"])])).toEqual([])
    })

    it("in the picks, a title held under one of its other names", async () => {
        await db.manga.add(held({ id: "a", title: "Tetsu no Niwa", altTitles: ["Iron Garden"] }))
        expect(await railShown(rail(1, "Iron Garden"))).toEqual([])
        expect(await picksShown([pick(1, "Iron Garden")])).toEqual([])
    })

    const hide = (request: object) =>
        suggestionsHandlers["suggestions:hide"]!({ type: "suggestions:hide", ...request } as never, ctx)
    const hidden = () => suggestionsHandlers["suggestions:hidden"]!({ type: "suggestions:hidden" }, ctx)

    it("sends away one of two works that share a name, not both", async () => {
        await hide({ anilistId: 20, title: "Orange" })
        expect(await picksShown([pick(20, "Orange"), pick(21, "Orange")])).toEqual(["Orange"])
        expect(await railShown(rail(21, "Orange"))).toEqual(["Orange"])
    })

    it("shows no pick at all when the library cannot be read, instead of ones that were sent away", async () => {
        await hide({ anilistId: 7, title: "Glass Harbour" })
        const read = vi.spyOn(db.manga, "toArray").mockRejectedValue(new Error("db down"))
        expect(await picksShown([pick(7, "Glass Harbour"), pick(8, "Salt Road")])).toEqual([])
        read.mockRestore()
    })

    it("lists what was marked Not interested, newest first, and gives it back", async () => {
        await fakeBrowser.storage.local.set({ hiddenSuggestions: [5] })
        await Promise.all([
            hide({ anilistId: 7, title: "Glass Harbour" }),
            hide({ workId: "w_salt", title: "Salt Road" })
        ])
        expect(await hidden()).toMatchObject([
            { workId: "w_salt", title: "Salt Road" },
            { anilistId: 7, title: "Glass Harbour" },
            { anilistId: 5 }
        ])
        expect(await picksShown([pick(8, "Salt Road"), pick(5, "Old One"), pick(9, "Kept")])).toEqual(["Kept"])
        await suggestionsHandlers["suggestions:unhide"]!({ type: "suggestions:unhide", anilistId: 7 }, ctx)
        expect(await railShown(rail(7, "Glass Harbour"))).toEqual(["Glass Harbour"])
        expect(await hidden()).toHaveLength(2)
    })
})
