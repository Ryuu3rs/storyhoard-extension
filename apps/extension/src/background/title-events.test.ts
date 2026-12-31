import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { changeBus, mergeChanges, type ChangeBatch, type ChangeEvent } from "../core/events"
import { changedFields } from "../core/repositories/row-changes"
import { db, healFutureUpdatedAt, type LibraryManga } from "../core/db/database"
import {
    applyCleanupGroup,
    applyUpdateCheckResult,
    clearLibrary,
    mergeImportedManga,
    mergeMangaRecords,
    moveMangaToNewAddress,
    promoteDetectedManga,
    rekeyManga,
    removeManga,
    removeSyncedMangaUnlessNewer,
    seedDatabase,
    switchMangaSource
} from "../core/repositories/library"
import {
    clampIdSizedChapterNumbers,
    CHAPTER_TABLES,
    dropRenumberedRows,
    fixupDanglingChapterIds,
    linkMangaToUrl,
    repairMangahubChapters,
    saveLinkedChapters,
    saveReaderResolvedChapter,
    saveResolvedChapter,
    trackExternalChapter
} from "../core/repositories/chapters"
import { createBackup, exportDatabase, importDatabase, restoreBackup } from "../core/repositories/backups"
import { addSyncedManga, applySyncAnswer, mergeSyncedManga, patchSyncedManga } from "../core/repositories/shadows"
import { replaceArchProfileRecipe } from "../core/repositories/sources"
import { saveProgress } from "../core/repositories/progress"
import {
    changeCategories,
    dropPlaceholderChapter,
    dropRemovedFromAniList,
    markCompletedFromAniList,
    moveToManualSource,
    recordMetadataLookup,
    setAnilistId,
    fillCover,
    setCategories,
    setChapterNumbers,
    setCover,
    setGenres,
    setManualTracking,
    setNsfw,
    setOnHold,
    setRating,
    setReadingPrefs,
    setReadingStatus,
    setSeriesDetails
} from "../core/repositories/titles"
import { dropPlaceholderCover } from "../core/repositories/covers"
import { recordObservedChapters } from "../features/on-page/observed-chapter-list"
import { wakesLibrary } from "../ui/page-refresh"

// Title writes report what they change (ECO_EXTENSION_ARCHITECTURE.md section 8, M4). Each case runs a real
// title write path and checks against the manga table as it was before and after:
// - the change events the write emitted name exactly the rows and fields that changed, and nothing when nothing did;
// - a change wakes the library page, unless the case says why the changed fields are not shown anywhere.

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

type TitleCase = {
    name: string
    seed?: () => Promise<unknown>
    write: () => Promise<unknown>
    // False for a write that must change no title row, so a silent harness cannot pass a case.
    changes: boolean
    // Set when the change must not wake the library page, with the reason.
    hidden?: string
}

type Snapshot = Map<string, LibraryManga>

async function titles(): Promise<Snapshot> {
    return new Map((await db.manga.toArray()).map(row => [row.id, row]))
}

function diff(before: Snapshot, after: Snapshot): { ids: string[]; fields: string[] } {
    const ids: string[] = []
    const fields = new Set<string>()
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const changed = changedFields(before.get(id), after.get(id))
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

    expect(wakesLibrary(emitted), "whether the library page wakes").toBe(!testCase.hidden)
}

