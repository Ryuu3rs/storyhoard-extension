import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UpdateStatusLike } from "./features/sources/fix-it-groups"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

type Run = { running: boolean; done: number; total: number; startedAt: number; at?: number; checked?: number }
type Request = { type: string; sourceIds?: string[]; mangaIds?: string[] }

let stored: Record<string, unknown>
let ack: unknown
let listedAnswer: boolean
let onPing: () => void
let answers: Record<string, () => unknown>
type Listener = (tabId: number, info: { status?: string }) => void
const updated = new Set<Listener>()
const removed = new Set<Listener>()
const event = (listeners: Set<Listener>) => ({
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener)
})
const openedTabs: string[] = []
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
            if (request.type === "updates:use-listed-number") return { ok: true, data: listedAnswer }
            return { ok: true, data: (await answers[request.type]?.()) ?? { sites: [], names: [] } }
        }
    },
    tabs: {
        create: async ({ url }: { url: string }) => ({ id: openedTabs.push(url) }),
        onUpdated: event(updated),
        onRemoved: event(removed)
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

type SiteSession = { origin: string; enabled: boolean }
async function openFixIt(
    status: ReturnType<typeof stopsShort> & UpdateStatusLike = stopsShort(1),
    siteSessions: SiteSession[] = []
) {
    const { flushSync, mount, unmount } = await import("svelte")
    const { default: FixIt } = await import("../entrypoints/app/FixIt.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    const props = $state({
        status,
        progress: ended as Run | null,
        sourceName: () => "Source 1",
        siteSessions,
        onSetSiteSession: () => undefined,
        onOpenTitle: () => undefined,
        onOpenSeries: () => undefined,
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
        openSite: async () => {
            press(target.querySelector<HTMLElement>("[data-site-gate-open]")!)
            await settle()
        },
        waiting: () => target.querySelector("[data-site-gate-open]") === null,
        click: async (name: string) => {
            press([...target.querySelectorAll("button")].find(b => b.textContent?.trim() === name)!)
            await settle()
        },
        clickRetry: async () => {
            press([...target.querySelectorAll("button")].find(b => b.textContent?.trim() === "Retry now")!)
            await settle()
        },
        clickButton: async (label: string) => {
            press([...target.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!)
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
        sessions: async (next: SiteSession[]) => {
            props.siteSessions = next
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
    answers = {}
    sent.length = 0
    openedTabs.length = 0
    updated.clear()
    removed.clear()
})
afterEach(() => vi.useRealTimers())

it("titles that wait for their site stay on the page when the reader closed the row they are in", async () => {
    stored["fixitHidden"] = { [`short|${SITE}`]: true }
    const page = await openFixIt({ ...stopsShort(1), notReachedIds: { [SITE]: ["t1"] }, pausedUntil: { [SITE]: 0 } })
    expect(page.button()).toBeNull()
    expect(page.text()).toContain("Not checked yet: the site asked for a pause.")
    await page.close()
})

it("a title saved with a higher chapter than its site lists can take the site's number", async () => {
    const row = { mangaId: "t1", sourceId: SITE, kind: "short" as const, listed: 12, saved: 110 }
    const page = await openFixIt({ ...stopsShort(1), listTitles: [row] })
    const text = () => page.text().replace(/\s+/g, " ")
    expect(text()).toContain(
        "Demo Title: the last check found chapters up to 12, but 110 is saved. If 110 is wrong: Use"
    )
    listedAnswer = false
    await page.clickButton("Use the site's number")
    expect(sent).toContainEqual({ type: "updates:use-listed-number", mangaId: "t1" })
    expect(text()).toContain("You have read past the site's list, so nothing was changed.")
    await page.store(ended, { ...stopsShort(1), listTitles: [{ ...row, saved: undefined }] } as never)
    expect(text()).not.toContain("the last check found chapters")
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
        ["another check is running", { started: false, alreadyRunning: true }, "Another update check is running."]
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

it("retries one title by itself, and says on its row how that ended", async () => {
    const busy = (mangaId: string) => ({ mangaId, title: mangaId, message: "", sourceId: SITE, cause: "http-429" })
    const status = { ...stopsShort(1), errors: [busy("f1"), busy("f2")], failedTitleIds: { [SITE]: ["f1", "f2"] } }
    const page = await openFixIt(status)
    await page.click("Retry")
    expect(sent.filter(request => request.type === "updates:check")).toEqual([
        { type: "updates:check", mangaIds: ["f1"] }
    ])
    expect(page.text().match(/Re-checking…/g)).toHaveLength(1)

    await page.store({ running: false, done: 1, total: 1, startedAt: 2_000, checked: 1 }, { ...status, checkedAt: 2 })
    expect(page.text()).not.toContain("Re-checking…")
    expect(page.text().match(/Checked again at [^.]+, but this is not fixed yet\./g)).toHaveLength(1)

    const [, other] = status.errors
    await page.store(
        { running: false, done: 1, total: 1, startedAt: 3_000, checked: 1 },
        { ...status, errors: [other!], failedTitleIds: { [SITE]: ["f2"] } }
    )
    expect(page.text()).not.toContain("not fixed yet")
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

describe("work the background left before it was done", { timeout: 30_000 }, () => {
    const gone = () => {
        throw new Error("Could not establish connection. Receiving end does not exist.")
    }

    it("is not told as names the site would not give", async () => {
        const names = [{ mangaId: "t1", title: "" }]
        answers["fixit:overview"] = () => ({ sites: [], names })
        answers["fixit:names"] = gone
        const page = await openFixIt()
        await page.click("Fix names")
        expect(page.text()).toContain("1 title still has no name, and not all of them were tried. Try again.")

        answers["fixit:names"] = () => ({ tried: 1, remaining: 1 })
        await page.click("Fix names")
        expect(page.text()).toContain("1 title still has no name the site would give.")
        await page.close()
    })

    it("is not told as a search that found nothing", async () => {
        const lost = [{ mangaId: "l1", title: "L1", sourceId: SITE, reason: "bad-link" as const }]
        answers["fixit:find"] = gone
        const page = await openFixIt({ ...stopsShort(1), relinkTitles: lost })
        await page.click("Find them again")
        expect(page.text()).toContain("StoryHoard did not answer before every title was looked for. Try again.")
        expect(page.text()).not.toContain("No sure matches found.")
        expect(page.text()).not.toContain("Pick a site")

        answers["fixit:find"] = () => ({ results: [{ mangaId: "l1", outcome: "pick" }] })
        await page.click("Find them again")
        expect(page.text()).toContain("No sure matches found. Pick a site for it below.")
        await page.close()
    })

    it("is not told as a search that found nothing when the reader stopped it half way", async () => {
        const lost = Array.from({ length: 30 }, (_, n) => ({
            mangaId: `l${n}`,
            title: `L${n}`,
            sourceId: SITE,
            reason: "bad-link" as const
        }))
        let answer = (_: unknown) => {}
        answers["fixit:find"] = () => new Promise(resolve => (answer = resolve))
        const page = await openFixIt({ ...stopsShort(1), relinkTitles: lost })
        await page.click("Find them again")
        await page.click("Stop (0 of 30)")
        answer({ results: [] })
        await page.settle()
        expect(page.text()).toContain("Stopped before every title was looked for.")
        expect(page.text()).not.toContain("No sure matches found.")
        await page.close()
    })
})

describe("a site that asks every visitor for a browser check", { timeout: 30_000 }, () => {
    const ORIGIN = `https://${SITE}`
    const gated = (checkedAt: number, sampleTitle = "First") => ({
        ...stopsShort(checkedAt),
        shortLists: { [SITE]: 0 },
        listTitles: [],
        needsVerify: [{ origin: ORIGIN, sourceId: SITE, count: 3, openUrl: `${ORIGIN}/manga/first`, sampleTitle }]
    })
    const refusedRun: Run = { running: false, done: 3, total: 3, startedAt: 2_000, checked: 0 }
    const checks = () => sent.filter(request => request.type === "updates:check")
    const tab = (status: string) => [...updated].forEach(listener => listener(1, { status }))
    const pass = async (page: { settle: () => Promise<void> }, ms: number) => {
        await vi.advanceTimersByTimeAsync(ms)
        await page.settle()
    }
    it("opens on a status of an older version that has two rows for one address", async () => {
        const status = gated(1)
        const [row] = status.needsVerify
        const page = await openFixIt({ ...status, needsVerify: [row!, { ...row!, sourceId: "other.example" }] })
        expect(page.text().match(/First, \+2/g)).toHaveLength(2)
        await page.store(refusedRun, status)
        expect(page.text().match(/First, \+2/g)).toHaveLength(1)
        await page.close()
    })

    async function openThenRefused(sessions: SiteSession[]) {
        const page = await openFixIt(gated(1), sessions)
        await page.openSite()
        tab("complete")
        await pass(page, 6_000)
        expect(checks()).toEqual([{ type: "updates:check", sourceIds: [SITE] }])
        await page.store(refusedRun, gated(2, "Second"))
        expect(page.waiting()).toBe(false)
        return page
    }

    it("points at the browser session box when the check after the visit is refused again", async () => {
        const page = await openThenRefused([{ origin: ORIGIN, enabled: false }])
        expect(page.text()).toContain("The site asked for a browser check again. Tick 'Use my browser session'")
        expect(page.text()).not.toContain("Nothing could be read this time")
        expect(sent.map(request => request.type)).not.toContain("site-session:set")
        expect(openedTabs).toEqual([`${ORIGIN}/manga/first`])
        await page.close()
    })

    it.each([
        ["the box is already ticked", [{ origin: ORIGIN, enabled: true }]],
        ["the site has no box", []]
    ])("says where updates come from instead when %s", async (_case, sessions) => {
        const page = await openThenRefused(sessions)
        expect(page.text()).toContain("The site asked for a browser check again")
        expect(page.text()).toContain(
            "A chapter you open there is still recorded, and newer ones too if its page lists them."
        )
        expect(page.text()).not.toContain("Tick 'Use my browser session'")
        await page.close()
    })

    it("does not ask for a tick in a box that was ticked while the check ran", async () => {
        const page = await openFixIt(gated(1), [{ origin: ORIGIN, enabled: false }])
        await page.openSite()
        tab("complete")
        await pass(page, 6_000)
        await page.sessions([{ origin: ORIGIN, enabled: true }])
        await page.store(refusedRun, gated(2, "Second"))
        expect(page.text()).toContain("The site asked for a browser check again. Open it once more")
        await page.close()
    })

    it("still says that a check was stopped half way", async () => {
        const page = await openFixIt(gated(1), [{ origin: ORIGIN, enabled: false }])
        await page.openSite()
        ;[...removed].forEach(listener => listener(1, {}))
        await page.settle()
        await page.store({ running: false, done: 0, total: 3, startedAt: 2_000 })
        expect(page.waiting()).toBe(false)
        expect(page.text()).toContain("The check stopped before it finished. Try again.")
        await page.close()
    })

    it("waits for a slow page, and checks once when it has loaded", async () => {
        const page = await openFixIt(gated(1))
        await page.openSite()
        tab("complete")
        await pass(page, 1_000)
        tab("loading")
        await pass(page, 20_000)
        expect(page.waiting()).toBe(true)
        expect(checks()).toHaveLength(0)
        tab("complete")
        await pass(page, 6_000)
        expect(checks()).toHaveLength(1)
        await pass(page, 180_000)
        expect(checks()).toHaveLength(1)
        await page.close()
    })

    it("checks once after three minutes when the page never finishes loading", async () => {
        const page = await openFixIt(gated(1))
        await page.openSite()
        tab("loading")
        await pass(page, 179_000)
        expect(checks()).toHaveLength(0)
        await pass(page, 1_000)
        expect(checks()).toHaveLength(1)
        expect([updated.size, removed.size]).toEqual([0, 0])
        await page.close()
    })
})

describe("a check that left nothing to fix", () => {
    const clean = { checked: 1, updated: 0, failed: 0, checkedAt: 1, shortLists: {} as never, listTitles: [] }

    it("says that every title is fine only when all were read", async () => {
        expect((await openFixIt(clean)).text()).toContain("Nothing needs fixing. Every title checked fine.")
    })

    it.each([
        [{ trackingOnly: { [SITE]: 1 } }, "Source 1: 1 title updates when you open the site."],
        [{ trackingOnly: { [SITE]: 3 } }, "Source 1: 3 titles update when you open the site."],
        [{ emptyLists: { [SITE]: 1 } }, "Source 1: the chapter list of 1 title was empty at its last check."]
    ])("shows at once what the popup spoke of: %j", async (part, line) => {
        const page = await openFixIt({ ...clean, ...part })
        expect(page.text()).toContain(line)
        expect(page.text()).not.toContain("Every title checked fine")
        const notes = [...document.querySelectorAll("details")].find(({ textContent }) => textContent?.includes(line))
        expect(notes?.open).toBe(true)
    })
})
