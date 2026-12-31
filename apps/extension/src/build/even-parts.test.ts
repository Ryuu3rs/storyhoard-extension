import { describe, expect, it } from "vitest"
import { evenParts, longestFirst } from "../../test-support/even-parts"
import seconds from "../../test-support/test-seconds.json"

const same = (path: string) => path
const LISTED = Object.keys(seconds)
const FILES = [...LISTED, ...Array.from({ length: 400 }, (_, i) => `src/new/file-${i}.test.ts`)]
const total = (files: string[]) =>
    files.reduce((sum, file) => sum + ((seconds as Record<string, number>)[file] ?? 1), 0)

describe("the parts the tests are divided into", () => {
    it.each([1, 2, 4, 7, 16])("run every file exactly once in %i parts", count => {
        const parts = evenParts(FILES, count, same)
        expect(parts).toHaveLength(count)
        expect(parts.flat().sort()).toEqual([...FILES].sort())
    })

    it("are the same whatever order and folder the files come in", () => {
        const elsewhere = [...FILES].reverse().map(file => `C:\\work\\apps\\extension\\${file.replaceAll("/", "\\")}`)
        const names = evenParts(elsewhere, 7, same).map(part =>
            part.map(file => file.replaceAll("\\", "/").replace("C:/work/apps/extension/", ""))
        )
        expect(names).toEqual(evenParts(FILES, 7, same))
    })

    it("take about as long as each other", () => {
        const times = evenParts(FILES, 7, same).map(total)
        expect(Math.max(...times) / Math.min(...times)).toBeLessThan(1.05)
    })

    it("start with the files that take longest", () => {
        const times = longestFirst(FILES, same).map(file => total([file]))
        expect(times).toEqual([...times].sort((a, b) => b - a))
    })
})
