import { describe, expect, it } from "vitest"
import { holdsSeries, isFirstPageSegment } from "./draft"

describe("a segment that marks the first page of a chapter", () => {
    it.each([
        "page-1",
        "Page-1",
        "PAGE_1",
        "page1",
        "page-01",
        "pages-1",
        "p1",
        "p-1",
        "pg1",
        "1.html",
        "001.htm",
        "1",
        "01"
    ])("%s is one", segment => {
        expect(isFirstPageSegment(segment)).toBe(true)
    })

    it.each([
        "page-2",
        "page-10",
        "page-11",
        "page-21",
        "p11",
        "2.html",
        "2",
        "10",
        "11",
        "21",
        "1.5",
        "1-2",
        "11.html",
        "1.jpg",
        "page-1.zip",
        "page-1-of-20",
        "page-1-1",
        "part-1",
        "page",
        "homepage-1",
        "1a.html",
        ""
    ])("%s is not", segment => {
        expect(isFirstPageSegment(segment)).toBe(false)
    })
})

describe("a directory that holds series", () => {
    it.each(["manga", "Comics", "read", "en"])("%s is one", segment => {
        expect(holdsSeries(segment)).toBe(true)
    })

    it.each(["demo-title", "manga-demo", "12", "eng", ""])("%s is not", segment => {
        expect(holdsSeries(segment)).toBe(false)
    })
})
