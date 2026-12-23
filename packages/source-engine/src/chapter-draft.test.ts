import { createBoundedRequestClient, type FetchFunction, type SourceContext } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import {
    BADGE_THRESHOLD,
    deriveChapterShape,
    draftProfileFromChapterPage,
    looksLikeChapterUrl,
    looksLikeReaderPage,
    scoreReaderPage,
    type CaptureSignals
} from "./draft"
import { probeSource } from "./probe"
import { parseProfile } from "./profile-schema"

describe("deriveChapterShape", () => {
    it("derives the series and chapter shape from a keyword-number segment", () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-12")!
        expect(shape.slug).toBe("demo-title")
        expect(shape.seriesTemplate).toBe("/manga/{slug}")
        const chapter = new RegExp(shape.chapterMatch).exec("/manga/other-series/chapter-3.5")!
        expect(chapter[1]).toBe("other-series")
        expect(chapter[2]).toBe("3.5")
        expect(new RegExp(shape.mangaMatch).test("/manga/other-series")).toBe(true)
        expect(new RegExp(shape.mangaMatch).test("/manga/other-series/chapter-3")).toBe(false)
    })

    it("keeps a series-name lead generic so it matches other series", () => {
        const shape = deriveChapterShape("/manga/one-piece/one-piece-chapter-12")!
        expect(new RegExp(shape.chapterMatch).test("/manga/bleach/bleach-chapter-9")).toBe(true)
    })

    it("takes the series from the title inside a flat chapter segment, not the static directory", () => {
        const shape = deriveChapterShape("/manga/one-piece-chapter-12")!
        expect(shape.slug).toBe("one-piece")
        expect(shape.seriesTemplate).toBe("/manga/{slug}")
        const chapter = new RegExp(shape.chapterMatch).exec("/manga/bleach-chapter-5.5")!
        expect(chapter[1]).toBe("bleach")
        expect(chapter[2]).toBe("5.5")
        expect(new RegExp(shape.mangaMatch).exec("/manga/bleach")![1]).toBe("bleach")
        expect(shape.itemPattern).toContain("{slug}[-_]chapter-")
    })

    it("takes the series from a flat chapter URL with no directory (title + chapter in one segment)", () => {
        const shape = deriveChapterShape("/the-bully-in-charge-chapter-1")!
        expect(shape.slug).toBe("the-bully-in-charge")
        expect(shape.seriesTemplate).toBe("/{slug}")
        const chapter = new RegExp(shape.chapterMatch).exec("/the-bully-in-charge-chapter-2")!
        expect(chapter[1]).toBe("the-bully-in-charge")
        expect(chapter[2]).toBe("2")
        expect(new RegExp(shape.mangaMatch).exec("/the-bully-in-charge")![1]).toBe("the-bully-in-charge")
        expect(shape.itemPattern).toContain("{slug}[-_]chapter-")
    })

    it("still treats a lead that repeats the directory in front of it as a generic lead", () => {
        const shape = deriveChapterShape("/manga/one-piece/one-piece-chapter-12")!
        expect(shape.slug).toBe("one-piece")
        expect(new RegExp(shape.chapterMatch).exec("/manga/bleach/bleach-chapter-9")![1]).toBe("bleach")
    })

    it("supports a separate keyword segment and a literal tail", () => {
        expect(
            new RegExp(deriveChapterShape("/series/x/chapter/7")!.chapterMatch).exec("/series/y/chapter/8")![2]
        ).toBe("8")
        const viewer = deriveChapterShape("/en/fantasy/tower/ep-1/viewer")!
        expect(viewer.seriesTemplate).toBe("/en/fantasy/{slug}")
        expect(new RegExp(viewer.chapterMatch).test("/en/fantasy/other/ep-4/viewer")).toBe(true)
    })

    it("reads a bare trailing number as the chapter when a reader directory is in front", () => {
        const shape = deriveChapterShape("/manga/demo-title/42")!
        expect(shape.slug).toBe("demo-title")
        expect(shape.seriesTemplate).toBe("/manga/{slug}")
        const chapter = new RegExp(shape.chapterMatch).exec("/manga/other-series/105")!
        expect(chapter[1]).toBe("other-series")
        expect(chapter[2]).toBe("105")
        expect(new RegExp(shape.mangaMatch).exec("/manga/other-series")![1]).toBe("other-series")
    })

    it.each([
        "/manga/slug/42",
        "/comic/slug/105",
        "/read/slug/1050",
        "/series/comic/even-the-almighty-is-a-first-time-dad/chapter/42",
        "/manga/12345/42",
        "/manga/slug/42.5",
        "/en/manga/slug/7",
        "/webtoon/slug/9"
    ])("recognises bare-number / keyword chapter url %s", path => {
        expect(deriveChapterShape(path)).not.toBeUndefined()
    })

    it("still leaves a bare number under a non-reader directory alone", () => {
        for (const path of ["/blog/post/2024", "/page/2", "/shop/item/7", "/u/user/42"]) {
            expect(deriveChapterShape(path)).toBeUndefined()
        }
    })

    it("rejects paths that are not chapter pages", () => {
        for (const path of ["/", "/manga/demo-title", "/search", "/page/2", "/chapter-12"]) {
            expect(deriveChapterShape(path)).toBeUndefined()
        }
    })

    it.each([
        "https://en.wikipedia.org/wiki/Chapter_3",
        "https://example.test/wiki/Some-Show/chapter-3",
        "https://example.test/podcast/my-show/episode-12",
        "https://example.test/tv/my-show/episode-3",
        "https://example.test/news/issue-12",
        "https://example.test/news/the-big-story/issue-12"
    ])("does not treat %s as a reader page", url => {
        expect(looksLikeChapterUrl(url)).toBe(false)
    })

    it("still accepts reader urls whose series or site name merely resembles a non-reader word", () => {
        expect(looksLikeChapterUrl("https://example.test/manga/tv-show-girl/chapter-3")).toBe(true)
        expect(looksLikeChapterUrl("https://example.test/series/news-room/chapter-3")).toBe(true)
    })

    describe("a short c-number chapter under a reader directory", () => {
        it.each([
            ["/manga/one_piece_party/c001/", "one_piece_party"],
            ["/manga/one_piece_party/c001/1.html", "one_piece_party"],
            ["/manga/bleach/v01/c000/", "bleach"],
            ["/manga/are-social-outcasts.27696/c1", "are-social-outcasts.27696"]
        ])("reads %s", (path, slug) => {
            const shape = deriveChapterShape(path)!
            expect(shape.slug).toBe(slug)
            expect(shape.seriesTemplate).toBe("/manga/{slug}")
            expect(shape.opaqueId).toBe(false)
            const chapter = new RegExp(shape.chapterMatch)
            expect(chapter.exec("/manga/other/c027.5")?.slice(1, 3)).toEqual(["other", "027.5"])
            expect(chapter.exec("/manga/other/v12/c100/3.html")?.slice(1, 3)).toEqual(["other", "100"])
            expect(chapter.test("/manga/other")).toBe(false)
        })

        it("finds the same title's chapters on its page, with or without a volume", () => {
            const item = new RegExp(
                deriveChapterShape("/manga/bleach/v01/c000/")!.itemPattern.replace("{slug}", "bleach")
            )
            expect(item.exec('href="/manga/bleach/v02/c027/1.html"')?.groups?.["chapterNumber"]).toBe("027")
            expect(item.exec('href="/manga/bleach/c028/"')?.groups?.["chapterNumber"]).toBe("028")
            expect(item.test('href="/manga/naruto/c028/"')).toBe(false)
        })

        it.each(["/c1", "/docs/guide/c1", "/shop/item/c12", "/manga/slug/c", "/manga/c1", "/blog/2024/c3/1.html"])(
            "leaves %s alone",
            path => expect(deriveChapterShape(path)).toBeUndefined()
        )
    })

    describe("a volume directory between the series and the chapter", () => {
        it("takes the series from in front of the volume", () => {
            const shape = deriveChapterShape("/manga/tanaka/volume-2/ch-30")!
            expect(shape.slug).toBe("tanaka")
            expect(shape.seriesTemplate).toBe("/manga/{slug}")
        })

        it.each(["/manga/tanaka/volume-2/ch-30", "/manga/tanaka/ch-57"])(
            "matches a title's chapters with and without a volume from %s",
            path => {
                const shape = deriveChapterShape(path)!
                const chapter = new RegExp(shape.chapterMatch)
                expect(chapter.exec("/manga/tanaka/ch-57")?.slice(1, 3)).toEqual(["tanaka", "57"])
                expect(chapter.exec("/manga/tanaka/vol-3/ch-31")?.slice(1, 3)).toEqual(["tanaka", "31"])
                const item = new RegExp(shape.itemPattern.replace("{slug}", "tanaka"))
                expect(item.exec('href="/manga/tanaka/volume-2/ch-30/"')?.groups?.["chapterNumber"]).toBe("30")
                expect(item.exec('href="/manga/tanaka/ch-57/"')?.groups?.["chapterNumber"]).toBe("57")
            }
        )

        it("keeps a series that is really called volume-3", () => {
            expect(deriveChapterShape("/manga/volume-3/chapter-1")!.slug).toBe("volume-3")
        })
    })

    describe("an internal chapter token", () => {
        it("reads a hex token under a reader directory, with the number left to the page", () => {
            const shape = deriveChapterShape("/series/2/0c9db8012fbd1257")!
            expect(shape.slug).toBe("2")
            expect(shape.seriesTemplate).toBe("/series/{slug}")
            expect(shape.opaqueId).toBe(true)
            expect(new RegExp(shape.chapterMatch).exec("/series/9/a1b2c3d4e5f60718")?.[1]).toBe("9")
        })

        it("reads a token after a chapter keyword", () => {
            const shape = deriveChapterShape("/title/some-series/chapter/d4de9439-f8b7-44f2-9d50-8dc6ecc5ea12")!
            expect(shape.slug).toBe("some-series")
            expect(shape.opaqueId).toBe(true)
        })

        it.each([
            "/series/2/deadbeef",
            "/series/2/some-long-readable-title",
            "/series/2/123456789012345",
            "/user/photos/0c9db8012fbd1257",
            "/0c9db8012fbd1257"
        ])("leaves %s alone", path => expect(deriveChapterShape(path)).toBeUndefined())
    })

    describe("a flat read-form address", () => {
        it("takes the series and number from the segment", () => {
            const shape = deriveChapterShape("/Read1_One_Piece_1")!
            expect(shape.slug).toBe("One_Piece")
            expect(shape.opaqueId).toBe(false)
            expect(new RegExp(shape.chapterMatch).exec("/Read1_Bleach_12")?.slice(1, 3)).toEqual(["Bleach", "12"])
        })

        it.each(["/read-12", "/read_more", "/reading_list_3/x", "/blog/read_this_3"])("leaves %s alone", path =>
            expect(deriveChapterShape(path)).toBeUndefined()
        )
    })

    it("takes the title from a chapter segment under a reader directory and a language", () => {
        const shape = deriveChapterShape("/reader/en/sl-ragnorak-chapter-19-eng-li/")!
        expect(shape.slug).toBe("sl-ragnorak")
        expect(new RegExp(shape.chapterMatch).exec("/reader/en/other-title-chapter-20-eng-li")?.slice(1, 3)).toEqual([
            "other-title",
            "20"
        ])
    })

    it.each(["/manga/bleach/v01/c000/", "/manga/tanaka/ch-57", "/Read1_One_Piece_1", "/series/2/0c9db8012fbd1257"])(
        "drafts a profile that passes the schema from %s",
        path => {
            const draft = draftProfileFromChapterPage({
                url: `https://reader.example${path}`,
                docTitle: "Chapter 3",
                links: [],
                images: []
            })
            expect(draft).toBeDefined()
            expect(parseProfile(draft!.profile).ok).toBe(true)
        }
    )

    it("looksLikeChapterUrl is a cheap url-only check", () => {
        expect(looksLikeChapterUrl("https://example.test/manga/a/chapter-1")).toBe(true)
        expect(looksLikeChapterUrl("https://example.test/about")).toBe(false)
        expect(looksLikeChapterUrl("not a url")).toBe(false)
    })
})

const CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-2"

function chapterSignals(extra?: Partial<CaptureSignals>): CaptureSignals {
    return {
        url: CHAPTER_URL,
        ogTitle: "Demo Title Chapter 2 | Example Reader",
        ogSiteName: "Example Reader",
        links: [
            { href: "/manga/demo-title/chapter-1", text: "Prev" },
            { href: "/manga/demo-title/chapter-3", text: "Next" }
        ],
        images: [],
        ...extra
    }
}

describe("draftProfileFromChapterPage", () => {
    it("drafts a valid format-2 profile from the chapter url shape", () => {
        const draft = draftProfileFromChapterPage(chapterSignals())!
        const parsed = parseProfile(draft.profile)
        expect(parsed.ok).toBe(true)
        expect(draft.profile["profileFormat"]).toBe(2)
        expect(draft.profile["name"]).toBe("Example Reader")
        expect(draft.profile["domains"]).toEqual(["reader.example", "www.reader.example"])
        expect(draft.profile["origins"]).toEqual(["https://reader.example/*", "https://www.reader.example/*"])
        expect(draft.profile["pages"]).toBeUndefined()
        expect(draft.seriesUrl).toBe("https://reader.example/manga/demo-title")
        expect(draft.matchOk).toBe(true)
    })

    it("covers the www twin of an apex host, and only the host itself for a www host", () => {
        const apex = draftProfileFromChapterPage(chapterSignals())!
        expect(apex.profile["domains"]).toEqual(["reader.example", "www.reader.example"])
        const www = draftProfileFromChapterPage(
            chapterSignals({ url: "https://www.reader.example/manga/demo-title/chapter-2" })
        )!
        expect(www.profile["domains"]).toEqual(["www.reader.example"])
        expect(www.profile["origins"]).toEqual(["https://www.reader.example/*"])
        expect(www.profile["id"]).toBe(apex.profile["id"])
    })

    it("names a country-code registry host by its real label", () => {
        const draft = draftProfileFromChapterPage(
            chapterSignals({ ogSiteName: undefined, url: "https://www.foo.co.uk/manga/demo-title/chapter-2" })
        )!
        expect(draft.profile["name"]).toBe("Foo")
    })

    it("takes the language from the document, defaulting to English", () => {
        expect(draftProfileFromChapterPage(chapterSignals({ lang: "pt-BR" }))!.profile["languages"]).toEqual(["pt"])
        expect(draftProfileFromChapterPage(chapterSignals({ lang: "klingon-x-y" }))!.profile["languages"]).toEqual([
            "en"
        ])
        expect(draftProfileFromChapterPage(chapterSignals())!.profile["languages"]).toEqual(["en"])
    })

    it("falls back to the host name when the page has no site name", () => {
        const draft = draftProfileFromChapterPage(chapterSignals({ ogSiteName: undefined, url: CHAPTER_URL }))!
        expect(draft.profile["name"]).toBe("Reader")
    })

    it("reports matchOk false when the page links do not corroborate the shape", () => {
        const draft = draftProfileFromChapterPage(chapterSignals({ links: [{ href: "/about", text: "About" }] }))!
        expect(draft.matchOk).toBe(false)
    })

    it("is matchOk with no links at all (url-only draft)", () => {
        expect(draftProfileFromChapterPage(chapterSignals({ links: [] }))!.matchOk).toBe(true)
    })

    it("returns undefined for a non-chapter page", () => {
        expect(draftProfileFromChapterPage(chapterSignals({ url: "https://reader.example/about" }))).toBeUndefined()
    })

    it("carries no circumvention field (token, nonce, signature, header, drm)", () => {
        const text = JSON.stringify(draftProfileFromChapterPage(chapterSignals())!.profile).toLowerCase()
        for (const banned of ["token", "nonce", "signature", "header", "drm", "cookie"]) {
            expect(text).not.toContain(banned)
        }
    })
})