beforeEach(async () => {
    await Promise.all(db.tables.map(table => table.clear()))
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
        name: "library:rate (setRating)",
        seed: () => seedTitle(),
        write: () => setRating(TITLE, 4),
        changes: true
    },
    {
        name: "library:manual (setManualTracking)",
        seed: () => seedTitle(),
        write: () => setManualTracking(TITLE, true),
        changes: true
    },
    {
        name: "library:hold (setOnHold)",
        seed: () => seedTitle(TITLE, { onHold: true }),
        write: () => setOnHold(TITLE, false),
        changes: true
    },
    {
        name: "library:nsfw (setNsfw)",
        seed: () => seedTitle(),
        write: () => setNsfw(TITLE, true),
        changes: true
    },
    {
        name: "library:categories (setCategories)",
        seed: () => seedTitle(),
        write: () => setCategories(TITLE, ["fav"]),
        changes: true
    },
    {
        name: "library:categories with a tag to add (changeCategories)",
        seed: () => seedTitle(),
        write: () => changeCategories(TITLE, { add: ["fav"] }),
        changes: true
    },
    {
        name: "library:categories taking away a tag the title does not have (changeCategories)",
        seed: () => seedTitle(),
        write: () => changeCategories(TITLE, { remove: ["fav"] }),
        changes: false
    },
    {
        name: "library:categories on a title that is gone (changeCategories)",
        write: () => changeCategories(GONE, { add: ["fav"] }),
        changes: false
    },
    {
        name: "library:reading-prefs (setReadingPrefs)",
        seed: () => seedTitle(),
        write: () => setReadingPrefs(TITLE, { pageFit: "width", readerTheme: "dark" }),
        changes: true
    },
    {
        name: "library:reading-prefs naming nothing (setReadingPrefs)",
        seed: () => seedTitle(),
        write: () => setReadingPrefs(TITLE, {}),
        changes: false
    },
    {
        name: "library:status (setReadingStatus)",
        seed: () => seedTitle(),
        write: () => setReadingStatus(TITLE, "paused"),
        changes: true
    },
    {
        name: "library:status on a title that is gone (setReadingStatus)",
        write: () => setReadingStatus(GONE, "paused"),
        changes: false
    },
    {
        name: "library:numbers (setChapterNumbers)",
        seed: () => seedTitle(TITLE, { lastReadChapterNumber: 1, readingStatus: "paused", readingStatusUpdatedAt: 5 }),
        write: () => setChapterNumbers(TITLE, { lastReadChapterNumber: 2, latestChapterNumber: 2 }),
        changes: true
    },
    {
        name: "library:numbers typing nothing (setChapterNumbers)",
        seed: () => seedTitle(),
        write: () => setChapterNumbers(TITLE, {}),
        changes: false
    },
    {
        name: "covers:backfill (setCover)",
        seed: () => seedTitle(),
        write: () => setCover(TITLE, "https://covers.example.invalid/c.jpg"),
        changes: true
    },
    {
        name: "covers:backfill with the cover already stored (setCover)",
        seed: () => seedTitle(TITLE, { coverUrl: "https://covers.example.invalid/c.jpg" }),
        write: () => setCover(TITLE, "https://covers.example.invalid/c.jpg"),
        changes: false
    },
    {
        name: "a visit finds a missing cover (fillCover)",
        seed: () => seedTitle(TITLE, { coverUrl: undefined }),
        write: () => fillCover(TITLE, "https://covers.example.invalid/c.jpg"),
        changes: true
    },
    {
        name: "a visit finds another cover for a title with one (fillCover)",
        seed: () => seedTitle(TITLE, { coverUrl: "https://covers.example.invalid/c.jpg" }),
        write: () => fillCover(TITLE, "https://covers.example.invalid/d.jpg"),
        changes: false
    },
    {
        name: "library:add with no chapter list (dropPlaceholderChapter)",
        seed: () => seedTitle(TITLE, { latestChapterId: `${TITLE}:pending` }),
        write: () => dropPlaceholderChapter(TITLE, `https://source-a.test/title/${TITLE}`),
        changes: true
    },
    {
        name: "anilist:sync finds the title's entry (setAnilistId)",
        seed: () => seedTitle(),
        write: () => setAnilistId(TITLE, 4242),
        changes: true
    },
    {
        name: "anilist:sync sees the title taken off the list (dropRemovedFromAniList)",
        seed: () => seedTitle(),
        write: () => dropRemovedFromAniList(TITLE, 99),
        changes: true
    },
    {
        name: "anilist:sync pulls a completed series (markCompletedFromAniList)",
        seed: () => seedTitle(TITLE, { lastReadChapterNumber: 2, readingStatus: "paused", readingStatusUpdatedAt: 5 }),
        write: () => markCompletedFromAniList(TITLE, 10, 99),
        changes: true
    },
    {
        name: "anilist:sync pulls a completed series for a title that is gone (markCompletedFromAniList)",
        write: () => markCompletedFromAniList(GONE, 10, 99),
        changes: false
    },
    {
        name: "anilist:sync pulls a status at the sync's time (setReadingStatus)",
        seed: () => seedTitle(),
        write: () => setReadingStatus(TITLE, "paused", 99),
        changes: true
    },
    {
        name: "anilist:sync pulls a status older than the one here (setReadingStatus)",
        seed: () => seedTitle(TITLE, { readingStatus: "paused", readingStatusUpdatedAt: 200, updatedAt: 200 }),
        write: () => setReadingStatus(TITLE, "dropped", 99),
        changes: false
    },
    {
        name: "anilist:sync finds the title removed after a newer status here (dropRemovedFromAniList)",
        seed: () => seedTitle(TITLE, { readingStatus: "paused", readingStatusUpdatedAt: 200 }),
        write: () => dropRemovedFromAniList(TITLE, 99),
        changes: false
    },
    {
        name: "anilist:sync finds a title removed that is gone here (dropRemovedFromAniList)",
        write: () => dropRemovedFromAniList(GONE, 99),
        changes: false
    },
    {
        name: "anilist:sync completes a title whose status here is newer (markCompletedFromAniList)",
        seed: () =>
            seedTitle(TITLE, {
                lastReadChapterNumber: 2,
                readingStatus: "paused",
                readingStatusUpdatedAt: 200,
                updatedAt: 200
            }),
        write: () => markCompletedFromAniList(TITLE, 10, 99),
        changes: true
    },
    {
        name: "manga:genres (setGenres)",
        seed: () => seedTitle(),
        write: () => setGenres(TITLE, ["Action"]),
        changes: true
    },
    {
        name: "library:metadata:backfill (recordMetadataLookup)",
        seed: () => seedTitle(),
        write: () => recordMetadataLookup(TITLE, { status: "completed" }, 99),
        changes: true
    },
    {
        name: "chapter:track names a new title from its series page (setSeriesDetails)",
        seed: () => seedTitle(),
        write: () =>
            setSeriesDetails(TITLE, {
                name: { title: "Real Name", normalizedTitle: "real name" },
                coverUrl: "https://covers.example.invalid/r.jpg"
            }),
        changes: true
    },
    {
        name: "library:dismiss (moveToManualSource)",
        seed: () => seedTitle(TITLE, { sourceId: "broken.example.invalid" }),
        write: () => moveToManualSource(TITLE),
        changes: true
    },
    {
        name: "library:dismiss on a title already tracked by hand, which gets the later time (moveToManualSource)",
        seed: () => seedTitle(TITLE, { sourceId: "manual", manualTracking: true }),
        write: () => moveToManualSource(TITLE),
        changes: true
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
        changes: false
    },
    {
        name: "library:covers:backfill drops a placeholder (dropPlaceholderCover)",
        seed: () => seedTitle(TITLE, { coverUrl: "https://source-a.test/placeholder.png" }),
        write: () => dropPlaceholderCover(TITLE),
        changes: true
    },
    {
        name: "library:cleanup:apply repairs a dangling chapter id (fixupDanglingChapterIds)",
        seed: () => seedTitle(TITLE, { lastReadChapterId: "src-a:chapter:deleted", lastReadChapterNumber: 2 }),
        write: () => fixupDanglingChapterIds(TITLE, [chapterRow(1), chapterRow(2)], []),
        changes: true
    },
    {
        name: "account:sync applies a pulled copy (mergeSyncedManga)",
        seed: () => seedTitle(),
        write: () => mergeSyncedManga(TITLE, shadow, () => ({ rating: 5, updatedAt: 50 })),
        changes: true
    },
    {
        name: "account:sync clears a field (patchSyncedManga)",
        seed: () => seedTitle(TITLE, { notes: "old" }),
        write: () => patchSyncedManga(TITLE, { notes: undefined }),
        changes: true
    },
    {
        name: "account:sync merges a pulled row (mergeSyncedManga)",
        seed: () => seedTitle(),
        write: () => mergeSyncedManga(TITLE, shadow, () => ({ categories: ["fav"] })),
        changes: true
    },
    {
        name: "account:sync merge with nothing to take",
        seed: () => seedTitle(),
        write: () => mergeSyncedManga(TITLE, shadow, () => ({})),
        changes: false
    },
    {
        name: "account:sync push answer (applySyncAnswer)",
        seed: () => seedTitle(),
        write: () => applySyncAnswer(TITLE, () => ({ shadow, patch: { displayTitle: "Server Title" } })),
        changes: true
    },
    {
        name: "account:sync adds a pulled title (addSyncedManga)",
        seed: () => seedTitle(OTHER),
        write: () => addSyncedManga(titleRow()),
        changes: true
    },
    {
        name: "account:sync pulled title already here",
        seed: () => seedTitle(),
        write: () => addSyncedManga(titleRow(TITLE, { rating: 1 })),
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
        changes: true
    },
    {
        name: "library:remove on a title that is gone",
        write: () => removeManga(GONE),
        changes: false
    },
    {
        name: "account:sync pulled delete (removeSyncedMangaUnlessNewer)",
        seed: () => seedTitle(TITLE, { updatedAt: 10 }),
        write: () => removeSyncedMangaUnlessNewer(TITLE, 20),
        changes: true
    },
    {
        name: "account:sync pulled delete older than the edit here",
        seed: () => seedTitle(TITLE, { updatedAt: 30 }),
        write: () => removeSyncedMangaUnlessNewer(TITLE, 20),
        changes: false
    },
    {
        name: "library:relink moves a title to a new id (rekeyManga)",
        seed: () => seedTitle(),
        write: () => rekeyManga(TITLE, titleRow(NEW_ID), linkRow(NEW_ID), { relinked: true }),
        changes: true
    },
    {
        name: "update check follows a moved series (moveMangaToNewAddress)",
        seed: () => seedTitle(),
        write: () => moveMangaToNewAddress(TITLE, titleRow(NEW_ID), linkRow(NEW_ID)),
        changes: true
    },
    {
        name: "library:merge folds a duplicate into the primary (mergeMangaRecords)",
        seed: async () => {
            await seedTitle(TITLE, { lastReadChapterNumber: 1 })
            await seedTitle(OTHER, { lastReadChapterNumber: 2, lastReadAt: 5 })
        },
        write: () => mergeMangaRecords(TITLE, [OTHER]),
        changes: true
    },
    {
        name: "library:cleanup:apply (applyCleanupGroup)",
        seed: async () => {
            await seedTitle()
            await seedTitle(OTHER)
        },
        write: () => applyCleanupGroup(TITLE, [OTHER], [chapterRow(1), chapterRow(2)]),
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
        changes: true
    }
]

