import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { RecCandidate } from "../metadata/recommendations"
import type { Suggestion } from "./suggestions"

vi.stubGlobal("browser", fakeBrowser)

vi.mock("../metadata/anilist", () => ({
    anilistProvider: { getRecommendations: vi.fn(), browseByGenre: vi.fn(), getSequels: vi.fn() }
}))

vi.mock("../community/community", async () => {
    const actual = await vi.importActual<typeof import("../community/community")>("../community/community")
    return {
        ...actual,
        communityConfigured: true,
        getCommunityProfile: vi.fn()
    }
})

const { db } = await import("../../core/db/database")
const { anilistProvider } = await import("../metadata/anilist")
const getRecommendations = vi.mocked(anilistProvider.getRecommendations!)
const browseByGenre = vi.mocked(anilistProvider.browseByGenre!)
const community = await import("../community/community")
const getCommunityProfile = vi.mocked(community.getCommunityProfile)
const { suggestionsHandlers } = await import("./suggestions-handlers")

const ctx = { sender: {} as never }

function ownedManga(overrides: Partial<LibraryManga> & Pick<LibraryManga, "id" | "title">): LibraryManga {
    return {
        sourceId: "mangadex",
        sourceUrl: `https://mangadex.org/title/${overrides.id}`,
        normalizedTitle: overrides.title.toLowerCase(),
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

const disabledProfile = {
    enabled: false,
    username: "",
    userId: "",
    secret: "",
    lastSyncAt: 0,
    communityRank: null,
    recommendations: [],
    newAchievements: [],
    communityStats: null,
    consentVersion: 0,
    consentAt: 0,
    declined: false
}

async function getSuggestions(force?: boolean): Promise<Suggestion[]> {
    const result = await suggestionsHandlers["suggestions:get"]!(
        { type: "suggestions:get", ...(force !== undefined ? { force } : {}) },
        ctx
    )
    return result as Suggestion[]
}

beforeEach(async () => {
    fakeBrowser.reset()
    vi.clearAllMocks()
    getRecommendations.mockReset()
    browseByGenre.mockReset()
    await db.manga.clear()
    await db.sourceLinks.clear()
    getRecommendations.mockResolvedValue([])
    browseByGenre.mockResolvedValue([])
    getCommunityProfile.mockResolvedValue(disabledProfile)
})

describe("suggestions:get", () => {
    it("excludes owned titles and surfaces new recommendations", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100, genres: ["Action"] }))
        await db.manga.put(ownedManga({ id: "m2", title: "Owned Two", anilistId: 200, genres: ["Comedy"] }))

        const candidates: RecCandidate[] = [
            { anilistId: 200, title: "Owned Two", genres: ["Comedy"] },
            { anilistId: 999, title: "Fresh Pick", genres: ["Action"] }
        ]
        getRecommendations.mockResolvedValueOnce(candidates).mockResolvedValueOnce([])

        const suggestions = await getSuggestions()

        expect(suggestions.map(s => s.anilistId)).toEqual([999])
        expect(suggestions[0]!.title).toBe("Fresh Pick")
    })

    it("caches the computed list with a timestamp in storage.local", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])

        await getSuggestions()

        const stored = await fakeBrowser.storage.local.get("suggestions")
        const cache = stored["suggestions"] as { suggestions: Suggestion[]; updatedAt: number }
        expect(cache.suggestions.map(s => s.anilistId)).toEqual([999])
        expect(cache.updatedAt).toBeGreaterThan(0)
    })

    it("returns the fresh cache without recomputing", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])

        await getSuggestions()
        expect(getRecommendations).toHaveBeenCalledTimes(1)

        const second = await getSuggestions()
        expect(getRecommendations).toHaveBeenCalledTimes(1)
        expect(second.map(s => s.anilistId)).toEqual([999])
    })

    it("recomputes on force but reuses the cached AniList recs (no re-fetch)", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValue([{ anilistId: 999, title: "Fresh Pick" }])

        await getSuggestions()
        expect(getRecommendations).toHaveBeenCalledTimes(1)

        // Force bypasses the 6h suggestions cache and re-scores, but the per-seed rec cache is
        // still fresh - so AniList is NOT hit again. This is the point of the rec cache: a
        // recompute (Discover open, mark-as-read, revalidate) costs ~0 AniList calls once warm.
        const forced = await getSuggestions(true)
        expect(getRecommendations).toHaveBeenCalledTimes(1)
        expect(forced.map(s => s.anilistId)).toEqual([999])
    })

    it("shows a title that is put back at once, also after the picks were worked out without it", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValue([
            { anilistId: 7, title: "Sent Away" },
            { anilistId: 8, title: "Kept" }
        ])
        await suggestionsHandlers["suggestions:hide"]!({ type: "suggestions:hide", anilistId: 7 }, ctx)
        expect((await getSuggestions(true)).map(s => s.anilistId)).toEqual([8])
        await suggestionsHandlers["suggestions:unhide"]!({ type: "suggestions:unhide", anilistId: 7 }, ctx)
        expect((await getSuggestions()).map(s => s.anilistId).sort()).toEqual([7, 8])
    })

    it("only calls AniList for a newly-added seed, not the whole cached set", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "One", anilistId: 100 }))
        getRecommendations.mockResolvedValue([{ anilistId: 999, title: "Pick" }])
        await getSuggestions()
        expect(getRecommendations).toHaveBeenCalledTimes(1)

        // Add a second seed and force: only the new seed (200) is fetched; 100 is served
        // from the rec cache.
        await db.manga.put(ownedManga({ id: "m2", title: "Two", anilistId: 200 }))
        await getSuggestions(true)
        expect(getRecommendations).toHaveBeenCalledTimes(2)
        expect(getRecommendations).toHaveBeenLastCalledWith(200)
    })

    it("returns an empty list for an empty library without calling AniList", async () => {
        const suggestions = await getSuggestions()

        expect(suggestions).toEqual([])
        expect(getRecommendations).not.toHaveBeenCalled()
    })

    it("skips owned titles that have no anilistId", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "No Anilist" }))

        const suggestions = await getSuggestions()

        expect(getRecommendations).not.toHaveBeenCalled()
        expect(suggestions).toEqual([])
    })

    it("falls back to the previous cache when a later recompute yields nothing", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])
        await getSuggestions()

        getRecommendations.mockResolvedValue([])
        const degraded = await getSuggestions(true)

        expect(degraded.map(s => s.anilistId)).toEqual([999])
    })

    it("tells a Refresh that the library could not be read, and keeps the cached list", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])
        await getSuggestions()

        vi.spyOn(console, "warn").mockImplementation(() => {})
        const toArray = vi.spyOn(db.manga, "toArray").mockRejectedValueOnce(new Error("db down"))

        await expect(getSuggestions(true)).rejects.toThrow("db down")
        toArray.mockRestore()
        expect((await getSuggestions()).map(s => s.anilistId)).toEqual([999])
    })

    it("folds in community co-read picks when the profile is opted in", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])
        getCommunityProfile.mockResolvedValue({
            ...disabledProfile,
            enabled: true,
            userId: "user-1",
            secret: "",
            recommendations: [{ title: "Fresh Pick", sourceId: "mangadex" }]
        })

        const suggestions = await getSuggestions()

        expect(suggestions[0]!.community).toBe(true)
    })

    it("degrades to content-based when the community profile is disabled", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])

        const suggestions = await getSuggestions()

        expect(suggestions[0]!.community).toBe(false)
    })
})

