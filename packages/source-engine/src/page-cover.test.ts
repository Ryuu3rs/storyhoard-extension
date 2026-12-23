import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { ogImageFrom } from "./page-cover"

const COVER = "https://reader.example/covers/a.jpg"

describe("ogImageFrom", () => {
    it.each([
        ["property first", `<meta property="og:image" content="${COVER}">`],
        ["content first", `<meta content="${COVER}" property="og:image"/>`],
        ["single quotes", `<meta property='og:image' content='${COVER}' />`],
        ["mixed quotes", `<meta property='og:image' content="${COVER}">`],
        ["no quotes", `<meta property=og:image content=${COVER}>`],
        ["name in place of property", `<meta name="og:image" content="${COVER}">`],
        ["other attributes around", `<meta data-x itemprop="image" property="og:image" id='i' content="${COVER}" y>`],
        ["upper case", `<META PROPERTY="OG:Image" CONTENT="${COVER}">`],
        ["line breaks and spaces", `<meta\n  property = "og:image"\n  content = " ${COVER} "\n>`],
        ["a > inside a value", `<meta data-a=">" property="og:image" content="${COVER}">`],
        [
            "an empty one before it",
            `<meta property="og:image" content=""><meta property="og:image" content="${COVER}">`
        ],
        [
            "a broken tag before it",
            `<meta property="og:image" content="x<p><meta property="og:image" content="${COVER}">`
        ]
    ])("reads the tag with %s", (_name, html) => {
        expect(ogImageFrom(`<head><meta charset="utf-8"><title>T</title>${html}</head>`)).toBe(COVER)
    })

    it("keeps quotes of the other kind", () => {
        expect(ogImageFrom(`<meta property="og:image" content="/covers/keeper's-oath.jpg">`)).toBe(
            "/covers/keeper's-oath.jpg"
        )
        expect(ogImageFrom(`<meta property='og:image' content='/covers/"a".jpg'>`)).toBe('/covers/"a".jpg')
    })

    it.each([
        ["a comment with another", `<!-- <meta property="og:image" content="/old.jpg"> -->`],
        ["a comment over several lines", `<!--\n<meta property="og:image" content="/old.jpg">\n-->`],
        ["empty comments", `<!----><!-->`]
    ])("reads the tag after %s", (_name, comment) => {
        expect(ogImageFrom(`${comment}<meta property="og:image" content="${COVER}">`)).toBe(COVER)
    })

    it.each([
        ["a tag in a comment that never ends", `<!-- <meta property="og:image" content="${COVER}">`],
        ["og:image:width", `<meta property="og:image:width" content="1200">`],
        ["twitter:image", `<meta name="twitter:image" content="${COVER}">`],
        ["an attribute that only ends in content", `<meta property="og:image" data-content="${COVER}">`],
        ["a value that looks like a tag", `<meta name="description" content='property="og:image" content="${COVER}"'>`],
        ["another element", `<metadata property="og:image" content="${COVER}">`],
        ["a tag that never ends", `<meta property="og:image" content="${COVER}"`],
        ["a tag over the length limit", `<meta data-x="${"a".repeat(5000)}" property="og:image" content="${COVER}">`]
    ])("does not read %s", (_name, html) => {
        expect(ogImageFrom(html)).toBeUndefined()
    })

    it.each([
        ["unclosed tags", `<meta property="og:image" `],
        ["open quotes", `<meta property="og:image" content="`],
        ["bare attributes", `<meta ${"a ".repeat(2000)}`],
        ["spaces", `<meta ${" ".repeat(4000)}`],
        ["equals signs", `<meta a${"=".repeat(4000)}`],
        ["tag openings", `<meta `],
        ["slashes", `<meta/`],
        ["comments", `<!---->`],
        ["comment openings", `<!--`]
    ])("takes little time on a page full of %s", (_name, part) => {
        const html = part.repeat(Math.ceil(3_000_000 / part.length))
        const start = cpuMs()
        expect(ogImageFrom(html)).toBeUndefined()
        expect(cpuMs() - start).toBeLessThan(1000)
    })
})
