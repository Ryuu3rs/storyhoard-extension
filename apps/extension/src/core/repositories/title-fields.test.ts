import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga } from "../db/database"
import {
    CAPTURE_KEEPS,
    FIELD_GROUPS,
    MERGE_KEEPS,
    RESET_STAMPS,
    TITLE_FIELD_KIND,
    type TitleField
} from "./title-fields"

// Every write path that writes a whole title row, run against fully populated titles: no field group may
// come out split (part from one side, part from another, or part dropped), and no field the reader owns
// may be lost.

vi.mock("../../features/sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../../features/sources/sources")>()),
    resolveChapterUrl: vi.fn(),
    findSource: vi.fn(),
    listChaptersForSource: vi.fn()
}))
vi.mock("../../features/updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn(), tellOf: vi.fn() }))

vi.stubGlobal("browser", fakeBrowser)
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { _resetProtectedStoreForTests } = await import("../protected-store")
const database = await import("../db/database")
const library = await import("./library")
const chapters = await import("./chapters")
const backups = await import("./backups")
const { db } = database
const progress = await import("./progress")
const { toSyncItem } = await import("../../features/account-sync/account")
const { buildPatch, latestRuleSide, mergePulled } = await import("../../features/account-sync/sync-merge")
const { applyRemoteItem } = await import("../../features/account-sync/account-handlers")
const { libraryHandlers } = await import("../../features/library/handlers")
const intents = await import("./titles")
const { captureTitle, mergeRelinkedTitle, mergeTitleRows } = intents
const { resolveChapterUrl, findSource, listChaptersForSource } = await import("../../features/sources/sources")

type Row = Partial<LibraryManga>
const HOST = "https://reader.example.invalid"
const SLUG = "night-walker"
const ctx = { sender: {} as never }

type Values = Omit<Required<LibraryManga>, "id" | "sourceId" | "lastReadChapterId" | "latestChapterId">

const A_VALUES: Values = {
    title: "Night Walker",
    normalizedTitle: "night walker",
    coverUrl: "https://covers.example.invalid/a.jpg",
    description: "Copy A",
    authors: ["Author A"],
    status: "ongoing",
    sourceUrl: `${HOST}/series/${SLUG}/chapter-9`,
    sourceMangaId: SLUG,
    mangaUrl: `${HOST}/series/${SLUG}`,
    lastReadChapterNumber: 9,
    lastReadChapterUrl: `${HOST}/series/${SLUG}/a-9`,
    lastReadAt: 900,
    latestChapterNumber: 20,
    latestChapterAt: 2000,
    readingStatus: "paused",
    readingStatusUpdatedAt: 700,
    progressResetAt: 600,
    latestResetAt: 650,
    displayTitle: "Shown A",
    displayCoverUrl: "https://covers.example.com/shown-a.jpg",
    rating: 4,
    notes: "Notes A",
    categories: ["cat-a"],
    nsfw: false,
    manualTracking: false,
    onHold: false,
    readingDirection: "rtl",
    pageFit: "width",
    pageWidthPct: 80,
    noGapContinuous: true,
    continuousScroll: true,
    readerTheme: "dark",
    anilistId: 111,
    genres: ["Action"],
    metadataUpdatedAt: 500,
    workId: "work-a",
    altTitles: ["Alt A"],
    mediaType: "manga",
    listBaselinePending: true,
    sourceRestoredAt: 300,
    autoAddedAt: 200,
    formerIds: ["other.example.invalid:manga:night-walker"],
    anilistWas: [110],
    anilistSetAt: 210,
    placedAt: 220,
    actedAt: { rating: 220, read: 900 },
    takenOff: { "tag:Gone A": 220 },
    restoredAt: 220,
    imported: { point: 1, at: 220, as: "[]" },
    fileNote: "Notes A",
    pageName: "Page Name A",
    latestWas: { id: "was-a", number: 21, low: 21, at: 65 },
    chapterNumberingUnreliable: true,
    addedAt: 100,
    updatedAt: 1000
}

// The other copy: read less far but more recently, a newer latest detected earlier, a newer status.
const B_VALUES: Values = {
    ...A_VALUES,
    coverUrl: "https://covers.example.invalid/b.jpg",
    description: "Copy B",
    authors: ["Author B"],
    lastReadChapterNumber: 5,
    lastReadChapterUrl: `${HOST}/series/${SLUG}/b-5`,
    lastReadAt: 1500,
    latestChapterNumber: 25,
    latestChapterAt: 1200,
    readingStatus: "dropped",
    readingStatusUpdatedAt: 800,
    progressResetAt: 610,
    latestResetAt: 640,
    displayTitle: "Shown B",
    displayCoverUrl: "https://covers.example.com/shown-b.jpg",
    rating: 2,
    notes: "Notes B",
    categories: ["cat-b"],
    nsfw: true,
    manualTracking: true,
    onHold: true,
    readingDirection: "ltr",
    pageFit: "height",
    pageWidthPct: 60,
    noGapContinuous: false,
    continuousScroll: false,
    readerTheme: "light",
    anilistId: 222,
    genres: ["Drama"],
    metadataUpdatedAt: 550,
    workId: "work-b",
    altTitles: ["Alt B"],
    mediaType: "manhwa",
    listBaselinePending: false,
    sourceRestoredAt: 310,
    autoAddedAt: 210,
    formerIds: ["third.example.invalid:manga:night-walker"],
    anilistWas: [109],
    anilistSetAt: 230,
    placedAt: 230,
    actedAt: { rating: 230, read: 1500 },
    takenOff: { "tag:Gone B": 230 },
    restoredAt: 230,
    imported: { point: 2, at: 230, as: "[]" },
    fileNote: "Notes B",
    pageName: "Page Name B",
    latestWas: { id: "was-b", number: 21, low: 21, at: 66 },
    chapterNumberingUnreliable: false,
    addedAt: 150,
    updatedAt: 1100
}

// A copy with every field set. `Required` makes a new LibraryManga field fail to compile here until the
// fixture sets it.
function full(id: string, sourceId: string, values: Values, tag: string): LibraryManga {
    const row: Required<LibraryManga> = {
        id,
        sourceId,
        ...values,
        lastReadChapterId: `${id}:chapter:${tag}-read`,
        latestChapterId: `${id}:chapter:${tag}-latest`
    }
    return row
}

// The row without some of its fields (what a side holds when those never reach it).
function without(row: Row, ...fields: TitleField[]): Row {
    const out: Record<string, unknown> = { ...row }
    for (const field of fields) delete out[field]
    return out as Row
}

const expectNone = (problems: string[]) => expect(problems.join("\n")).toBe("")

// The same copy with no status, no display overrides and no reset stamps: what a merge must fill.
function sparse(row: LibraryManga): LibraryManga {
    return without(
        row,
        "readingStatus",
        "readingStatusUpdatedAt",
        "displayTitle",
        "displayCoverUrl",
        "progressResetAt",
        "latestResetAt"
    ) as LibraryManga
}

const READ_FIELDS = ["lastReadChapterNumber", "lastReadChapterUrl", "lastReadChapterId", "lastReadAt"] as const

const pickRead = (row: LibraryManga): Row =>
    without(row, ...(Object.keys(row) as TitleField[]).filter(f => !(READ_FIELDS as readonly string[]).includes(f)))

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const show = (row: Row, fields: readonly TitleField[]) =>
    JSON.stringify(Object.fromEntries(fields.map(f => [f, row[f] ?? null])))

const RESET_OF: Partial<Record<string, TitleField>> = { read: "progressResetAt", latest: "latestResetAt" }

// Problems with how `result` was put together from `sides` (the rows, and any new values, it could take from).
// A group's reset stamp travels with it: within one source the later stamp (or a newer one) counts, across
// sources it must be the stamp of the copy whose positions were kept.
function groupProblems(result: Row, sides: Row[], { sameSource = true }: { sameSource?: boolean } = {}): string[] {
    const problems: string[] = []
    for (const group of FIELD_GROUPS) {
        const clock = group.clock
        const members = group.fields.filter(f => f !== clock)
        const whole = sides.filter(side => members.every(f => same(result[f], side[f])))
        // Two sides holding the same chapter (or status) may each give a field of it.
        const key = members[0]!
        const tied = sides.filter(side => side[key] !== undefined && same(side[key], result[key]))
        const fromTie = tied.length > 1 && members.every(f => tied.some(side => same(result[f], side[f])))
        let whole_ = whole.length > 0 || fromTie
        if (whole_ && clock) {
            const from = whole.length > 0 ? whole : tied
            const clocks = sides.map(side => side[clock]).filter((v): v is number => typeof v === "number")
            const later = clocks.length > 0 ? Math.max(...clocks) : undefined
            whole_ = from.some(side => same(result[clock], side[clock])) || same(result[clock], later)
        }
        if (!whole_) {
            problems.push(
                `${group.name} group split: got ${show(result, group.fields)}; sides ${sides
                    .map(side => show(side, group.fields))
                    .join(" | ")}`
            )
        }
        const stamp = RESET_OF[group.name]
        if (!stamp) continue
        const got = result[stamp]
        if (sameSource) {
            const stamps = sides.map(side => side[stamp]).filter((v): v is number => typeof v === "number")
            if (stamps.length === 0) continue
            const later = Math.max(...stamps)
            if (typeof got !== "number" || got < later)
                problems.push(`${stamp}: got ${got ?? null}, want ${later} or later`)
        } else if (!(whole.length > 0 ? whole : tied).some(side => same(got, side[stamp]))) {
            problems.push(`${stamp}: got ${got ?? null}, want the stamp of the copy whose ${group.name} was kept`)
        }
    }
    return problems
}

function dropProblems(result: Row, sides: Row[], fields: readonly TitleField[]): string[] {
    return fields
        .filter(field => sides.some(side => side[field] !== undefined) && result[field] === undefined)
        .map(field => `${field} dropped`)
}

function mergeProblems(result: Row | undefined, sides: Row[], options: { sameSource?: boolean } = {}): string[] {
    if (!result) return ["row missing"]
    const keeps = MERGE_KEEPS.filter(field => !(RESET_STAMPS as readonly string[]).includes(field))
    const problems = [...groupProblems(result, sides, options), ...dropProblems(result, sides, keeps)]
    const added = Math.min(...sides.map(side => side.addedAt ?? Infinity))
    if (result.addedAt !== added) problems.push(`addedAt: got ${result.addedAt}, want ${added}`)
    return problems
}

// A write to one title that must leave everything but its own fields as they were.
function keepProblems(result: Row | undefined, before: Row, changes: readonly TitleField[]): string[] {
    if (!result) return ["row missing"]
    const problems = CAPTURE_KEEPS.filter(field => !changes.includes(field) && !same(result[field], before[field])).map(
        field => `${field}: got ${JSON.stringify(result[field] ?? null)}, had ${JSON.stringify(before[field] ?? null)}`
    )
    if (result.addedAt !== before.addedAt) problems.push(`addedAt: got ${result.addedAt}, had ${before.addedAt}`)
    return problems
}

const chapter = (mangaId: string, sourceId: string, n: number): ChapterRecord => ({
    id: `${mangaId}:chapter:${n}`,
    mangaId,
    sourceId,
    title: `Chapter ${n}`,
    url: `${HOST}/series/${SLUG}/chapter-${n}`,
    sortKey: n
})

const sourceLink = (mangaId: string, sourceId: string): SourceLinkRecord => ({
    mangaId,
    sourceId,
    sourceMangaId: SLUG,
    url: `${HOST}/series/${SLUG}`,
    addedAt: 1,
    updatedAt: 1
})

const capturedManga = (id: string): MangaRecord => ({
    id,
    title: "Night Walker",
    normalizedTitle: "night walker",
    authors: ["Author New"],
    status: "ongoing",
    addedAt: 5000,
    updatedAt: 5000
})

beforeEach(async () => {
    _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.sourceLinks.clear(),
        db.syncShadow.clear(),
        db.historyEvents.clear(),
        db.backups.clear(),
        db.versions.clear()
    ])
})

it("assigns every title field to a group or a kind", () => {
    const grouped = new Set(FIELD_GROUPS.flatMap(g => g.fields))
    for (const [field, kind] of Object.entries(TITLE_FIELD_KIND)) {
        if (["read", "latest", "status", "display"].includes(kind)) expect(grouped).toContain(field)
    }
})

// A single-title intent write: exactly the fields it names change, and a field group it touches changes whole
// (no field of it keeps a value from before beside the new ones).
function intentProblems(result: Row | undefined, before: Row, changes: readonly TitleField[]): string[] {
    if (!result) return ["row missing"]
    const changed = (Object.keys(TITLE_FIELD_KIND) as TitleField[]).filter(f => !same(result[f], before[f]))
    const problems = [
        ...changed.filter(f => !changes.includes(f)).map(f => `${f} changed, but the write does not name it`),
        ...changes.filter(f => !changed.includes(f)).map(f => `${f} named, but not written`)
    ]
    for (const group of FIELD_GROUPS) {
        const touched = group.fields.filter(f => changed.includes(f))
        const stale = group.fields.filter(f => !changed.includes(f) && result[f] !== undefined)
        if (touched.length > 0 && stale.length > 0) {
            problems.push(`${group.name} group split: ${touched.join(", ")} changed, ${stale.join(", ")} kept`)
        }
    }
    return problems
}

