import "fake-indexeddb/auto"
import seedJson from "@amr/sources/migration-seed.json"
import { describe, expect, it } from "vitest"
import type { StoredArchProfile } from "../db/database"
import { incomingArchProfileRow, isSoundChapterShape, seedRowShapes } from "./sources"

const SERIES = "^/manga/([^/]+)/?$"
const LOCAL = "^/manga/([^/]+)/chapter-([0-9]{1,6})/?$"
const OTHER = "^/manga/([^/]+)/ep-([0-9]{1,6})/?$"

function seedRow(chapter: string | undefined, learnedChapters?: unknown): StoredArchProfile {
    return {
        id: "seed-s",
        origin: "seed",
        importedAt: 1,
        profile: {
            profileFormat: 2,
            id: "seed-s",
            name: "reader-s.example",
            engine: "generic",
            origin: "https://reader-s.example",
            domains: ["reader-s.example"],
            languages: ["en"],
            capabilities: ["manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: ["https://reader-s.example/*"],
            match: chapter === undefined ? { manga: SERIES } : { manga: SERIES, chapter },
            series: { urlTemplate: "/manga/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" }
        },
        ...(learnedChapters === undefined ? {} : { learnedChapter: true, learnedChapters })
    }
}

const chapterOf = (row: StoredArchProfile | undefined): unknown =>
    (row?.profile as { match: { chapter?: unknown } } | undefined)?.match.chapter

// Each compiles, so a check for regex validity alone lets it through.
const UNSOUND = [
    ["claims the root", "^/(.*?)/?([0-9]*)$"],
    ["claims the root and names no group", "^/.*$"],
    ["claims the series pages", "^/manga/([^/]+)/?([0-9]*)/?$"],
    ["claims every page", "^/([^/]*)()"]
]

describe("a learned chapter shape that arrives by sync or import", () => {
    it.each(UNSOUND)("is not sound when it has %s", (_why, shape) => {
        expect(isSoundChapterShape(shape!, seedRow(undefined))).toBe(false)
    })

    it("is sound when it claims chapter pages only, however many groups it has", () => {
        expect(isSoundChapterShape(LOCAL, seedRow(undefined))).toBe(true)
        expect(isSoundChapterShape(OTHER, seedRow(undefined))).toBe(true)
        expect(isSoundChapterShape("^/manga/([^/]+)/chapter-[0-9]+/?$", seedRow(undefined))).toBe(true)
        expect(isSoundChapterShape("^/manga/[^/]+/chapter-[0-9]+/?$", seedRow(undefined))).toBe(true)
    })

    it.each(UNSOUND)("never replaces the local chapter address when it has %s", (_why, shape) => {
        const merged = incomingArchProfileRow(seedRow(LOCAL, [LOCAL]), seedRow(shape, [shape]))
        expect(chapterOf(merged)).toBe(LOCAL)
        expect(merged?.learnedChapters).toEqual([LOCAL])
    })

    it.each(UNSOUND)("is left out of the learned list when it has %s", (_why, shape) => {
        const merged = incomingArchProfileRow(seedRow(LOCAL, [LOCAL]), seedRow(OTHER, [shape, OTHER]))
        expect(merged?.learnedChapters).toEqual([LOCAL, OTHER])
        expect(seedRowShapes(seedRow(LOCAL, [shape, LOCAL]))).toEqual([LOCAL])
    })

    it("leaves a row with no sound chapter address recognised by its series pages alone", () => {
        const merged = incomingArchProfileRow(seedRow(undefined), seedRow(UNSOUND[0]![1], [UNSOUND[0]![1]]))
        expect(chapterOf(merged)).toBeUndefined()
        expect(merged?.learnedChapters).toBeUndefined()
    })

    it("keeps a chapter address whose series comes from the page, not the address, through every merge", () => {
        const idOnly = "^/chapters/[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}(?:/.*)?$"
        expect(isSoundChapterShape(idOnly, seedRow(idOnly))).toBe(true)
        expect(seedRowShapes(seedRow(idOnly))).toEqual([idOnly])
        const once = incomingArchProfileRow(seedRow(idOnly), seedRow(idOnly))
        expect(chapterOf(once)).toBe(idOnly)
        expect(once?.learnedChapters).toEqual([idOnly])
        expect(isSoundChapterShape(idOnly, once!)).toBe(true)
        expect(chapterOf(incomingArchProfileRow(once, seedRow(idOnly, [idOnly])))).toBe(idOnly)
        expect(chapterOf(incomingArchProfileRow(seedRow(undefined), seedRow(idOnly)))).toBe(idOnly)
    })

    it("still merges the sound shapes both devices learned", () => {
        const merged = incomingArchProfileRow(seedRow(LOCAL, [LOCAL]), seedRow(OTHER, [OTHER]))
        expect(chapterOf(merged)).toBe(OTHER)
        expect(merged?.learnedChapters).toEqual([LOCAL, OTHER])
    })
})

describe("the chapter addresses the migration seed writes", () => {
    const seeds = (seedJson as { profiles: Array<{ id: string; match?: { chapter?: string } }> }).profiles
    it.each(seeds.filter(profile => profile.match?.chapter !== undefined).map(profile => [profile.id, profile]))(
        "%s is sound against its own row",
        (_id, profile) => {
            const row: StoredArchProfile = { id: profile.id, origin: "seed", importedAt: 1, profile }
            expect(isSoundChapterShape(profile.match!.chapter!, row)).toBe(true)
        }
    )
})

describe("a row whose series pages cannot be sampled", () => {
    function noTemplateRow(manga: string): StoredArchProfile {
        const row = seedRow(undefined)
        const profile = row.profile as { match: Record<string, string>; series: Record<string, string> }
        return {
            ...row,
            profile: {
                ...profile,
                match: { manga },
                series: { titlePattern: profile.series["titlePattern"]! }
            }
        }
    }

    it.each(["^/manga/(?:[a-z]{3000})?([^/]+)/?$", "^/manga/([^/]+)(?:/x{2049})?/?$", "^/manga/([^/]{3000})/?$"])(
        "never trusts a shape that claims series pages, with series pattern %s",
        manga => {
            expect(isSoundChapterShape("^/manga/([^/]+)/?$", noTemplateRow(manga))).toBe(false)
        }
    )
})

describe("every committed seed row", () => {
    type Seed = { id: string; match: { manga: string; chapter?: string }; series?: { urlTemplate?: string } }
    const withChapter = (seedJson as { profiles: Seed[] }).profiles
        .filter(s => s.match.chapter)
        .map(s => [s.id, s] as const)
    const rowOf = (profile: unknown): StoredArchProfile =>
        ({ id: (profile as Seed).id, origin: "seed", importedAt: 1, profile }) as StoredArchProfile

    it.each(withChapter)("%s keeps its chapter through a merge with itself", (_id, seed) => {
        const merged = incomingArchProfileRow(rowOf(seed), rowOf(seed))
        expect((merged?.profile as Seed | undefined)?.match.chapter).toBe(seed.match.chapter)
        expect(seedRowShapes(rowOf(seed))).toEqual([seed.match.chapter])
    })

    it.each(withChapter)("%s keeps its chapter on an older row with no series template", (_id, seed) => {
        const { urlTemplate: _template, ...series } = seed.series ?? {}
        expect(isSoundChapterShape(seed.match.chapter!, rowOf({ ...seed, series }))).toBe(true)
    })
})
