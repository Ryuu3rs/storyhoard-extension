import { describe, expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { draftProfileFromChapterPage } from "./draft"
import { parseProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"

function listOf(slug: string, html: string): string[] {
    const url = `${ORIGIN}/manga/demo/chapter-1-the-start`
    const parsed = parseProfile(draftProfileFromChapterPage({ url, links: [], images: [] })!.profile)
    if (!parsed.ok) throw new Error(parsed.error)
    const source = createAdapterFromProfile(parsed.profile)
    const manga = source.parseMangaUrl!(new URL(`${ORIGIN}/manga/${slug}`))!
    const input = { manga: { sourceMangaId: slug, url: manga.mangaUrl, manga: { id: "x" } } } as never
    return source.listChaptersFromHtml!(input, html).map(chapter => chapter.url.slice(ORIGIN.length))
}

describe("an apostrophe in the address of a listed chapter", () => {
    const address = "/manga/demo/chapter-13-the-hero's-tale"

    it.each([
        ["as it is", `<a href="${address}">13</a>`],
        ["as a decimal entity", `<a href="${address.replace("'", "&#039;")}">13</a>`],
        ["as a hexadecimal entity", `<a href="${address.replace("'", "&#x27;")}">13</a>`],
        ["as a named entity", `<a href="${address.replace("'", "&apos;")}">13</a>`]
    ])("is kept when it is written %s", (_, html) => {
        expect(listOf("demo", html)).toEqual([address])
    })

    it("leaves an address in single quotes, and one the site encodes, as they are", () => {
        expect(listOf("demo", "<a href='/manga/demo/chapter-2-home'>2</a>")).toEqual(["/manga/demo/chapter-2-home"])
        const encoded = "/manga/demo/chapter-2-the-hero%27s-tale"
        expect(listOf("demo", `<a href="${encoded}">2</a>`)).toEqual([encoded])
    })

    it.each(["hero's-tale", "hero%27s-tale"])("is no other series when it is in the name (%s)", slug => {
        const links = ["hero's-tale", "hero&#39;s-tale"].map(
            (name, i) => `<a href="/manga/${name}/chapter-${i + 1}">${i + 1}</a>`
        )
        expect(listOf(slug, links.join(""))).toHaveLength(2)
    })
})
