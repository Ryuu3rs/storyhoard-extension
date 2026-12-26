import { describe, expect, it } from "vitest"
import { addressNumberText } from "./address-number"
import { cpuMs } from "./cpu-time.test-support"
import {
    chapterOfPage,
    deriveChapterShape,
    draftProfileFromChapterPage,
    firstPagesOf,
    showsLaterPage,
    type CaptureSignals
} from "./draft"

const pageAt = (path: string, page: Partial<CaptureSignals> = {}): CaptureSignals =>
    ({ url: `https://reader.example${path}`, links: [], images: [], ...page }) as CaptureSignals

describe("firstPagesOf", () => {
    it.each([
        ["/manga/lantern/chapter-5/3", ["/manga/lantern/chapter-5/1", "/manga/lantern/chapter-5"]],
        ["/manga/lantern/chapter-5/page-3", ["/manga/lantern/chapter-5/page-1", "/manga/lantern/chapter-5"]],
        ["/manga/lantern/chapter-5/page/3/", ["/manga/lantern/chapter-5/page/1", "/manga/lantern/chapter-5"]],
        ["/manga/lantern/chapter-5/3.html", ["/manga/lantern/chapter-5/1.html", "/manga/lantern/chapter-5"]],
        ["/manga/lantern/86/3", ["/manga/lantern/86/1", "/manga/lantern/86"]],
        ["/manga/lantern/chapter-5", []],
        ["/manga/lantern", []],
        ["/3", []],
        ["/", []]
    ])("of %s", (path, first) => {
        expect(firstPagesOf(path)).toEqual(first)
    })
})

describe("chapterOfPage", () => {
    it.each([
        ["/manga/lantern/86/3", "/manga/lantern", "/manga/lantern/86"],
        ["/en/manga/lantern/86-5/12/", "/en/manga/lantern", "/en/manga/lantern/86-5"],
        ["/manga/drama/lantern/86/3", "/manga/drama/lantern", "/manga/drama/lantern/86"],
        ["/manga/it/86/3", "/manga/it", "/manga/it/86"]
    ])("%s can be a page of a chapter", (path, series, chapter) => {
        expect(chapterOfPage(path)).toEqual({ series, folder: series, chapter })
    })

    it.each(["en", "fr", "pt-br"])("behind the language %s it is a page or a volume of the same series", language => {
        const folder = `/read/lantern/${language}`
        expect(chapterOfPage(`${folder}/2/3`)).toEqual({ series: "/read/lantern", folder, chapter: `${folder}/2` })
    })

    it.each([
        ["/manga/lantern/chapter-5/3", "says itself that it is one"],
        ["/manga/lantern/volume-2/8/3", "says itself that it is one"],
        ["/manga/lantern/volume-2/8", "has a volume"],
        ["/toon/lantern/season-2/8", "has a season"],
        ["/read/lantern/en/0/14/3", "has a volume without a word"],
        ["/read/en/2/3", "has its language where a series would be"],
        ["/manga/86/3", "has its series right under the folder of the site"],
        ["/manga/drama/86/3", "has its series under a genre"],
        ["/manga/list/86/3", "has its series under a folder of the site"],
        ["/lantern/86/3", "is in no folder that holds series"],
        ["/manga/lantern/2024/3", "has too high a number for a chapter"],
        ["/manga/lantern/86/1234", "has too high a number for a page"],
        ["/manga/lantern/86", "has one number"]
    ])("%s cannot: it %s", path => {
        expect(chapterOfPage(path)).toBeUndefined()
    })
})

