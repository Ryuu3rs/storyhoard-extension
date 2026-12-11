import "fake-indexeddb/auto"
import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { changeBus, mergeChanges, type ChangeBatch, type ChangeEvent, type ChangeTable } from "../core/events"
import { db } from "../core/db/database"
import { rekeyManga, removeManga, updateManga } from "../core/repositories/library"
import {
    putChapters,
    saveLinkedChapters,
    saveReaderResolvedChapter,
    saveResolvedChapter
} from "../core/repositories/chapters"
import { saveProgress } from "../core/repositories/progress"
import { toggleBookmark } from "../core/repositories/bookmarks"
import type { LibraryManga } from "../core/db/database"
import { _resetProtectedStoreForTests, getProtected } from "../core/protected-store"
import { updateSettings } from "../settings"
import { changedRows, wakesLibrary, wakesReaderChapters } from "../ui/page-refresh"
import { recordChallengedSites, setSiteSession } from "../features/sources/site-session"

// Writes report what they change (ECO_EXTENSION_ARCHITECTURE.md section 8, M4). Each case runs the real
// database write a message handler makes, derives the change events from what actually changed in the stores,
// and checks the events the write emitted name the same stores and titles, and wake the pages that read them.

const TITLE = "src-a:manga:t1"
const OTHER = "src-a:manga:t2"

const manga: MangaRecord = {
    id: TITLE,
    title: "First Title",
    normalizedTitle: "first title",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1
}

const sourceLink: SourceLinkRecord = {
    mangaId: TITLE,
    sourceId: "src-a",
    url: "https://source-a.test/title/t1",
    addedAt: 1,
    updatedAt: 1
}

function chapterRow(n: number, mangaId = TITLE): ChapterRecord {
    return {
        id: `src-a:chapter:${mangaId}:${n}`,
        mangaId,
        sourceId: "src-a",
        title: `Chapter ${n}`,
        url: `https://source-a.test/title/${mangaId}/${n}`,
        sortKey: n
    }
}

type Snapshot = Map<string, Map<string, { row: unknown; json: string }>>

let settingsStore: Record<string, unknown>

async function snapshot(): Promise<Snapshot> {
    const tables: Snapshot = new Map()
    for (const table of db.tables) {
        const [keys, rows] = await Promise.all([table.toCollection().primaryKeys(), table.toArray()])
        const byKey = new Map<string, { row: unknown; json: string }>()
        keys.forEach((key, index) => {
            byKey.set(typeof key === "string" ? key : JSON.stringify(key), {
                row: rows[index],
                json: JSON.stringify(rows[index])
            })
        })
        tables.set(table.name, byKey)
    }
    const settings = JSON.stringify(settingsStore["settings"] ?? null)
    tables.set("settings", new Map([["settings", { row: null, json: settings }]]))
    const sessions = JSON.stringify((await getProtected("siteSessions")) ?? null)
    tables.set("siteSessions", new Map([["siteSessions", { row: null, json: sessions }]]))
    return tables
}

function titleOf(table: string, key: string, row: unknown): string | undefined {
    if (table === "manga") return key
    const mangaId = (row as { mangaId?: unknown } | undefined)?.mangaId
    return typeof mangaId === "string" ? mangaId : undefined
}

// One event per store whose rows differ, carrying the changed keys and the titles they belong to.
function diffEvents(before: Snapshot, after: Snapshot): ChangeEvent[] {
    const events: ChangeEvent[] = []
    for (const [table, afterRows] of after) {
        const beforeRows = before.get(table) ?? new Map()
        const changed = new Set<string>()
        for (const [key, { json }] of afterRows) if (beforeRows.get(key)?.json !== json) changed.add(key)
        for (const key of beforeRows.keys()) if (!afterRows.has(key)) changed.add(key)
        if (changed.size === 0) continue
        const titles = new Set<string>()
        let allTitled = true
        for (const key of changed) {
            const title = titleOf(table, key, afterRows.get(key)?.row ?? beforeRows.get(key)?.row)
            if (title === undefined) allTitled = false
            else titles.add(title)
        }
        events.push({
            table: table as ChangeTable,
            ids: [...changed],
            ...(allTitled ? { titleIds: [...titles] } : {})
        })
    }
    return events
}

