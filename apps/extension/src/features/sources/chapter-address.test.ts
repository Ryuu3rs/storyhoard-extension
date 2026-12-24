import { deriveChapterShape } from "@amr/source-engine"
import { describe, expect, it } from "vitest"
import { seriesKeyOfChapterAddress } from "./chapter-address"

const keyOf = (pathname: string, use: "turn-on" | "learn"): string | undefined => {
    const shape = deriveChapterShape(pathname)
    return shape ? seriesKeyOfChapterAddress(shape.chapterMatch, pathname, use) : undefined
}

const chapterWith = (tail: string): string => `/manga/demo-title/chapter-4${tail}`

describe("the series a chapter address names", () => {
    it.each(["", "/", "/all", "/all/", "/raw", "/viewer", "/reader", "/webtoon", "/vertical", "/english", "/en"])(
        "reads %s after the number both when turning on and when learning",
        tail => {
            expect(keyOf(chapterWith(tail), "turn-on")).toBe("demo-title")
            expect(keyOf(chapterWith(tail), "learn")).toBe("demo-title")
        }
    )

    it.each(["/EN", "/en-us", "/pt_BR", "/zh-hans", "/ja", "/all/en"])("reads the language or view word %s", tail => {
        expect(keyOf(chapterWith(tail), "turn-on")).toBe("demo-title")
        expect(keyOf(chapterWith(tail), "learn")).toBe("demo-title")
    })

    it("reads the first page as the chapter", () => {
        expect(keyOf(chapterWith("/1"), "turn-on")).toBe("demo-title")
        expect(keyOf(chapterWith("/1"), "learn")).toBe("demo-title")
    })

    it.each(["/fullscreen", "/single-page", "/night_mode"])(
        "turns a site on from %s but never learns from it",
        tail => {
            expect(keyOf(chapterWith(tail), "turn-on")).toBe("demo-title")
            expect(keyOf(chapterWith(tail), "learn")).toBeUndefined()
        }
    )

    it.each([
        "/download",
        "/Downloads",
        "/report",
        "/print",
        "/share",
        "/comments",
        "/comment",
        "/discuss",
        "/discussion",
        "/reviews",
        "/replies",
        "/edit",
        "/login",
        "/dl",
        "/DL",
        "/dl-pdf",
        "/dl_zip",
        "/download-zip",
        "/report-error",
        "/comments-section",
        "/2",
        "/page-2",
        "/raw/1",
        "/all/full/en"
    ])("refuses %s in both", tail => {
        expect(keyOf(chapterWith(tail), "turn-on")).toBeUndefined()
        expect(keyOf(chapterWith(tail), "learn")).toBeUndefined()
    })
})
