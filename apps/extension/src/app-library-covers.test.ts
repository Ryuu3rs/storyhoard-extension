import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const library = readFileSync(
    fileURLToPath(new URL("../entrypoints/app/sections/LibrarySection.svelte", import.meta.url)),
    "utf8"
)

describe("library cover images", () => {
    it("load lazily and decode off the main thread in the grid and the list", () => {
        const tags = [...library.matchAll(/<img\s[^>]*onerror=\{\(\) => coverFailed\(manga\.id\)\}[^>]*>/g)].map(
            m => m[0]
        )
        expect(tags).toHaveLength(2)
        for (const tag of tags) {
            expect(tag).toContain('loading="lazy"')
            expect(tag).toContain('decoding="async"')
        }
    })
})
