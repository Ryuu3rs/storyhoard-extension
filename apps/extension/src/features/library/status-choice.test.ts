import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { libraryHandlers } = await import("./handlers")
const { effectiveReadingStatus } = await import("./reading-status")
const { statusRequests } = await import("./status-choice")
const { safeParseRuntimeRequest } = await import("../../runtime")

const ID = "one:manga:tale"
const title = (extra: Partial<LibraryManga>): LibraryManga => ({
    id: ID,
    title: "Alpha Tale",
    normalizedTitle: "alpha tale",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "one",
    sourceUrl: "https://one.example/series/tale",
    latestChapterNumber: 9,
    ...extra
})
const FROM: [string, Partial<LibraryManga>][] = [
    ["nothing picked", {}],
    ["on hold", { onHold: true }],
    ["paused by a tracker", { readingStatus: "paused" }],
    ["dropped", { readingStatus: "dropped", readingStatusUpdatedAt: 5 }],
    ["planned", { readingStatus: "planning", readingStatusUpdatedAt: 5 }],
    ["on hold and dropped", { onHold: true, readingStatus: "dropped", readingStatusUpdatedAt: 5 }],
    ["on hold and planned", { onHold: true, readingStatus: "planning", readingStatusUpdatedAt: 5 }]
]
const STARTED = { lastReadChapterNumber: 3, lastReadAt: Date.now() }

beforeEach(async () => {
    fakeBrowser.reset()
    await db.manga.clear()
})

async function pick(from: Partial<LibraryManga>, choice: Parameters<typeof statusRequests>[1]) {
    await db.manga.put(title(from))
    for (const request of statusRequests(ID, choice)) {
        expect(safeParseRuntimeRequest(request).success).toBe(true)
        await libraryHandlers[request.type]!(request as never, { sender: {} as never })
    }
    return effectiveReadingStatus((await db.manga.get(ID))!, { autoPauseDays: 0, now: Date.now() })
}

it.each(FROM)("a title with %s shows the status the reader picks", async (_name, from) => {
    for (const choice of ["on-hold", "dropped", "planning"] as const) expect(await pick(from, choice)).toBe(choice)
    expect(await pick(from, "reading")).toBe("unread")
    for (const choice of ["on-hold", "dropped", "reading"] as const) {
        expect(await pick({ ...from, ...STARTED }, choice)).toBe(choice)
    }
})
