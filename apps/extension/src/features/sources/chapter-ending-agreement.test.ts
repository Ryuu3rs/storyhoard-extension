import { deriveChapterShape, isFirstPageMarker } from "@amr/source-engine"
import { describe, expect, it } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
import { seriesKeyOfChapterAddress } from "./chapter-address"

const keyOf = (pathname: string, use: "turn-on" | "learn"): string | undefined => {
    const shape = deriveChapterShape(pathname)
    return shape ? seriesKeyOfChapterAddress(shape.chapterMatch, pathname, use) : undefined
}

// Reads anything after the number, so the address check alone decides.
const ANY_AFTER_NUMBER = "^/manga/([^/]+)/chapter-([0-9]+)[^/]*/?$"

const SUFFIXES = [
    "",
    "-5",
    "_5",
    "-10-5",
    "-2024-01-05",
    "-2024-1-5-the-title",
    "-the-big-fight",
    "-a-quiet-day",
    "-eng-li",
    "-the-download",
    "-share-house",
    "-the-final-edit",
    "-comment-section-war",
    "-print-club",
    "-report-card",
    "-review-day",
    "-login-quest",
    "-dl-edition",
    "-the-p2-hero",
    "-pg-13-rated",
    "-pg13",
    "-pg2",
    "-pg1",
    "-pg-1",
    "-download-zip",
    "-download-2",
    "-comments-2",
    "-discussion-2",
    "-print-version",
    "-download-pdf-2",
    "-page-1.zip",
    "-p1.jpg",
    "-page-turner",
    "-pages-of-history",
    "-part-1",
    "-part-2",
    "-the-big-fight.html",
    "-comments",
    "-Comments",
    "-comment",
    "-comments.html",
    "-the-big-fight-comments",
    "-the-big-fight-Comments.html",
    "-discussion",
    "-discuss",
    "-replies",
    "-reply",
    "-reviews",
    "-review",
    "-download",
    "-DOWNLOAD",
    "-downloads",
    "-download.html",
    "-5-download",
    "-print",
    "-report",
    "-5-report",
    "-share",
    "-edit",
    "-login",
    "-dl",
    "-page-1",
    "-Page-1",
    "-PAGE-1",
    "_page_1",
    "-page1",
    "-page-01",
    "-page-001",
    "-pages-1",
    "-page-1.html",
    "-p1",
    "-P1",
    "-p-1",
    "-p_1",
    "-pg-1",
    "-pg_1",
    "-page-2",
    "-page-10",
    "-page-11",
    "-page2",
    "-pages-2",
    "-page-2.html",
    "-p2",
    "-p-2",
    "-p10",
    "-pg-2",
    "_pg_3",
    "-page-1-of-20",
    "-page-2-of-20",
    "-p2-of-20",
    "-page-1-the-fight",
    "-page-2-the-fight",
    "-the-fight-page-2",
    "-the-fight-p2",
    "-the-fight-pg-2",
    "-page-1-1",
    "-p1-p2",
    "-page",
    "-p"
]

describe("the address check and the draft agree on what follows the chapter number", () => {
    it("checks more than 80 endings", () => {
        expect(SUFFIXES.length).toBeGreaterThan(80)
    })

    // Each form of chapter address with a pattern that reads anything after the number, so the address check alone
    // decides: under a series directory, with words in front of the chapter word, with the title in the chapter
    // segment, and a flat title-and-chapter address.
    const FORMS = [
        ["directory", (s: string) => `/manga/demo-title/chapter-30${s}`, ANY_AFTER_NUMBER],
        [
            "lead",
            (s: string) => `/manga/demo-title/read-demo-title-chapter-30${s}`,
            "^/manga/([^/]+)/[^/]*chapter-([0-9]+)[^/]*/?$"
        ],
        ["embedded", (s: string) => `/manga/demo-title-chapter-30${s}`, "^/manga/([^/]+?)-chapter-([0-9]+)[^/]*/?$"],
        ["flat", (s: string) => `/demo-title-chapter-30${s}`, "^/([^/]+?)-chapter-([0-9]+)[^/]*/?$"]
    ] as const
    const CASES = FORMS.flatMap(([form, address, anyAfter]) =>
        (["learn", "turn-on"] as const).flatMap(use =>
            SUFFIXES.map(suffix => [form, use, suffix, address, anyAfter] as const)
        )
    )

    it.each(CASES)("%s address, %s: chapter-30%s", (_form, use, suffix, address, anyAfter) => {
        const path = address(suffix)
        const shape = deriveChapterShape(path)
        const drafted = shape !== undefined && new RegExp(shape.chapterMatch).test(path)
        const accepted = seriesKeyOfChapterAddress(anyAfter, path, use) === "demo-title"
        expect(accepted).toBe(drafted)
        if (drafted) expect(seriesKeyOfChapterAddress(shape.chapterMatch, path, use)).toBe("demo-title")
    })
})

