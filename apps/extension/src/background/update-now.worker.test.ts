import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { moveClockTo } from "../test-support/skip-pauses"
import { quiet, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// "Update now" in the app, on the real background. The reload it ends in cuts off whatever still runs, so it may only
// come once every import, restore and sync a page asked for is answered.

const load = () => import("../../entrypoints/background")
const arrive = ["runtime.onUpdateAvailable", { version: "9.9.9" }] as const
const INSTALL = { type: "extension-update:install" }
const MINUTE = 60_000

const site = siteOf("plain", "update-now")
const url = site.at(site.before[0]![0])
const account = new FakeAccount()
const web = {
    page: webOf([site], () => site.before),
    api: (address: URL, init: RequestInit | undefined) => accountAnswer(account, address, init)
}

const events: string[] = []
const reload = vi.fn(() => void events.push("reload"))
// While held, nothing that reads the stored settings gets any further.
let held: Promise<void> | undefined
const storage = new Proxy(fakeBrowser.storage.local, {
    get: (area, key) =>
        key === "get"
            ? async (...keys: Parameters<typeof area.get>) => {
                  await held
                  return area.get(...keys)
              }
            : Reflect.get(area, key)
})
const hold = () => {
    let release = () => {}
    held = new Promise(resolve => {
        release = () => {
            held = undefined
            resolve()
        }
    })
    return release
}
const start = (device?: SavedDevice, apis: Record<string, unknown> = {}) =>
    startWorker(load, web, device, { "runtime.reload": reload, "storage.local": storage, ...apis })

beforeEach(() => {
    held = undefined
    events.length = 0
    reload.mockClear()
})

describe("Update now", { timeout: 60_000 }, () => {
    it("does nothing when no update waits", async () => {
        const worker = await start()
        expect(await worker.ask(INSTALL)).toEqual({ started: false })
        expect(reload).not.toHaveBeenCalled()
    })

    it("installs at once when nothing runs, also when two pages ask together", async () => {
        const worker = await start()
        await worker.tell(...arrive)
        expect(await Promise.all([worker.ask(INSTALL), worker.ask(INSTALL)])).toEqual([
            { started: true },
            { started: true }
        ])
        expect(reload).toHaveBeenCalled()
    })

    const requests: [string, (worker: WholeWorker) => Promise<{ type: string } & Record<string, unknown>>][] = [
        [
            "an import",
            async worker => ({
                type: "data:import",
                envelope: await worker.ask({ type: "data:export" }),
                resolutions: {}
            })
        ],
        [
            "a restore",
            async worker => {
                const envelope = await worker.ask({ type: "data:export" })
                await worker.ask({ type: "data:import", envelope, resolutions: {} })
                const [backup] = await worker.ask<{ id: number }[]>({ type: "data:backup:list" })
                return { type: "data:backup:restore", id: backup!.id }
            }
        ],
        [
            "a sync",
            async worker => {
                await worker.ask({ type: "account:link", token: "made-up-token" })
                return { type: "account:sync" }
            }
        ]
    ]
    it.each(requests)("waits for %s, and says so when it takes too long", async (_name, prepare) => {
        const worker = await start()
        await worker.visit(url)
        await worker.add(url)
        const request = await prepare(worker)
        await worker.tell(...arrive)
        const run = () => worker.ask(request).then(() => void events.push("answered"))

        let release = hold()
        let pending = run()
        expect(await worker.ask(INSTALL)).toEqual({ started: false })
        expect(events).toEqual([])
        release()
        await pending
        expect(events).toEqual(["answered"])

        release = hold()
        pending = run()
        const asked = worker.ask(INSTALL)
        release()
        expect(await asked).toEqual({ started: true })
        await pending
        expect(events).toEqual(["answered", "answered", "reload"])
    })

    const holdPages = () => {
        const load = globalThis.fetch
        let release = () => {}
        const loaded = new Promise<void>(resolve => (release = resolve))
        vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
            await loaded
            return load(...request)
        })
        return release
    }
    const next = site.at(site.before[1]![0])
    const work: [string, () => () => void, (worker: WholeWorker) => Promise<unknown>][] = [
        ["a chapter visit that has just begun", hold, worker => worker.visit(next)],
        ["a chapter visit whose page is still being read", holdPages, worker => worker.visit(next)],
        ["a sync an alarm began", holdPages, worker => worker.tell("alarms.onAlarm", { name: "account-sync" })]
    ]
    it.each(work)("waits for %s", async (_name, holdBack, begin) => {
        // The first thing a visit asks for, before anything records it.
        const getBadgeText = async () => {
            await held
            return ""
        }
        const worker = await start(undefined, { "action.getBadgeText": getBadgeText })
        await worker.visit(url)
        await worker.add(url)
        await worker.ask({ type: "account:link", token: "made-up-token" })
        await worker.tell(...arrive)
        const release = holdBack()
        await begin(worker)
        expect(await worker.ask(INSTALL)).toEqual({ started: false })
        expect(reload).not.toHaveBeenCalled()

        release()
        expect(await worker.ask(INSTALL)).toEqual({ started: true })
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it("waits for an account sync the AniList sync began, also when that went on without it", async () => {
        // On the clock of the pauses, which are skipped.
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
            const control = new AbortController()
            const step = (left: number) => void setTimeout(() => (left > 0 ? step(left - 1000) : control.abort()), 1000)
            step(ms)
            return control.signal
        })
        const worker = await start()
        await worker.visit(url)
        await worker.add(url)
        await worker.ask({ type: "account:link", token: "made-up-token" })
        const { updateAccountProfile } = await import("../features/account-sync/account")
        await updateAccountProfile({ autoSync: true })
        const { getAniListConfig, setAniListConfig } = await import("../features/anilist/anilist")
        await setAniListConfig({ token: "made-up", autoSync: true, viewerName: "made-up" })
        await worker.tell(...arrive)

        const others = globalThis.fetch
        let release = () => {}
        const answered = new Promise<void>(resolve => (release = resolve))
        vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
            if (String(request[0]).includes("/api/sync/")) await answered
            return others(...request)
        })
        await worker.tell("alarms.onAlarm", { name: "anilist-sync" })
        for (let looks = 0; looks < 8; looks++) await quiet()
        expect((await getAniListConfig()).syncedFrom, "the AniList sync went on and is done").toBeDefined()
        expect(await worker.ask(INSTALL)).toEqual({ started: false })
        expect(reload).not.toHaveBeenCalled()

        release()
        expect(await worker.ask(INSTALL)).toEqual({ started: true })
        timeout.mockRestore()
    })

    it("goes on with the check it stopped when it gives up, and every new chapter is announced", async () => {
        const sites = ["a", "b", "c", "d"].map(name => siteOf("plain", `resumed-${name}`))
        let listed = site.before
        const pages = webOf(sites, () => listed)
        let onList = () => {}
        const alarms = new Map<string, unknown>()
        const notices: string[] = []
        let chapter = ""
        const worker = await startWorker(
            load,
            {
                page: address => {
                    if (!address.includes("/chapter-")) onList()
                    return pages(address)
                }
            },
            undefined,
            {
                "runtime.reload": reload,
                "alarms.create": async (name: string, info: unknown) => void alarms.set(name, info),
                "notifications.create": async (_id: string, { message }: { message: string }) =>
                    void notices.push(message),
                "tabs.create": async () => ({ id: 99 }),
                "tabs.get": async (id: number) =>
                    id === 99 ? { id, status: "loading" } : { id, url: chapter, status: "complete" }
            }
        )
        for (const one of sites) {
            chapter = one.at(one.before[0]![0])
            await worker.visit(chapter)
            await worker.add(chapter)
        }
        await worker.check()
        await worker.tell(...arrive)
        moveClockTo(Date.now() + 25 * 60 * MINUTE)
        listed = [...site.before, ...site.after]
        alarms.clear()

        const { fetchChapterHtmlViaTab } = await import("../features/sources/tab-fetch")
        const hidden = fetchChapterHtmlViaTab("https://hidden.example/manga/demo/chapter-1")
        let asked: Promise<unknown> | undefined
        onList = () => void (asked ??= worker.ask(INSTALL))
        await worker.tell("alarms.onAlarm", { name: "check-manga-updates" })
        expect(await asked).toEqual({ started: false })
        expect(reload).not.toHaveBeenCalled()
        expect(notices.join().split(",").length).toBeLessThan(sites.length)
        expect(alarms.get("check-manga-updates-continue")).toEqual({ delayInMinutes: 1 })

        await worker.tell("tabs.onUpdated", 99, { status: "complete" }, { id: 99, url: "https://hidden.example/" })
        await hidden
        await worker.tell("alarms.onAlarm", { name: "check-manga-updates-continue" })
        await quiet()
        expect(notices.join(", ").split(", ").sort()).toEqual(sites.map(({ title }) => title))
    })

    it("stops a running check at the next title and waits for its end", async () => {
        const others = [siteOf("plain", "second"), siteOf("plain", "third"), siteOf("plain", "fourth")]
        const pages = webOf([site, ...others], () => site.before)
        const lists: string[] = []
        let onList = () => {}
        const worker = await startWorker(
            load,
            {
                page: address => {
                    if (!address.includes("/chapter-")) {
                        lists.push(address)
                        onList()
                    }
                    return pages(address)
                }
            },
            undefined,
            { "runtime.reload": reload }
        )
        for (const one of [site, ...others]) {
            const chapter = one.at(one.before[0]![0])
            await worker.visit(chapter)
            await worker.add(chapter)
        }
        await worker.tell(...arrive)
        lists.length = 0

        let asked: Promise<unknown> | undefined
        let progress: Promise<Record<string, unknown>> | undefined
        reload.mockImplementationOnce(() => void (progress = fakeBrowser.storage.local.get("updateProgress")))
        onList = () => void (asked ??= worker.ask(INSTALL))
        await worker.ask({ type: "updates:check" })
        await quiet()

        expect(await asked).toEqual({ started: true })
        expect(await progress).toMatchObject({ updateProgress: { running: false } })
        expect(lists.length).toBeLessThan(4)
    })
})

describe("the app after an update that was asked for", { timeout: 60_000 }, () => {
    async function askedFor() {
        const worker = await start()
        await worker.tell(...arrive)
        await worker.ask(INSTALL)
        return worker.save()
    }
    const opened = vi.fn(async () => ({ id: 9 }))
    // startWorker starts a saved device an hour later.
    const startAfter = (device: SavedDevice, minutes: number) =>
        start({ ...device, at: device.at + (minutes - 60) * MINUTE }, { "tabs.create": opened })
    beforeEach(() => opened.mockClear())

    it("opens again, once", async () => {
        const worker = await startAfter(await askedFor(), 1)
        await worker.updated()
        expect(opened.mock.calls).toEqual([[{ url: "chrome-extension://storyhoard/app.html" }]])
        await worker.updated()
        expect(opened).toHaveBeenCalledTimes(1)
    })

    it("does not open when the update went in much later", async () => {
        const worker = await startAfter(await askedFor(), 11)
        await worker.updated()
        expect(opened).not.toHaveBeenCalled()
    })

    it("does not open after an update that went in by itself", async () => {
        const worker = await start(undefined, { "tabs.create": opened })
        await worker.updated()
        expect(opened).not.toHaveBeenCalled()
    })
})
