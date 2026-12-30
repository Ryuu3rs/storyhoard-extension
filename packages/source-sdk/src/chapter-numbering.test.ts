import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import {
    ADDRESS_DECIMAL,
    UNNUMBERED_SORT_KEY,
    addressDecimalText,
    assignListSortKeys,
    chapterNumberKey,
    halvesByEnding,
    isNumberedChapter,
    isPlainerAddress,
    latestNumberedChapter,
    withoutStrayNumbers,
    parseChapterLabel,
    parseChapterNumber,
    partNumbersIn
} from "./chapter-numbering"

describe("parseChapterLabel", () => {
    it.each([
        ["Ch. 86", 86],
        ["Chapter 70", 70],
        ["chapter 70", 70],
        ["CH.86", 86],
        ["Ch.10.5", 10.5],
        ["Episode 12", 12],
        ["Ep. 3", 3],
        ["Issue 7", 7],
        ["#86", 86],
        ["No. 5", 5],
        ["Solo Leveling - Chapter 70", 70],
        ["Chapter 0", 0],
        ["Kaiju No. 8 Chapter 110", 110],
        ["Kaiju No. 8 - Chapter 13", 13],
        ["The #1 Hunter Chapter 50", 50],
        ["Hero Issue 3 Episode 12", 12],
        ["Hunter No. 6 第15话", 15],
        ["No. 12 - Kaiju No. 8", 12]
    ])("reads %j as chapter %d", (text, number) => {
        const label = parseChapterLabel(text)
        expect(label.kind).toBe("chapter")
        expect(label.number).toBe(number)
        expect(label.raw).toBe(text)
    })

    it("reads a volume label as kind volume only when it names no chapter", () => {
        expect(parseChapterLabel("Vol. 3")).toMatchObject({ kind: "volume", number: 3 })
        expect(parseChapterLabel("Volume 12.5")).toMatchObject({ kind: "volume", number: 12.5 })
    })

    it("reads the chapter, not the volume, when a label names both", () => {
        expect(parseChapterLabel("Vol.2 Ch.9")).toMatchObject({ kind: "chapter", number: 9 })
        expect(parseChapterLabel("#15 - Vol.3 - Chapter 15")).toMatchObject({ kind: "chapter", number: 15 })
        expect(parseChapterLabel("#26.2 - Vol.4 - Chapter 26.209-12-2022")).toMatchObject({
            kind: "chapter",
            number: 26.2
        })
        expect(parseChapterLabel("Volume 6 Chapter 31.1")).toMatchObject({ kind: "chapter", number: 31.1 })
    })

    it("never reads a date written after the chapter number as part of it", () => {
        for (const text of [
            "Chapter 20 1-17-2020",
            "Chapter 20 - 2020-01-17",
            "Chapter 20 01/17/2020",
            "Chapter 20 Jan 17, 2020",
            "Chapter 20 17.01.2020",
            "Ch.20 2023-12-25",
            "Episode 20 2024.03.01",
            "#20 - Chapter 201-17-2020"
        ]) {
            expect(parseChapterLabel(text), text).toMatchObject({ kind: "chapter", number: 20 })
        }
    })

    it("reads season-episode as kind season with the episode as the number", () => {
        expect(parseChapterLabel("S2E5")).toMatchObject({ kind: "season", number: 5 })
        expect(parseChapterLabel("Season 1 x 12")).toMatchObject({ kind: "season", number: 12 })
        expect(parseChapterLabel("s3·4")).toMatchObject({ kind: "season", number: 4 })
    })

    it("falls back to a bare leading or trailing number", () => {
        expect(parseChapterLabel("86")).toMatchObject({ kind: "chapter", number: 86 })
        expect(parseChapterLabel("86 - The Return")).toMatchObject({ kind: "chapter", number: 86 })
        expect(parseChapterLabel("Solo Leveling 86")).toMatchObject({ kind: "chapter", number: 86 })
        expect(parseChapterLabel("12.5")).toMatchObject({ kind: "chapter", number: 12.5 })
    })

    it("treats a bare internal-id sized integer as unreliable with no number", () => {
        const label = parseChapterLabel("9475194")
        expect(label.kind).toBe("unreliable")
        expect(label.number).toBeUndefined()
        expect(parseChapterLabel("123456789012345")).toMatchObject({ kind: "unreliable" })
        expect(parseChapterLabel("100000").number).toBeUndefined()
        expect(parseChapterLabel("99999").number).toBe(99999)
    })

    it("returns no number for empty or numberless text, never 0", () => {
        for (const text of ["", "   ", "Extra", "Oneshot", "Prologue"]) {
            const label = parseChapterLabel(text)
            expect(label.number).toBeUndefined()
            expect(label.raw).toBe(text)
        }
    })

    it("does not read a number out of the middle of a word", () => {
        expect(parseChapterLabel("Step 5").number).toBe(5)
        expect(parseChapterLabel("Epic").number).toBeUndefined()
        expect(parseChapterLabel("R2D2 returns").number).toBeUndefined()
    })

    it("is unicode-aware", () => {
        expect(parseChapterLabel("CH. 86 - Épisode final")).toMatchObject({ number: 86 })
        expect(parseChapterLabel("Étape 4").number).toBe(4)
    })

    it.each([
        ["第9话", 9],
        ["第09話", 9],
        ["第12章", 12],
        ["第10.5话", 10.5],
        ["9話", 9],
        ["第3回", 3],
        ["第100集", 100],
        ["제9화", 9],
        ["9화", 9],
        ["第１２話", 12],
        ["第１２．５話", 12.5],
        ["Demo Series - 第01話 - Comics Site", 1],
        ["演示漫画/第01話", 1],
        ["第2季 第5话", 5],
        ["第3卷 第12话", 12]
    ])("reads the CJK label %j as chapter %d", (text, number) => {
        expect(parseChapterLabel(text)).toMatchObject({ kind: "chapter", number })
    })

    it("reads a CJK volume label as kind volume only when it names no chapter", () => {
        expect(parseChapterLabel("第3卷")).toMatchObject({ kind: "volume", number: 3 })
        expect(parseChapterLabel("3巻")).toMatchObject({ kind: "volume", number: 3 })
        expect(parseChapterLabel("3권")).toMatchObject({ kind: "volume", number: 3 })
    })

    it("needs the CJK counter word, and never reads an id-sized number from one", () => {
        expect(parseChapterLabel("番外篇").number).toBeUndefined()
        expect(parseChapterLabel("第一话").number).toBeUndefined()
        expect(parseChapterLabel("演示漫画 2024年").number).toBeUndefined()
        expect(parseChapterLabel("第9475194话")).toMatchObject({ kind: "unreliable" })
    })

    it("prefers the 第N form over a count earlier in the label, and never starts a bare form inside a word", () => {
        expect(parseChapterLabel("全100话 第5话")).toMatchObject({ kind: "chapter", number: 5 })
        expect(parseChapterLabel("演示漫画 100回目 - 第5話")).toMatchObject({ kind: "chapter", number: 5 })
        expect(parseChapterLabel("全100话 第3卷")).toMatchObject({ kind: "volume", number: 3 })
        expect(parseChapterLabel("演示漫画9话").number).toBeUndefined()
    })

    it("folds only full-width digits, not fractions, superscripts or circled digits", () => {
        expect(parseChapterLabel("Chapter 10½")).toMatchObject({ kind: "chapter", number: 10 })
        expect(parseChapterLabel("Chapter 5²")).toMatchObject({ kind: "chapter", number: 5 })
        expect(parseChapterLabel("Episode ⑤").number).toBeUndefined()
        expect(parseChapterLabel("Vol ½").number).toBeUndefined()
    })

    it("stays fast on a hostile very long input", () => {
        const started = cpuMs()
        parseChapterLabel(`${"9".repeat(50_000)} ${"ch ".repeat(10_000)}`)
        expect(cpuMs() - started).toBeLessThan(200)
    })
})

