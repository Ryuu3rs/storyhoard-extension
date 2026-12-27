import { describe, expect, it } from "vitest"
import { addressShape } from "./address-shape"

describe("the shape of an address", () => {
    it.each([
        [
            "https://reader.example/comics/blue-moon-tale/chapter-116-57004",
            57004,
            "/comics/<name>/chapter-<3 digits>-57004"
        ],
        ["https://reader.example/xyz/blue-moon-tale/chapter-12", 12, "/<word>/<name>/chapter-12"],
        ["https://reader.example/en/title/Moon/ch12.5", undefined, "/en/title/<word>/ch<2 digits>.<1 digit>"],
        ["https://reader.example/read/chapter-12.5", 12.5, "/read/chapter-12.5"],
        ["https://reader.example/read/ep7/", 7, "/read/ep7/"],
        ["https://reader.example/%E6%9C%88/123456", undefined, "/<word>/<6 digits>"],
        [
            "https://reader.example/v/4f1c2a9b-77aa-4d1e-9f00-aabbccddeeff",
            undefined,
            "/v/<code of 8>-<code of 4>-<code of 4>-<code of 4>-<word>"
        ]
    ])("%s", (address, taken, shape) => {
        expect(addressShape(address, taken)).toBe(shape)
    })

    it("names no value and no unknown field of a query, and nothing after a #", () => {
        expect(
            addressShape("https://reader.example/viewer?episode_no=57004&auth=s3cret&title_no=9#user-77", 57004)
        ).toBe("/viewer?episode_no=<value>&<word>=<value>&title_no=<value>#<text>")
    })

    it("keeps nothing of a text that is no address", () => {
        expect(addressShape("C:\\Users\\sam\\list.html")).not.toContain("sam")
        expect(addressShape("chapter 12")).toBe("not an address")
    })
})
