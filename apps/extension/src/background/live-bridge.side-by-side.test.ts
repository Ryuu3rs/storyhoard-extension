import "fake-indexeddb/auto"
import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { changeBus, mergeChanges, type ChangeBatch, type ChangeEvent, type ChangeTable } from "../core/events"
import {
    db,
    putChapters,
    removeManga,
    saveLinkedChapters,
    saveProgress,
    saveReaderResolvedChapter,
    saveResolvedChapter,
    toggleBookmark,
    updateManga
} from "../database"
import type { LibraryManga } from "../database"
import { _resetProtectedStoreForTests, getProtected } from "../protected-store"
import { updateSettings } from "../settings"
import { recordChallengedSites, setSiteSession } from "../site-session"
import { liveFromBatch } from "./live-bridge"
import { MUTATION_SCOPES } from "./mutation-scopes"

// Old and new side by side (ECO_EXTENSION_ARCHITECTURE.md section 8, M4). Each case runs the real
// database write a message handler or hand publish makes, derives the change events from what actually
// changed in the stores, maps them through the live bridge, and compares that with what the old system
// publishes for the same write: the MUTATION_SCOPES entry plus the request's mangaId, or the hand publish.
// Pages that moved to forwarded change events (core/events/pages.ts) count as woken by the events.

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

// Scopes are plain strings so a retired scope ("siteSessions") can still describe the old publish.
type Publish = { scopes: string[]; mangaIds?: string[] } | null

async function runWrite(write: () => Promise<unknown>): Promise<{ events: ChangeEvent[]; publish: Publish }> {
    const before = await snapshot()
    await write()
    const events = mergeChanges(diffEvents(before, await snapshot()))
    return { events, publish: liveFromBatch(events) }
}

// A reader page only needs waking when its own title's chapters changed.
function readerNeedsWake(events: ChangeEvent[], readerTitle: string): boolean {
    return events.some(event => event.table === "chapters" && (!event.titleIds || event.titleIds.includes(readerTitle)))
}

function oldFromTable(type: keyof typeof MUTATION_SCOPES, mangaId?: string): Publish {
    const scopes = MUTATION_SCOPES[type]
    if (!scopes) throw new Error(`${type} has no mutation scopes`)
    return { scopes: [...scopes], ...(mangaId ? { mangaIds: [mangaId] } : {}) }
}

// Pages listening for forwarded change events, and the stores they listen for.
const CHANGE_SUBSCRIBERS: { page: string; tables: ChangeTable[] }[] = [
    { page: "app:siteSessions", tables: ["siteSessions"] }
]

// The pages that subscribe today (entrypoints/app/App.svelte and entrypoints/reader/App.svelte), woken by
// a live publish and, for the new system, by the forwarded change events.
function woken(publish: Publish, readerTitle: string, events: ChangeEvent[] = []): string[] {
    const out = new Set<string>()
    if (publish) {
        const has = (scope: string) => publish.scopes.includes(scope) || publish.scopes.includes("all")
        if (["library", "chapters", "progress"].some(has)) out.add("app")
        if (has("siteSessions")) out.add("app:siteSessions")
        if (has("chapters") && (!publish.mangaIds || publish.mangaIds.includes(readerTitle))) out.add("reader")
    }
    for (const { page, tables } of CHANGE_SUBSCRIBERS) {
        if (events.some(event => tables.includes(event.table))) out.add(page)
    }
    return [...out]
}

function sorted(publish: Publish) {
    return publish ? { scopes: [...publish.scopes].sort(), mangaIds: publish.mangaIds?.slice().sort() } : null
}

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
    old: () => Publish
    // Set only where the new system deliberately differs; the reason says why that is safe.
    newDiffers?: { publish: Publish; reason: string }
}

