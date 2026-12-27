import { parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { vi } from "vitest"
import type { HandlerContext } from "../background/handler-types"
import type { LibraryManga } from "../core/db/database"

// Added sites a title can move between, read by the background's own handlers over a fake database. No page of them
// answers, as behind a bot wall. The test mocks the settings, the site approvals, the tab fetch and the notifications,
// and imports "fake-indexeddb/auto" before anything else.
export type SiteShape = {
    page: (series: string) => string
    chapter: (series: string, number: number) => string
    match: { manga: string; chapter: string }
    template: string
}

const NAME = "([^/]+)"
export const folderShape = (folder: string, behind = "", word = "chapter-"): SiteShape => ({
    page: series => `${folder}/${series}${behind}`,
    chapter: (series, number) => `${folder}/${series}${behind}/${word}${number}`,
    match: { manga: `^${folder}/${NAME}${behind}/?$`, chapter: `^${folder}/${NAME}${behind}/${word}([0-9]+)/?$` },
    template: `${folder}/{slug}${behind}`
})
export const NOVEL = folderShape("/novel")

export async function movedSites() {
    const stored = new Map<string, unknown>()
    vi.stubGlobal("browser", {
        action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined },
        permissions: { contains: async () => true, getAll: async () => ({ origins: ["<all_urls>"] }) },
        alarms: { create: vi.fn(), clear: vi.fn() },
        tabs: { query: async () => [] },
        storage: {
            local: {
                get: async (key?: string | string[]) => {
                    const keys = key === undefined ? [...stored.keys()] : [key].flat()
                    return Object.fromEntries(
                        keys.filter(k => stored.has(k)).map(k => [k, structuredClone(stored.get(k))])
                    )
                },
                set: async (items: Record<string, unknown>) => {
                    for (const [key, value] of Object.entries(items)) stored.set(key, structuredClone(value))
                },
                remove: async (key: string | string[]) => [key].flat().forEach(k => stored.delete(k))
            }
        }
    })
    vi.stubGlobal("fetch", async (input: string | URL) => {
        const response = new Response("", { status: 404 })
        Object.defineProperty(response, "url", { value: String(input) })
        return response
    })
    const { db, trackTitles } = await import("../core/db/database")
    const { readerHandlers } = await import("../features/on-page/handlers")
    const { backgroundWorkSettled, captureChapter } = await import("../features/on-page/capture")
    const { registerProfile } = await import("../features/sources/arch-sources")
    const { clearSourceResponseCaches } = await import("../features/sources/sources")
    const { _resetRefreshCooldownForTests } = await import("../features/updates/chapter-cache")
    const { rekeyManga, switchMangaSource } = await import("../core/repositories/library")

    const pageOf = (host: string, series: string, shape = NOVEL) => `https://${host}${shape.page(series)}`
    const chapterOf = (host: string, series: string, number: number, shape = NOVEL) =>
        `https://${host}${shape.chapter(series, number)}`

    function addSite(host: string, shape: Pick<SiteShape, "match" | "template"> = NOVEL) {
        const parsed = parseProfile({
            profileFormat: 2,
            id: host,
            name: host,
            engine: "generic",
            numberingKind: "chapter",
            origin: `https://${host}`,
            domains: [host],
            languages: ["en"],
            capabilities: ["manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${host}/*`],
            match: shape.match,
            series: { urlTemplate: shape.template, titlePattern: "<title>(?<title>[^<]+)</title>" }
        })
        if (!parsed.ok || !registerProfile(parsed.profile)) throw new Error(`${host} was not added`)
    }

    return {
        db,
        // What the extension keeps in local storage, to give each of several devices its own.
        stored,
        addSite,
        pageOf,
        chapterOf,
        async reset() {
            await backgroundWorkSettled()
            for (const { manifest } of sourceRegistry.list())
                if (manifest.id.endsWith(".example")) sourceRegistry.unregister(manifest.id)
            await Promise.all(db.tables.map(table => table.clear()))
            stored.clear()
            _resetRefreshCooldownForTests()
            clearSourceResponseCaches()
        },
        // A title that lives at a series of a site, by any id.
        putTitle: (id: string, host: string, series: string, read: number, more: Partial<LibraryManga> = {}) =>
            trackTitles([id], () =>
                db.manga.put({
                    id,
                    title: id,
                    normalizedTitle: id,
                    authors: [],
                    status: "ongoing",
                    addedAt: 1,
                    updatedAt: 1,
                    sourceId: host,
                    sourceMangaId: series,
                    mangaUrl: pageOf(host, series),
                    sourceUrl: chapterOf(host, series, 3),
                    lastReadChapterNumber: read,
                    ...more
                })
            ),
        capture: captureChapter,
        // "Mark read" on the page or in the popup.
        markRead: (url: string) =>
            readerHandlers["chapter:track"]!({ type: "chapter:track", url } as never, { sender: {} } as HandlerContext),
        // A visit to a page of a site that is not added.
        visitUnknown: (url: string) =>
            readerHandlers["work:track-detected"]!(
                { type: "work:track-detected", url } as never,
                { sender: { tab: { id: 1, url }, url, frameId: 0 } } as never
            ),
        async changeSource(mangaId: string, host: string, series: string, shape = NOVEL) {
            const url = pageOf(host, series, shape)
            const chapters = [1, 2, 3].map(number => ({
                id: `${host}:chapter:${series}:${number}`,
                mangaId,
                sourceId: host,
                title: `Chapter ${number}`,
                url: chapterOf(host, series, number, shape),
                sortKey: number
            }))
            const latest = chapters.at(-1)!
            await switchMangaSource({
                mangaId,
                sourceId: host,
                chapters,
                mangaPatch: {
                    sourceId: host,
                    sourceMangaId: series,
                    mangaUrl: url,
                    sourceUrl: latest.url,
                    latestChapterId: latest.id,
                    latestChapterNumber: latest.sortKey
                },
                numberingUnreliable: false,
                sourceLink: {
                    mangaId,
                    sourceId: host,
                    sourceMangaId: series,
                    url,
                    title: "x",
                    addedAt: 1,
                    updatedAt: Date.now()
                }
            })
        },
        // Links the title to the address of another series, which gives it that one's id. Returns the id.
        async linkTo(mangaId: string, host: string, series: string, shape = NOVEL) {
            const id = `${host}:manga:${series}`
            const url = pageOf(host, series, shape)
            const at = { sourceId: host, sourceMangaId: series }
            const title = (await db.manga.get(mangaId))!
            await rekeyManga(
                mangaId,
                { ...title, ...at, id, mangaUrl: url, sourceUrl: chapterOf(host, series, 3, shape) },
                { ...at, mangaId: id, url, title: "x", addedAt: 1, updatedAt: 1 }
            )
            return id
        },
        titles: () => db.manga.toArray(),
        // How far every title is read.
        reading: async () =>
            Object.fromEntries((await db.manga.toArray()).map(title => [title.id, title.lastReadChapterNumber]))
    }
}
