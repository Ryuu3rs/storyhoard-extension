import { describe, expect, it } from "vitest"
import {
    formerIdsAfterChange,
    formerIdsAfterUndo,
    formerIdsReadAt,
    formerIdsUnder,
    joinedFormerIds,
    withPlacesRead
} from "./former-ids"

const A = "one.example:manga:quiet-garden"
const title = (id: string, place: string, formerIds?: string[]) => {
    const [sourceId = "", sourceMangaId = ""] = place.split(":manga:")
    return { id, sourceId, sourceMangaId, ...(formerIds ? { formerIds } : {}) }
}
const stripHash = (slug: string) => slug.replace(/-[0-9a-f]{8}$/, "")

describe("the places a title was read at", () => {
    it("are found in what version 0.35.3 stored as read, on other sites only", () => {
        const read = (chapterId: string, mangaId = A) => ({ mangaId, chapterId })
        const reading = [
            read("one.example:chapter:quiet-garden:1"),
            read(`${A}:ext:ch-4`),
            read("two.example:chapter:garden-2:10.5"),
            read("detected:read.two.example:manga:garden:ext:ch-4"),
            read("four.example:chapter:x:y:3"),
            read("five.example:chapter:%E3%81%82:7"),
            // No series in it, a list that was waited for, another series of the site it is on, and folders.
            read("api:chapter:0b1c-22"),
            read(`${A}:pending`),
            read("six.example:manga:garden:pending"),
            read("three.example:chapter:other-series:1"),
            read("detected:seven.example:manga:en:ext:ch-1"),
            read("detected:seven.example:manga:season-2:ext:ch-1"),
            read("eight.example:chapter:not-mine:1", "eight.example:manga:not-mine"),
            { mangaId: A, chapterId: undefined as never }
        ]
        expect(withPlacesRead([title(A, "three.example:manga:g"), title("b:manga:b", "b:manga:b")], reading)).toEqual([
            title(A, "three.example:manga:g", [
                "two.example:manga:garden-2",
                "detected:read.two.example:manga:garden",
                "four.example:manga:x:y",
                "five.example:manga:%E3%81%82"
            ])
        ])
    })

    it("get the title's id when the reader takes it away from there, and nothing that was never read", () => {
        const away = { sourceId: "two.example", sourceMangaId: "garden" }
        expect(formerIdsAfterChange(title(A, A), away)).toEqual([A])
        expect(formerIdsAfterChange(title("detected:one.example:manga:quiet-garden", A), away)).toEqual([
            "detected:one.example:manga:quiet-garden"
        ])
        expect(formerIdsAfterChange(title(A, "two.example:manga:wrong", [A]), { sourceId: "three.example" })).toEqual([
            A
        ])
        expect(formerIdsAfterChange({ id: A, sourceId: "one.example" }, away)).toEqual([A])
        // The same series, on a site the reader added.
        const added = { sourceId: "one.example", sourceMangaId: "quiet-garden" }
        expect(
            formerIdsAfterChange(title("detected:one.example:manga:quiet-garden", "detected:" + A), added)
        ).toBeUndefined()
    })

    it("lose the one the reader left for another series of the site", () => {
        const wrong = title(A, "two.example:manga:wrong", [A, "two.example:manga:wrong"])
        expect(formerIdsAfterChange(wrong, { sourceId: "detected:two.example", sourceMangaId: "garden" })).toEqual([A])
        expect(formerIdsAfterChange(wrong, { sourceId: "three.example", sourceMangaId: "wrong" })).toEqual([
            A,
            "two.example:manga:wrong"
        ])
    })

    it("are what they were once a source change is undone, with what was read since", () => {
        const before = title(A, A, ["three.example:manga:g"])
        const undone = title(A, "two.example:manga:wrong", ["three.example:manga:g", A, "two.example:manga:wrong"])
        expect(formerIdsAfterUndo(undone, before)).toEqual(["three.example:manga:g"])
        const beforeAway = title(A, "three.example:manga:g", [A])
        expect(formerIdsAfterUndo(undone, beforeAway)).toEqual([A, "three.example:manga:g"])
    })

    it("go along to another id and into a title it is merged with", () => {
        const next = "two.example:manga:garden"
        expect(formerIdsUnder(next, title(A, A, [next, "three.example:manga:g"]))).toEqual(["three.example:manga:g", A])
        expect(
            formerIdsUnder(
                "detected:x.example:manga:q-season-2",
                title("detected:x.example:manga:season-2", "x:manga:y")
            )
        ).toBeUndefined()
        const left = title(A, next, [A])
        expect(joinedFormerIds(left, title("four.example:manga:q", "four.example:manga:q", [A]))).toEqual([
            "four.example:manga:q",
            A
        ])
        expect(joinedFormerIds(title(A, A), title("four.example:manga:q", "four.example:manga:q", [A]))).toEqual([
            "four.example:manga:q"
        ])
    })

    it("get a page the title is read at, once, and a new hash in place of the old one", () => {
        const at = (slug: string, formerIds?: string[]) =>
            formerIdsReadAt(title(A, `two.example:manga:${slug}`, formerIds), "two.example", stripHash)
        expect(at("garden-1a2b3c4d")).toEqual(["two.example:manga:garden-1a2b3c4d"])
        expect(at("garden-1a2b3c4d", ["detected:two.example:manga:garden-1a2b3c4d"])).toBeUndefined()
        expect(at("garden-9f8e7d6c", [A, "two.example:manga:garden-1a2b3c4d", "two.example:manga:gardens"])).toEqual([
            A,
            "two.example:manga:gardens",
            "two.example:manga:garden-9f8e7d6c"
        ])
        expect(formerIdsReadAt(title(A, A), "one.example")).toBeUndefined()
        expect(formerIdsReadAt(title(A, "two.example:manga:garden"), "one.example")).toBeUndefined()
        const many = Array.from({ length: 20 }, (_, n) => `site-${n}.example:manga:garden`)
        expect(at("garden", many)).toEqual([...many.slice(1), "two.example:manga:garden"])
    })
})