async function runWrite(write: () => Promise<unknown>): Promise<{ real: ChangeEvent[]; emitted: ChangeEvent[] }> {
    changeBus.flush()
    const batches: ChangeBatch[] = []
    const stop = changeBus.subscribe(batch => batches.push(batch))
    const before = await snapshot()
    try {
        await write()
        changeBus.flush()
    } finally {
        stop()
    }
    return { real: mergeChanges(diffEvents(before, await snapshot())), emitted: mergeChanges(batches.flat()) }
}

type Page = "app" | "app:siteSessions" | "reader"

// The pages listening for forwarded change events (entrypoints/app/App.svelte, entrypoints/reader/App.svelte).
function woken(events: ChangeEvent[], readerTitle: string): Page[] {
    const out: Page[] = []
    if (wakesLibrary(events)) out.push("app")
    if (events.some(event => event.table === "siteSessions")) out.push("app:siteSessions")
    if (wakesReaderChapters(events, readerTitle)) out.push("reader")
    return out
}

const sortedSet = (values: readonly string[] | undefined) => (values ? [...new Set(values)].sort() : undefined)

async function seedTitle(id = TITLE) {
    await saveResolvedChapter({
        manga: { ...manga, id },
        chapter: chapterRow(1, id),
        sourceLink: { ...sourceLink, mangaId: id },
        chapters: [chapterRow(1, id), chapterRow(2, id)]
    })
}

const SITE = { origin: "https://source-a.test", openUrl: "https://source-a.test/title/t1", sampleTitle: "First" }

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
    settingsStore = {}
    // @ts-expect-error -- test-only global shim for the WXT `browser` global
    globalThis.browser = {
        storage: {
            local: {
                get: async (keys: string | string[]) =>
                    Object.fromEntries(
                        (Array.isArray(keys) ? keys : [keys])
                            .filter(key => key in settingsStore)
                            .map(key => [key, settingsStore[key]])
                    ),
                set: async (items: Record<string, unknown>) => Object.assign(settingsStore, items),
                remove: async (keys: string[]) => keys.forEach(key => delete settingsStore[key])
            }
        }
    }
    await _resetProtectedStoreForTests()
})

afterEach(() => {
    // @ts-expect-error -- remove the shim
    delete globalThis.browser
})

type Case = {
    name: string
    seed?: () => Promise<void>
    write: () => Promise<unknown>
    // The stores the write really changes, so a silent harness cannot pass a case.
    touches: ChangeTable[]
    // The pages woken for a reader open on TITLE and one open on OTHER.
    wakes: { [TITLE]: Page[]; [OTHER]: Page[] }
}

