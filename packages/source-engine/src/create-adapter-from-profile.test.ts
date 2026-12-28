import { createBoundedRequestClient, type FetchFunction, type SourceContext } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { parseProfile, type SiteProfile } from "./profile-schema"

const ORIGIN = "https://example-scans.test"
const SLUG = "demo-title"

// A declarative profile for a fictional static-HTML site. No code, no token recipes - just
// regexes and templates. This is what a user would import.
const rawProfile = {
    profileFormat: 1,
    id: "example-scans",
    name: "Example Scans",
    engine: "generic",
    origin: "https://example-scans.test",
    domains: ["example-scans.test"],
    languages: ["en"],
    capabilities: ["pages", "chapters"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: ["https://example-scans.test/*"],
    match: {
        manga: "^/manga/([a-z0-9-]+)/?$",
        chapter: "^/manga/([a-z0-9-]+)/ch-([0-9.]+)/?$"
    },
    series: {
        urlTemplate: "/manga/{slug}",
        titlePattern: '<meta property="og:title" content="(?<title>[^"]+)"',
        coverPattern: '<meta property="og:image" content="(?<cover>[^"]+)"'
    },
    list: {
        itemPattern:
            '<a href="(?<chapterUrl>/manga/[a-z0-9-]+/ch-(?<chapterNumber>[0-9.]+))">(?<chapterTitle>[^<]*)</a>'
    },
    pages: {
        imagePatterns: ['<img class="page" src="(?<url>[^"]+)"'],
        exclude: "/ads/"
    },
    search: {
        urlTemplate: "/search?q={query}",
        itemPattern: '<a class="result" href="(?<url>[^"]+)">(?<title>[^<]+)</a>'
    }
}

const seriesHtml = `<!doctype html><html><head>
<meta property="og:title" content="Demo Title" />
<meta property="og:image" content="https://example-scans.test/covers/demo.jpg" />
</head><body>
<a href="/manga/demo-title/ch-1">First</a>
<a href="/manga/demo-title/ch-2">Second</a>
</body></html>`

const chapterHtml = `<html><body>
<img class="page" src="https://cdn.example-scans.test/ch/1/001.webp" />
<img class="page" src="https://cdn.example-scans.test/ch/1/002.webp" />
<img class="page" src="https://cdn.example-scans.test/ads/promo.webp" />
</body></html>`

const searchHtml = `<html><body>
<a class="result" href="/manga/demo-title">Demo Title</a>
</body></html>`

function createContext(fixtures: Readonly<Record<string, string>>): SourceContext {
    const fetch: FetchFunction = async url => {
        const key = new URL(url).pathname + new URL(url).search
        const body = fixtures[key] ?? fixtures[new URL(url).pathname]
        return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? "" }
    }
    return {
        request: createBoundedRequestClient({
            fetch,
            allowedOrigins: [ORIGIN],
            maxRequests: 20,
            maxResponseBytes: 1_000_000,
            timeoutMs: 1000
        }),
        now: () => 1_700_000_000_000,
        logger: { debug: () => undefined, warn: () => undefined }
    }
}

const fixtures = {
    [`/manga/${SLUG}`]: seriesHtml,
    [`/manga/${SLUG}/ch-1`]: chapterHtml,
    "/search?q=demo": searchHtml
}

