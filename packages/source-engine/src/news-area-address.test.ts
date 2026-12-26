import { describe, expect, it } from "vitest"
import { isNonReaderSeries } from "./draft"

describe("whether a series would be a non-reader area of the site", () => {
    it.each([
        ["news", "/news/chapter-1100-release-date"],
        ["News", "/News/chapter-1100"],
        ["blog", "/blog/demo-title-chapter-30-delayed"],
        ["forum", "/en/forum/chapter-30-theories"],
        ["news", "/pt-br/news/chapter-1100"],
        ["news", "/english/news/chapter-1100"],
        ["blog", "/Portuguese/blog/chapter-30-delayed"],
        ["forums", "/forums/chapter-30"],
        ["help", "/help/chapter-3-will-not-load"],
        ["video", "/en/video/episode-3-trailer"]
    ])("%s at %s is one: nothing, or only a language, sits in front of it", (slug, path) => {
        expect(isNonReaderSeries(slug, path)).toBe(true)
    })

    it.each([
        ["help", "/stories/help/chapter-3"],
        ["album", "/komik/album/chapter-3"],
        ["lesson", "/book/lesson/chapter-3"],
        ["watch", "/projects/watch/chapter-3"],
        ["watch", "/manga/watch/chapter-3"],
        ["help", "/en/stories/help/chapter-3"],
        ["help", "/help/chapter-3"],
        ["Album", "/Album/Chapter-3.5/2"],
        ["watch", "/en/watch/chapter/3"],
        ["lesson", "/lesson/volume-2/3.html"],
        ["good-news", "/good-news/chapter-3-the-letter"],
        ["news-from-the-front", "/news-from-the-front/chapter-3"],
        ["news", "/news-chapter-3"]
    ])("%s at %s is a series", (slug, path) => {
        expect(isNonReaderSeries(slug, path)).toBe(false)
    })
})
