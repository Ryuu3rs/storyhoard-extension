import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SyncItem } from "./account"
import {
    actsOn,
    isLaterAct,
    laterSide,
    outlives,
    parseRemoved,
    parseTimes,
    timesAfter,
    timesToSend,
    unsentActs
} from "./act-rules"

// The account decides these the same way, in its own code.
describe("two values given at the same moment", () => {
    const source = (mangaUrl: string) => ({ sourceId: "s", sourceMangaId: "m", mangaUrl })
    it.each([
        ["rating", { rating: 5 }, { rating: null }],
        ["notes", { notes: "a" }, { notes: "" }],
        ["categories", { categories: ["a"] }, { categories: [] }],
        ["nsfw", { nsfw: false }, { nsfw: null }],
        ["pageWidthPct", { pageWidthPct: 30 }, { pageWidthPct: 100 }],
        ["notes", { notes: "a" }, { notes: "B" }],
        ["onHold", { onHold: true }, { onHold: false }],
        ["source", source("https://site.example/b"), source("https://site.example/a")],
        ["notes", { notes: "\u{1F600}" }, { notes: "\u{1F3F3}" }]
    ] as const)("%s: %j stands over %j", (key, stands, other) => {
        expect(isLaterAct(key, stands, 7, other, 7)).toBe(true)
        expect(isLaterAct(key, other, 7, stands, 7)).toBe(false)
    })
    it("the same value is not later", () =>
        expect(isLaterAct("rating", { rating: 5 }, 7, { rating: 5 }, 7)).toBe(false))
})

describe("the side a value is taken from", () => {
    const shown = { rating: 1, at: { rating: 10 } }
    it.each([
        ["the later one of two", { rating: 2, at: { rating: 30 } }, { rating: 3, at: { rating: 20 } }, "mine"],
        [
            "the later one of two, from the account",
            { rating: 2, at: { rating: 20 } },
            { rating: 3, at: { rating: 30 } },
            "theirs"
        ],
        [
            "the account when nothing changed here",
            { rating: 1, at: { rating: 10 } },
            { rating: 3, at: { rating: 5 } },
            "theirs"
        ],
        [
            "here when nothing changed there",
            { rating: 2, at: { rating: 5 } },
            { rating: 1, at: { rating: 10 } },
            "mine"
        ],
        ["the dated one", { rating: 2 }, { rating: 3, at: { rating: 5 } }, "theirs"],
        ["here when the account has no time", { rating: 2, at: { rating: 20 } }, { rating: 3 }, "mine"],
        ["neither by its time when none has one", { rating: 2 }, { rating: 3 }, undefined],
        [
            "neither by its time when only a clear has one",
            { rating: 2 },
            { rating: null, at: { rating: 30 } },
            undefined
        ],
        [
            "the account when it was cleared after a file or restore point can have got it",
            { rating: 2, putBack: { rating: 29 } },
            { rating: null, at: { rating: 30 } },
            "theirs"
        ],
        [
            "neither by its time when a file has it from after the clear",
            { rating: 2, putBack: { rating: 30 } },
            { rating: null, at: { rating: 30 } },
            undefined
        ],
        [
            "neither by its time when a file gave another value",
            { rating: 2, putBack: { notes: 1 } },
            { rating: null, at: { rating: 30 } },
            undefined
        ],
        [
            "here when it was given again after the file and the clear",
            { rating: 2, at: { rating: 40 }, putBack: { rating: 1 } },
            { rating: null, at: { rating: 30 } },
            "mine"
        ],
        [
            "neither by its time when a clear without one meets a value of a file",
            { rating: 2, putBack: { rating: 1 } },
            { rating: null },
            undefined
        ]
    ] as const)("%s", (_, mine, theirs, side) => {
        expect(laterSide("rating", mine, shown, theirs)).toBe(side)
    })

    it("its time goes with it, and a value made of both is later than both", () => {
        const mine = { rating: 2, notes: "a", at: { rating: 5, notes: 10 } }
        const theirs = { rating: 3, notes: "b", at: { rating: 7, notes: 20 } }
        expect(timesAfter(mine, theirs, { rating: 3, notes: "a\n\nb" })).toEqual({
            "actedAt.rating": 7,
            "actedAt.notes": 21
        })
        expect(timesAfter(mine, theirs, { rating: 2, notes: "a" })).toEqual({})
    })
})

