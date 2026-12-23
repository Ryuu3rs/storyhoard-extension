import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { addressNumberText } from "./address-number"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { deriveChapterShape, draftProfileFromChapterPage, isNonReaderSeries } from "./draft"
import { parseProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"
const read = (path: string) => {
    const shape = deriveChapterShape(path)
    return shape && [shape.slug, Number(addressNumberText(shape.chapterMatch, path)), shape.seriesTemplate]
}
const siteFrom = (path: string) => {
    const draft = draftProfileFromChapterPage({ url: ORIGIN + path, links: [], images: [] })
    const parsed = parseProfile(draft?.profile)
    if (!parsed.ok) throw new Error(`no profile from ${path}`)
    return createAdapterFromProfile(parsed.profile)
}

describe("a chapter in a page file", () => {
    it.each<[string, string, number]>([
        ["/manga/lantern-keeper/chapter-12.html", "lantern-keeper", 12],
        ["/manga/lantern-keeper/chapter-12.5.html", "lantern-keeper", 12.5],
        ["/manga/lantern-keeper/lantern-keeper-chapter-12-5.html", "lantern-keeper", 12.5],
        ["/manga/lantern-keeper/volume-3/chapter-12.html", "lantern-keeper", 12],
        ["/lantern-keeper-chapter-12.html", "lantern-keeper", 12],
        ["/lantern-keeper/episode-12.PHP", "lantern-keeper", 12]
    ])("%s is %s, chapter %d", (path, slug, number) => {
        expect(read(path)?.slice(0, 2)).toEqual([slug, number])
    })

    it.each([
        "/lantern-keeper/volume-3-chapter-12.html",
        "/toon/lantern-keeper/season-2/episode-12.html",
        "/manga/volume-3/chapter-12.html",
        "/manga/lantern-keeper/chapter-12.jpg",
        "/manga/lantern-keeper/chapter-12-comments.html",
        "/news/chapter-12.html",
        "/chapter-12.html"
    ])("%s names no series or no chapter", path => {
        expect(deriveChapterShape(path)).toBeUndefined()
    })

    it.each(["/manga/lantern-keeper/chapter-12.html", "/lantern-keeper-chapter-12.html"])(
        "a site added from %s follows its other series",
        from => {
            const site = siteFrom(from)
            const other = new URL(ORIGIN + from.replaceAll("lantern-keeper", "iron-harbor").replace("12", "3"))
            expect(site.match(other)).toBe("chapter")
            expect(site.parseMangaUrl!(other)?.sourceMangaId).toBe("iron-harbor")
            expect(site.chapterNumberOf!(other)).toBe(3)
        }
    )

    it("a site added from a file also follows a titled chapter", () => {
        const site = siteFrom("/manga/lantern-keeper/chapter-12.html")
        expect(site.chapterNumberOf!(new URL(`${ORIGIN}/manga/iron-harbor/chapter-3-the-gate.html`))).toBe(3)
        expect(site.match(new URL(`${ORIGIN}/manga/iron-harbor/chapter-3-comments.html`))).toBe("none")
    })
})

describe("a page number", () => {
    it.each([
        "/manga/page/2",
        "/manga/drama/page/2/",
        "/manga/Pages/3",
        "/manga/lantern-keeper/12/page/2",
        "/manga/lantern-keeper/12/p/2",
        "/read/lantern_keeper/en/0/12/page/2",
        "/manga/lantern-keeper/chapter-12.html/2"
    ])("%s is no chapter", path => {
        expect(deriveChapterShape(path)).toBeUndefined()
    })

    it.each<[string, string, number]>([
        ["/manga/p/12", "p", 12],
        ["/manga/drama/86/7", "86", 7],
        ["/manga/page/chapter-2", "page", 2],
        ["/manga/lantern-keeper/chapter-12/page/2", "lantern-keeper", 12]
    ])("%s is still %s, chapter %d", (path, slug, number) => {
        expect(read(path)?.slice(0, 2)).toEqual([slug, number])
    })

    it("of a list is in no series on a site stored by an older version", () => {
        expect(isNonReaderSeries("page", "/manga/page/2/")).toBe(true)
        expect(isNonReaderSeries("page", "/manga/page/chapter-2")).toBe(false)
    })
})

describe("a chapter published in parts", () => {
    it.each<[string, number]>([
        ["/manga/lantern-keeper/chapter-5-part-1", 5.1],
        ["/manga/lantern-keeper/chapter-5-part-2-the-gate", 5.2],
        ["/lantern-keeper-chapter-5-part-2", 5.2],
        ["/manga/lantern-keeper/chapter-12-part-2-of-the-plan", 12],
        ["/manga/lantern-keeper/chapter-12-part-10", 12],
        ["/manga/lantern-keeper/chapter-12-the-gate-part-2", 12]
    ])("%s is chapter %d", (path, number) => {
        expect(read(path)?.slice(0, 2)).toEqual(["lantern-keeper", number])
    })

    it.each(["/manga/lantern-keeper/chapter-4-the-gate", "/lantern-keeper-chapter-4"])(
        "a site added from %s reads a part of another series",
        from => {
            const path = from.startsWith("/manga")
                ? "/manga/iron-harbor/chapter-5-part-2"
                : "/iron-harbor-chapter-5-part-2"
            expect(siteFrom(from).chapterNumberOf!(new URL(ORIGIN + path))).toBe(5.2)
        }
    )
})

// Volumes, seasons and folders with an id keep the series they were always filed under: a title in the library has that
// id and address, here and on the account's other devices.
describe("the series an address is filed under", () => {
    it.each<[string, string, number, string]>([
        ["/lantern-keeper/volume-3-chapter-12", "volume-3", 12, "/lantern-keeper/{slug}"],
        ["/manga/lantern-keeper/volume-3/12", "volume-3", 12, "/manga/lantern-keeper/{slug}"],
        ["/manga/lantern_keeper/vTBD/c085/1.html", "vTBD", 85, "/manga/lantern_keeper/{slug}"],
        ["/toon/lantern-keeper/season-2/episode-5", "season-2", 5, "/toon/lantern-keeper/{slug}"],
        ["/lantern-keeper/season-2-episode-5", "season-2", 5, "/lantern-keeper/{slug}"],
        ["/read/lantern_keeper/en/0/12", "0", 12, "/read/lantern_keeper/en/{slug}"],
        ["/1234-lantern-keeper/lantern-keeper-chapter-5", "lantern-keeper", 5, "/1234-lantern-keeper/{slug}"]
    ])("of %s stays %s", (path, slug, number, template) => {
        expect(read(path)).toEqual([slug, number, template])
    })
})

describe("cost on a hostile address", () => {
    it.each([
        ["/manga/lantern/chapter-12.html", `/manga/lantern/chapter-12${"-chapter-1.html".repeat(130)}/x/y`],
        ["/lantern-chapter-12.html", `/${"lantern-chapter-12.html-".repeat(80)}/x`],
        ["/lantern-chapter-5-part-1", `/${"lantern-chapter-5-part-1-".repeat(80)}/x`]
    ])("the shape of %s costs in step with the length", (from, hostile) => {
        const pattern = new RegExp(deriveChapterShape(from)!.chapterMatch)
        let best = Infinity
        for (let run = 0; run < 5; run++) {
            const started = cpuMs()
            for (let i = 0; i < 5; i++) {
                pattern.test(hostile)
                deriveChapterShape(hostile)
            }
            best = Math.min(best, cpuMs() - started)
        }
        expect(best).toBeLessThan(100)
    })
})
