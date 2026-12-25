import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Suggestion } from "../../features/discover/suggestions"

const sendRuntimeMessage = vi.hoisted(() => vi.fn())
vi.mock("../../runtime", async importOriginal => ({
    ...(await importOriginal<typeof import("../../runtime")>()),
    sendRuntimeMessage
}))

async function freshStore() {
    vi.resetModules()
    return await import("./suggestions.svelte")
}

const pick = (anilistId: number, patch: Partial<Suggestion> = {}): Suggestion => ({
    anilistId,
    title: `Title ${anilistId}`,
    frequency: 1,
    overlapScore: 0,
    community: false,
    score: 1,
    reasons: [],
    ...patch
})

beforeEach(() => {
    sendRuntimeMessage.mockReset()
    vi.useFakeTimers()
})

afterEach(() => {
    vi.useRealTimers()
})

describe("suggestions store", () => {
    it("loads picks once each and resets the visible page", async () => {
        const { suggestions, SUGGESTIONS_PAGE } = await freshStore()
        suggestions.shown = 40
        sendRuntimeMessage.mockResolvedValue([pick(1), pick(2), pick(1)])

        await suggestions.load(true)

        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "suggestions:get", force: true })
        expect(suggestions.list.map(s => s.anilistId)).toEqual([1, 2])
        expect(suggestions.shown).toBe(SUGGESTIONS_PAGE)
        expect(suggestions.loading).toBe(false)
        expect(suggestions.failed).toBe(false)
    })

    it("keeps the last picks when a refresh fails, and says so only for a manual refresh", async () => {
        const { suggestions } = await freshStore()
        suggestions.list = [pick(1)]
        sendRuntimeMessage.mockRejectedValue(new Error("offline"))

        await suggestions.load(false)
        expect(suggestions.list.map(s => s.anilistId)).toEqual([1])
        expect(suggestions.failed).toBe(true)
        expect(suggestions.toast).toBe("")

        await suggestions.load(true)
        expect(suggestions.toast).toBe("Couldn't refresh right now - showing your last picks")
    })

    it("keeps a quick-added title out of later loads and the next-in-series rail", async () => {
        const { suggestions } = await freshStore()
        suggestions.list = [pick(1), pick(2)]
        suggestions.nextInSeries = [pick(2), pick(3)]
        suggestions.menuFor = 2
        sendRuntimeMessage.mockImplementation(async (message: { type: string }) =>
            message.type === "library:quick-add" ? { added: true } : [pick(1), pick(2)]
        )

        await suggestions.quickAdd(pick(2, { genres: ["Drama"] }), "planning")

        expect(sendRuntimeMessage).toHaveBeenCalledWith({
            type: "library:quick-add",
            anilistId: 2,
            title: "Title 2",
            genres: ["Drama"],
            mode: "planning"
        })
        expect(suggestions.menuFor).toBeNull()
        expect(suggestions.toast).toBe("Added “Title 2” to plan-to-read")
        expect(suggestions.visibleNextInSeries.map(s => s.anilistId)).toEqual([3])
        await vi.waitFor(() =>
            expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "suggestions:get", force: true })
        )
        await vi.waitFor(() => expect(suggestions.loading).toBe(false))
        expect(suggestions.list.map(s => s.anilistId)).toEqual([1])
    })

    it("hides a pick at once and offers an undo that asks for it back", async () => {
        const { suggestions } = await freshStore()
        suggestions.list = [pick(1), pick(2)]
        sendRuntimeMessage.mockImplementation(async (message: { type: string }) =>
            message.type === "suggestions:hide" ? { hidden: 1 } : message.type === "suggestions:get" ? [pick(1)] : {}
        )

        await suggestions.hide(pick(2))

        expect(suggestions.list.map(s => s.anilistId)).toEqual([1])
        expect(suggestions.toast).toBe("Hidden “Title 2”")
        expect(suggestions.toastAction?.label).toBe("Undo")
        suggestions.toastAction?.run()
        await vi.waitFor(() =>
            expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "suggestions:unhide", anilistId: 2 })
        )
    })

    it("keeps a long toast for as long as it takes to read", async () => {
        const { suggestions } = await freshStore()
        suggestions.showToast(
            "StoryHoard was interrupted before it could answer, so this may or may not have gone through. Check before you try again."
        )
        vi.advanceTimersByTime(7_000)
        expect(suggestions.toast).not.toBe("")
        vi.advanceTimersByTime(3_000)
        expect(suggestions.toast).toBe("")
    })

    it("clears a toast after a few seconds, longer when it carries an action", async () => {
        const { suggestions } = await freshStore()
        suggestions.showToast("Saved")
        vi.advanceTimersByTime(2800)
        expect(suggestions.toast).toBe("")

        suggestions.showToast("Hidden", { label: "Undo", run: () => {} })
        vi.advanceTimersByTime(2800)
        expect(suggestions.toast).toBe("Hidden")
        vi.advanceTimersByTime(3200)
        expect(suggestions.toast).toBe("")
        expect(suggestions.toastAction).toBeNull()
    })

    it("lists next in series once each and keeps the rail on a failed load", async () => {
        const { suggestions } = await freshStore()
        sendRuntimeMessage.mockResolvedValueOnce([pick(5), pick(5), pick(6)])
        await suggestions.loadNextInSeries()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "suggestions:continue" })
        expect(suggestions.nextInSeries.map(s => s.anilistId)).toEqual([5, 6])

        sendRuntimeMessage.mockRejectedValueOnce(new Error("offline"))
        await suggestions.loadNextInSeries()
        expect(suggestions.nextInSeries.map(s => s.anilistId)).toEqual([5, 6])
    })
})