describe("UNNUMBERED_SORT_KEY", () => {
    it("is +Infinity so an unnumbered chapter sorts last, never before Chapter 1", () => {
        expect(UNNUMBERED_SORT_KEY).toBe(Number.POSITIVE_INFINITY)
    })
})

describe("parseChapterNumber", () => {
    it("returns undefined (never 0) for unparseable input", () => {
        expect(parseChapterNumber("Extra")).toBeUndefined()
        expect(parseChapterNumber("Oneshot")).toBeUndefined()
        expect(parseChapterNumber("")).toBeUndefined()
        expect(parseChapterNumber(null)).toBeUndefined()
        expect(parseChapterNumber(undefined)).toBeUndefined()
        expect(parseChapterNumber("abc")).toBeUndefined()
    })

    it("returns 0 only for a literal 0 (a genuine Chapter 0)", () => {
        expect(parseChapterNumber("0")).toBe(0)
        expect(parseChapterNumber("0.0")).toBe(0)
    })

    it("parses integers and decimals", () => {
        expect(parseChapterNumber("1")).toBe(1)
        expect(parseChapterNumber("12")).toBe(12)
        expect(parseChapterNumber("1.5")).toBe(1.5)
    })

    it("parses a leading number out of trailing junk (parseFloat semantics)", () => {
        expect(parseChapterNumber("3 extra")).toBe(3)
    })
})

