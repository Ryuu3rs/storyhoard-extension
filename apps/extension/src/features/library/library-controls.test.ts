import { describe, expect, it } from "vitest"
import {
    LIBRARY_STATUSES,
    MORE_STATUSES,
    TAB_STATUSES,
    availableFilterTabs,
    filterTabCounts,
    filterTabLabel,
    filterTokens,
    hiddenMatchesLabel,
    isFilterTab,
    nextTabIndex,
    shownFilterTab,
    sortLabel,
    statusLabel,
    titleSearch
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

describe("Filter sheet tabs", () => {
    const none = { status: 0, tags: 0, genre: 0, rating: 0, source: 0, display: 0 }

    it("offers one tab per group, in sheet order", () => {
        const tabs = availableFilterTabs({ tags: true, genre: true, source: true })
        expect(tabs).toEqual(["status", "tags", "genre", "rating", "source", "display"])
        expect(tabs.map(filterTabLabel)).toEqual(["Status", "Tags", "Genre", "Rating", "Source", "Display"])
    })

    it("leaves out the groups with nothing to choose from", () => {
        expect(availableFilterTabs({ tags: false, genre: false, source: false })).toEqual([
            "status",
            "rating",
            "display"
        ])
        expect(availableFilterTabs({ tags: false, genre: true, source: true })).not.toContain("tags")
    })

    it("shows the remembered tab, or the first one when that tab is gone", () => {
        const tabs = availableFilterTabs({ tags: false, genre: true, source: true })
        expect(shownFilterTab(tabs, "source")).toBe("source")
        expect(shownFilterTab(tabs, "tags")).toBe("status")
    })

    it("counts active filters per tab, with rating and updated since sharing one", () => {
        expect(filterTabCounts([])).toEqual(none)
        expect(filterTabCounts([{ key: "rating" }, { key: "updated" }, { key: "tag" }])).toEqual({
            ...none,
            rating: 2,
            tags: 1
        })
        expect(filterTabCounts([{ key: "genre" }, { key: "source" }])).toEqual({ ...none, genre: 1, source: 1 })
    })

    it("accepts only known tab names", () => {
        expect(isFilterTab("genre")).toBe(true)
        expect(isFilterTab("freshness")).toBe(false)
        expect(isFilterTab(undefined)).toBe(false)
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

describe("library search", () => {
    const finds = (query: string, title: string) =>
        titleSearch(query)({ title, normalizedTitle: title.toLowerCase().trim() })

    it("ignores punctuation on either side", () => {
        expect(finds("re zero", "Re:Zero")).toBe(true)
        expect(finds("Re:Zero", "Re Zero")).toBe(true)
        expect(finds("level-up", "Only I Level Up!")).toBe(true)
        expect(finds("  RE   zero ", "Re:Zero")).toBe(true)
    })

    it("still finds by the text exactly as typed, also part of a word or punctuation alone", () => {
        expect(finds("re:z", "Re:Zero")).toBe(true)
        expect(finds("the n", "The Ninth Ledger")).toBe(true)
        expect(finds("?", "Who?")).toBe(true)
        expect(finds("", "Anything")).toBe(true)
        expect(finds("바다", "푸른 바다")).toBe(true)
    })

    it("does not match other titles", () => {
        expect(finds("re zero", "Zero Re")).toBe(false)
        expect(finds("the n", "Lanternfall")).toBe(false)
        expect(finds("?", "Who")).toBe(false)
        expect(finds(":", "Re Zero")).toBe(false)
    })

    it("names where the hidden matches are", () => {
        expect(hiddenMatchesLabel(3, 2, "updates", false)).toBe("3 more in All")
        expect(hiddenMatchesLabel(3, 2, "updates", true)).toBe("3 more in All, without filters")
        expect(hiddenMatchesLabel(1, 0, "reading", false)).toBe("1 match in All")
        expect(hiddenMatchesLabel(2, 0, "all", true)).toBe("2 matches without filters")
    })
})
