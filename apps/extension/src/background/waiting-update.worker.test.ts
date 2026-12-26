import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startWorker, type Web } from "../test-support/whole-worker"

// An update that is downloaded and held back, on the real background: what goes on meanwhile, and when it goes in.

const load = () => import("../../entrypoints/background")
const arrive = ["runtime.onUpdateAvailable", { version: "9.9.9" }] as const
const NO_PAGES: Web = { page: () => undefined }

afterEach(() => vi.unstubAllEnvs())

describe("while an update waits", { timeout: 60_000 }, () => {
    it("still finds new chapters", async () => {
        const site = siteOf("plain", "waiting")
        let listed = site.before
        const worker = await startWorker(load, { page: webOf([site], () => listed) })
        const url = site.at(site.before[0]![0])
        await worker.visit(url)
        await worker.add(url)
        await worker.check()

        await worker.tell(...arrive)
        listed = [...site.before, ...site.after]
        const { announced } = await worker.check()

        expect(announced).toEqual([site.title])
    })
})

describe("when Firefox is about to stop the idle background", { timeout: 60_000 }, () => {
    const reload = vi.fn()
    let open: string[] | Error
    const browserApis = {
        "runtime.reload": reload,
        "runtime.getContexts": async () => {
            if (open instanceof Error) throw open
            return ["BACKGROUND", ...open].map(contextType => ({ contextType }))
        }
    }
    beforeEach(() => {
        reload.mockClear()
        open = []
        vi.stubEnv("BROWSER", "firefox")
        vi.spyOn(console, "error").mockImplementation(() => {})
    })
    const start = (apis: Record<string, unknown> = {}) =>
        startWorker(load, NO_PAGES, undefined, { ...browserApis, ...apis })

    it("installs a waiting update, before the background is stopped", async () => {
        const worker = await start()
        await worker.tell(...arrive)
        expect(reload, "an update that arrives is not installed at once").not.toHaveBeenCalled()
        await worker.sleeps()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it("does nothing when no update waits", async () => {
        const worker = await start()
        await worker.sleeps()
        expect(reload).not.toHaveBeenCalled()
    })

    it.each(["TAB", "POPUP", "SIDE_PANEL"])(
        "leaves an open StoryHoard page alone (%s), and installs later",
        async page => {
            const worker = await start()
            await worker.tell(...arrive)
            open = [page]
            await worker.sleeps()
            await worker.sleeps()
            expect(reload).not.toHaveBeenCalled()

            open = []
            await worker.sleeps()
            expect(reload).toHaveBeenCalledTimes(1)
        }
    )

    it.each([
        ["the browser does not know getContexts", { "runtime.getContexts": undefined }],
        ["asking for the open pages fails", { "runtime.getContexts": () => Promise.reject(new Error("no answer")) }]
    ])("does not reload when %s", async (_case, apis) => {
        const worker = await start(apis)
        await worker.tell(...arrive)
        await worker.sleeps()
        expect(reload).not.toHaveBeenCalled()
    })

    it("waits for the end of a hidden tab, which nothing would close after a reload", async () => {
        const worker = await start({
            "tabs.create": async () => ({ id: 99 }),
            "tabs.get": async () => ({ id: 99, status: "loading" })
        })
        await worker.tell(...arrive)
        const { fetchChapterHtmlViaTab } = await import("../features/sources/tab-fetch")
        const fetched = fetchChapterHtmlViaTab("https://hidden.example/manga/demo/chapter-1")
        await worker.sleeps()
        expect(await worker.ask({ type: "extension-update:install" })).toEqual({ started: false })
        expect(reload).not.toHaveBeenCalled()

        await worker.tell("tabs.onUpdated", 99, { status: "complete" }, { id: 99, url: "https://hidden.example/" })
        await fetched
        await worker.sleeps()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    // Firefox takes the stop back when a chapter is opened or a button in the panel is pressed meanwhile.
    it.each(["notifications.getAll", "runtime.getContexts"])(
        "leaves alone what comes in while it asks %s, and installs at the next stop",
        async question => {
            let comesIn = () => {}
            const answer = (browserApis as Record<string, unknown>)[question] as (() => Promise<unknown>) | undefined
            const worker = await start({
                [question]: async () => {
                    comesIn()
                    return (await answer?.()) ?? {}
                }
            })
            await worker.tell(...arrive)
            comesIn = () => void worker.tell("runtime.onSuspendCanceled")
            await worker.sleeps()
            expect(reload).not.toHaveBeenCalled()

            comesIn = () => {}
            await worker.sleeps()
            expect(reload).toHaveBeenCalledTimes(1)
        }
    )

    it("does not reload when the update could not be noted", async () => {
        const worker = await start()
        const set = vi.spyOn(fakeBrowser.storage.session, "set").mockRejectedValue(new Error("full"))
        await worker.tell(...arrive)
        await worker.sleeps()
        set.mockRestore()
        expect(reload).not.toHaveBeenCalled()
    })

    it("goes on checking when the installation fails and the old version stays", async () => {
        const site = siteOf("plain", "failed")
        let listed = site.before
        const worker = await startWorker(load, { page: webOf([site], () => listed) }, undefined, browserApis)
        const url = site.at(site.before[0]![0])
        await worker.visit(url)
        await worker.add(url)
        await worker.check()
        await worker.tell(...arrive)
        await worker.sleeps()
        expect(reload).toHaveBeenCalledTimes(1)

        listed = [...site.before, ...site.after]
        expect((await worker.check()).announced).toEqual([site.title])
    })
})

it("Chromium installs a waiting update by itself, so nothing reloads there", { timeout: 60_000 }, async () => {
    vi.stubEnv("BROWSER", "chrome")
    const reload = vi.fn()
    const worker = await startWorker(load, NO_PAGES, undefined, { "runtime.reload": reload })
    await worker.tell(...arrive)
    await worker.sleeps()
    expect(reload).not.toHaveBeenCalled()
})