describe("a chapter title the draft reads as a title", () => {
    it.each([
        "-the-download",
        "-share-house",
        "-the-final-edit",
        "-comment-section-war",
        "-print-club",
        "-report-card",
        "-review-day",
        "-login-quest",
        "-dl-edition",
        "-the-p2-hero",
        "-pg-13-rated",
        "-pg13"
    ])("turns a site on from a read chapter chapter-30%s", suffix => {
        expect(keyOf(`/manga/demo-title/chapter-30${suffix}`, "turn-on")).toBe("demo-title")
    })

    it.each(["-the-download", "-share-house", "-the-final-edit", "-print-club", "-pg13"])(
        "learns from chapter-30%s",
        suffix => {
            expect(keyOf(`/manga/demo-title/chapter-30${suffix}`, "learn")).toBe("demo-title")
        }
    )
})

describe("page markers that are not the first page", () => {
    it.each([
        "-page-1-of-20",
        "-part-1",
        "-page-10",
        "-page-11",
        "-p10",
        "-page-1-1",
        "-p1-p2",
        "-page",
        "-p",
        "-pg13"
    ])("%s is not a first-page marker", suffix => {
        expect(isFirstPageMarker(suffix)).toBe(false)
    })

    it.each(["chapter-12-page-1-of-20", "chapter-12-page-1-the-fight"])(
        "drafts no shape from %s, so page 2 is never read as a chapter",
        own => {
            expect(deriveChapterShape(`/manga/demo-title/${own}`)).toBeUndefined()
        }
    )

    it.each(["chapter-12-page-2-of-20", "chapter-12-p2-of-20", "chapter-12-the-fight-page-2"])(
        "a titled shape does not read %s as a chapter",
        page => {
            const titled = deriveChapterShape("/manga/demo-title/chapter-4-the-big-fight")!
            expect(new RegExp(titled.chapterMatch).test(`/manga/demo-title/${page}`)).toBe(false)
        }
    )
})

describe("every spelling of a first-page marker", () => {
    it("drafts one shape", () => {
        const shapes = ["-page-1", "-p1", "-pg-1", "-page-01", "_page_1", "-Page-1", "-page-1.html"].map(
            marker => deriveChapterShape(`/manga/demo-title/chapter-12${marker}`)!.chapterMatch
        )
        expect(new Set(shapes).size).toBe(1)
    })

    it("lists every spelling and no later page", () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-12-page-1")!
        const item = new RegExp(shape.itemPattern.replace("{slug}", "demo-title"), "g")
        const html = ["-p1", "-pg-1", "-page-01", "-page-2", "-p2"]
            .map(marker => `<a href="/manga/demo-title/chapter-13${marker}">x</a>`)
            .join("")
        expect([...html.matchAll(item)].map(m => m.groups!["chapterUrl"])).toEqual([
            "/manga/demo-title/chapter-13-p1",
            "/manga/demo-title/chapter-13-pg-1",
            "/manga/demo-title/chapter-13-page-01"
        ])
    })
})