function profile(): SiteProfile {
    const parsed = parseProfile(rawProfile)
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

describe("format 2 (on-site: chapter-list fetch, no image extraction)", () => {
    function v2Profile(): SiteProfile {
        const { pages: _pages, ...rest } = rawProfile
        const parsed = parseProfile({
            ...rest,
            profileFormat: 2,
            numberingKind: "chapter",
            capabilities: ["chapters", "manga"]
        })
        if (!parsed.ok) throw new Error(parsed.error)
        return parsed.profile
    }

    it("still fetches and parses the chapter list (background update-checks keep working)", async () => {
        const a = createAdapterFromProfile(v2Profile())
        const ctx = createContext(fixtures)
        const manga = await a.resolveManga({ url: new URL(`${ORIGIN}/manga/${SLUG}`) }, ctx)
        const chapters = await a.listChapters({ manga }, ctx)
        expect(chapters.map(c => c.sortKey)).toEqual([1, 2])
    })

    it("resolveChapter is inert - returns the chapter with no pages, never fetches images", async () => {
        const a = createAdapterFromProfile(v2Profile())
        const resolved = await a.resolveChapter(
            { url: new URL(`${ORIGIN}/manga/${SLUG}/ch-1`) },
            createContext(fixtures)
        )
        expect(resolved.pages).toEqual([])
        expect(resolved.chapter.sourceChapterId).toBe("1")
    })
})

describe("createAdapterFromProfile", () => {
    it("matches manga and chapter URLs from the profile patterns", () => {
        const a = createAdapterFromProfile(profile())
        expect(a.match(new URL(`${ORIGIN}/manga/${SLUG}`))).toBe("manga")
        expect(a.match(new URL(`${ORIGIN}/manga/${SLUG}/ch-1`))).toBe("chapter")
        expect(a.match(new URL(`${ORIGIN}/browse`))).toBe("none")
        expect(a.match(new URL("https://other.test/manga/x"))).toBe("none")
    })

    it("resolves a series title and cover", async () => {
        const res = await createAdapterFromProfile(profile()).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext(fixtures)
        )
        expect(res.manga.title).toBe("Demo Title")
        expect(res.manga.coverUrl).toBe("https://example-scans.test/covers/demo.jpg")
        expect(res.sourceMangaId).toBe(SLUG)
    })

    it("lists chapters via the item pattern", async () => {
        const manga = await createAdapterFromProfile(profile()).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext(fixtures)
        )
        const chapters = await createAdapterFromProfile(profile()).listChapters({ manga }, createContext(fixtures))
        expect(chapters).toHaveLength(2)
        expect(chapters[0]).toMatchObject({ sourceChapterId: "1", sortKey: 1, title: "Ch.1 - First" })
        expect(chapters[1]).toMatchObject({ sourceChapterId: "2", sortKey: 2 })
    })

    it("resolves chapter pages and drops excluded urls", async () => {
        const res = await createAdapterFromProfile(profile()).resolveChapter(
            { url: new URL(`${ORIGIN}/manga/${SLUG}/ch-1`) },
            createContext(fixtures)
        )
        expect(res.pages).toHaveLength(2)
        expect(res.pages[0]!.url).toBe("https://cdn.example-scans.test/ch/1/001.webp")
        expect(res.pages.some(p => /\/ads\//.test(p.url))).toBe(false)
        expect(res.chapter.sourceChapterId).toBe("1")
    })

    it("searches and maps results", async () => {
        const results = await createAdapterFromProfile(profile()).search!("demo", createContext(fixtures))
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ sourceId: "example-scans", sourceMangaId: SLUG, title: "Demo Title" })
    })
})

describe("normalizeSourceMangaId", () => {
    it("names a series the same before and after the site changes the hash on its slug", () => {
        const normalize = createAdapterFromProfile(profile()).normalizeSourceMangaId!
        expect(normalize("night-walker-1a2b3c4d")).toBe(normalize("night-walker-9f8e7d6c"))
        expect(normalize("night-walker-1a2b3c4d")).toBe(normalize("night-walker"))
    })

    it("keeps different series and whole-id slugs apart", () => {
        const normalize = createAdapterFromProfile(profile()).normalizeSourceMangaId!
        expect(normalize("night-walker-1a2b3c4d")).not.toBe(normalize("night-walker-returns-1a2b3c4d"))
        expect(normalize("season-2")).toBe("season-2")
        expect(normalize("019c2921-c7b9-7d4e-a1b2-3c4d5e6f7a8b")).toBe("019c2921-c7b9-7d4e-a1b2-3c4d5e6f7a8b")
    })
})

describe("parseProfile (deny-by-default)", () => {
    it("accepts a valid profile", () => {
        expect(parseProfile(rawProfile).ok).toBe(true)
    })

    it("rejects an unknown field (strict schema)", () => {
        const res = parseProfile({ ...rawProfile, somethingExtra: true })
        expect(res.ok).toBe(false)
    })

    it("rejects a circumvention/token-recipe field - inexpressible by design", () => {
        const res = parseProfile({
            ...rawProfile,
            signatures: { algo: "md5", template: "{ts}secret", slice: 16 }
        })
        expect(res.ok).toBe(false)
    })

    it("rejects an invalid regular expression", () => {
        const res = parseProfile({ ...rawProfile, match: { manga: "([unclosed" } })
        expect(res.ok).toBe(false)
    })

    it("accepts format 2 (chapter-list fetch, no image extraction)", () => {
        expect(parseProfile({ ...rawProfile, profileFormat: 2 }).ok).toBe(true)
    })

    it("rejects an unknown format version", () => {
        expect(parseProfile({ ...rawProfile, profileFormat: 3 }).ok).toBe(false)
    })
})