it("chapterNumberKey writes one chapter one way, and keeps part 10 beside part 1 and 00 beside 0", () => {
    const keys = ["10", "010", "10.0", "0010.00", "100", "0", "0.0", "00", "0.5", "00.5", "13.1", "13.10", "13.01"]
    expect(keys.map(chapterNumberKey)).toEqual([
        ...["10", "10", "10", "10", "100", "0", "0", "00", "0.5", "0.5"],
        ...["13.1", "13.10", "13.01"]
    ])
})

describe("assignListSortKeys", () => {
    const num = (x: number | undefined) => x

    it("maps a parseable oldest-first ascending list to its numbers", () => {
        const items = [1, 2, 3]
        expect(assignListSortKeys(items, num, "oldest-first")).toEqual([1, 2, 3])
    })

    it("maps a parseable newest-first descending list back to its numbers in document order", () => {
        const items = [3, 2, 1]
        expect(assignListSortKeys(items, num, "newest-first")).toEqual([3, 2, 1])
    })

    it("interpolates a single unnumbered entry between its neighbours (oldest-first)", () => {
        // document order: 1, 2, <extra>, 3
        const items: (number | undefined)[] = [1, 2, undefined, 3]
        const keys = assignListSortKeys(items, num, "oldest-first")
        expect(keys[0]).toBe(1)
        expect(keys[1]).toBe(2)
        expect(keys[2]).toBeGreaterThan(2)
        expect(keys[2]).toBeLessThan(3)
        expect(keys[3]).toBe(3)
    })

    it("interpolates in a newest-first document, keeping the entry between its real neighbours", () => {
        // document order (newest first): 3, <extra>, 2, 1
        const items: (number | undefined)[] = [3, undefined, 2, 1]
        const keys = assignListSortKeys(items, num, "newest-first")
        expect(keys[0]).toBe(3)
        expect(keys[3]).toBe(1)
        expect(keys[2]).toBe(2)
        // the extra sits (chronologically) between Chapter 2 and Chapter 3
        expect(keys[1]).toBeGreaterThan(2)
        expect(keys[1]).toBeLessThan(3)
    })

    it("keeps multiple unnumbered entries in a run ordered and distinct", () => {
        // document order (oldest-first): 3, <a>, <b>, 4
        const items: (number | undefined)[] = [3, undefined, undefined, 4]
        const keys = assignListSortKeys(items, num, "oldest-first")
        expect(keys[0]).toBe(3)
        expect(keys[3]).toBe(4)
        expect(keys[1]).toBeCloseTo(3.001)
        expect(keys[2]).toBeCloseTo(3.002)
        expect(keys[1]).toBeLessThan(keys[2]!)
        expect(keys[2]).toBeLessThan(4)
    })

    it("handles an all-unparseable list without any 0 collapse", () => {
        const items: (number | undefined)[] = [undefined, undefined, undefined]
        const keys = assignListSortKeys(items, num, "oldest-first")
        // no real chapter seen yet, so they walk 0.001, 0.002, 0.003 - strictly
        // increasing and never a bare 0.
        expect(keys).toEqual([0.001, 0.002, 0.003])
        expect(keys.every(k => k > 0)).toBe(true)
    })

    it("sorts a leading unnumbered entry BELOW a first real Chapter 0 (negative epsilon)", () => {
        // oldest-first: <Prologue>, 0, 1. The prologue precedes the first real chapter, which
        // is 0 - it must sort below 0, not at 0.001 (which would put it above Chapter 0).
        const items: (number | undefined)[] = [undefined, 0, 1]
        const keys = assignListSortKeys(items, num, "oldest-first")
        expect(keys[0]!).toBeLessThan(0)
        expect(keys[1]).toBe(0)
        expect(keys[2]).toBe(1)
    })

    it("keeps a leading unnumbered entry below a first real chapter >= 1", () => {
        const items: (number | undefined)[] = [undefined, 1, 2]
        const keys = assignListSortKeys(items, num, "oldest-first")
        expect(keys[0]!).toBeLessThan(1)
        expect(keys[1]).toBe(1)
        expect(keys[2]).toBe(2)
    })

    it("treats a non-finite getNumber result (NaN/Infinity) as unnumbered, never a sortKey", () => {
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
            const items: (number | undefined)[] = [1, bad as unknown as number, 3]
            const keys = assignListSortKeys(items, x => x, "oldest-first")
            expect(keys.every(k => Number.isFinite(k))).toBe(true)
            expect(keys[0]).toBe(1)
            // the poisoned entry interpolates off Chapter 1, and Chapter 3 stays real.
            expect(keys[1]!).toBeGreaterThan(1)
            expect(keys[1]!).toBeLessThan(3)
            expect(keys[2]).toBe(3)
        }
    })

    it("handles a single numbered item", () => {
        expect(assignListSortKeys([7], num, "oldest-first")).toEqual([7])
    })

    it("handles a single unnumbered item", () => {
        expect(assignListSortKeys([undefined], num, "oldest-first")).toEqual([0.001])
    })

    it("interpolates each of several unnumbered runs at their own real position", () => {
        // oldest-first: 1, 2, 3, <extraA>, <extraB>, 4, <extraC>, 5
        const items: (number | undefined)[] = [1, 2, 3, undefined, undefined, 4, undefined, 5]
        const keys = assignListSortKeys(items, num, "oldest-first")
        expect(keys[3]).toBeGreaterThan(3)
        expect(keys[3]).toBeLessThan(4)
        expect(keys[4]).toBeGreaterThan(keys[3]!)
        expect(keys[4]).toBeLessThan(4)
        expect(keys[6]).toBeGreaterThan(4)
        expect(keys[6]).toBeLessThan(5)
        expect(keys.map(Math.floor)).toEqual([1, 2, 3, 3, 3, 4, 4, 5])
    })
})

