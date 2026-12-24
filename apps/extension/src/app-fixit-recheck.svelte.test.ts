import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UpdateStatusLike } from "./features/sources/fix-it-groups"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

type Run = { running: boolean; done: number; total: number; startedAt: number; at?: number; checked?: number }
type Request = { type: string; sourceIds?: string[]; mangaIds?: string[] }

let stored: Record<string, unknown>
let ack: unknown
let onPing: () => void
const sent: Request[] = []
vi.stubGlobal("browser", {
    runtime: {
        id: "test",
        sendMessage: async (request: Request) => {
            sent.push(request)
            if (request.type === "updates:check") {
                if (ack === undefined) throw new Error("Could not establish connection. Receiving end does not exist.")
                return { ok: true, data: ack }
            }
            if (request.type === "health:ping") onPing()
            return { ok: true, data: { sites: [], names: [] } }
        }
    },
    storage: {
        local: {
            get: async (key: string) => (key in stored ? { [key]: stored[key] } : {}),
            set: async () => undefined
        }
    }
})

const SITE = "reader.example"
const stopsShort = (checkedAt: number) => ({
    checked: 1,
    updated: 0,
    failed: 0,
    checkedAt,
    shortLists: { [SITE]: 1 },
    listTitles: [{ mangaId: "t1", sourceId: SITE, kind: "short" as const }]
})
const ended: Run = { running: false, done: 5, total: 5, startedAt: 1_000, checked: 5 }

async function openFixIt(status: ReturnType<typeof stopsShort> & UpdateStatusLike = stopsShort(1)) {
    const { flushSync, mount, unmount } = await import("svelte")
    const { default: FixIt } = await import("../entrypoints/app/FixIt.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    const props = $state({
        status,
        progress: ended as Run | null,
        sourceName: () => "Source 1",
        siteSessions: [],
        onSetSiteSession: () => undefined,
        onOpenTitle: () => undefined,
        onCopyLog: () => undefined,
        copyLabel: "Copy",
        titleOf: () => "Demo Title",
        libraryLoaded: true,
        onStopChecking: async () => undefined,
        onRemove: async () => undefined
    })
    const page = mount(FixIt, { target, props })
    const settle = async () => {
        for (let i = 0; i < 10; i++) {
            await vi.advanceTimersByTimeAsync(0)
            flushSync()
        }
    }
    await settle()
    const button = () => target.querySelector<HTMLElement>("[data-fixit-reread]")
    return {
        button,
        settle,
        text: () => target.textContent ?? "",
        clickRetry: async () => {
            press([...target.querySelectorAll("button")].find(b => b.textContent?.trim() === "Retry now")!)
            await settle()
        },
        clickReread: async () => {
            press(button()!)
            await settle()
        },
        // What the page gets from storage, in one change, as the background writes it.
        store: async (run: Run, status = props.status) => {
            stored["updateProgress"] = run
            props.progress = run
            props.status = status
            await settle()
        },
        close: () => unmount(page)
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ""
    stored = { updateProgress: ended }
    ack = { started: true }
    onPing = () => undefined
    sent.length = 0
})
afterEach(() => vi.useRealTimers())

it("titles that wait for their site stay on the page when the reader closed the row they are in", async () => {
    stored["fixitHidden"] = { [`short|${SITE}`]: true }
    const page = await openFixIt({ ...stopsShort(1), notReachedIds: { [SITE]: ["t1"] }, pausedUntil: { [SITE]: 0 } })
    expect(page.button()).toBeNull()
    expect(page.text()).toContain("Not checked yet: the site asked for a pause.")
    await page.close()
})