describe("a title that was removed", () => {
    const row = { lastReadAt: 50, readingStatusUpdatedAt: null, progressResetAt: null }
    it.each([
        ["used since", { rating: 100 }, "reader", true],
        ["used before only", { rating: 99 }, "reader", false],
        ["joined with one the remover did not know of", { joined: 60 }, "reader", true],
        ["cleared and used since", { rating: 200, placed: 40 }, "clear", false],
        ["cleared and added since", { placed: 100 }, "clear", true],
        ["moved and read since", { read: 200, placed: 40 }, "moved", false],
        ["moved and put there again", { placed: 101 }, "moved", true]
    ] as const)("%s", (_, acts, why, stays) => {
        expect(outlives(acts, row, { at: 100, why, seenJoined: 55 })).toBe(stays)
    })

    it("goes with a remover that had seen what was joined into it, also by a clock ahead", () => {
        expect(outlives({ joined: 130 }, {}, { at: 100, why: "reader", seenJoined: 130 })).toBe(false)
        expect(outlives({ joined: 130 }, {}, { at: 100, why: "clear", seenJoined: 130 })).toBe(true)
    })

    it("does not count a title as added when another was only joined into it", () => {
        const manga = { addedAt: 1, placedAt: 130, actedAt: { joined: 130 } } as LibraryManga
        expect(actsOn(manga, true)).toEqual({ joined: 130 })
        expect(actsOn({ ...manga, placedAt: 140 }, true)).toEqual({ joined: 130, placed: 140 })
    })

    it("counts a value of no known time that the account has not seen as given with the last change", () => {
        const now = { rating: 4, notes: null, clientUpdatedAt: 300 } as SyncItem
        expect(unsentActs(now, { placed: 1 }, { rating: 2, notes: null })).toEqual({ placed: 1, rating: 300 })
    })
})

describe("the times that are sent", () => {
    const states =
        (...keys: string[]) =>
        (key: string) =>
            keys.includes(key)
    it("go only with a value, and past the one the account showed", () => {
        const acts = { rating: 5, notes: 30, read: 9 }
        expect(timesToSend(acts, { rating: 20, read: 8 }, new Set(["rating"]), states("rating"))).toEqual({
            rating: 21,
            read: 9
        })
        expect(timesToSend({ read: 8 }, { read: 8 }, new Set(), states())).toBeUndefined()
    })

    it("are those of the acts when the account showed none yet", () => {
        const acts = { rating: 5, notes: 0, joined: 7 }
        const changed = new Set(["rating", "notes"] as const)
        for (const shown of [undefined, {}, { read: 3 }])
            expect(timesToSend(acts, shown, changed, states("rating", "notes"))).toEqual(acts)
    })
})

it("takes nothing from an account that is no time or no reason", () => {
    expect(parseTimes({ rating: 5, notes: "5", nsfw: 1.5, source: -1, read: null })).toEqual({ rating: 5 })
    for (const raw of [null, [], "x"]) expect(parseTimes(raw)).toEqual({})
    const moved = { at: 5, why: "moved", to: "x", seen: 4 }
    expect(parseRemoved({ ...moved, more: 1 })).toEqual(moved)
    for (const raw of [
        null,
        {},
        { at: 5 },
        { at: 5, why: "other" },
        { at: 5, why: "moved" },
        { at: "5", why: "clear" }
    ]) {
        expect(parseRemoved(raw)).toBeUndefined()
    }
})