describe("the cost of the chapter ending checks on 10k addresses", () => {
    it("stays fast", () => {
        const inputs: string[] = []
        for (let i = 0; i < 10000; i++) {
            const n = i % 7
            inputs.push(
                n === 0
                    ? `/manga/demo-title/chapter-${i}-page-${"0".repeat(i % 300)}1`
                    : n === 1
                      ? `/manga/demo-title/chapter-${i}${"-p1".repeat(200)}`
                      : n === 2
                        ? `/manga/demo-title/chapter-${i}-${"1".repeat(3000)}x`
                        : n === 3
                          ? `/manga/demo-title/chapter-${i}${"-page".repeat(300)}-1`
                          : n === 4
                            ? `/manga/${"a-".repeat(500)}chapter-${i}${"_p_".repeat(300)}1`
                            : n === 5
                              ? `/manga/demo-title/chapter-${i}-p${"9".repeat(2000)}`
                              : `/manga/demo-title/chapter-${i}-the-${"pg-".repeat(300)}13`
            )
        }
        const plain = deriveChapterShape("/manga/demo-title/chapter-13")!.chapterMatch
        const first = deriveChapterShape("/manga/demo-title/chapter-13-page-1")!.chapterMatch
        const t = cpuMs()
        for (const path of inputs) {
            isFirstPageMarker(path.slice(path.lastIndexOf("chapter-") + 8))
            const own = deriveChapterShape(path)
            if (own) seriesKeyOfChapterAddress(own.chapterMatch, path, "learn")
            seriesKeyOfChapterAddress(plain, path, "learn")
            seriesKeyOfChapterAddress(first, path, "turn-on")
        }
        expect(cpuMs() - t).toBeLessThan(5000)
    })
})

describe("a page about the chapter written after its number", () => {
    it.each(["-download-zip", "-download-2", "-comments-2", "-discussion-2", "-print-version"])(
        "is never learned from chapter-12%s",
        suffix => {
            expect(keyOf(`/manga/demo-title/chapter-12${suffix}`, "learn")).toBeUndefined()
        }
    )

    it("is never learned when it is its own segment", () => {
        expect(keyOf("/manga/demo-title/chapter-12/download", "learn")).toBeUndefined()
    })
})

describe("a first-page shape reads only chapter pages", () => {
    it.each(["/manga/other/chapter-13-page-1.zip", "/manga/other/chapter-13-p1.jpg", "/manga/other/chapter-13.page1"])(
        "does not read %s",
        other => {
            const shape = deriveChapterShape("/manga/demo-title/chapter-12-page-1")!
            expect(new RegExp(shape.chapterMatch).test(other)).toBe(false)
        }
    )

    it("lists no file of the chapter", () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-12-page-1")!
        const item = new RegExp(shape.itemPattern.replace("{slug}", "demo-title"), "g")
        const html = ["-page-1.html", "-page-1.zip", "-p1.jpg"]
            .map(marker => `<a href="/manga/demo-title/chapter-13${marker}">x</a>`)
            .join("")
        expect([...html.matchAll(item)].map(m => m.groups!["chapterUrl"])).toEqual([
            "/manga/demo-title/chapter-13-page-1.html"
        ])
    })
})

describe("a site that writes pg1 on every chapter", () => {
    it("drafts a shape from chapter-12-pg1 that does not read chapter-12-pg2", () => {
        const shape = deriveChapterShape("/manga/demo-title/chapter-12-pg1")!
        expect(new RegExp(shape.chapterMatch).test("/manga/demo-title/chapter-12-pg2")).toBe(false)
    })

    it("never learns from chapter-12-pg2", () => {
        expect(keyOf("/manga/demo-title/chapter-12-pg2", "learn")).toBeUndefined()
    })

    it("still reads chapter-12-pg13 as a titled chapter", () => {
        expect(keyOf("/manga/demo-title/chapter-12-pg13", "learn")).toBe("demo-title")
    })
})

describe("a page of a chapter whose title is in the chapter segment", () => {
    it.each([
        "/manga/demo-title-chapter-12-comments",
        "/manga/demo-title-chapter-12-page-2",
        "/demo-title-chapter-12-download",
        "/demo-title-chapter-12-p2"
    ])("%s drafts no chapter shape, as the address check refuses it", path => {
        expect(keyOf(path, "learn")).toBeUndefined()
        expect(deriveChapterShape(path)).toBeUndefined()
    })
})
