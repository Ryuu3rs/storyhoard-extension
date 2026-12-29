import { afterEach, describe, expect, it, vi } from "vitest"
import { siteOf } from "../test-support/script-lists"
import { startWorker } from "../test-support/whole-worker"

const load = () => import("../../entrypoints/background")
const { web } = siteOf({})
const opensTabs = { ...web, rendered: () => undefined }
const changes = (pages: string[]) => pages.filter(url => url.includes("/releases/tag/"))

afterEach(() => vi.unstubAllEnvs())

describe("an update with the option to see its changes", { timeout: 60_000 }, () => {
    it.each(["chrome", "firefox"])("opens them only when it is on (%s)", async kind => {
        vi.stubEnv("BROWSER", kind)
        const plain = await startWorker(load, opensTabs)
        await plain.updated()
        expect(changes(plain.openedPages)).toEqual([])

        const asked = await startWorker(load, opensTabs)
        await asked.ask({ type: "settings:update", settings: { showChangesAfterUpdate: true } })
        await asked.updated()
        expect(changes(asked.openedPages)).toEqual([
            "https://github.com/Ryuu3rs/storyhoard-extension/releases/tag/v0.0.0"
        ])
    })

    it.each(["chrome", "firefox"])("opens nothing when a first install is reloaded by hand (%s)", async kind => {
        vi.stubEnv("BROWSER", kind)
        const fresh = await startWorker(load, opensTabs)
        await fresh.tell("runtime.onInstalled", { reason: "install" })
        await fresh.ask({ type: "settings:update", settings: { showChangesAfterUpdate: true } })
        await fresh.updated()
        expect(changes(fresh.openedPages)).toEqual([])
    })

    it("opens them when Firefox put the update in at its start without a word", async () => {
        vi.stubEnv("BROWSER", "firefox")
        const before = await startWorker(load, opensTabs)
        await before.ask({ type: "settings:update", settings: { showChangesAfterUpdate: true } })
        const device = await before.save()
        device.storage["ranVersion"] = { version: "0.0.1", done: true }
        device.storage["changesSeenFor"] = "0.0.1"
        const worker = await startWorker(load, opensTabs, device)
        await worker.tell("runtime.onStartup")
        expect(changes(worker.openedPages)).toHaveLength(1)
        const again = await startWorker(load, opensTabs, await worker.save())
        await again.tell("runtime.onStartup")
        expect(changes(again.openedPages)).toEqual([])
    })
})