// `from` is the stored row the write is made on, when the write is only ever made on a row of that shape.
type IntentCase = {
    name: string
    write: (id: string) => Promise<unknown>
    changes: readonly TitleField[]
    from?: (row: LibraryManga) => LibraryManga
}

const INTENT_CASES: IntentCase[] = [
    { name: "setRating", write: id => intents.setRating(id, 2), changes: ["rating", "actedAt", "updatedAt"] },
    {
        name: "setManualTracking",
        write: id => intents.setManualTracking(id, true),
        changes: ["manualTracking", "actedAt", "updatedAt"]
    },
    { name: "setOnHold", write: id => intents.setOnHold(id, true), changes: ["onHold", "actedAt", "updatedAt"] },
    { name: "setNsfw", write: id => intents.setNsfw(id, true), changes: ["nsfw", "actedAt", "updatedAt"] },
    {
        name: "setCategories",
        write: id => intents.setCategories(id, ["cat-b"]),
        changes: ["categories", "actedAt", "takenOff", "updatedAt"]
    },
    {
        name: "changeCategories",
        write: id => intents.changeCategories(id, { add: ["cat-b"] }),
        changes: ["categories", "actedAt", "updatedAt"]
    },
    {
        name: "setReadingPrefs",
        write: id => intents.setReadingPrefs(id, { pageFit: "height", readerTheme: undefined }),
        changes: ["pageFit", "readerTheme", "actedAt", "updatedAt"]
    },
    {
        name: "setReadingStatus",
        write: id => intents.setReadingStatus(id, "dropped"),
        changes: ["readingStatus", "readingStatusUpdatedAt", "updatedAt"]
    },
    {
        name: "moveToManualSource",
        write: id => intents.moveToManualSource(id),
        changes: ["sourceId", "manualTracking", "actedAt"]
    },
    {
        name: "setChapterNumbers moving the read forward",
        write: id => intents.setChapterNumbers(id, { lastReadChapterNumber: 12 }),
        changes: [...READ_FIELDS, "readingStatus", "readingStatusUpdatedAt", "updatedAt"]
    },
    {
        name: "setChapterNumbers blanking the read",
        write: id => intents.setChapterNumbers(id, { lastReadChapterNumber: null }),
        changes: [...READ_FIELDS, "progressResetAt", "updatedAt"]
    },
    {
        name: "setCover",
        write: id => intents.setCover(id, "https://covers.example.invalid/new.jpg"),
        changes: ["coverUrl"]
    },
    {
        name: "dropPlaceholderChapter on a title just added with no chapter list",
        write: id => intents.dropPlaceholderChapter(id, `${HOST}/series/${SLUG}`),
        changes: ["latestChapterId", "sourceUrl"],
        from: row => without(row, "latestChapterNumber", "latestChapterAt") as LibraryManga
    },
    { name: "setAnilistId", write: id => intents.setAnilistId(id, 222), changes: ["anilistId"] },
    {
        name: "dropRemovedFromAniList",
        write: id => intents.dropRemovedFromAniList(id),
        changes: ["readingStatus", "readingStatusUpdatedAt"]
    },
    { name: "setGenres", write: id => intents.setGenres(id, ["Drama"]), changes: ["genres"] },
    {
        name: "setSeriesDetails",
        write: id =>
            intents.setSeriesDetails(id, {
                name: { title: "Night Walker Returns", normalizedTitle: "night walker returns" },
                coverUrl: "https://covers.example.invalid/s.jpg"
            }),
        changes: ["title", "normalizedTitle", "coverUrl"]
    },
    {
        name: "takeSeriesName",
        write: id => intents.takeSeriesName(id, { title: "Night Walk", normalizedTitle: "night walk" }),
        changes: ["title", "normalizedTitle", "pageName"]
    },
    {
        name: "takeCleanName",
        write: id =>
            intents.takeCleanName(
                id,
                { title: "Night Walker", displayTitle: "Shown A" },
                { title: "Night", normalizedTitle: "night" }
            ),
        changes: ["title", "normalizedTitle", "pageName", "displayTitle"],
        // The account's cover for the title stays: the account sets it on its own, whatever the title is called.
        from: row => without(row, "displayCoverUrl") as LibraryManga
    },
    {
        name: "recordMetadataLookup",
        write: id =>
            intents.recordMetadataLookup(
                id,
                {
                    status: "completed",
                    genres: ["Drama"],
                    anilistId: 222,
                    coverUrl: "https://covers.example.invalid/m.jpg"
                },
                5000
            ),
        changes: ["status", "genres", "anilistId", "coverUrl", "metadataUpdatedAt"]
    }
]

describe("single-title intent writes (core/repositories/titles)", () => {
    for (const { name, write, changes, from = (row: LibraryManga) => row } of INTENT_CASES) {
        it(`${name} changes only its own fields and keeps groups whole`, async () => {
            const before = from(full("src-a:manga:t1", "src-a", A_VALUES, "a"))
            await db.manga.put(before)
            await write(before.id)
            expectNone(intentProblems(await db.manga.get(before.id), before, changes))
        })
    }
})

describe("chapter capture (saveResolvedChapter)", () => {
    const ID = `demo:manga:${SLUG}`

    it("an earlier chapter keeps every field the reader owns and the latest chapter", async () => {
        const before = full(ID, "demo", A_VALUES, "a")
        await db.manga.put(before)
        const visited = chapter(ID, "demo", 3)
        await chapters.saveResolvedChapter({
            manga: capturedManga(ID),
            chapter: visited,
            sourceLink: sourceLink(ID, "demo")
        })
        const after = await db.manga.get(ID)
        expectNone([
            ...keepProblems(after, before, []),
            ...groupProblems(after!, [before]),
            ...(after!.latestChapterNumber! < before.latestChapterNumber! ? ["latest chapter lowered"] : [])
        ])
    })

    it("a newer chapter takes the latest group whole and keeps the rest", async () => {
        const before = full(ID, "demo", A_VALUES, "a")
        await db.manga.put(before)
        const visited = chapter(ID, "demo", 30)
        await chapters.saveResolvedChapter({
            manga: capturedManga(ID),
            chapter: visited,
            sourceLink: sourceLink(ID, "demo")
        })
        const after = await db.manga.get(ID)
        const input: Row = { latestChapterNumber: 30, latestChapterId: visited.id }
        expectNone([...keepProblems(after, before, ["latestWas"]), ...groupProblems(after!, [before, input])])
        expect(after).toMatchObject({ latestChapterNumber: 30, latestChapterId: visited.id })
    })
})

describe("moving a title onto a copy already at its new id (rekeyManga merge)", () => {
    const OLD = "demo:manga:old-address"
    const NEW = `demo:manga:${SLUG}`

    for (const [label, moving, there] of [
        ["moving copy read further", A_VALUES, B_VALUES],
        ["copy already there read further", B_VALUES, A_VALUES]
    ] as const) {
        it(`keeps groups whole: ${label}`, async () => {
            const old = full(OLD, "demo", moving, "old")
            const existing = full(NEW, "demo", there, "new")
            await db.manga.bulkPut([old, existing])
            await library.rekeyManga(OLD, { ...old, id: NEW }, sourceLink(NEW, "demo"))
            expectNone(mergeProblems(await db.manga.get(NEW), [old, existing]))
        })
    }

    it("fills the status, display overrides and reset stamps the moving copy lacks", async () => {
        const old = sparse(full(OLD, "demo", A_VALUES, "old"))
        const existing = full(NEW, "demo", B_VALUES, "new")
        await db.manga.bulkPut([old, existing])
        await library.rekeyManga(OLD, { ...old, id: NEW }, sourceLink(NEW, "demo"))
        expectNone(mergeProblems(await db.manga.get(NEW), [old, existing]))
    })

    it("keeps groups whole through moveMangaToNewAddress", async () => {
        const old = full(OLD, "demo", A_VALUES, "old")
        const existing = sparse(full(NEW, "demo", B_VALUES, "new"))
        await db.manga.bulkPut([old, existing])
        await library.moveMangaToNewAddress(OLD, { ...old, id: NEW }, sourceLink(NEW, "demo"))
        expectNone(mergeProblems(await db.manga.get(NEW), [old, existing]))
    })
})

describe("merging duplicates (mergeMangaRecords)", () => {
    const P = "demo:manga:primary"
    const L = "demo:manga:loser"
    const X = "other:manga:loser"

    const cases = [
        ["same source, primary read further", P, A_VALUES, L, B_VALUES, false, false],
        ["same source, loser read further", P, B_VALUES, L, A_VALUES, false, false],
        ["another source", P, A_VALUES, X, B_VALUES, false, false],
        ["primary without status, display or stamps", P, A_VALUES, L, B_VALUES, true, false],
        ["loser without status, display or stamps", P, A_VALUES, L, B_VALUES, false, true],
        ["another source, primary without status", P, A_VALUES, X, B_VALUES, true, false]
    ] as const

    for (const [label, pid, pv, lid, lv, sparsePrimary, sparseLoser] of cases) {
        it(`keeps groups whole: ${label}`, async () => {
            const primaryRow = full(pid, "demo", pv, "p")
            const loserRow = full(lid, lid.split(":")[0]!, lv, "l")
            const primary = sparsePrimary ? sparse(primaryRow) : primaryRow
            const loser = sparseLoser ? sparse(loserRow) : loserRow
            await db.manga.bulkPut([primary, loser])
            await library.mergeMangaRecords(pid, [lid])
            expectNone(
                mergeProblems(await db.manga.get(pid), [primary, loser], { sameSource: lid.startsWith("demo:") })
            )
        })
    }
})

describe("restoring a backup file over the library (importDatabase merge)", () => {
    const ID = `demo:manga:${SLUG}`

    for (const [label, live, imported] of [
        ["live copy read further", full(ID, "demo", A_VALUES, "live"), full(ID, "demo", B_VALUES, "file")],
        ["file read further", full(ID, "demo", B_VALUES, "live"), full(ID, "demo", A_VALUES, "file")],
        ["live copy without status", sparse(full(ID, "demo", A_VALUES, "live")), full(ID, "demo", B_VALUES, "file")]
    ] as const) {
        it(`keeps groups whole: ${label}`, async () => {
            await db.manga.put(imported)
            const envelope = await backups.exportDatabase()
            await db.manga.clear()
            await db.manga.put(live)
            await backups.importDatabase(envelope)
            const after = await db.manga.get(ID)
            // These never leave this device, so the file's copy has none of them.
            expectNone(mergeProblems(after, [live, without(imported, "autoAddedAt", "placedAt", "restoredAt")]))
        })
    }
})

describe("account sync pull (applyRemoteItem)", () => {
    const ID = `demo:manga:${SLUG}`
    // The account sends its display overrides with the row.
    const pulledCopy = (row: LibraryManga) => ({
        ...toSyncItem(row),
        displayTitle: row.displayTitle ?? null,
        displayCoverUrl: row.displayCoverUrl ?? null,
        clientUpdatedAt: 5000
    })

    it("a newer account copy of a title here keeps groups whole", async () => {
        const local = full(ID, "demo", A_VALUES, "local")
        await db.manga.put(local)
        const remoteRow = full(ID, "demo", B_VALUES, "remote")
        const pulled = pulledCopy(remoteRow)
        await applyRemoteItem(pulled)
        // Chapter ids and the latest's detection time never sync: the account's copy has none.
        const remote = without(remoteRow, "lastReadChapterId", "latestChapterId", "latestChapterAt")
        expectNone(groupProblems((await db.manga.get(ID))!, [local, remote]))
    })

    it("an account copy read further keeps the read and latest groups whole", async () => {
        const local = full(ID, "demo", B_VALUES, "local")
        await db.manga.put(local)
        const remoteRow = full(ID, "demo", A_VALUES, "remote")
        await applyRemoteItem(pulledCopy(remoteRow))
        const after = (await db.manga.get(ID))!
        expect(after).toMatchObject({ lastReadChapterNumber: 9, latestChapterNumber: 20 })
        const remote = without(remoteRow, "lastReadChapterId", "latestChapterId", "latestChapterAt")
        expectNone(groupProblems(after, [local, remote]))
    })

    it("keeps the read chapter id when its chapter has the pulled number", async () => {
        const local = full(ID, "demo", B_VALUES, "local")
        await db.manga.put(local)
        await db.chapters.put({ ...chapter(ID, "demo", 9), id: local.lastReadChapterId! })
        await applyRemoteItem(pulledCopy(full(ID, "demo", A_VALUES, "remote")))
        expect(await db.manga.get(ID)).toMatchObject({
            lastReadChapterNumber: 9,
            lastReadChapterId: local.lastReadChapterId
        })
    })

    it("a title not here is created whole", async () => {
        const remoteRow = full(ID, "demo", B_VALUES, "remote")
        await applyRemoteItem(pulledCopy(remoteRow))
        const after = await db.manga.get(ID)
        expect(after).toBeDefined()
        const remote = without(remoteRow, "lastReadChapterId", "latestChapterId", "latestChapterAt")
        expectNone(groupProblems(after!, [remote]))
    })
})

