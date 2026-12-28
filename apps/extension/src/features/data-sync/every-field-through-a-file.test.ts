import "fake-indexeddb/auto"
import type { Table } from "dexie"
import { beforeEach, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { AmrDatabase, LibraryManga } from "../../core/db/database"

// One row of every table that a file holds, with every field it can have. `Required` makes a new field fail to compile
// here until it has a value, and then the test says whether it comes back from a file.
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", async () => new Response("", { status: 404 }))
const { db } = await import("../../core/db/database")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")

type Tables = Pick<
    AmrDatabase,
    | "sourceLinks"
    | "chapters"
    | "progress"
    | "historyEvents"
    | "pageBookmarks"
    | "archProfiles"
    | "versions"
    | "workOverrides"
    | "sourcePrefs"
>
type RowOf<T> = T extends Table<infer Row, infer _Key, infer _Insert> ? Row : never
type Full = { [name in keyof Tables]: Required<RowOf<Tables[name]>> }

// Counted from what happened on this device, so a file has none of them.
type OfThisDevice =
    | "autoAddedAt"
    | "placedAt"
    | "restoredAt"
    | "actedAt"
    | "takenOff"
    | "imported"
    | "fileNote"
    | "putBack"
    | "pageName"

const T0 = 1_790_000_000_000
const SITE = "https://one.example"
const [mangaId, chapterId] = ["one.example:manga:harbor", "one.example:chapter:harbor:12"]

const title: Required<Omit<LibraryManga, OfThisDevice>> = {
    id: mangaId,
    title: "Harbor",
    normalizedTitle: "harbor",
    coverUrl: "https://covers.example.com/harbor.jpg",
    description: "A town by the sea",
    rating: 4,
    authors: ["A. Writer"],
    status: "hiatus",
    addedAt: T0 + 1,
    updatedAt: T0 + 2,
    sourceId: "one.example",
    sourceUrl: `${SITE}/harbor/12`,
    sourceMangaId: "harbor",
    mangaUrl: `${SITE}/harbor`,
    latestChapterId: chapterId,
    lastReadChapterId: chapterId,
    latestChapterNumber: 12,
    lastReadChapterNumber: 12,
    lastReadChapterUrl: `${SITE}/harbor/12`,
    latestChapterAt: T0 + 3,
    lastReadAt: T0 + 4,
    listBaselinePending: true,
    manualTracking: true,
    onHold: true,
    readingStatus: "planning",
    readingStatusUpdatedAt: T0 + 5,
    progressResetAt: T0 + 6,
    latestResetAt: T0 + 7,
    displayTitle: "My Harbor",
    displayCoverUrl: "https://covers.example.com/mine.jpg",
    categories: ["Weekly"],
    nsfw: true,
    notes: "mine",
    genres: ["Drama"],
    anilistId: 77,
    metadataUpdatedAt: T0 + 8,
    readingDirection: "rtl",
    pageFit: "actual",
    pageWidthPct: 70,
    noGapContinuous: true,
    continuousScroll: true,
    readerTheme: "dark",
    chapterNumberingUnreliable: true,
    sourceRestoredAt: T0 + 9,
    workId: "work-harbor",
    altTitles: ["The Harbor"],
    mediaType: "webtoon",
    formerIds: ["two.example:manga:harbor"],
    latestWas: { id: chapterId, number: 12, low: 11, left: 13, given: true, at: T0 + 10 }
}

const full: Full = {
    sourceLinks: {
        mangaId,
        sourceId: "one.example",
        url: `${SITE}/harbor`,
        sourceMangaId: "harbor",
        title: "Harbor there",
        language: "en",
        addedAt: T0 + 1,
        updatedAt: T0 + 2
    },
    chapters: {
        id: chapterId,
        mangaId,
        sourceId: "one.example",
        title: "Chapter 12",
        url: `${SITE}/harbor/12`,
        sortKey: 12,
        chapterNumber: 12,
        volumeNumber: 2,
        language: "en",
        publishedAt: T0 + 3,
        fetchedAt: T0 + 4
    },
    progress: { mangaId, chapterId, pageIndex: 3, pageCount: 9, completed: true, updatedAt: T0 + 5 },
    historyEvents: { id: 1, mangaId, chapterId, type: "completed", occurredAt: T0 + 6 },
    pageBookmarks: {
        id: `${chapterId}:3`,
        mangaId,
        chapterId,
        pageIndex: 3,
        mangaTitle: "Harbor",
        chapterTitle: "Chapter 12",
        chapterUrl: `${SITE}/harbor/12`,
        addedAt: T0 + 7
    },
    archProfiles: {
        id: "added.example",
        profile: { id: "added.example", name: "Added" },
        importedAt: T0 + 8,
        origin: "user",
        derivedList: { from: "derived" },
        previousDerivedList: { from: "previous list" },
        previousProfile: { from: "previous profile" },
        learnedChapter: true,
        learnedChapters: ["/{series}/{number}"]
    },
    versions: {
        id: "two.example:harbor",
        workKey: "work-harbor",
        sourceId: "two.example",
        sourceMangaId: "harbor",
        url: "https://two.example/harbor",
        languages: ["en", "de"],
        latestChapterNumber: 13.5,
        latestChapterLabel: "Vol. 3 Ch. 13.5",
        latestChapterAt: T0 + 9,
        isOfficialAtObservation: true,
        health: "degraded",
        numberingKind: "season",
        lastSeenAt: T0 + 10,
        observedVia: "mirror-check"
    },
    workOverrides: {
        id: "prefer:work-harbor",
        type: "split",
        members: ["work-harbor", mangaId],
        preferredSourceId: "two.example",
        updatedAt: T0 + 11
    },
    sourcePrefs: { sourceId: "one.example", position: 3, name: "Mine", ranked: true, updatedAt: T0 + 12 }
}

const send = (message: { type: string }) =>
    (dataSyncSettingsHandlers as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[message.type]!(
        message,
        { sender: {} }
    )
const names = Object.keys(full) as (keyof Full)[]
const stored = async () => ({
    manga: await db.manga.toArray(),
    ...Object.fromEntries(await Promise.all(names.map(async name => [name, await db.table(name).toArray()])))
})
const expected = {
    manga: [title],
    ...Object.fromEntries(names.map(name => [name, [full[name]]])),
    // A reading gets a new number on each device.
    historyEvents: [{ ...full.historyEvents, id: expect.any(Number) }]
}

beforeEach(async () => {
    fakeBrowser.reset()
    await db.delete()
    await db.open()
    await db.manga.put(title)
    for (const name of names) await db.table(name).put(full[name])
})

// What the import or restore notes on the title itself: that it did, and which values it gave.
const withoutMarks = (row: LibraryManga) => {
    const { placedAt: _placedAt, restoredAt: _restoredAt, imported: _imported, ...rest } = row
    const { fileNote: _fileNote, putBack: _putBack, ...own } = rest
    return own
}

it("every field of every table comes back from a file on an empty device", async () => {
    const envelope = JSON.parse(JSON.stringify(await send({ type: "data:export" })))
    await Promise.all(db.tables.map(table => table.clear()))
    await send({ type: "data:import", envelope, resolutions: {} } as never)
    const { manga, ...rest } = await stored()
    expect({ manga: manga.map(withoutMarks), ...rest }).toEqual(expected)
})

it("every field of every table comes back from a restore point, once the library was cleared", async () => {
    const { createBackup } = await import("../../core/repositories/backups")
    const id = await createBackup("auto")
    await Promise.all(db.tables.filter(table => table.name !== "backups").map(table => table.clear()))
    await send({ type: "data:backup:restore", id } as never)
    const { manga, ...rest } = await stored()
    expect({ manga: manga.map(withoutMarks), ...rest }).toEqual(expected)
})
