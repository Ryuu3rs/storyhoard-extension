import { afterEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { addedFrom, siteOf } from "../test-support/script-lists"
import { startWorker } from "../test-support/whole-worker"

// The version before told the reader that a new one is there. Once that one runs, the banner has to go at once and not
// with the next look a day later.

const load = () => import("../../entrypoints/background")
const { web } = siteOf({ lantern: { out: 5, linked: 5 } })

afterEach(() => vi.unstubAllEnvs())

describe("the banner for a new version", { timeout: 60_000 }, () => {
    it.each(["chrome", "firefox"])("is gone once that version runs (%s)", async kind => {
        vi.stubEnv("BROWSER", kind)
        const before = await startWorker(load, web)
        await addedFrom(before, "lantern", 3)
        const device = await before.save()
        device.storage["extensionUpdate"] = { available: true, latestVersion: "0.36.0", checkedAt: device.at }

        const worker = await startWorker(load, web, device)
        await worker.updated()
        const { extensionUpdate } = await fakeBrowser.storage.local.get("extensionUpdate")
        expect(extensionUpdate).toBeUndefined()
    })
})
