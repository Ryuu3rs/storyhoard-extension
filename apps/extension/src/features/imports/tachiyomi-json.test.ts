import { describe, expect, it } from "vitest"
import { parseTachiyomiJsonBackup } from "./tachiyomi-json"

function backup(mangas: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ version: 2, mangas, categories: [["Weekly", 0]], extensions: [], ...extra })
}

const entry = {
    manga: ["/series/glass-harbor", "Glass Harbor Chronicle", 4242, 0, 0],
    chapters: [
        { u: "/series/glass-harbor/c1", r: 1 },
        { u: "/series/glass-harbor/c2", r: 1, l: 12 },
        { u: "/series/glass-harbor/c3" }
    ],
    categories: ["Weekly", ""],
    track: [
        { s: 2, r: 9001, ml: 1, t: "Glass Harbor Chronicle", l: 41.5, u: "https://tracker.example/9001" },
        { s: 1, r: 77, ml: 1, t: "Glass Harbor Chronicle", l: 40, u: "https://other.example/77" }
    ],
    history: [
        ["/series/glass-harbor/c1", 1700000000000],
        ["/series/glass-harbor/c2", 1710000000000]
    ]
}

describe("parseTachiyomiJsonBackup", () => {
    it("maps title, tracker ids, tracker progress, categories and last read", () => {
        const [m] = parseTachiyomiJsonBackup(backup([entry]))
        expect(m).toMatchObject({
            title: "Glass Harbor Chronicle",
            url: "/series/glass-harbor",
            sourceId: "4242",
            status: "unknown",
            categories: ["Weekly"],
            anilistId: 9001,
            malId: 77,
            maxReadChapter: 41.5,
            lastReadAt: 1710000000000
        })
    })

    it("never guesses progress from chapter urls when no tracker has it", () => {
        const [m] = parseTachiyomiJsonBackup(backup([{ ...entry, track: [] }]))
        expect(m?.maxReadChapter).toBeUndefined()
        expect(m?.anilistId).toBeUndefined()
    })

    it("ignores bad tracker values and entries without a title", () => {
        const out = parseTachiyomiJsonBackup(
            backup([
                { ...entry, track: [{ s: 2, r: 12.5, l: Number.NaN }, { s: 2, r: -3, l: -1 }, "junk"] },
                { manga: ["/x", "   ", 1, 0, 0] },
                { manga: "not an array" },
                null
            ])
        )
        expect(out).toHaveLength(1)
        expect(out[0]?.anilistId).toBeUndefined()
        expect(out[0]?.maxReadChapter).toBeUndefined()
    })

    it("fails loudly on a cut-off file instead of importing part of it", () => {
        const text = backup([entry, entry])
        for (const cut of [10, Math.floor(text.length / 2), text.length - 1]) {
            expect(() => parseTachiyomiJsonBackup(text.slice(0, cut))).toThrow(/cut off|valid JSON/)
        }
    })

    it("rejects JSON that is not a Tachiyomi backup, or an unknown version", () => {
        expect(() => parseTachiyomiJsonBackup(JSON.stringify({ hello: "world" }))).toThrow(/not a Tachiyomi backup/)
        expect(() => parseTachiyomiJsonBackup(JSON.stringify([1, 2]))).toThrow(/not a Tachiyomi backup/)
        expect(() => parseTachiyomiJsonBackup(backup([entry], { version: 3 }))).toThrow(/Unsupported/)
    })

    it("accepts a backup without a version field", () => {
        expect(parseTachiyomiJsonBackup(JSON.stringify({ mangas: [entry] }))).toHaveLength(1)
    })
})
