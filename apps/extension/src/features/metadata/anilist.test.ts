import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { aniListQuery, aniListRefusal, anilistProvider, findInPlaceOf, mapAniListMedia, namedMatch } from "./anilist"
import { moveClockTo, skipPauses } from "../../test-support/skip-pauses"

// The pause between two AniList requests.
skipPauses(1000)

describe("mapAniListMedia", () => {
    it("maps a full media object", () => {
        const result = mapAniListMedia({
            id: 30002,
            title: { romaji: "Berserk", english: "Berserk", native: "ベルセルク" },
            status: "RELEASING",
            format: "MANGA",
            genres: ["Action", "Horror", null],
            tags: [{ name: "Dark Fantasy" }, { name: null }, null],
            coverImage: { extraLarge: "https://img/xl.jpg", large: "https://img/l.jpg" }
        })
        expect(result).toEqual({
            anilistId: 30002,
            title: "Berserk",
            status: "ongoing",
            coverUrl: "https://img/xl.jpg",
            genres: ["Action", "Horror"],
            tags: ["Dark Fantasy"],
            isOneshot: false
        })
    })

    it("maps each AniList status to the publication enum", () => {
        const s = (status: string) => mapAniListMedia({ id: 1, status }).status
        expect(s("RELEASING")).toBe("ongoing")
        expect(s("FINISHED")).toBe("completed")
        expect(s("HIATUS")).toBe("hiatus")
        expect(s("CANCELLED")).toBe("cancelled")
        expect(s("NOT_YET_RELEASED")).toBe("unknown")
    })

    it("flags a ONE_SHOT format", () => {
        expect(mapAniListMedia({ id: 1, format: "ONE_SHOT" }).isOneshot).toBe(true)
    })

    it("falls back romaji -> native for the title and large -> nothing for cover", () => {
        const r = mapAniListMedia({
            id: 1,
            title: { romaji: "Solo Leveling" },
            coverImage: { large: "https://img/l.jpg" }
        })
        expect(r.title).toBe("Solo Leveling")
        expect(r.coverUrl).toBe("https://img/l.jpg")
    })
})

