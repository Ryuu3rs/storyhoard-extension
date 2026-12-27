import { describe, expect, it } from "vitest"
import { areChapterIds, chapterNamedFor } from "./chapter-numbering"

describe("the chapter a link names for the number in its address", () => {
    it.each([
        ["Chapter 116", 5704, 116],
        ["Ch. 12.5 The Lantern", 5704, 12.5],
        ["\u7b2c12\u8bdd", 5704, 12],
        ["Chapter 5,704", 5704, 5704],
        ["Chapter 5.704", 5704, 5704],
        ["The lantern 5704", 5704, 5704],
        ["Season 3 Chapter 5", 1009, undefined],
        ["S3 Ch 5", 1009, undefined],
        ["Vol. 2 Chapter 5", 1009, undefined],
        ["Part II Chapter 5", 1009, undefined],
        ["5 days ago", 1009, undefined],
        ["Read", 1009, undefined]
    ])("%s at %s: %s", (text, inAddress, chapter) => {
        expect(chapterNamedFor(text, inAddress)).toBe(chapter)
    })
})

describe("a list whose addresses hold ids", () => {
    const list = (...pairs: [inAddress: number | undefined, chapter: number][]) =>
        pairs.map(([inAddress, chapter]) => ({ inAddress, chapter }))
    it.each([
        ["other steps than one", list([5701, 3], [5698, 2], [5695, 1]), true],
        ["mostly other steps than one", list([5701, 4], [5700, 3], [5690, 2], [5600, 1]), true],
        ["a chapter without a number", list([5701, 3], [5698, 2], [5695, 1], [5600, Infinity]), true],
        ["one chapter with its own number", list([5701, 3], [5698, 2], [5695, 1], [900, 900]), false],
        ["steps of one", list([1007, 3], [1006, 2], [1005, 1]), false],
        ["steps of one with a half chapter between two", list([1008, 4], [1007, 3], [1005, 2], [1004, 1]), false],
        ["two seasons, each with steps of one", list([1204, 2], [1203, 1], [1202, 99], [1201, 98]), false],
        ["two chapters", list([5701, 2], [5695, 1]), false],
        ["numbers too low for ids", list([57, 3], [54, 2], [51, 1]), false],
        ["no number in the address", list([undefined, 3], [undefined, 2], [undefined, 1]), false],
        ["nothing", [], false]
    ])("%s: %s", (_, listed, areIds) => {
        expect(areChapterIds(listed)).toBe(areIds)
    })
})