describe("list pagination", () => {
    const base = "https://p.test"
    const pagFixtures: Record<string, string> = {
        "/series/x?page=1": '<a href="/read/3"></a><a href="/read/2"></a>',
        "/series/x?page=2": '<a href="/read/1"></a><a href="/read/2"></a>',
        "/series/x?page=3": "<html>no more</html>"
    }
    function pagContext(fixtures = pagFixtures): SourceContext {
        const fetch: FetchFunction = async url => {
            const key = new URL(url).pathname + new URL(url).search
            const body = fixtures[key]
            return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? "" }
        }
        return {
            request: createBoundedRequestClient({
                fetch,
                allowedOrigins: ["*://*.test/*"],
                maxRequests: 50,
                maxResponseBytes: 1_000_000,
                timeoutMs: 1000
            }),
            now: () => 0,
            logger: { debug: () => undefined, warn: () => undefined }
        }
    }
    function pagProfile(): SiteProfile {
        const parsed = parseProfile({
            profileFormat: 1,
            id: "p",
            name: "P",
            engine: "generic",
            origin: base,
            domains: ["p.test"],
            languages: ["en"],
            capabilities: ["chapters"],
            requestRateLimit: { requests: 5, intervalMs: 1000 },
            origins: ["*://*.test/*"],
            match: { manga: "^/series/([a-z]+)/?$", chapter: "^/read/([0-9]+)/?$" },
            series: { titlePattern: "x" },
            list: {
                itemPattern: '<a href="(?<chapterUrl>/read/(?<chapterNumber>[0-9]+))">',
                pagination: { param: "page", maxPages: 10 }
            }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        return parsed.profile
    }

    it("crawls pages until one is empty and dedups across pages", async () => {
        const manga = {
            manga: {
                id: "p:manga:x",
                title: "x",
                normalizedTitle: "x",
                authors: [],
                status: "unknown" as const,
                addedAt: 0,
                updatedAt: 0
            },
            sourceId: "p",
            sourceMangaId: "x",
            url: `${base}/series/x`
        }
        const chapters = await createAdapterFromProfile(pagProfile()).listChapters({ manga }, pagContext())
        // page1: 3,2  page2: 1 (2 deduped)  page3: empty -> stop. = 3 unique.
        expect(chapters.map(c => c.sourceChapterId)).toEqual(["3", "2", "1"])
    })

    const link = (ending: string, words: string) => `<a href="/read/${ending}">${words}</a>`

    // The chapters of a titled list, whose links can name a half chapter.
    async function titledList(pages: string[]) {
        const profile = pagProfile()
        profile.list!.itemPattern = `<a href="(?<chapterUrl>/read/(?<chapterNumber>[0-9]+)[a-z0-9-]*/?)"`
        const manga = {
            manga: {
                id: "p:manga:x",
                title: "x",
                normalizedTitle: "x",
                authors: [],
                status: "unknown" as const,
                addedAt: 0,
                updatedAt: 0
            },
            sourceId: "p",
            sourceMangaId: "x",
            url: `${base}/series/x`
        }
        const named = (label: string) => (Number(label) % 1 ? Number(label) : undefined)
        const chapters = await createAdapterFromProfile(profile, named).listChapters(
            { manga },
            pagContext(Object.fromEntries(pages.map((html, i) => [`/series/x?page=${i + 1}`, html])))
        )
        return chapters.map(c => [c.sortKey, c.url.split("/").pop()]).toSorted()
    }

    it.each([
        ["alone", ""],
        ["beside a chapter 13", "13-homecoming"]
    ])("lists a half %s once, whichever page names it and however often it is linked", async (_, whole) => {
        const latest = link("13-1-the-gate", "Latest")
        const pages = [
            latest + link("12-the-calm", "12"),
            latest + (whole && link(whole, "13")) + link("13-1-the-gate", "13.1"),
            link("13-1-the-gate/", "Latest") + link("14-the-sea", "14"),
            latest
        ]
        expect(await titledList(pages)).toEqual([
            [12, "12-the-calm"],
            ...(whole ? [[13, whole]] : []),
            [13.1, "13-1-the-gate"],
            [14, "14-the-sea"]
        ])
    })

    it("gives the last link of a page that ends too early no words from the next page", async () => {
        const cut = link("15-the-sea", "15") + `<a href="/read/14-2-years-later">`
        expect(await titledList([cut, "14.2</a>" + link("12-the-calm", "12"), "none"])).toEqual([
            [12, "12-the-calm"],
            [14, "14-2-years-later"],
            [15, "15-the-sea"]
        ])
    })

    it("returns the pages it read when the list runs past the request budget", async () => {
        const fetch: FetchFunction = async url => {
            const page = Number(new URL(url).searchParams.get("page"))
            return { ok: true, status: 200, text: async () => `<a href="/read/${100 - page}"></a>` }
        }
        const context: SourceContext = {
            request: createBoundedRequestClient({
                fetch,
                allowedOrigins: ["*://*.test/*"],
                maxRequests: 4,
                maxResponseBytes: 1_000_000,
                timeoutMs: 1000
            }),
            now: () => 0,
            logger: { debug: () => undefined, warn: () => undefined }
        }
        const manga = {
            manga: {
                id: "p:manga:x",
                title: "x",
                normalizedTitle: "x",
                authors: [],
                status: "unknown" as const,
                addedAt: 0,
                updatedAt: 0
            },
            sourceId: "p",
            sourceMangaId: "x",
            url: `${base}/series/x`
        }
        const chapters = await createAdapterFromProfile(pagProfile()).listChapters({ manga }, context)
        expect(chapters.map(c => c.sourceChapterId)).toEqual(["99", "98", "97", "96"])
    })
})

describe("recognition-only profile (migration seed: match + series, no list)", () => {
    function recognitionOnly(): SiteProfile {
        const { pages: _pages, list: _list, ...rest } = rawProfile
        const parsed = parseProfile({
            ...rest,
            profileFormat: 2,
            numberingKind: "chapter",
            capabilities: ["manga"],
            // chapter URL carries no number group: the chapter must be UNNUMBERED, never "1"
            match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/ch-[0-9.]+/?$" }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        return parsed.profile
    }

    it("parses without a list and lists no chapters (tracking-only)", async () => {
        const a = createAdapterFromProfile(recognitionOnly())
        const ctx = createContext(fixtures)
        const manga = await a.resolveManga({ url: new URL(`${ORIGIN}/manga/${SLUG}`) }, ctx)
        expect(await a.listChapters({ manga }, ctx)).toEqual([])
    })

    it("still recognises and resolves series/chapter URLs", () => {
        const a = createAdapterFromProfile(recognitionOnly())
        expect(a.match(new URL(`${ORIGIN}/manga/${SLUG}`))).toBe("manga")
        expect(a.match(new URL(`${ORIGIN}/manga/${SLUG}/ch-3`))).toBe("chapter")
        expect(a.parseMangaUrl?.(new URL(`${ORIGIN}/manga/${SLUG}/ch-3`))?.sourceMangaId).toBe(SLUG)
    })

    it("a chapter regex with no number group yields an unnumbered chapter, not Chapter 1", async () => {
        const a = createAdapterFromProfile(recognitionOnly())
        const resolved = await a.resolveChapter(
            { url: new URL(`${ORIGIN}/manga/${SLUG}/ch-3`) },
            createContext(fixtures)
        )
        expect(resolved.chapter.sortKey).toBe(Number.POSITIVE_INFINITY)
        expect(resolved.chapter.sourceChapterId).not.toBe("1")
    })

    it("parseMangaUrl refuses a URL on a foreign host", () => {
        const a = createAdapterFromProfile(recognitionOnly())
        expect(a.parseMangaUrl?.(new URL(`https://other.test/manga/${SLUG}`))).toBeNull()
    })
})

describe("the cover of a site the reader added", () => {
    const fixtures = { [`/manga/${SLUG}`]: seriesHtml }

    it("can be asked for by itself", async () => {
        const adapter = createAdapterFromProfile(profile())
        const url = new URL(`${ORIGIN}/manga/${SLUG}`)
        expect(await adapter.resolveCover?.({ url }, createContext(fixtures))).toBe(`${ORIGIN}/covers/demo.jpg`)
    })

    it("is read from the series page when the profile has no cover pattern", async () => {
        const { coverPattern: _none, ...series } = rawProfile.series
        const bare = parseProfile({ ...rawProfile, series })
        if (!bare.ok) throw new Error(bare.error)
        const res = await createAdapterFromProfile(bare.profile).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext(fixtures)
        )
        expect(res.manga.coverUrl).toBe(`${ORIGIN}/covers/demo.jpg`)
    })
})

describe("hardening against hostile page content", () => {
    function coverFor(cover: string) {
        const html = `<meta property="og:title" content="Demo Title" /><meta property="og:image" content="${cover}" />`
        return createAdapterFromProfile(profile()).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext({ [`/manga/${SLUG}`]: html })
        )
    }

    it("keeps a relative cover on the profile's own origin", async () => {
        expect((await coverFor("/covers/x.jpg")).manga.coverUrl).toBe("https://example-scans.test/covers/x.jpg")
    })

    it.each([
        "https://cdn.other-host.net/c.jpg",
        "http://example-scans.test/c.jpg",
        "https://127.0.0.1/c.jpg",
        "http://localhost:8080/admin",
        "javascript:alert(1)",
        "https://example-scans.test.evil.net/c.jpg"
    ])("drops a cover that points at %s", async cover => {
        expect((await coverFor(cover)).manga.coverUrl).toBeUndefined()
    })

    async function coverOn(origin: string, cover: string) {
        const host = new URL(origin).hostname
        const onHost = parseProfile({ ...rawProfile, origin, domains: [host], origins: [`${origin}/*`] })
        if (!onHost.ok) throw new Error(onHost.error)
        const context = createContext({
            [`/manga/${SLUG}`]: `<meta property="og:title" content="T" /><meta property="og:image" content="${cover}" />`
        })
        const adapter = createAdapterFromProfile(onHost.profile)
        const request = createBoundedRequestClient({
            fetch: async () => ({
                ok: true,
                status: 200,
                text: () => context.request.getText(new URL(`${ORIGIN}/manga/${SLUG}`))
            }),
            allowedOrigins: [origin],
            maxRequests: 20,
            maxResponseBytes: 1_000_000,
            timeoutMs: 1000
        })
        return (await adapter.resolveManga({ url: new URL(`${origin}/manga/${SLUG}`) }, { ...context, request })).manga
            .coverUrl
    }

    it.each([
        ["https://reader.example", "https://cdn.reader.example/c.jpg"],
        ["https://www.reader.example", "https://cdn.reader.example/c.jpg"],
        ["https://www.reader.example", "https://reader.example/c.jpg"],
        ["https://read.example.co.uk", "https://img.read.example.co.uk/c.jpg"],
        ["https://my-reader.github.io", "https://img.my-reader.github.io/c.jpg"]
    ])("a site at %s may keep its covers at %s", async (origin, cover) => {
        expect(await coverOn(origin, cover)).toBe(cover)
    })

    it.each([
        ["https://reader.example", "https://cdn.other.example/c.jpg"],
        ["https://reader.example", "https://notreader.example/c.jpg"],
        ["https://reader.example", "https://reader.example.evil.net/c.jpg"],
        ["https://example.co.uk", "https://other.co.uk/c.jpg"],
        ["https://read.example.com", "https://img.example.com/c.jpg"],
        ["https://my-reader.github.io", "https://other.github.io/c.jpg"],
        ["https://reader.example", "http://cdn.reader.example/c.jpg"],
        ["https://reader.example", "https://cdn.reader.example:8443/c.jpg"],
        ["https://reader.example", "https://user:pw@cdn.reader.example/c.jpg"],
        ["https://reader.example", "https://cdn.reader.example@evil.net/c.jpg"],
        ["https://reader.example", "https://10.0.0.1/c.jpg"],
        ["https://reader.example", "https://[::1]/c.jpg"]
    ])("a site at %s may not name a cover at %s", async (origin, cover) => {
        expect(await coverOn(origin, cover)).toBeUndefined()
    })

    it("reads the cover address as HTML", async () => {
        const base = "https://example-scans.test/image?url=%2Fx.jpg"
        for (const amp of ["&amp;", "&#38;", "&#x26;", "&"]) {
            expect((await coverFor(`${base}${amp}w=1200`)).manga.coverUrl).toBe(`${base}&w=1200`)
        }
    })

    it("drops another site's address hidden behind entities", async () => {
        expect((await coverFor("https&#58;//evil.net/c.jpg")).manga.coverUrl).toBeUndefined()
    })

    it("allows a cover on a declared imageOrigins host", async () => {
        const withImages = parseProfile({ ...rawProfile, imageOrigins: ["https://img.example-scans.test/*"] })
        if (!withImages.ok) throw new Error(withImages.error)
        const html = `<meta property="og:title" content="T" /><meta property="og:image" content="https://img.example-scans.test/c.jpg" />`
        const res = await createAdapterFromProfile(withImages.profile).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext({ [`/manga/${SLUG}`]: html })
        )
        expect(res.manga.coverUrl).toBe("https://img.example-scans.test/c.jpg")
    })

    it("inserts a slug containing $ replacement tokens literally into the item pattern", async () => {
        const slug = "a$&b$'c"
        const p = parseProfile({
            ...rawProfile,
            match: { manga: "^/manga/(.+)$", chapter: "^/manga/(.+)/ch-([0-9.]+)/?$" },
            list: {
                itemPattern: 'href="(?<chapterUrl>/manga/{slug}/ch-(?<chapterNumber>[0-9.]+))"'
            }
        })
        if (!p.ok) throw new Error(p.error)
        const adapter = createAdapterFromProfile(p.profile)
        const html = `<a href="/manga/${slug}/ch-1">x</a><a href="/manga/other/ch-9">y</a>`
        const seriesUrl = new URL(`${ORIGIN}/manga/${slug}`)
        const ctx = createContext({ [seriesUrl.pathname]: html })
        const manga = await adapter.resolveManga({ url: seriesUrl }, ctx)
        const chapters = await adapter.listChapters({ manga }, ctx)
        expect(chapters.map(c => c.sortKey)).toEqual([1])
    })
})

