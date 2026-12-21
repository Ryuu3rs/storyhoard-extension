import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// The popup is not mounted under vitest; the order of its page detection is read from the source.
function detectCurrentPageBody(): string {
    const popup = readFileSync(fileURLToPath(new URL("../../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
    const start = popup.indexOf("async function detectCurrentPage(")
    expect(start).toBeGreaterThan(-1)
    return popup.slice(start, popup.indexOf("\n    async function ", start + 1))
}

describe("the popup's add and turn-on buttons", () => {
    it("only show once the access already held for the site has been read", () => {
        const body = detectCurrentPageBody()
        const shown = body.indexOf("detected = result")
        const heldRead = body.indexOf("originsHeldBefore =")
        const allHeldRead = body.indexOf("accessHeldBefore =")
        expect(shown).toBeGreaterThan(-1)
        expect(heldRead).toBeGreaterThan(-1)
        expect(allHeldRead).toBeGreaterThan(-1)
        expect(heldRead).toBeLessThan(shown)
        expect(allHeldRead).toBeLessThan(shown)
    })
})
