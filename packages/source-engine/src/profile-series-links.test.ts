import { createBoundedRequestClient, type FetchFunction, type SourceContext } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import {
    createAdapterFromProfile,
    listsChaptersFromSeriesLinks,
    profileListsChapters
} from "./create-adapter-from-profile"
import { parseProfile, type SiteProfile } from "./profile-schema"

const ORIGIN = "https://ulid-reader.test"
const ID = "[0-9A-Z]{26}"
const SERIES_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PA"
const chapterId = (n: number) => `01HZX4N8Q2W6E9R3T7Y5U1I0${String(n).padStart(2, "0")}`

function profile(overrides: Record<string, unknown> = {}): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: "ulid-reader",
        name: "Ulid Reader",
        engine: "generic",
        numberingKind: "chapter",
        origin: ORIGIN,
        domains: ["ulid-reader.test"],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`${ORIGIN}/*`],
        match: { manga: `^/series/(${ID})(?:/[^/]*)?/?$`, chapter: `^/chapters/${ID}(?:/.*)?$` },
        series: {
            urlTemplate: "/series/{slug}",
            titlePattern: '<meta[^>]+property="og:title"[^>]+content="(?<title>[^"]+)"'
        },
        ...overrides
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

function createContext(fixtures: Readonly<Record<string, string>>, requested: string[] = []): SourceContext {
    const fetch: FetchFunction = async url => {
        const path = new URL(url).pathname
        requested.push(path)
        const body = fixtures[path]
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

// Shaped like the real list rows: the label sits beside a "Last Read" marker and a timestamp.
const link = (n: number, label = `Chapter ${n}`) =>
    `<a href="/chapters/${chapterId(n)}" class="row"><span><span>${label}</span>` +
    `<span x-show="last_read_chapter === '${chapterId(n)}'"><svg viewBox="0 0 1 1"><path d="M0 0"/></svg>` +
    `<span>Last Read</span></span></span><time datetime="2026-11-0${n % 10}">2026-11-0${n % 10}T10:00:00Z</time></a>`

const seriesInput = (adapter: ReturnType<typeof createAdapterFromProfile>) => ({
    manga: {
        manga: {
            id: `ulid-reader:manga:${SERIES_ID}`,
            title: "Solo Leveling",
            normalizedTitle: "solo leveling",
            authors: [],
            status: "unknown" as const,
            addedAt: 0,
            updatedAt: 0
        },
        sourceId: adapter.manifest.id,
        sourceMangaId: SERIES_ID,
        url: `${ORIGIN}/series/${SERIES_ID}/solo-leveling`
    }
})

describe("a profile whose chapter addresses name no series", () => {
    it("lists its chapters, unlike a recognition-only profile whose chapter address names the series", () => {
        expect(listsChaptersFromSeriesLinks(profile())).toBe(true)
        expect(profileListsChapters(profile())).toBe(true)
        const withSeriesGroup = profile({
            match: { manga: `^/series/(${ID})/?$`, chapter: `^/series/(${ID})/chapter-(\\d+)/?$` }
        })
        expect(listsChaptersFromSeriesLinks(withSeriesGroup)).toBe(false)
        expect(profileListsChapters(withSeriesGroup)).toBe(false)
        expect(listsChaptersFromSeriesLinks(profile({ match: { manga: `^/series/(${ID})/?$` } }))).toBe(false)
    })

    it("reads the full list the series page loads, not the few chapters it shows", async () => {
        const requested: string[] = []
        const ctx = createContext(
            {
                [`/series/${SERIES_ID}/solo-leveling`]:
                    `<div id="chapter-list">${link(12)}${link(1)}` +
                    `<button hx-get="${ORIGIN}/series/${SERIES_ID}/full-chapter-list">Show All Chapters</button></div>` +
                    `<aside><a href="/chapters/${chapterId(99)}">Other Title Chapter 99</a></aside>`,
                [`/series/${SERIES_ID}/full-chapter-list`]: [12, 11, 10, 3, 2, 1].map(n => link(n)).join("\n")
            },
            requested
        )
        const adapter = createAdapterFromProfile(profile())
        const chapters = await adapter.listChapters(seriesInput(adapter), ctx)
        expect(chapters.map(c => c.sortKey)).toEqual([12, 11, 10, 3, 2, 1])
        expect(chapters[0]).toMatchObject({
            id: `ulid-reader:chapter:${SERIES_ID}:12`,
            mangaId: `ulid-reader:manga:${SERIES_ID}`,
            sourceChapterId: "12",
            title: "Ch.12",
            url: `${ORIGIN}/chapters/${chapterId(12)}`
        })
        expect(requested).toEqual([`/series/${SERIES_ID}/solo-leveling`, `/series/${SERIES_ID}/full-chapter-list`])
    })

    it("uses the series page's own chapter links when it names no full list or that list cannot be read", async () => {
        const adapter = createAdapterFromProfile(profile())
        const bare = createContext({ [`/series/${SERIES_ID}/solo-leveling`]: link(2) + link(1) })
        expect((await adapter.listChapters(seriesInput(adapter), bare)).map(c => c.sortKey)).toEqual([2, 1])
        const broken = createContext({
            [`/series/${SERIES_ID}/solo-leveling`]:
                link(5) + `<button hx-get="/series/${SERIES_ID}/full-chapter-list">Show All Chapters</button>`
        })
        expect((await adapter.listChapters(seriesInput(adapter), broken)).map(c => c.sortKey)).toEqual([5])
    })

    it("keys a listed chapter the way a visit to it is keyed, so the two are one chapter", async () => {
        const adapter = createAdapterFromProfile(profile())
        const ctx = createContext({
            [`/series/${SERIES_ID}/solo-leveling`]: link(7),
            [`/chapters/${chapterId(7)}`]:
                `<html><head><meta property="og:title" content="Chapter 7 - Solo Leveling | Ulid Reader" /></head>` +
                `<body><a href="/series/${SERIES_ID}/solo-leveling">Solo Leveling</a></body></html>`
        })
        const [listed] = await adapter.listChapters(seriesInput(adapter), ctx)
        const visited = await adapter.resolveChapter({ url: new URL(`${ORIGIN}/chapters/${chapterId(7)}`) }, ctx)
        expect(listed?.id).toBe(visited.chapter.id)
    })

    it("skips links to other hosts, links that name no chapter, and repeats", async () => {
        const adapter = createAdapterFromProfile(profile())
        const ctx = createContext({
            [`/series/${SERIES_ID}/solo-leveling`]:
                link(4) +
                link(4, "Episode 4") +
                link(3, "Read first") +
                `<a href="https://elsewhere.test/chapters/${chapterId(9)}">Chapter 9</a>` +
                link(2, "Episode 2")
        })
        expect((await adapter.listChapters(seriesInput(adapter), ctx)).map(c => c.sortKey)).toEqual([4, 2])
    })

    it("reads the same list from a page already rendered in a tab", () => {
        const adapter = createAdapterFromProfile(profile())
        const chapters = adapter.listChaptersFromHtml!(seriesInput(adapter), link(3) + link(2))
        expect(chapters.map(c => c.id)).toEqual([
            `ulid-reader:chapter:${SERIES_ID}:3`,
            `ulid-reader:chapter:${SERIES_ID}:2`
        ])
    })
})
