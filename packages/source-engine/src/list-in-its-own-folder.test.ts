import type { SourceContext, SourceManga } from "@amr/source-sdk"
import { expect, it } from "vitest"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { parseProfile } from "./profile-schema"

const ORIGIN = "https://reader.example"
const SERIES = `${ORIGIN}/manga/lantern`

function site(chapters: string) {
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
        match: { manga: "^/manga/([^/]+)/?$", chapter: `^/manga/([^/]+)/${chapters}(\\d+)/?$` },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: `href="(?<chapterUrl>/manga/{slug}/${chapters}(?<chapterNumber>[0-9]+))"` }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return createAdapterFromProfile(parsed.profile)
}

// The page of a series links its newest chapters and names an address for the others. What that address answers with is
// read, unless it is itself the start of a chapter address, which a script puts the number behind.
async function askedFor(chapters: string, named: string) {
    const links = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, n) => from + n)
            .map(n => `<a href="/manga/lantern/${chapters}${n}">Chapter ${n}</a>`)
            .join("")
    const asked: string[] = []
    const request = {
        getText: async (address: string | URL) => {
            asked.push(new URL(address).pathname)
            return asked.length === 1 ? `${links(38, 40)}<div data-all="${named}"></div>` : links(1, 41)
        }
    }
    const logger = { debug: () => undefined, warn: () => undefined }
    const manga = { manga: { id: "reader.example:manga:lantern" }, sourceMangaId: "lantern", url: SERIES }
    const listed = await site(chapters).listChapters(
        { manga: manga as unknown as SourceManga, knownLatestSortKey: 41 },
        { request, now: () => 0, logger } as unknown as SourceContext
    )
    return { asked: asked.slice(1), count: listed.length }
}

it("reads the list in the folder that holds all chapters of the series", async () => {
    const list = "/manga/lantern/chapters/"
    expect(await askedFor("chapters/", list)).toEqual({ asked: [list], count: 41 })
})

it.each([
    ["chapter-", "/manga/lantern/chapter-"],
    ["chapter-", "/manga/lantern/chapter"],
    ["chapter/", "/manga/lantern/chapter/"],
    ["chapter/", "/manga/lantern/chapter"]
])("asks for no address that is only the start of a chapter: %sN at %s", async (chapters, start) =>
    expect(await askedFor(chapters, start)).toEqual({ asked: [], count: 3 })
)