describe("looksLikeReaderPage", () => {
    const base = chapterSignals()

    it("accepts a page with several page-sized images", () => {
        expect(looksLikeReaderPage({ ...base, largeImages: 4 })).toBe(true)
    })

    it("accepts a reader container that holds images", () => {
        expect(looksLikeReaderPage({ ...base, readerContainer: true, largeImages: 1 })).toBe(true)
        expect(looksLikeReaderPage({ ...base, readerContainer: true, images: ["/a.jpg", "/b.jpg"] })).toBe(true)
    })

    it("rejects text pages and pages with only icons or a lone image", () => {
        expect(looksLikeReaderPage({ ...base, largeImages: 0 })).toBe(false)
        expect(looksLikeReaderPage({ ...base, largeImages: 1 })).toBe(false)
        expect(looksLikeReaderPage({ ...base, readerContainer: true })).toBe(false)
        expect(looksLikeReaderPage(base)).toBe(false)
    })
})

describe("scoreReaderPage", () => {
    const base = chapterSignals()

    it("scores an image strip, a reader container with images, and engine fingerprints as positive paths", () => {
        expect(scoreReaderPage({ ...base, imageStrip: true }).signals).toContain("image-strip")
        expect(looksLikeReaderPage({ ...base, imageStrip: true })).toBe(true)
        expect(looksLikeReaderPage({ ...base, readerContainer: true, largeImages: 1 })).toBe(true)
        expect(looksLikeReaderPage({ ...base, readerEngine: "madara" })).toBe(true)
        expect(looksLikeReaderPage({ ...base, readerEngine: "dm5" })).toBe(true)
    })

    it("adds the reader container and prev/next pair together", () => {
        const withNav = scoreReaderPage({
            ...base,
            readerContainer: true,
            chapterNav: { prev: true, next: true }
        })
        expect(withNav.signals).toEqual(expect.arrayContaining(["reader-nav", "chapter-url"]))
        expect(withNav.score).toBeGreaterThanOrEqual(BADGE_THRESHOLD)
        const oneSided = scoreReaderPage({ ...base, readerContainer: true, chapterNav: { prev: true, next: false } })
        expect(oneSided.signals).not.toContain("reader-nav")
        expect(oneSided.score).toBeLessThan(BADGE_THRESHOLD)
    })

    it("treats structured data and book/article og:type as positive evidence", () => {
        expect(scoreReaderPage({ ...base, jsonLd: ["ComicSeries"] }).signals).toContain("structured-data")
        expect(scoreReaderPage({ ...base, ogType: "book" }).signals).toContain("structured-data")
        expect(looksLikeReaderPage({ ...base, ogType: "article" })).toBe(true)
        expect(looksLikeReaderPage({ ...base, jsonLd: ["WebPage"] })).toBe(false)
    })

    it("reports a score and the signals that fired", () => {
        const result = scoreReaderPage({ ...base, largeImages: 5, readerEngine: "mangastream" })
        expect(result.score).toBe(1.1)
        expect(result.signals).toEqual(["image-strip", "reader-engine", "chapter-url"])
        expect(scoreReaderPage({ url: "https://reader.example/about", links: [], images: [] })).toEqual({
            score: 0,
            signals: []
        })
    })

    it("rejects a wiki page with several large images", () => {
        const wiki = {
            ...base,
            url: "https://en.wikipedia.org/wiki/Some_Book_chapter-3",
            ogType: "article",
            largeImages: 6
        }
        expect(scoreReaderPage(wiki).signals).toContain("non-reader-host")
        expect(looksLikeReaderPage(wiki)).toBe(false)
        expect(looksLikeReaderPage({ ...wiki, url: "https://naruto.fandom.com/wiki/Chapter_3" })).toBe(false)
    })

    it("rejects TV, video and music pages even with page-sized images", () => {
        for (const ogType of ["video.episode", "video.tv_show", "tv_show", "music.song"]) {
            const tv = { ...base, ogType, largeImages: 4 }
            expect(scoreReaderPage(tv).signals).toContain("non-reader-og-type")
            expect(looksLikeReaderPage(tv)).toBe(false)
        }
        const series = { ...base, jsonLd: ["TVSeries"], largeImages: 4 }
        expect(looksLikeReaderPage(series)).toBe(false)
        expect(looksLikeReaderPage({ ...base, jsonLd: ["VideoObject", "Recipe"], largeImages: 4 })).toBe(false)
    })

    it("rejects a news article that is only 'article' typed", () => {
        const news = { ...base, ogType: "article", jsonLd: ["NewsArticle"] }
        expect(scoreReaderPage(news).signals).toContain("non-reader-structured-data")
        expect(looksLikeReaderPage(news)).toBe(false)
        expect(looksLikeReaderPage({ ...news, jsonLd: ["Course"] })).toBe(false)
    })

    it("rejects first-party hosts regardless of other signals", () => {
        const own = { ...base, url: "https://weeb.ltd/manga/x/chapter-2", largeImages: 4 }
        expect(looksLikeReaderPage(own)).toBe(false)
    })
})

