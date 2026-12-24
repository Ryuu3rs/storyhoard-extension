import { afterEach, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startWorker } from "../test-support/whole-worker"

// An update that is downloaded and held back, on the real background: what goes on meanwhile, and when it goes in.

const load = () => import("../../entrypoints/background")
const arrive = ["runtime.onUpdateAvailable", { version: "9.9.9" }] as const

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
