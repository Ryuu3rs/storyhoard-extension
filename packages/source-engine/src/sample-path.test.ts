import { describe, expect, it } from "vitest"
import { samplePathOf } from "./sample-path"

describe("a sample path built from an address pattern", () => {
    it.each([
        ["^/manga/([^/]+)/?$", "demo-title", "/manga/demo-title"],
        ["^/manga/([a-z0-9-]+)/?$", "series-2", "/manga/series-2"],
        ["^/series/[0-9]{1,12}/([^/]+)/?$", "demo-title", "/series/1/demo-title"],
        [
            "^/series/([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26})(?:/[^/]*)?/?$",
            "demo-title",
            "/series/aaaaaaaaaaaaaaaaaaaaaaaaaa"
        ],
        ["^/(?:manga|comic)/(?<slug>[^/]+)$", "x9", "/manga/x9"],
        ["^/title/((?!list)[^/]+)\\.html$", "12345", "/title/12345.html"]
    ])("reads %s with %s as %s", (pattern, fill, sample) => {
        expect(samplePathOf(pattern, fill)).toBe(sample)
    })

    it("gives nothing it cannot prove the pattern matches", () => {
        expect(samplePathOf("^/manga/(?=x)([^/]+)$", "demo-title")).toBeUndefined()
        expect(samplePathOf("^/manga/(", "demo-title")).toBeUndefined()
    })
})
