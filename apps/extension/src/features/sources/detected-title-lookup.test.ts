import "fake-indexeddb/auto"
import type { SourceAdapter } from "@amr/source-sdk"
import { beforeEach, expect, it, vi } from "vitest"
import { seriesMatchers } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"

// Which detected titles of an added site are checked, against what a lookup through every title of the site says, and
// how many titles are looked at for it.

const HOST = "reader.example"
const source = {
    manifest: { id: HOST, domains: [HOST] },
    parseMangaUrl: (url: URL) => {
        const [, slug] = /^\/manga\/([^/]+)/.exec(url.pathname) ?? []
        return slug && slug !== "all" ? { sourceMangaId: slug, mangaUrl: `https://${HOST}/manga/${slug}` } : null
    },
    normalizeSourceMangaId: (id: string) => id.replace(/-[0-9a-f]{6}$/, "")
} as unknown as SourceAdapter

vi.mock("./sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./sources")>()),
    followedSourceForDetected: () => HOST,
    getSourceById: () => source
}))
let lookedAt = 0
vi.mock("../../core/repositories/chapters", async importOriginal => {
    const real = await importOriginal<typeof import("../../core/repositories/chapters")>()
    return {
        ...real,
        titleOnSite: (input: Parameters<typeof real.titleOnSite>[0]) => {
            lookedAt += input.titles?.length ?? 0
            return real.titleOnSite(input)
        }
    }
})
const { titleOnSite } = await vi.importActual<typeof import("../../core/repositories/chapters")>(
    "../../core/repositories/chapters"
)
const { detectedTitleLinks } = await import("./title-on-site")

const title = (id: string, more: Partial<LibraryManga>): LibraryManga => ({
    ...{ id, title: id, normalizedTitle: id, authors: [], status: "unknown", sourceId: HOST, sourceUrl: "" },
    ...{ addedAt: 1, updatedAt: 1 },
    ...more
})
const detected = (slug: string) =>
    title(`detected:${HOST}:manga:${slug}`, {
        ...{ sourceId: `detected:${HOST}`, sourceMangaId: slug, mangaUrl: `https://${HOST}/manga/${slug}` },
        sourceUrl: `https://${HOST}/manga/${slug}/chapter-1`
    })

// How a title of the site can name its series, by its place in the list.
const NAMED: ((slug: string) => Partial<LibraryManga>)[] = [
    slug => ({ sourceMangaId: slug, mangaUrl: `https://${HOST}/manga/${slug}` }),
    slug => ({ sourceMangaId: `${slug}-abc123`, mangaUrl: `https://${HOST}/manga/${slug}-abc123` }),
    slug => ({ sourceMangaId: slug, mangaUrl: `https://${HOST}/list` }),
    slug => ({ sourceUrl: `https://${HOST}/manga/${slug}/chapter-3` }),
    slug => ({ sourceMangaId: "manga", sourceUrl: `https://${HOST}/manga/${slug}-0a1b2c/chapter-3` }),
    slug => ({ sourceMangaId: "older", mangaUrl: `https://${HOST}/manga/${slug}` }),
    slug => ({ mangaUrl: `https://${HOST}/${slug}` }),
    () => ({ mangaUrl: `https://${HOST}/manga/all` }),
    () => ({})
]

beforeEach(async () => {
    lookedAt = 0
    await Promise.all([db.manga.clear(), db.chapters.clear()])
})

it("finds the same titles as a look through every title of the site", async () => {
    const slugs = Array.from({ length: 40 }, (_, i) => `story-${i}`)
    // Each series has a title or two of the site beside the detected one, each naming it in another way, or none.
    const own = slugs.flatMap((slug, i) =>
        [i, i % 3 === 0 ? i * 7 + 2 : -1].flatMap((way, n) =>
            way < 0 || i % 5 === 4 ? [] : [title(`own-${i}-${n}`, NAMED[way % NAMED.length]!(slug))]
        )
    )
    const seen = slugs.map(slug => detected(slug))
    await db.manga.bulkPut([...seen, ...own])
    const expected: string[] = []
    for (const { id, sourceMangaId, mangaUrl } of seen) {
        const mangaInfo = { sourceMangaId: sourceMangaId!, mangaUrl: mangaUrl! }
        const under = await titleOnSite({
            ...{ sourceId: HOST, url: mangaUrl!, mangaInfo, matchers: seriesMatchers(source) }
        })
        if (under?.id === id) expected.push(id)
    }
    expect(expected.length).toBeGreaterThan(5)
    expect(expected.length).toBeLessThan(35)
    expect([...(await detectedTitleLinks(seen)).keys()]).toEqual(expected)
})

it("does not go through every title of the site for each detected one", async () => {
    const slugs = Array.from({ length: 300 }, (_, i) => `story-${i}`)
    const seen = slugs.map(slug => detected(slug))
    await db.manga.bulkPut([...seen, ...slugs.map((slug, i) => title(`own-${i}`, NAMED[i % 6]!(`other-${slug}`)))])
    expect((await detectedTitleLinks(seen)).size).toBe(300)
    expect(lookedAt).toBeLessThan(300)
})
