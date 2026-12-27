import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UNNUMBERED_SORT_KEY } from "@amr/source-sdk"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../../core/db/database")
const { dataSyncSettingsHandlers, runAutoBackup } = await import("./data-sync-settings-handlers")
type LibraryManga = import("../../core/db/database").LibraryManga

const ctx = { sender: {} as never }
const DAY = 86_400_000
const START = 1_800_000_000_000

const title = (overrides: Partial<LibraryManga> = {}): LibraryManga => ({
    id: "s:manga:1",
    title: "Paper Kite Almanac",
    normalizedTitle: "paper kite almanac",
    sourceId: "s",
    sourceUrl: "https://reader.example/series/1",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    ...overrides
})

const send = (message: { type: string } & Record<string, unknown>) =>
    dataSyncSettingsHandlers[message.type as "data:import"]!(message as never, ctx)

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(START)
    fakeBrowser.reset()
    await Promise.all([db.manga.clear(), db.chapters.clear(), db.backups.clear()])
    await db.manga.put(title())
})
afterEach(() => {
    vi.useRealTimers()
})

describe("a clock that was set back", () => {
    it("keeps the restore point an import just made, and undoes the import with it", async () => {
        const file = await send({ type: "data:export" })
        for (let day = 0; day < 8; day++) {
            vi.setSystemTime(START + day * DAY)
            await send({ type: "data:import", envelope: file })
        }
        vi.setSystemTime(START - 300 * DAY)
        await db.manga.update("s:manga:1", { notes: "written after the clock was set back" })
        const made = new Set((await db.backups.toArray()).map(b => b.id))
        await send({
            type: "data:import",
            envelope: { ...(file as object), data: { manga: [title({ notes: "from the file" })] } },
            resolutions: { "s:manga:1": "overwrite" }
        })
        expect((await db.manga.get("s:manga:1"))?.notes).toBe("from the file")

        const latest = (await db.backups.toArray()).find(b => !made.has(b.id))
        expect(latest?.reason).toBe("pre-import")
        await send({ type: "data:backup:restore", id: latest!.id })
        expect((await db.manga.get("s:manga:1"))?.notes).toBe("written after the clock was set back")
    })

    it("keeps the daily restore point just made", async () => {
        for (let day = 0; day < 9; day++) {
            vi.setSystemTime(START + day * DAY)
            await db.manga.update("s:manga:1", { rating: (day % 5) + 1, updatedAt: START + day * DAY })
            await runAutoBackup()
        }
        vi.setSystemTime(START - 300 * DAY)
        await db.manga.update("s:manga:1", { notes: "after the clock was set back", updatedAt: START + 9 * DAY })
        await runAutoBackup()

        const autos = await db.backups.where("reason").equals("auto").sortBy("id")
        expect(autos).toHaveLength(7)
        expect(autos.at(-1)).toMatchObject({ createdAt: START - 300 * DAY })
        expect(autos.at(-1)?.envelope.data.manga[0]?.notes).toBe("after the clock was set back")
    })
})

// A restore point is stored as it is and not as JSON, so its marker for no number comes back as Infinity.
describe("a chapter without a number", () => {
    const PROLOGUE = "s:manga:1:prologue"
    const seed = async () => {
        await db.manga.put(title({ lastReadChapterId: PROLOGUE, lastReadAt: 5 }))
        await db.chapters.bulkPut(
            [1, UNNUMBERED_SORT_KEY].map(sortKey => ({
                id: sortKey === 1 ? "s:manga:1:1" : PROLOGUE,
                mangaId: "s:manga:1",
                sourceId: "s",
                title: sortKey === 1 ? "Chapter 1" : "Prologue",
                url: `https://reader.example/series/1/${sortKey === 1 ? 1 : "prologue"}`,
                sortKey
            }))
        )
    }
    const clear = () => Promise.all([db.manga.clear(), db.chapters.clear()])
    const kept = async () => ({
        chapters: (await db.chapters.toArray()).map(chapter => chapter.id).sort(),
        lastRead: (await db.manga.get("s:manga:1"))?.lastReadChapterId
    })
    const all = { chapters: ["s:manga:1:1", PROLOGUE], lastRead: PROLOGUE }

    it("comes back with a restore point", async () => {
        await seed()
        await send({ type: "data:import", envelope: await send({ type: "data:export" }) })
        const point = (await db.backups.toArray()).at(-1)!
        await clear()
        expect(await send({ type: "data:backup:restore", id: point.id })).toMatchObject({ skipped: [] })
        expect(await kept()).toEqual(all)
    })

    it("comes back from a saved file", async () => {
        await seed()
        const file: unknown = JSON.parse(JSON.stringify(await send({ type: "data:export" })))
        await clear()
        expect(await send({ type: "data:import", envelope: file })).toMatchObject({ skipped: [] })
        expect(await kept()).toEqual(all)
    })
})
