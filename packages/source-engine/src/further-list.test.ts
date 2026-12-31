import { describe, expect, it } from "vitest"
import { isNamedByTheWay } from "./further-list"

const list = (...numbers: number[]) => numbers.map(sortKey => ({ sortKey }))

describe("a few chapters that a page names by the way", () => {
    it.each([[[8, 18]], [[1, 5]], [[1, 2, 40]]])("are %j", numbers => {
        expect(isNamedByTheWay(list(...numbers))).toBe(true)
    })

    it.each([[[]], [[1]], [[18]], [[2, 1]], [[7, 8, 9]], [[1, 1.5, 2]], [[1, 2, 3, 40]], [[Infinity]]])(
        "are not %j",
        numbers => {
            expect(isNamedByTheWay(list(...numbers))).toBe(false)
        }
    )
})
