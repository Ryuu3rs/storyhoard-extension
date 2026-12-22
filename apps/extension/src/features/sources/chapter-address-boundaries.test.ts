import { deriveChapterShape } from "@amr/source-engine"
import { describe, expect, it } from "vitest"
import { seriesKeyOfChapterAddress } from "./chapter-address"

const keyOf = (pathname: string, use: "turn-on" | "learn"): string | undefined => {
    const shape = deriveChapterShape(pathname)
    return shape ? seriesKeyOfChapterAddress(shape.chapterMatch, pathname, use) : undefined
}

describe("a page of a chapter written inside the chapter's own segment", () => {
    it.each(["-comments", "-download", "-page-2", "-print", "-report"])(
        "never learns from /manga/demo-title/chapter-4%s",
        suffix => {
            expect(keyOf(`/manga/demo-title/chapter-4${suffix}`, "learn")).toBeUndefined()
        }
    )

    it.each(["-comments.html", "-page-2.html", ".download", "/comments.html"])(
        "never learns from /manga/demo-title/chapter-4%s",
        suffix => {
            expect(keyOf(`/manga/demo-title/chapter-4${suffix}`, "learn")).toBeUndefined()
        }
    )

    it.each(["-p2", "_pg_3", "-pages-2"])("never learns from a page number written as chapter-4%s", suffix => {
        expect(keyOf(`/manga/demo-title/chapter-4${suffix}`, "learn")).toBeUndefined()
    })

    it.each(["", "/en-us", "/viewer", "-the-big-fight", "-eng-li"])(
        "still learns from /manga/demo-title/chapter-4%s",
        suffix => {
            expect(keyOf(`/manga/demo-title/chapter-4${suffix}`, "learn")).toBe("demo-title")
        }
    )
})