describe("titles a followed site's own HTML supplies", () => {
    const RLO = String.fromCharCode(0x202e)
    const PDF = String.fromCharCode(0x202c)
    const ZWSP = String.fromCharCode(0x200b)
    const SPOOF = /[ --​-‏‪-‮⁦-⁩ㅤ]/
    const hostileTitle = `${RLO}elif.exe${PDF} Your${ZWSP} account is locked ` + "X".repeat(20_000)
    const hostileHtml = `<html><head><meta property="og:title" content="${hostileTitle}" /></head><body>
<a href="/manga/${SLUG}/ch-1">${RLO}Chapter 1${PDF} ${"Y".repeat(20_000)}</a>
</body></html>`
    const hostileContext = () => createContext({ [`/manga/${SLUG}`]: hostileHtml })

    it("a series title has no direction override or zero-width character and is length capped", async () => {
        const manga = await createAdapterFromProfile(profile()).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            hostileContext()
        )
        expect(SPOOF.test(manga.manga.title)).toBe(false)
        expect(manga.manga.title.startsWith("elif.exe Your account is locked X")).toBe(true)
        expect(manga.manga.title.length).toBeLessThanOrEqual(200)
    })

    it("a chapter title has no direction override and is length capped", async () => {
        const adapter = createAdapterFromProfile(profile())
        const ctx = hostileContext()
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/manga/${SLUG}`) }, ctx)
        const chapters = await adapter.listChapters({ manga }, ctx)
        expect(chapters.length).toBeGreaterThan(0)
        for (const chapter of chapters) {
            expect(SPOOF.test(chapter.title)).toBe(false)
            expect(chapter.title.length).toBeLessThanOrEqual(200)
        }
    })

    it("falls back to the slug when the page's title is only invisible characters", async () => {
        const blank = String.fromCharCode(0x3164, 0x34f, 0x3164)
        const manga = await createAdapterFromProfile(profile()).resolveManga(
            { url: new URL(`${ORIGIN}/manga/${SLUG}`) },
            createContext({ [`/manga/${SLUG}`]: `<meta property="og:title" content="${blank}" />` })
        )
        expect(manga.manga.title).toBe("Demo Title")
    })

    it("cleans a search result's title", async () => {
        const html = `<a class="result" href="/manga/${SLUG}">${RLO}Demo${ZWSP} Title</a>`
        const results = await createAdapterFromProfile(profile()).search!(
            "demo",
            createContext({ "/search?q=demo": html })
        )
        expect(results.map(r => r.title)).toEqual(["Demo Title"])
    })
})

describe("chapter URLs from untrusted page HTML", () => {
    const hostileSeries = `<html><head><meta property="og:title" content="Demo Title" /></head><body>
<a href="/manga/demo-title/ch-1">Own relative</a>
<a href="https://example-scans.test/manga/demo-title/ch-2">Own absolute</a>
<a href="https://evil.example/manga/demo-title/ch-999">Ad</a>
<a href="//evil.example/manga/demo-title/ch-998">Protocol relative</a>
<a href="http://example-scans.test/manga/demo-title/ch-997">Downgraded</a>
<a href="javascript:alert(1)//manga/demo-title/ch-996">Script</a>
</body></html>`
    const itemPattern = '<a href="(?<chapterUrl>[^"]+?/ch-(?<chapterNumber>[0-9.]+))">'

    async function listFor(urlItemPattern: string) {
        const parsed = parseProfile({ ...rawProfile, list: { itemPattern: urlItemPattern } })
        if (!parsed.ok) throw new Error(parsed.error)
        const adapter = createAdapterFromProfile(parsed.profile)
        const ctx = createContext({ [`/manga/${SLUG}`]: hostileSeries })
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/manga/${SLUG}`) }, ctx)
        return adapter.listChapters({ manga }, ctx)
    }

    it("drops a chapter link that resolves to another host or a non-https scheme, keeps the same-origin ones", async () => {
        const chapters = await listFor(itemPattern)
        expect(chapters.map(c => c.url)).toEqual([
            "https://example-scans.test/manga/demo-title/ch-1",
            "https://example-scans.test/manga/demo-title/ch-2"
        ])
    })

    it("a dropped foreign link does not consume its chapter number", async () => {
        const chapters = await listFor(itemPattern)
        expect(chapters.map(c => c.sourceChapterId)).toEqual(["1", "2"])
    })
})