describe("showsLaterPage", () => {
    const path = "/manga/lantern/86/3"
    const says = (page: Partial<CaptureSignals>, at = path) => showsLaterPage(pageAt(at, page))
    const link = (href: string, text: string) => ({ links: [{ href, text }] })

    it.each<[string, Partial<CaptureSignals>, boolean | undefined]>([
        ["its title names the chapter", { docTitle: "Lantern Chapter 86 - Page 3" }, true],
        ["its title names the last number", { docTitle: "Eighty-Six Chapter 3" }, false],
        ["its list has the chapter selected", { activeChapterText: "Ch. 86", docTitle: "Lantern 3" }, true],
        ["its title names a chapter of another number", { docTitle: "Lantern Chapter 7" }, undefined],
        ["its title has a number without a word", { docTitle: "Lantern 86" }, undefined],
        ["it links to chapters of the series", link("/manga/lantern/85", "Chapter 85"), true],
        ["it links to first pages of chapters", link("/manga/lantern/85/1", "Chapter 85"), true],
        ["it links to chapters of the number", link("/manga/lantern/86/2", "Chapter 2"), false],
        ["it links to pages by their number", link("/manga/lantern/86/2", "2"), undefined],
        ["it links to chapters of another series", link("/manga/harbor/85", "Chapter 85"), undefined],
        ["it says nothing", {}, undefined]
    ])("when %s", (_, page, expected) => {
        expect(says(page)).toBe(expected)
    })

    it.each<[string, Partial<CaptureSignals>, boolean | undefined]>([
        ["its title names the first number", { docTitle: "Lantern Chapter 2" }, true],
        ["its title names the last number", { docTitle: "Lantern Vol. 2 Chapter 3" }, false],
        ["it links to chapters without a volume", link("/read/lantern/en/4", "Chapter 4"), true],
        ["it links to chapters of volumes", link("/read/lantern/en/1/9", "Chapter 9"), false],
        ["it links to a chapter of the number of its volume", link("/read/lantern/en/1/1", "Chapter 1"), undefined],
        ["it links to chapters in another language", link("/read/lantern/fr/4", "Chapter 4"), undefined],
        ["it says nothing", {}, undefined]
    ])("behind a language when %s", (_, page, expected) => {
        expect(says(page, "/read/lantern/en/2/3")).toBe(expected)
    })

    it("knows a half chapter by its own number or the whole one", () => {
        expect(says({ docTitle: "Lantern Chapter 11.5" }, "/manga/lantern/11-5/3")).toBe(true)
        expect(says({ docTitle: "Lantern Chapter 11" }, "/manga/lantern/11-5/3")).toBe(true)
    })

    it("cannot tell page 5 of chapter 5 by its number", () => {
        expect(says({ docTitle: "Lantern Chapter 5" }, "/manga/lantern/5/5")).toBeUndefined()
    })
})

describe("a volume without a word", () => {
    it.each<[string, string, number]>([
        ["/read/lantern/en/0/14", "lantern", 14],
        ["/read/lantern/en/12/140/3", "lantern", 140],
        ["/manga/drama/en/2/3", "2", 3]
    ])("%s is chapter %s of %s", (path, slug, number) => {
        const shape = deriveChapterShape(path)
        expect([shape?.slug, Number(shape && addressNumberText(shape.chapterMatch, path))]).toEqual([slug, number])
    })

    it("costs in step with the length of the address", () => {
        const path = `/read/lantern${"/en/0".repeat(400)}/14`
        let best = Infinity
        for (let run = 0; run < 5; run++) {
            const started = cpuMs()
            chapterOfPage(path)
            deriveChapterShape(path)
            best = Math.min(best, cpuMs() - started)
        }
        expect(best).toBeLessThan(100)
    })

    // Another address each time: a pattern built once before is quick.
    it.each(["/en/0", "/vol-1", "/vol-1/en", "/vol-1/issue", "/en/issue"])(
        "costs little when the address is a new one, with many of %s",
        folders => {
            let best = Infinity
            for (let run = 0; run < 3; run++) {
                const started = cpuMs()
                deriveChapterShape(`/read/lantern${folders.repeat(150 + run)}/chapter-14`)
                best = Math.min(best, cpuMs() - started)
            }
            expect(best).toBeLessThan(100)
        }
    )
})

describe("a chapter page drafted from a later page", () => {
    it.each(["/manga/lantern/chapter-5/3", "/manga/lantern/chapter-5/page-3", "/read/lantern/volume-2/8/3"])(
        "%s has the first page as its own",
        path => {
            const { firstPage } = deriveChapterShape(path)!
            expect(firstPage).toBe(firstPagesOf(path)[0])
            expect(deriveChapterShape(firstPage)!.firstPage).toBe(firstPage)
        }
    )

    it("reads every chapter of a site of bare numbers as from its first page", () => {
        const { profile } = draftProfileFromChapterPage(pageAt("/manga/lantern/86/1"), true)!
        const chapter = new RegExp((profile.match as { chapter: string }).chapter)
        expect(chapter.exec("/manga/lantern/86")?.slice(1, 3)).toEqual(["lantern", "86"])
        expect(chapter.exec("/manga/harbor/7/1")?.slice(1, 3)).toEqual(["harbor", "7"])
        expect(chapter.test("/manga/lantern/86/3")).toBe(false)
    })
})
