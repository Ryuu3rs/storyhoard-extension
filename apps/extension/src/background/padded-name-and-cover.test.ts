import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { addFrom } from "../test-support/folder-sites"
import { seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A site that shares its series as "Read <name> Manga Online for Free". 0.35.3 saved a title under that name, and no
// catalogue has a cover for it. Run on the whole background, for a chapter that is visited and for one whose address
// the reader gave to the library.

const ENTRY = () => import("../../entrypoints/background")
const HOST = "paper-lamp.example"
const NAME = "Black Serpent"
const PADDED = `Read ${NAME} Manga Online for Free`
const COVER = `https://${HOST}/covers/black-serpent.jpg`
const CATALOG_COVER = "https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx555.jpg"

const seriesAt = (slug: string, title: string): WebSeries => ({
    title,
    page: `/manga/${slug}`,
    chapter: n => `/manga/${slug}/chapter-${n}`,
    out: upTo(72)
})
const OTHER = seriesAt("iron-harbor", "Iron Harbor")
const chapterOf = (series: WebSeries, n: number) => `https://${HOST}${series.chapter(n)}`

type Shown = { heading?: string; cover?: string }
function pagesOf(series: WebSeries, { heading, cover }: Shown): Web["page"] {
    const pages = seriesWeb(HOST, () => [series, OTHER])
    return url => {
        const page = pages(url)
        if (!page || !url.includes(series.page)) return page
        if (page.reader) return { ...page, title: `${NAME} Chapter 71 - Read Online`, heading: `${NAME} Chapter 71` }
        return { ...page, ...(heading ? { heading } : {}), ...(cover ? { cover } : {}) }
    }
}

const searches: string[] = []
// AniList has the series under its real name only.
function aniListAnswers(): void {
    const others = globalThis.fetch
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.hostname !== "graphql.anilist.co") return others(input as string, init)
        const { search } = JSON.parse(String(init?.body)).variables as { search?: string }
        if (search) searches.push(search)
        const media = {
            id: 555,
            title: { romaji: NAME, english: NAME, native: null },
            status: "RELEASING",
            genres: ["Action"],
            coverImage: { extraLarge: CATALOG_COVER }
        }
        return new Response(JSON.stringify({ data: { Page: { media: search === NAME ? [media] : [] } } }))
    })
}
// The site holds the picture its page names.
function siteHasItsCover(): void {
    const others = globalThis.fetch
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) =>
        (input instanceof Request ? input.url : String(input)) === COVER
            ? new Response(new Uint8Array(64).fill(7), { headers: { "content-type": "image/jpeg" } })
            : others(input as string, init)
    )
}
beforeEach(() => {
    searches.length = 0
})

const titleOf = (device: SavedDevice, series: WebSeries): LibraryManga =>
    rowsOf<LibraryManga>(device, "manga").find(({ mangaUrl }) => mangaUrl?.endsWith(series.page))!

const WAYS = {
    visited: (worker: WholeWorker, url: string) => worker.visit(url),
    "given by its address": (worker: WholeWorker, url: string) => worker.ask({ type: "chapter:track", url })
}
const SITES: [string, string, Shown][] = [
    ["its page heads it by its name", "black-serpent", { heading: NAME, cover: COVER }],
    ["only its address has its name", "black-serpent", { cover: COVER }],
    ["its address has a number behind its name", "black-serpent-4821", { cover: COVER }],
    ["its address has a number in front of its name", "4821-black-serpent", { heading: PADDED, cover: COVER }]
]

describe.each(Object.entries(WAYS))("a new title of a chapter that is %s", (_, open) => {
    it.each(SITES)(
        "has its real name and its cover where %s",
        async (_where, slug, shown) => {
            const series = seriesAt(slug, PADDED)
            const worker = await startWorker(ENTRY, { page: pagesOf(series, shown) })
            siteHasItsCover()
            await addFrom(worker, chapterOf(OTHER, 2))
            await open(worker, chapterOf(series, 71))
            expect(titleOf(await worker.save(), series)).toMatchObject({
                title: NAME,
                normalizedTitle: "black serpent",
                coverUrl: COVER,
                lastReadChapterNumber: 71
            })
        },
        120_000
    )
})

describe("a title 0.35.3 saved with those words and without a cover", () => {
    const series = seriesAt("black-serpent", PADDED)
    const web: Web = { page: pagesOf(series, {}) }

    async function leftBehind(): Promise<SavedDevice> {
        const worker = await startWorker(ENTRY, web)
        await addFrom(worker, chapterOf(OTHER, 2))
        await worker.visit(chapterOf(series, 71))
        const device = await worker.save()
        const row = titleOf(device, series)
        Object.assign(row, { title: PADDED, normalizedTitle: PADDED.toLowerCase(), metadataUpdatedAt: device.at })
        delete row.pageName
        delete row.coverUrl
        return device
    }

    it("has both after the update, though its cover was looked for the day before", async () => {
        const worker = await startWorker(ENTRY, web, await leftBehind())
        aniListAnswers()
        await worker.updated()
        expect(titleOf(await worker.save(), series)).toMatchObject({ title: NAME, coverUrl: CATALOG_COVER })
        expect(searches).toContain(NAME)
        expect(searches).not.toContain(PADDED)
    }, 120_000)

    it("has both at the next start of the browser when a visit put its name right", async () => {
        const worker = await startWorker(ENTRY, web, await leftBehind())
        aniListAnswers()
        await worker.visit(chapterOf(series, 72))
        expect(titleOf(await worker.save(), series).title).toBe(NAME)
        await worker.tell("runtime.onStartup")
        expect(titleOf(await worker.save(), series).coverUrl).toBe(CATALOG_COVER)
        expect(searches).toContain(NAME)
        expect(searches).not.toContain(PADDED)
    }, 120_000)
})
