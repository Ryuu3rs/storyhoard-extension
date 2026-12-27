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
        ["/comic/111/demo-title/12", "demo-title"],
        ["/manga/demo-title/vol-2/1", "demo-title"]
    ])("%s still names the series %s", (path, series) => {
        const { chapterMatch } = deriveChapterShape(path)!
        expect(seriesKeyOfChapterAddress(chapterMatch, path, "learn")).toBe(series)
    })
})

describe("a series whose name is only a number, in a folder that is not known to hold series", () => {
    const keysOf = (path: string, series: string[]) => {
        const shape = deriveChapterShape(path)!
        const titles = series.map(address => `https://reader.example${address}`)
        return (["turn-on", "learn"] as const).map(use =>
            seriesKeyOfChapterAddress(shape.chapterMatch, path, use, titles)
        )
    }

    it.each([
        ["/comic/view/1234/5", "/comic/view/1234"],
        ["/manga/detail/1234/5", "/manga/detail/1234/"],
        ["/webtoon/en-us/1234/1", "/webtoon/en-us/1234"],
        ["/comic/111/86/12", "/comic/111/86"]
    ])("%s names it when a title has the address %s", (path, series) => {
        const key = series.split("/").filter(Boolean).at(-1)
        expect(keysOf(path, [series])).toEqual([key, key])
    })

    it.each([
        "/comic/view/1234/5",
        "/en/comic/viewer/1234/5",
        "/manga/detail/1234/5",
        "/manga/read-online/1234/5",
        "/read/online/1234/5",
        "/comics/action/1234/5",
        "/webtoon/en-us/1234/5"
    ])("%s names it whatever the titles are, with nothing but sections in front", path => {
        expect(keysOf(path, [])).toEqual(["1234", "1234"])
    })

    it.each([
        ["no title is there and a folder could be one", "/comic/111/86/12", ["/comic/111/87"]],
        ["the title is another one ending alike", "/manga/demo-title/12/1", ["/manga/12", "/manga/demo-title/123"]],
        ["the number is inside a title", "/manga/demo-title/12/1", ["/manga/demo-title"]],
        ["the title is called like a section", "/manga/action/12/1", ["/manga/action", "/manga/12"]],
        ["a title is in front of the section", "/manga/demo-title/view/12/1", ["/manga/12"]],
        [
            "a title misnamed after a chapter is inside one",
            "/manga/demo-title/12/1",
            ["/manga/demo-title/12", "/manga/demo-title"]
        ],
        ["it is a date inside a title", "/manga/demo-title/2024/1", ["/manga/demo-title"]],
        ["the number is high, but inside a title", "/comic/xyz/1234/5", ["/comic/xyz", "/comic/1234"]],
        ["the number is too low to be sure", "/comic/xyz/999/5", ["/comic/999"]],
        ["the title only ends alike", "/comic/xyz/1234/5", ["/comic/51234", "/comic/demo-1234"]],
        ["the number is a chapter of another title", "/comic/xyz/1234/5", ["/comic/demo-title/1234"]]
    ])("names none when %s", (_why, path, series) => {
        const shape = deriveChapterShape(path)
        expect(shape ? keysOf(path, series) : [undefined, undefined]).toEqual([undefined, undefined])
    })

    // Read as the series, "volume-3" would be one title for the third volume of every series on the site.
    it.each([
        ["/manga/demo-title/volume-2/1", ["/manga/demo-title/volume-2"]],
        ["/manga/demo-title/v2/1", ["/manga/demo-title/v2"]],
        ["/manga/demo-title/volume-3/13", ["/manga/demo-title"]]
    ])("%s names the series in front of the volume", (path, titles) => {
        expect(keysOf(path, titles)).toEqual(["demo-title", "demo-title"])
    })

    it.each(["/comic/1234", "/en/comic/1234/", "/novel/1234"])(
        "/comic/xyz/1234/5 names 1234 when a title has the address %s, as no chapter runs that high",
        series => {
            expect(keysOf("/comic/xyz/1234/5", [series])).toEqual(["1234", "1234"])
        }
    )

    // A title can be called "View" or "Action", and a site can keep its titles right under a language or itself.
    it.each(["/action/12/1", "/en/action/12/1"])("%s names none without a series directory in front", path => {
        const folder = path.split("/").slice(0, -2).join("/")
        const pattern = `^${folder}/([^/]+)/(\\d+)`
        expect(seriesKeyOfChapterAddress(pattern, path, "turn-on", ["https://reader.example/12"])).toBeUndefined()
        const known = seriesKeyOfChapterAddress(`^/comic${pattern.slice(1)}`, `/comic${path}`, "turn-on")
        expect(known).toBe("12")
    })
})

describe("a chapter address with a site's own directory where the series would be", () => {
    const directories = ["/manga", "/comic", "/read", "/title", "/en", "/en/manga", "/comics/manga", "/manga/en"]
    const chapters = [
        "/chapter/881",
        "/chapter/881/1",
        "/chapter/881/page-1",
        "/chapter/881/1.html",
        "/episode/881/1",
        "/chapter-881",
        "/chapter-881/1",
        "/chapter/9f2b4c6d8e0a1b3c",
        "/chapter/0b6a8d55-0002-4005-8333-444444440020/1"
    ]
    const keysOf = (path: string, titles: string[]) => {
        const shape = deriveChapterShape(path)
        return (["turn-on", "learn"] as const).map(
            use =>
                shape &&
                seriesKeyOfChapterAddress(
                    shape.chapterMatch,
                    path,
                    use,
                    titles.map(title => `https://reader.example${title}`)
                )
        )
    }

    it.each(directories.flatMap(directory => chapters.map(chapter => `${directory}${chapter}`)))(
        "%s names no series",
        path => {
            expect(keysOf(path, [])).toEqual([undefined, undefined])
            expect(keysOf(path, ["/manga/demo-title", "/manga/manga", "/manga/881", "/x/en"])).toEqual([
                undefined,
                undefined
            ])
        }
    )

    it("takes every language for a directory", () => {
        const languages =
            "aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
        const countries = "br cn gb hk jp kr mx tw ua us vn"
        const named = `${languages} ${countries}`
            .split(" ")
            .filter(code => keysOf(`/${code}/chapter/881/1`, []).some(key => key !== undefined))
        expect(named).toEqual([])
    })

    it.each([
        ["/manga/read/chapter-5", "/manga/read", "read"],
        ["/manga/read/chapter-5/1", "/manga/read/", "read"],
        ["/manga/xo/chapter/5", "/manga/xo", "xo"],
        ["/title/chapter-5", "/title", "title"],
        ["/read/it/chapter-5", "/title/it", "it"],
        ["/en/manga/id/chapter-5", "/manga/id", "id"],
        ["/read/it/chapter-5", "/title/It", "it"]
    ])("%s names the series of a title at %s", (path, title, series) => {
        expect(keysOf(path, [title])).toEqual([series, series])
    })

    it.each([
        ["/manga/reading-club/chapter/881/1", "reading-club"],
        ["/manga/the-title/chapter-5", "the-title"],
        ["/comic/86/chapter/5", "86"],
        ["/demo-title/chapter/881/1", "demo-title"],
        ["/manga/xo/chapter-5", "xo"],
        ["/manga/XO/chapter-5/1", "xo"],
        ["/read/xo/chapter-5", "xo"],
        ["/chapter/xo/chapter-5", "xo"],
        ["/en/manga/xo/chapter-5", "xo"]
    ])("%s still names its series", (path, series) => {
        expect(keysOf(path, [])).toEqual([series, series])
    })
})
