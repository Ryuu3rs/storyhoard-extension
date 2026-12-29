import "fake-indexeddb/auto"
import Dexie, { type EntityTable } from "dexie"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { db, type BackupSummary, type LibraryBackup } from "../db/database"
import { createBackup, listBackups, restoreBackup } from "./backups"
import { saveResolvedChapter } from "./chapters"
import { saveProgress } from "./progress"
import { putArchProfile } from "./sources"

// Counts every request on the backups table that hands back row values (an envelope) instead of keys.
const envelopeReads = { watching: false, count: 0 }

beforeAll(async () => {
    db.close()
    db.use({
        stack: "dbcore",
        name: "backup-envelope-reads",
        create: down => ({
            ...down,
            table(name) {
                const table = down.table(name)
                if (name !== "backups") return table
                const note = (values: boolean) => {
                    if (envelopeReads.watching && values) envelopeReads.count += 1
                }
                return {
                    ...table,
                    get: req => (note(true), table.get(req)),
                    getMany: req => (note(true), table.getMany(req)),
                    query: req => (note(req.values !== false), table.query(req)),
                    openCursor: req => (note(req.values !== false), table.openCursor(req))
                }
            }
        })
    })
    await db.open()
})

const REASONS: LibraryBackup["reason"][] = [
    "pre-import",
    "pre-sync-pull",
    "pre-sync-delete",
    "pre-clear",
    "pre-cleanup",
    "pre-merge",
    "pre-source-change",
    "pre-update",
    "auto"
]

function rng(seed: number): () => number {
    let state = seed >>> 0
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state / 2 ** 32
    }
}

type Row = { id: number; createdAt: number; reason: LibraryBackup["reason"] }

// Ids out of step with createdAt and many equal createdAt values, so both the order and its ties matter.
function randomRows(random: () => number, firstId: number): Row[] {
    const count = Math.floor(random() * 40)
    const rows: Row[] = []
    let id = firstId
    for (let i = 0; i < count; i++) {
        id += 1 + Math.floor(random() * 3)
        rows.push({
            id,
            createdAt: 1_000 + Math.floor(random() * 25) * 1_000,
            reason: random() < 0.45 ? "auto" : REASONS[Math.floor(random() * (REASONS.length - 1))]!
        })
    }
    return rows
}

const stubEnvelope = { marker: "envelope" } as unknown as LibraryBackup["envelope"]

// The retention rule worked out from whole rows, newest by id, run on its own database.
class ReferenceDb extends Dexie {
    backups!: EntityTable<LibraryBackup, "id">
    constructor() {
        super("backup-retention-reference")
        this.version(1).stores({ backups: "++id, createdAt, reason" })
    }
}
const reference = new ReferenceDb()
const AUTO_MAX = 7
const SAFETY_MAX = 5

async function referenceCreateBackup(reason: LibraryBackup["reason"], now: number): Promise<number> {
    const id = await reference.backups.add({ createdAt: now, reason, envelope: stubEnvelope })
    const all = await reference.backups.reverse().toArray()
    const autos = all.filter(b => b.reason === "auto")
    const safety = all.filter(b => b.reason !== "auto")
    const stale = [...autos.slice(AUTO_MAX), ...safety.slice(SAFETY_MAX)]
    if (stale.length > 0) {
        await reference.backups.bulkDelete(stale.map(b => b.id!))
    }
    return id!
}

async function referenceListBackups(): Promise<BackupSummary[]> {
    const all = (await db.backups.orderBy("createdAt").toArray()).sort((a, b) => b.id! - a.id!)
    return all.map(b => ({ id: b.id!, createdAt: b.createdAt, reason: b.reason }))
}

const remainingIds = async (table: EntityTable<LibraryBackup, "id">) =>
    (await table.toCollection().primaryKeys()).sort()

