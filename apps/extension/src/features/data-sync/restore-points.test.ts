import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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
    await Promise.all([db.manga.clear(), db.backups.clear()])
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
