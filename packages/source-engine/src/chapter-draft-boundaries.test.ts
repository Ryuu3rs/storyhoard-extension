import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { deriveChapterShape, draftProfileFromChapterPage } from "./draft"
import { parseProfile } from "./profile-schema"

const numberOf = (chapterMatch: string, pathname: string): string | undefined =>
    new RegExp(chapterMatch).exec(pathname)?.[2]

async function sortKeyOf(url: string): Promise<number> {
    const draft = draftProfileFromChapterPage({ url, links: [], images: [] })!
    const parsed = parseProfile(draft.profile)
    if (!parsed.ok) throw new Error(parsed.error)
    const adapter = createAdapterFromProfile(parsed.profile)
    const chapter = await adapter.resolveChapter({ url: new URL(url) }, {
        request: {
            getText: async () => "<html><head><title>Demo Title Chapter 12</title></head></html>",
            getJson: async () => ({})
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        now: () => 1
    } as never)
    return chapter.chapter.sortKey
}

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

describe("a date written after the chapter number in the address", () => {
    it("reads chapter 12, not 12.2024, from /manga/demo-title/chapter-12-2024-01-05", async () => {
        expect(await sortKeyOf("https://dated.example/manga/demo-title/chapter-12-2024-01-05")).toBe(12)
    })

    it("matches the other chapters of the site, each with its own date", () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-12-2024-01-05")!
        expect(numberOf(shape.chapterMatch, "/manga/other-title/chapter-13-2024-02-11")).toBe("13")
        expect(numberOf(shape.chapterMatch, "/manga/other-title/chapter-13")).toBe("13")
    })

    it("still reads a dash decimal as the decimal", async () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-10-5")!
        expect(numberOf(shape.chapterMatch, "/manga/demo-title/chapter-10-5")).toBe("10-5")
        expect(await sortKeyOf("https://dated.example/manga/demo-title/chapter-10-5")).toBe(10.5)
    })
})

describe("a chapter title written after the chapter number", () => {
    const shape = deriveChapterShape("/manga/demo-title/chapter-12-the-big-fight")!

    it("matches every chapter of every series, whatever its title", () => {
        expect(numberOf(shape.chapterMatch, "/manga/demo-title/chapter-12-the-big-fight")).toBe("12")
        expect(numberOf(shape.chapterMatch, "/manga/other-title/chapter-13-a-quiet-day")).toBe("13")
        expect(numberOf(shape.chapterMatch, "/manga/other-title/chapter-14")).toBe("14")
        expect(new RegExp(shape.chapterMatch).test("/manga/other-title")).toBe(false)
        expect(new RegExp(shape.chapterMatch).test("/manga/other-title/chapter-14/2")).toBe(false)
    })

    it("lists each chapter link of the series and stops at the end of the href", () => {
        const item = new RegExp(shape.itemPattern.replace("{slug}", "demo-title"), "g")
        const html =
            '<a href="/manga/demo-title/chapter-13-a-quiet-day" class="x">13</a>' +
            '<a href="/manga/demo-title/chapter-14">14</a>' +
            '<a href="/manga/other-title/chapter-15-elsewhere">15</a>'
        const found = [...html.matchAll(item)].map(m => [m.groups!["chapterUrl"], m.groups!["chapterNumber"]])
        expect(found).toEqual([
            ["/manga/demo-title/chapter-13-a-quiet-day", "13"],
            ["/manga/demo-title/chapter-14", "14"]
        ])
    })

    it("drafts a profile the schema accepts", () => {
        const draft = draftProfileFromChapterPage({
            url: "https://titled.example/manga/demo-title/chapter-12-the-big-fight",
            links: [],
            images: []
        })!
        expect(parseProfile(draft.profile).ok).toBe(true)
    })
})

describe("a page of a chapter beside a chapter title", () => {
    const titled = () => deriveChapterShape("/manga/demo-title/chapter-4-the-big-fight")!

    it.each([
        "/manga/demo-title/chapter-4-comments",
        "/manga/demo-title/chapter-4-download",
        "/manga/demo-title/chapter-4-comments.html",
        "/manga/demo-title/chapter-4-page-2",
        "/manga/demo-title/chapter-4-the-big-fight-comments",
        "/manga/demo-title/chapter-4-5-report",
        "/manga/demo-title/chapter-4/comments"
    ])("is not read as the chapter: %s", pathname => {
        expect(new RegExp(titled().chapterMatch).test(pathname)).toBe(false)
    })

    it("still reads decimals, dates and titles", () => {
        const re = new RegExp(titled().chapterMatch)
        expect(re.exec("/manga/demo-title/chapter-10-5")?.[2]).toBe("10-5")
        expect(re.exec("/manga/demo-title/chapter-10.5")?.[2]).toBe("10.5")
        expect(re.exec("/manga/demo-title/chapter-10-2024-01-05")?.[2]).toBe("10")
        expect(re.exec("/manga/demo-title/chapter-10-2024-1-5-the-title")?.[2]).toBe("10")
        expect(re.exec("/manga/demo-title/chapter-10-5-2024-01-05")?.[2]).toBe("10-5")
        expect(re.exec("/manga/demo-title/chapter-11-a-quiet-day")?.[2]).toBe("11")
    })

    it("lists no comments link as a chapter", () => {
        const item = new RegExp(titled().itemPattern.replace("{slug}", "demo-title"), "g")
        const html =
            '<a href="/manga/demo-title/chapter-5-a-quiet-day">5</a><a href="/manga/demo-title/chapter-5-comments">c</a>'
        expect([...html.matchAll(item)].map(m => m.groups!["chapterUrl"])).toEqual([
            "/manga/demo-title/chapter-5-a-quiet-day"
        ])
    })
})