describe("anilistProvider.resolve", () => {
    afterEach(() => vi.unstubAllGlobals())

    const page = (media: unknown[]) =>
        vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { Page: { media } } }) })

    it("returns mapped metadata for a search hit", async () => {
        vi.stubGlobal("fetch", page([{ id: 105398, title: { english: "Chainsaw Man" }, status: "FINISHED" }]))
        const result = await anilistProvider.resolve({ title: "Chainsaw Man" })
        expect(result?.anilistId).toBe(105398)
        expect(result?.status).toBe("completed")
    })

    it("returns null on no match", async () => {
        vi.stubGlobal("fetch", page([]))
        expect(await anilistProvider.resolve({ title: "nonexistent" })).toBeNull()
    })

    it("does not take another series AniList ranks first for a title it does not hold", async () => {
        vi.stubGlobal(
            "fetch",
            page([
                {
                    id: 1,
                    title: { english: "Online Game Diaries" },
                    coverImage: { large: "https://s4.anilist.co/file/other.jpg" }
                }
            ])
        )
        expect(await anilistProvider.resolve({ title: "Harem Game Online Journey" })).toBeNull()
    })

    it("matches the title under any of its names, ignoring punctuation", async () => {
        vi.stubGlobal(
            "fetch",
            page([
                { id: 1, title: { english: "Return of the Mage" } },
                { id: 2, title: { romaji: "Kikan Mage" }, synonyms: ["The Dark Mages Return to Enlistment"] }
            ])
        )
        expect((await anilistProvider.resolve({ title: "The Dark Mage's Return to Enlistment" }))?.anilistId).toBe(2)
    })

    it("returns null on a network error", async () => {
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
        expect(await anilistProvider.resolve({ title: "x" })).toBeNull()
    })

    it("returns null on a non-ok response", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }))
        expect(await anilistProvider.resolve({ title: "x" })).toBeNull()
    })

    it("tells a failed lookup from one that found nothing", async () => {
        const failed = vi.fn()
        for (const answer of [
            async () => new Response("{}", { status: 429 }),
            async () => Response.json({ data: null }),
            async () => Promise.reject(new TypeError("Failed to fetch"))
        ]) {
            vi.stubGlobal("fetch", vi.fn(answer))
            expect(await anilistProvider.resolve({ title: "Quiet Baker" }, failed)).toBeNull()
        }
        expect(failed).toHaveBeenCalledTimes(3)
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ data: { Page: { media: [] } } }))
        )
        expect(await anilistProvider.resolve({ title: "Quiet Baker" }, failed)).toBeNull()
        expect(failed).toHaveBeenCalledTimes(3)
    })

    it("says why AniList refused a lookup and how long it asks to wait", async () => {
        const failed = vi.fn()
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "95" } }))
        )
        await anilistProvider.resolve({ title: "Quiet Baker" }, failed)
        expect(failed).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: "AniList API 429", retryAfterMs: 95_000 })
        )
    })

    it("returns null for an empty title without calling fetch", async () => {
        const fetchMock = vi.fn()
        vi.stubGlobal("fetch", fetchMock)
        expect(await anilistProvider.resolve({ title: "   " })).toBeNull()
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe("namedMatch", () => {
    it("matches a subtitle written with other separators", () => {
        const results = [
            { id: 7, title: { romaji: "Bouken-ka ni Narou!: Skill Board de Dungeon Kouryaku" } },
            { id: 8, title: { romaji: "Narou Diaries" } }
        ]
        expect(namedMatch(results, "Bouken-ka ni Narou! ~Skill Board de Dungeon Kouryaku~")?.id).toBe(7)
    })

    it("does not link a spin-off to its parent series", () => {
        expect(namedMatch([{ id: 7, title: { english: "Hero" } }], "Hero: Side Story")).toBeUndefined()
    })

    it("does not link a title to another that only starts the same way", () => {
        expect(namedMatch([{ id: 7, title: { romaji: "Re:Monster" } }], "Re:Something")).toBeUndefined()
    })

    it("folds accents and full-width forms", () => {
        expect(namedMatch([{ id: 3, title: { english: "Pokemon Adventures" } }], "Pokémon Adventures")?.id).toBe(3)
        expect(namedMatch([{ id: 4, title: { english: "Solo Climb" } }], "Ｓｏｌｏ Ｃｌｉｍｂ")?.id).toBe(4)
    })

    it("prefers the comic over a novel of the same name", () => {
        const results = [
            { id: 1, format: "NOVEL", popularity: 9000, title: { english: "Solo Climb" } },
            { id: 2, format: "MANGA", popularity: 10, title: { english: "Solo Climb" } }
        ]
        expect(namedMatch(results, "Solo Climb")?.id).toBe(2)
    })

    describe("of two series with the title's name", () => {
        afterEach(() => vi.unstubAllGlobals())
        const A = { id: 1, title: { english: "Solo Climb" }, status: "RELEASING", genres: ["Action"] }
        const B = { ...A, id: 2, status: "FINISHED", genres: ["Drama"] }
        const comic = { format: "MANGA", isAdult: false }
        const adult = { format: "MANGA", isAdult: true }
        const novel = { format: "NOVEL", isAdult: false }
        const adultNovel = { format: "NOVEL", isAdult: true }
        const oneShot = { format: "ONE_SHOT", isAdult: false }
        const adultOneShot = { format: "ONE_SHOT", isAdult: true }
        const [MANY, FEW] = [90_000, 12]

        it.each([
            [adult, MANY, comic, FEW, 1],
            [adult, FEW, comic, MANY, 2],
            [comic, MANY, adult, FEW, 1],
            [adult, MANY, oneShot, FEW, 1],
            [adult, FEW, oneShot, MANY, 2],
            [adultOneShot, MANY, comic, FEW, 1],
            [adultOneShot, FEW, comic, MANY, 2],
            [adult, FEW, novel, MANY, 1],
            [adultNovel, MANY, comic, FEW, 2],
            [adultNovel, MANY, novel, FEW, 1],
            [adultNovel, FEW, novel, MANY, 2],
            [adultNovel, MANY, oneShot, FEW, 2],
            [comic, MANY, novel, FEW, 1],
            [comic, FEW, novel, MANY, 1],
            [comic, FEW, oneShot, MANY, 2],
            [adult, FEW, adultOneShot, MANY, 2],
            [comic, FEW, comic, FEW, 1]
        ])(
            "takes %o read by %i, or %o read by %i: the comic, then the most read (%i)",
            async (a, manyA, b, manyB, id) => {
                const media = [
                    { ...A, ...a, popularity: manyA },
                    { ...B, ...b, popularity: manyB }
                ]
                const held = { media: [{ id: 5, title: { english: "Loud Butcher" }, format: "NOVEL" }] }
                vi.stubGlobal("fetch", async () => Response.json({ data: { Page: { media }, held } }))
                const { status, genres } = id === 1 ? A : B
                const found = { anilistId: id, status: status === "FINISHED" ? "completed" : "ongoing", genres }
                for (const title of [{ title: "Solo Climb" }, { title: "Solo Climb", nsfw: true }]) {
                    expect(await anilistProvider.resolve(title)).toMatchObject(found)
                    expect((await findInPlaceOf([5], title))?.better).toMatchObject(found)
                }
            }
        )
    })
    it("takes no match for an empty title", () => {
        expect(namedMatch([{ id: 1, title: { english: "!!" } }], "!!")).toBeUndefined()
    })
})

describe("aniListQuery", () => {
    afterEach(() => vi.unstubAllGlobals())

    it("gives every request a timeout, and a request that times out does not stall the next one", async () => {
        const fetchMock = vi
            .fn()
            .mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"))
            .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { ok: 1 } }) })
        vi.stubGlobal("fetch", fetchMock)
        await expect(aniListQuery("query { a }", {})).rejects.toThrow()
        expect(await aniListQuery("query { b }", {})).toEqual({ ok: 1 })
        for (const call of fetchMock.mock.calls) expect((call[1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
    })
})

describe("anilistProvider.resolveSearchTitles", () => {
    afterEach(() => vi.unstubAllGlobals())

    function stubMedia(media: unknown) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { Media: media } }) }))
    }

    it("derives best-first Latin variants from english, romaji then synonyms, deduped", async () => {
        stubMedia({
            id: 105398,
            title: { english: "Solo Leveling", romaji: "Na Honjaman Level Up", native: "나 혼자만 레벨업" },
            synonyms: ["Only I Level Up", "solo leveling", "나 혼자만 레벨업", null]
        })
        // english first, then romaji, then the one new Latin synonym; the case-only
        // duplicate of the english title and the pure-Hangul synonym are dropped.
        expect(await anilistProvider.resolveSearchTitles!(105398)).toEqual([
            "Solo Leveling",
            "Na Honjaman Level Up",
            "Only I Level Up"
        ])
    })

    it("falls back to romaji when there is no english title", async () => {
        stubMedia({ id: 1, title: { romaji: "Kagurabachi", native: "カグラバチ" }, synonyms: [] })
        expect(await anilistProvider.resolveSearchTitles!(1)).toEqual(["Kagurabachi"])
    })

    it("returns [] on no match", async () => {
        stubMedia(null)
        expect(await anilistProvider.resolveSearchTitles!(999)).toEqual([])
    })

    it("returns [] on a network error", async () => {
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
        expect(await anilistProvider.resolveSearchTitles!(1)).toEqual([])
    })
})