const ID_SIZED = 50_000_000
const readingCases: TitleCase[] = [
    {
        name: "library:link-url (linkMangaToUrl)",
        seed: () => seedTitle(),
        write: () => linkMangaToUrl(TITLE, { mangaUrl: "https://source-a.test/title/moved", updatedAt: 9 }, linkRow()),
        changes: true
    },
    {
        name: "library:link-url background chapter fetch (saveLinkedChapters)",
        seed: () => seedTitle(),
        write: () =>
            saveLinkedChapters(TITLE, [chapterRow(4)], { latestChapterId: chapterRow(4).id, latestChapterNumber: 4 }),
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
        changes: true
    },
    {
        name: "local id-sized number heal (clampIdSizedChapterNumbers)",
        seed: async () => {
            await seedTitle(TITLE, { lastReadChapterId: "src-a:chapter:id-sized" })
            await db.chapters.put({ ...chapterRow(2), id: "src-a:chapter:id-sized", sortKey: ID_SIZED })
        },
        write: () => clampIdSizedChapterNumbers(TITLE),
        changes: true
    },
    {
        name: "local id-sized number heal with nothing to heal",
        seed: () => seedTitle(),
        write: () => clampIdSizedChapterNumbers(TITLE),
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
            db.transaction("rw", CHAPTER_TABLES, async () =>
                dropRenumberedRows(
                    await db.manga.get(TITLE).then(row => row!),
                    await db.chapters.where("mangaId").equals(TITLE).toArray(),
                    [{ ...chapterRow(9), id: "src-a:chapter:9-listed" }]
                )
            ),
        changes: true
    },
    {
        name: "work:record-chapter-list raises the latest chapter (recordObservedChapters)",
        seed: () => seedTitle(),
        write: async () => {
            await recordObservedChapters({ mangaId: TITLE, chapters: [chapterRow(1), chapterRow(2), chapterRow(3)] })
        },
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
        changes: true
    },
    {
        name: "import preview writes nothing (mergeImportedManga dry run)",
        write: () => mergeImportedManga([titleRow("src-a:manga:imported")], { dryRun: true }),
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
        changes: true
    },
    {
        name: "library:clear on an empty library",
        write: () => clearLibrary(),
        changes: false
    },
    {
        name: "account:sync heals future stamps (healFutureUpdatedAt)",
        seed: async () => {
            await seedTitle(TITLE, { updatedAt: 10_000_000 })
            await seedTitle(OTHER, { updatedAt: 5 })
        },
        write: () => healFutureUpdatedAt(1_000),
        changes: true
    },
    {
        name: "data:import (importDatabase)",
        seed: async () => {
            await seedTitle(TITLE, { rating: 2 })
            await seedTitle(OTHER)
            envelope = await exportDatabase()
            await db.manga.update(TITLE, { rating: undefined })
        },
        write: () => importDatabase(envelope),
        changes: true
    },
    {
        name: "data:backup:restore (restoreBackup)",
        seed: async () => {
            await seedTitle()
            await createBackup("pre-import")
            await db.manga.update(TITLE, { rating: 3 })
        },
        write: async () => {
            const [backup] = await db.backups.toArray()
            return restoreBackup(backup!.id!)
        },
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
        changes: true
    },
    {
        name: "a re-read site list holds back each title's first list (replaceArchProfileRecipe)",
        seed: async () => {
            await seedTitle()
            await db.archProfiles.put({ id: "src-a", importedAt: 1, profile: {}, origin: "user" } as never)
        },
        write: () => replaceArchProfileRecipe("src-a", row => ({ ...row, profile: { changed: true } })),
        hidden: "a title's listBaselinePending is not shown on any page",
        changes: true
    }
]

describe("title writes report what they change", () => {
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
