import { describe, expect, it } from "vitest"
import { deriveChapterShape } from "./draft"

describe("a chapter under an upper-case volume directory", () => {
    it.each([
        "/manga/demo-title/VOL-2/chapter-3",
        "/manga/demo-title/Vol-2/chapter-3",
        "/manga/demo-title/VOLUME-2/chapter-3"
    ])("drafts a chapter pattern that matches %s itself", pathname => {
        const shape = deriveChapterShape(pathname)!
        expect(shape).toBeDefined()
        expect(new RegExp(shape.chapterMatch).exec(pathname)?.slice(1, 3)).toEqual(["demo-title", "3"])
        expect(new RegExp(shape.chapterMatch).test("/manga/other-title/chapter-4")).toBe(true)
    })
})
