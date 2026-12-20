import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

function bodyOf(name: string): string {
    const popup = readFileSync(fileURLToPath(new URL("../../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
    const start = popup.indexOf(`async function ${name}(`)
    expect(start).toBeGreaterThan(-1)
    return popup.slice(start, popup.indexOf("\n    async function ", start + 1))
}

describe("the popup after follow all", () => {
    it("follow all keeps the buttons busy until the held access is read again", () => {
        const body = bodyOf("followAll")
        const redetect = body.lastIndexOf("await detectCurrentPage()")
        const lastUnbusy = body.lastIndexOf("busy = false")
        expect(redetect).toBeGreaterThan(-1)
        expect(lastUnbusy).toBeGreaterThan(redetect)
    })
})

describe("the popup's read of the access already held", () => {
    it("counts an origin whose check failed as held, so an add never gives back access it cannot see", () => {
        const body = bodyOf("detectCurrentPage")
        expect(body).toMatch(/permissions\.contains\(\{ origins: \[origin\] \}\)\.catch\(\(\) => true\)/)
        expect(body).not.toMatch(/\.catch\(\(\) => false\)/)
    })
})
