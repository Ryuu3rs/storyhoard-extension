import { describe, expect, it } from "vitest"
import { ROW_PATCH_LIMIT, changedRows, touchedTitles, wakesLibrary, wakesReaderChapters } from "./page-refresh"

describe("wakesLibrary", () => {
    it("wakes for a change to any store the library shows", () => {
        for (const table of [
            "manga",
            "chapters",
            "progress",
            "historyEvents",
            "pageBookmarks",
            "downloads",
            "covers"
        ] as const) {
            expect(wakesLibrary([{ table, ids: ["x"] }])).toBe(true)
        }
    })

    it("stays asleep for stores it does not show", () => {
        expect(wakesLibrary([{ table: "logs", ids: ["x"] }, { table: "settings" }, { table: "siteSessions" }])).toBe(
            false
        )
    })

    it("stays asleep when a title changed only fields the background keeps for itself", () => {
        expect(wakesLibrary([{ table: "manga", ids: ["t1"], fields: ["listBaselinePending"] }])).toBe(false)
        expect(wakesLibrary([{ table: "manga", ids: ["t1"], fields: ["listBaselinePending", "title"] }])).toBe(true)
        expect(wakesLibrary([{ table: "manga", ids: ["t1"] }])).toBe(true)
    })
})

describe("wakesReaderChapters", () => {
    it("wakes for its own title's chapters or a change that names no titles", () => {
        expect(wakesReaderChapters([{ table: "chapters", ids: ["c1"], titleIds: ["t1"] }], "t1")).toBe(true)
        expect(wakesReaderChapters([{ table: "chapters" }], "t1")).toBe(true)
    })

    it("stays asleep for another title's chapters or other stores", () => {
        expect(wakesReaderChapters([{ table: "chapters", ids: ["c1"], titleIds: ["t2"] }], "t1")).toBe(false)
        expect(
            wakesReaderChapters(
                [
                    { table: "manga", ids: ["t1"] },
                    { table: "progress", titleIds: ["t1"] }
                ],
                "t1"
            )
        ).toBe(false)
    })
})

describe("changedRows", () => {
    it("names the titles a precise title change touched", () => {
        expect(changedRows([{ table: "manga", ids: ["t1", "t2"], fields: ["title"] }])).toEqual(["t1", "t2"])
    })

    it("changes no row for a change to another store or to background-only fields", () => {
        expect(changedRows([{ table: "progress", ids: ["p"], titleIds: ["t1"] }, { table: "chapters" }])).toBe("none")
        expect(changedRows([{ table: "manga", ids: ["t1"], fields: ["listBaselinePending"] }])).toBe("none")
    })

    it("asks for every row after a broad change, a very large one, or none at all", () => {
        expect(changedRows(undefined)).toBe("all")
        expect(changedRows([{ table: "manga" }])).toBe("all")
        const many = Array.from({ length: ROW_PATCH_LIMIT + 1 }, (_, i) => `t${i}`)
        expect(changedRows([{ table: "manga", ids: many }])).toBe("all")
    })
})

describe("touchedTitles", () => {
    const open = new Set(["t1", "t2"])
    const tables = ["manga", "chapters"] as const

    it("names the open titles a change to these stores touched", () => {
        expect(touchedTitles([{ table: "manga", ids: ["t2", "t9"] }], tables, open)).toEqual(["t2"])
        expect(touchedTitles([{ table: "chapters", ids: ["c1"], titleIds: ["t1"] }], tables, open)).toEqual(["t1"])
        expect(touchedTitles([{ table: "progress", titleIds: ["t1"] }], tables, open)).toEqual([])
    })

    it("names every open title after a change that names none", () => {
        expect(touchedTitles([{ table: "chapters", ids: ["c1"] }], tables, open)).toEqual(["t1", "t2"])
        expect(touchedTitles([{ table: "manga" }], tables, open)).toEqual(["t1", "t2"])
    })
})
