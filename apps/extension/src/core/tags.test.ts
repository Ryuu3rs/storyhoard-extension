import { describe, expect, it } from "vitest"
import { changedTags, withTags, type TagChange } from "./tags"

describe("changedTags", () => {
    it.each<[string, string[] | undefined, TagChange, string[]]>([
        ["adds at the end", ["a"], { add: ["b", "c"] }, ["a", "b", "c"]],
        ["adds to a title without tags", undefined, { add: ["a"] }, ["a"]],
        ["does not add a tag twice", ["a", "b"], { add: ["b", " a ", "c", "c"] }, ["a", "b", "c"]],
        ["drops blanks", ["a"], { add: ["", "  "] }, ["a"]],
        ["takes tags away", ["a", "b", "c"], { remove: ["c", "a"] }, ["b"]],
        ["takes nothing away that is not there", ["a"], { remove: ["b"] }, ["a"]],
        ["renames a tag in its place", ["a", "b", "c"], { add: ["x"], remove: ["b"] }, ["a", "x", "c"]],
        ["renames a tag to one the title has", ["a", "b", "c"], { add: ["c"], remove: ["a"] }, ["c", "b"]],
        ["gives no new name to a title without the old tag", ["a"], { add: ["x"], remove: ["b"] }, ["a"]],
        ["leaves the tags as they are when nothing changes", ["a", "b"], {}, ["a", "b"]]
    ])("%s", (_, tags, change, expected) => {
        expect(changedTags(tags, change)).toEqual(expected)
    })
})

describe("withTags", () => {
    it("keeps the rest of the row, and no empty list", () => {
        const row = { id: "t", categories: ["a"] }
        expect(withTags(row, { add: ["b"] })).toEqual({ id: "t", categories: ["a", "b"] })
        expect(withTags(row, { remove: ["a"] })).toEqual({ id: "t" })
        expect(row.categories).toEqual(["a"])
    })
})
