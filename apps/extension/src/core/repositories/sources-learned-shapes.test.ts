import "fake-indexeddb/auto"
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
    ["no number group", "^/manga/([^/]+)/chapter-[0-9]+/?$"],
    ["no group at all", "^/manga/[^/]+/chapter-[0-9]+/?$"],
    ["claims the root", "^/(.*?)/?([0-9]*)$"],
    ["claims the series pages", "^/manga/([^/]+)/?([0-9]*)/?$"],
    ["claims every page", "^/([^/]*)()"]
]

describe("a learned chapter shape that arrives by sync or import", () => {
    it.each(UNSOUND)("is not sound when it has %s", (_why, shape) => {
        expect(isSoundChapterShape(shape!, seedRow(undefined))).toBe(false)
    })

    it("is sound when it reads a series and a number of chapter pages only", () => {
        expect(isSoundChapterShape(LOCAL, seedRow(undefined))).toBe(true)
        expect(isSoundChapterShape(OTHER, seedRow(undefined))).toBe(true)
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

    it("still merges the sound shapes both devices learned", () => {
        const merged = incomingArchProfileRow(seedRow(LOCAL, [LOCAL]), seedRow(OTHER, [OTHER]))
        expect(chapterOf(merged)).toBe(OTHER)
        expect(merged?.learnedChapters).toEqual([LOCAL, OTHER])
    })
})
