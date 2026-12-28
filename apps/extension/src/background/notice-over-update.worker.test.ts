import { beforeEach, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// Firefox closes the notices of a version it replaces, and the chapters a notice names are stored as known by then. So
// a "new chapters" notice the reader has not seen must be there again once the update went in.

const load = () => import("../../entrypoints/background")
const MINUTE = 60_000
const NOTICE = "amr-new-chapters"

const site = siteOf("plain", "notice")
const url = site.at(site.before[0]![0])
let listed = site.before
const web = { page: webOf([site], () => listed) }

type Notice = { title: string; message: string }
const tray = new Map<string, Notice>()
const shown = vi.fn()
const reload = vi.fn(() => tray.clear())
let pages: string[] = []
const firefox = {
    "runtime.reload": reload,
    "runtime.getContexts": async () => ["BACKGROUND", ...pages].map(contextType => ({ contextType })),
    "notifications.create": async (id: string, notice: Notice) => {
        shown(notice.message)
        tray.set(id, notice)
    },
    "notifications.getAll": async () => Object.fromEntries(tray)
}

beforeEach(() => {
    vi.stubEnv("BROWSER", "firefox")
    vi.spyOn(console, "error").mockImplementation(() => {})
    tray.clear()
    pages = []
    listed = site.before
    reload.mockClear()
    shown.mockClear()
})

// A check has found a new chapter and shown the notice, and an update has arrived.
async function noticed(apis: Record<string, unknown> = {}): Promise<WholeWorker> {
    const worker = await startWorker(load, web, undefined, { ...firefox, ...apis })
    await worker.visit(url)
    await worker.add(url)
    await worker.check()
    listed = [...site.before, ...site.after]
    await worker.check()
    expect([...tray]).toMatchObject([[NOTICE, { title: "New chapter available", message: site.title }]])
    await worker.tell("runtime.onUpdateAvailable", { version: "9.9.9" })
    shown.mockClear()
    return worker
}
// startWorker starts a saved device an hour later.
async function newVersion(device: SavedDevice, minutes = 1): Promise<WholeWorker> {
    const worker = await startWorker(load, web, { ...device, at: device.at + (minutes - 60) * MINUTE }, firefox)
    await worker.updated()
    return worker
}

const installs: [string, (worker: WholeWorker) => Promise<unknown>][] = [
    ["by itself", worker => worker.sleeps()],
    ['with "Update now"', worker => worker.ask({ type: "extension-update:install" })]
]

describe("a notice of new chapters when an update goes in", { timeout: 60_000 }, () => {
    it.each(installs)("%s: is shown again, once", async (_how, install) => {
        const old = await noticed()
        await install(old)
        expect(reload).toHaveBeenCalledTimes(1)
        expect(tray.size).toBe(0)

        const worker = await newVersion(await old.save())
        expect(shown.mock.calls).toEqual([[site.title]])
        expect([...tray]).toMatchObject([[NOTICE, { title: "New chapter available", message: site.title }]])

        await worker.updated()
        expect(shown).toHaveBeenCalledTimes(1)
    })

    it.each(installs)("%s: is not shown when the reader has closed it", async (_how, install) => {
        const old = await noticed()
        // An earlier sleep found a StoryHoard page open and left the update waiting.
        pages = ["TAB"]
        await old.sleeps()
        expect(reload).not.toHaveBeenCalled()
        pages = []
        tray.clear()
        await install(old)
        expect(reload).toHaveBeenCalledTimes(1)
        await newVersion(await old.save())
        expect(shown).not.toHaveBeenCalled()
    })

    it("is not shown when notices were turned off meanwhile", async () => {
        const old = await noticed()
        await old.ask({ type: "settings:update", settings: { notifyNewChapters: false } })
        await old.sleeps()
        await newVersion(await old.save())
        expect(shown).not.toHaveBeenCalled()
    })

    it("is not shown when the update went in much later", async () => {
        const old = await noticed()
        await old.sleeps()
        await newVersion(await old.save(), 11)
        expect(shown).not.toHaveBeenCalled()
    })

    it.each([
        ["the browser does not say what it reads", { "notifications.getAll": async () => ({ [NOTICE]: true }) }],
        ["the browser has no list of notices", { "notifications.getAll": undefined }],
        ["asking for it fails", { "notifications.getAll": () => Promise.reject(new Error("no answer")) }]
    ])("does not hold the update back when %s", async (_case, apis) => {
        const old = await noticed(apis)
        await old.sleeps()
        expect(reload).toHaveBeenCalledTimes(1)
        await newVersion(await old.save())
        expect(shown).not.toHaveBeenCalled()
    })
})