describe("reading a chapter (saveProgress)", () => {
    const ID = `demo:manga:${SLUG}`

    it("takes the read group whole from the chapter and keeps the rest", async () => {
        const before = full(ID, "demo", A_VALUES, "a")
        await db.manga.put(before)
        const read = chapter(ID, "demo", 12)
        await db.chapters.put(read)
        await progress.saveProgress({
            mangaId: ID,
            chapterId: read.id,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 9000
        })
        const after = await db.manga.get(ID)
        const input: Row = {
            lastReadChapterNumber: 12,
            lastReadChapterUrl: read.url,
            lastReadChapterId: read.id,
            lastReadAt: 9000
        }
        // Reading clears a paused or dropped status, and the clear carries its own stamp.
        expect(after).not.toHaveProperty("readingStatus")
        expect(after!.readingStatusUpdatedAt).toBe(9000)
        expectNone([
            ...keepProblems(after, before, [
                "lastReadChapterNumber",
                "lastReadChapterUrl",
                "lastReadChapterId",
                "lastReadAt",
                "readingStatus",
                "readingStatusUpdatedAt",
                "actedAt"
            ]),
            ...groupProblems(after!, [before, input, { readingStatusUpdatedAt: 9000 }])
        ])
    })
})

describe("relinking a title to another site (library:relink)", () => {
    const OLD = `demo:manga:${SLUG}`
    const NEW = "other:manga:night-walker-2"

    it("keeps the reader's fields", async () => {
        const before = full(OLD, "demo", A_VALUES, "a")
        await db.manga.put(before)
        const newChapter: ChapterRecord = {
            id: `${NEW}:chapter:1`,
            mangaId: NEW,
            sourceId: "other",
            title: "Chapter 1",
            url: "https://other.example.invalid/night-walker-2/1",
            sortKey: 1
        }
        vi.mocked(resolveChapterUrl).mockResolvedValue({
            manga: {
                manga: { ...capturedManga(NEW) },
                sourceId: "other",
                sourceMangaId: "night-walker-2",
                url: "https://other.example.invalid/night-walker-2"
            },
            chapter: newChapter,
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)
        await libraryHandlers["library:relink"]!(
            { type: "library:relink", mangaId: OLD, url: newChapter.url } as never,
            ctx
        )
        const after = await db.manga.get(NEW)
        // The read number carries over without the old site's chapter link and id, whose chapters the relink
        // deletes. The old site's latest chapter stays behind too, with its reset stamp, until the new site's
        // list arrives.
        const input = without(
            before,
            "lastReadChapterUrl",
            "lastReadChapterId",
            "latestChapterNumber",
            "latestChapterId",
            "latestChapterAt",
            "latestResetAt"
        )
        const keeps = MERGE_KEEPS.filter(field => field !== "latestResetAt")
        expect(after).toBeDefined()
        expectNone([
            ...dropProblems(after!, [before], keeps),
            ...groupProblems(after!, [before, input], { sameSource: false })
        ])
    })
})

describe("following a detected site (promoteDetectedManga)", () => {
    const DETECTED = "detected:reader.example.invalid"
    const FOLLOWED = "reader.example.invalid"
    const FROM = `${DETECTED}:manga:${SLUG}`
    const TO = `${FOLLOWED}:manga:${SLUG}`

    it("a title moved under the followed site keeps every field", async () => {
        const before = full(FROM, DETECTED, A_VALUES, "a")
        await db.manga.put(before)
        await library.promoteDetectedManga(DETECTED, FOLLOWED)
        const after = await db.manga.get(TO)
        expectNone(keepProblems(after, before, ["listBaselinePending", "formerIds"]))
        expectNone(groupProblems(after!, [before]))
        // Both are the same series, so a visit under the id it had finds it.
        expect(after!.formerIds).toEqual([...A_VALUES.formerIds!, FROM])
    })

    it("a title the followed site already has is merged whole", async () => {
        const detected = full(FROM, DETECTED, A_VALUES, "a")
        const followed = sparse(full(TO, FOLLOWED, B_VALUES, "b"))
        await db.manga.bulkPut([detected, followed])
        await library.promoteDetectedManga(DETECTED, FOLLOWED)
        expectNone(mergeProblems(await db.manga.get(TO), [detected, followed]))
    })
})

describe("undoing a source change (restoreTitleFromBackup)", () => {
    const ID = `demo:manga:${SLUG}`

    it("puts the source back and keeps the reader's fields as they are now", async () => {
        await db.manga.put(full(ID, "demo", B_VALUES, "backup"))
        const backupId = await backups.createBackup("auto")
        const now = full(ID, "demo", A_VALUES, "now")
        await db.manga.put(now)
        await backups.restoreTitleFromBackup(backupId, ID)
        const after = await db.manga.get(ID)
        const backup = full(ID, "demo", B_VALUES, "backup")
        expectNone(
            keepProblems(after, now, [
                "latestWas",
                "manualTracking",
                "chapterNumberingUnreliable",
                "sourceRestoredAt",
                "actedAt",
                "lastReadChapterId",
                "imported",
                "formerIds"
            ])
        )
        expect(after!.formerIds).toEqual([...B_VALUES.formerIds!, ...A_VALUES.formerIds!])
        // The read chapter's id belongs to the source being undone, so it may go while the number stays.
        // Only the source and its latest chapter come from the restore point.
        const restored: Row = {
            latestChapterNumber: backup.latestChapterNumber!,
            latestChapterId: backup.latestChapterId!,
            latestChapterAt: backup.latestChapterAt!
        }
        expectNone(groupProblems(after!, [now, without(now, "lastReadChapterId"), restored]))
    })
})

describe("visiting a chapter of a tracked title (trackExternalChapter)", () => {
    const ID = `demo:manga:${SLUG}`
    const visit = (n: number) =>
        chapters.trackExternalChapter({
            url: `${HOST}/series/${SLUG}/chapter-${n}`,
            sourceId: "demo",
            mangaInfo: { sourceMangaId: SLUG, mangaUrl: `${HOST}/series/${SLUG}` }
        })

    for (const n of [12, 24]) {
        it(`chapter ${n} takes the read group whole and keeps the rest`, async () => {
            const before = full(ID, "demo", A_VALUES, "a")
            await db.manga.put(before)
            const { chapterNumber } = await visit(n)
            expect(chapterNumber).toBe(n)
            const after = (await db.manga.get(ID))!
            const at = after.lastReadAt!
            const read: Row = {
                lastReadChapterNumber: n,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-${n}`,
                lastReadChapterId: after.lastReadChapterId!,
                lastReadAt: at
            }
            const latest: Row = { latestChapterNumber: n, latestChapterId: after.latestChapterId! }
            expect(after.lastReadChapterId).toContain(`ch-${n}`)
            expect(after.readingStatusUpdatedAt).toBe(at)
            expectNone([
                ...keepProblems(after, before, [
                    ...READ_FIELDS,
                    "latestWas",
                    "readingStatus",
                    "readingStatusUpdatedAt",
                    "actedAt"
                ]),
                ...groupProblems(after, [before, read, latest, { readingStatusUpdatedAt: at }])
            ])
        })
    }
})

describe("importing titles into the library (mergeImportedManga)", () => {
    const ID = `demo:manga:${SLUG}`

    it("a matched title raised by the import keeps its groups whole", async () => {
        const before = sparse(full(ID, "demo", A_VALUES, "a"))
        await db.manga.put(before)
        const candidate = { ...full(ID, "demo", B_VALUES, "file"), lastReadChapterNumber: 30, lastReadAt: 3000 }
        await library.mergeImportedManga([candidate], { mergeMatches: true, raiseProgress: true })
        const after = (await db.manga.get(ID))!
        expect(after).toMatchObject({ lastReadChapterNumber: 30, readingStatus: "dropped" })
        const raised: Row = { lastReadChapterNumber: 30, lastReadAt: 3000, latestChapterNumber: 30 }
        expectNone([
            // An import raises progress; it never brings reset stamps, which only a deliberate lowering sets.
            ...groupProblems(after, [
                before,
                without(candidate, "lastReadChapterUrl", "lastReadChapterId", "progressResetAt", "latestResetAt"),
                raised
            ]),
            ...dropProblems(after, [before], MERGE_KEEPS)
        ])
    })

    it("a new title is written whole", async () => {
        const candidate = full(ID, "demo", B_VALUES, "file")
        await library.addImportedManga([candidate])
        const after = (await db.manga.get(ID))!
        expectNone(groupProblems(after, [candidate]))
    })
})

describe("changing a title's source (library:switch)", () => {
    const ID = `demo:manga:${SLUG}`

    it("takes the new mirror's latest whole and keeps the reader's fields", async () => {
        const before = full(ID, "demo", A_VALUES, "a")
        await db.manga.put(before)
        const listed = [9, 10, 22].map(n => ({
            ...chapter(ID, "other", n),
            id: `other:chapter:${n}`,
            url: `https://other.example.invalid/night-walker/${n}`
        }))
        vi.mocked(listChaptersForSource).mockResolvedValue(listed as never)
        await libraryHandlers["library:switch"]!(
            {
                type: "library:switch",
                mangaId: ID,
                sourceId: "other",
                sourceMangaId: "night-walker",
                mangaUrl: "https://other.example.invalid/night-walker"
            } as never,
            ctx
        )
        const after = (await db.manga.get(ID))!
        expect(after).toMatchObject({
            sourceId: "other",
            latestChapterNumber: 22,
            lastReadChapterId: "other:chapter:9",
            formerIds: [...A_VALUES.formerIds!, ID]
        })
        expectNone([
            ...keepProblems(after, before, [
                "lastReadChapterId",
                "latestWas",
                "manualTracking",
                "actedAt",
                "chapterNumberingUnreliable",
                "imported",
                "formerIds"
            ]),
            ...groupProblems(after, [
                before,
                { ...pickRead(before), lastReadChapterId: "other:chapter:9" },
                { latestChapterNumber: 22, latestChapterId: "other:chapter:22" }
            ])
        ])
    })
})

describe("an update check's new chapter list (applyUpdateCheckResult)", () => {
    const ID = `demo:manga:${SLUG}`

    for (const [label, latest] of [
        ["a newer chapter", chapter(ID, "demo", 22)],
        ["a lower chapter", chapter(ID, "demo", 18)],
        ["an unnumbered chapter", { ...chapter(ID, "demo", 0), id: `${ID}:chapter:special`, sortKey: Infinity }]
    ] as const) {
        it(`${label} keeps the latest group whole`, async () => {
            const before = full(ID, "demo", A_VALUES, "a")
            await db.manga.put(before)
            await library.applyUpdateCheckResult({
                mangaId: ID,
                chapters: [latest],
                latest,
                previousLatestChapterId: before.latestChapterId,
                previousLatestChapterNumber: before.latestChapterNumber
            })
            const after = (await db.manga.get(ID))!
            // A list with nothing numbered moves the id and keeps the last known count.
            const input: Row = {
                latestChapterId: latest.id,
                latestChapterNumber: Number.isFinite(latest.sortKey) ? latest.sortKey : before.latestChapterNumber!,
                ...(after.latestChapterAt !== undefined ? { latestChapterAt: after.latestChapterAt } : {})
            }
            expectNone([
                ...keepProblems(after, before, ["listBaselinePending", "latestResetAt", "latestWas"]),
                ...groupProblems(after, [before, input])
            ])
        })
    }
})

// A title with nothing but what every row holds, for the cases below that set a few fields by hand.
function plain(id: string, extra: Row = {}): LibraryManga {
    return {
        id,
        title: "Night Walker Chronicles",
        normalizedTitle: "night walker chronicles",
        authors: [],
        status: "ongoing",
        sourceId: "demo",
        sourceUrl: `${HOST}/series/${SLUG}`,
        sourceMangaId: SLUG,
        mangaUrl: `${HOST}/series/${SLUG}`,
        addedAt: 100,
        updatedAt: 1000,
        ...extra
    } as LibraryManga
}

const accountCopy = (row: LibraryManga, clientUpdatedAt: number) => ({ ...toSyncItem(row), clientUpdatedAt })

describe("a status from an import (mergeImportedManga)", () => {
    const ID = `demo:manga:${SLUG}`

    it("a file status without a stamp keeps the stored clear stamp", async () => {
        await db.manga.put(plain(ID, { readingStatusUpdatedAt: 5000 }))
        await library.mergeImportedManga([plain(ID, { readingStatus: "dropped" })], { mergeMatches: true })
        expect((await db.manga.get(ID))!.readingStatusUpdatedAt).toBe(5000)
    })

    it("a file status older than the stored clear does not come back", async () => {
        await db.manga.put(plain(ID, { readingStatusUpdatedAt: 5000 }))
        await library.mergeImportedManga([plain(ID, { readingStatus: "dropped", readingStatusUpdatedAt: 3000 })], {
            mergeMatches: true
        })
        expect((await db.manga.get(ID))!.readingStatus).toBeUndefined()
    })

    it("a stamped file status comes with its stamp", async () => {
        await db.manga.put(plain(ID))
        await library.mergeImportedManga([plain(ID, { readingStatus: "dropped", readingStatusUpdatedAt: 3000 })], {
            mergeMatches: true
        })
        expect((await db.manga.get(ID))!).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: 3000 })
    })

    it("an imported status on a title whose status was cleared survives the next pull", async () => {
        // A paused title read again: the read cleared the status, and the clear reached the account.
        const local = plain(ID, {
            lastReadChapterNumber: 3,
            lastReadAt: 900,
            readingStatusUpdatedAt: 900,
            updatedAt: 900
        })
        await db.manga.put(local)
        const server = accountCopy(local, 900)
        await applyRemoteItem(server)
        expect(await db.syncShadow.get(ID)).toBeDefined()

        // A reader app's list says "dropped"; its files carry no status stamp.
        await library.mergeImportedManga([plain(ID, { readingStatus: "dropped", updatedAt: 2000 })], {
            mergeMatches: true
        })
        expect((await db.manga.get(ID))!.readingStatus).toBe("dropped")

        // The next sync pulls the account's unchanged copy before it pushes.
        await applyRemoteItem(server)
        expect((await db.manga.get(ID))!.readingStatus).toBe("dropped")
    })
})

