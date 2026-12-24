import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// The product is called StoryHoard. The names it had before may stand in comments and in the ids a stored library or
// an installed copy hangs on (all in small letters), but in nothing a reader or a visitor of the repository gets to see.
const FORMER_NAMES = /\bAMR\b|\bAll Mangas Reader\b/

const EXTENSION = join(__dirname, "../..")
const REPOSITORY = join(EXTENSION, "../..")
// These still write it into the console: another change has them in hand.
const LEFT = [
    "src/core/log.ts",
    "src/features/account-sync/account-handlers.ts",
    "src/features/account-sync/sync-data-permission.ts"
]

function sourceFiles(dir: string): string[] {
    return readdirSync(join(EXTENSION, dir), { withFileTypes: true }).flatMap(entry => {
        const path = `${dir}/${entry.name}`
        if (entry.isDirectory()) return entry.name === "test-support" ? [] : sourceFiles(path)
        return /\.(ts|svelte|html)$/.test(entry.name) && !entry.name.includes(".test.") ? [path] : []
    })
}

const isComment = (line: string) => /^\s*(\/\/|\/?\*|<!--)/.test(line)
const linesWithFormerName = (path: string) =>
    readFileSync(path, "utf8")
        .split("\n")
        .filter(line => !isComment(line))
        .map(line => line.replace(/\s\/\/ .*$/, ""))
        .filter(line => FORMER_NAMES.test(line))

describe("the former names of the product", () => {
    it("are in no text the extension shows or logs", () => {
        const files = ["entrypoints", "src"].flatMap(sourceFiles)
        expect(files.length).toBeGreaterThan(200)
        const named = files.filter(file => linesWithFormerName(join(EXTENSION, file)).length > 0)
        expect(named.sort()).toEqual(LEFT)
    })

    it("are not what the repository calls itself", () => {
        const { name, description } = JSON.parse(readFileSync(join(REPOSITORY, "package.json"), "utf8"))
        const lock = JSON.parse(readFileSync(join(REPOSITORY, "package-lock.json"), "utf8"))
        expect(name).toBe("storyhoard-extension")
        expect([lock.name, lock.packages[""].name]).toEqual([name, name])
        expect(description).toContain("StoryHoard")
        expect(linesWithFormerName(join(REPOSITORY, "README.md"))).toEqual([])
    })
})
