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
const { readerPageHandlers } = await import("../on-page/reader-page-handlers")
const { captureChapter } = await import("../on-page/capture")
const { registerProfile } = await import("../sources/arch-sources")
const { libraryHandlers } = await import("./handlers")
const { catchUp } = await import("./catch-up")
const { updateSettings } = await import("../../settings")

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
            readerPageHandlers["reader:progress"]!(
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

// Whether the object around this place in the code asks to move forward only.
function isForward(code: string, at: number): boolean {
    let start = at
    for (let depth = 0; start >= 0; start--) {
        if (code[start] === "}") depth++
        else if (code[start] === "{" && depth-- === 0) break
    }
    let end = at
    for (let depth = 0; end < code.length; end++) {
        if (code[end] === "{") depth++
        else if (code[end] === "}" && depth-- === 0) break
    }
    return code.slice(start, end).includes("forwardOnly: true")
}

// The shipped files a pattern is found in, once for each place.
function mentions(pattern: RegExp): string[] {
    const root = fileURLToPath(new URL("../../..", import.meta.url))
    return (
        ["src", "entrypoints"]
            .flatMap(folder =>
                readdirSync(`${root}/${folder}`, { recursive: true, encoding: "utf8" }).map(file => `${folder}/${file}`)
            )
            // No shipped file uses the tools of the tests (see change-events.coverage.test.ts).
            .filter(file => /\.(ts|svelte)$/.test(file) && !/\.test\.ts$|[\\/]test-support[\\/]/.test(file))
            .flatMap(file => {
                const code = readFileSync(`${root}/${file}`, "utf8")
                const name = file.replaceAll("\\", "/")
                return [...code.matchAll(pattern)].map(({ index }) => name + (isForward(code, index) ? " forward" : ""))
            })
            .sort()
    )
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

    // Every mention counts, whatever the order of a request's keys or the name it is kept under: a new one fails here
    // until it is listed, with a row above if it is a shortcut.
    it("is the only thing that writes chapter numbers, beside the number fields and Reset progress", () => {
        expect(mentions(/["'`]library:numbers["'`]/g)).toEqual([
            "entrypoints/app/sections/TitleDrawer.svelte",
            "entrypoints/app/sections/TitleDrawer.svelte",
            "src/features/library/catch-up.ts forward",
            "src/features/library/handlers.ts",
            // Only names who wrote a number, for the event log.
            "src/features/support/library-log.ts",
            "src/runtime.ts",
            "src/runtime.ts"
        ])
        expect(mentions(/\bsetChapterNumbers\b/g)).toEqual([
            "src/core/repositories/titles.ts",
            "src/features/library/handlers.ts",
            "src/features/library/handlers.ts"
        ])
    })

    it.each([
        ['{ type: "library:numbers", mangaId, forwardOnly: true }', true],
        ['{ mangaId, forwardOnly: true, type: "library:numbers" }', true],
        ['{ ...{ mangaId }, type: "library:numbers", lastReadChapterNumber: 4 }', false],
        ['{ mangaId, type: "library:numbers" }; send({ forwardOnly: true })', false]
    ])("the check above reads the whole request: %s", (code, forward) => {
        expect(isForward(code, code.indexOf('"library:numbers"'))).toBe(forward)
    })
})

describe("Caught up on a title read past the latest", () => {
    const LONG_AGO = Date.now() - 400 * 86_400_000
    const PLACE = { lastReadChapterId: "own:45", lastReadChapterUrl: `https://${SITE}/manga/quiet-harbor/chapter-45` }
    const caughtUp = async (extra: Partial<LibraryManga>) => {
        await updateSettings({ autoPauseDays: 30 })
        const row = { ...title(SITE, 45), ...PLACE, lastReadAt: Date.now(), ...extra }
        await db.manga.put(row)
        const answer = await catchUp({ ...row, lastReadChapterNumber: 12 })
        return { row, answer, stored: (await db.manga.get(row.id))! }
    }

    it.each(["paused", "dropped"] as const)("clears a %s status, at its own chapter and read time", async status => {
        const { row, stored, answer } = await caughtUp({ readingStatus: status })
        const { readingStatus: _, ...rest } = row
        expect(answer).toEqual({})
        const stamps = { readingStatusUpdatedAt: expect.any(Number), updatedAt: expect.any(Number) }
        expect(stored).toEqual({ ...rest, ...stamps })
    })

    it.each([
        ["being read", {}],
        ["planned", { readingStatus: "planning" }],
        ["auto-paused", { lastReadAt: LONG_AGO }],
        ["put On Hold by the reader", { onHold: true }]
    ] as const)("does not write a title that is %s", async (_, extra) => {
        const { row, stored, answer } = await caughtUp(extra)
        expect(stored).toEqual(row)
        expect(answer).toBeUndefined()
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
