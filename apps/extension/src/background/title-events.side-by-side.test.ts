import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { changeBus, mergeChanges, type ChangeBatch, type ChangeEvent } from "../core/events"
import { changedTitleFields } from "../core/repositories/title-changes"
import {
    addSyncedManga,
    applyCleanupGroup,
    applySyncAnswer,
    applySyncedManga,
    applyUpdateCheckResult,
    clampIdSizedChapterNumbers,
    clearLibrary,
    createBackup,
    db,
    dropPlaceholderCover,
    dropRenumberedRows,
    exportDatabase,
    fixupDanglingChapterIds,
    healFutureUpdatedAt,
    importDatabase,
    linkMangaToUrl,
    mergeImportedManga,
    mergeMangaRecords,
    mergeSyncedManga,
    moveMangaToNewAddress,
    patchSyncedManga,
    promoteDetectedManga,
    rekeyManga,
    removeManga,
    removeSyncedMangaUnlessNewer,
    repairMangahubChapters,
    replaceArchProfileRecipe,
    restoreBackup,
    saveLinkedChapters,
    saveProgress,
    saveReaderResolvedChapter,
    saveResolvedChapter,
    seedDatabase,
    switchMangaSource,
    trackExternalChapter,
    updateManga,
    type LibraryManga
} from "../database"
import { publishLive } from "../live"
import { recordObservedChapters } from "../observed-chapter-list"
import { liveFromBatch } from "./live-bridge"
import { MUTATION_SCOPES } from "./mutation-scopes"

// Old and new side by side for title writes (ECO_EXTENSION_ARCHITECTURE.md section 8, M4). Each case runs a real
// title write path and checks three things against the manga table as it was before and after:
// - the change events the write emitted name exactly the rows and fields that changed, and nothing when nothing did;
// - the old system (the dispatcher's MUTATION_SCOPES entry, or the hand publish beside the write) still fires;
// - both name the same titles: every title the old publish named is in the event, and the event names more only
//   where the case says why.

// Hand publishes beside a write are recorded, not sent: there is no storage to send them to here.
vi.mock("../live", () => ({ publishLive: vi.fn() }))

const TITLE = "src-a:manga:t1"
const OTHER = "src-a:manga:t2"
const GONE = "src-a:manga:gone"

function titleRow(id = TITLE, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: "First Title",
        normalizedTitle: "first title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: "src-a",
        sourceUrl: `https://source-a.test/title/${id}/1`,
        mangaUrl: `https://source-a.test/title/${id}`,
        ...extra
    }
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

function linkRow(mangaId = TITLE): SourceLinkRecord {
    return { mangaId, sourceId: "src-a", url: `https://source-a.test/title/${mangaId}`, addedAt: 1, updatedAt: 1 }
}

// Scopes are plain strings so the old publish can be written as the code sends it.
type Publish = { scopes: string[]; mangaIds?: string[] } | null

function fromTable(type: keyof typeof MUTATION_SCOPES, mangaId?: string): Publish {
    const scopes = MUTATION_SCOPES[type]
    if (!scopes) throw new Error(`${type} has no mutation scopes`)
    return { scopes: [...scopes], ...(mangaId ? { mangaIds: [mangaId] } : {}) }
}

type TitleCase = {
    name: string
    seed?: () => Promise<unknown>
    write: () => Promise<unknown>
    // What the old system sends for this write; null only with oldMisses saying where it sends nothing.
    old: Publish
    oldMisses?: string
    // False for a write that must change no title row, so a silent harness cannot pass a case.
    changes: boolean
    // Titles the event names beyond the old publish's, and why that is right.
    alsoNames?: { ids: string[]; reason: string }
}

type Snapshot = Map<string, LibraryManga>

async function titles(): Promise<Snapshot> {
    return new Map((await db.manga.toArray()).map(row => [row.id, row]))
}

function diff(before: Snapshot, after: Snapshot): { ids: string[]; fields: string[] } {
    const ids: string[] = []
    const fields = new Set<string>()
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const changed = changedTitleFields(before.get(id), after.get(id))
        if (changed.length === 0) continue
        ids.push(id)
        for (const field of changed) fields.add(field)
    }
    return { ids, fields: [...fields] }
}