describe("suggestions:get - bughunt regressions", () => {
    it("shares one AniList fan-out across concurrent cold requests", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100, genres: ["Action"] }))
        getRecommendations.mockImplementation(
            () =>
                new Promise<RecCandidate[]>(resolve =>
                    setTimeout(() => resolve([{ anilistId: 999, title: "Fresh Pick", genres: ["Action"] }]), 20)
                )
        )

        const [a, b] = await Promise.all([getSuggestions(), getSuggestions()])

        expect(a.map(s => s.anilistId)).toEqual([999])
        expect(b.map(s => s.anilistId)).toEqual([999])
        expect(getRecommendations).toHaveBeenCalledTimes(1)
    })

    it("says that it failed when it has no list to show, instead of an empty one", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        vi.spyOn(console, "warn").mockImplementation(() => {})
        vi.spyOn(fakeBrowser.storage.local, "get").mockRejectedValueOnce(new Error("storage unavailable"))
        await expect(getSuggestions()).rejects.toThrow("storage unavailable")
    })

    it("returns freshly-computed suggestions even when the cache write fails", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100, genres: ["Action"] }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick", genres: ["Action"] }])
        vi.spyOn(console, "warn").mockImplementation(() => {})
        vi.spyOn(fakeBrowser.storage.local, "set").mockRejectedValueOnce(new Error("quota / io error"))

        const result = await getSuggestions()
        expect(result.map(s => s.anilistId)).toEqual([999])
    })

    it("force runs a fresh compute over the current library, not a stale in-flight revalidate", async () => {
        // A stale cache drives the non-force path into a background revalidate. That
        // revalidate captures a snapshot of the library BEFORE the new seed is added; a
        // force arriving while it is in flight must not reuse it, it must recompute over
        // the current library and surface the newly-added seed's recommendation.
        await db.manga.put(ownedManga({ id: "m1", title: "Seed A", anilistId: 100, lastReadAt: 2 }))
        await fakeBrowser.storage.local.set({
            suggestions: { suggestions: [], updatedAt: Date.now() - 7 * 60 * 60 * 1000 }
        })

        let signalFirstCall!: () => void
        const firstCalled = new Promise<void>(resolve => {
            signalFirstCall = resolve
        })
        // The parked revalidate's getRecommendations(100) never resolves, keeping that
        // compute in flight. Every later call resolves so the force compute can finish.
        getRecommendations.mockImplementationOnce(() => {
            signalFirstCall()
            return new Promise<RecCandidate[]>(() => {})
        })
        getRecommendations.mockImplementation(async anilistId =>
            anilistId === 200 ? [{ anilistId: 999, title: "Fresh Pick" }] : []
        )

        // Non-force: returns the stale cache instantly and starts the parked revalidate.
        const stale = await getSuggestions(false)
        expect(stale).toEqual([])
        await firstCalled

        // Library changes after the stale revalidate captured its snapshot.
        await db.manga.put(ownedManga({ id: "m2", title: "Seed B", anilistId: 200, lastReadAt: 3 }))

        const forced = await getSuggestions(true)
        expect(forced.map(s => s.anilistId)).toEqual([999])

        const stored = await fakeBrowser.storage.local.get("suggestions")
        const cache = stored["suggestions"] as { suggestions: Suggestion[] }
        expect(cache.suggestions.map(s => s.anilistId)).toEqual([999])
    })
})

