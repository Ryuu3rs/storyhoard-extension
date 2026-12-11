import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// Library-sized lists are $state.raw: only a new value updates the UI, so a write into one in place would
// leave the screen stale. These pin both the declarations and the absence of in-place writes at source level.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const app = read("../entrypoints/app/App.svelte")
const popup = read("../entrypoints/popup/App.svelte")
const activity = read("../entrypoints/app/sections/ActivitySection.svelte")
const libraryStore = read("./ui/stores/library.svelte.ts")
const sectionsDir = fileURLToPath(new URL("../entrypoints/app/sections/", import.meta.url))
const sections = readdirSync(sectionsDir)
    .filter(name => name.endsWith(".svelte"))
    .map(name => readFileSync(sectionsDir + name, "utf8"))

const ARRAY_MUTATORS = "push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin"

function inPlaceWrites(source: string, name: string): string[] {
    const patterns = [
        new RegExp(`(?<![\\w.$])${name}(\\[[^\\]]*\\])*\\.(${ARRAY_MUTATORS})\\(`),
        new RegExp(
            `(?<![\\w.$])${name}(\\[[^\\]]*\\]|\\.[\\w$]+)+\\s*(=(?![=>])|\\+=|-=|\\?\\?=|\\|\\|=|&&=|\\+\\+|--)`
        ),
        new RegExp(`delete\\s+${name}[.[]`),
        new RegExp(`Object\\.assign\\(\\s*${name}\\b`),
        new RegExp(`bind:[\\w-]+=\\{\\s*${name}[.[]`)
    ]
    return source.split("\n").filter(line => patterns.some(p => p.test(line)))
}

// Every name a library row goes by in the app page: each-block items, callbacks and the detail modal.
const ROW_NAMES = ["manga", "m", "x", "row", "detailManga"]

function rowWrites(source: string): string[] {
    return source
        .split("\n")
        .filter(line =>
            ROW_NAMES.some(name =>
                new RegExp(
                    `(?<![\\w.$])${name}\\.[\\w$]+(\\.[\\w$]+)*\\s*(=(?![=>])|\\+=|-=|\\?\\?=|\\+\\+|--)|(?<![\\w.$])${name}\\.[\\w$]+\\.(${ARRAY_MUTATORS})\\(|bind:[\\w-]+=\\{\\s*${name}\\.`
                ).test(line)
            )
        )
}

describe("library-sized app state is raw", () => {
    it("declares library, coverSrcs, history and the popup overview as $state.raw", () => {
        expect(libraryStore).toContain("rows = $state.raw<LibraryManga[]>([])")
        expect(app).not.toMatch(/let library\b/)
        expect(app).toContain("let coverSrcs = $state.raw<Record<string, string>>({})")
        expect(activity).toContain("let history = $state.raw<HistoryEntry[]>([])")
        expect(popup).toContain("let overview = $state.raw<LibraryOverview>(")
    })

    it("never writes into library, coverSrcs or history in place", () => {
        for (const source of [app, ...sections]) {
            for (const name of ["library", "libraryStore\\.rows", "coverSrcs", "history"]) {
                expect(inPlaceWrites(source, name)).toEqual([])
            }
        }
        expect(inPlaceWrites(libraryStore, "this\\.rows")).toEqual([])
        expect(inPlaceWrites(popup, "overview")).toEqual([])
    })

    it("never writes into a library row in place", () => {
        for (const source of [app, ...sections]) expect(rowWrites(source)).toEqual([])
        expect(rowWrites(popup)).toEqual([])
    })

    it("flags the writes it is meant to catch", () => {
        expect(inPlaceWrites("library.push(m)", "library")).toHaveLength(1)
        expect(inPlaceWrites("libraryStore.rows.push(m)", "libraryStore\\.rows")).toHaveLength(1)
        expect(inPlaceWrites("libraryStore.rows = next", "libraryStore\\.rows")).toEqual([])
        expect(inPlaceWrites("library[0] = m", "library")).toHaveLength(1)
        expect(inPlaceWrites("coverSrcs[id] = url", "coverSrcs")).toHaveLength(1)
        expect(inPlaceWrites("delete coverSrcs[id]", "coverSrcs")).toHaveLength(1)
        expect(inPlaceWrites("history.sort((a, b) => a - b)", "history")).toHaveLength(1)
        expect(inPlaceWrites("window.history.replaceState(null)", "history")).toEqual([])
        expect(inPlaceWrites("library = library.map(f)", "library")).toEqual([])
        expect(rowWrites("manga.rating = 3")).toHaveLength(1)
        expect(rowWrites("m.categories.push(tag)")).toHaveLength(1)
        expect(rowWrites("<input bind:checked={manga.nsfw} />")).toHaveLength(1)
        expect(rowWrites("if (m.id === id) return m")).toEqual([])
    })
})