const sortedSet = (values: readonly string[] | undefined) => [...new Set(values ?? [])].sort()

async function runTitleCase(testCase: TitleCase): Promise<void> {
    await testCase.seed?.()
    changeBus.flush()
    const batches: ChangeBatch[] = []
    const stop = changeBus.subscribe(batch => batches.push(batch))
    const before = await titles()
    try {
        await testCase.write()
        changeBus.flush()
    } finally {
        stop()
    }
    const after = await titles()
    const real = diff(before, after)
    const emitted: ChangeEvent[] = mergeChanges(batches.flat()).filter(event => event.table === "manga")

    expect(real.ids.length > 0, "whether the write changed a title").toBe(testCase.changes)
    if (!testCase.changes) {
        expect(emitted).toEqual([])
        return
    }

    expect(emitted).toHaveLength(1)
    const [event] = emitted as [ChangeEvent]
    expect(sortedSet(event.ids), "event ids").toEqual(sortedSet(real.ids))
    expect(sortedSet(event.fields), "event fields").toEqual(sortedSet(real.fields))

    if (testCase.old === null) expect(testCase.oldMisses, "why the old system sends nothing").toBeTruthy()
    const live = liveFromBatch(emitted)
    expect(live?.scopes).toContain("library")
    if (testCase.old?.mangaIds) {
        const expected = sortedSet([...testCase.old.mangaIds, ...(testCase.alsoNames?.ids ?? [])])
        expect(sortedSet(event.ids), "the same titles as the old publish").toEqual(expected)
    }
}

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
    vi.mocked(publishLive).mockClear()
})

afterEach(() => {
    changeBus.flush()
})

async function seedTitle(id = TITLE, extra: Partial<LibraryManga> = {}) {
    await db.manga.put(titleRow(id, extra))
    await db.sourceLinks.put(linkRow(id))
    await db.chapters.bulkPut([chapterRow(1, id), chapterRow(2, id)])
}

const shadow = { clientId: TITLE } as never

