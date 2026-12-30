import { expect, it } from "vitest"
import { isNumberedCopy } from "./series-address"

const at = (path: string) => `https://reader.example/manga/${path}`

it.each([
    ["quiet-harbor_142", "quiet-harbor", true],
    ["quiet-harbor-142/", "quiet-harbor", true],
    ["quiet-harbor.142", "quiet-harbor/", true],
    ["quiet-harbor", "quiet-harbor_142", false],
    ["quiet-harbor", "quiet-harbor", false],
    ["new-harbor", "old-harbor", false],
    ["quiet-harbor_142", "quiet-harbor_7", false],
    ["quiet-harbor142", "quiet-harbor", false],
    ["12-34", "12", false]
])("%s beside %s: %s", (numbered, plain, is) => {
    expect(isNumberedCopy(at(numbered), at(plain))).toBe(is)
})

it("is never so for an address that is missing or broken", () => {
    expect(isNumberedCopy(undefined, undefined)).toBe(false)
    expect(isNumberedCopy(at("quiet-harbor_142"), undefined)).toBe(false)
    expect(isNumberedCopy(at("%E0_142"), at("%E0"))).toBe(false)
})
