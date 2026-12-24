import "fake-indexeddb/auto"
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { draftProfileFromChapterPage, parseProfile } from "@amr/source-engine"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import type { LibraryManga } from "../../core/db/database"

// Every shortcut that marks a title read, run on a title already read past the chapter it names: 45 read, 40 the
// newest the site lists. Only a number typed by hand, or Reset progress, may lower it. A new shortcut gets a row here.

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { mergeImportedManga } = await import("../../core/repositories/library")
const { markCompletedFromAniList } = await import("../../core/repositories/titles")
const { safeParseRuntimeRequest } = await import("../../runtime")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { registerProfile } = await import("../sources/arch-sources")
const { libraryHandlers } = await import("./handlers")
const { catchUp } = await import("./catch-up")

const SITE = "reader.example"
const PATH = "/manga/quiet-harbor/chapter-40"
const URL_40 = `https://${SITE}${PATH}`
const onPage = { sender: { tab: { url: URL_40 }, url: URL_40 } } as unknown as HandlerContext

const title = (sourceId: string, read: number): LibraryManga => ({
    ...{ id: `${sourceId}:manga:quiet-harbor`, title: "Quiet Harbor", normalizedTitle: "quiet harbor" },
    ...{ authors: [], status: "ongoing", sourceId, sourceMangaId: "quiet-harbor", sourceUrl: URL_40 },
    ...{ mangaUrl: `https://${SITE}/manga/quiet-harbor`, addedAt: 1, updatedAt: 1, lastReadAt: 1 },
    ...{ latestChapterNumber: 40, latestChapterId: `${sourceId}:chapter:quiet-harbor:40`, lastReadChapterNumber: read }
})

function addSite() {
    const draft = draftProfileFromChapterPage({ url: URL_40, ogSiteName: "Reader Example", links: [], images: [] })
    const parsed = parseProfile(draft!.profile)
    expect(parsed.ok && registerProfile(parsed.profile)).toBeTruthy()
}

type Shortcut = { source?: string; run: (row: LibraryManga) => Promise<unknown> }
const SHORTCUTS: Record<string, Shortcut> = {
    "Caught up in the library, the drawer and a selection": { run: row => catchUp(row) },
    "Caught up on a page that still shows an older number": {
        run: row => catchUp({ ...row, lastReadChapterNumber: 12 })
    },
    "Mark read on a page of a followed site": {
        run: () => readerHandlers["chapter:track"]!({ type: "chapter:track", url: URL_40 }, onPage)
    },
    "Mark read on a page of a site that is not followed": {
        source: `detected:${SITE}`,
        run: () =>
            readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: URL_40, markRead: true }, onPage)
    },
    "opening the chapter": { run: () => captureChapter(URL_40) },
    "finishing the chapter in the reader": {
        run: row =>
            readerHandlers["reader:progress"]!(
                {
                    ...{ type: "reader:progress", mangaId: row.id, chapterId: row.latestChapterId! },
                    ...{ pageIndex: 9, pageCount: 10, completed: true }
                },
                onPage
            )
    },
    "a title completed on AniList": { run: row => markCompletedFromAniList(row.id, 40, Date.now()) },
    "a list imported again, taking its progress": {
        run: row =>
            mergeImportedManga([{ ...row, lastReadChapterNumber: 40 }], { mergeMatches: true, raiseProgress: true })
    }
}

async function after({ source = SITE, run }: Shortcut, read: number) {
    if (source === SITE) addSite()
    const row = title(source, read)
    await db.manga.put(row)
    await db.chapters.put({
        ...{ id: row.latestChapterId!, mangaId: row.id, sourceId: source, title: "Chapter 40", url: URL_40 },
        sortKey: 40
    })
    await run(row)
    const stored = await db.manga.toArray()
    expect(stored).toHaveLength(1)
    return stored[0]!
}

beforeEach(async () => {
    sourceRegistry.unregister(SITE)
    fakeBrowser.reset()
    // The page's messages reach the real handlers through the real request check.
    vi.spyOn(fakeBrowser.runtime, "sendMessage").mockImplementation((async (message: unknown) => {
        const parsed = safeParseRuntimeRequest(message)
        if (!parsed.success) throw parsed.error
        const request = parsed.data as { type: string }
        const handle = libraryHandlers[request.type as "library:numbers"]!
        return { ok: true, data: await handle(request as never, onPage) }
    }) as never)
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a shortcut that marks a title read", () => {
    it.each(Object.entries(SHORTCUTS))("%s leaves a title read further where it is", async (_, shortcut) => {
        const row = await after(shortcut, 45)
        expect([row.lastReadChapterNumber, row.progressResetAt]).toEqual([45, undefined])
    })

    // The same shortcuts do move a title that is behind, so none of them passes above by doing nothing.
    it.each(Object.entries(SHORTCUTS))("%s moves a title that is behind", async (_, shortcut) => {
        const row = await after(shortcut, 38)
        expect([row.lastReadChapterNumber, row.progressResetAt]).toEqual([40, undefined])
    })

    it("is the only thing that sends chapter numbers, beside the number fields and Reset progress", () => {
        const root = fileURLToPath(new URL("../../..", import.meta.url))
        const sends = ["src", "entrypoints"]
            .flatMap(folder =>
                readdirSync(`${root}/${folder}`, { recursive: true, encoding: "utf8" }).map(file => `${folder}/${file}`)
            )
            .filter(file => /\.(ts|svelte)$/.test(file) && !/\.test\.ts$/.test(file))
            .flatMap(file =>
                [...readFileSync(`${root}/${file}`, "utf8").matchAll(/\{\s*type: "library:numbers"[^}]*\}/g)].map(
                    ([request]) =>
                        `${file.replaceAll("\\", "/")}${request.includes("forwardOnly: true") ? " forward" : ""}`
                )
            )
        expect(sends.sort()).toEqual([
            "entrypoints/app/sections/TitleDrawer.svelte",
            "entrypoints/app/sections/TitleDrawer.svelte",
            "src/features/library/catch-up.ts forward"
        ])
    })
})

describe("a number typed by hand", () => {
    it.each([12, null])("still lowers the progress, with its reset stamp (%s)", async typed => {
        const typing = { type: "library:numbers", lastReadChapterNumber: typed } as const
        const row = await after({ run: ({ id }) => fakeBrowser.runtime.sendMessage({ ...typing, mangaId: id }) }, 45)
        expect(row.lastReadChapterNumber).toBe(typed ?? undefined)
        expect(row.progressResetAt).toBeTypeOf("number")
    })
})
