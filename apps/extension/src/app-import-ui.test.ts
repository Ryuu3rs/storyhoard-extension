import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// The app page is not mounted under vitest, so these pin the import/restore wiring at source level.
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
const app = read("../entrypoints/app/App.svelte")
const dataSection = read("../entrypoints/app/sections/DataSection.svelte")

function fnBody(name: string, source = app): string {
    const start = source.indexOf(`function ${name}(`)
    expect(start).toBeGreaterThan(-1)
    const next = source.indexOf("\n    async function ", start + 1)
    const nextSync = source.indexOf("\n    function ", start + 1)
    const end = Math.min(...[next, nextSync].filter(i => i > -1))
    return source.slice(start, end)
}

describe("App import and restore wiring", () => {
    it("defaults import conflicts to merge, matching the backend", () => {
        const body = fnBody("processImport", dataSection)
        expect(body).toContain('"merge" as ImportResolution')
        expect(body).not.toContain('"overwrite" as ImportResolution')
    })

    it("opens the reader target only through the http(s) gate", () => {
        const body = fnBody("openInReader")
        expect(body).not.toContain("browser.tabs.create")
        expect(body).toContain("openExternal(")
    })

    it("reports skipped records after an import and a restore", () => {
        expect(fnBody("applyImport", dataSection)).toMatch(/skipped/)
        expect(fnBody("applyImport", dataSection)).toMatch(/result\.skipped/)
        expect(fnBody("restoreBackupById", dataSection)).toMatch(/skipped/)
    })

    it("says how many titles an undone import left in the library", () => {
        expect(fnBody("restoreBackupById", dataSection)).toMatch(/Kept \$\{stayed\}/)
        expect(fnBody("undoReaderImport", dataSection)).toMatch(/restoreStayed \|\| " Your library is back/)
    })

    it("says how many values were left out after an import and a restore", () => {
        expect(fnBody("applyImport", dataSection)).toContain("leftOutText(result.leftOut)")
        expect(fnBody("restoreBackupById", dataSection)).toContain("leftOutText(result?.leftOut)")
    })
})
