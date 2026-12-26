import { describe, expect, it } from "vitest"
import {
    chapterNumberInPath,
    halfNamedBy,
    matchReadChapterId,
    misreadFrom,
    readThrough,
    realHalfOf
} from "./chapter-number"
import { chapterAddressKey, chapterPage } from "./chapter-urls"

describe("chapterNumberInPath", () => {
    it("reads the chapter keyword after a series name that starts with a number", () => {
        expect(chapterNumberInPath("/chapter/29-sai-dokushin-wa-isekai/chapter-44.2")).toBe(44.2)
        expect(chapterNumberInPath("/chapter/86-eighty-six/chapter-12")).toBe(12)
    })

    it("keeps the shapes it already read", () => {
        expect(chapterNumberInPath("/comics/some-title/chapter/129")).toBe(129)
        expect(chapterNumberInPath("/manga/x/chapter-7")).toBe(7)
        expect(chapterNumberInPath("/read/x/chapter_3.5/")).toBe(3.5)
        expect(chapterNumberInPath("/manga/x/chapter-12-5")).toBe(12.5)
    })

    it("falls back to a number followed by a word when nothing cleaner exists", () => {
        expect(chapterNumberInPath("/manga/x/chapter-1-the-beginning")).toBe(1)
    })

    it("reads the chapter, not the series number, when the chapter slug carries its own title", () => {
        expect(chapterNumberInPath("/chapter/2-5-dimensional-seduction/chapter-12-beach-episode")).toBe(12)
        expect(chapterNumberInPath("/chapter/1-2-prince/chapter-30-finale")).toBe(30)
    })

    it("reads a part of a chapter as its decimal", () => {
        expect(chapterNumberInPath("/manga/x/chapter-5-part-2")).toBe(5.2)
        expect(chapterNumberInPath("/manga/x/chapter/5-part-1")).toBe(5.1)
        expect(chapterNumberInPath("/manga/x/chapter-5-part-2-of-the-plan")).toBe(5)
    })

    it("ignores a chapter keyword in the query string", () => {
        expect(chapterNumberInPath("/manga/x/chapter-12?from=chapter-11")).toBe(12)
        expect(chapterNumberInPath("/manga/x?ref=chapter-11")).toBeUndefined()
    })

    it("does not read a chapter keyword that is part of a longer word", () => {
        expect(chapterNumberInPath("/manga/subchapter-3")).toBeUndefined()
    })

    it("does not read a hex or uuid chapter id after a bare /chapter/ segment as a chapter number", () => {
        expect(chapterNumberInPath("/series/some-title/chapter/5e8a1b2c9d0f")).toBeUndefined()
        expect(chapterNumberInPath("/series/some-title/chapter/0b6a8d55-1111-2222-3333-444444444444")).toBeUndefined()
        expect(chapterNumberInPath("/chapter/12345678-abcd-ef01-2345-6789abcdef01")).toBeUndefined()
        expect(chapterNumberInPath("/chapter/29-sai-dokushin/chapter/5e8a1b2c9d0f")).toBeUndefined()
        expect(chapterNumberInPath("/series/some-title/chapter/12-the-return")).toBe(12)
    })

    it.each([
        ["https://reader.example/manga/foo/chapter/12.html", 12],
        ["https://reader.example/manga/foo/chapter/12.5.html", 12.5],
        ["https://reader.example/manga/foo/Chapter/12.htm", 12],
        ["https://reader.example/manga/foo/chapter/12.php", 12],
        ["/manga/foo/chapter/12.", 12],
        ["/manga/foo/chapter/12!", 12],
        ["/manga/foo/chapter/12(1)", 12],
        ["/manga/foo/chapter/12~raw", 12],
        ["/manga/foo/chapter/12,5", 12],
        ["/manga/foo/chapter/12%20end", 12]
    ])("reads %s after a bare /chapter/ segment as chapter %d", (address, expected) => {
        expect(chapterNumberInPath(address)).toBe(expected)
    })

    it("tries an earlier segment when the one after a bare /chapter/ is not a number", () => {
        expect(chapterNumberInPath("/manga/x/chapter-7/chapter/read")).toBe(7)
        expect(chapterNumberInPath("/series/some-title/chapter/abc12")).toBeUndefined()
    })

    it("returns undefined when the path names no chapter", () => {
        expect(chapterNumberInPath("/manga/x")).toBeUndefined()
        expect(chapterNumberInPath("/chapter/")).toBeUndefined()
    })
})

