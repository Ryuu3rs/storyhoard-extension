import { describe, expect, it } from "vitest"
import { becauseRows, hasGenres, mixPicks, moreRows, pickReason, rankPicks } from "./discover-mix"
import type { Suggestion } from "./suggestions"
import type { WeebDiscoverRail, WeebRailId } from "./weeb-discover"

const pick = (anilistId: number, patch: Partial<Suggestion> = {}): Suggestion => ({
    anilistId,
    title: `Title ${anilistId}`,
    frequency: 1,
    overlapScore: 0,
    community: false,
    score: 1,
    reasons: [],
    ...patch
})
const rail = (id: WeebRailId, items: [number, string, string[]?][]): WeebDiscoverRail => ({
    rail: id,
    label: id,
    note: null,
    genre: null,
    items: items.map(([anilistId, metric, genres = []]) => ({
        anilistId,
        workId: null,
        title: `Title ${anilistId}`,
        altTitles: [],
        cover: null,
        mediaType: null,
        genres,
        metric
    }))
})
const ids = (picks: { title: { anilistId: number | null } }[]) => picks.map(p => p.title.anilistId)
const TASTE = [
    { name: "Fantasy", count: 10 },
    { name: "Drama", count: 2 }
]

describe("one Discover list", () => {
    it("holds a title of both lists once, with follows and rating together", () => {
        const picks = mixPicks(
            [rail("trending", [[1, "241K follows"]]), rail("staff", [[1, "★ 89 on AniList"]])],
            [pick(1, { averageScore: 70, reasons: ["Iron Garden"] })],
            TASTE
        )
        expect(picks).toHaveLength(1)
        expect(picks[0]).toMatchObject({ follows: "241K follows", rating: 89, trending: true })
        expect(pickReason(picks[0]!)).toBe("Because you read Iron Garden")
    })

    it("goes from what everyone reads to what fits the reader", () => {
        const picks = mixPicks(
            [
                rail("trending", [
                    [1, "9K follows"],
                    [2, "8K follows"]
                ])
            ],
            [pick(3, { score: 20 })],
            TASTE
        )
        expect(ids(rankPicks(picks, 0, false))).toEqual([1, 2, 3])
        expect(ids(rankPicks(picks, 1, false))[0]).toBe(3)
    })

    it("puts a trending title in a genre the reader likes before one that is not", () => {
        const picks = mixPicks(
            [
                rail("trending", [
                    [1, "9K follows", ["Sports"]],
                    [2, "8K follows", ["Fantasy"]]
                ])
            ],
            [],
            TASTE
        )
        expect(ids(rankPicks(picks, 0.6, false))).toEqual([2, 1])
        expect(pickReason(picks[1]!)).toBe("You read a lot of fantasy")
    })

    it("shows no title in two rows", () => {
        const suggestions = Array.from({ length: 40 }, (_, i) =>
            pick(i + 1, {
                genres: i % 2 ? ["Fantasy"] : ["Sports"],
                averageScore: 80,
                popularity: i,
                reasons: i % 3 ? ["Iron Garden", "Salt Road"] : ["Salt Road"]
            })
        )
        const ranked = rankPicks(mixPicks([], suggestions, TASTE), 0.6, true)
        const used = new Set<string>()
        const rows = [...becauseRows(ranked, used, 3), ...moreRows(ranked, used, TASTE)]
        const keys = rows.flatMap(row => row.picks.map(p => p.key))
        expect(rows.length).toBeGreaterThan(2)
        expect(new Set(keys).size).toBe(keys.length)
    })

    it("lifts a title the community reads", () => {
        const picks = mixPicks([], [pick(1, { score: 2 }), pick(2, { score: 2 })], [], [{ title: "Title 2", count: 3 }])
        expect(ids(rankPicks(picks, 0.6, false))).toEqual([2, 1])
        expect(picks[1]!.follows).toBe("3 readers here")
    })

    it("narrows to titles that have every chosen genre", () => {
        const [both, one] = mixPicks(
            [],
            [pick(1, { genres: ["Fantasy", "Drama"] }), pick(2, { genres: ["Drama"] })],
            []
        )
        expect(hasGenres(both!, ["fantasy", "Drama"])).toBe(true)
        expect(hasGenres(one!, ["Fantasy", "Drama"])).toBe(false)
    })
})