const cases: Case[] = [
    {
        name: "library:add (title with its chapter list)",
        touches: ["manga", "chapters", "sourceLinks"],
        wakes: { [TITLE]: ["app", "reader"], [OTHER]: ["app"] },
        write: () =>
            saveResolvedChapter({
                manga,
                chapter: chapterRow(2),
                sourceLink,
                chapters: [chapterRow(1), chapterRow(2)]
            })
    },
    {
        name: "library:rate",
        touches: ["manga"],
        wakes: { [TITLE]: ["app"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () => updateManga(TITLE, { rating: 4, updatedAt: 99 } as Partial<LibraryManga>)
    },
    {
        name: "library:status",
        touches: ["manga"],
        wakes: { [TITLE]: ["app"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () =>
            updateManga(TITLE, { readingStatus: "paused", readingStatusUpdatedAt: 99 } as Partial<LibraryManga>)
    },
    {
        name: "library:categories",
        touches: ["manga"],
        wakes: { [TITLE]: ["app"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () => updateManga(TITLE, { categories: ["fav"], updatedAt: 99 } as Partial<LibraryManga>)
    },
    {
        name: "library:remove",
        touches: ["manga", "chapters", "progress", "sourceLinks", "historyEvents"],
        wakes: { [TITLE]: ["app", "reader"], [OTHER]: ["app"] },
        seed: async () => {
            await seedTitle()
            await seedTitle(OTHER)
            await saveProgress({
                mangaId: TITLE,
                chapterId: chapterRow(1).id,
                pageIndex: 3,
                pageCount: 10,
                completed: false,
                updatedAt: 50
            })
        },
        write: () => removeManga(TITLE)
    },
    {
        name: "reader:resolve (chapter plus cover backfill)",
        touches: ["manga", "chapters"],
        wakes: { [TITLE]: ["app", "reader"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () =>
            saveReaderResolvedChapter({
                chapter: chapterRow(3),
                mangaId: TITLE,
                coverUrl: "https://source-a.test/cover.jpg"
            })
    },
    {
        name: "reader:progress",
        touches: ["manga", "progress", "historyEvents"],
        wakes: { [TITLE]: ["app"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () =>
            saveProgress({
                mangaId: TITLE,
                chapterId: chapterRow(2).id,
                pageIndex: 9,
                pageCount: 10,
                completed: true,
                updatedAt: 60
            })
    },
    {
        name: "bookmark:toggle",
        touches: ["pageBookmarks"],
        wakes: { [TITLE]: ["app"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () =>
            toggleBookmark({
                mangaId: TITLE,
                chapterId: chapterRow(1).id,
                pageIndex: 2,
                mangaTitle: "First Title",
                chapterTitle: "Chapter 1",
                chapterUrl: chapterRow(1).url
            })
    },
    {
        name: "chapter:adjacent stale-cache refresh",
        touches: ["chapters"],
        wakes: { [TITLE]: ["app", "reader"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () => putChapters([chapterRow(1), chapterRow(2), chapterRow(3)])
    },
    {
        name: "library:link-url chapter fetch",
        touches: ["manga", "chapters"],
        wakes: { [TITLE]: ["app", "reader"], [OTHER]: ["app"] },
        seed: () => seedTitle(),
        write: () =>
            saveLinkedChapters(TITLE, [chapterRow(4)], {
                latestChapterId: chapterRow(4).id,
                latestChapterNumber: 4
            } as Partial<LibraryManga>)
    },
    {
        name: "settings:update",
        touches: ["settings"],
        wakes: { [TITLE]: [], [OTHER]: [] },
        write: () => updateSettings({ language: "fr" } as never)
    },
    {
        name: "library:rate on a title that is gone (no-op write)",
        touches: [],
        wakes: { [TITLE]: [], [OTHER]: [] },
        write: () => updateManga("src-a:manga:missing", { rating: 2 } as Partial<LibraryManga>)
    },
    {
        name: "site sessions: a check records a challenged site",
        touches: ["siteSessions"],
        wakes: { [TITLE]: ["app:siteSessions"], [OTHER]: ["app:siteSessions"] },
        write: () => recordChallengedSites([SITE])
    },
    {
        name: "site-session:set turns a session on",
        touches: ["siteSessions"],
        wakes: { [TITLE]: ["app:siteSessions"], [OTHER]: ["app:siteSessions"] },
        seed: () => recordChallengedSites([SITE]),
        write: () => setSiteSession(SITE.origin, true)
    }
]

describe("writes report what they change", () => {
    for (const testCase of cases) {
        it(testCase.name, async () => {
            await testCase.seed?.()
            const { real, emitted } = await runWrite(testCase.write)
            expect(real.map(event => event.table).sort(), "stores the write changed").toEqual(
                [...testCase.touches].sort()
            )
            expect(emitted.map(event => event.table).sort(), "stores reported").toEqual([...testCase.touches].sort())
            for (const event of emitted) {
                const actual = real.find(other => other.table === event.table)!
                if (event.titleIds) {
                    expect(sortedSet(event.titleIds), `${event.table} titles`).toEqual(sortedSet(actual.titleIds))
                }
            }
            for (const reader of [TITLE, OTHER] as const) {
                expect(woken(emitted, reader), `pages woken for a reader on ${reader}`).toEqual(testCase.wakes[reader])
            }
        })
    }
})

describe("a rekeyed title", () => {
    it("names both ids, so an open page drops the old row and reads the new one", async () => {
        await seedTitle()
        const next = { ...manga, id: "src-a:manga:renamed", updatedAt: 6 } as LibraryManga

        const { emitted } = await runWrite(() => rekeyManga(TITLE, next, { ...sourceLink, mangaId: next.id }))

        expect([...(changedRows(emitted) as string[])].sort()).toEqual([next.id, TITLE].sort())
    })
})
