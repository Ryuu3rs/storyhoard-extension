import { SourceError, type ListChaptersInput, type SourceContext } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { draftProfileFromChapterPage, nameOfPiece, type CaptureSignals } from "./draft"
import { volumeFolderIn, withOwnVolumes } from "./own-volumes"
import type { SiteProfile } from "./profile-schema"
import { createSiteAdapter } from "./series-folders"

const ORIGIN = "https://reader.example"
const draftFrom = (path: string) => {
    const signals = { url: ORIGIN + path, links: [], images: [] } as unknown as CaptureSignals
    return draftProfileFromChapterPage(signals)!.profile as SiteProfile
}
const siteOf = (profile: SiteProfile) => withOwnVolumes(createSiteAdapter(profile), profile)
const site = siteOf(draftFrom("/manga/lantern/volume-1/3"))
const input = (sourceMangaId: string, path: string) =>
    ({ manga: { manga: { id: "own" }, sourceMangaId, url: ORIGIN + path } }) as unknown as ListChaptersInput
const page = (hrefs: string[]) => hrefs.map(href => `<a href="${href}">Chapter</a>`).join("\n")
const listed = (sourceMangaId: string, path: string, hrefs: string[]) =>
    site.listChaptersFromHtml!(input(sourceMangaId, path), page(hrefs)).map(({ id, url }) => [
        id,
        new URL(url).pathname
    ])

describe("a series whose volumes are titles of their own", () => {
    it.each([
        ["/manga/lantern/volume-2/3", "lantern-volume-2", "/manga/lantern/volume-2"],
        ["/manga/lantern/volume-2", "lantern-volume-2", "/manga/lantern/volume-2"],
        ["/manga/lantern/3", "lantern", "/manga/lantern"],
        ["/manga/harbor/volume-2/3", "harbor-volume-2", "/manga/harbor/volume-2"]
    ])("%s is of %s", (path, sourceMangaId, mangaUrl) => {
        expect(site.parseMangaUrl!(new URL(ORIGIN + path))).toEqual({ sourceMangaId, mangaUrl: ORIGIN + mangaUrl })
        expect(site.seriesAt!(new URL(ORIGIN + path))!.sourceMangaId).toBe(path.split("/")[2])
    })

    it("lists for each volume what the page of the series has in it", () => {
        const hrefs = ["/manga/lantern/volume-2/1", "/manga/lantern/volume-1/2", "/manga/lantern/volume-1/1"]
        expect(listed("lantern-volume-1", "/manga/lantern/volume-1", hrefs)).toEqual([
            ["reader.example:chapter:lantern-volume-1:2", hrefs[1]],
            ["reader.example:chapter:lantern-volume-1:1", hrefs[2]]
        ])
        // The id an earlier release gave the title stays in the ids of its chapters.
        expect(listed("volume-2", "/manga/lantern/volume-2", hrefs)).toEqual([
            ["reader.example:chapter:volume-2:1", hrefs[0]]
        ])
        expect(listed("lantern-volume-3", "/manga/lantern/volume-3", hrefs)).toEqual([])
    })

    it("lists for the series what is in no volume, or else everything", () => {
        const inVolumes = ["/manga/lantern/volume-1/2", "/manga/lantern/volume-1/1"]
        expect(listed("lantern", "/manga/lantern", ["/manga/lantern/9", ...inVolumes])).toEqual([
            ["reader.example:chapter:lantern:9", "/manga/lantern/9"]
        ])
        expect(listed("lantern", "/manga/lantern", inVolumes)).toHaveLength(2)
    })

    describe("reads", () => {
        const PAGES = { series: "/manga/lantern", volume: "/manga/lantern/volume-2" }
        const listOn = async (pages: Record<string, string[]>) => {
            const asked: string[] = []
            const getText = async (url: string | URL) => {
                const { pathname } = new URL(url)
                asked.push(pathname)
                if (!pages[pathname]) throw new SourceError("not-found", "status 404")
                return page(pages[pathname])
            }
            const context = { request: { getText } } as unknown as SourceContext
            const chapters = await site.listChapters(input("lantern-volume-2", PAGES.volume), context)
            return { asked, listed: chapters.map(({ url }) => new URL(url).pathname) }
        }
        const own = ["/manga/lantern/volume-2/2", "/manga/lantern/volume-2/1"]
        const all = ["/manga/lantern/volume-3/1", ...own, "/manga/lantern/volume-1/2"]

        it.each([
            ["the page of the volume", { [PAGES.volume]: own }, [PAGES.volume]],
            ["that page first", { [PAGES.volume]: own, [PAGES.series]: all }, [PAGES.volume]],
            ["the page of the series when it has no other", { [PAGES.series]: all }, [PAGES.volume, PAGES.series]],
            ["it too when the other lists nothing", { [PAGES.volume]: [], [PAGES.series]: all }, Object.values(PAGES)]
        ])("%s", async (_, pages, asked) => {
            const read = await listOn(pages)
            expect(read.listed).toEqual(own)
            expect(read.asked.sort()).toEqual([...asked].sort())
        })

        // The other volumes have chapters of the same numbers, and more of them.
        it("only its own chapters in the data of the page", async () => {
            const numbers = (volume: string, to: number) =>
                Array.from({ length: to }, (_, i) => `/manga/lantern/${volume}/${i + 1}`)
            const inData = JSON.stringify([...numbers("volume-1", 9), ...numbers("volume-2", 5)])
            const html = `${page(own)}<script>window.chapters=${inData}</script>`
            const context = { request: { getText: async () => html } } as unknown as SourceContext
            const asked = { ...input("lantern-volume-2", PAGES.volume), knownLatestSortKey: 4 }
            const chapters = await site.listChapters(asked, context)
            expect(chapters.map(({ url }) => new URL(url).pathname).sort()).toEqual(numbers("volume-2", 5))
        })
    })

    it("reads a page in step with its length", () => {
        const hostile = `<a href=${" ".repeat(20_000)}`.repeat(40) + `href="${"/v".repeat(20_000)}`.repeat(40)
        const started = cpuMs()
        site.listChaptersFromHtml!(input("lantern-volume-1", "/manga/lantern/volume-1"), hostile)
        expect(cpuMs() - started).toBeLessThan(500)
    })
})