describe("parseMangaUrl with a bad URL template", () => {
    it("returns null instead of throwing when the template has an unknown placeholder", () => {
        const parsed = parseProfile({ ...rawProfile, series: { ...rawProfile.series, urlTemplate: "/manga/{nope}" } })
        if (!parsed.ok) throw new Error(parsed.error)
        const adapter = createAdapterFromProfile(parsed.profile)
        expect(adapter.parseMangaUrl!(new URL(`${ORIGIN}/manga/${SLUG}`))).toBeNull()
    })

    it("returns null when the template needs a value parseMangaUrl does not have", () => {
        const parsed = parseProfile({ ...rawProfile, series: { ...rawProfile.series, urlTemplate: "/manga/{query}" } })
        if (!parsed.ok) throw new Error(parsed.error)
        expect(createAdapterFromProfile(parsed.profile).parseMangaUrl!(new URL(`${ORIGIN}/manga/${SLUG}`))).toBeNull()
    })
})

describe("an address number sized like an internal id", () => {
    function v2Profile(): SiteProfile {
        const { pages: _pages, ...rest } = rawProfile
        const parsed = parseProfile({
            ...rest,
            profileFormat: 2,
            numberingKind: "chapter",
            capabilities: ["chapters", "manga"]
        })
        if (!parsed.ok) throw new Error(parsed.error)
        return parsed.profile
    }

    it("resolves the chapter unnumbered, keyed by the id, never as chapter 664275", async () => {
        const resolved = await createAdapterFromProfile(v2Profile()).resolveChapter(
            { url: new URL(`${ORIGIN}/manga/${SLUG}/ch-664275`) },
            createContext(fixtures)
        )
        expect(resolved.chapter.sortKey).toBe(Number.POSITIVE_INFINITY)
        expect(resolved.chapter.sourceChapterId).toBe("664275")
        expect(resolved.chapter.title).toBe("Chapter")
    })

    it("leaves id-numbered links out of a chapter list", async () => {
        const html = `<html><head><meta property="og:title" content="Demo Title" /></head><body>
<a href="/manga/demo-title/ch-1">First</a>
<a href="/manga/demo-title/ch-664275">Alt</a>
<a href="/manga/demo-title/ch-2">Second</a>
</body></html>`
        const ctx = createContext({ [`/manga/${SLUG}`]: html })
        const a = createAdapterFromProfile(v2Profile())
        const manga = await a.resolveManga({ url: new URL(`${ORIGIN}/manga/${SLUG}`) }, ctx)
        expect((await a.listChapters({ manga }, ctx)).map(c => c.sortKey)).toEqual([1, 2])
    })
})

