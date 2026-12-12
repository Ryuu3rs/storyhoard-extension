import { describe, expect, it } from "vitest"
import { readOpenLink, rowForOpenLink } from "./open-link"

describe("readOpenLink", () => {
    it("reads the row id, and the name only when one is given", () => {
        expect(readOpenLink("?open=anilist%3Amanga%3A5")).toEqual({ id: "anilist:manga:5" })
        expect(readOpenLink("?open=anilist%3Amanga%3A5&title=One+%26+Two")).toEqual({
            id: "anilist:manga:5",
            title: "One & Two"
        })
        expect(readOpenLink("?open=x&title=+")).toEqual({ id: "x" })
    })

    it("is nothing without a row id", () => {
        expect(readOpenLink("")).toBeUndefined()
        expect(readOpenLink("?open=&title=One")).toBeUndefined()
        expect(readOpenLink("?findOn=demo")).toBeUndefined()
    })
})

describe("rowForOpenLink", () => {
    const rows = [{ id: "demo:manga:a", anilistId: 5 }, { id: "anilist:manga:6", anilistId: 6 }, { id: "demo:manga:7" }]

    it("takes the row with the id, else the one with its AniList number", () => {
        expect(rowForOpenLink({ id: "anilist:manga:6" }, rows)).toBe(rows[1])
        expect(rowForOpenLink({ id: "anilist:manga:5" }, rows)).toBe(rows[0])
    })

    it("never guesses from part of an id", () => {
        for (const id of ["anilist:manga:7", "anilist:manga:55", "anilist:manga:5x", "demo:manga:5", "5"])
            expect(rowForOpenLink({ id }, rows), id).toBeUndefined()
    })
})
