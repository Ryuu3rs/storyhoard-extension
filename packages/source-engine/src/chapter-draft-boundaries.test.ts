import { describe, expect, it } from "vitest"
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

describe("a series address with a per-series id in front of the slug", () => {
    const shape = deriveChapterShape("/series/111/alpha-tale/chapter-3")!

    it("matches the chapters and the series pages of every title, whatever its id", () => {
        expect(new RegExp(shape.chapterMatch).exec("/series/222/beta-tale/chapter-4")?.slice(1, 3)).toEqual([
            "beta-tale",
            "4"
        ])
        expect(new RegExp(shape.mangaMatch).exec("/series/222/beta-tale")?.[1]).toBe("beta-tale")
        expect(shape.sharedTemplate).toBe(false)
    })

    it.each([
        "/",
        "/series",
        "/series/",
        "/series/111",
        "/search",
        "/series/page/2",
        "/series/1234567890123/alpha-tale",
        "/series/111/alpha-tale/9f8e7d6c5b4a39281706f5e4d3c2b1a0"
    ])("never reads %s as a series page", pathname => {
        expect(new RegExp(shape.mangaMatch).test(pathname)).toBe(false)
    })

    it("lists another title's chapters from its own series page", () => {
        const item = new RegExp(shape.itemPattern.replace("{slug}", "beta-tale"), "g")
        const html = '<a href="/series/222/beta-tale/chapter-4">4</a><a href="/series/111/alpha-tale/chapter-3">3</a>'
        expect([...html.matchAll(item)].map(m => m.groups!["chapterNumber"])).toEqual(["4"])
    })

    it("drafts no series template, and reads a chapter's series address from the chapter address", () => {
        const draft = draftProfileFromChapterPage({
            url: "https://ids.example/series/111/alpha-tale/chapter-3",
            links: [],
            images: []
        })!
        expect(draft.seriesUrl).toBe("https://ids.example/series/111/alpha-tale")
        const parsed = parseProfile(draft.profile)
        if (!parsed.ok) throw new Error(parsed.error)
        expect(parsed.profile.series.urlTemplate).toBeUndefined()
        const adapter = createAdapterFromProfile(parsed.profile)
        expect(adapter.parseMangaUrl?.(new URL("https://ids.example/series/222/beta-tale/chapter-4"))).toEqual({
            sourceMangaId: "beta-tale",
            mangaUrl: "https://ids.example/series/222/beta-tale"
        })
    })

    it("keeps a plain directory prefix as the site's template", () => {
        expect(deriveChapterShape("/manga/alpha-tale/chapter-3")!.sharedTemplate).toBe(true)
        expect(deriveChapterShape("/111/alpha-tale/chapter-3")!.mangaMatch).toBe("^/111/([^/]+)/?$")
    })
})
