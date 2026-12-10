import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { normalizeTitle } from "@amr/normalize"
import { describe, expect, it } from "vitest"
import type { CatalogTitle } from "./catalog-search"
import { isDistinctiveName, nameKey } from "../../core/name-key"
import { indexLibrary, matchNames, ownedEntry, resultIsTitle } from "./search-view"
import { discoverItemAsTitle, withoutOwned, type WeebDiscoverItem, type WeebDiscoverRail } from "./weeb-discover"

// nameKey, the library index and withoutOwned as they stood before the memo and the shared index.
const LEADING_NOISE = /^the /
const TRAILING_NOISE = /( (official|manga|manhwa|manhua|webtoon|comics?|colou?red|full colou?r|english|eng))+$/
const ACCENTED_LETTER = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu
const SEPARATOR = /(?:^\p{M}+|[^\p{L}\p{M}\p{N}]\p{M}*)+/gu
function oldNameKey(name: string): string {
    return normalizeTitle(name)
        .normalize("NFKD")
        .replace(/['’`]/g, "")
        .replace(ACCENTED_LETTER, "$1")
        .normalize("NFC")
        .replace(SEPARATOR, " ")
        .trim()
        .replace(LEADING_NOISE, "")
        .replace(TRAILING_NOISE, "")
}
type Entry = { title: string; anilistId?: number; workId?: string; altTitles?: readonly string[] }
function oldWithoutOwned(rails: readonly WeebDiscoverRail[], library: readonly Entry[]): WeebDiscoverRail[] {
    const byWorkId = new Map<string, Entry>()
    const byAnilistId = new Map<number, Entry>()
    const byName = new Map<string, Entry>()
    for (const entry of library) {
        if (entry.workId && !byWorkId.has(entry.workId)) byWorkId.set(entry.workId, entry)
        if (entry.anilistId !== undefined && !byAnilistId.has(entry.anilistId)) byAnilistId.set(entry.anilistId, entry)
        for (const name of [entry.title, ...(entry.altTitles ?? [])]) {
            const key = oldNameKey(name)
            if (key && !byName.has(key)) byName.set(key, entry)
        }
    }
    const owned = (title: CatalogTitle): Entry | undefined => {
        if (title.workId !== null && byWorkId.get(title.workId)) return byWorkId.get(title.workId)
        if (title.anilistId !== null && byAnilistId.get(title.anilistId)) return byAnilistId.get(title.anilistId)
        for (const name of [title.title, ...title.altTitles]) {
            const key = oldNameKey(name)
            const hit = key ? byName.get(key) : undefined
            if (hit) return hit
        }
        return undefined
    }
    return rails
        .map(rail => ({ ...rail, items: rail.items.filter(item => owned(discoverItemAsTitle(item)) === undefined) }))
        .filter(rail => rail.items.length > 0)
}

function rng(seed: number): () => number {
    let s = seed >>> 0
    return () => {
        s = (s + 0x6d2b79f5) >>> 0
        let t = s
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const WORDS = ["Level", "Up", "Reader's", "Pokémon", "Ghoul", "Tower", "Sword", "Été", "Мир", "काला", "카", "が", "86"]
const DECOR = ["", "The ", " Manga", " (Official)", " - Colored", ":re", " 2", "!", "  ", "’s"]

function name(r: () => number, i: number): string {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
    const lead = r() < 0.2 ? "The " : ""
    const tail = pick(DECOR)
    return `${lead}${pick(WORDS)}-${pick(WORDS)} ${i % 37}${tail}`
}

function dataset(seed: number) {
    const r = rng(seed)
    const library: Entry[] = Array.from({ length: 500 }, (_, i) => ({
        title: name(r, i),
        ...(r() < 0.3 ? { anilistId: 1000 + Math.floor(r() * 400) } : {}),
        ...(r() < 0.2 ? { workId: `w_${Math.floor(r() * 300)}` } : {}),
        ...(r() < 0.5 ? { altTitles: Array.from({ length: 1 + Math.floor(r() * 3) }, (_, j) => name(r, i + j)) } : {})
    }))
    const item = (k: number): WeebDiscoverItem => {
        const owned = r() < 0.4 ? library[Math.floor(r() * library.length)]! : undefined
        return {
            anilistId: r() < 0.5 ? 1000 + Math.floor(r() * 800) : null,
            workId: r() < 0.3 ? `w_${Math.floor(r() * 600)}` : null,
            title: owned && r() < 0.5 ? owned.title.toUpperCase() : name(r, k),
            altTitles: Array.from({ length: Math.floor(r() * 3) }, (_, j) => name(r, k + j)),
            cover: null,
            mediaType: null,
            genres: [],
            metric: ""
        }
    }
    const rails: WeebDiscoverRail[] = (["trending", "seasonal", "staff", "community"] as const).map((rail, k) => ({
        rail,
        label: rail,
        note: null,
        genre: null,
        items: Array.from({ length: 80 }, (_, i) => item(k * 1000 + i))
    }))
    return { library, rails }
}

describe("memoized name keys and the shared library index", () => {
    for (const seed of [11, 12, 13]) {
        it(`withoutOwned keeps the same items as before on generated data (seed ${seed})`, () => {
            const { library, rails } = dataset(seed)
            const before = oldWithoutOwned(rails, library)
            const removed = rails.flatMap(r => r.items).length - before.flatMap(r => r.items).length
            expect(removed).toBeGreaterThan(50)
            expect(before.flatMap(r => r.items).length).toBeGreaterThan(50)
            expect(withoutOwned(rails, indexLibrary(library))).toEqual(before)
            expect(withoutOwned(rails, indexLibrary(library))).toEqual(before)
        })
    }

    it("gives the same key as the uncached rule, cold and warm", () => {
        const { library, rails } = dataset(21)
        const names = [
            ...library.flatMap(e => [e.title, ...(e.altTitles ?? [])]),
            ...rails.flatMap(r => r.items.flatMap(i => [i.title, ...i.altTitles]))
        ]
        expect(names.length).toBeGreaterThan(500)
        for (const n of names) expect(nameKey(n)).toBe(oldNameKey(n))
        for (const n of names) expect(nameKey(n)).toBe(oldNameKey(n))
    })

    it("stays correct after the cache has turned over", () => {
        for (let i = 0; i < 25_000; i += 1) nameKey(`Filler title ${i}`)
        for (const n of ["Level-Up", "The Reader's Tower Manga", "Pokémon", "काला", "Été 86"]) {
            expect(nameKey(n)).toBe(oldNameKey(n))
        }
        expect(resultIsTitle("Level Up", [nameKey("Level-Up")])).toBe(true)
        expect(isDistinctiveName("86")).toBe(false)
        const title = discoverItemAsTitle(dataset(31).rails[0]!.items[0]!)
        expect(matchNames(title)).toEqual(
            [...new Set([title.title, ...title.altTitles].map(oldNameKey))].filter(k =>
                /[^\p{Script=Latin}\p{N} ]/u.test(k) ? k.length >= 2 : k.length >= 3
            )
        )
        expect(ownedEntry(title, indexLibrary([{ title: title.title }]))).toEqual({ title: title.title })
    })

    it("hands Discover's one owned index to withoutOwned", () => {
        const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
        const app = read("../../../entrypoints/app/App.svelte")
        const discover = read("../../../entrypoints/app/sections/DiscoverSection.svelte")
        expect(app).not.toContain("indexLibrary(")
        expect(discover.match(/indexLibrary\(/g)).toHaveLength(1)
        expect(discover).toContain("const ownedIndex = $derived(indexLibrary(library))")
        expect(discover).toContain("withoutOwned(weebDiscover.rails, ownedIndex)")
    })
})
