import { describe, expect, it } from "vitest"
import { deriveChapterShape, draftProfileFromChapterPage, isChapterPost, isFirstPageMarker } from "./draft"
import { parseProfile } from "./profile-schema"

const listOf = (shapeFrom: string, hrefs: string[]): string[] => {
    const shape = deriveChapterShape(shapeFrom)!
    const item = new RegExp(shape.itemPattern.replace("{slug}", "some-series"), "g")
    const html = hrefs.map(h => `<li><a href="${h}">x</a></li>`).join("\n")
    return [...html.matchAll(item)].map(m => m.groups!["chapterUrl"]!)
}

describe("a chapter title ending in a comments word and a year", () => {
    it("keeps chapter-12-reply-1988 in the series list of a site learned from a titled chapter", () => {
        const found = listOf("/manga/some-series/chapter-11-the-start", [
            "/manga/some-series/chapter-11-the-start",
            "/manga/some-series/chapter-12-reply-1988",
            "/manga/some-series/chapter-13-year-in-review-2024",
            "/manga/some-series/chapter-14-the-end"
        ])
        expect(found).toEqual([
            "/manga/some-series/chapter-11-the-start",
            "/manga/some-series/chapter-12-reply-1988",
            "/manga/some-series/chapter-13-year-in-review-2024",
            "/manga/some-series/chapter-14-the-end"
        ])
    })
    it("reads chapter-12-reply-1988 as a chapter address", () => {
        expect(isChapterPost("-reply-1988")).toBe(true)
        expect(isChapterPost("-year-in-review-2024")).toBe(true)
    })
})

describe("zero-padded pg page markers", () => {
    it("treats -pg01 like -p01 and -pg-01 (first page) and -pg02 like -p02 (another page)", () => {
        expect(isFirstPageMarker("-p01")).toBe(true)
        expect(isFirstPageMarker("-pg-01")).toBe(true)
        expect(isFirstPageMarker("-pg01")).toBe(true)
        expect(isChapterPost("-p02")).toBe(false)
        expect(isChapterPost("-pg02")).toBe(false)
    })
})

describe("page image files after the number", () => {
    it("refuses -001.jpg as it refuses -p1.jpg", () => {
        expect(isChapterPost("-p1.jpg")).toBe(false)
        expect(isChapterPost("-001.jpg")).toBe(false)
        expect(
            listOf("/manga/some-series/chapter-11-the-start", [
                "/manga/some-series/chapter-5-001.jpg",
                "/manga/some-series/chapter-5"
            ])
        ).toEqual(["/manga/some-series/chapter-5"])
    })
})

describe("format words in any case, as the page words are", () => {
    it("refuses -DOWNLOAD-ZIP and -Download-PDF as it refuses -DOWNLOAD and -download-zip", () => {
        expect(isChapterPost("-DOWNLOAD")).toBe(false)
        expect(isChapterPost("-download-zip")).toBe(false)
        expect(isChapterPost("-DOWNLOAD-ZIP")).toBe(false)
        expect(isChapterPost("-Download-PDF")).toBe(false)
        expect(isChapterPost("-Comments-2")).toBe(false)
    })
})

describe("drafted pattern length", () => {
    it("drafts a profile that parses for a long reader address", () => {
        const draft = draftProfileFromChapterPage({
            url: "https://reader.example/en/webtoon/romance-fantasy-drama/some-series/some-series-episode-123456-the-fight/vertical-viewer-mode/full-chapter-reader",
            links: [],
            images: [],
            docTitle: "Episode 5",
            activeChapterText: "Episode 5"
        } as never)
        expect(draft).toBeDefined()
        const parsed = parseProfile(draft!.profile)
        expect(parsed.ok ? "ok" : JSON.stringify(parsed).slice(0, 200)).toBe("ok")
    })
})

describe("titles accepted before", () => {
    for (const p of [
        "-version-2-arc",
        "-the-zip-line",
        "-page-turner",
        "-pages-of-history",
        "-report-card-day",
        "-print-club-2",
        "-the-download",
        "-the-final-edit",
        "-pg13",
        "-pg-13-rated",
        "-the-big-fight.html",
        "-2024-01-05",
        "-part-2"
    ]) {
        it(`keeps ${p}`, () => expect(isChapterPost(p)).toBe(true))
    }
    it("finds plain chapter links among download and image links", () => {
        const hrefs: string[] = []
        for (let i = 1; i <= 50; i++) {
            hrefs.push(`/manga/some-series/chapter-${i}-download-zip`)
            hrefs.push(`/manga/some-series/chapter-${i}-p1.jpg`)
            hrefs.push(`/manga/some-series/chapter-${i}-download-pdf`)
            hrefs.push(`/manga/some-series/chapter-${i}-Comments.html`)
            hrefs.push(`/manga/some-series/chapter-${i}-print-version`)
            hrefs.push(`/manga/some-series/chapter-${i}-p2-of-20`)
            hrefs.push(`/manga/some-series/chapter-${i}-comments-2`)
            hrefs.push(`/manga/some-series/chapter-${i}-page-2`)
            hrefs.push(`/manga/some-series/chapter-${i}-the-title-${i}`)
        }
        const found = listOf("/manga/some-series/chapter-11-the-start", hrefs)
        expect(found).toHaveLength(50)
        expect(found.every(u => /-the-title-\d+$/.test(u))).toBe(true)
    })
})

describe("a comments page with a number and a title ending in a review word", () => {
    it.each(["-comments-2", "-comment-3", "-discussion-2", "-disqus-1", "-Comments-12"])("refuses %s", post => {
        expect(isChapterPost(post)).toBe(false)
    })

    it.each(["-reply-1988", "-year-in-review-2024", "-peer-review-2", "-the-reply-2", "-replies-12", "-comments-2024"])(
        "keeps %s as a title",
        post => {
            expect(isChapterPost(post)).toBe(true)
        }
    )

    it.each(["-comments", "-reviews", "-reply", "-the-big-fight-comments"])("still refuses %s", post => {
        expect(isChapterPost(post)).toBe(false)
    })
})

describe("a page image after the number", () => {
    it.each(["-1.jpg", "-001.jpg", "_12.png", "-3.webp", "-0001.jpeg"])("refuses %s", post => {
        expect(isChapterPost(post)).toBe(false)
    })
})

describe("a drafted pattern over the profile limit", () => {
    it("drafts nothing rather than a shape the profile would refuse", () => {
        const id = "a1b2c3d4e5f6".repeat(20)
        const shape = deriveChapterShape(
            `/${"reader-area-".repeat(30)}x/manga/demo-title/chapter-12-the-big-fight/${id}`
        )
        if (shape)
            expect([shape.chapterMatch, shape.itemPattern, shape.itemTextPattern].every(p => p.length <= 1000)).toBe(
                true
            )
    })

    it("drafts nothing for a long opaque-id address that would not fit", () => {
        const id = "x9".repeat(300)
        const path = `/series/${id}/demo-title/chapter-12-the-big-fight`
        const shape = deriveChapterShape(path)
        expect(
            shape === undefined ||
                [shape.chapterMatch, shape.itemPattern, shape.itemTextPattern].every(p => p.length <= 1000)
        ).toBe(true)
        expect(shape).toBeUndefined()
    })
})

describe("the cost of listing a very long link", () => {
    it("skips an href longer than any chapter link", () => {
        const found = listOf("/manga/some-series/chapter-11-the-start", [
            `/manga/some-series/chapter-5-${"a-".repeat(25000)}x`,
            "/manga/some-series/chapter-6"
        ])
        expect(found).toEqual(["/manga/some-series/chapter-6"])
    })
})
