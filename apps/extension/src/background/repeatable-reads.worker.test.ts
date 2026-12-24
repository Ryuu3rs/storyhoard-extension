import { beforeAll, describe, expect, it, vi } from "vitest"
import { FORMS, siteOf, webOf } from "../test-support/chapter-sites"
import { startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"
import { mayAskTwice, SHARED_FETCHES, STORED_READS } from "../ui/repeatable-reads"

// A page may send these twice, so a second one must change nothing the real background stores and call no site again.

const site = siteOf(Object.keys(FORMS)[0]!, "chapter")
const chapter = site.at(site.before[2]![0])
const page = webOf(
    [site],
    () => site.before,
    () => true
)

const ENTRY = () => import("../../entrypoints/background")

let worker: WholeWorker
let before: SavedDevice

const stored = ({ databases, storage }: SavedDevice) => ({ databases, storage })
const requestFor = (type: string) => ({ type, ...(type === "library:rows" ? { ids: [] } : {}) })

beforeAll(async () => {
    worker = await startWorker(ENTRY, { page })
    await worker.visit(chapter)
    expect(await worker.add(chapter)).toMatchObject({ ok: true })
    await worker.visit(chapter)
    await worker.ask({ type: "library:quick-add", anilistId: 7, title: "Harbor of Glass", mode: "planning" })
    await worker.ask({ type: "library:quick-add", anilistId: 8, title: "Lantern of Salt", mode: "read" })
    expect(await worker.ask({ type: "library:list" })).toHaveLength(3)
    before = await worker.save()
}, 60_000)

describe("a read that a page may send twice", () => {
    it.each([...STORED_READS])(
        "%s leaves everything stored as it was and calls no site",
        async type => {
            const fetched = vi.spyOn(globalThis, "fetch")
            const [first, second] = await Promise.all([worker.ask(requestFor(type)), worker.ask(requestFor(type))])
            expect(second).toEqual(first)
            expect(stored(await worker.save())).toEqual(stored(before))
            expect(fetched).not.toHaveBeenCalled()
            fetched.mockRestore()
        },
        30_000
    )

    it.each([...SHARED_FETCHES])(
        "%s fetches as often for two at once as for one, and changes no title",
        async type => {
            const runs: { fetches: number; databases: unknown }[] = []
            for (const asks of [1, 2]) {
                const next = await startWorker(ENTRY, { page, api: () => ({}) }, before)
                const answer = globalThis.fetch
                const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (...asked) => {
                    await new Promise(resolve => setTimeout(resolve, 50))
                    return answer(...asked)
                })
                await Promise.all(Array.from({ length: asks }, () => next.ask({ type })))
                const { databases } = await next.save()
                runs.push({ fetches: fetched.mock.calls.length, databases })
                fetched.mockRestore()
            }
            expect(runs[0]!.fetches).toBeGreaterThan(0)
            expect(runs[1]).toEqual(runs[0])
        },
        60_000
    )

    it("is never a write, nor a refresh the reader forced", () => {
        expect(mayAskTwice({ type: "suggestions:get" })).toBe(true)
        expect(mayAskTwice({ type: "suggestions:get", force: true })).toBe(false)
        expect(mayAskTwice({ type: "settings:update", settings: {} })).toBe(false)
        expect(mayAskTwice({ type: "handoff:confirm" })).toBe(false)
    })
})
