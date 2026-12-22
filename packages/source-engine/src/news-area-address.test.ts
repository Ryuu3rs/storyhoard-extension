import { describe, expect, it } from "vitest"
import type { SourceContext } from "@amr/source-sdk"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { draftProfileFromChapterPage } from "./draft"
import { parseProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"

// A site that keeps its series at the root. `chapter` replaces the drafted pattern with one an earlier version stored.
function siteFrom(path: string, chapter?: string) {
    const draft = draftProfileFromChapterPage({ url: `${ORIGIN}${path}`, links: [], images: [] })
    const profile = draft!.profile as { match: Record<string, unknown> }
    const parsed = parseProfile(chapter ? { ...profile, match: { ...profile.match, chapter } } : profile)
    if (!parsed.ok) throw new Error(`no profile from ${path}`)
    return createAdapterFromProfile(parsed.profile)
}
const at = (path: string) => new URL(`${ORIGIN}${path}`)

const STORED_ROOT = "^/([^/]+)/chapter-([0-9]{1,6}(?:[._-][0-9]{1,6})?)/?$"

describe("a post in a non-reader area of a site whose series sit at the root", () => {
    it.each([
        ["/demo-title/chapter-12-the-gate", undefined, "/news/chapter-1100-release-date"],
        ["/demo-title/chapter-12-the-gate", undefined, "/News/chapter-1100-release-date"],
        ["/demo-title/demo-title-chapter-12-the-gate", undefined, "/blog/demo-title-chapter-30-delayed"],
        ["/en/demo-title/chapter-12-the-gate", undefined, "/en/forum/chapter-30-theories"],
        ["/demo-title/chapter-12", STORED_ROOT, "/news/chapter-1100"],
        ["/demo-title/chapter-12", STORED_ROOT, "/forum/chapter-1100/"]
    ])("added from %s (stored pattern %s): %s is no chapter", async (from, stored, post) => {
        const site = siteFrom(from, stored)
        const url = at(post)
        expect(site.match(url)).toBe("none")
        expect(site.parseMangaUrl?.(url) ?? null).toBeNull()
        expect(site.chapterNumberOf?.(url)).toBeUndefined()
        const getText = () => Promise.reject(new Error("the page was fetched"))
        await expect(
            site.resolveChapter({ url }, { request: { getText } } as unknown as SourceContext)
        ).rejects.toMatchObject({ code: "unsupported-url" })
    })
})

describe("a real series with such a word in its name", () => {
    it.each([
        ["/demo-title/chapter-12-the-gate", "/good-news/chapter-3-the-letter"],
        ["/demo-title/chapter-12-the-gate", "/news-from-the-front/chapter-3-the-letter"],
        ["/demo-title/chapter-12-the-gate", "/newsroom/chapter-3-the-letter"],
        ["/demo-title-chapter-12", "/news-chapter-3"],
        ["/manga/demo-title/chapter-12", "/manga/watch/chapter-3"],
        ["/manga/demo-title/chapter-12-the-gate", "/manga/news/chapter-3-the-letter"]
    ])("added from %s: %s is still a chapter", (from, path) => {
        const site = siteFrom(from)
        expect(site.match(at(path))).toBe("chapter")
        expect(site.chapterNumberOf?.(at(path))).toBe(3)
    })
})
