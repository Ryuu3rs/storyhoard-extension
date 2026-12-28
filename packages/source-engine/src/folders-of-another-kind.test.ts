import { describe, expect, it } from "vitest"
import { draftProfileFromChapterPage, type CaptureSignals } from "./draft"
import type { SiteProfile } from "./profile-schema"
import { createSiteAdapter } from "./series-folders"

const ORIGIN = "https://reader.example"
const siteFrom = (path: string) => {
    const signals = { url: ORIGIN + path, links: [], images: [] } as unknown as CaptureSignals
    return createSiteAdapter(draftProfileFromChapterPage(signals)!.profile as SiteProfile)
}

// A site that files each series under a number, a code or a genre is read in the folders of its other series too. A
// folder of another kind in that place is an area of the site, and what looks like a chapter there is a post.
describe("a site with its series in folders", () => {
    // The page of a post in a news area has to show that it is a chapter. A number says it by itself.
    it.each([
        ["/manga/4821/lantern-keeper/chapter-1", "/manga/7733/iron-harbor/chapter-3", "sure"],
        ["/manga/drama/lantern-keeper/chapter-1", "/manga/action/iron-harbor/chapter-3", "unsure"]
    ])("added from %s takes %s for a chapter of another series: %s", (added, path, sure) => {
        expect(siteFrom(added).elsewhere?.(new URL(ORIGIN + path))).toBe(sure)
    })

    it.each([
        [
            "/manga/4821/lantern-keeper/chapter-1",
            "/manga/7733/iron-harbor/chapter-3",
            "/manga/forum/iron-harbor/chapter-3"
        ],
        [
            "/manga/drama/lantern-keeper/chapter-1",
            "/manga/action/iron-harbor/chapter-3",
            "/manga/7733/iron-harbor/chapter-3"
        ]
    ])("added from %s reads %s and not %s", (added, series, area) => {
        const site = siteFrom(added)
        expect(site.match(new URL(ORIGIN + series))).toBe("chapter")
        expect(site.match(new URL(ORIGIN + area))).toBe("none")
        expect(site.elsewhere?.(new URL(ORIGIN + area))).toBeUndefined()
    })
})
