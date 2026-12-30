import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { findSameSeries } from "./same-series"

const row = (slug: string, name = "Quiet Harbor", more: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `reader.example:manga:${slug}`,
    title: name,
    normalizedTitle: name.toLowerCase(),
    sourceId: "reader.example",
    sourceMangaId: slug,
    sourceUrl: `https://reader.example/manga/${slug}`,
    mangaUrl: `https://reader.example/manga/${slug}`,
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    ...more
})
const PLAIN = row("quiet-harbor")
const NUMBERED = row("quiet-harbor_142")
const found = (...rows: LibraryManga[]) =>
    findSameSeries(rows).map(({ plain, numbered }) => [plain.sourceMangaId, numbered.sourceMangaId])
const PAIR = [["quiet-harbor", "quiet-harbor_142"]]

describe("two titles that can be one series", () => {
    it.each(["_", "-", "."])("are found when the site puts %s and a number behind the name", separator => {
        const slug = `quiet-harbor${separator}142`
        expect(found(row(slug), PLAIN)).toEqual([["quiet-harbor", slug]])
    })

    it.each([
        ["a slash at the end", { mangaUrl: "https://reader.example/manga/quiet-harbor/" }],
        ["www in front", { mangaUrl: "https://www.reader.example/manga/quiet-harbor" }],
        ["another way to write the name", { title: "QUIET  Harbor!" }],
        ["the name the reader sees", { title: "Quiet Harbor Raw", displayTitle: "Quiet Harbor" }],
        ["the same AniList entry", { anilistId: 5 }]
    ])("are found with %s", (_, more) => {
        const known = "anilistId" in more ? { ...NUMBERED, anilistId: 5 } : NUMBERED
        expect(found({ ...PLAIN, ...more }, known)).toEqual(PAIR)
    })

    it("are named by the numbered address, whatever ids the titles have", () => {
        const [pair] = findSameSeries([
            { ...PLAIN, id: "a" },
            { ...NUMBERED, id: "b" }
        ])
        expect(pair).toMatchObject({ address: "reader.example/manga/quiet-harbor_142" })
    })

    it("are each asked about when two numbers share the name", () => {
        expect(found(PLAIN, NUMBERED, row("quiet-harbor_9"))).toHaveLength(2)
        expect(found(NUMBERED, row("quiet-harbor_9"))).toEqual([])
    })

    const other = (more: Partial<LibraryManga>) => ({ ...NUMBERED, ...more })
    it.each<[string, LibraryManga]>([
        ["a sequel by its name", row("quiet-harbor-2", "Quiet Harbor 2")],
        ["a sequel by the name the reader sees", other({ displayTitle: "Quiet Harbor 2" })],
        ["a title of another name", other({ title: "Loud Harbor" })],
        ["a title without a name", other({ title: "" })],
        ["a title of another site", other({ sourceId: "other.example" })],
        ["a page of another host", other({ mangaUrl: "https://other.example/manga/quiet-harbor_142" })],
        ["a page in another folder", other({ mangaUrl: "https://reader.example/novel/quiet-harbor_142" })],
        ["a page deeper down", other({ mangaUrl: "https://reader.example/manga/quiet-harbor/quiet-harbor_142" })],
        ["a number without a separator", row("quiet-harbor142")],
        ["words behind the name", row("quiet-harbor-side-story")],
        ["a number with letters", row("quiet-harbor_14b")],
        ["an address with a query", other({ mangaUrl: "https://reader.example/manga/quiet-harbor_142?a=1" })],
        ["no address", other({ mangaUrl: undefined as unknown as string })],
        ["an address that cannot be read", other({ mangaUrl: "https://reader.example/manga/%E0_142" })],
        ["the same address", { ...PLAIN, id: "twin" }]
    ])("are not asked about: %s", (_, second) => {
        expect(found(PLAIN, second)).toEqual([])
    })

    it("are not asked about when both titles without a name match, or AniList or the catalog has them as two", () => {
        expect(found({ ...PLAIN, title: "" }, { ...NUMBERED, title: "" })).toEqual([])
        expect(found({ ...PLAIN, anilistId: 1 }, { ...NUMBERED, anilistId: 2 })).toEqual([])
        expect(found({ ...PLAIN, workId: "a" }, { ...NUMBERED, workId: "b" })).toEqual([])
    })

    it("are not asked about when the address is only numbers", () => {
        expect(found(row("12"), row("12-34"))).toEqual([])
    })
})