describe("a drafted profile works end to end through the engine", () => {
    const seriesHtml = `<html><head><meta property="og:title" content="Demo Title - Example Reader" /></head><body>
<a href="/manga/demo-title/chapter-1">Chapter 1</a>
<a href="https://reader.example/manga/demo-title/chapter-2/">Chapter 2</a>
<a href="/manga/other-series/chapter-99">Sidebar</a>
</body></html>`

    function context(): SourceContext {
        const fetch: FetchFunction = async url => {
            const path = new URL(url).pathname
            const body = path === "/manga/demo-title" ? seriesHtml : undefined
            return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? "" }
        }
        return {
            request: createBoundedRequestClient({
                fetch,
                allowedOrigins: ["https://reader.example/*"],
                maxRequests: 20,
                maxResponseBytes: 1_000_000,
                timeoutMs: 1000
            }),
            now: () => 1,
            logger: { debug: () => undefined, warn: () => undefined }
        }
    }

    it("lists only the series' own chapters (the {slug} token excludes a sidebar of other titles)", async () => {
        const draft = draftProfileFromChapterPage(chapterSignals())!
        const parsed = parseProfile(draft.profile)
        if (!parsed.ok) throw new Error(parsed.error)
        const adapter = createAdapterFromProfile(parsed.profile)
        const manga = await adapter.resolveManga({ url: new URL(draft.seriesUrl) }, context())
        const chapters = await adapter.listChapters({ manga }, context())
        expect(chapters.map(c => c.sortKey)).toEqual([1, 2])
        expect(chapters[1]!.url).toBe("https://reader.example/manga/demo-title/chapter-2/")
    })

    it("probeSource verifies a search-less draft when given its series url", async () => {
        const draft = draftProfileFromChapterPage(chapterSignals())!
        const parsed = parseProfile(draft.profile)
        if (!parsed.ok) throw new Error(parsed.error)
        const report = await probeSource(parsed.profile, context(), { seriesUrl: draft.seriesUrl })
        expect(report.ok).toBe(true)
        expect(report.stages.map(s => s.stage)).toEqual(["series", "chapters"])
    })

    it("probeSource fails a draft whose series page does not exist", async () => {
        const draft = draftProfileFromChapterPage(chapterSignals())!
        const parsed = parseProfile(draft.profile)
        if (!parsed.ok) throw new Error(parsed.error)
        const report = await probeSource(parsed.profile, context(), {
            seriesUrl: "https://reader.example/manga/missing"
        })
        expect(report.ok).toBe(false)
    })
})

describe("draftProfileFromChapterPage hardening", () => {
    it("never runs the link-based list guess on a hostile 20KB href", () => {
        const started = cpuMs()
        const draft = draftProfileFromChapterPage({
            url: "https://reader.example/manga/demo-title/chapter-2",
            links: [{ href: `/manga/demo-title/chapter-${"7".repeat(20_000)}`, text: "x" }],
            images: []
        })
        expect(cpuMs() - started).toBeLessThan(500)
        expect(draft).toBeDefined()
        expect((draft!.profile["list"] as { itemPattern: string }).itemPattern).toContain("{slug}")
    })

    it("treats $ replacement tokens in the slug literally", () => {
        const draft = draftProfileFromChapterPage({
            url: "https://reader.example/manga/a$&b/chapter-2",
            links: [{ href: "/manga/a$&b/chapter-1", text: "Prev" }],
            images: []
        })
        expect(draft).toBeDefined()
        expect(draft!.seriesUrl).toContain("/manga/a$&b")
        expect(draft!.matchOk).toBe(true)
    })
})
