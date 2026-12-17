import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const fixIt = readFileSync(fileURLToPath(new URL("../entrypoints/app/FixIt.svelte", import.meta.url)), "utf8")
const brokenCard = fixIt.slice(fixIt.indexOf('id="fixit-broken"'), fixIt.indexOf('id="fixit-names"'))
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const sourcesSection = read("../entrypoints/app/sections/SourcesSection.svelte")
const app = read("../entrypoints/app/App.svelte")
const tag = (source: string, open: string) => {
    const start = source.indexOf(open)
    return start < 0 ? "" : source.slice(start, source.indexOf("/>", start))
}

describe("stopped-listing card names its titles", () => {
    it("reads each site's titles by their library name, once the library has loaded", () => {
        expect(brokenCard).toContain(
            "brokenTitleNames(row, titleOf, libraryLoaded, expanded[key] ? Infinity : undefined)"
        )
        expect(fixIt).toMatch(/^\s*libraryLoaded: boolean$/m)
        expect(tag(sourcesSection, "<FixIt")).toContain("{libraryLoaded}")
        expect(tag(app, "<SourcesSection")).toContain("libraryLoaded={libraryStore.loaded}")
    })

    it("opens a named title's page from a button", () => {
        expect(brokenCard).toMatch(
            /\{#each about\.names as title, i \(title\.mangaId\)\}[\s\S]*?<button\s+type="button"\s+class="link-btn"\s+onclick=\{\(\) => onOpenTitle\(title\.mangaId\)\}>\{title\.name\}<\/button/
        )
    })

    it("offers the rest from an 'and N more' button, and says when the titles are gone", () => {
        expect(brokenCard).toMatch(
            /\{about\.more > 0 \? " and " : ""\}\{#if about\.canShowAll\}<button\s+type="button"/
        )
        expect(brokenCard).toContain(
            "onclick={() => (expanded = { ...expanded, [key]: true })}>{about.more} more</button"
        )
        expect(brokenCard).toContain("{:else if about.more > 0}{about.more} more{/if}")
        expect(brokenCard).toContain("Its titles are no longer in your library.")
    })
})