describe("the re-check on a list that stops short", { timeout: 30_000 }, () => {
    it("comes back when the check has run and the list still stops short", async () => {
        const page = await openFixIt()
        await page.clickReread()
        expect(sent).toContainEqual({ type: "updates:check", sourceIds: [SITE] })
        expect(page.button()).toBeNull()

        await page.store({ running: true, done: 0, total: 1, startedAt: 2_000 })
        expect(page.button()).toBeNull()

        await page.store({ running: false, done: 1, total: 1, startedAt: 2_000, checked: 1 }, stopsShort(2))
        expect(page.button()).not.toBeNull()
        expect(page.text()).toMatch(/Checked again at .+, but this is not fixed yet\./)
        await page.close()
    })

    it("says so when no title could be read, or the check was stopped half way", async () => {
        const page = await openFixIt()
        await page.clickReread()
        await page.store({ running: false, done: 1, total: 1, startedAt: 2_000, checked: 0 })
        expect(page.button()).not.toBeNull()
        expect(page.text()).toContain("Nothing could be read this time. Try again later.")

        await page.clickReread()
        await page.store({ running: false, done: 0, total: 1, startedAt: 3_000 })
        expect(page.button()).not.toBeNull()
        expect(page.text()).toContain("The check stopped before it finished. Try again.")
        await page.close()
    })

    it.each([
        ["an answer never comes", undefined, "StoryHoard did not answer. Try again."],
        ["another check is running", { started: false, alreadyRunning: true }, "Another update check is running."],
        ["an update waits to be installed", { started: false, updatePending: true }, "Restart the browser"]
    ])("comes back when %s", async (_case, answer, note) => {
        ack = answer
        const page = await openFixIt()
        await page.clickReread()
        expect(page.button()).not.toBeNull()
        expect(page.text()).toContain(note)
        await page.close()
    })

    it("wakes a background that was stopped mid-check, and comes back once it has cleared that check", async () => {
        const startedAt = Date.now()
        const page = await openFixIt()
        await page.clickReread()
        await page.store({ running: true, done: 0, total: 1, startedAt })

        await vi.advanceTimersByTimeAsync(31_000)
        await page.settle()
        expect(sent.filter(request => request.type === "health:ping")).toHaveLength(1)
        expect(page.button(), "a check that is still running is left alone").toBeNull()

        onPing = () => (stored["updateProgress"] = { running: false, done: 0, total: 1, startedAt })
        await vi.advanceTimersByTimeAsync(31_000)
        await page.settle()
        expect(page.button()).not.toBeNull()
        expect(page.text()).toContain("The check stopped before it finished. Try again.")
        await page.close()
    })
})

it("comes back when the record of a dead check is never cleared", async () => {
    const page = await openFixIt()
    await page.clickReread()
    await page.store({ running: true, done: 0, total: 1, startedAt: Date.now(), at: Date.now() })
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    await page.settle()
    expect(page.button()).toBeNull()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await page.settle()
    expect(page.button()).not.toBeNull()
    expect(page.text()).toContain("The check stopped before it finished. Try again.")
    await page.close()
}, 30_000)

it("says nothing of an earlier re-check when the problem was gone and comes back", async () => {
    const page = await openFixIt()
    await page.clickReread()
    const fixed = { ...stopsShort(2), shortLists: { [SITE]: 0 }, listTitles: [] }
    await page.store({ running: false, done: 1, total: 1, startedAt: 2_000, checked: 1 }, fixed)
    expect(page.button()).toBeNull()
    await page.store({ running: false, done: 1, total: 1, startedAt: 9_000, checked: 1 }, stopsShort(3))
    expect(page.button()).not.toBeNull()
    expect(page.text()).not.toContain("this is not fixed yet")
    await page.close()
}, 30_000)

it("says which titles wait for their site, and retries only those and the failed ones", async () => {
    const page = await openFixIt({
        ...stopsShort(1),
        errors: [{ mangaId: "f1", title: "Failed", message: "", sourceId: SITE, cause: "http-429" }],
        failedTitleIds: { [SITE]: ["f1", "f2"] },
        notReachedIds: { [SITE]: ["n1", "n2"] },
        pausedUntil: { [SITE]: Date.now() + 600_000 }
    })
    expect(page.text()).toMatch(/Source 1 · 2 titles\.\s+Not checked yet: the site asked for a pause\. Nothing is sent/)

    await page.clickRetry()
    expect(sent.find(request => request.type === "updates:check")).toEqual({
        type: "updates:check",
        mangaIds: ["n1", "n2", "f1", "f2"]
    })
    await page.close()
}, 30_000)

it("retries a waiting title that is also in the stored list of titles to relink", async () => {
    const page = await openFixIt({
        ...stopsShort(1),
        relinkTitles: [{ mangaId: "n1", title: "N1", sourceId: SITE, reason: "bad-link" }],
        notReachedIds: { [SITE]: ["n1"] }
    })
    await page.clickRetry()
    expect(sent.filter(request => request.type === "updates:check")).toEqual([
        { type: "updates:check", mangaIds: ["n1"] }
    ])
    expect(page.text()).not.toContain("StoryHoard did not answer")
    await page.close()
}, 30_000)

it("says that a short list was not read again while its site is paused", async () => {
    const page = await openFixIt({
        ...stopsShort(1),
        notReachedIds: { [SITE]: ["t1"] },
        pausedUntil: { [SITE]: Date.now() + 600_000 }
    })
    expect(page.button()).not.toBeNull()
    expect(page.text()).toMatch(/Not checked again: the site asked for a pause\. Nothing is sent to it before/)
    expect(page.text()).not.toContain("Retry now")
    await page.close()
}, 30_000)