beforeEach(async () => {
    await db.backups.clear()
    await reference.backups.clear()
    envelopeReads.watching = false
    envelopeReads.count = 0
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("backup retention reads keys only", () => {
    it("keeps exactly the backups the envelope-reading prune kept, over many mixed libraries", async () => {
        const random = rng(20261210)
        let nextId = 0
        let deletedSomewhere = 0
        for (let trial = 0; trial < 120; trial++) {
            const rows = randomRows(random, nextId)
            nextId = (rows.at(-1)?.id ?? nextId) + 1
            await db.backups.clear()
            await reference.backups.clear()
            await db.backups.bulkAdd(rows.map(row => ({ ...row, envelope: stubEnvelope })))
            await reference.backups.bulkAdd(rows.map(row => ({ ...row, envelope: stubEnvelope })))

            const reason = random() < 0.5 ? "auto" : REASONS[Math.floor(random() * REASONS.length)]!
            const now = 1_000 + Math.floor(random() * 30) * 1_000
            vi.spyOn(Date, "now").mockReturnValue(now)

            const expectedId = await referenceCreateBackup(reason, now)
            const id = await createBackup(reason)
            vi.restoreAllMocks()

            expect(id).toBe(expectedId)
            const kept = await remainingIds(db.backups)
            expect(kept).toEqual(await remainingIds(reference.backups))
            deletedSomewhere += rows.length + 1 - kept.length
        }
        expect(deletedSomewhere).toBeGreaterThan(100)
    })

    it("lists the same ids, times and reasons in the same order as reading the full rows", async () => {
        const random = rng(7)
        let nextId = 0
        for (let trial = 0; trial < 60; trial++) {
            const rows = randomRows(random, nextId)
            nextId = (rows.at(-1)?.id ?? nextId) + 1
            await db.backups.clear()
            await db.backups.bulkAdd(rows.map(row => ({ ...row, envelope: stubEnvelope })))

            expect(await listBackups()).toEqual(await referenceListBackups())
        }
    })

    it("treats rows with a missing or non-numeric time or reason as the envelope-reading code did", async () => {
        const now = 1_800_000_000_000
        const rows = [
            { createdAt: undefined, reason: "pre-clear" },
            { createdAt: now - 1, reason: undefined },
            { createdAt: new Date(now + 5), reason: "pre-merge" },
            { createdAt: String(now), reason: "pre-update" },
            ...Array.from({ length: 30 }, (_, i) => ({
                createdAt: now - (i % 4),
                reason: i % 3 ? "auto" : "pre-import"
            }))
        ].map((row, i) => ({ ...row, id: i + 1, envelope: stubEnvelope })) as unknown as LibraryBackup[]
        await db.backups.bulkAdd(rows)
        await reference.backups.bulkAdd(rows)
        expect(await listBackups()).toEqual(await referenceListBackups())

        vi.spyOn(Date, "now").mockReturnValue(now)
        await referenceCreateBackup("pre-cleanup", now)
        await createBackup("pre-cleanup")

        expect(await remainingIds(db.backups)).toEqual(await remainingIds(reference.backups))
        expect(await listBackups()).toEqual(await referenceListBackups())
    })

    it("backups taken at the same moment leave a full pool with the newest of them in it", async () => {
        const ids = await Promise.all(Array.from({ length: 12 }, () => createBackup("pre-import")))
        const left = await listBackups()
        expect(left).toHaveLength(SAFETY_MAX)
        expect(left.map(b => b.id)).toContain(Math.max(...ids))
    })

    it("neither listing nor pruning loads an envelope", async () => {
        const rows = randomRows(rng(3), 0)
        await db.backups.bulkAdd(rows.map(row => ({ ...row, envelope: stubEnvelope })))
        for (let i = 0; i < 12; i++) await createBackup(i % 2 ? "auto" : "pre-import")

        envelopeReads.watching = true
        await referenceListBackups()
        expect(envelopeReads.count).toBeGreaterThan(0)

        envelopeReads.count = 0
        await listBackups()
        await createBackup("auto")
        await createBackup("pre-sync-pull")
        expect(envelopeReads.count).toBe(0)
    })
})

const ENVELOPE_TABLES = [
    "manga",
    "sourceLinks",
    "chapters",
    "progress",
    "historyEvents",
    "pageBookmarks",
    "archProfiles",
    "versions",
    "workOverrides",
    "sourcePrefs"
] as const

// A history event's id is a local auto-increment that import re-assigns by design, so it is left out.
const snapshot = async () =>
    Object.fromEntries(
        await Promise.all(
            ENVELOPE_TABLES.map(async name => {
                const rows: Record<string, unknown>[] = await db.table(name).toArray()
                return [name, name === "historyEvents" ? rows.map(({ id: _id, ...rest }) => rest) : rows] as const
            })
        )
    )

describe("backup then restore", () => {
    it("brings back every row of every backed-up table unchanged", async () => {
        await Promise.all(ENVELOPE_TABLES.map(name => db.table(name).clear()))
        for (const n of [1, 2]) {
            const mangaId = `src:manga:t${n}`
            await saveResolvedChapter({
                manga: {
                    id: mangaId,
                    title: `Title ${n}`,
                    normalizedTitle: `title ${n}`,
                    authors: ["Someone"],
                    status: "ongoing",
                    addedAt: 10 * n,
                    updatedAt: 20 * n
                },
                chapter: {
                    id: `src:chapter:t${n}-1`,
                    mangaId,
                    sourceId: "src",
                    title: "Chapter 1",
                    url: `https://reader.example/t${n}/1`,
                    sortKey: 1
                },
                sourceLink: {
                    mangaId,
                    sourceId: "src",
                    url: `https://reader.example/t${n}`,
                    addedAt: 10 * n,
                    updatedAt: 20 * n
                }
            })
            await db.manga.update(mangaId, { notes: `note ${n}`, rating: n, categories: ["Fav"] })
            await saveProgress({
                mangaId,
                chapterId: `src:chapter:t${n}-1`,
                pageIndex: 2,
                pageCount: 9,
                completed: false,
                updatedAt: 1_700_000_000_000 + n
            })

            await db.pageBookmarks.put({
                id: `src:chapter:t${n}-1:2`,
                mangaId,
                chapterId: `src:chapter:t${n}-1`,
                pageIndex: 2,
                mangaTitle: `Title ${n}`,
                chapterTitle: "Chapter 1",
                chapterUrl: `https://reader.example/t${n}/1`,
                addedAt: 1_700_000_000_000 + n
            })
        }
        await putArchProfile("user-src", { profileFormat: 1, id: "user-src", name: "User Source" })
        const before = await snapshot()

        const id = await createBackup("pre-import")
        await db.manga.update("src:manga:t1", { notes: "changed", rating: 5 })
        await db.chapters.clear()
        await db.pageBookmarks.clear()
        await db.archProfiles.clear()
        await restoreBackup(id)

        const { manga = [], ...rest } = await snapshot()
        // Noted for account sync, which has to tell the values put back from the reader's own acts.
        // A value the point has no time for is as old as the last change of its title there.
        expect(manga.map(row => row.putBack)).toEqual(
            manga.map(({ updatedAt: at }) => ({ rating: at, notes: at, categories: at }))
        )
        expect({ manga: manga.map(({ putBack: _putBack, ...row }) => row), ...rest }).toEqual(before)
        expect(before.manga).toHaveLength(2)
        expect(before.historyEvents).toHaveLength(2)
        expect(before.archProfiles).toHaveLength(1)
    })
})
