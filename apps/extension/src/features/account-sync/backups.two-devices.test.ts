import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryBackup, type LibraryManga } from "../../core/db/database"
import {
    createBackup,
    exportDatabase,
    importDatabase,
    listBackups,
    restoreBackup
} from "../../core/repositories/backups"
import { applyRemoteItem } from "./account-handlers"
import { toSyncItem } from "./account"

vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", async () => {
    throw new Error("offline")
})

const REASONS: LibraryBackup["reason"][] = ["auto", "pre-import", "pre-sync-pull", "pre-sync-delete", "pre-clear"]
const START = 1_800_000_000_000
const AUTO_MAX = 7
const SAFETY_MAX = 5

function rng(seed: number) {
    let t = seed >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}

const manga = (n: number): LibraryManga => ({
    id: `s:manga:${n}`,
    title: `T${n}`,
    normalizedTitle: `t${n}`,
    sourceId: "s",
    sourceMangaId: `${n}`,
    sourceUrl: `https://s.example.com/${n}/1`,
    authors: [],
    status: "ongoing",
    addedAt: START,
    updatedAt: START,
    notes: `note ${n}`,
    coverUrl: `https://s.example.com/c${n}.jpg`
})

type Kept = { id: number; createdAt: number; reason: LibraryBackup["reason"] }

function newestFirst(rows: Kept[]): Kept[] {
    return [...rows].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
}
// The rule itself, worked out from whole rows: the last made ones stay, whatever the clock said, so many automatic
// ones and so many others. They are listed by their time.
function kept(rows: Kept[]): Kept[] {
    const lastMadeFirst = [...rows].sort((a, b) => b.id - a.id)
    const stale = new Set([
        ...lastMadeFirst.filter(b => b.reason === "auto").slice(AUTO_MAX),
        ...lastMadeFirst.filter(b => b.reason !== "auto").slice(SAFETY_MAX)
    ])
    return newestFirst(rows).filter(b => !stale.has(b))
}
const storedBackups = async (): Promise<Kept[]> =>
    (await db.backups.toArray()).map(({ id, createdAt, reason }) => ({ id: id!, createdAt, reason }))
const titles = (rows: readonly unknown[]) =>
    (rows as LibraryManga[]).map(({ id, title, notes, coverUrl }) => ({ id, title, notes, coverUrl }))

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(START)
    await db.delete()
    await db.open()
    fakeBrowser.reset()
})
afterEach(() => {
    vi.useRealTimers()
})

const TABLES = ["manga", "backups"] as const
type Device = Record<(typeof TABLES)[number], unknown[]>

describe("backups on two devices that share titles", () => {
    for (let seed = 1; seed <= 8; seed++) {
        it(`keep, list and restore the right ones through shuffled steps and clock jumps (seed ${seed})`, async () => {
            const random = rng(seed)
            const devices: Device[] = [
                { manga: [manga(1), manga(2)], backups: [] },
                { manga: [manga(2), manga(3)], backups: [] }
            ]
            let restored = 0
            const back = async (reason: LibraryBackup["reason"]) => {
                const before = await storedBackups()
                const id = await createBackup(reason)
                expect(await db.backups.get(id)).toBeDefined()
                expect(await listBackups()).toEqual(kept([...before, { id, createdAt: Date.now(), reason }]))
            }
            for (let step = 0; step < 40; step++) {
                const me = random() < 0.5 ? 0 : 1
                const mine = devices[me]!
                const other = devices[1 - me]!
                for (const name of TABLES) {
                    await db.table(name).clear()
                    await db.table(name).bulkPut(mine[name])
                }
                vi.setSystemTime(Date.now() + [0, 1000, 3_600_000, 86_400_000, -86_400_000][Math.floor(random() * 5)]!)
                const roll = random()
                if (roll < 0.5) {
                    await back(REASONS[Math.floor(random() * REASONS.length)]!)
                } else if (roll < 0.65) {
                    await back("pre-sync-pull")
                    const file = await exportDatabase()
                    await importDatabase(
                        JSON.parse(JSON.stringify({ ...file, data: { ...file.data, manga: other.manga } }))
                    )
                    const ids = (await db.manga.toCollection().primaryKeys()) as string[]
                    expect(ids).toEqual(expect.arrayContaining((other.manga as LibraryManga[]).map(row => row.id)))
                } else if (roll < 0.75) {
                    for (const row of other.manga as LibraryManga[]) {
                        await applyRemoteItem({ ...toSyncItem(row), clientUpdatedAt: Date.now() })
                    }
                } else if (roll < 0.9) {
                    const list = await listBackups()
                    const pick = list[Math.floor(random() * list.length)]
                    if (pick) {
                        const { envelope } = (await db.backups.get(pick.id))!
                        await restoreBackup(pick.id)
                        expect(titles(await db.manga.toArray())).toEqual(titles(envelope.data.manga))
                        restored += 1
                    }
                } else {
                    await db.manga.update("s:manga:2", { notes: `edit ${step}`, updatedAt: Date.now() })
                }
                expect(await listBackups()).toEqual(newestFirst(await storedBackups()))
                for (const name of TABLES) mine[name] = await db.table(name).toArray()
            }
            expect(restored).toBeGreaterThan(0)
        }, 30_000)
    }
})
