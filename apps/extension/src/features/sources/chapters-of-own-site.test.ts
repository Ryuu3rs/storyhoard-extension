import type { ChapterRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { fakeSiteAdapter } from "../../fake-sites"
import { chaptersFromPage, chaptersOfOwnSite } from "./title-on-site"

// Which stored chapters of a title count: those of the site it is on, however that site spells its hosts, and those of
// another one only when there is nothing else.

const SITES = { here: "here.example", there: "there.example", family: "family.example", read: "read.family.example" }

beforeEach(() => {
    for (const [id, host] of Object.entries(SITES)) sourceRegistry.register(fakeSiteAdapter(id, host))
})
afterEach(() => {
    for (const id of Object.keys(SITES)) sourceRegistry.unregister(id)
})

const chapter = (sourceId: string, number: number, host = SITES[sourceId as keyof typeof SITES]): ChapterRecord => ({
    ...{ id: `${sourceId}:${host}:${number}`, mangaId: "moon", sourceId, title: `Chapter ${number}` },
    ...{ url: `https://${host}/manga/moon/ch-${number}`, sortKey: number }
})
const titleOn = (sourceId: keyof typeof SITES, more: Partial<LibraryManga> = {}): LibraryManga => ({
    ...{ id: "moon", title: "Moon", normalizedTitle: "moon", authors: [], status: "ongoing" },
    ...{ sourceId, sourceUrl: `https://${SITES[sourceId]}/manga/moon/ch-1`, addedAt: 1, updatedAt: 1 },
    ...{ mangaUrl: `https://${SITES[sourceId]}/manga/moon` },
    ...more
})

it("leaves out the chapters of the site a title was moved away from", () => {
    const own = [chapter("here", 1), chapter("here", 2)]
    expect(chaptersOfOwnSite(titleOn("here"), [chapter("there", 1), ...own, chapter("there", 3)])).toEqual(own)
})

it("keeps the chapters of the other site as long as its own has none", () => {
    const old = [chapter("there", 1), chapter("there", 2)]
    expect(chaptersOfOwnSite(titleOn("here"), old)).toEqual(old)
})

it("keeps the chapters its own site has on another host", () => {
    const own = [chapter("here", 1, "pages.example"), chapter("here", 2)]
    expect(chaptersOfOwnSite(titleOn("here"), own)).toEqual(own)
})

it("tells a site from another one under its host when both are added", () => {
    const own = [chapter("family", 1)]
    expect(chaptersOfOwnSite(titleOn("family"), [...own, chapter("read", 1), chapter("read", 2)])).toEqual(own)
})

it("takes a host under the one of its site for the same site when only that is added", () => {
    sourceRegistry.unregister("read")
    const all = [chapter("family", 1), chapter("read", 2)]
    expect(chaptersOfOwnSite(titleOn("family"), all)).toEqual(all)
})

it("leaves out a chapter above a latest that was taken back", () => {
    const title = titleOn("here", { latestChapterNumber: 2, latestResetAt: 5 })
    const stored = [1, 2, 3].map(number => chapter("here", number))
    expect(chaptersOfOwnSite(title, stored)).toEqual(stored.slice(0, 2))
    expect(chaptersOfOwnSite({ ...title, lastReadChapterNumber: 3 }, stored)).toEqual(stored)
})

it("offers a page of its own site only the chapters there, and a page of the old one all", () => {
    const own = [chapter("here", 1), chapter("here", 2)]
    const all = [chapter("there", 1), ...own]
    const offered = (sourceId: string, url: string) =>
        chaptersFromPage(titleOn("here"), sourceRegistry.get(sourceId), url, all)
    expect(offered("here", own[0]!.url)).toEqual(own)
    expect(offered("here", "https://pages.example/manga/moon/ch-1")).toEqual(own)
    expect(offered("there", all[0]!.url)).toEqual(all)
})

it("offers a page no added source reads the chapters by its host", () => {
    const own = [chapter("here", 1)]
    const all = [chapter("there", 1), ...own]
    expect(chaptersFromPage(titleOn("here"), undefined, own[0]!.url, all)).toEqual(own)
    expect(chaptersFromPage(titleOn("here"), undefined, all[0]!.url, all)).toEqual(all)
})

it("offers a page on another address of the title's site only the chapters there", () => {
    const twin = fakeSiteAdapter("twin", "twin.example")
    twin.manifest.domains.push(SITES.here)
    const own = [chapter("here", 1)]
    const all = [chapter("there", 1), ...own]
    expect(chaptersFromPage(titleOn("here"), twin, "https://twin.example/manga/moon/ch-1", all)).toEqual(own)
})