describe("isNumberedChapter", () => {
    it("is true for finite numbers, including 0 (a genuine Chapter 0)", () => {
        expect(isNumberedChapter(0)).toBe(true)
        expect(isNumberedChapter(1)).toBe(true)
        expect(isNumberedChapter(1.5)).toBe(true)
    })

    it("is false for the UNNUMBERED_SORT_KEY sentinel and any other non-finite value", () => {
        expect(isNumberedChapter(UNNUMBERED_SORT_KEY)).toBe(false)
        expect(isNumberedChapter(Number.POSITIVE_INFINITY)).toBe(false)
        expect(isNumberedChapter(Number.NEGATIVE_INFINITY)).toBe(false)
        expect(isNumberedChapter(Number.NaN)).toBe(false)
    })

    it("is false for null/undefined", () => {
        expect(isNumberedChapter(null)).toBe(false)
        expect(isNumberedChapter(undefined)).toBe(false)
    })
})

describe("latestNumberedChapter", () => {
    it("returns the chapter with the highest finite sortKey", () => {
        const chapters = [{ sortKey: 1 }, { sortKey: 3 }, { sortKey: 2 }]
        expect(latestNumberedChapter(chapters)).toEqual({ sortKey: 3 })
    })

    it("ignores an unnumbered (Infinity) chapter even when it would otherwise win", () => {
        const chapters = [{ sortKey: 1 }, { sortKey: 2 }, { sortKey: UNNUMBERED_SORT_KEY }]
        expect(latestNumberedChapter(chapters)).toEqual({ sortKey: 2 })
    })

    it("returns undefined when nothing is numbered - not the first chapter or the unnumbered one", () => {
        const chapters = [{ sortKey: UNNUMBERED_SORT_KEY }, { sortKey: UNNUMBERED_SORT_KEY }]
        expect(latestNumberedChapter(chapters)).toBeUndefined()
    })

    it("returns undefined for an empty list", () => {
        expect(latestNumberedChapter([])).toBeUndefined()
    })

    it("returns a genuine Chapter 0 rather than treating it as falsy/absent", () => {
        const chapters = [{ sortKey: UNNUMBERED_SORT_KEY }, { sortKey: 0 }]
        expect(latestNumberedChapter(chapters)).toEqual({ sortKey: 0 })
    })
})