describe("anilistProvider rate limiting", () => {
    afterEach(() => vi.unstubAllGlobals())

    it("serializes concurrent queries instead of firing them all at once", async () => {
        let inFlight = 0
        let maxInFlight = 0
        const fetchMock = vi.fn(async () => {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            await Promise.resolve()
            inFlight -= 1
            return {
                ok: true,
                json: async () => ({
                    data: { Page: { media: [{ id: 1, title: { english: "X" }, status: "FINISHED" }] } }
                })
            }
        })
        vi.stubGlobal("fetch", fetchMock)

        await Promise.all([
            anilistProvider.resolve({ title: "a" }),
            anilistProvider.resolve({ title: "b" }),
            anilistProvider.resolve({ title: "c" })
        ])

        expect(fetchMock).toHaveBeenCalledTimes(3)
        // The limiter chains every query, so no two fetches ever overlap; without it
        // all three would fire together and maxInFlight would be 3.
        expect(maxInFlight).toBe(1)
    })
})

describe("after AniList refused a request because there were too many", () => {
    const MINUTE = 60_000
    const refused = (retryAfter?: string) => () =>
        Promise.resolve(new Response("{}", { status: 429, headers: retryAfter ? { "Retry-After": retryAfter } : {} }))
    const fetchMock = vi.fn(refused())
    const looksUp = async () => {
        const before = fetchMock.mock.calls.length
        await anilistProvider.resolve({ title: "Quiet Baker" })
        return fetchMock.mock.calls.length > before
    }

    beforeEach(() => {
        fakeBrowser.reset()
        vi.stubGlobal("browser", fakeBrowser)
        vi.stubGlobal("fetch", fetchMock)
    })
    afterEach(() => vi.unstubAllGlobals())

    it.each([
        ["as long as it asks for", "95", 95_000],
        ["a minute when it does not say how long", undefined, MINUTE],
        ["an hour at most", "86400", 60 * MINUTE]
    ])("leaves it alone for %s", async (_, retryAfter, pauseMs) => {
        fetchMock.mockImplementation(refused(retryAfter))
        expect(await looksUp()).toBe(true)
        const refusedAt = Date.now()
        moveClockTo(refusedAt + pauseMs - 5_000)
        expect(await looksUp()).toBe(false)
        moveClockTo(refusedAt + pauseMs)
        expect(await looksUp()).toBe(true)
    })

    it("still does so when the browser has started again, and says for how long", async () => {
        fetchMock.mockImplementation(refused("95"))
        await looksUp()
        fetchMock.mockClear()
        vi.resetModules()
        const next = await import("./anilist")
        const failed = vi.fn()
        expect(await next.anilistProvider.resolve({ title: "Quiet Baker" }, failed)).toBeNull()
        expect(fetchMock).not.toHaveBeenCalled()
        const [error] = failed.mock.calls[0] as [Error & { retryAfterMs: number }]
        expect(error.message).toBe("AniList API 429")
        expect(error.retryAfterMs).toBeGreaterThan(80_000)
        expect(error.retryAfterMs).toBeLessThanOrEqual(95_000)
    })

    it("leaves it alone too when the refusal was for a sync", async () => {
        await aniListRefusal(await refused("95")())
        expect(await looksUp()).toBe(false)
    })

    it("does not wait for a time that a changed clock put far away", async () => {
        fetchMock.mockImplementation(refused("95"))
        await looksUp()
        moveClockTo(Date.now() - 24 * 60 * MINUTE)
        expect(await looksUp()).toBe(true)
    })

    it("still asks what the reader types into the search", async () => {
        await aniListRefusal(await refused("95")())
        fetchMock.mockImplementation(async () => Response.json({ data: { ok: 1 } }))
        expect(await aniListQuery("query { a }", {})).toEqual({ ok: 1 })
    })

    it("does not take the silence for a title without recommendations, next parts or a genre without titles", async () => {
        await aniListRefusal(await refused("95")())
        fetchMock.mockClear()
        await expect(anilistProvider.getRecommendations!(1)).rejects.toThrow("AniList API 429")
        await expect(anilistProvider.getSequels!(1)).rejects.toThrow("AniList API 429")
        await expect(anilistProvider.browseByGenre!("Action")).rejects.toThrow("AniList API 429")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("takes an id AniList does not know for one without any", async () => {
        fetchMock.mockImplementation(async () => new Response("{}", { status: 404 }))
        expect(await anilistProvider.getSequels!(1)).toEqual([])
    })
})