describe("the cost of a drafted chapter pattern on a long address", () => {
    const titled = () => deriveChapterShape("/manga/demo-title/chapter-4-the-big-fight")!
    const long = "a-".repeat(5000)

    it("reads a 10k segment quickly", () => {
        const re = new RegExp(titled().chapterMatch)
        const t = cpuMs()
        re.test(`/manga/demo-title/chapter-4${long}x/`)
        re.test(`/manga/${long}/chapter-4${long}`)
        re.test(`/manga/demo-title/chapter-4-${"1-".repeat(5000)}/x`)
        re.test(`/manga/demo-title/chapter-4-${"comment-".repeat(1500)}`)
        expect(cpuMs() - t).toBeLessThan(200)
    })

    it("lists from 10k of markup quickly", () => {
        const re = new RegExp(titled().itemPattern.replace("{slug}", "demo-title"), "g")
        const html = `href="/manga/demo-title/chapter-4${"-a".repeat(5000)}`
        const t = cpuMs()
        void [...html.matchAll(re)]
        expect(cpuMs() - t).toBeLessThan(200)
    })
})

describe("a site whose chapter addresses all end in a first-page marker", () => {
    it.each([
        ["/manga/demo-title/chapter-12-page-1", "/manga/other-title/chapter-13-page-1"],
        ["/manga/demo-title/chapter-12-p1", "/manga/other-title/chapter-13-p1"],
        ["/manga/demo-title/chapter-12-Page-1", "/manga/other-title/chapter-13-Page-1"]
    ])("drafts from %s a pattern that reads it and its siblings", (own, sibling) => {
        const shape = deriveChapterShape(own)!
        expect(shape).toBeDefined()
        const re = new RegExp(shape.chapterMatch)
        expect(re.exec(own)?.[2]).toBe("12")
        expect(re.exec(sibling)?.[2]).toBe("13")
        const item = new RegExp(shape.itemPattern.replace("{slug}", "demo-title"), "g")
        const sib = own.replace("12", "13")
        expect([...`<a href="${sib}">13</a>`.matchAll(item)].map(m => m.groups!["chapterUrl"])).toEqual([sib])
    })
})

describe("a drafted chapter pattern and the address it was drafted from", () => {
    it.each([
        "/manga/demo-title/chapter-4",
        "/manga/demo-title/chapter-4-the-big-fight",
        "/manga/demo-title/chapter-4-comments",
        "/manga/demo-title/chapter-4-Comments",
        "/manga/demo-title/chapter-4-download",
        "/manga/demo-title/chapter-4-comments.html",
        "/manga/demo-title/chapter-12-page-1",
        "/manga/demo-title/chapter-12-page-2",
        "/manga/demo-title/chapter-12-p1",
        "/manga/demo-title/chapter-12-2024-01-05",
        "/manga/demo-title/chapter-12-the-download",
        "/manga/demo-title/chapter-6-pg13",
        "/manga/demo-title/VOL-2/chapter-3",
        "/manga/demo-title/chapter-4/en-us",
        "/manga/demo-title-chapter-5",
        "/reader/en/demo-title-chapter-5",
        "/manga/demo-title/chapter-4-the-big-fight-comments"
    ])("always reads %s", pathname => {
        const shape = deriveChapterShape(pathname)
        if (shape !== undefined) expect(new RegExp(shape.chapterMatch).test(pathname)).toBe(true)
    })

    it.each(["/manga/demo-title/chapter-4-comments", "/manga/demo-title/chapter-4-download"])(
        "drafts nothing from a page of a chapter: %s",
        pathname => {
            expect(deriveChapterShape(pathname)).toBeUndefined()
        }
    )
})

describe("a chapter title that holds a page word", () => {
    const titled = () => deriveChapterShape("/manga/demo-title/chapter-4-the-big-fight")!

    it.each([
        ["chapter-12-the-download", "12"],
        ["chapter-3-page-turner", "3"],
        ["chapter-9-comment-section-war", "9"],
        ["chapter-30-share-house", "30"],
        ["chapter-8-the-final-edit", "8"],
        ["chapter-5-print-club", "5"],
        ["chapter-6-pg13", "6"]
    ])("still reads %s as a chapter", (segment, number) => {
        const path = `/manga/demo-title/${segment}`
        expect(new RegExp(titled().chapterMatch).exec(path)?.[2]).toBe(number)
        const item = new RegExp(titled().itemPattern.replace("{slug}", "demo-title"), "g")
        expect([...`<a href="${path}">x</a>`.matchAll(item)].map(m => m.groups!["chapterUrl"])).toEqual([path])
    })

    it.each(["chapter-4-Comments", "chapter-4-DOWNLOAD", "chapter-4-Page-2", "chapter-4-the-big-fight-Comments.html"])(
        "refuses %s whatever its case",
        segment => {
            expect(new RegExp(titled().chapterMatch).test(`/manga/demo-title/${segment}`)).toBe(false)
        }
    )
})