describe("isPlainerAddress with a number in the series name", () => {
    const at = (chapter: string) => `https://reader.example/manga/2-5-dimension-demo/chapter-${chapter}`
    it("compares only what follows the series", () => {
        expect(isPlainerAddress(at("2"), at("2-5-the-title"), 2)).toBe(true)
        expect(isPlainerAddress(at("2-5-the-title"), at("2"), 2)).toBe(false)
        expect(isPlainerAddress(at("12-5"), at("12-5-3-the-title"), 12.5)).toBe(true)
    })
})

describe("halvesByEnding", () => {
    const at = (chapter: string) => `https://reader.example/manga/demo/chapter-${chapter}`
    const siblings = (...chapters: string[]) => halvesByEnding(chapters.map(at))

    it.each(["-vf", "-read-online", "_vf", "-vf/", "-vf?from=list"])("reads the half before %s", ending => {
        const halfOf = siblings(`12${ending}`, `11${ending}`)
        expect(halfOf(at(`12-5${ending}`), 12)).toBe("12.5")
        expect(halfOf(at(`12_5${ending}`), 12)).toBe("12.5")
        expect(halfOf(at(`12-10${ending}`), 12)).toBe("12.10")
        expect(halfOf(at(`12${ending}`), 12)).toBeUndefined()
        expect(halfOf(at(`12-105${ending}`), 12)).toBeUndefined()
    })

    it.each([
        ["no other chapter", []],
        ["one other chapter", ["16-years-later"]],
        ["the same chapter twice", ["16-years-later", "16-years-later"]],
        ["other titles", ["12-the-big-fight", "13-2-enemies", "11-home"]],
        ["other half chapters", ["12-2-years-later", "13-2-years-later"]]
    ])("leaves a title alone beside %s", (_, chapters) => {
        expect(siblings(...chapters)(at("14-2-years-later"), 14)).toBeUndefined()
    })

    it.each([
        ["13-1-the-gate", ["13-2-the-gate"], "13.1"],
        ["13-2-the-gate", ["13-1-the-gate", "12-the-calm"], "13.2"],
        ["13_3_the_gate", ["13_1_the_gate", "13_2_the_gate"], "13.3"],
        ["13-1-the-gate", ["13-10-the-gate"], "13.1"],
        ["13-10-the-gate", ["13-1-the-gate"], "13.10"],
        ["13-2-the-key", ["13-1-the-gate"], "13.2"],
        ["013-2-the-key", ["013-1-the-gate"], "13.2"],
        ["13-2-the-gate", ["13-the-gate"], "13.2"],
        ["14-2-years-later", ["14-3-days-to-live"], "14.2"],
        ["1-2-vf", ["1-1-vf"], "1.2"],
        ["1-10-vf", ["1-1-vf"], "1.10"],
        ["2-1-vf", ["1-1-vf", "1-2-vf"], "2.1"],
        ["6-5-the-extra", ["6-the-calm"], "6.5"],
        ["6-5-the-extra", ["6"], "6.5"],
        ["06_5_the_extra", ["6.html"], "6.5"],
        ["7-5-98105", ["7-98104"], "7.5"],
        ["7-5-98105.html", ["7-98104.html"], "7.5"],
        ["7-2-98105", ["6-98103", "8-98106"], "7.2"]
    ])("reads %s as a part beside %j", (chapter, others, part) => {
        expect(siblings(...others)(at(chapter), Number.parseInt(part))).toBe(part)
        expect(siblings(chapter, ...others)(at(chapter), Number.parseInt(part))).toBe(part)
    })

    it.each([
        ["14-2-years-later", ["14-the-storm"]],
        ["14-5-years-later", ["15-the-storm", "14.5", "14-6", "5-the-calm", "13-14-seas"]],
        ["14-2-years-later", ["14-5-extra", "14-6", "14.5"]],
        ["14-2-years-later", ["13-3-days-to-live", "15-7-seas"]],
        ["14-2-years-later", ["14-2-days-later"]],
        ["13-the-gate", ["13-2-the-gate", "13-3-the-key"]],
        ["14-2-years-later", ["14-2-years-later", "14-2-years-later?from=list"]],
        ["2-1-vf", ["1-1-vf", "3-1-vf"]],
        ["14-105-vf", ["14-106-vf"]],
        ["7-98104", ["7-5-98105", "8-98106"]],
        ["14-2024-01-05", ["14-2024-01-06"]]
    ])("reads no part in %s beside %j", (chapter, others) => {
        expect(siblings(chapter, ...others)(at(chapter), Number.parseInt(chapter))).toBeUndefined()
    })

    it("reads no part in the number of a series name", () => {
        const halfOf = halvesByEnding(["/2-5-demo-chapter-2-1-the-gate", "/2-5-demo-chapter-2-2-the-gate"])
        expect(halfOf("/2-5-demo-chapter-2-3-the-gate", 2)).toBe("2.3")
        expect(halfOf("/2-5-demo-chapter-2-the-start", 2)).toBeUndefined()
    })

    it("takes no date for a chapter and its half", () => {
        const dated = ["2024-03-13-chapter-3-vf", "2024-04-15-chapter-4-vf", "2024-03-20-chapter-3-5-vf"]
        const halfOf = halvesByEnding(dated)
        expect(dated.map((address, at) => halfOf(address, [3, 4, 3][at]!))).toEqual([undefined, undefined, "3.5"])
        const behind = ["chapter-1-2024-01-05-vf", "chapter-1-2024-01-09-vf"]
        expect(halvesByEnding(behind)(behind[0]!, 1)).toBeUndefined()
    })

    it("compares the part of the address that has the chapter, in whatever folder it is", () => {
        const halfOf = halvesByEnding(["/read/v1/demo-chapter-3-vf", "/read/v1/demo-chapter-4-vf"])
        expect(halfOf("https://reader.example/read/v2/demo-chapter-12-5-vf", 12)).toBe("12.5")
        expect(halfOf("https://reader.example/read/v2/other-chapter-12-5-vf", 12)).toBeUndefined()
    })
})

