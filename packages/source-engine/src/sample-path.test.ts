import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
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

describe("a sample path for a pattern with a huge counted repeat", () => {
    it("gives nothing, and quickly", () => {
        const t = cpuMs()
        expect(samplePathOf("^/manga/([^/]{40000000})/?$", "demo-title")).toBeUndefined()
        expect(cpuMs() - t).toBeLessThan(200)
    })

    it.each([
        ["^/([^/]+)/?$", "demo-title"],
        ["^/manga/([^/]+)/?$", "a"],
        ["^/(?:manga|comic)/([^/]+)(?:/)?$", "title-2"],
        ["^/series/(\\d+)/([^/]+)/?$", "demo"],
        ["^/title/([0-9]+)(?:-[^/]*)?/?$", "12345"]
    ])("only gives a path %s matches", (pattern, slug) => {
        const sample = samplePathOf(pattern, slug)
        expect(sample === undefined || new RegExp(pattern).test(sample)).toBe(true)
    })
})

describe("a sample path past an optional part that cannot be built", () => {
    it.each(["^/manga/(?:[a-z]{3000})?([^/]+)/?$", "^/manga/([^/]+)(?:/x{2049})?/?$"])(
        "leaves the optional part out of %s",
        pattern => {
            expect(samplePathOf(pattern, "demo-title")).toBe("/manga/demo-title")
        }
    )
})
