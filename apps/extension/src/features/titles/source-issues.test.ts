import { expect, it, vi } from "vitest"
import { needsLiveSource, stillNeedsLiveSource } from "./source-issues"

const opened = { id: "anilist:manga:5", sourceId: "anilist.co", manualTracking: true }

it("lists a title tracked by hand under a site no adapter knows, or in the catalog only", () => {
    expect(needsLiveSource(opened)).toBe(true)
    expect(needsLiveSource({ id: "a", sourceId: "old.example", manualTracking: true, lastReadChapterNumber: 3 })).toBe(
        true
    )
})

it("leaves out a title with a source, one marked manual on it, and a catalog title already read", () => {
    expect(needsLiveSource({ id: "a", sourceId: "demo" })).toBe(false)
    expect(needsLiveSource({ id: "a", sourceId: "demo", manualTracking: true })).toBe(false)
    expect(needsLiveSource({ ...opened, lastReadChapterNumber: 1 })).toBe(false)
    expect(needsLiveSource({ ...opened, lastReadChapterId: "quick-add:read" })).toBe(false)
})

it("goes by the row as it is now, not by the list it was picked from", async () => {
    const rows = vi.fn(async (_ids: string[]) => [opened] as Array<typeof opened | { id: string; sourceId: string }>)
    expect(await stillNeedsLiveSource(opened.id, rows)).toBe(true)
    expect(rows).toHaveBeenCalledWith([opened.id])
    // The background found its source while the list was on screen.
    rows.mockResolvedValue([{ id: opened.id, sourceId: "demo" }])
    expect(await stillNeedsLiveSource(opened.id, rows)).toBe(false)
    rows.mockResolvedValue([])
    expect(await stillNeedsLiveSource(opened.id, rows)).toBe(false)
    rows.mockRejectedValue(new Error("worker restarted"))
    await expect(stillNeedsLiveSource(opened.id, rows)).rejects.toThrow("worker restarted")
})