describe("typing a chapter number by hand (library:numbers)", () => {
    const ID = `demo:manga:${SLUG}`
    const numbers = (extra: Record<string, unknown>) =>
        libraryHandlers["library:numbers"]!({ type: "library:numbers", mangaId: ID, ...extra } as never, ctx)

    it("a read advanced by hand that clears a pause stamps the clear", async () => {
        await db.manga.put(
            plain(ID, {
                lastReadChapterNumber: 9,
                readingStatus: "paused",
                readingStatusUpdatedAt: 700,
                lastReadAt: 900
            })
        )
        await numbers({ lastReadChapterNumber: 12 })
        const after = (await db.manga.get(ID))!
        expect(after.readingStatus).toBeUndefined()
        expect(after.readingStatusUpdatedAt).toBeGreaterThan(700)
    })

    it("a typed read number takes its chapter id and drops the old chapter's link", async () => {
        await db.manga.put(
            plain(ID, {
                lastReadChapterNumber: 9,
                lastReadChapterId: `${ID}:chapter:9`,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-9`,
                lastReadAt: 900
            })
        )
        await db.chapters.bulkPut([chapter(ID, "demo", 9), chapter(ID, "demo", 12)])
        await numbers({ lastReadChapterNumber: 12 })
        const after = (await db.manga.get(ID))!
        expect(after.lastReadChapterNumber).toBe(12)
        expect(after.lastReadChapterId).toBe(`${ID}:chapter:12`)
        expect(after.lastReadChapterUrl).not.toBe(`${HOST}/series/${SLUG}/chapter-9`)
    })

    it("blanking the read number drops its link, so a later unnumbered read cannot resume at the old chapter", async () => {
        await db.manga.put(
            plain(ID, {
                lastReadChapterNumber: 9,
                lastReadChapterId: `${ID}:chapter:9`,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-9`,
                lastReadAt: 900
            })
        )
        await numbers({ lastReadChapterNumber: null })
        const blanked = (await db.manga.get(ID))!
        const special = { ...chapter(ID, "demo", 0), id: `${ID}:chapter:special`, sortKey: Number.POSITIVE_INFINITY }
        await db.chapters.put(special)
        await progress.saveProgress({
            mangaId: ID,
            chapterId: special.id,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 2000
        })
        const after = (await db.manga.get(ID))!
        expect({
            blankedNumber: blanked.lastReadChapterNumber ?? null,
            blankedUrl: blanked.lastReadChapterUrl ?? null,
            afterId: after.lastReadChapterId ?? null,
            afterUrl: after.lastReadChapterUrl ?? null
        }).toEqual({ blankedNumber: null, blankedUrl: null, afterId: special.id, afterUrl: null })
    })
})

describe("typing a latest chapter number by hand (library:numbers)", () => {
    const ID = `demo:manga:${SLUG}`
    const numbers = (latestChapterNumber: number | null) =>
        libraryHandlers["library:numbers"]!({ type: "library:numbers", mangaId: ID, latestChapterNumber } as never, ctx)

    it("a typed latest number takes its chapter id with it", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 20, latestChapterId: `${ID}:chapter:20` }))
        await db.chapters.bulkPut([chapter(ID, "demo", 20), chapter(ID, "demo", 25)])
        await numbers(25)
        expect(await db.manga.get(ID)).toMatchObject({ latestChapterNumber: 25, latestChapterId: `${ID}:chapter:25` })
    })

    it("a typed latest number with no chapter of that number drops the old id and stamps a lowering", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 20, latestChapterId: `${ID}:chapter:20` }))
        await db.chapters.put(chapter(ID, "demo", 20))
        await numbers(18)
        const after = (await db.manga.get(ID))!
        expect(after.latestChapterNumber).toBe(18)
        expect(after.latestChapterId).toBeUndefined()
        expect(after.latestResetAt).toBeTypeOf("number")
    })

    const checkAgain = async (listed: ChapterRecord[]) => {
        const typed = (await db.manga.get(ID))!
        const { advanced } = await library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: listed,
            latest: listed[listed.length - 1],
            previousLatestChapterId: typed.latestChapterId,
            previousLatestChapterNumber: typed.latestChapterNumber
        })
        return { advanced, after: (await db.manga.get(ID))! }
    }

    it("a typed latest below the listed one is not announced as new by the next check of the same list", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 15, latestChapterId: `${ID}:chapter:15` }))
        const listed = [chapter(ID, "demo", 10), chapter(ID, "demo", 15)]
        await db.chapters.bulkPut(listed)
        await numbers(10)
        const { advanced, after } = await checkAgain(listed)
        expect({ advanced, latestChapterAt: after.latestChapterAt }).toEqual({
            advanced: false,
            latestChapterAt: undefined
        })
    })

    it("a typed latest above the list is not lowered or reset by the next check of the same list", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 15, latestChapterId: `${ID}:chapter:15` }))
        const listed = [chapter(ID, "demo", 10), chapter(ID, "demo", 15)]
        await db.chapters.bulkPut(listed)
        await numbers(30)
        const { advanced, after } = await checkAgain(listed)
        expect({ advanced, number: after.latestChapterNumber, resetAt: after.latestResetAt ?? null }).toEqual({
            advanced: false,
            number: 30,
            resetAt: null
        })
    })

    it("a typed latest above the list still rises with a genuinely new chapter", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 15, latestChapterId: `${ID}:chapter:15` }))
        await db.chapters.bulkPut([chapter(ID, "demo", 10), chapter(ID, "demo", 15)])
        await numbers(30)
        const { advanced, after } = await checkAgain([chapter(ID, "demo", 15), chapter(ID, "demo", 31)])
        expect({ advanced, number: after.latestChapterNumber, id: after.latestChapterId }).toEqual({
            advanced: true,
            number: 31,
            id: `${ID}:chapter:31`
        })
    })

    it("blanking the latest number drops its chapter id too", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 20, latestChapterId: `${ID}:chapter:20` }))
        await numbers(null)
        const after = (await db.manga.get(ID))!
        expect(after.latestChapterNumber).toBeUndefined()
        expect(after.latestChapterId).toBeUndefined()
        expect(after.latestResetAt).toBeTypeOf("number")
    })
})

describe("AniList completing a finished series (markCompletedFromAniList)", () => {
    const ID = "src-a:manga:t1"
    const AT = 5000
    const splits = (problems: string[]) => problems.filter(p => p.includes("group split"))
    const named = (problems: string[]) => problems.filter(p => !p.includes("group split"))

    it("changes only its own fields, the read group whole but for its time", async () => {
        const before = full(ID, "src-a", A_VALUES, "a")
        await db.manga.put(before)
        await intents.markCompletedFromAniList(ID, 30, AT)
        const after = await db.manga.get(ID)
        const problems = intentProblems(after, before, [
            "status",
            "latestChapterNumber",
            "latestChapterId",
            "latestChapterAt",
            "latestWas",
            "lastReadChapterNumber",
            "lastReadChapterUrl",
            "lastReadChapterId",
            "readingStatus",
            "readingStatusUpdatedAt",
            "updatedAt"
        ])
        expectNone(named(problems))
        expect(splits(problems)).toEqual([
            "read group split: lastReadChapterNumber, lastReadChapterUrl, lastReadChapterId changed, lastReadAt kept"
        ])
        expect(after).toMatchObject({
            status: "completed",
            latestChapterNumber: 30,
            latestChapterAt: AT,
            lastReadChapterNumber: 30,
            readingStatusUpdatedAt: AT,
            updatedAt: AT
        })
        expect(after?.readingStatus).toBeUndefined()
    })

    it("a read that moves takes the id and link of the stored chapter at its new number", async () => {
        await db.manga.put(full(ID, "src-a", A_VALUES, "a"))
        await db.chapters.bulkPut([chapter(ID, "src-a", 9), chapter(ID, "src-a", 20)])
        await intents.markCompletedFromAniList(ID, 20, AT)
        const after = (await db.manga.get(ID))!
        expect({
            number: after.lastReadChapterNumber,
            id: after.lastReadChapterId,
            url: after.lastReadChapterUrl ?? null
        }).toEqual({ number: 20, id: `${ID}:chapter:20`, url: chapter(ID, "src-a", 20).url })
    })

    it("a read already at the total keeps its whole group", async () => {
        const before = full(ID, "src-a", { ...A_VALUES, lastReadChapterNumber: 20 }, "a")
        await db.manga.put(before)
        await intents.markCompletedFromAniList(ID, 20, AT)
        expect(pickRead((await db.manga.get(ID))!)).toEqual(pickRead(before))
    })

    it("a read past both the local latest and the total is never lowered and keeps its whole group", async () => {
        const before = full(ID, "src-a", { ...A_VALUES, lastReadChapterNumber: 105, latestChapterNumber: 102 }, "a")
        await db.manga.put(before)
        await db.chapters.bulkPut([chapter(ID, "src-a", 100), chapter(ID, "src-a", 102)])
        await intents.markCompletedFromAniList(ID, 100, AT)
        const after = (await db.manga.get(ID))!
        expect(pickRead(after)).toEqual(pickRead(before))
        expect(after.progressResetAt).toBe(before.progressResetAt)
        expect(after.latestChapterNumber).toBe(102)
    })

    it("a read past the total on a title with no known latest is never lowered", async () => {
        const before = without(
            full(ID, "src-a", { ...A_VALUES, lastReadChapterNumber: 105 }, "a"),
            "latestChapterNumber"
        )
        await db.manga.put(before as LibraryManga)
        await intents.markCompletedFromAniList(ID, 100, AT)
        const after = (await db.manga.get(ID))!
        expect(pickRead(after)).toEqual(pickRead(before as LibraryManga))
        expect(after.latestChapterNumber).toBe(100)
    })

    it("a status stamped after the completion's time stays, and the row clock never goes back", async () => {
        const before = full(
            ID,
            "src-a",
            { ...A_VALUES, readingStatus: "paused", readingStatusUpdatedAt: AT + 10, updatedAt: AT + 10 },
            "a"
        )
        await db.manga.put(before)
        await intents.markCompletedFromAniList(ID, 30, AT)
        expect(await db.manga.get(ID)).toMatchObject({
            status: "completed",
            lastReadChapterNumber: 30,
            readingStatus: "paused",
            readingStatusUpdatedAt: AT + 10,
            updatedAt: AT + 10
        })
    })

    it("a status stamped at the completion's time is cleared", async () => {
        await db.manga.put(full(ID, "src-a", { ...A_VALUES, readingStatusUpdatedAt: AT }, "a"))
        await intents.markCompletedFromAniList(ID, 30, AT)
        const after = (await db.manga.get(ID))!
        expect({ status: after.readingStatus ?? null, stamp: after.readingStatusUpdatedAt }).toEqual({
            status: null,
            stamp: AT
        })
    })

    it("a read lowered on purpose after the completion's time keeps its whole group", async () => {
        const before = full(
            ID,
            "src-a",
            {
                ...A_VALUES,
                lastReadChapterNumber: 10,
                lastReadAt: AT + 10,
                progressResetAt: AT + 10,
                latestChapterNumber: 50,
                updatedAt: AT + 10
            },
            "a"
        )
        await db.manga.put(before)
        await db.chapters.put(chapter(ID, "src-a", 50))
        await intents.markCompletedFromAniList(ID, 50, AT)
        const after = (await db.manga.get(ID))!
        expect(pickRead(after)).toEqual(pickRead(before))
        expect(after.progressResetAt).toBe(AT + 10)
        expect(after.status).toBe("completed")
    })

    it("a read exactly at the total keeps its whole group, its time too", async () => {
        const before = full(ID, "src-a", { ...A_VALUES, lastReadChapterNumber: 50, lastReadAt: AT - 1 }, "a")
        await db.manga.put(before)
        await db.chapters.put(chapter(ID, "src-a", 50))
        await intents.markCompletedFromAniList(ID, 50, AT)
        expect(pickRead((await db.manga.get(ID))!)).toEqual(pickRead(before))
    })

    it("a fractional read just below the total rises to the total", async () => {
        await db.manga.put(
            full(ID, "src-a", { ...A_VALUES, lastReadChapterNumber: 49.5, latestChapterNumber: 49.5 }, "a")
        )
        await intents.markCompletedFromAniList(ID, 50, AT)
        expect(await db.manga.get(ID)).toMatchObject({ lastReadChapterNumber: 50, latestChapterNumber: 50 })
    })

    it("a completion over a newer status still raises the read, with the read time and the status as they were", async () => {
        const before = full(
            ID,
            "src-a",
            {
                ...A_VALUES,
                lastReadChapterNumber: 5,
                lastReadAt: AT - 5,
                readingStatus: "paused",
                readingStatusUpdatedAt: AT + 10,
                updatedAt: AT + 10
            },
            "a"
        )
        await db.manga.put(before)
        await intents.markCompletedFromAniList(ID, 20, AT)
        const after = await db.manga.get(ID)
        expect(after).toMatchObject({
            lastReadChapterNumber: 20,
            lastReadAt: AT - 5,
            readingStatus: "paused",
            readingStatusUpdatedAt: AT + 10,
            updatedAt: AT + 10
        })
        expectNone(
            named(
                intentProblems(after, before, [
                    "status",
                    "lastReadChapterNumber",
                    "lastReadChapterUrl",
                    "lastReadChapterId"
                ])
            )
        )
    })

    it("a title that is gone writes nothing", async () => {
        await intents.markCompletedFromAniList(ID, 20, AT)
        expect(await db.manga.count()).toBe(0)
    })

    it("a raised latest drops the id of the lower chapter it replaced", async () => {
        await db.manga.put(full(ID, "src-a", A_VALUES, "a"))
        await intents.markCompletedFromAniList(ID, 30, AT)
        expect((await db.manga.get(ID))!.latestChapterId).toBeUndefined()
    })

    // The read time moves with a read the reader made; whether AniList completing the series counts as one
    // (it re-sorts recent reads and resets the inactivity clock on every device) is not settled.
    // WEEB-76/77 style, needs owner call.
    it.fails("a read raised by the completion moves the read time with it", async () => {
        await db.manga.put(full(ID, "src-a", A_VALUES, "a"))
        await intents.markCompletedFromAniList(ID, 30, AT)
        expect((await db.manga.get(ID))!.lastReadAt).toBe(AT)
    })

    it("a completion that leaves the latest as it is leaves its detection time too", async () => {
        const before = full(ID, "src-a", A_VALUES, "a")
        await db.manga.put(before)
        await intents.markCompletedFromAniList(ID, 15, AT)
        expect((await db.manga.get(ID))!.latestChapterAt).toBe(before.latestChapterAt)
    })
})