describe("whether a volume is a title of its own", () => {
    const HAND_WRITTEN = {
        ...draftFrom("/manga/lantern/chapter-3"),
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/(?:volume-\\d+/)?(\\d+)/?$" }
    } as SiteProfile
    it.each([
        [
            "added from a volume in front of the word",
            draftFrom("/lantern/volume-1-chapter-3"),
            "/lantern/volume-2-chapter-3",
            "lantern-volume-2"
        ],
        [
            "added from a volume without a word",
            draftFrom("/read/lantern/en/1/3"),
            "/read/lantern/en/2/3",
            "lantern-volume-2"
        ],
        [
            "added from a chapter with its word",
            draftFrom("/manga/lantern/chapter-3"),
            "/manga/lantern/volume-2/chapter-3",
            "lantern"
        ],
        ["with its number behind the language", draftFrom("/read/lantern/en/3"), "/read/lantern/en/4", "lantern"],
        ["whose own patterns say what a title is", HAND_WRITTEN, "/manga/lantern/volume-2/3", "lantern"]
    ])("on a site %s", (_, profile, path, sourceMangaId) => {
        expect(siteOf(profile).parseMangaUrl!(new URL(ORIGIN + path))?.sourceMangaId).toBe(sourceMangaId)
    })
})

it.each([
    ["Lantern", "/manga/lantern/volume-2", "Lantern Volume 2"],
    ["Lantern", "/manga/lantern/vol-02/", "Lantern Vol 02"],
    ["Lantern", "/read/lantern/en/0", "Lantern Volume 0"],
    ["Lantern", "/manga/lantern/season-2", "Lantern Season 2"],
    ["Lantern", "/manga/lantern/part-3", "Lantern Part 3"],
    // The page says which one it is, in its own words.
    ["Lantern: Vol. 02", "/manga/lantern/volume-2", "Lantern: Vol. 02"],
    ["Lantern, Tome 2", "/manga/lantern/volume-2", "Lantern, Tome 2"],
    ["Lantern 12", "/manga/lantern/volume-2", "Lantern 12 Volume 2"],
    // A number of the series itself says nothing of the piece.
    ["7 Seeds", "/manga/7-seeds/season-7", "7 Seeds Season 7"],
    ["7 Seeds Season 7", "/manga/7-seeds/season-7", "7 Seeds Season 7"],
    ["7 Seeds", "/read/7-seeds/en/volume-7", "7 Seeds Volume 7"],
    ["Lantern S2", "/manga/2/season-2", "Lantern S2"],
    ["Lantern Season 2", "/manga/lantern-2/season-2", "Lantern Season 2"],
    ["Lantern: Vol. 02", "/manga/lantern-2/volume-2", "Lantern: Vol. 02"],
    ["Lantern Parts 2", "/manga/lantern-2/part-2", "Lantern Parts 2 Part 2"],
    ["Lantern", "/manga/lantern", "Lantern"],
    ["Lantern", "/read/lantern/en", "Lantern"],
    ["Lantern", "/read/lantern/es-419", "Lantern"],
    ["Lantern", "/manga/lantern/side-story", "Lantern"],
    ["Lantern", "/manga/lantern-volume-2", "Lantern"],
    ["Eighty-Six", "/manga/86", "Eighty-Six"]
])("%s at %s is named %s", (name, path, named) => {
    expect(nameOfPiece(name, ORIGIN + path)).toBe(named)
})
it.each([
    ["/manga/lantern/volume-2/3", "volume-2"],
    ["/manga/lantern/Vol.2", "vol.2"],
    ["/lantern/v2-chapter-3", "v2"],
    ["/manga/volume-control/3", undefined],
    ["/manga/lantern-volume-2/3", undefined],
    ["/manga/volume-20251225001/3", undefined],
    ["", undefined]
])("the volume folder in %s is %s", (address, volume) => {
    expect(volumeFolderIn(address)).toBe(volume)
})