describe("suggestions:get - genre fill", () => {
    it("backfills a thin pool with top-genre browse picks, excluding owned", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned Action", anilistId: 100, genres: ["Action"] }))
        // Only one weak rec -> pool is under MIN_POOL, so genre-fill kicks in.
        getRecommendations.mockResolvedValue([{ anilistId: 999, title: "Rec Pick", genres: ["Action"] }])
        browseByGenre.mockResolvedValue([
            { anilistId: 100, title: "Owned Action", genres: ["Action"] }, // owned -> excluded
            { anilistId: 999, title: "Rec Pick", genres: ["Action"] }, // already scored -> excluded
            { anilistId: 555, title: "Genre Fill", genres: ["Action"], averageScore: 80 }
        ])

        const result = await getSuggestions()
        const ids = result.map(s => s.anilistId)

        expect(browseByGenre).toHaveBeenCalledWith("Action", expect.any(Number))
        expect(ids).toContain(555)
        expect(ids).toContain(999)
        expect(ids).not.toContain(100)
        // The real recommendation outranks the genre-fill pick.
        expect(ids.indexOf(999)).toBeLessThan(ids.indexOf(555))
    })

    it("does not browse when the pool is already large enough", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned", anilistId: 100, genres: ["Action"] }))
        const many: RecCandidate[] = Array.from({ length: 30 }, (_, i) => ({
            anilistId: 1000 + i,
            title: `Rec ${i}`
        }))
        getRecommendations.mockResolvedValue(many)

        await getSuggestions()

        expect(browseByGenre).not.toHaveBeenCalled()
    })
})

