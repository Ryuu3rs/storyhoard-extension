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

describe("a first page written as its own segment", () => {
    it.each([
        ["/manga/demo-title/chapter-12/page-1", "/manga/other-title/chapter-13/page-2"],
        ["/manga/demo-title/chapter-12/p1", "/manga/other-title/chapter-13/p2"],
        ["/manga/demo-title/chapter-12-the-fight/page-1", "/manga/other-title/chapter-13/page-11"],
        ["/demo-title/chapter-12/page-1", "/other-title/chapter-13/page-2"],
        ["/manga/demo-title/chapter-12/1", "/manga/other-title/chapter-13/2"],
        ["/demo-title/chapter-12/1", "/other-title/chapter-13/11"]
    ])("%s names its series, and its shape does not read %s", (path, laterPage) => {
        const { chapterMatch } = deriveChapterShape(path)!
        expect(seriesKeyOfChapterAddress(chapterMatch, path, "turn-on")).toBe("demo-title")
        expect(seriesKeyOfChapterAddress(chapterMatch, path, "learn")).toBe("demo-title")
        expect(new RegExp(chapterMatch).exec(path)?.[2]).toBe("12")
        expect(new RegExp(chapterMatch).test(laterPage)).toBe(false)
    })

    it("names its series as a page file after a short chapter number", () => {
        const path = "/manga/demo-title/c012/1.html"
        const { chapterMatch } = deriveChapterShape(path)!
        expect(seriesKeyOfChapterAddress(chapterMatch, path, "learn")).toBe("demo-title")
        expect(new RegExp(chapterMatch).exec(path)?.[2]).toBe("012")
    })

    it.each([
        "/manga/demo-title/chapter-12/page-2",
        "/manga/demo-title/chapter-12/page-11",
        "/manga/demo-title/chapter-12/page-1-of-20",
        "/manga/demo-title/chapter-12/part-1",
        "/manga/demo-title/chapter-12/raw/page-1",
        "/manga/demo-title/chapter-12/page-1/comments",
        "/manga/demo-title/c012/2.html",
        "/manga/demo-title/c012/11.html",
        "/manga/demo-title/chapter-12/2",
        "/manga/demo-title/chapter-12/11",
        "/manga/demo-title/chapter-12/1/2",
        "/manga/demo-title/12/1",
        "/manga/86/12/1",
        "/manga/demo-title/c012/1",
        "/manga/demo-title/vol-2/1",
        "/read/demo-title/12.5/1"
    ])("%s names no series", path => {
        const shape = deriveChapterShape(path)
        for (const use of ["turn-on", "learn"] as const) {
            expect(shape ? seriesKeyOfChapterAddress(shape.chapterMatch, path, use) : undefined).toBeUndefined()
        }
    })

    it.each([
        ["/manga/86/12", "86"],
        ["/manga/en/86/12", "86"],
        ["/manga/demo-title/12", "demo-title"],
        ["/manga/86/chapter-12/1", "86"],
        ["/manga/86/1", "86"],
        ["/comic/111/demo-title/12", "demo-title"]
    ])("%s still names the series %s", (path, series) => {
        const { chapterMatch } = deriveChapterShape(path)!
        expect(seriesKeyOfChapterAddress(chapterMatch, path, "learn")).toBe(series)
    })
})