describe("findSeriesBySlug", () => {
    it("reads the series a slug opens, with the title from the page", async () => {
        const a = createAdapterFromProfile(profile())
        expect(await a.findSeriesBySlug!(SLUG, createContext(fixtures))).toEqual({
            sourceMangaId: SLUG,
            url: `${ORIGIN}/manga/${SLUG}`,
            title: "Demo Title"
        })
    })

    it("returns null for a slug the site does not have", async () => {
        const a = createAdapterFromProfile(profile())
        expect(await a.findSeriesBySlug!("no-such-title", createContext(fixtures))).toBeNull()
    })

    it("never makes a title up from the slug when the page names no series", async () => {
        const a = createAdapterFromProfile(profile())
        const ctx = createContext({ "/manga/soft-miss": "<html><head><title>Home</title></head></html>" })
        expect(await a.findSeriesBySlug!("soft-miss", ctx)).toBeNull()
    })

    it("lets a blocked or failing site stop the caller instead of reading as a miss", async () => {
        const a = createAdapterFromProfile(profile())
        const ctx = createContext({})
        const failing: SourceContext = {
            ...ctx,
            request: {
                ...ctx.request,
                getText: async () => {
                    throw new Error("blocked")
                }
            }
        }
        await expect(a.findSeriesBySlug!(SLUG, failing)).rejects.toThrow("blocked")
    })
})

