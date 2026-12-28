import type { ListChaptersInput } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { addressNumberText } from "./address-number"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { deriveChapterShape, draftProfileFromChapterPage } from "./draft"
import { parseProfile, type SiteProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"

// The number patterns stored by 0.35.3, whose words after the number are always fixed.
const OLD_NUMBER = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"

function profileFrom(path: string): SiteProfile {
    const draft = draftProfileFromChapterPage({ url: `${ORIGIN}${path}`, links: [], images: [] })
    const parsed = parseProfile(draft?.profile)
    if (!parsed.ok) throw new Error(`no profile from ${path}`)
    return parsed.profile
}

// The same site as 0.35.3 stored it.
function storedProfile(path: string, chapter: string): SiteProfile {
    const profile = profileFrom(path)
    const parsed = parseProfile({ ...profile, match: { ...profile.match, chapter } })
    if (!parsed.ok) throw new Error("a stored profile no longer parses")
    return parsed.profile
}

const visitNumber = (profile: SiteProfile, path: string) =>
    createAdapterFromProfile(profile).chapterNumberOf?.(new URL(`${ORIGIN}${path}`))

describe("the number of a chapter address that may carry a title", () => {
    const read = (ending: string) =>
        addressNumberText(
            deriveChapterShape("/manga/demo-title/chapter-12-the-big-fight")!.chapterMatch,
            `/manga/demo-title/chapter-${ending}`
        )

    it.each([
        ["14-2-years-later", "14"],
        ["15-100-days-left", "15"],
        ["9-10-minutes", "9"],
        ["12-5-the-title", "12"],
        ["12-2nd-year", "12"],
        ["12-5-enemies", "12"],
        ["12-5-rawhide", "12"],
        ["12-5-extraordinary", "12"],
        ["12-5-special-agents", "12"],
        ["9-10-raw-eggs", "9"],
        ["12-5-hdr", "12"],
        ["12-2024-01-05", "12"],
        ["12-105", "12"]
    ])("a title that starts with a number is not a decimal: %s is %s", (ending, number) => {
        expect(read(ending)).toBe(number)
    })

    it.each([
        ["12-5", "12.5"],
        ["12.5", "12.5"],
        ["12_5", "12.5"],
        ["12-05", "12.05"],
        ["12-5.html", "12.5"],
        ["12.5-the-title", "12.5"],
        ["12-5-2024-01-05", "12.5"],
        ["12-5-eng-li", "12.5"],
        ["12-5-en", "12.5"],
        ["12-5-raw", "12.5"],
        ["12-5-RAW", "12.5"],
        ["12-5-Raw", "12.5"],
        ["12-5-hq", "12.5"],
        ["12-5-v2", "12.5"],
        ["12-5-uncensored", "12.5"],
        ["12-5-full-color", "12.5"],
        ["12-5-end", "12.5"],
        ["12-5-extra", "12.5"],
        ["12-5-extra-2", "12.5"],
        ["12-5-special-episode", "12.5"],
        ["12-5-omake", "12.5"],
        ["12-5-side-story", "12.5"],
        ["12-5-epilogue", "12.5"],
        ["12-5-english", "12.5"],
        ["12-5-bahasa-indonesia", "12.5"],
        ["12-5-sub-indo", "12.5"],
        ["12-5-espa%C3%B1ol", "12.5"],
        ["12-5-pt-br", "12.5"],
        ["12_5_extra_raw_v2.html", "12.5"],
        ["12-5-extra-english-2024-01-05", "12.5"]
    ])("a real decimal stays one: %s is %s", (ending, number) => {
        expect(read(ending)).toBe(number)
    })
})

describe("the number of a flat chapter address whose own title starts with a number", () => {
    it("reads the whole number and still matches the same words after another one", () => {
        const shape = deriveChapterShape("/demo-title-chapter-14-2-years-later")!
        const read = (path: string) => addressNumberText(shape.chapterMatch, path)
        expect(read("/demo-title-chapter-14-2-years-later")).toBe("14")
        expect(read("/demo-title-chapter-15-3-years-later")).toBe("15")
        expect(read("/demo-title-chapter-16-years-later")).toBe("16")
    })
})

describe("a fixed ending the site puts after every number", () => {
    it.each(["12", "12-5"])("leaves a dash decimal a decimal when the site was added from chapter %s", from => {
        const at = (number: string) => `/reader/en/demo-title-chapter-${number}-bahasa-indonesia`
        const profile = profileFrom(at(from))
        expect(visitNumber(profile, at("12-5"))).toBe(12.5)
        expect(visitNumber(profile, at("12"))).toBe(12)
    })

    it.each(["14", "14-2"])("leaves a title a title when the site was added from chapter %s", from => {
        const at = (number: string) => `/demo-title-chapter-${number}-years-later`
        expect(visitNumber(profileFrom(at(from)), at("14-2"))).toBe(14)
    })

    it("keeps a first-page marker after a decimal", () => {
        const at = (number: string) => `/manga/demo-title/chapter-${number}-page-1`
        expect(visitNumber(profileFrom(at("12")), at("12-5"))).toBe(12.5)
    })

    it("is not read into the number when the pattern itself names a second number", () => {
        expect(addressNumberText("^/([^/]+)/chapter-(\\d+)-\\d+/?$", "/demo/chapter-2-5")).toBe("2")
    })
})

describe("a pattern whose second group is not a plain number", () => {
    it("returns an id as it stands", () => {
        const id = "5e8a1b2c-9d0f-4a6b-8c7d-0123456789ab"
        expect(addressNumberText("^/series/([^/]+)/reader/([0-9a-f-]+)/?$", `/series/demo/reader/${id}`)).toBe(id)
    })
})

describe("a profile stored by 0.35.3", () => {
    it.each([
        ["", "12", 12],
        ["", "12-5", 12.5],
        ["", "12.5", 12.5],
        ["-hq", "12-hq", 12],
        ["-hq", "12-5-hq", 12.5],
        ["-eng-li", "12_5-eng-li", 12.5]
    ])("still recognises and numbers a site ending in '%s': %s", (post, ending, number) => {
        const profile = storedProfile(
            "/manga/demo-title/chapter-12",
            `^/manga/([^/]+)/chapter-(${OLD_NUMBER})${post}/?$`
        )
        const url = new URL(`${ORIGIN}/manga/demo-title/chapter-${ending}`)
        expect(createAdapterFromProfile(profile).match(url)).toBe("chapter")
        expect(visitNumber(profile, url.pathname)).toBe(number)
    })
})

describe("words the pattern itself names after the number", () => {
    const pattern = (post: string) => `^/manga/([^/]+)/chapter-(${OLD_NUMBER})${post}/?$`

    it.each(
        ["-vf", "-online", "-read-online", "-manga", "-free", "-team-nobody", "-vf\\.html", "_vf"].flatMap(post =>
            [
                ["12", "12"],
                ["12-5", "12.5"],
                ["12_5", "12.5"],
                ["12.5", "12.5"],
                ["12-05", "12.05"],
                ["12-105", "12"],
                ["12-98765", "12"]
            ].map(([number, read]) => [post, number!, read!])
        )
    )("ending in %s: %s is %s", (post, number, read) => {
        const path = `/manga/demo-title/chapter-${number}${post.replaceAll("\\", "")}`
        expect(addressNumberText(pattern(post), path)).toBe(read)
    })

    it.each([
        ["14-2", "-years-later"],
        ["14-1", "-year-gap"],
        ["14-3", "-days-left"],
        ["14-24", "-hours"],
        ["14-1", "-v-1"]
    ])("that count or continue the second number keep it out: %s%s is 14", (number, post) => {
        expect(addressNumberText(pattern(post), `/manga/demo-title/chapter-${number}${post}`)).toBe("14")
    })

    it("say nothing when the pattern was drawn from this very address", () => {
        const path = "/demo-title-chapter-12-5-enemies"
        const { chapterMatch } = deriveChapterShape(path)!
        expect(addressNumberText(chapterMatch, path, true)).toBe("12")
    })
})

describe("a list and a visit", () => {
    const paths = ["14-2-years-later", "13-5", "12-5-the-title", "11-5.html", "10-2024-01-05"].map(
        ending => `/manga/demo-title/chapter-${ending}`
    )

    it("give each address one number", () => {
        const profile = profileFrom("/manga/demo-title/chapter-12-the-big-fight")
        const adapter = createAdapterFromProfile(profile)
        const html = paths.map(path => `<a href="${path}">read</a>`).join("")
        const manga = { sourceMangaId: "demo-title", url: `${ORIGIN}/manga/demo-title`, manga: { id: "demo" } }
        const listed = adapter.listChaptersFromHtml!({ manga } as ListChaptersInput, html)
        const byPath = new Map(listed.map(chapter => [new URL(chapter.url).pathname, chapter.sortKey]))
        expect(paths.map(path => byPath.get(path))).toEqual([14, 13.5, 12, 11.5, 10])
        expect(paths.map(path => visitNumber(profile, path))).toEqual([14, 13.5, 12, 11.5, 10])
    })

    it.each([
        [
            ["12-2-the-title", "12", "11"],
            ["12", "11"]
        ],
        [
            ["12", "12-2-the-title", "11"],
            ["12", "11"]
        ],
        [
            ["12-5-the-title", "12", "11"],
            ["12-5-the-title", "12", "11"]
        ],
        [
            ["12-5-the-title", "11"],
            ["12-5-the-title", "11"]
        ],
        [
            ["12-5-extra", "12", "11"],
            ["12-5-extra", "12", "11"]
        ]
    ])("of %j the list keeps %j: the plain address is chapter 12", (endings, kept) => {
        const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
        const adapter = createAdapterFromProfile(profileFrom(at("1-the-start")))
        const html = endings.map(ending => `<a href="${at(ending)}">read</a>`).join("")
        const manga = { sourceMangaId: "demo-title", url: `${ORIGIN}/manga/demo-title`, manga: { id: "demo" } }
        const listed = adapter.listChaptersFromHtml!({ manga } as ListChaptersInput, html)
        expect(listed.map(chapter => new URL(chapter.url).pathname)).toEqual(kept.map(at))
    })
})
