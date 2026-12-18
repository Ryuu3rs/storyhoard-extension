import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const fixIt = read("../entrypoints/app/FixIt.svelte")
const sourcesSection = read("../entrypoints/app/sections/SourcesSection.svelte")
const app = read("../entrypoints/app/App.svelte")
const between = (source: string, from: string, to: string) =>
    source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)))
const tag = (source: string, open: string) => between(source, open, "/>")
const titleLine = between(fixIt, "{#snippet siteTitleLine(", "{/snippet}")
const shortCard = between(fixIt, 'id="fixit-short"', 'id="fixit-broken"')
const brokenCard = between(fixIt, 'id="fixit-broken"', 'id="fixit-names"')

describe("chapter-list cards name their titles", () => {
    it("read each site's titles by their library name, once the library has loaded", () => {
        expect(titleLine).toContain("siteTitleNames(row, titleOf, libraryLoaded, expanded[key] ? Infinity : undefined)")
        expect(fixIt).toMatch(/^\s*libraryLoaded: boolean$/m)
        expect(tag(sourcesSection, "<FixIt")).toContain("{libraryLoaded}")
        expect(tag(app, "<SourcesSection")).toContain("libraryLoaded={libraryStore.loaded}")
    })

    it("open a named title's page from a button", () => {
        expect(titleLine).toMatch(
            /\{#each about\.names as title, i \(title\.mangaId\)\}[\s\S]*?<button\s+type="button"\s+class="link-btn"\s+onclick=\{\(\) => onOpenTitle\(title\.mangaId\)\}>\{title\.name\}<\/button/
        )
    })

    it("offer the rest from an 'and N more' button, and say when the titles are gone", () => {
        expect(titleLine).toMatch(/\{about\.more > 0 \? " and " : ""\}\{#if about\.canShowAll\}<button\s+type="button"/)
        expect(titleLine).toContain(
            "onclick={() => (expanded = { ...expanded, [key]: true })}>{about.more} more</button"
        )
        expect(titleLine).toContain("{:else if about.more > 0}{about.more} more{/if}")
        expect(titleLine).toContain("Its titles are no longer in your library.")
    })

    it("show the title line on both the stops-short and the stopped-listing card", () => {
        expect(shortCard).toContain("{@render siteTitleLine(row, key)}")
        expect(brokenCard).toContain("{@render siteTitleLine(row, key)}")
    })

    it("show a site's title count only when it is known", () => {
        const countLine = '{#if row.count > 0}<span class="muted">{plural(row.count, "title")}</span>{/if}'
        expect(shortCard).toContain(countLine)
        expect(brokenCard).toContain(countLine)
        expect(brokenCard).not.toMatch(/^\s*<span class="muted">\{plural\(row\.count, "title"\)\}<\/span>$/m)
    })
})