describe("the decimal part of a chapter address", () => {
    const read = (text: string) => addressDecimalText(new RegExp(`^\\d+${ADDRESS_DECIMAL}`, "i").exec(text)![0])
    it.each([
        ["45-1-v-1", "45"],
        ["45-1-v1", "45.1"],
        ["12-5-v-2", "12.5"],
        ["12-5-v2", "12.5"],
        ["12-5-ver-2", "12.5"],
        ["5-part-1", "5.1"],
        ["5_Part_2", "5.2"],
        ["5-part-1-of-2", "5.1"],
        ["5-part-2-of-the-plan", "5"],
        ["5-part-12", "5"],
        ["5-parting-1", "5"],
        ["5-5-part-1", "5.5"],
        ["5_5_part_2.html", "5.5"],
        ["5-5-part-1-of-the-plan", "5"]
    ])("%s is %s", (text, number) => expect(read(text)).toBe(number))
})

describe("partNumbersIn", () => {
    const origin = "https://reader.example"
    it.each(["chapter-", "ch-", "chap-", "episode-", "ep-", "issue-", "", "chapter/", "/lantern-keeper-episode-"])(
        "reads the part after %s5",
        word => {
            expect(partNumbersIn(`${origin}/manga/lantern-keeper/${word}5-part-2`, 5)).toEqual([5.2])
            expect(partNumbersIn(`${origin}/manga/lantern-keeper/${word}05_Part_2.html`, 5)).toEqual([5.2])
            expect(partNumbersIn(`${origin}/manga/lantern-keeper/${word}5`, 5)).toEqual([])
        }
    )
    it("counts a part in the name of the series too", () => {
        expect(partNumbersIn(`${origin}/manga/area-5-part-2/chapter-5-part-1`, 5)).toEqual([5.2, 5.1])
        expect(partNumbersIn(`${origin}/manga/area-5-part-2/chapter-5`, 5)).toEqual([5.2])
    })
    it.each([
        ["chapter-15-part-2", 5],
        ["chapter-1.5-part-2", 5],
        ["chapter-5-part-12", 5],
        ["chapter-5-part-2-of-the-plan", 5],
        ["chapter-5-the-gate-part-2", 5],
        ["chapter-12-5-part-2", 12.5],
        ["chapter-12.5-part-2", 12.5],
        ["12f5e8a1b2-5-parted-2", 5],
        ["3f5-part-2a9c-7d5b", 7],
        ["chapter-5-part-2", Number.POSITIVE_INFINITY]
    ])("finds none in %s of chapter %d", (address, chapter) => {
        expect(partNumbersIn(`${origin}/manga/lantern-keeper/${address}`, chapter)).toEqual([])
    })
})