describe("suggestions:get - a Refresh", () => {
    const owned = () => db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100, genres: ["Action"] }))
    const refused = new Error("AniList API 429")

    it("fails only when nothing AniList was asked got an answer", async () => {
        await owned()
        await db.manga.put(ownedManga({ id: "m2", title: "Owned Two", anilistId: 200, lastReadAt: 9 }))
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        browseByGenre.mockRejectedValue(refused)
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }]).mockRejectedValue(refused)
        expect((await getSuggestions(true)).map(s => s.anilistId)).toEqual([999])
        await expect(getSuggestions(true)).rejects.toThrow("429")
        expect((await getSuggestions()).map(s => s.anilistId)).toEqual([999])
    })

    it("gives the new picks when only the last of six titles got no answer", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const add = (n: number) =>
            db.manga.put(ownedManga({ id: `m${n}`, title: `Owned ${n}`, anilistId: n, lastReadAt: 10 - n }))
        for (let n = 1; n <= 5; n++) await add(n)
        getRecommendations.mockImplementation(async id => [{ anilistId: 900 + id, title: `Pick ${id}` }])
        browseByGenre.mockResolvedValue([])
        expect(await getSuggestions(true)).toHaveLength(5)
        await fakeBrowser.storage.local.set({ suggestions: { suggestions: [], updatedAt: Date.now() } })
        await add(6)
        getRecommendations.mockReset().mockRejectedValue(refused)
        browseByGenre.mockRejectedValue(refused)
        expect(await getSuggestions(true)).toHaveLength(5)
        expect(getRecommendations.mock.calls).toEqual([[6]])
        await expect(getSuggestions(true)).rejects.toThrow("429")
    })

    it("does not fail when nothing had to be asked", async () => {
        await owned()
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }]).mockRejectedValue(refused)
        browseByGenre.mockResolvedValueOnce([]).mockRejectedValue(refused)
        await getSuggestions()
        expect((await getSuggestions(true)).map(s => s.anilistId)).toEqual([999])
    })
})

describe("suggestions:get - titles already in the library", () => {
    it("drops a cached pick the moment the title is added to the library, before any recompute", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([{ anilistId: 999, title: "Fresh Pick" }])
        expect((await getSuggestions()).map(s => s.anilistId)).toEqual([999])

        await db.manga.put(ownedManga({ id: "m2", title: "Fresh Pick" }))

        expect(await getSuggestions()).toEqual([])
        expect(getRecommendations).toHaveBeenCalledTimes(1)
    })

    it("asks again at the next visit for what AniList gave no answer to, and keeps the rest", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        await db.manga.put(
            ownedManga({ id: "m1", title: "Owned One", anilistId: 100, lastReadAt: 2, genres: ["Action"] })
        )
        await db.manga.put(ownedManga({ id: "m2", title: "Owned Two", anilistId: 200, lastReadAt: 1 }))
        const refused = new Error("AniList API 429")
        getRecommendations.mockResolvedValueOnce([]).mockRejectedValue(refused)
        browseByGenre.mockRejectedValue(refused)
        await expect(getSuggestions()).rejects.toThrow("429")

        getRecommendations.mockReset().mockResolvedValue([{ anilistId: 999, title: "Fresh Pick" }])
        browseByGenre.mockReset().mockResolvedValue([])
        expect((await getSuggestions()).map(s => s.anilistId)).toEqual([999])
        expect(getRecommendations.mock.calls).toEqual([[200]])
        expect(browseByGenre).toHaveBeenCalledOnce()
    })

    it("drops a pick the library holds under another of its names, including a name another source gives it", async () => {
        await db.manga.put(ownedManga({ id: "m1", title: "Owned One", anilistId: 100 }))
        getRecommendations.mockResolvedValueOnce([
            { anilistId: 999, title: "Solo Leveling", searchTitles: ["Solo Leveling", "Na Honjaman Level Up"] },
            { anilistId: 998, title: "Other Pick" }
        ])
        expect((await getSuggestions()).map(s => s.anilistId).sort()).toEqual([998, 999])

        await db.manga.put(ownedManga({ id: "site:manga:x", title: "Some Site Name" }))
        await db.sourceLinks.put({
            mangaId: "site:manga:x",
            sourceId: "site",
            url: "https://site.example/x",
            title: "Na Honjaman Level Up",
            addedAt: 1,
            updatedAt: 1
        })

        expect((await getSuggestions()).map(s => s.anilistId)).toEqual([998])
    })
})

