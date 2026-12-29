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
})