const singleTitleCases: TitleCase[] = [
    {
        name: "library:rate (updateManga)",
        seed: () => seedTitle(),
        write: () => updateManga(TITLE, { rating: 4, updatedAt: 99 }),
        old: fromTable("library:rate", TITLE),
        changes: true
    },
    {
        name: "library:rate with the value already stored",
        seed: () => seedTitle(TITLE, { rating: 4 }),
        write: () => updateManga(TITLE, { rating: 4 }),
        old: fromTable("library:rate", TITLE),
        changes: false
    },
    {
        name: "library:status on a title that is gone",
        write: () => updateManga(GONE, { readingStatus: "paused" }),
        old: fromTable("library:status", GONE),
        changes: false
    },
    {
        name: "library:add (saveResolvedChapter, new title)",
        write: () =>
            saveResolvedChapter({
                manga: titleRow(),
                chapter: chapterRow(2),
                sourceLink: linkRow(),
                chapters: [chapterRow(1), chapterRow(2)]
            }),
        old: fromTable("library:add"),
        changes: true
    },
    {
        name: "library:add (saveResolvedChapter, title already there)",
        seed: () => seedTitle(),
        write: () =>
            saveResolvedChapter({
                manga: titleRow(TITLE, { title: "Renamed On Site" }),
                chapter: chapterRow(3),
                sourceLink: linkRow(),
                chapters: [chapterRow(3)]
            }),
        old: fromTable("library:add"),
        changes: true
    },
    {
        name: "reader:resolve cover backfill (saveReaderResolvedChapter)",
        seed: () => seedTitle(),
        write: () =>
            saveReaderResolvedChapter({
                chapter: chapterRow(3),
                mangaId: TITLE,
                coverUrl: "https://source-a.test/cover.jpg"
            }),
        old: fromTable("reader:resolve", TITLE),
        changes: true
    },
    {
        name: "reader:resolve with a cover already set",
        seed: () => seedTitle(TITLE, { coverUrl: "https://source-a.test/old.jpg" }),
        write: () =>
            saveReaderResolvedChapter({
                chapter: chapterRow(3),
                mangaId: TITLE,
                coverUrl: "https://source-a.test/cover.jpg"
            }),
        old: fromTable("reader:resolve", TITLE),
        changes: false
    },
    {
        name: "library:covers:backfill drops a placeholder (dropPlaceholderCover)",
        seed: () => seedTitle(TITLE, { coverUrl: "https://source-a.test/placeholder.png" }),
        write: () => dropPlaceholderCover(TITLE),
        old: fromTable("library:covers:backfill"),
        changes: true
    },
    {
        name: "library:cleanup:apply repairs a dangling chapter id (fixupDanglingChapterIds)",
        seed: () => seedTitle(TITLE, { lastReadChapterId: "src-a:chapter:deleted", lastReadChapterNumber: 2 }),
        write: () => fixupDanglingChapterIds(TITLE, [chapterRow(1), chapterRow(2)], []),
        old: fromTable("library:cleanup:apply"),
        changes: true
    },
    {
        name: "account:sync applies a pulled copy (applySyncedManga)",
        seed: () => seedTitle(),
        write: () => applySyncedManga(TITLE, { rating: 5, updatedAt: 50 }),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync clears a field (patchSyncedManga)",
        seed: () => seedTitle(TITLE, { notes: "old" }),
        write: () => patchSyncedManga(TITLE, { notes: undefined }),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync merges a pulled row (mergeSyncedManga)",
        seed: () => seedTitle(),
        write: () => mergeSyncedManga(TITLE, shadow, () => ({ categories: ["fav"] })),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync merge with nothing to take",
        seed: () => seedTitle(),
        write: () => mergeSyncedManga(TITLE, shadow, () => ({})),
        old: fromTable("account:sync"),
        changes: false
    },
    {
        name: "account:sync push answer (applySyncAnswer)",
        seed: () => seedTitle(),
        write: () => applySyncAnswer(TITLE, () => ({ shadow, patch: { displayTitle: "Server Title" } })),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync adds a pulled title (addSyncedManga)",
        seed: () => seedTitle(OTHER),
        write: () => addSyncedManga(titleRow()),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync pulled title already here",
        seed: () => seedTitle(),
        write: () => addSyncedManga(titleRow(TITLE, { rating: 1 })),
        old: fromTable("account:sync"),
        changes: false
    }
]

const NEW_ID = "src-a:manga:t1-new"
const DETECTED = "detected:site-a.test"
const FOLLOWED = "src-b"

const identityCases: TitleCase[] = [
    {
        name: "library:remove (removeManga)",
        seed: async () => {
            await seedTitle()
            await seedTitle(OTHER)
        },
        write: () => removeManga(TITLE),
        old: fromTable("library:remove", TITLE),
        changes: true
    },
    {
        name: "library:remove on a title that is gone",
        write: () => removeManga(GONE),
        old: fromTable("library:remove", GONE),
        changes: false
    },
    {
        name: "account:sync pulled delete (removeSyncedMangaUnlessNewer)",
        seed: () => seedTitle(TITLE, { updatedAt: 10 }),
        write: () => removeSyncedMangaUnlessNewer(TITLE, 20),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "account:sync pulled delete older than the edit here",
        seed: () => seedTitle(TITLE, { updatedAt: 30 }),
        write: () => removeSyncedMangaUnlessNewer(TITLE, 20),
        old: fromTable("account:sync"),
        changes: false
    },
    {
        name: "library:relink moves a title to a new id (rekeyManga)",
        seed: () => seedTitle(),
        write: () => rekeyManga(TITLE, titleRow(NEW_ID), linkRow(NEW_ID), { relinked: true }),
        old: fromTable("library:relink", TITLE),
        changes: true,
        alsoNames: {
            ids: [NEW_ID],
            reason: "the title now lives at the new id; the old publish named only the old one"
        }
    },
    {
        name: "update check follows a moved series (moveMangaToNewAddress)",
        seed: () => seedTitle(),
        write: () => moveMangaToNewAddress(TITLE, titleRow(NEW_ID), linkRow(NEW_ID)),
        old: { scopes: ["chapters", "library"], mangaIds: [TITLE] },
        changes: true,
        alsoNames: { ids: [NEW_ID], reason: "the title now lives at the new id; the update loop names the old one" }
    },
    {
        name: "library:merge folds a duplicate into the primary (mergeMangaRecords)",
        seed: async () => {
            await seedTitle(TITLE, { lastReadChapterNumber: 1 })
            await seedTitle(OTHER, { lastReadChapterNumber: 2, lastReadAt: 5 })
        },
        write: () => mergeMangaRecords(TITLE, [OTHER]),
        old: fromTable("library:merge"),
        changes: true
    },
    {
        name: "library:cleanup:apply (applyCleanupGroup)",
        seed: async () => {
            await seedTitle()
            await seedTitle(OTHER)
        },
        write: () => applyCleanupGroup(TITLE, [OTHER], [chapterRow(1), chapterRow(2)]),
        old: fromTable("library:cleanup:apply"),
        changes: true
    },
    {
        name: "following a detected site moves its titles (promoteDetectedManga)",
        seed: () =>
            db.manga.put(
                titleRow(`${DETECTED}:manga:slug`, {
                    sourceId: DETECTED,
                    sourceMangaId: "slug",
                    sourceUrl: "https://site-a.test/slug/1"
                })
            ),
        write: () => promoteDetectedManga(DETECTED, FOLLOWED),
        old: fromTable("source:turn-on"),
        changes: true
    },
    {
        name: "source:add-from-tab moves detected titles too",
        seed: () =>
            db.manga.put(
                titleRow(`${DETECTED}:manga:slug`, {
                    sourceId: DETECTED,
                    sourceMangaId: "slug",
                    sourceUrl: "https://site-a.test/slug/1"
                })
            ),
        write: () => promoteDetectedManga(DETECTED, FOLLOWED),
        old: null,
        oldMisses: "source:add-from-tab is listed as read-only and sends no publish, though following moves titles",
        changes: true
    }
]