describe("suggestions:continue", () => {
    const getSequels = vi.mocked(anilistProvider.getSequels!)
    const read = (id: number) =>
        db.manga.put(
            ownedManga({ id: `m${id}`, title: `Title ${id}`, anilistId: id, lastReadAt: id, lastReadChapterNumber: 3 })
        )
    const nextParts = async () => {
        const rail = await suggestionsHandlers["suggestions:continue"]!({ type: "suggestions:continue" }, ctx)
        return (rail as Suggestion[]).map(({ anilistId }) => anilistId)
    }
    // Every question waits until it is let through, so a test decides what happens while it is out.
    let asked: { id: number; answer: () => void }[]
    beforeEach(() => {
        asked = []
        getSequels.mockReset()
        getSequels.mockImplementation(
            id =>
                new Promise(resolve =>
                    asked.push({ id, answer: () => resolve([{ anilistId: id + 1000, title: `Next ${id}` }]) })
                )
        )
    })
    const answerFor = async (id: number) => {
        await vi.waitFor(() => expect(asked.some(question => question.id === id)).toBe(true))
        asked.find(question => question.id === id)!.answer()
    }

    it("counts a title that was read while the others were asked for, now and on the next visit", async () => {
        await read(1)
        const first = nextParts()
        await vi.waitFor(() => expect(asked).toHaveLength(1))
        await read(2)
        const second = nextParts()
        await answerFor(1)
        await answerFor(2)

        expect(await second).toEqual([1002, 1001])
        expect(await first).toEqual([1002, 1001])
        expect(await nextParts()).toEqual([1002, 1001])
        expect(asked.map(({ id }) => id)).toEqual([1, 2])
    })

    it("does not offer a next part that was added to the library meanwhile", async () => {
        await read(1)
        const rail = nextParts()
        await vi.waitFor(() => expect(asked).toHaveLength(1))
        await db.manga.put(ownedManga({ id: "m1001", title: "Next 1", anilistId: 1001 }))
        await answerFor(1)
        expect(await rail).toEqual([])
    })

    it("asks only for the rest after a question failed", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        await read(1)
        await read(2)
        getSequels
            .mockResolvedValueOnce([{ anilistId: 1002, title: "Next 2" }])
            .mockRejectedValueOnce(new Error("AniList API 429"))
        expect(await nextParts()).toEqual([])
        const again = nextParts()
        await answerFor(1)
        expect(await again).toEqual([1002, 1001])
        expect(asked.map(({ id }) => id)).toEqual([1])
    })

    it("is not kept when a question fails, and is built at the next visit", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined)
        await read(1)
        getSequels.mockRejectedValueOnce(new Error("offline"))
        expect(await nextParts()).toEqual([])
        const again = nextParts()
        await answerFor(1)
        expect(await again).toEqual([1001])
    })
})
