import { describe, expect, it } from "vitest"
import { chapterNamedFor } from "./chapter-numbering"

// "/chapter/5704" is chapter 116 when its link says so. A word that only begins like "chapter", "episode" or "number"
// says nothing of a chapter, and its number would be stored as one.
describe("a link whose words only begin like those for a chapter", () => {
    it.each(["Nobody 7", "Epilogue 2", "Chosen by 3 kings", "Issued 12 times", "Echo 4", "Machine 9"])(
        "names none for the number in its address: %s",
        text => expect(chapterNamedFor(text, 5704)).toBeUndefined()
    )

    it.each([
        ["No. 7", 7],
        ["Ep 2", 2],
        ["Issue 12", 12],
        ["Ch.3 Nobody", 3]
    ])("names one when the word is there: %s", (text, chapter) => expect(chapterNamedFor(text, 5704)).toBe(chapter))
})
