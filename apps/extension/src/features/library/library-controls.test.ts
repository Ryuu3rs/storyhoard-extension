import { describe, expect, it } from "vitest"
import {
    LIBRARY_STATUSES,
    MORE_STATUSES,
    TAB_STATUSES,
    filterTokens,
    nextTabIndex,
    sortLabel,
    statusLabel
} from "./library-controls"

describe("library status tabs", () => {
    it("splits every status between the tabs and the More menu, once each", () => {
        expect([...TAB_STATUSES, ...MORE_STATUSES].sort()).toEqual([...LIBRARY_STATUSES].sort())
        expect(TAB_STATUSES).toEqual(["updates", "reading", "ongoing", "all"])
    })

    it("names each status the way the old chips did", () => {
        expect(statusLabel("unread")).toBe("Never opened")
        expect(statusLabel("on-hold")).toBe("On Hold")
        expect(statusLabel("no-site")).toBe("No site yet")
    })

    it("labels sorts and falls back to the raw value", () => {
        expect(sortLabel("updates-first")).toBe("Updates first")
        expect(sortLabel("odd")).toBe("odd")
    })
})

describe("filterTokens", () => {
    const none = { tag: "", genre: "", source: "", sourceLabel: "", rating: 0, updatedDays: 0 }

    it("is empty with no filter set", () => {
        expect(filterTokens(none)).toEqual([])
    })

    it("lists one token per active filter, in sheet order", () => {
        const tokens = filterTokens({
            tag: "weekly",
            genre: "Fantasy",
            source: "src-1",
            sourceLabel: "Source 1",
            rating: 4,
            updatedDays: 30
        })
        expect(tokens.map(t => t.key)).toEqual(["tag", "genre", "source", "rating", "updated"])
        expect(tokens.map(t => t.label)).toEqual([
            "Tag: weekly",
            "Genre: Fantasy",
            "Source: Source 1",
            "Rating 4+",
            "Updated in 30 days"
        ])
    })

    it("uses the source id when it has no label, and reads a 5 rating without a plus", () => {
        const tokens = filterTokens({ ...none, source: "src-9", rating: 5 })
        expect(tokens.map(t => t.label)).toEqual(["Source: src-9", "Rating 5"])
    })
})

describe("nextTabIndex", () => {
    it("wraps at both ends and supports Home and End", () => {
        expect(nextTabIndex(3, 4, "ArrowRight")).toBe(0)
        expect(nextTabIndex(0, 4, "ArrowLeft")).toBe(3)
        expect(nextTabIndex(2, 4, "Home")).toBe(0)
        expect(nextTabIndex(1, 4, "End")).toBe(3)
    })

    it("ignores other keys and empty rows", () => {
        expect(nextTabIndex(1, 4, "ArrowDown")).toBeNull()
        expect(nextTabIndex(0, 0, "ArrowRight")).toBeNull()
    })
})
