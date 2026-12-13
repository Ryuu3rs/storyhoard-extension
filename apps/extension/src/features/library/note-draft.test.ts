import { describe, expect, it } from "vitest"
import { changedNote, followStoredNote, openNote } from "./note-draft"

const typed = (text: string, stored = "old note") => ({ ...openNote("t1", stored), text })

describe("note draft", () => {
    it("has nothing to save while the reader has not changed it", () => {
        expect(changedNote(openNote("t1", "old note"))).toBeUndefined()
        expect(changedNote(openNote("t1", undefined))).toBeUndefined()
        expect(changedNote(typed("  old note \n"))).toBeUndefined()
    })

    it("gives the typed note to save, also when it was emptied", () => {
        expect(changedNote(typed(" new thought "))).toBe("new thought")
        expect(changedNote(typed(""))).toBe("")
    })

    it("shows a note stored elsewhere and has nothing to put back over it", () => {
        const draft = followStoredNote(openNote("t1", "old note"), "note from the phone")
        expect(draft.text).toBe("note from the phone")
        expect(changedNote(draft)).toBeUndefined()
        expect(followStoredNote(draft, undefined).text).toBe("")
    })

    it("keeps what the reader is typing when another note arrives", () => {
        const draft = followStoredNote(typed("half a senten"), "note from the phone")
        expect(draft.text).toBe("half a senten")
        expect(changedNote(draft)).toBe("half a senten")
    })

    it("does not put the old note back when typing over a newer one was undone", () => {
        const draft = followStoredNote(typed("old note!"), "note from the phone")
        expect(changedNote({ ...draft, text: "old note" })).toBeUndefined()
    })

    it("leaves the draft alone on a refresh that did not change the note", () => {
        const draft = typed("half a senten")
        expect(followStoredNote(draft, "old note")).toBe(draft)
    })
})