const ID_SIZED = 50_000_000
const hand = (scopes: string[], mangaId?: string): Publish => ({ scopes, ...(mangaId ? { mangaIds: [mangaId] } : {}) })

const readingCases: TitleCase[] = [
    {
        name: "library:link-url (linkMangaToUrl)",
        seed: () => seedTitle(),
        write: () => linkMangaToUrl(TITLE, { mangaUrl: "https://source-a.test/title/moved", updatedAt: 9 }, linkRow()),
        old: fromTable("library:link-url", TITLE),
        changes: true
    },
    {
        name: "library:link-url background chapter fetch (saveLinkedChapters)",
        seed: () => seedTitle(),
        write: () =>
            saveLinkedChapters(TITLE, [chapterRow(4)], { latestChapterId: chapterRow(4).id, latestChapterNumber: 4 }),
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "library:switch (switchMangaSource)",
        seed: () => seedTitle(TITLE, { manualTracking: true }),
        write: () =>
            switchMangaSource({
                mangaId: TITLE,
                sourceId: "src-b",
                chapters: [{ ...chapterRow(1), id: "src-b:chapter:1", sourceId: "src-b" }],
                mangaPatch: { sourceId: "src-b", updatedAt: 9 },
                numberingUnreliable: false,
                sourceLink: { ...linkRow(), sourceId: "src-b" }
            }),
        old: fromTable("library:switch", TITLE),
        changes: true
    },
    {
        name: "updates:check finds a new chapter (applyUpdateCheckResult)",
        seed: () => seedTitle(TITLE, { latestChapterId: chapterRow(2).id, latestChapterNumber: 2 }),
        write: () =>
            applyUpdateCheckResult({
                mangaId: TITLE,
                chapters: [chapterRow(1), chapterRow(2), chapterRow(3)],
                latest: chapterRow(3),
                previousLatestChapterId: chapterRow(2).id,
                previousLatestChapterNumber: 2
            }),
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "updates:check with nothing new",
        seed: () => seedTitle(TITLE, { latestChapterId: chapterRow(2).id, latestChapterNumber: 2 }),
        write: () =>
            applyUpdateCheckResult({
                mangaId: TITLE,
                chapters: [chapterRow(1), chapterRow(2)],
                latest: chapterRow(2),
                previousLatestChapterId: chapterRow(2).id,
                previousLatestChapterNumber: 2
            }),
        old: null,
        oldMisses: "nothing changed",
        changes: false
    },
    {
        name: "updates:check re-points the latest chapter without an advance",
        seed: () => seedTitle(TITLE, { latestChapterId: "src-a:chapter:old-slug:2", latestChapterNumber: 2 }),
        write: () =>
            applyUpdateCheckResult({
                mangaId: TITLE,
                chapters: [chapterRow(1), chapterRow(2)],
                latest: chapterRow(2),
                previousLatestChapterId: "src-a:chapter:old-slug:2",
                previousLatestChapterNumber: 2
            }),
        old: null,
        oldMisses: "the update loop publishes only on an advance, though a re-slug rewrites the latest fields",
        changes: true
    },
    {
        name: "chapter repair sweep (repairMangahubChapters)",
        seed: () => seedTitle(),
        write: () =>
            repairMangahubChapters({
                mangaId: TITLE,
                chapters: [chapterRow(3)],
                latest: chapterRow(3),
                purgeStaleMangahub: async () => {}
            }),
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "local id-sized number heal (clampIdSizedChapterNumbers)",
        seed: async () => {
            await seedTitle(TITLE, { lastReadChapterId: "src-a:chapter:id-sized" })
            await db.chapters.put({ ...chapterRow(2), id: "src-a:chapter:id-sized", sortKey: ID_SIZED })
        },
        write: () => clampIdSizedChapterNumbers(TITLE),
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "local id-sized number heal with nothing to heal",
        seed: () => seedTitle(),
        write: () => clampIdSizedChapterNumbers(TITLE),
        old: hand(["chapters", "library"], TITLE),
        changes: false
    },
    {
        name: "observed list renumbers a read row (dropRenumberedRows)",
        seed: async () => {
            await seedTitle(TITLE, { lastReadChapterId: "src-a:chapter:unnumbered" })
            await db.chapters.put({ ...chapterRow(9), id: "src-a:chapter:unnumbered", sortKey: Infinity })
            await db.progress.put({
                mangaId: TITLE,
                chapterId: "src-a:chapter:unnumbered",
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 1
            })
        },
        write: () =>
            db.transaction("rw", [db.chapters, db.manga, db.progress, db.historyEvents], async () =>
                dropRenumberedRows(
                    await db.manga.get(TITLE).then(row => row!),
                    await db.chapters.where("mangaId").equals(TITLE).toArray(),
                    [{ ...chapterRow(9), id: "src-a:chapter:9-listed" }]
                )
            ),
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "work:record-chapter-list raises the latest chapter (recordObservedChapters)",
        seed: () => seedTitle(),
        write: async () => {
            await recordObservedChapters({ mangaId: TITLE, chapters: [chapterRow(1), chapterRow(2), chapterRow(3)] })
            expect(publishLive).toHaveBeenCalledWith(["chapters", "library"], [TITLE])
        },
        old: hand(["chapters", "library"], TITLE),
        changes: true
    },
    {
        name: "reader:progress (saveProgress)",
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
        old: fromTable("reader:progress", TITLE),
        changes: true
    },
    {
        name: "reader:progress for a title that is gone",
        write: () =>
            saveProgress({
                mangaId: GONE,
                chapterId: chapterRow(2, GONE).id,
                pageIndex: 1,
                pageCount: 10,
                completed: false,
                updatedAt: 60
            }),
        old: fromTable("reader:progress", GONE),
        changes: false
    },
    {
        name: "page capture tracks a chapter of a new title (trackExternalChapter)",
        write: () =>
            trackExternalChapter({
                url: "https://source-a.test/series/fresh-title/chapter-3",
                sourceId: "src-a",
                mangaInfo: { sourceMangaId: "fresh-title", mangaUrl: "https://source-a.test/series/fresh-title" }
            }),
        old: hand(["library", "chapters", "progress"], "src-a:manga:fresh-title"),
        changes: true
    },
    {
        name: "page capture reads a further chapter of a known title",
        seed: () =>
            seedTitle("src-a:manga:fresh-title", {
                sourceMangaId: "fresh-title",
                latestChapterNumber: 2,
                lastReadChapterNumber: 1
            }),
        write: () =>
            trackExternalChapter({
                url: "https://source-a.test/series/fresh-title/chapter-3",
                sourceId: "src-a",
                mangaInfo: { sourceMangaId: "fresh-title", mangaUrl: "https://source-a.test/series/fresh-title" }
            }),
        old: hand(["library", "chapters", "progress"], "src-a:manga:fresh-title"),
        changes: true
    },
    {
        name: "import:reader merges a backup (mergeImportedManga)",
        seed: () => seedTitle(TITLE, { lastReadChapterNumber: 1 }),
        write: () =>
            mergeImportedManga(
                [
                    titleRow(TITLE, { title: "First Title", lastReadChapterNumber: 2 }),
                    titleRow("src-a:manga:imported", { title: "A Wholly Different Imported Series" })
                ],
                { mergeMatches: true }
            ),
        old: fromTable("import:reader"),
        changes: true
    },
    {
        name: "import preview writes nothing (mergeImportedManga dry run)",
        write: () => mergeImportedManga([titleRow("src-a:manga:imported")], { dryRun: true }),
        old: fromTable("import:reader"),
        changes: false
    }
]