describe("this device's chapter ids on a pull (applyRemoteItem)", () => {
    const ID = `demo:manga:${SLUG}`

    it("a pulled progress reset drops a read id that has no chapter row, so the title no longer reads as read", async () => {
        const local = plain(ID, {
            lastReadChapterNumber: 1,
            lastReadChapterId: "quick-add:read",
            latestChapterId: "quick-add:read",
            lastReadAt: 900,
            updatedAt: 900
        })
        await db.manga.put(local)
        const server = accountCopy(local, 900)
        await applyRemoteItem(server)
        // Another device reset the progress after this device's read.
        await applyRemoteItem({
            ...server,
            lastReadChapterNumber: null,
            lastReadChapterUrl: null,
            progressResetAt: 5000,
            clientUpdatedAt: 5000
        })
        const after = (await db.manga.get(ID))!
        expect(after.lastReadChapterNumber).toBeUndefined()
        expect(after.lastReadChapterId).toBeUndefined()
    })

    it("a pull opens the chapters table in its transaction and keeps or clears both ids", async () => {
        const read = chapter(ID, "demo", 12)
        const latest = chapter(ID, "demo", 40)
        await db.chapters.bulkPut([read, latest])
        const local = plain(ID, {
            lastReadChapterNumber: 9,
            lastReadChapterId: read.id,
            latestChapterNumber: 30,
            latestChapterId: latest.id,
            lastReadAt: 900,
            updatedAt: 900
        })
        await db.manga.put(local)
        const remote = {
            ...local,
            lastReadChapterNumber: 12,
            latestChapterNumber: 41,
            lastReadAt: 2000,
            updatedAt: 2000
        }
        await applyRemoteItem(accountCopy(remote, 2000))
        const after = (await db.manga.get(ID))!
        expect(after).toMatchObject({ lastReadChapterNumber: 12, lastReadChapterId: read.id, latestChapterNumber: 41 })
        expect(after.latestChapterId).toBeUndefined()
    })

    for (const order of ["read first", "pull first", "together"] as const) {
        it(`a chapter read and a pull of a further read converge (${order})`, async () => {
            const nine = chapter(ID, "demo", 9)
            const twelve = chapter(ID, "demo", 12)
            await db.chapters.bulkPut([nine, twelve])
            const local = plain(ID, {
                lastReadChapterNumber: 9,
                lastReadChapterId: nine.id,
                lastReadChapterUrl: nine.url,
                lastReadAt: 900,
                readingStatus: "paused",
                readingStatusUpdatedAt: 800,
                updatedAt: 900
            })
            await db.manga.put(local)
            const remote = {
                ...local,
                lastReadChapterNumber: 15,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-15`,
                lastReadAt: 2000,
                updatedAt: 2000
            }
            const read = () =>
                progress.saveProgress({
                    mangaId: ID,
                    chapterId: twelve.id,
                    pageIndex: 0,
                    pageCount: 1,
                    completed: true,
                    updatedAt: 3000
                })
            const pull = () => applyRemoteItem(accountCopy(remote, 2000))
            if (order === "read first") {
                await read()
                await pull()
            } else if (order === "pull first") {
                await pull()
                await read()
            } else {
                await Promise.all([read(), pull()])
            }
            const after = (await db.manga.get(ID))!
            expect(after.lastReadChapterNumber).toBe(15)
            expect(after.lastReadChapterUrl).toBe(`${HOST}/series/${SLUG}/chapter-15`)
            expect(after.lastReadChapterId).toBeUndefined()
            expect(after.readingStatus).toBeUndefined()
            expect(after.readingStatusUpdatedAt).toBe(3000)
        })
    }
})

describe("relinking to another site, onto a copy or not (library:relink)", () => {
    const OLD = `demo:manga:${SLUG}`
    const NEW = "other:manga:night-walker-2"

    const relinkTo = async (newChapter: ChapterRecord) => {
        vi.mocked(resolveChapterUrl).mockResolvedValue({
            manga: {
                manga: { ...capturedManga(NEW) },
                sourceId: "other",
                sourceMangaId: "night-walker-2",
                url: "https://other.example.invalid/night-walker-2"
            },
            chapter: newChapter,
            pages: []
        } as never)
        vi.mocked(findSource).mockReturnValue({ manifest: { id: "other" } } as never)
        await libraryHandlers["library:relink"]!(
            { type: "library:relink", mangaId: OLD, url: newChapter.url } as never,
            ctx
        )
        return (await db.manga.get(NEW))!
    }

    const newSiteChapter = (n: number): ChapterRecord => ({
        id: `${NEW}:chapter:${n}`,
        mangaId: NEW,
        sourceId: "other",
        title: `Chapter ${n}`,
        url: `https://other.example.invalid/night-walker-2/${n}`,
        sortKey: n
    })

    it("an older read on the old site does not beat the new site's later one", async () => {
        await db.manga.put(
            plain(OLD, {
                lastReadChapterNumber: 120,
                lastReadChapterId: `${OLD}:chapter:120`,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-120`,
                lastReadAt: 1000
            })
        )
        await db.chapters.put(chapter(OLD, "demo", 120))
        const fifteen = newSiteChapter(15)
        await db.manga.put(
            plain(NEW, {
                sourceId: "other",
                lastReadChapterNumber: 15,
                lastReadChapterId: fifteen.id,
                lastReadChapterUrl: fifteen.url,
                lastReadAt: 3000
            })
        )
        await db.chapters.put(fifteen)
        const after = await relinkTo(fifteen)
        const idRow = after.lastReadChapterId ? await db.chapters.get(after.lastReadChapterId) : undefined
        expect({
            number: after.lastReadChapterNumber,
            id: after.lastReadChapterId ?? null,
            url: after.lastReadChapterUrl ?? null,
            idRowExists: idRow !== undefined
        }).toEqual({ number: 15, id: fifteen.id, url: fifteen.url, idRowExists: true })
    })

    it("a further, later read on the old site is not lost to a stale read on the new site", async () => {
        await db.manga.put(
            plain(OLD, {
                lastReadChapterNumber: 50,
                lastReadChapterId: `${OLD}:chapter:50`,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-50`,
                lastReadAt: 5000
            })
        )
        const two = newSiteChapter(2)
        await db.manga.put(
            plain(NEW, {
                sourceId: "other",
                lastReadChapterNumber: 2,
                lastReadChapterId: two.id,
                lastReadChapterUrl: two.url,
                lastReadAt: 100
            })
        )
        await db.chapters.put(two)
        const after = await relinkTo(newSiteChapter(51))
        // The whole read group comes from the old site's copy, with its own time; its link and id stayed behind.
        expect({
            number: after.lastReadChapterNumber,
            at: after.lastReadAt,
            id: after.lastReadChapterId ?? null,
            url: after.lastReadChapterUrl ?? null
        }).toEqual({ number: 50, at: 5000, id: null, url: null })
    })

    it("with no copy at the new id, the read chapter id whose row the relink deletes stays behind", async () => {
        await db.manga.put(
            plain(OLD, {
                lastReadChapterNumber: 12,
                lastReadChapterId: `${OLD}:chapter:12`,
                lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-12`
            })
        )
        await db.chapters.put(chapter(OLD, "demo", 12))
        const after = await relinkTo(newSiteChapter(1))
        expect(after.lastReadChapterNumber).toBe(12)
        expect(after.lastReadChapterId).toBeUndefined()
        expect(await db.chapters.get(`${OLD}:chapter:12`)).toBeUndefined()
    })
})

describe("one title twice in an import file (mergeImportedManga)", () => {
    it("folds the read and latest groups whole", async () => {
        const a = "demo:manga:a"
        const b = "demo:manga:b"
        await library.mergeImportedManga([
            plain(a, {
                lastReadChapterNumber: 5,
                lastReadChapterId: `${a}:chapter:5`,
                lastReadChapterUrl: `${HOST}/series/a/chapter-5`,
                lastReadAt: 500,
                latestChapterNumber: 5,
                latestChapterId: `${a}:chapter:5`
            }),
            plain(b, {
                lastReadChapterNumber: 9,
                lastReadChapterId: `${b}:chapter:9`,
                lastReadChapterUrl: `${HOST}/series/b/chapter-9`,
                lastReadAt: 400,
                latestChapterNumber: 9,
                latestChapterId: `${b}:chapter:9`
            })
        ])
        expect(await db.manga.get(a)).toMatchObject({
            lastReadChapterNumber: 9,
            lastReadChapterId: `${b}:chapter:9`,
            lastReadChapterUrl: `${HOST}/series/b/chapter-9`,
            lastReadAt: 500,
            latestChapterNumber: 9,
            latestChapterId: `${b}:chapter:9`
        })
    })

    it("raising the read number from an import drops the old chapter's link", async () => {
        const ID = `demo:manga:${SLUG}`
        const nine = chapter(ID, "demo", 9)
        await db.chapters.put(nine)
        await db.manga.put(
            plain(ID, {
                lastReadChapterNumber: 9,
                lastReadChapterId: nine.id,
                lastReadChapterUrl: nine.url,
                lastReadAt: 900,
                latestChapterNumber: 9,
                latestChapterId: nine.id
            })
        )
        const candidate = plain(ID, { lastReadChapterNumber: 30, lastReadAt: 3000, updatedAt: 3000 })
        await library.mergeImportedManga([candidate], { mergeMatches: true, raiseProgress: true })
        const after = (await db.manga.get(ID))!
        expect(after.lastReadChapterNumber).toBe(30)
        // What the account is sent for chapter 30.
        expect({ stored: after.lastReadChapterUrl, sent: toSyncItem(after).lastReadChapterUrl }).toEqual({
            stored: undefined,
            sent: null
        })
    })
})

describe("odd chapter numbers", () => {
    const ID = `demo:manga:${SLUG}`

    it("an update check with a NaN sort key keeps the stored number and stores no NaN", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 20, latestChapterId: `${ID}:chapter:20` }))
        const latest = { ...chapter(ID, "demo", 0), id: `${ID}:chapter:nan`, sortKey: Number.NaN }
        await library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: [latest],
            latest,
            previousLatestChapterId: `${ID}:chapter:20`,
            previousLatestChapterNumber: 20
        })
        const after = (await db.manga.get(ID))!
        expect(after.latestChapterNumber).toBe(20)
        expect(after.latestChapterId).toBe(latest.id)
        expect(after.latestResetAt).toBeUndefined()
    })

    it("an update check raises a decimal latest (10 to 10.5) and stamps it new", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 10, latestChapterId: `${ID}:chapter:10` }))
        const latest = chapter(ID, "demo", 10.5)
        const { advanced } = await library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: [latest],
            latest,
            previousLatestChapterId: `${ID}:chapter:10`,
            previousLatestChapterNumber: 10
        })
        const after = (await db.manga.get(ID))!
        expect(advanced).toBe(true)
        expect(after).toMatchObject({ latestChapterNumber: 10.5, latestChapterId: latest.id })
        expect(after.latestChapterAt).toBeTypeOf("number")
    })

    it("chapter 0 as the first latest is stored as 0", async () => {
        await db.manga.put(plain(ID))
        const latest = chapter(ID, "demo", 0)
        await library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: [latest],
            latest,
            previousLatestChapterId: undefined,
            previousLatestChapterNumber: undefined
        })
        expect((await db.manga.get(ID))!).toMatchObject({ latestChapterNumber: 0, latestChapterId: latest.id })
    })

    it("a visited id-sized chapter number does not raise the latest", async () => {
        await db.manga.put(plain(ID, { latestChapterNumber: 20, latestChapterId: `${ID}:chapter:20` }))
        await db.sourceLinks.put(sourceLink(ID, "demo"))
        await chapters.trackExternalChapter({
            url: `${HOST}/series/${SLUG}/chapter-250000`,
            sourceId: "demo",
            mangaInfo: { sourceMangaId: SLUG, mangaUrl: `${HOST}/series/${SLUG}` }
        })
        expect((await db.manga.get(ID))!.latestChapterNumber).toBe(20)
    })

    it("a row cannot be stored holding a read link without a read number", async () => {
        await db.manga.put(
            plain(ID, { lastReadChapterId: "old-id", lastReadChapterUrl: `${HOST}/series/${SLUG}/chapter-9` })
        )
        expect((await db.manga.get(ID))!).not.toHaveProperty("lastReadChapterUrl")
    })
})

describe("what the fixes send to the account", () => {
    const ID = `demo:manga:${SLUG}`

    it("a read after a status was set clears it with the read's stamp, and the clear is sent", async () => {
        const before = plain(ID, { readingStatus: "paused", readingStatusUpdatedAt: 1000 })
        await db.manga.put(before)
        await db.chapters.put(chapter(ID, "demo", 4))
        await progress.saveProgress({
            mangaId: ID,
            chapterId: `${ID}:chapter:4`,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 2000
        })
        const cleared = (await db.manga.get(ID))!
        expect(cleared.readingStatus).toBeUndefined()
        expect(cleared.readingStatusUpdatedAt).toBe(2000)
        expect(buildPatch(toSyncItem(cleared), toSyncItem(before) as never, 9999)).toMatchObject({
            readingStatus: null,
            readingStatusUpdatedAt: 2000
        })
    })

    it("an imported status without a stamp over a stamped clear is still sent, stamped at the push", async () => {
        const local = plain(ID, { readingStatusUpdatedAt: 900 })
        await db.manga.put(local)
        await library.mergeImportedManga([plain(ID, { readingStatus: "dropped", updatedAt: 2000 })], {
            mergeMatches: true
        })
        const after = (await db.manga.get(ID))!
        expect(after).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: 900 })
        expect(buildPatch(toSyncItem(after), toSyncItem(local) as never, 9999)).toMatchObject({
            readingStatus: "dropped",
            readingStatusUpdatedAt: 9999
        })
    })

    it("chapter ids never reach the account, so dropping one on a pull cannot make a push", () => {
        const item = toSyncItem(plain(ID, { lastReadChapterId: "x", latestChapterId: "y" })) as Record<string, unknown>
        expect("lastReadChapterId" in item || "latestChapterId" in item).toBe(false)
    })
})

describe("what an update check announces (applyUpdateCheckResult)", () => {
    const ID = `demo:manga:${SLUG}`
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => chapter(ID, "demo", i + 1))
    const caughtUp = () =>
        plain(ID, {
            latestChapterNumber: 50,
            latestChapterId: `${ID}:chapter:50`,
            lastReadChapterNumber: 50,
            lastReadChapterId: `${ID}:chapter:50`
        })
    const check = (latestN: number, prev: LibraryManga, listed = upTo(latestN)) =>
        library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: listed,
            latest: chapter(ID, "demo", latestN),
            previousLatestChapterId: prev.latestChapterId,
            previousLatestChapterNumber: prev.latestChapterNumber
        })

    it("a new chapter with no row stored before is announced and stamped", async () => {
        const live = caughtUp()
        await db.manga.put(live)
        await db.chapters.bulkPut(upTo(50))
        expect((await check(51, live)).advanced).toBe(true)
        expect((await db.manga.get(ID))?.latestChapterAt).toBeDefined()
    })

    it("a new chapter the library row's Next button cached before the check is still announced", async () => {
        const live = caughtUp()
        await db.manga.put(live)
        await db.chapters.bulkPut(upTo(50))
        vi.mocked(listChaptersForSource).mockResolvedValue(upTo(51) as never)
        const adjacent = (await libraryHandlers["chapter:adjacent"]!(
            { type: "chapter:adjacent", mangaId: ID } as never,
            ctx
        )) as { next: { number: number } | null }
        expect(adjacent.next?.number).toBe(51)
        expect(await db.chapters.get(`${ID}:chapter:51`)).toBeDefined()
        expect((await db.manga.get(ID))?.latestChapterNumber).toBe(50)

        const result = await check(51, live)
        const after = await db.manga.get(ID)
        expect({
            advanced: result.advanced,
            number: after?.latestChapterNumber,
            stamped: after?.latestChapterAt !== undefined
        }).toEqual({
            advanced: true,
            number: 51,
            stamped: true
        })
    })

    it("a removed chapter still lowers a latest that has its own chapter id", async () => {
        const live = plain(ID, { latestChapterNumber: 50, latestChapterId: `${ID}:chapter:50` })
        await db.manga.put(live)
        await db.chapters.bulkPut(upTo(50))
        expect((await check(49, live, upTo(49))).advanced).toBe(false)
        const after = await db.manga.get(ID)
        expect(after?.latestChapterNumber).toBe(49)
        expect(after?.latestResetAt).toBeDefined()
    })

    it("a page-observed list announces its own advance, so the later check loses nothing", async () => {
        const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")
        await db.manga.put(caughtUp())
        await db.chapters.bulkPut(upTo(50))
        expect((await recordObservedChapters({ mangaId: ID, chapters: upTo(51) })).advanced).toBe(true)
        const after = await db.manga.get(ID)
        expect(after?.latestChapterNumber).toBe(51)
        expect(after?.latestChapterAt).toBeDefined()
        expect((await check(51, after!)).advanced).toBe(false)
    })

    it("a chapter removed and then put back at the same id is not announced a second time", async () => {
        const unread = plain(ID, { latestChapterNumber: 50, latestChapterId: `${ID}:chapter:50` })
        await db.manga.put(unread)
        await db.chapters.bulkPut(upTo(50))
        expect((await check(49, unread)).advanced).toBe(false)
        expect((await check(50, (await db.manga.get(ID))!)).advanced).toBe(false)
        expect((await check(51, (await db.manga.get(ID))!)).advanced).toBe(true)
    })

    it("a blanked latest is not announced again from the chapters already listed", async () => {
        await db.manga.put(caughtUp())
        await db.chapters.bulkPut(upTo(50))
        const blank = { type: "library:numbers", mangaId: ID, latestChapterNumber: null }
        await libraryHandlers["library:numbers"]!(blank as never, ctx)
        expect((await check(50, (await db.manga.get(ID))!)).advanced).toBe(false)
        expect((await check(51, (await db.manga.get(ID))!)).advanced).toBe(true)
    })

    // 0.35.3 wrote these without a record of the chapter that was there. Better told twice than never.
    it.each([
        ["taken back to 49", { latestChapterNumber: 49, latestChapterId: `${ID}:chapter:49`, latestResetAt: 10 }],
        ["emptied", { latestResetAt: 10 }]
    ])("a latest of 0.35.3 %s is announced once more when the list still has chapter 50", async (_, latest) => {
        await db.manga.put(plain(ID, latest))
        await db.chapters.bulkPut(upTo(50))
        expect((await check(50, plain(ID, latest))).advanced).toBe(true)
        expect((await check(50, (await db.manga.get(ID))!)).advanced).toBe(false)
    })
})

// origin/main's applyUpdateCheckResult, copied verbatim as the oracle: the titles repository must not change what
// an update check writes or announces.
async function mainApplyUpdateCheckResult(input: {
    mangaId: string
    listedFrom?: Pick<SourceLinkRecord, "sourceId" | "sourceMangaId" | "url">
    chapters: ChapterRecord[]
    latest: ChapterRecord | undefined
    previousLatestChapterId: string | undefined
    previousLatestChapterNumber: number | undefined
    purgeStaleMangahub?: (freshChapterIds: Set<string>) => Promise<void>
    profileListed?: boolean
}): Promise<{ advanced: boolean; stoppedShort: boolean; superseded: boolean }> {
    let advanced = false
    let stoppedShort = false
    let superseded = false
    await db.transaction("rw", [db.chapters, db.manga, db.sourceLinks, db.progress, db.historyEvents], async () => {
        // If the user removed (or merged away) this title during the multi-hundred-ms
        // chapter-list fetch, its chapter rows were deleted with it - writing the freshly
        // fetched chapters back would leave orphan rows with no parent manga. Gate on the
        // manga still existing, same as repairMangahubChapters.
        const current = await db.manga.get(input.mangaId)
        if (current === undefined) return
        if (input.listedFrom) {
            const link = await db.sourceLinks.get(input.mangaId)
            if (
                link?.sourceId !== input.listedFrom.sourceId ||
                link.url !== input.listedFrom.url ||
                (link.sourceMangaId ?? "") !== (input.listedFrom.sourceMangaId ?? "")
            ) {
                superseded = true
                return
            }
        }
        const stored = input.profileListed ? await db.chapters.where("mangaId").equals(input.mangaId).toArray() : []
        await db.chapters.bulkPut(input.chapters)
        if (input.purgeStaleMangahub) {
            await input.purgeStaleMangahub(new Set(input.chapters.map(c => c.id)))
        }
        if (input.profileListed) await chapters.foldVisitRows(current, stored, input.chapters)
        const latest = input.latest
        const previousNumber = input.profileListed ? current.latestChapterNumber : input.previousLatestChapterNumber
        const previousId = input.profileListed ? current.latestChapterId : input.previousLatestChapterId
        stoppedShort =
            input.profileListed === true &&
            latest !== undefined &&
            previousNumber !== undefined &&
            latest.sortKey < previousNumber
        if (latest && latest.id !== previousId && !stoppedShort) {
            const baseline =
                input.profileListed === true &&
                (current.listBaselinePending === true || (previousNumber === undefined && previousId === undefined))
            advanced = !baseline && (!Number.isFinite(latest.sortKey) || latest.sortKey > (previousNumber ?? -1))
            await db.manga.update(input.mangaId, {
                latestChapterId: latest.id,
                sourceUrl: latest.url,
                ...(Number.isFinite(latest.sortKey) ? { latestChapterNumber: latest.sortKey } : {}),
                // The source itself now lists a lower latest (a re-slug or a removed chapter), so sync may lower it.
                ...(previousNumber !== undefined && Number.isFinite(latest.sortKey) && latest.sortKey < previousNumber
                    ? { latestResetAt: Date.now() }
                    : {}),
                // Stamp the new-chapter time only on a genuine advance, not on a re-slug
                // (id change with a same-or-lower number), so "recently updated" reflects
                // real releases.
                ...(advanced ? { latestChapterAt: Date.now() } : {}),
                updatedAt: Date.now()
            })
        }
        if (current.listBaselinePending && input.chapters.length > 0) {
            await db.manga.update(input.mangaId, {
                listBaselinePending: undefined
            } as unknown as Partial<LibraryManga>)
        }
    })
    return { advanced, stoppedShort, superseded }
}

// But for `latestWas`, which main does not have, and for a latest that moved while the check ran: main compared the list
// of an adapter with the latest from before, and so told again of a chapter that a visit or a page had moved it to. Its
// code gets the latest as it is by now here, except for a list that still ends where it did before. A list that ends
// below the chapter the latest was moved to meanwhile is an older one, and stores its chapters only.
describe("an update check writes and announces exactly what main's did (applyUpdateCheckResult oracle)", () => {
    const ID = `demo:manga:${SLUG}`
    const at = (n: number, sortKey = n): ChapterRecord => ({ ...chapter(ID, "demo", n), sortKey })
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => at(from + i))
    const unnumbered = at(900, Number.POSITIVE_INFINITY)

    const storedLatests: Row[] = [
        {},
        { latestChapterNumber: 10, latestChapterId: at(10).id },
        { latestChapterNumber: 20, latestChapterId: at(20).id, latestChapterAt: 500 },
        { latestChapterNumber: 20 },
        { latestChapterId: unnumbered.id },
        { latestChapterNumber: 20, latestChapterId: at(20).id, latestResetAt: 300 }
    ]
    const lists: ChapterRecord[][] = [
        [],
        range(1, 10),
        range(1, 20),
        range(1, 25),
        [...range(1, 20), unnumbered],
        range(1, 15)
    ]
    const storedRows: ChapterRecord[][] = [[], range(1, 10), range(1, 25)]

    type Outcome = { result: unknown; manga: unknown; chapters: unknown }

    async function run(
        apply: typeof library.applyUpdateCheckResult,
        stored: Row,
        listed: ChapterRecord[],
        rows: ChapterRecord[],
        profileListed: boolean,
        baseline: boolean,
        snapshot: Row
    ): Promise<Outcome> {
        await Promise.all([db.manga.clear(), db.chapters.clear()])
        await db.manga.put(plain(ID, { ...stored, ...(baseline ? { listBaselinePending: true } : {}) }))
        await db.chapters.bulkPut(rows)
        const latest = listed.reduce<ChapterRecord | undefined>(
            (best, c) => (best === undefined || c.sortKey >= best.sortKey ? c : best),
            undefined
        )
        const isMain = apply === mainApplyUpdateCheckResult
        const { latestChapterId: id, latestChapterNumber: number = -1 } = stored
        const isOlder = !profileListed && id && id !== snapshot.latestChapterId && latest && latest.sortKey < number
        const before = !isMain || latest?.id === snapshot.latestChapterId
        const previous = before ? snapshot : stored
        const result = await apply({
            mangaId: ID,
            chapters: listed,
            latest: isMain && isOlder ? undefined : latest,
            previousLatestChapterId: previous.latestChapterId,
            previousLatestChapterNumber: previous.latestChapterNumber,
            ...(profileListed ? { profileListed: true } : {})
        })
        const chapters = (await db.chapters.toArray()).sort((a, b) => a.id.localeCompare(b.id))
        return { result, manga: without((await db.manga.get(ID))!, "latestWas"), chapters }
    }

    it("matches main for every stored latest, list, stored rows, list kind, baseline and stale snapshot", async () => {
        const now = vi.spyOn(Date, "now").mockReturnValue(7_000)
        const mismatches: string[] = []
        let cases = 0
        try {
            for (const [s, stored] of storedLatests.entries())
                for (const [l, listed] of lists.entries())
                    for (const [r, rows] of storedRows.entries())
                        for (const profileListed of [false, true])
                            // Main took no first list of a site with an adapter for a baseline (see
                            // latest-chapter-told.test.ts).
                            for (const baseline of profileListed ? [false, true] : [false])
                                for (const snapshot of [stored, storedLatests[1]!]) {
                                    cases++
                                    const ours = await run(
                                        library.applyUpdateCheckResult,
                                        stored,
                                        listed,
                                        rows,
                                        profileListed,
                                        baseline,
                                        snapshot
                                    )
                                    const theirs = await run(
                                        mainApplyUpdateCheckResult,
                                        stored,
                                        listed,
                                        rows,
                                        profileListed,
                                        baseline,
                                        snapshot
                                    )
                                    if (JSON.stringify(ours) !== JSON.stringify(theirs)) {
                                        mismatches.push(
                                            `stored ${s} list ${l} rows ${r} profile ${profileListed} baseline ${baseline} snapshot ${snapshot === stored ? "fresh" : "stale"}`
                                        )
                                    }
                                }
        } finally {
            now.mockRestore()
        }
        expect(cases).toBe(648)
        expect(mismatches.slice(0, 10).join("\n")).toBe("")
    }, 120_000)
})

describe("an update check against the run's snapshot and earlier writes", () => {
    const ID = `demo:manga:${SLUG}`
    const at = (n: number, sortKey = n): ChapterRecord => ({ ...chapter(ID, "demo", n), sortKey })
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => at(i + 1))
    const caughtUp = () =>
        plain(ID, {
            latestChapterNumber: 50,
            latestChapterId: at(50).id,
            lastReadChapterNumber: 50,
            lastReadChapterId: at(50).id
        })
    // The scheduled or manual run passes the row it read at the start of the run, not the row as it is now.
    const checkWithSnapshot = (
        snapshot: LibraryManga,
        listed: ChapterRecord[],
        latest: ChapterRecord,
        profile = false
    ) =>
        library.applyUpdateCheckResult({
            mangaId: ID,
            chapters: listed,
            latest,
            previousLatestChapterId: snapshot.latestChapterId,
            previousLatestChapterNumber: snapshot.latestChapterNumber,
            ...(profile ? { profileListed: true } : {})
        })
    const visit = (visited: ChapterRecord) =>
        chapters.saveResolvedChapter({ manga: capturedManga(ID), chapter: visited, sourceLink: sourceLink(ID, "demo") })

    it("a chapter a page-observed list already announced is not announced again by a run that started before it", async () => {
        const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")
        const snapshot = caughtUp()
        await db.manga.put(snapshot)
        await db.chapters.bulkPut(upTo(50))
        expect((await recordObservedChapters({ mangaId: ID, chapters: upTo(51) })).advanced).toBe(true)
        expect((await checkWithSnapshot(snapshot, upTo(51), at(51))).advanced).toBe(false)
    })

    it("visiting an older chapter of a title with no numbered chapters does not make the next check announce the unchanged latest", async () => {
        const X = at(900, Number.POSITIVE_INFINITY)
        const Y = { ...at(800, Number.POSITIVE_INFINITY), title: "Prologue" }
        await db.manga.put(plain(ID, { latestChapterId: X.id }))
        await db.chapters.bulkPut([X, Y])
        await db.sourceLinks.put(sourceLink(ID, "demo"))
        await visit(Y)
        const afterVisit = (await db.manga.get(ID))!
        expect(afterVisit.latestChapterId).toBe(Y.id)
        expect((await checkWithSnapshot(afterVisit, [X, Y], X)).advanced).toBe(false)
    })

    it("a new chapter first reached by visiting it is stamped as new, and not announced by the check", async () => {
        await db.manga.put(caughtUp())
        await db.chapters.bulkPut(upTo(50))
        await db.sourceLinks.put(sourceLink(ID, "demo"))
        await visit(at(51))
        const afterVisit = (await db.manga.get(ID))!
        expect(afterVisit.latestChapterNumber).toBe(51)
        expect((await checkWithSnapshot(afterVisit, upTo(51), at(51))).advanced).toBe(false)
        expect((await db.manga.get(ID))?.latestChapterAt).toBeDefined()
    })

    // Each kind of read that finds a new chapter, on a title whose list is known and on one still waiting for its first.
    const list = (to: number) => ({ counted: upTo(to), reading: { mangaId: ID, held: false, from: undefined } })
    const seen = async (to: number) =>
        (await import("../../features/on-page/observed-chapter-list")).recordObservedChapters({
            mangaId: ID,
            chapters: upTo(to)
        })
    it.each<[string, () => Promise<unknown>]>([
        ["a visit to it", () => visit(at(51))],
        ["a visit whose list has it", () => chapters.putChapters(upTo(51), list(51))],
        ["a list a page showed", () => seen(51)],
        ["a check", async () => checkWithSnapshot((await db.manga.get(ID))!, upTo(51), at(51))]
    ])("a new chapter found by %s is stamped with the time, and no later read stamps it again", async (_, find) => {
        await db.manga.put(caughtUp())
        await db.chapters.bulkPut(upTo(50))
        await db.sourceLinks.put(sourceLink(ID, "demo"))
        await find()
        const found = (await db.manga.get(ID))!
        expect(found).toMatchObject({ latestChapterNumber: 51, latestChapterAt: expect.any(Number) })
        await db.manga.update(ID, { latestChapterAt: 7 })
        await visit(at(51))
        await chapters.putChapters(upTo(51), list(51))
        await seen(51)
        expect((await checkWithSnapshot((await db.manga.get(ID))!, upTo(51), at(51))).advanced).toBe(false)
        expect((await db.manga.get(ID))?.latestChapterAt).toBe(7)
    })

    it("a first list, and a visit before it, stamp nothing", async () => {
        await db.manga.put({ ...caughtUp(), listBaselinePending: true })
        await visit(at(51))
        await chapters.putChapters(upTo(52), list(52))
        const latest = (await db.manga.get(ID))!
        expect(latest.latestChapterNumber).toBe(52)
        expect(latest.latestChapterAt).toBeUndefined()
    })

    // What a check says of its list, against the latest known and the chapter the title was read to.
    const KNOWN = [undefined, 10, 20]
    const ENDS = [3, 11, 13, 30]
    it.each(
        KNOWN.flatMap(latest =>
            [undefined, 5, 12, 25].flatMap(read =>
                ENDS.flatMap(end => [true, false].map(profile => ({ latest, read, typed: undefined, end, profile })))
            )
        ).concat(
            ENDS.map(end => ({ latest: 10, read: undefined, typed: 45, end, profile: true })) as never,
            // Further than a visit may raise the latest: it can be a number the page was misread by.
            ENDS.map(end => ({ latest: 10, read: 110, typed: undefined, end, profile: true })) as never
        )
    )(
        "latest $latest, read $read, number typed $typed, a list to $end (of an added site: $profile)",
        async ({ latest, read, typed, end, profile }) => {
            if (read !== undefined) await db.chapters.put(at(read))
            await db.manga.put(
                plain(ID, {
                    ...(latest === undefined ? {} : { latestChapterNumber: latest, latestChapterId: at(latest).id }),
                    ...(typed === undefined ? {} : { lastReadChapterNumber: typed }),
                    ...(read === undefined ? {} : { lastReadChapterNumber: read, lastReadChapterId: at(read).id })
                })
            )
            const result = await checkWithSnapshot((await db.manga.get(ID))!, upTo(end), at(end), profile)
            const known = Math.max(latest ?? 0, read ?? 0)
            const isFirst = profile && latest === undefined
            expect(result).toMatchObject({ advanced: !isFirst && end > known, stoppedShort: profile && end < known })
            const now = (await db.manga.get(ID))!
            const kept = latest !== undefined && known - latest > 50 ? latest : known
            expect(now.latestChapterNumber).toBe(profile ? Math.max(kept, end) : end)
            expect(now.lastReadChapterNumber).toBe(read ?? typed)
            // The next chapter after both is news, whatever the list said before.
            const next = Math.max(known, end) + 1
            expect((await checkWithSnapshot(now, upTo(next), at(next), profile)).advanced).toBe(true)
        }
    )

    it("a profile-listed check reads the latest inside its transaction, so the observed path's announce is not repeated", async () => {
        const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")
        const snapshot = caughtUp()
        await db.manga.put(snapshot)
        await db.chapters.bulkPut(upTo(50))
        expect((await recordObservedChapters({ mangaId: ID, chapters: upTo(51) })).advanced).toBe(true)
        expect((await checkWithSnapshot(snapshot, upTo(51), at(51), true)).advanced).toBe(false)
    })

    it("two checks in a row announce a new chapter once", async () => {
        const live = caughtUp()
        await db.manga.put(live)
        await db.chapters.bulkPut(upTo(50))
        expect((await checkWithSnapshot(live, upTo(51), at(51))).advanced).toBe(true)
        expect((await checkWithSnapshot((await db.manga.get(ID))!, upTo(51), at(51))).advanced).toBe(false)
    })

    it("a check with a fresh row after the Next button cached the row announces it exactly once", async () => {
        const live = caughtUp()
        await db.manga.put(live)
        await db.chapters.bulkPut(upTo(51))
        expect((await checkWithSnapshot(live, upTo(51), at(51))).advanced).toBe(true)
        expect((await db.manga.get(ID))?.latestChapterAt).toBeDefined()
        expect((await checkWithSnapshot((await db.manga.get(ID))!, upTo(51), at(51))).advanced).toBe(false)
    })
})

describe("the latest group in a merge follows sync's rule (applyLatestRule)", () => {
    const ID = `demo:manga:${SLUG}`
    const OTHER = `demo:manga:${SLUG}-copy`

    it("rating the other copy after the reset does not bring back its old latest in a dedupe merge", async () => {
        const primary = plain(ID, {
            latestChapterNumber: 40,
            latestChapterId: `${ID}:chapter:40`,
            latestResetAt: 2000,
            updatedAt: 2000
        })
        const other = plain(OTHER, { latestChapterNumber: 50, latestChapterId: `${OTHER}:chapter:50`, updatedAt: 1000 })
        await db.manga.bulkPut([primary, other])
        await libraryHandlers["library:rate"]!({ type: "library:rate", mangaId: OTHER, rating: 4 } as never, ctx)
        const rated = (await db.manga.get(OTHER))!
        expect(rated.updatedAt).toBeGreaterThan(2000)
        const sync = mergePulled(
            { latestChapterNumber: 40, latestResetAt: 2000 },
            undefined,
            { latestChapterNumber: 50, clientUpdatedAt: rated.updatedAt },
            2000
        )
        expect(sync.kept).toContain("latestChapterNumber")
        expect((await library.mergeMangaRecords(ID, [OTHER])).latestChapterNumber).toBe(40)
    })

    it("a capture since the reset merges the same way whether or not the copy has an older detection time", () => {
        const primary = plain(ID, {
            latestChapterNumber: 40,
            latestChapterId: `${ID}:chapter:40`,
            latestResetAt: 2000,
            updatedAt: 2000
        })
        const capture = {
            manga: { ...capturedManga(OTHER), updatedAt: 3000 },
            chapter: chapter(OTHER, "demo", 55),
            sourceLink: sourceLink(OTHER, "demo")
        }
        const noClock = captureTitle(
            plain(OTHER, { latestChapterNumber: 50, latestChapterId: `${OTHER}:chapter:50`, updatedAt: 1000 }),
            capture
        )
        const withClock = captureTitle(
            plain(OTHER, {
                latestChapterNumber: 50,
                latestChapterId: `${OTHER}:chapter:50`,
                latestChapterAt: 1000,
                updatedAt: 1000
            }),
            capture
        )
        expect([noClock.latestChapterNumber, withClock.latestChapterNumber]).toEqual([55, 55])
        // Sync keeps the newer reset whole, so both merges keep 40.
        expect({
            noClock: mergeTitleRows(primary, noClock, { sameSource: true }).latestChapterNumber,
            withClock: mergeTitleRows(primary, withClock, { sameSource: true }).latestChapterNumber
        }).toEqual({ noClock: 40, withClock: 40 })
    })

    it("a newer reset wins in either order, and equal reset stamps compare by number", () => {
        const lowered = plain(ID, { latestChapterNumber: 40, latestResetAt: 2000, updatedAt: 2000 })
        const older = plain(OTHER, { latestChapterNumber: 50, updatedAt: 2000, latestResetAt: 1000 })
        expect(mergeTitleRows(lowered, older, { sameSource: true }).latestChapterNumber).toBe(40)
        expect(mergeTitleRows(older, lowered, { sameSource: true }).latestChapterNumber).toBe(40)
        const sameStamp = plain(OTHER, { latestChapterNumber: 50, latestResetAt: 2000, updatedAt: 500 })
        expect(mergeTitleRows(lowered, sameStamp, { sameSource: true }).latestChapterNumber).toBe(50)
    })
})

type Latest = { latestChapterNumber?: number | null; latestResetAt?: number | null }

// Which side sync's latest rule picks, read off mergePulled: once with the local value as the shadow and once
// with the remote as the shadow. Where the rule acts both runs agree; where it is neutral they differ.
function ruleSideViaPull(local: Latest, remote: Latest): "local" | "remote" | undefined {
    const side = (shadow: Latest) => {
        const { changes, kept } = mergePulled(local as never, shadow as never, remote as never, 0)
        if ("latestChapterNumber" in changes) return "remote"
        return kept.includes("latestChapterNumber") ? "local" : undefined
    }
    const a = side(local)
    const b = side(remote)
    return a === b ? a : undefined
}

const laterOf = (a: number | undefined, b: number | undefined) =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b)

describe("the merge's latest rule is sync's own", () => {
    it("latestRuleSide agrees with sync on every pair of numbers and stamps, including null, NaN and Infinity", () => {
        const numbers = [undefined, null, 0, 5, 10, Number.NaN, Number.POSITIVE_INFINITY]
        const stamps = [undefined, null, 0, 100, 200, Number.NaN, Number.POSITIVE_INFINITY, -5]
        const values = (n: number | null | undefined, s: number | null | undefined): Latest => ({
            ...(n !== undefined ? { latestChapterNumber: n } : {}),
            ...(s !== undefined ? { latestResetAt: s } : {})
        })
        const mismatches: string[] = []
        let cases = 0
        for (const ln of numbers)
            for (const ls of stamps)
                for (const rn of numbers)
                    for (const rs of stamps) {
                        cases++
                        const ours = latestRuleSide(values(ln, ls), values(rn, rs))
                        const theirs = ruleSideViaPull(values(ln, ls), values(rn, rs))
                        if (ours !== theirs) mismatches.push(`${ln}/${ls} vs ${rn}/${rs}: ${ours} != ${theirs}`)
                    }
        expect(cases).toBe(3136)
        expect(mismatches.slice(0, 10)).toEqual([])
    })

    it("takes the arguments as local then remote", () => {
        expect(latestRuleSide({ latestChapterNumber: 50 }, { latestChapterNumber: 10, latestResetAt: 9 })).toBe(
            "remote"
        )
        expect(latestRuleSide({ latestChapterNumber: 10, latestResetAt: 9 }, { latestChapterNumber: 50 })).toBe("local")
        expect(latestRuleSide({ latestChapterNumber: 10 }, { latestChapterNumber: 10 })).toBeUndefined()
    })

    it("within one source keeps the latest group whole and gives sync's answer, on every pair of groups", () => {
        type Group = Row
        const groups = (tag: string): Group[] => {
            const out: Group[] = []
            for (const n of [undefined, 10, 20])
                for (const hasId of [false, true])
                    for (const c of [undefined, 100, 300])
                        for (const s of [undefined, 50, 200])
                            out.push({
                                ...(n !== undefined ? { latestChapterNumber: n } : {}),
                                ...(hasId ? { latestChapterId: `${tag}:${n ?? "x"}` } : {}),
                                ...(c !== undefined ? { latestChapterAt: c } : {}),
                                ...(s !== undefined ? { latestResetAt: s } : {})
                            })
            return out
        }
        const problems: string[] = []
        let cases = 0
        for (const pg of groups("p"))
            for (const og of groups("o")) {
                cases++
                const primary = plain("p", pg)
                const other = plain("o", og)
                const merged = mergeTitleRows(primary, other, { sameSource: true })
                const side = latestRuleSide(primary, other)
                const holds = (g: Group) => g.latestChapterNumber !== undefined || g.latestChapterId !== undefined
                const winner = side === "remote" ? og : side === "local" ? pg : holds(pg) ? pg : og
                const label = JSON.stringify([pg, og])
                if (merged.latestChapterNumber !== winner.latestChapterNumber) problems.push(`number ${label}`)
                const stampsDiffer = (pg.latestResetAt ?? 0) !== (og.latestResetAt ?? 0)
                const tie = winner === pg && pg.latestChapterNumber !== undefined && !stampsDiffer
                const expectedId =
                    tie && pg.latestChapterNumber === og.latestChapterNumber
                        ? (pg.latestChapterId ?? og.latestChapterId)
                        : winner.latestChapterId
                if (merged.latestChapterId !== expectedId) problems.push(`id ${label}`)
                const expectedClock = stampsDiffer
                    ? winner.latestChapterAt
                    : laterOf(pg.latestChapterAt, og.latestChapterAt)
                if (merged.latestChapterAt !== expectedClock) problems.push(`clock ${label}`)
                if (merged.latestResetAt !== laterOf(pg.latestResetAt, og.latestResetAt))
                    problems.push(`stamp ${label}`)
            }
        expect(cases).toBe(54 * 54)
        expect(problems.slice(0, 10)).toEqual([])
    })

    it("a same-source merge pushed to the account settles (nothing to push on the next sync)", () => {
        // The account holds the primary's row and applies sync's latest rule to the patch; a patch without a
        // stamp counts as carrying the account's own.
        const loops: string[] = []
        const sides = [undefined, 10, 20].flatMap(n => [undefined, 50, 200].map(s => [n, s] as const))
        for (const [pn, ps] of sides)
            for (const [on, os] of sides) {
                const primary = plain("p", {
                    ...(pn !== undefined ? { latestChapterNumber: pn } : {}),
                    ...(ps !== undefined ? { latestResetAt: ps } : {})
                })
                const other = plain("o", {
                    ...(on !== undefined ? { latestChapterNumber: on } : {}),
                    ...(os !== undefined ? { latestResetAt: os } : {})
                })
                const merged = mergeTitleRows(primary, other, { sameSource: true })
                const account = toSyncItem(primary)
                const patch = buildPatch(toSyncItem(merged), account, 10_000)
                let server = { ...account }
                if (patch && "latestChapterNumber" in patch) {
                    const incoming = {
                        latestChapterNumber: patch.latestChapterNumber,
                        latestResetAt: patch.latestResetAt ?? account.latestResetAt
                    }
                    if (latestRuleSide(account, incoming) === "remote") {
                        server = {
                            ...server,
                            latestChapterNumber: incoming.latestChapterNumber ?? null,
                            latestResetAt: Math.max(account.latestResetAt ?? 0, incoming.latestResetAt ?? 0)
                        }
                    }
                }
                const next = buildPatch(toSyncItem(merged), server, 20_000)
                if (next && "latestChapterNumber" in next) loops.push(JSON.stringify([pn, ps, on, os]))
            }
        expect(loops).toEqual([])
    })

    it("only a stamp the rule counts takes the group whole: corrupt stamps leave the tie fill and later clock", () => {
        for (const [a, b] of [
            [Number.NaN, Number.NaN],
            [-5, undefined],
            [300, 300],
            [0, undefined],
            [null, undefined]
        ] as const) {
            const primary = plain("p", { latestChapterNumber: 10, latestChapterAt: 100, latestResetAt: a as never })
            const other = plain("o", {
                latestChapterNumber: 10,
                latestChapterId: "o:10",
                latestChapterAt: 200,
                latestResetAt: b as never
            })
            expect(latestRuleSide(primary, other)).toBeUndefined()
            const merged = mergeTitleRows(primary, other, { sameSource: true })
            expect([a, b, merged.latestChapterId, merged.latestChapterAt]).toEqual([a, b, "o:10", 200])
        }
    })
})

describe("a reset stamp stays with the position it lowered", () => {
    const siteA = (id: string, extra: Row = {}) => plain(id, { sourceId: "site-a", ...extra })
    const siteB = (id: string, extra: Row = {}) => plain(id, { sourceId: "site-b", ...extra })

    it("a cross-source merge keeps the primary's latest without the other site's newer latest reset", () => {
        const primary = siteA("p", { latestChapterNumber: 50, latestChapterId: "a:50" })
        // Site B lowered its own latest on purpose at 9000: its numbering, its list.
        const other = siteB("o", { latestChapterNumber: 5, latestChapterId: "b:5", latestResetAt: 9_000 })
        const merged = mergeTitleRows(primary, other, { sameSource: false })
        expect([merged.latestChapterNumber, merged.latestResetAt]).toEqual([50, undefined])
    })

    it("after that merge, a later same-source copy with a newer chapter is not held back by site B's stamp", () => {
        const primary = siteA("p", { latestChapterNumber: 50, latestChapterId: "a:50" })
        const other = siteB("o", { latestChapterNumber: 5, latestResetAt: 9_000 })
        const merged = mergeTitleRows(primary, other, { sameSource: false })
        const later = siteA("l", { latestChapterNumber: 60, latestChapterId: "a:60", latestChapterAt: 10_000 })
        expect(mergeTitleRows(merged, later, { sameSource: true }).latestChapterNumber).toBe(60)
    })

    it("a merged duplicate takes the account's newer chapter on the next sync and does not lower it on a push", async () => {
        await db.manga.bulkPut([
            siteA("p", { latestChapterNumber: 50, latestChapterId: "a:50" }),
            siteB("o", { latestChapterNumber: 5, latestResetAt: 9_000 })
        ])
        const merged = await library.mergeMangaRecords("p", ["o"])
        // The account held the primary as it was; another device's update check has since raised it to 51.
        const shadow = toSyncItem(siteA("p", { latestChapterNumber: 50 }))
        const remote = { ...shadow, latestChapterNumber: 51, clientUpdatedAt: 20_000 }
        const pull = mergePulled(toSyncItem(merged), shadow, remote, merged.updatedAt)
        expect(pull.changes.latestChapterNumber).toBe(51)
        const patch = buildPatch(toSyncItem(merged), remote, 30_000)
        expect(patch?.latestResetAt).toBeUndefined()
    })

    it("a merged duplicate pushed against the account's 51 sends no reset stamp", async () => {
        await db.manga.bulkPut([
            siteA("p", { latestChapterNumber: 50, latestChapterId: "a:50" }),
            siteB("o", { latestChapterNumber: 5, latestResetAt: 9_000 })
        ])
        const merged = await library.mergeMangaRecords("p", ["o"])
        const accountNow = { ...toSyncItem(siteA("p", { latestChapterNumber: 51 })), clientUpdatedAt: 20_000 }
        const patch = buildPatch(toSyncItem(merged), accountNow, 30_000)
        expect([patch?.latestChapterNumber, patch?.latestResetAt]).toEqual([50, undefined])
    })

    it("a relink merge keeps the new id's latest without the old site's newer latest reset", () => {
        const moving = siteA("old", { latestResetAt: 9_000, lastReadChapterNumber: 3, lastReadAt: 100 })
        const atNewId = siteB("new", { latestChapterNumber: 30, latestChapterId: "b:30" })
        const merged = mergeRelinkedTitle(moving, atNewId)
        expect([merged.latestChapterNumber, merged.latestChapterId, merged.latestResetAt]).toEqual([
            30,
            "b:30",
            undefined
        ])
    })

    it("across sources the read reset comes from the copy whose read position is kept", () => {
        // Site B's read was put back at 5000; site A's read of 50 came later, so site A's position stays.
        const primary = siteA("p", { lastReadChapterNumber: 50, lastReadAt: 6_000 })
        const other = siteB("o", { lastReadChapterNumber: 5, lastReadAt: 5_000, progressResetAt: 5_000 })
        const kept = mergeTitleRows(primary, other, { sameSource: false })
        expect([kept.lastReadChapterNumber, kept.progressResetAt]).toEqual([50, undefined])
        // A read made before the other copy's reset is undone by it: that copy's position and stamp come whole.
        const undone = mergeTitleRows(siteA("p", { lastReadChapterNumber: 50, lastReadAt: 4_000 }), other, {
            sameSource: false
        })
        expect([undone.lastReadChapterNumber, undone.progressResetAt]).toEqual([5, 5_000])
    })

    it("within one source the later read reset is kept with the further read", () => {
        const primary = plain("p", { lastReadChapterNumber: 50, lastReadAt: 6_000 })
        const other = plain("o", { lastReadChapterNumber: 5, lastReadAt: 5_000, progressResetAt: 5_000 })
        const merged = mergeTitleRows(primary, other, { sameSource: true })
        expect([merged.lastReadChapterNumber, merged.progressResetAt]).toEqual([50, 5_000])
    })
})
