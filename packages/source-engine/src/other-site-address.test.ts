import { createBoundedRequestClient, type FetchFunction, type SourceContext, type SourceManga } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { parseProfile, type SiteProfile } from "./profile-schema"

const BARE = "https://reader.example"
const WWW = "https://www.reader.example"
const PATH = "/manga/demo-title"

function site(origin: string, origins: string[], extra: object = {}): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: "reader.example",
        name: "Example Reader",
        engine: "generic",
        origin,
        domains: origins.map(own => new URL(own).hostname),
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: origins.map(own => `${own}/*`),
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-(\\d+)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' },
        ...extra
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

const FROM_LINKS = {
    list: undefined,
    numberSource: "text",
    match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/[^/]+/chapter-\\d+/?$" }
}

const titleAt = (url: string): SourceManga => ({
    manga: {
        id: "reader.example:manga:demo-title",
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1
    },
    sourceId: "reader.example",
    sourceMangaId: "demo-title",
    url
})

const PAGE = `<title>Demo Title</title><meta property="og:image" content="/covers/1.jpg">
<a href="${PATH}/chapter-2">Chapter 2</a><a href="${PATH}/chapter-1">Chapter 1</a>`

function contextFor(profile: SiteProfile, sentTo = (url: string) => url) {
    const requested: string[] = []
    const fetch: FetchFunction = async url => {
        requested.push(url)
        return { ok: true, status: 200, url: sentTo(url), text: async () => PAGE }
    }
    const context: SourceContext = {
        request: createBoundedRequestClient({
            fetch,
            allowedOrigins: profile.origins,
            requirePublicHttps: true,
            maxRequests: 20,
            maxResponseBytes: 1_000_000,
            timeoutMs: 1000
        }),
        now: () => 1,
        logger: { debug: () => undefined, warn: () => undefined }
    }
    return { requested, context }
}

const OTHER: [string, SiteProfile, string, string][] = [
    ["a site added with www, a title without", site(WWW, [WWW]), BARE, WWW],
    ["a site added without www, a title with", site(BARE, [BARE]), WWW, BARE]
]

describe("a title stored on the other address of its site", () => {
    it.each(OTHER)("%s: its list, cover and tab page are the site's own", async (_name, profile, stored, own) => {
        const adapter = createAdapterFromProfile(profile)
        const { requested, context } = contextFor(profile)
        const listed = await adapter.listChapters({ manga: titleAt(stored + PATH) }, context)
        expect(listed.map(chapter => chapter.url)).toEqual([`${own}${PATH}/chapter-2`, `${own}${PATH}/chapter-1`])
        const url = new URL(stored + PATH)
        expect(await adapter.resolveCover!({ url }, context)).toBe(`${own}/covers/1.jpg`)
        expect(adapter.chapterListRenderUrl!("demo-title", stored + PATH)).toBe(own + PATH)
        expect(new Set(requested)).toEqual(new Set([own + PATH]))
    })

    it.each(OTHER)("%s: links written from the series page keep the site's own", async (_name, { origin }, stored) => {
        const profile = site(origin, [origin], FROM_LINKS)
        const adapter = createAdapterFromProfile(profile)
        const { requested, context } = contextFor(profile)
        const input = { manga: titleAt(stored + PATH) }
        const urls = [`${origin}${PATH}/chapter-2`, `${origin}${PATH}/chapter-1`]
        expect((await adapter.listChapters(input, context)).map(chapter => chapter.url)).toEqual(urls)
        expect(adapter.listChaptersFromHtml!(input, PAGE).map(chapter => chapter.url)).toEqual(urls)
        expect(requested).toEqual([origin + PATH])
    })

    it.each([BARE, WWW])("a site added with both addresses is asked at the stored one, %s", async stored => {
        const profile = site(BARE, [BARE, WWW])
        const { requested, context } = contextFor(profile)
        await createAdapterFromProfile(profile).listChapters({ manga: titleAt(stored + PATH) }, context)
        expect(requested).toEqual([stored + PATH])
    })

    it.each([
        ["a host under the site", "https://read.reader.example"],
        ["www of a host under the site", "https://www.read.reader.example"],
        ["a second www", "https://www.www.reader.example"],
        ["another site", "https://elsewhere.example"],
        ["another port", "https://reader.example:8443"],
        ["a plain http address", "http://reader.example"]
    ])("%s is still refused, with no request made", async (_name, stored) => {
        const profile = site(WWW, [WWW])
        const adapter = createAdapterFromProfile(profile)
        const { requested, context } = contextFor(profile)
        const url = new URL(stored + PATH)
        await expect(adapter.listChapters({ manga: titleAt(url.href) }, context)).rejects.toThrow("is not allowed")
        await expect(adapter.resolveCover!({ url }, context)).rejects.toThrow("is not allowed")
        expect(requested).toEqual([])
    })

    it("an answer the site sent on to its other address is still refused", async () => {
        const profile = site(WWW, [WWW])
        const { context } = contextFor(profile, url => url.replace(WWW, BARE))
        const listed = createAdapterFromProfile(profile).listChapters({ manga: titleAt(BARE + PATH) }, context)
        await expect(listed).rejects.toThrow("redirected to a disallowed origin")
    })
})
