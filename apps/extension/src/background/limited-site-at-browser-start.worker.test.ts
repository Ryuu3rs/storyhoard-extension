import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { quiet, startWorker, type Web } from "../test-support/whole-worker"

// A site that answered "too many requests" is left alone until the pause it asked for is over, also when the browser is
// started again meanwhile and titles still have no cover.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const MINUTE = 60_000
const SERIES = ["tower", "garden", "harbor"]
const at = (slug: string, n?: number) => `https://reader.example/manga/${slug}${n ? `/chapter-${n}` : ""}`

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

it("is not asked for covers at the start of the browser", async () => {
    let isLimited = false
    const asked: string[] = []
    const web: Web = {
        page: url => {
            if (url.startsWith("https://reader.example/")) asked.push(new URL(url).pathname)
            if (isLimited) return { title: "", links: [], status: 429 }
            const slug = SERIES.find(slug => url.startsWith(at(slug)))
            if (!slug) return undefined
            const links = [1, 2, 3].map(n => ({ href: at(slug, n), text: `Chapter ${n}` }))
            return url === at(slug)
                ? { title: slug, links }
                : { title: `${slug} Chapter 1`, links: [{ href: at(slug), text: slug }], reader: true }
        }
    }
    const worker = await startWorker(ENTRY, web, { at: NOW, databases: [], storage: {} })
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at("tower", 1))
    await worker.add(at("tower", 1))
    for (const slug of SERIES) await worker.visit(at(slug, 1))
    isLimited = true
    await worker.check(3 * 24 * 60)
    const saved = await worker.save()
    expect(asked.length).toBeGreaterThan(0)

    asked.length = 0
    // A worker starts an hour after the time it is given.
    const next = await startWorker(ENTRY, web, { ...saved, at: saved.at - 55 * MINUTE })
    await next.tell("runtime.onStartup")
    await next.save()
    expect(asked).toEqual([])
})