const cases: Case[] = [
    {
        name: "library:add (title with its chapter list)",
        touches: ["manga", "chapters", "sourceLinks"],
        write: () =>
            saveResolvedChapter({
                manga,
                chapter: chapterRow(2),
                sourceLink,
                chapters: [chapterRow(1), chapterRow(2)]
            }),
        old: () => oldFromTable("library:add"),
        newDiffers: {
            publish: { scopes: ["library", "chapters"], mangaIds: [TITLE] },
            reason: "same scopes; the new event also knows which title changed"
        }
    },
    {
        name: "library:rate",
        touches: ["manga"],
        seed: () => seedTitle(),
        write: () => updateManga(TITLE, { rating: 4, updatedAt: 99 } as Partial<LibraryManga>),
        old: () => oldFromTable("library:rate", TITLE)
    },
    {
        name: "library:status",
        touches: ["manga"],
        seed: () => seedTitle(),
        write: () =>
            updateManga(TITLE, { readingStatus: "paused", readingStatusUpdatedAt: 99 } as Partial<LibraryManga>),
        old: () => oldFromTable("library:status", TITLE)
    },
    {
        name: "library:categories",
        touches: ["manga"],
        seed: () => seedTitle(),
        write: () => updateManga(TITLE, { categories: ["fav"], updatedAt: 99 } as Partial<LibraryManga>),
        old: () => oldFromTable("library:categories", TITLE)
    },
    {
        name: "library:remove",
        touches: ["manga", "chapters", "progress", "sourceLinks", "historyEvents"],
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
        write: () => removeManga(TITLE),
        old: () => oldFromTable("library:remove", TITLE),
        newDiffers: {
            publish: { scopes: ["library", "chapters", "progress"], mangaIds: [TITLE] },
            reason: "removal also deletes the title's chapters and progress; the old publish named only library"
        }
    },
    {
        name: "reader:resolve (chapter plus cover backfill)",
        touches: ["manga", "chapters"],
        seed: () => seedTitle(),
        write: () =>
            saveReaderResolvedChapter({
                chapter: chapterRow(3),
                mangaId: TITLE,
                coverUrl: "https://source-a.test/cover.jpg"
            }),
        old: () => oldFromTable("reader:resolve", TITLE)
    },
    {
        name: "reader:progress",
        touches: ["manga", "progress", "historyEvents"],
        seed: () => seedTitle(),
        write: () =>
            saveProgress({
                mangaId: TITLE,
                chapterId: chapterRow(2).id,
                pageIndex: 9,
                pageCount: 10,
                completed: true,
                updatedAt: 60
            }),
        old: () => oldFromTable("reader:progress", TITLE),
        newDiffers: {
            publish: { scopes: ["progress", "library"], mangaIds: [TITLE] },
            reason: "saving progress also moves the title's last-read fields; the app refreshes on either scope"
        }
    },
    {
        name: "bookmark:toggle",
        touches: ["pageBookmarks"],
        seed: () => seedTitle(),
        write: () =>
            toggleBookmark({
                mangaId: TITLE,
                chapterId: chapterRow(1).id,
                pageIndex: 2,
                mangaTitle: "First Title",
                chapterTitle: "Chapter 1",
                chapterUrl: chapterRow(1).url
            }),
        old: () => oldFromTable("bookmark:toggle", TITLE)
    },
    {
        name: "chapter:adjacent stale-cache refresh (hand publish)",
        touches: ["chapters"],
        seed: () => seedTitle(),
        write: () => putChapters([chapterRow(1), chapterRow(2), chapterRow(3)]),
        old: () => ({ scopes: ["chapters"], mangaIds: [TITLE] })
    },
    {
        name: "library:link-url chapter fetch (hand publish)",
        touches: ["manga", "chapters"],
        seed: () => seedTitle(),
        write: () =>
            saveLinkedChapters(TITLE, [chapterRow(4)], {
                latestChapterId: chapterRow(4).id,
                latestChapterNumber: 4
            } as Partial<LibraryManga>),
        old: () => ({ scopes: ["chapters", "library"], mangaIds: [TITLE] })
    },
    {
        name: "settings:update",
        touches: ["settings"],
        write: () => updateSettings({ language: "fr" } as never),
        old: () => (MUTATION_SCOPES["settings:update"] ? oldFromTable("settings:update") : null)
    },
    {
        name: "library:rate on a title that is gone (no-op write)",
        touches: [],
        write: () => updateManga("src-a:manga:missing", { rating: 2 } as Partial<LibraryManga>),
        old: () => oldFromTable("library:rate", "src-a:manga:missing"),
        newDiffers: { publish: null, reason: "nothing changed, so nothing is sent" }
    },
    {
        name: "site sessions: a check records a challenged site (retired hand publish)",
        touches: ["siteSessions"],
        write: () => recordChallengedSites([SITE]),
        old: () => ({ scopes: ["siteSessions"] }),
        newDiffers: { publish: null, reason: "the app hears it as a forwarded change event, not a live publish" }
    },
    {
        name: "site-session:set turns a session on (retired hand publish)",
        touches: ["siteSessions"],
        seed: () => recordChallengedSites([SITE]),
        write: () => setSiteSession(SITE.origin, true),
        old: () => ({ scopes: ["siteSessions"] }),
        newDiffers: { publish: null, reason: "the app hears it as a forwarded change event, not a live publish" }
    }
]

describe("change events beside the old live publishes", () => {
    for (const testCase of cases) {
        it(testCase.name, async () => {
            await testCase.seed?.()
            const { events, publish: fresh } = await runWrite(testCase.write)
            const old = testCase.old()
            expect(events.map(event => event.table).sort()).toEqual([...testCase.touches].sort())

            expect(sorted(fresh)).toEqual(sorted(testCase.newDiffers ? testCase.newDiffers.publish : old))

            // No page the old publish woke is missed, unless nothing it reads changed.
            if (events.length > 0) {
                for (const reader of [TITLE, OTHER]) {
                    const missed = woken(old, reader)
                        .filter(page => page !== "reader" || readerNeedsWake(events, reader))
                        .filter(page => !woken(fresh, reader, events).includes(page))
                    expect(missed, `pages missed for a reader on ${reader}`).toEqual([])
                }
            }
        })
    }
})

// The writers moved to change events must report exactly the stores the diff sees them change.
describe("moved writers report what they change", () => {
    const moved: { name: string; seed?: () => Promise<unknown>; write: () => Promise<unknown> }[] = [
        { name: "settings:update", write: () => updateSettings({ autoAdd: false }) },
        { name: "site session record", write: () => recordChallengedSites([SITE]) },
        {
            name: "site-session:set",
            seed: () => recordChallengedSites([SITE]),
            write: () => setSiteSession(SITE.origin, true)
        }
    ]
    for (const writer of moved) {
        it(writer.name, async () => {
            await writer.seed?.()
            changeBus.flush()
            const batches: ChangeBatch[] = []
            const stop = changeBus.subscribe(batch => batches.push(batch))
            const { events } = await runWrite(writer.write)
            changeBus.flush()
            stop()
            expect(batches.flat().map(event => event.table)).toEqual(events.map(event => event.table))
        })
    }
})
