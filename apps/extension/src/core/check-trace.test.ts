import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import {
    beginTrace,
    endTrace,
    savedTraces,
    saveTraces,
    traceAnswer,
    traceGaveUp,
    traceLinks,
    traceList,
    traceLook,
    traceStep,
    traceTab,
    traceTabFailure
} from "./check-trace"

const numbers = (...sortKeys: number[]) => sortKeys.map(sortKey => ({ sortKey }))
const ADDRESS = "https://reader.example/manga/moon"
const MINUTE = 60_000
const passes = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => {
    fakeBrowser.reset()
    vi.stubGlobal("browser", fakeBrowser)
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 1) })
})
afterEach(() => void vi.useRealTimers())

describe("what a check of a title went through", () => {
    it("is kept as steps with the seconds since it began, the same step only once", async () => {
        beginTrace("t1", "s1")
        await traceAnswer(Promise.resolve({ status: 403 }))
        traceTab(ADDRESS)
        passes(3000)
        traceStep("page loaded", ADDRESS)
        for (let n = 0; n < 3; n++) {
            passes(2000)
            traceStep("bot check on the page", ADDRESS)
        }
        traceLinks("<a href='/x'>x</a> <article> <A\nhref='/y'>y</A>")
        traceGaveUp("challenge")
        expect(endTrace()).toBe("challenge")
        await saveTraces()

        const { sites, titles } = await savedTraces()
        expect(sites["s1"]).toEqual({
            at: Date.now(),
            mangaId: "t1",
            seconds: 9,
            why: "challenge",
            steps: [
                "answered 403 (0 s)",
                "opened in a tab (0 s)",
                "page loaded (3 s)",
                "bot check on the page x3 (9 s)",
                "2 links on the page (9 s)"
            ]
        })
        expect(titles["t1"]).toEqual({ at: Date.now(), why: "challenge" })
        expect(JSON.stringify(await fakeBrowser.storage.local.get())).not.toContain("reader.example")
    })

    it("leaves out a tab that something else opened meanwhile, and what comes after its end", async () => {
        traceStep("before any check")
        beginTrace("t1", "s1")
        traceStep("page loaded", "https://reader.example/other")
        traceTab(ADDRESS)
        traceTabFailure(new Error("Tab load timed out"))
        traceGaveUp("timeout")
        endTrace()
        traceStep("late")
        await saveTraces()
        expect((await savedTraces()).sites["s1"]!.steps).toEqual([
            "opened in a tab (0 s)",
            "the page never finished loading (0 s)"
        ])
    })

    it("keeps the list that was read last when the next check gives up", async () => {
        beginTrace("t1", "s1")
        traceList(numbers(1, 2, 116, Infinity))
        endTrace()
        await saveTraces()
        const read = Date.now()
        passes(MINUTE)
        beginTrace("t1", "s1")
        traceGaveUp("http-502")
        endTrace()
        await saveTraces()
        expect((await savedTraces()).titles["t1"]).toEqual({
            at: Date.now(),
            why: "http-502",
            listAt: read,
            count: 4,
            first: 1,
            last: 116,
            below: 2
        })
    })

    it("keeps the title a site gave up on over the next one that went well right after it", async () => {
        const check = async (id: string, cause?: string) => {
            beginTrace(id, "s1")
            if (cause) traceGaveUp(cause)
            else traceList(numbers(1))
            endTrace()
            await saveTraces()
            passes(40 * MINUTE)
        }
        await check("t1", "timeout")
        await check("t2")
        expect((await savedTraces()).sites["s1"]!.mangaId).toBe("t1")
        await check("t3")
        expect((await savedTraces()).sites["s1"]!.mangaId).toBe("t3")
    })

    it("tells a bot check that passed and a list that came late from what was there at once", async () => {
        const seen = async (...looks: Parameters<typeof traceLook>[0][]) => {
            beginTrace("t1", "s1")
            traceTab(ADDRESS)
            for (const look of looks) traceLook(look, ADDRESS)
            traceList(numbers(1))
            endTrace()
            await saveTraces()
            return (await savedTraces()).sites["s1"]!.steps.slice(1, -1).map(step => step.replace(/ \(.*/, ""))
        }
        expect(await seen("shown")).toEqual([])
        expect(await seen("check", "gone", "shown")).toEqual([
            "bot check on the page",
            "the page was being replaced",
            "bot check passed by itself"
        ])
        expect(await seen("bare", "bare", "shown")).toEqual(["list not there yet x2", "the list came late"])
    })

    it("keeps what a site was asked last when a title only waits for its turn", async () => {
        beginTrace("t1", "s1")
        traceList(numbers(1, 2))
        endTrace()
        beginTrace("t2", "s1")
        traceStep("no page opened for it this time")
        endTrace()
        await saveTraces()
        const { sites, titles } = await savedTraces()
        expect(sites["s1"]!.mangaId).toBe("t1")
        expect(titles["t2"]).toEqual({ at: Date.now() })
    })

    it("keeps the title a site gave up on when others are read after it in the same check", async () => {
        beginTrace("t1", "s1")
        traceGaveUp("challenge")
        endTrace()
        beginTrace("t2", "s1")
        traceList(numbers(1, 2))
        endTrace()
        await saveTraces()
        expect((await savedTraces()).sites["s1"]!.mangaId).toBe("t1")
    })
})
