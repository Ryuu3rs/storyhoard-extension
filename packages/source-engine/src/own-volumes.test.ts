import type { ListChaptersInput } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { draftProfileFromChapterPage, type CaptureSignals } from "./draft"
import { volumeFolderIn, withOwnVolumes } from "./own-volumes"
import { createSiteAdapter } from "./series-folders"

const ORIGIN = "https://reader.example"
const { profile } = draftProfileFromChapterPage({
    url: `${ORIGIN}/manga/lantern/volume-1/3`,
    links: [],
    images: []
} as unknown as CaptureSignals)!
const site = withOwnVolumes(createSiteAdapter(profile), series => series === "lantern")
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
        ["/manga/harbor/volume-2/3", "harbor", "/manga/harbor"]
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

    it("reads a page in step with its length", () => {
        const hostile = `<a href=${" ".repeat(20_000)}`.repeat(40) + `href="${"/v".repeat(20_000)}`.repeat(40)
        const started = cpuMs()
        site.listChaptersFromHtml!(input("lantern-volume-1", "/manga/lantern/volume-1"), hostile)
        expect(cpuMs() - started).toBeLessThan(500)
    })
})

it.each([
    ["/manga/lantern/volume-2/3", "volume-2"],
    ["/manga/lantern/Vol.2", "vol.2"],
    ["/lantern/v2-chapter-3", "v2"],
    ["/manga/volume-control/3", undefined],
    ["/manga/lantern-volume-2/3", undefined],
    ["/manga/volume-20251225001/3", undefined],
    [undefined, undefined]
])("the volume folder in %s is %s", (address, volume) => {
    expect(volumeFolderIn(address)).toBe(volume)
})
