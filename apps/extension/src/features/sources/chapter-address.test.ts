import { deriveChapterShape } from "@amr/source-engine"
import { describe, expect, it } from "vitest"
import { seriesKeyOfChapterAddress } from "./chapter-address"

const keyOf = (pathname: string): string | undefined => {
    const shape = deriveChapterShape(pathname)
    return shape ? seriesKeyOfChapterAddress(shape.chapterMatch, pathname) : undefined
}

describe("the series a chapter address names", () => {
    it("reads a chapter that ends at its number or at fixed words after it", () => {
        expect(keyOf("/manga/demo-title/chapter-4")).toBe("demo-title")
        expect(keyOf("/manga/demo-title/chapter-4/")).toBe("demo-title")
        expect(keyOf("/manga/demo-title/chapter-4/all")).toBe("demo-title")
        expect(keyOf("/manga/demo-title/chapter-4/all/")).toBe("demo-title")
    })

    it("refuses a page of the chapter or a page about it", () => {
        expect(keyOf("/manga/demo-title/chapter-7/2")).toBeUndefined()
        expect(keyOf("/manga/demo-title/chapter-7/page-2")).toBeUndefined()
        expect(keyOf("/manga/demo-title/chapter-4/comments")).toBeUndefined()
        expect(keyOf("/manga/demo-title/chapter-4/comment")).toBeUndefined()
        expect(keyOf("/manga/demo-title/chapter-4/reviews")).toBeUndefined()
        expect(keyOf("/manga/demo-title/chapter-4/all/full/more")).toBeUndefined()
    })
})
