import { deriveChapterShape } from "@amr/source-engine"
import { describe, expect, it } from "vitest"
import { seriesKeyOfChapterAddress } from "./chapter-address"

const FIRST_PAGE = [
    "/manga/demo-title/chapter-12-page-1",
    "/manga/demo-title/chapter-12-p1",
    "/manga/demo-title/chapter-12-Page-1",
    "/manga/demo-title/chapter-12-page-1.html",
    "/manga/demo-title/chapter-12_page_1"
]

describe("a chapter address that ends in a first-page marker", () => {
    it.each(FIRST_PAGE)("drafts a shape for %s and learns from it", path => {
        const shape = deriveChapterShape(path)
        expect(shape).toBeDefined()
        expect(new RegExp(shape!.chapterMatch).test(path)).toBe(true)
        expect(seriesKeyOfChapterAddress(shape!.chapterMatch, path, "learn")).toBe("demo-title")
    })

    it.each(FIRST_PAGE)("turns a site on from a read chapter %s", path => {
        const shape = deriveChapterShape(path)!
        expect(seriesKeyOfChapterAddress(shape.chapterMatch, path, "turn-on")).toBe("demo-title")
    })

    it.each([
        "/manga/demo-title/chapter-12-page-2",
        "/manga/demo-title/chapter-12-p2",
        "/manga/demo-title/chapter-12-page-10.html",
        "/manga/demo-title/chapter-12-p-11"
    ])("never learns from a later page %s", path => {
        expect(seriesKeyOfChapterAddress("^/manga/([^/]+)/chapter-([0-9]+)(?:[-_][^/]*)?/?$", path, "learn")).toBe(
            undefined
        )
    })
})

describe("a page marker written with a separator or as pg", () => {
    it.each([
        ["/manga/demo-title/chapter-12-p-1", "/manga/demo-title/chapter-12-p-2"],
        ["/manga/demo-title/chapter-12-pg-1", "/manga/demo-title/chapter-12-pg-2"],
        ["/manga/demo-title/chapter-12-pg1", "/manga/demo-title/chapter-12-pg2"]
    ])("a shape drafted from %s does not read %s as a chapter", (own, page2) => {
        const shape = deriveChapterShape(own)!
        expect(new RegExp(shape.chapterMatch).test(page2)).toBe(false)
    })
})

describe("the length of a drafted pattern", () => {
    it.each([
        "/read-online/english/manga/demo-title/volume-1/demo-title-chapter-12-the-big-fight",
        "/library/comics/en-us/webtoon/series/demo-title/season-2/demo-title-episode-12-the-title"
    ])("keeps every drafted pattern of %s under the schema limit", path => {
        const s = deriveChapterShape(path)
        if (!s) return
        expect([s.chapterMatch.length, s.itemPattern.length, s.itemTextPattern.length].every(n => n <= 1000)).toBe(true)
    })
})