describe("a chapter address that names no series", () => {
    const SERIES_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PA"
    const CHAPTER_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PB"
    function idProfile(): SiteProfile {
        const { pages: _pages, list: _list, search: _search, ...rest } = rawProfile
        const parsed = parseProfile({
            ...rest,
            profileFormat: 2,
            numberingKind: "chapter",
            capabilities: ["manga"],
            match: {
                manga: "^/series/([0-9A-Z]{26})(?:/[^/]*)?/?$",
                chapter: "^/chapters/[0-9A-Z]{26}(?:/.*)?$"
            },
            series: { ...rest.series, urlTemplate: "/series/{slug}" }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        return parsed.profile
    }
    const chapterUrl = new URL(`${ORIGIN}/chapters/${CHAPTER_ID}`)
    const page = (body: string, title = "Chapter 42 | Demo Title") =>
        `<html><head><meta property="og:title" content="${title}" /></head><body>${body}</body></html>`

    it("files the chapter under the series its page links back to, numbered from the page title", async () => {
        const html = page(
            `<a href="https://elsewhere.test/series/${SERIES_ID.replace("A", "B")}/Other">Ad</a>` +
                `<a class="back" href="/series/${SERIES_ID}/Demo-Title">Demo Title</a>`
        )
        const ctx = createContext({ [chapterUrl.pathname]: html })
        const resolved = await createAdapterFromProfile(idProfile()).resolveChapter({ url: chapterUrl }, ctx)
        expect(resolved.manga.sourceMangaId).toBe(SERIES_ID)
        expect(resolved.manga.manga.id).toBe(`example-scans:manga:${SERIES_ID}`)
        expect(resolved.manga.url).toBe(`${ORIGIN}/series/${SERIES_ID}/Demo-Title`)
        expect(resolved.chapter.mangaId).toBe(`example-scans:manga:${SERIES_ID}`)
        expect(resolved.chapter.sortKey).toBe(42)
    })

    it("leaves the chapter unnumbered when the page title names no chapter", async () => {
        const html = page(`<a href="/series/${SERIES_ID}">Back</a>`, "Mob Psycho 100 | Demo Site")
        const ctx = createContext({ [chapterUrl.pathname]: html })
        const resolved = await createAdapterFromProfile(idProfile()).resolveChapter({ url: chapterUrl }, ctx)
        expect(resolved.manga.sourceMangaId).toBe(SERIES_ID)
        expect(Number.isFinite(resolved.chapter.sortKey)).toBe(false)
    })

    it("does not follow a series link to another site", async () => {
        const html = page(`<a href="https://elsewhere.test/series/${SERIES_ID}/Demo-Title">Demo Title</a>`)
        const ctx = createContext({ [chapterUrl.pathname]: html })
        await expect(
            createAdapterFromProfile(idProfile()).resolveChapter({ url: chapterUrl }, ctx)
        ).rejects.toMatchObject({ code: "unsupported-url" })
    })
})
