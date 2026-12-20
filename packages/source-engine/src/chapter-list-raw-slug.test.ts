import { describe, expect, it } from "vitest"
import { deriveChapterShape, isChapterPost } from "./draft"
import { slugPattern } from "./slug"

const numbers = (path: string, slug: string, html: string): string[] => {
    const shape = deriveChapterShape(path)!
    const re = new RegExp(
        shape.itemPattern.replaceAll("{slug}", () => slugPattern(slug)),
        "g"
    )
    return [...html.matchAll(re)].map(m => m.groups!["chapterNumber"]!)
}

describe("chapter list of a series whose slug the page writes raw", () => {
    const cases: Array<[string, string, string]> = [
        [
            "space",
            "/manga/Demo%20Title/chapter-1",
            `<a href="/manga/Demo Title/chapter-2">2</a><a href='/manga/Demo Title/chapter-3'>3</a>`
        ],
        [
            "ideographic space",
            "/manga/%E3%81%82%E3%80%80%E3%81%84/chapter-1",
            `<a href="/manga/\u3042\u3000\u3044/chapter-2">2</a><a href="/manga/\u3042\u3000\u3044/chapter-3">3</a>`
        ],
        [
            "embedded title with a space",
            "/manga/Demo%20Title-chapter-1",
            `<a href="/manga/Demo Title-chapter-2">2</a><a href="/manga/Demo Title-chapter-3">3</a>`
        ]
    ]

    it.each(cases)("lists a series whose slug the page writes raw with a %s", (_name, path, html) => {
        const slug = path.includes("-chapter-") ? path.split("/")[2]!.replace(/-chapter-1$/, "") : path.split("/")[2]!
        expect(numbers(path, slug, html)).toEqual(["2", "3"])
    })

    it("lists a chapter whose title the page writes raw with a space", () => {
        const html = `<a href="/manga/demo-title/chapter-2-the fight">2</a><a href="/manga/demo-title/chapter-3-the-fight">3</a>`
        expect(numbers("/manga/demo-title/chapter-1-the-fight", "demo-title", html)).toEqual(["2", "3"])
    })

    it("still ends a chapter at the query or fragment of its href", () => {
        const html = `<a href="/manga/demo-title/chapter-2-the-fight?ref=list-comments">2</a><a href="/manga/demo-title/chapter-3-the-fight#top">3</a>`
        expect(numbers("/manga/demo-title/chapter-1-the-fight", "demo-title", html)).toEqual([])
    })
})

describe("page images in upper case", () => {
    it.each(["-001.JPG", "-12.PNG", "-3.WEBP", "_0004.JPEG"])("refuses %s as a chapter ending", post => {
        expect(isChapterPost(post)).toBe(false)
    })

    it("lists no page image of a chapter", () => {
        const html = `<a href="/manga/demo-title/chapter-2-001.JPG">p</a><a href="/manga/demo-title/chapter-3">3</a>`
        expect(numbers("/manga/demo-title/chapter-1", "demo-title", html)).toEqual(["3"])
    })
})
