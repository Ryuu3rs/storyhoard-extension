import "fake-indexeddb/auto"
import { parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { _resetProtectedStoreForTests } from "../../core/protected-store"

vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))

const { registerProfile } = await import("./arch-sources")
const { clearSourceResponseCaches, resolveMangaMetadata } = await import("./sources")

const HOST = "cache-reader.example"
const ORIGIN = `https://${HOST}`

function profile() {
    const parsed = parseProfile({
        profileFormat: 2,
        id: HOST,
        name: "Cache Reader",
        engine: "generic",
        origin: ORIGIN,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        numberingKind: "chapter",
        requestRateLimit: { requests: 50, intervalMs: 1000 },
        origins: [`${ORIGIN}/*`],
        match: { manga: "^/series/([a-z0-9-]+)/?$", chapter: "^/series/([a-z0-9-]+)/chapter-(\\d+)/?$" },
        series: {
            urlTemplate: "/series/{slug}/",
            titlePattern: '<meta property="og:title" content="(?<title>[^"]+)"'
        },
        list: { itemPattern: '<a href="(?<chapterUrl>/series/[a-z0-9-]+/chapter-(?<chapterNumber>\\d+))">' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

const fetched: string[] = []

beforeEach(() => {
    _resetProtectedStoreForTests()
    clearSourceResponseCaches()
    fetched.length = 0
    vi.stubGlobal("browser", {
        permissions: {
            contains: vi.fn(async () => true),
            remove: vi.fn(),
            getAll: vi.fn(async () => ({ origins: [`${ORIGIN}/*`] }))
        },
        storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) } }
    })
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
            const url = String(input)
            fetched.push(new URL(url).pathname)
            const slug = new URL(url).pathname.split("/")[2]
            const response = new Response(
                `<html><head><meta property="og:title" content="Title ${slug}"></head></html>`
            )
            Object.defineProperty(response, "url", { value: url })
            return response
        })
    )
    registerProfile(profile())
})

afterEach(() => {
    sourceRegistry.unregister(HOST)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const lookUp = (slug: string) =>
    resolveMangaMetadata({ sourceId: HOST, sourceMangaId: slug, mangaUrl: `${ORIGIN}/series/${slug}/` })

describe("source response cache", () => {
    it("keeps the 8 newest pages per source and fetches an evicted one again", async () => {
        for (let n = 1; n <= 9; n++) expect((await lookUp(`s${n}`))?.title).toBe(`Title s${n}`)
        expect(fetched).toHaveLength(9)

        await lookUp("s2")
        await lookUp("s9")
        expect(fetched).toHaveLength(9)

        expect((await lookUp("s1"))?.title).toBe("Title s1")
        expect(fetched).toHaveLength(10)
        expect(fetched.at(-1)).toBe("/series/s1/")
    })
})
