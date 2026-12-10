import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import type { LibraryManga } from "./database"
import { POPUP_ROW_CAP, popupOverview, rowSubtitle, timeAgo, visibleRows } from "./popup-row"

const NOW = Date.UTC(2026, 10, 24, 12)
const row = (over: Partial<LibraryManga>): LibraryManga =>
    ({
        id: "t:1",
        title: "Title",
        normalizedTitle: "title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: NOW - 5_000,
        sourceId: "reader-example",
        sourceUrl: "https://reader.example/t/1",
        ...over
    }) as LibraryManga

describe("popup row subtitle", () => {
    it("separates the chapter line from the time with a spaced dot", () => {
        expect(
            rowSubtitle(
                row({ lastReadChapterNumber: 3, latestChapterNumber: 10, latestChapterAt: NOW - 3 * 3_600_000 }),
                NOW
            )
        ).toBe("Ch 3 of 10 · 3h ago")
        expect(rowSubtitle(row({}), NOW)).toBe("Unread · just now")
    })

    it("shows the chapter line alone when there is no time", () => {
        expect(rowSubtitle(row({ lastReadChapterNumber: 2, updatedAt: 0 }), NOW)).toBe("Ch 2")
    })

    it("reads the time in plain units", () => {
        expect(timeAgo(undefined, NOW)).toBe("")
        expect(timeAgo(NOW - 90_000, NOW)).toBe("1m ago")
        expect(timeAgo(NOW - 3 * 86_400_000, NOW)).toBe("3d ago")
    })

    it("is what the popup renders, so no template whitespace can eat the separator's spaces", () => {
        const popup = readFileSync(fileURLToPath(new URL("../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
        expect(popup).toContain("{rowSubtitle(m, now)}")
        expect(popup).not.toMatch(/\{#if ago\(/)
    })
})

describe("popup overview", () => {
    const popup = () => readFileSync(fileURLToPath(new URL("../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
    const many = (n: number) =>
        Array.from({ length: n }, (_, i) => row({ id: `t:${i}`, title: `Title ${i}`, updatedAt: NOW - i * 1_000 }))

    it("puts titles with new chapters first, then the most recently updated, without the read catalog adds", () => {
        const rows = popupOverview([
            row({ id: "old", updatedAt: NOW - 50_000 }),
            row({ id: "fresh", updatedAt: NOW - 1_000 }),
            row({ id: "unread", updatedAt: NOW - 90_000, lastReadChapterNumber: 1, latestChapterNumber: 2 }),
            row({ id: "catalog-read", sourceId: "anilist.co", lastReadChapterNumber: 3 }),
            row({ id: "catalog-new", sourceId: "anilist.co", updatedAt: NOW - 70_000 })
        ])
        expect(rows.map(m => m.id)).toEqual(["unread", "fresh", "old", "catalog-new"])
    })

    it("renders the first rows only until Show all", () => {
        const overview = popupOverview(many(POPUP_ROW_CAP + 25))
        expect(POPUP_ROW_CAP).toBe(40)
        expect(visibleRows(overview, false)).toHaveLength(POPUP_ROW_CAP)
        expect(visibleRows(overview, false).map(m => m.id)).toEqual(overview.slice(0, POPUP_ROW_CAP).map(m => m.id))
        expect(visibleRows(overview, true)).toHaveLength(POPUP_ROW_CAP + 25)
        expect(visibleRows(popupOverview(many(3)), false)).toHaveLength(3)
    })

    it("caps the popup's rows and covers while counting over every title", () => {
        const source = popup()
        expect(source).toContain("{#each shown as m (m.id)}")
        expect(source).not.toContain("{#each overview as")
        expect(source).toContain("const unreadCount = $derived(overview.filter(hasNewerChapters).length)")
        expect(source).toContain("const rows = visibleRows(popupOverview(list), showAll)")
        expect(source).toMatch(
            /\{#if shown\.length < overview\.length\}\s*<button type="button"[^>]*onclick=\{showAllRows\}>Show all \{overview\.length\}<\/button>/
        )
    })
})
