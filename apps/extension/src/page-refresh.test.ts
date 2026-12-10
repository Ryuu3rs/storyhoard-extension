import { describe, expect, it } from "vitest"
import { wakesLibrary, wakesReaderChapters } from "./page-refresh"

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