let envelope: unknown

const bulkCases: TitleCase[] = [
    {
        name: "library:clear (clearLibrary)",
        seed: async () => {
            await seedTitle()
            await seedTitle(OTHER)
        },
        write: () => clearLibrary(),
        old: fromTable("library:clear"),
        changes: true
    },
    {
        name: "library:clear on an empty library",
        write: () => clearLibrary(),
        old: fromTable("library:clear"),
        changes: false
    },
    {
        name: "account:sync heals future stamps (healFutureUpdatedAt)",
        seed: async () => {
            await seedTitle(TITLE, { updatedAt: 10_000_000 })
            await seedTitle(OTHER, { updatedAt: 5 })
        },
        write: () => healFutureUpdatedAt(1_000),
        old: fromTable("account:sync"),
        changes: true
    },
    {
        name: "data:import (importDatabase)",
        seed: async () => {
            await seedTitle(TITLE, { rating: 2 })
            await seedTitle(OTHER)
            envelope = await exportDatabase()
            await updateManga(TITLE, { rating: undefined })
        },
        write: () => importDatabase(envelope),
        old: fromTable("data:import"),
        changes: true
    },
    {
        name: "data:backup:restore (restoreBackup)",
        seed: async () => {
            await seedTitle()
            await createBackup("pre-import")
            await updateManga(TITLE, { rating: 3 })
        },
        write: async () => {
            const [backup] = await db.backups.toArray()
            return restoreBackup(backup!.id!)
        },
        old: fromTable("data:backup:restore"),
        changes: true
    },
    {
        name: "data:seed (seedDatabase)",
        write: () =>
            seedDatabase([
                {
                    manga: titleRow("seed-1", { latestChapterId: "seed-1:chapter:1" }),
                    chapterUrl: "https://source-a.test/seed-1/1",
                    sourceId: "src-a",
                    chapterTitle: "Chapter 1",
                    sortKey: 1
                }
            ]),
        old: fromTable("data:seed"),
        changes: true
    },
    {
        name: "a re-read site list holds back each title's first list (replaceArchProfileRecipe)",
        seed: async () => {
            await seedTitle()
            await db.archProfiles.put({ id: "src-a", importedAt: 1, profile: {}, origin: "user" } as never)
        },
        write: () => replaceArchProfileRecipe("src-a", row => ({ ...row, profile: { changed: true } })),
        old: null,
        oldMisses: "site profile writes publish nothing; a title's listBaselinePending is not shown on any page",
        changes: true
    }
]

describe("title writes: change events beside the old publishes", () => {
    describe("single-title writes", () => {
        for (const testCase of singleTitleCases) it(testCase.name, () => runTitleCase(testCase))
    })
    describe("writes that add, remove, move or merge titles", () => {
        for (const testCase of identityCases) it(testCase.name, () => runTitleCase(testCase))
    })
    describe("reading, linking and update-check writes", () => {
        for (const testCase of readingCases) it(testCase.name, () => runTitleCase(testCase))
    })
    describe("whole-library writes", () => {
        for (const testCase of bulkCases) it(testCase.name, () => runTitleCase(testCase))
    })
})