describe("misreadFrom", () => {
    const at = (path: string) => `https://reader.example${path}`

    it.each([
        ["/manga/x/chapter-6-2024-01-05", 6.2024, 6, "date"],
        ["/manga/x/chapter-06_2024_1_5/", 6.2024, 6, "date"],
        ["/x-chapter-14-2-years-later", 14.2, 14, "title"],
        ["/manga/x/ep-3-10-little-words/viewer", 3.1, 3, "title"],
        ["/manga/x/chapter-6-2024-the-return", 6.2024, 6, "digits"],
        ["/manga/x/chapter-12-5-the-title", 12.5, 12, "title"],
        ["/manga/x/chapter-12-105", 12.105, 12, "digits"],
        ["/manga/x/c12-105/", 12.105, 12, "digits"],
        ["/manga/x/12-105", 12.105, 12, "digits"],
        ["/manga/7-12-things/chapter-7-12-more", 7.12, 7, "title"],
        ["/manga/x/chapter-1_5-read-online/1", 1.5, 1, "title"],
        ["/x-chapter-1-5-read-online/1", 1.5, 1, "title"]
    ])("%s read as %d is a misreading of %d (%s)", (path, wrong, right, kind) => {
        expect(misreadFrom(at(path), wrong, right)).toBe(kind)
    })

    it.each([
        ["/manga/x/chapter-12-5", 12.5, 12],
        ["/manga/x/chapter-12-5/", 12.5, 12],
        ["/manga/x/chapter-12-5.html", 12.5, 12],
        ["/manga/x/chapter-12.5-the-end", 12.5, 12],
        ["/manga/x/chapter-14-2-years-later", 14.3, 14],
        ["/manga/x/chapter-14-2-years-later", 14.2, 13],
        ["/manga/x/chapter-14-2-years-later", 14, 14],
        ["/manga/x/chapter-12-5/2", 12.5, 12],
        ["/manga/episode-2-5-demo/2", 2.5, 2],
        ["/chapter/episode-2-5-demo/2", 2.5, 2],
        ["/episode-2-5-demo/2", 2.5, 2],
        ["/manga/x/chapter-112-105", 12.105, 12],
        ["/manga/x/chapter-12-1055", 12.105, 12],
        ["/manga/x/5e8a14-2-years-later", 14.2, 14],
        ["/manga/x/0b6a8d55-1111-2222-3333-444444444444", 55.1111, 55]
    ])("%s read as %d is not a misreading of %d", (path, wrong, right) => {
        expect(misreadFrom(at(path), wrong, right)).toBeUndefined()
    })

    it("does not read an address that is not one", () => {
        expect(misreadFrom("chapter-6-2024-01-05", 6.2024, 6)).toBeUndefined()
    })
})

// The reader's own page can list 2,000 links with an address of 2,048 characters each.
describe("addresses full of numbers and slashes", () => {
    it.each(["a1-5-", "1-5-", "ch-1-5-", "/ch-1-5", "1-part-1-", "1,1", "/"])("are read quickly: %s", text => {
        const addresses = Array.from(
            { length: 500 },
            (_, at) => `https://reader.example/manga/demo/${text.repeat(1900 / text.length)}chapter-1-5-t${at}`
        )
        const readers: [string, (address: string) => unknown][] = [
            ["misreadFrom", address => misreadFrom(address, 1.5, 1)],
            ["halfNamedBy", address => halfNamedBy("Chapter 1.5", address, 1)],
            ["chapterNumberInPath", chapterNumberInPath],
            ["chapterPage", chapterPage],
            ["chapterPage, at any page", address => chapterPage(address, { atAnyPage: true })],
            ["chapterAddressKey", chapterAddressKey]
        ]
        for (const [name, read] of readers) {
            const started = process.cpuUsage()
            addresses.forEach(address => read(address))
            expect(process.cpuUsage(started).user / 1000, name).toBeLessThan(500)
        }
    })
})

