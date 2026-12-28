import type { SourceContext, SourceManga } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { parseProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"
const SERIES = `${ORIGIN}/manga/lantern`

const site = (listSource: "fetch" | "tab") => {
    const parsed = parseProfile({
        profileFormat: 2,
        id: "reader.example",
        name: "Example Reader",
        engine: "generic",
        origin: ORIGIN,
        domains: ["reader.example"],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`${ORIGIN}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-(\\d+(?:\\.\\d+)?)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' },
        listSource
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return createAdapterFromProfile(parsed.profile)
}
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
const address = (chapter: number) => `/manga/lantern/chapter-${chapter}`

// What the check reads of a page that links some chapters and names others in its own data.
async function listed(links: number[], data: number[], known: number | undefined, listSource: "fetch" | "tab") {
    const html =
        links.map(chapter => `<a href="${address(chapter)}">Chapter ${chapter}</a>`).join("") +
        `<script>window.chapters = ${JSON.stringify(data.map(address))}</script>`
    const context = {
        request: { getText: async () => html },
        now: () => 0,
        logger: { debug: () => undefined, warn: () => undefined }
    } as unknown as SourceContext
    const manga = { manga: { id: "reader.example:manga:lantern" }, sourceMangaId: "lantern", url: SERIES }
    const input = {
        manga: manga as unknown as SourceManga,
        ...(known === undefined ? {} : { knownLatestSortKey: known })
    }
    const chapters = await site(listSource).listChapters(input, context)
    return chapters.map(({ sortKey }) => sortKey).sort((a, b) => a - b)
}

// The data of a page holds other numbers in the shape of a chapter: the id of one, or a year. Taken for the newest
// chapter, such a number is told as new and hides every real one after it.
describe("a number in the data of a page that no chapter can have", () => {
    it.each([9_475_194, 2026, 155])("is left out beside the real ones: %i", async stray => {
        expect(await listed(range(80, 100), [...range(1, 101), stray], 101, "fetch")).toEqual(range(1, 101))
    })

    it("is left out on a page that links no chapter, where nothing is known yet", async () => {
        expect(await listed([], [...range(1, 60), 9_475_194], undefined, "tab")).toEqual(range(1, 60))
    })

    it("does not take the chapters of a long pause with it, nor those behind a gap", async () => {
        expect(await listed(range(1, 20), range(1, 70), 21, "fetch")).toEqual(range(1, 70))
        const withGap = [...range(1, 30), ...range(75, 100)]
        expect(await listed(range(1, 20), withGap, 21, "fetch")).toEqual(withGap)
    })
})