describe("halvesByEnding on a page of long links", () => {
    // An expression that starts over at every character took 17 to 34 seconds here, reading from the end takes none.
    it.each([
        ["digits", "1".repeat(1900)],
        ["letters", "a".repeat(1900)],
        ["slashes", `${"/".repeat(1900)}a`],
        ["chapters", "chapter-1".repeat(205)],
        ["halves", "a1-5-".repeat(380)],
        ["numbers", "1-5-".repeat(475)]
    ])(
        "is quick with %s",
        (_, long) => {
            const addresses = Array.from({ length: 2000 }, (_, at) => `https://reader.example/${long}-${at}`)
            const started = cpuMs()
            const halfOf = halvesByEnding(addresses)
            for (const address of addresses) halfOf(address, 11)
            expect(cpuMs() - started).toBeLessThan(2000)
        },
        60_000
    )

    it.each([
        ["chapter-11-5-vf/3//", "chapter-11-vf", "11.5"],
        ["chapter-11-5-vf/1234", "chapter-11-vf", undefined],
        ["chapter-11-5-vf//3", "chapter-11-vf", undefined],
        ["11-5-demo/3", "11-demo/4", undefined]
    ])("reads %s beside %s", (address, other, half) => {
        const [one, two] = [address, other].map(ending => `https://reader.example/manga/${ending}`) as [string, string]
        expect(halvesByEnding([one, two])(one, 11)).toBe(half)
    })
})

describe("withoutStrayNumbers", () => {
    const rows = (...numbers: number[]) => numbers.map(sortKey => ({ sortKey }))
    const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
    const latest = (numbers: number[], readTo?: number) => latestNumberedChapter(rows(...numbers), readTo)?.sortKey

    it.each<[string, number[], number]>([
        ["one", [...run(1, 138), 5368], 138],
        ["one that comes first in the list", [5368, ...run(1, 138)], 138],
        ["one that is listed twice", [...run(1, 138), 5368, 5368], 138],
        ["one beside halves and parts", [...run(1, 138), 12.5, 40.1, 40.2, 5368], 138],
        ["two far apart", [...run(1, 138), 5368, 7741], 138],
        ["one of two above the other by as much again", [...run(1, 138), 2500, 40_000], 138],
        ["one in a list with gaps", [...run(1, 60), ...run(90, 160), 5368], 160]
    ])("leaves out %s", (_, numbers, end) => {
        expect(latest(numbers)).toBe(end)
    })

    it.each<[string, number[]]>([
        ["a short list", [...run(1, 40), 5368]],
        ["the first few and the newest", [1, 2, 3, 1100, 1101]],
        ["the first few and only the newest", [1, 2, 3, 1100]],
        ["the first hundred and only the newest", [...run(1, 100), 2500]],
        ["the first two hundred and the newest two", [...run(1, 200), 5367, 5368]],
        ["the first hundred and fifty of a long comic and its newest", [...run(1, 150), 1190]],
        ["seasons", run(1, 12).flatMap(season => run(season * 100 + 1, season * 100 + 20))],
        ["a season numbered from two thousand", [...run(1, 150), 2001]],
        ["a list with gaps", [...run(1, 120), 300, 700, 1500]],
        ["a half beside the newest", [...run(1, 138), 5368, 5368.5]],
        ["a list that has filled in", run(1, 5368)],
        ["a list of more than five hundred chapters", [...run(1, 540), 5368]]
    ])("keeps %s", (_, numbers) => {
        expect(latest(numbers)).toBe(Math.max(...numbers))
        expect(withoutStrayNumbers(rows(...numbers))).toHaveLength(numbers.length)
    })

    it("goes by how far the title was read", () => {
        const numbers = [...run(1, 138), 5368]
        for (const readTo of [undefined, 5, 138, 140]) expect(latest(numbers, readTo)).toBe(138)
        for (const readTo of [200, 5360, 5368, 5400]) expect(latest(numbers, readTo)).toBe(5368)
    })

    it("keeps a chapter without a number", () => {
        const list = rows(...run(1, 138), 5368, Number.POSITIVE_INFINITY)
        expect(withoutStrayNumbers(list).at(-1)).toEqual({ sortKey: Number.POSITIVE_INFINITY })
        expect(withoutStrayNumbers(list)).toHaveLength(139)
    })
})