describe("halfNamedBy", () => {
    const at = (path: string) => `https://reader.example${path}`

    it.each([
        ["/manga/x/chapter-13-1-the-gate", "Chapter 13.1 (14.2 MB)", 13.1],
        ["/manga/x/chapter-13-1-the-gate", "13.1 Minor Troubles", 13.1],
        ["/manga/x/chapter-13-1-the-gate", "13.1 K-Day", 13.1],
        ["/manga/2-5-dimensional-demo/chapter-13-1-the-gate", "2.5 Dimensional Demo Chapter 13.1", 13.1],
        ["/2-5-dimensional-demo-chapter-13-1-the-gate", "Chapter 13.1", 13.1],
        ["/2-5-dimensional-demo-chapter-2-1-the-gate", "2.5 Dimensional Demo Chapter 2.1", 2.1]
    ])("%s with '%s' is %d", (path, label, half) => {
        expect(halfNamedBy(label, at(path), Math.trunc(half))).toBe(half)
    })

    it.each([
        ["/manga/2-5-dimensional-demo/chapter-2", 2],
        ["/manga/2-5-dimensional-demo/chapter-2-the-start", 2],
        ["/manga/2-5-dimensional-demo/2", 2],
        ["/manga/2-5-dimensional-demo/2-the-start", 2],
        ["/manga/2-5-dimensional-demo/chapter-2/1", 2],
        ["/2-5-dimensional-demo-chapter-2", 2],
        ["/2-5-dimensional-demo-chapter-13-the-gate", 13],
        ["/title/2-5-dimensional-demo/chapter/9475193", 9475193]
    ])("the name of the series says nothing about %s", (path, read) => {
        expect(halfNamedBy("2.5 Dimensional Demo", at(path), read)).toBeUndefined()
    })

    it.each([
        ...["14.2 MB", "14.2MB", "14.2K views", "Chapter 14 (14.2 MB)"],
        ...["14.2 MiB", "14,2 МБ", "14.2 min", "14,2 мин"]
    ])("'%s' is a size, a count or a time", label => {
        expect(halfNamedBy(label, at("/manga/x/chapter-14-2-years-later"), 14)).toBeUndefined()
    })
})

describe("matchReadChapterId", () => {
    const chapters = [
        { id: "c1", sortKey: 1 },
        { id: "c101", sortKey: 101 },
        { id: "c102", sortKey: 102 }
    ]

    it("returns the exact chapter for a matching read number", () => {
        expect(matchReadChapterId(chapters, 101)).toBe("c101")
    })

    it("returns the furthest chapter at or below a coarser read number", () => {
        // Read 101.5 but the new mirror only has whole chapters - never over-claim.
        expect(matchReadChapterId(chapters, 101.5)).toBe("c101")
    })

    it("returns undefined when no read number is known", () => {
        expect(matchReadChapterId(chapters, undefined)).toBeUndefined()
        expect(matchReadChapterId(chapters, null)).toBeUndefined()
    })

    it("returns undefined when every chapter is beyond the read position", () => {
        expect(matchReadChapterId([{ id: "c5", sortKey: 5 }], 1)).toBeUndefined()
    })

    it("ignores unnumbered (non-finite sortKey) chapters", () => {
        const withOneshot = [
            { id: "one", sortKey: Number.POSITIVE_INFINITY },
            { id: "c3", sortKey: 3 }
        ]
        expect(matchReadChapterId(withOneshot, 3)).toBe("c3")
    })
})

describe("a number that follows the chapter number", () => {
    it.each([
        ["/manga/demo/chapter-14-2-years-later", 14],
        ["/manga/demo/chapter-12-5-the-title", 12],
        ["/manga/demo/chapter-12-5-eng-li", 12.5],
        ["/manga/demo/chapter-12-5-Bonus", 12.5],
        ["/chapter/12-5-RAW", 12.5],
        ["/manga/demo/chapter-12-5-2024-01-05", 12.5],
        ["/chapter/12-5", 12.5],
        ["/chapter/12-5-the-return", 12]
    ])("%s is chapter %d", (path, number) => {
        expect(chapterNumberInPath(path)).toBe(number)
    })
})

