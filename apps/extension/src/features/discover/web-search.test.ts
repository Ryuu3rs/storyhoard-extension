import { describe, expect, it, vi } from "vitest"
import { SITE_SEARCH_HOST_LIMIT, runWebSearch, siteSearchText, webSearchAvailable, webSearchText } from "./web-search"

describe("siteSearchText", () => {
    it("is the title's name limited to the user's own sites", () => {
        expect(siteSearchText("Frieren", ["a.example", "www.b.example"])).toEqual({
            text: "Frieren site:a.example OR site:b.example",
            hosts: ["a.example", "b.example"],
            total: 2,
            capped: false
        })
    })

    it("names at most 8 sites, the first ones given, and says it cut the rest", () => {
        const hosts = Array.from({ length: 11 }, (_, i) => `site-${i}.example`)
        const search = siteSearchText("Frieren", hosts)
        expect(SITE_SEARCH_HOST_LIMIT).toBe(8)
        expect(search?.hosts).toEqual(hosts.slice(0, 8))
        expect(search?.text.match(/site:/g)).toHaveLength(8)
        expect(search?.total).toBe(11)
        expect(search?.capped).toBe(true)
        expect(siteSearchText("Frieren", hosts.slice(0, 8))?.capped).toBe(false)
    })

    it("drops anything that is not a plain host name, so no other search operator gets in", () => {
        const search = siteSearchText("Frieren", [
            "a.example",
            "A.EXAMPLE",
            "x.example OR site:other.example",
            "-a.example",
            "localhost",
            "10.0.0.12",
            "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
            "site:c.example",
            '"quoted.example"',
            ""
        ])
        expect(search?.hosts).toEqual(["a.example"])
        expect(search?.text).toBe("Frieren site:a.example")
    })

    it("is nothing without a name or without a site", () => {
        expect(siteSearchText("  ​ ", ["a.example"])).toBeNull()
        expect(siteSearchText("Frieren", [])).toBeNull()
        expect(siteSearchText("Frieren", ["not a host"])).toBeNull()
    })
})

describe("webSearchText", () => {
    it("is the title's name plus its media type word, nothing else", () => {
        expect(webSearchText({ title: "Solo Leveling", mediaType: "manhwa" })).toBe("Solo Leveling manhwa")
        expect(webSearchText({ title: "Frieren", mediaType: null })).toBe("Frieren")
        expect(webSearchText({ title: "Some Webtoon", mediaType: "webtoon" })).toBe("Some Webtoon")
        expect(webSearchText({ title: "A Book", mediaType: "book" })).toBe("A Book")
        expect(webSearchText({ title: "  ​ ", mediaType: "manga" })).toBe("")
    })
})

describe("runWebSearch", () => {
    it("uses Chrome's search.query in a new tab", async () => {
        const query = vi.fn(async () => {})
        expect(await runWebSearch({ query }, "Frieren manga", "chrome")).toBe(true)
        expect(query).toHaveBeenCalledWith({ text: "Frieren manga", disposition: "NEW_TAB" })
    })

    it("uses Firefox's search.search with the default engine in a new tab", async () => {
        const search = vi.fn(async () => {})
        const query = vi.fn(async () => {})
        expect(await runWebSearch({ search, query }, "Frieren", "firefox")).toBe(true)
        expect(search).toHaveBeenCalledWith({ query: "Frieren", disposition: "NEW_TAB" })
        expect(query).not.toHaveBeenCalled()
    })

    it("does nothing without the API, without text, or when the browser refuses", async () => {
        expect(await runWebSearch(undefined, "Frieren", "chrome")).toBe(false)
        expect(await runWebSearch({ query: vi.fn() }, "", "chrome")).toBe(false)
        const failing = vi.fn(async () => {
            throw new Error("no")
        })
        expect(await runWebSearch({ query: failing }, "Frieren", "chrome")).toBe(false)
    })

    it("is hidden on Android, which has no search API", () => {
        expect(webSearchAvailable("android")).toBe(false)
        expect(webSearchAvailable("win")).toBe(true)
    })
})
