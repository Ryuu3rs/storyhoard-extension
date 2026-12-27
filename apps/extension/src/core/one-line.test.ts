import { describe, expect, it } from "vitest"
import { flatten, orPlaceholder } from "./one-line"

const at = (...codes: number[]) => String.fromCodePoint(...codes)
const TAGGED = [0xe0001, ...[..."payload"].map(c => 0xe0000 + c.charCodeAt(0)), 0xe007f]

describe("text of any origin on one line", () => {
    it.each<[string, string, string]>([
        ["line breaks cannot start a line of their own", "line1\nline2\r\n\n- line3", "line1 line2 - line3"],
        ["the start of a terminal command goes", `A${at(0x1b)}[2AB`, "A[2AB"],
        ["marks that turn the direction of writing go", `A${at(0x202e)}B${at(0x061c)}C`, "ABC"],
        ["a space without width goes", `A${at(0x200b)}B`, "AB"],
        ["half of a character goes", `Title${String.fromCharCode(0xd800)}End`, "TitleEnd"],
        ["hidden tag characters go", `Visible${at(...TAGGED)}Title`, "VisibleTitle"],
        ["NEL parts words", `Vol.1${at(0x85)}Ch.2`, "Vol.1 Ch.2"],
        ["IND parts words", `Vol.1${at(0x84)}Ch.2`, "Vol.1 Ch.2"],
        ["RI parts words", `Vol.1${at(0x8d)}Ch.2`, "Vol.1 Ch.2"]
    ])("%s", (_, text, line) => expect(flatten(text)).toBe(line))

    it.each([
        ["a family", at(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)],
        ["a heart with its variant", at(0x2764, 0xfe0f)],
        ["a thumb with a skin tone", at(0x1f44d, 0x1f3fb)],
        ["a rare character", at(0x20000)]
    ])("keeps %s as it is", (_, text) => expect(flatten(text)).toBe(text))
})

describe("a text that shows nothing", () => {
    it.each([
        ["spaces", "  "],
        ["a word joiner", at(0x2060)],
        ["joiners", at(0x200d, 0x200d)],
        ["a Hangul filler", at(0x3164)]
    ])("of %s gets a placeholder", (_, text) => expect(orPlaceholder(flatten(text), "(untitled)")).toBe("(untitled)"))
})