describe("realHalfOf", () => {
    const at = (path: string) => `https://reader.example/manga/x/${path}`
    const row = (sortKey: number, path: string) => ({ sortKey, url: at(path) })
    const half = row(12.5, "chapter-12-5-the-extra")

    it("is the row that has the half number at this address when another address is the whole chapter", () => {
        expect(realHalfOf(half.url, 12, [row(12, "chapter-12-the-middle"), half])).toBe(half)
        expect(realHalfOf(`${half.url}/`, 12, [half, row(12, "chapter-12")])).toBe(half)
    })

    it("is the row that says 12.5 with nothing beside it", () => {
        expect(realHalfOf(half.url, 12, [row(11, "chapter-11"), half])).toBe(half)
    })

    it("is the row the site's list named so, and not one with a name made from its number", () => {
        const listed = { ...row(12.1, "chapter-12-1-the-gate"), id: "x:chapter:demo:12.1" }
        const named = { ...listed, title: "Chapter 12.1 - The Gate" }
        expect(realHalfOf(listed.url, 12, [named])).toBe(named)
        for (const title of ["Ch.12.1", "Ch.12.1 - The Gate", "The Gate", "Chapter 12", "Chapter 12.2"]) {
            expect(realHalfOf(listed.url, 12, [{ ...listed, title }]), title).toBeUndefined()
        }
        const visited = { ...named, id: "x:manga:demo:ext:ch-12.1", title: "Chapter 12.1" }
        expect(realHalfOf(listed.url, 12, [visited])).toBeUndefined()
    })

    const part = row(12.2, "chapter-12-2-years-later")
    it.each([
        ["no row is the whole chapter", [row(11, "chapter-11"), part]],
        ["the whole one is at the same address", [row(12, "chapter-12-2-years-later"), part]],
        [
            "the whole one is the same page shown another way",
            [row(12, "chapter-12-2-years-later/?style=list#page-2"), part]
        ]
    ])("is not a part when %s", (_why, rows) => {
        expect(realHalfOf(part.url, 12, rows)).toBeUndefined()
    })

    it.each([
        ["no row has the half number", [row(12, "chapter-12")]],
        ["another address has the half number", [row(12, "chapter-12"), row(12.5, "chapter-12-5-another")]],
        ["the row has another part", [row(12, "chapter-12"), row(12.6, "chapter-12-5-the-extra")]]
    ])("is nothing when %s", (_why, rows) => {
        expect(realHalfOf(half.url, 12, rows)).toBeUndefined()
    })

    it.each([
        ["a date", 12.2024, "chapter-12-2024-01-05"],
        ["three digits", 12.105, "chapter-12-105"]
    ])("is never %s", (_what, wrong, path) => {
        expect(realHalfOf(at(path), 12, [row(12, "chapter-12"), row(wrong, path)])).toBeUndefined()
    })
})

describe("readThrough", () => {
    const at = (path: string) => `https://reader.example/manga/x/${path}`
    const row = (sortKey: number, path: string) => ({ sortKey, url: at(path) })
    const titled = row(14, "chapter-14-2-years-later")
    const dated = row(6, "chapter-6-2024-01-05")
    const upTo = (chapter: typeof titled, latest: number | undefined, read?: number, rows: (typeof titled)[] = []) =>
        readThrough(chapter, { latestChapterNumber: latest, lastReadChapterNumber: read }, async () => rows)

    it("is the latest number when this address was misread as it", async () => {
        expect(await upTo(titled, 14.2, 13)).toBe(14.2)
        expect(await upTo(dated, 6.2024)).toBe(6.2024)
        expect(await upTo(titled, 14.2, 13, [titled, row(14.2, "chapter-14-2-years-later/")])).toBe(14.2)
    })

    it.each([
        ["the latest is a later chapter", 15],
        ["it is another part", 14.5],
        ["it is this chapter", 14],
        ["it is not known", undefined]
    ])("is the chapter's own number when %s", async (_why, latest) => {
        expect(await upTo(titled, latest, 13)).toBe(14)
    })

    it("is its own number while another chapter up to the latest is unread", async () => {
        const part = row(14.1, "chapter-14-1")
        expect(await upTo(titled, 14.2, 13, [part])).toBe(14)
        expect(await upTo(titled, 14.2, 14.1, [part])).toBe(14.2)
        expect(await upTo(titled, 14.2, 14, [row(14.2, "chapter-14-2")])).toBe(14)
    })

    it("is its own number for the whole chapter beside a half", async () => {
        expect(await upTo(row(12, "chapter-12-the-middle"), 12.5, 11)).toBe(12)
        expect(await upTo(row(12, "chapter-12"), 12.5, 11)).toBe(12)
    })
})
