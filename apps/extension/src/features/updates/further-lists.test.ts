import { describe, expect, it } from "vitest"
import { titlesBehind } from "./further-lists"

describe("the titles of a site whose lists end early for want of an answer", () => {
    const TITLES = ["a", "b", "c", "d"]

    it.each<[string, Record<string, boolean>, string[], string[]]>([
        ["those read now", { a: true, b: true, c: false }, [], ["a", "b"]],
        ["with those that were behind and were not read", { c: false, d: false }, ["a", "b"], ["a", "b"]],
        ["without one whose list is whole now", { a: false }, ["a", "b"], ["b"]],
        ["without one that left the library or its site", {}, ["a", "gone"], ["a"]]
    ])("%s", (_, ends, before, expected) => {
        const site = { failed: 6, ends: new Map(Object.entries(ends)) }
        expect(titlesBehind(site, TITLES, before)).toEqual(expected)
        expect(titlesBehind({ ...site, isUp: true }, TITLES, before)).toEqual([])
    })
})
