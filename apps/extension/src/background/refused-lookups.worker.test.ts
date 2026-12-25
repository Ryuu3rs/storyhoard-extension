import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startFirefox } from "../test-support/fake-firefox"
import { quiet, type SavedDevice } from "../test-support/whole-worker"

// After a browser start StoryHoard asks AniList for the genres and status of every title that needs them, and a minute
// later an AniList sync may ask too. Then AniList can have too many requests and refuse one. That is no answer about
// the title, which a week without another try is for.

const load = () => import("../../entrypoints/background")
const DAY = 24 * 60 * 60_000
const sites = Array.from({ length: 5 }, (_, n) => siteOf("plain", `lookup-${n}`, "lookup.example"))
const web = { page: webOf(sites, () => sites[0]!.before) }

// Answers the search for each title with "not known", but for the first `refused` after the second.
function anilist(refused: number): string[] {
    const others = globalThis.fetch
    const asked: string[] = []
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
        const { hostname } = new URL(input instanceof Request ? input.url : String(input))
        if (hostname !== "graphql.anilist.co") return others(input as string, init)
        const { variables } = JSON.parse(String(init?.body)) as { variables: { search: string } }
        const turn = asked.push(variables.search)
        return turn > 2 && turn <= 2 + refused
            ? new Response("{}", { status: 429, headers: { "Retry-After": "60" } })
            : new Response(JSON.stringify({ data: { Page: { media: [] } } }), { status: 200 })
    })
    return asked
}

async function browserStarts(device: SavedDevice, refused: number) {
    const worker = await startFirefox(load, web, { device, at: device.at + DAY })
    const asked = anilist(refused)
    await worker.tell("runtime.onStartup")
    for (let looks = 0; looks < 10; looks++) await quiet()
    return { worker, asked }
}

beforeEach(() => {
    vi.stubEnv("BROWSER", "firefox")
    vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.unstubAllEnvs())

describe("a title AniList refused to look up", { timeout: 60_000 }, () => {
    it("is asked for again after the next browser start, and only that one", async () => {
        const first = await startFirefox(load, web, {})
        for (const site of sites) {
            const url = site.at(site.before[0]![0])
            await first.visit(url)
            await first.add(url)
        }

        const { worker, asked } = await browserStarts(await first.save(), 2)
        expect(asked).toHaveLength(sites.length)
        const device = await worker.save()
        const rows = device.databases.flatMap(({ stores }) => stores.find(({ name }) => name === "manga")?.rows ?? [])
        const left = (rows as LibraryManga[]).filter(row => row.metadataUpdatedAt === undefined)
        expect(left.map(row => row.title).sort()).toEqual(asked.slice(2, 4).sort())

        const next = await browserStarts(device, 0)
        expect(next.asked.sort()).toEqual(asked.slice(2, 4).sort())
    })
})
