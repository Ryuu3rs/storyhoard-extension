import type { ListChaptersInput } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { deriveChapterShape, draftProfileFromChapterPage } from "./draft"
import { parseProfile } from "./profile-schema"

const shape = deriveChapterShape("/manga/demo/demo-chapter-4-the-fight")!
const flat = deriveChapterShape("/demo-chapter-4-the-fight")!

// The quickest of a few runs, so other work on the machine does not count.
function quickest(run: () => void): number {
    const times = Array.from({ length: 5 }, () => {
        const start = performance.now()
        for (let i = 0; i < 3; i++) run()
        return performance.now() - start
    })
    return Math.min(...times)
}

// Eight times the input takes about 8 times as long when the cost grows in step with it, and about 64 times when it
// grows with the square.
const GROWTH = 8
const IN_STEP = 24

const HOSTILE = [
    ["a repeated chapter word", "-chapter-1"],
    ["one that runs into a letter", "-chapter-1x"],
    ["one with a decimal", "-chapter-1-2"],
    ["one with a dot", "-chapter-1."],
    ["one with a page word", "-chapter-1-page"],
    ["one that alternates with a dot", "-chapter-1-chapter-1."]
] as const

const SITES = [
    ["in the folder of its series", shape, "/manga/demo/x"],
    ["without one", flat, "/demo"]
] as const

describe.each(
    HOSTILE.flatMap(([name, unit]) => SITES.map(([where, shape, start]) => [name, where, unit, shape, start] as const))
)("an address made of %s, %s", (_name, _where, unit, shape, start) => {
    const path = (repeats: number) => `${start}${unit.repeat(repeats)}/x`

    it("costs time in step with its length to match", () => {
        const pattern = new RegExp(shape.chapterMatch)
        const cost = (repeats: number) => {
            const address = path(repeats)
            return quickest(() => void pattern.test(address))
        }
        cost(300)
        expect(cost(300 * GROWTH) / cost(300)).toBeLessThan(IN_STEP)
    })

    it("costs time in step with its length to list", () => {
        // The limit on the length of a listed link is taken off, so the growth shows.
        const item = shape.itemPattern.replace("{slug}", "demo").replace(/\(\?=\[\^"'<>\]\{0,\d+\}\["'\]\)/, "")
        expect(item).not.toBe(shape.itemPattern.replace("{slug}", "demo"))
        const pattern = new RegExp(item, "g")
        const cost = (repeats: number) => {
            const html = `<a href="${path(repeats)}">x</a>`
            return quickest(() => void [...html.matchAll(pattern)])
        }
        cost(300)
        expect(cost(300 * GROWTH) / cost(300)).toBeLessThan(IN_STEP)
    })
})

const TEXTS = ["<", "< ", " ", "<style>", "1,", "<b>x</b>"]
it.each(TEXTS)("the words of a link made of %j cost time in step with their length to read", unit => {
    const draft = draftProfileFromChapterPage({
        url: "https://reader.example/manga/demo/demo-chapter-4-the-fight",
        links: [],
        images: []
    })
    const parsed = parseProfile(draft?.profile)
    if (!parsed.ok) throw new Error("no profile")
    const site = createAdapterFromProfile(parsed.profile, label => void label.length)
    const url = "https://reader.example/manga/demo"
    const manga = { sourceMangaId: "demo", url, manga: { id: "demo" } }
    const cost = (length: number) => {
        const words = unit.repeat(length / unit.length)
        const links = Array.from({ length: 50 }, (_, i) => `<a href="/manga/demo/demo-chapter-${i}-5-x">${words}</a>`)
        return quickest(() => void site.listChaptersFromHtml!({ manga } as ListChaptersInput, links.join("")))
    }
    cost(200)
    expect(cost(200 * GROWTH) / cost(200)).toBeLessThan(IN_STEP)
})

describe("the last chapter word of an address", () => {
    const read = (segment: string) => new RegExp(shape.chapterMatch).exec(`/manga/demo/${segment}`)?.[2]

    it.each([
        ["demo-chapter-12-the-gate", "12"],
        ["chapter-1-club-chapter-12-the-gate", "12"],
        ["demo-chapter-12-chapter-13th", "12"],
        ["demo-chapter-12-chapter-3.html", "12"]
    ])("%s is chapter %s", (segment, number) => {
        expect(read(segment)).toBe(number)
    })

    it("a long percent-encoded name is still a chapter of its series", () => {
        const slug = "%E7%81%AF%E5%8F%B0".repeat(40)
        const draft = draftProfileFromChapterPage({
            url: "https://reader.example/manga/demo/demo-chapter-4-the-fight",
            links: [],
            images: []
        })
        const parsed = parseProfile(draft?.profile)
        if (!parsed.ok) throw new Error("no profile")
        const site = createAdapterFromProfile(parsed.profile)
        const path = `/manga/${slug}/${slug}-chapter-12-${"%E7%81%AF".repeat(40)}`
        const url = new URL(`https://reader.example${path}`)
        expect(site.match(url)).toBe("chapter")
        expect(site.chapterNumberOf?.(url)).toBe(12)
        const manga = { sourceMangaId: slug, url: `https://reader.example/manga/${slug}`, manga: { id: "demo" } }
        const listed = site.listChaptersFromHtml!({ manga } as ListChaptersInput, `<a href="${path}">x</a>`)
        expect(listed.map(chapter => chapter.sortKey)).toEqual([12])
    })
})
