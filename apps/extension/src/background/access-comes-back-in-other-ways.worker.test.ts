import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import { quiet, rowsOf, startWorker, type Web } from "../test-support/whole-worker"

// Access to sites changes in more ways than by one site's switch: a site is added or turned on at the moment its access
// comes, all sites are allowed at once, and the browser can tell of one change twice.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
const ORIGIN = "https://reader.example/*"
const ALL = "https://*/*"
const NUMBERS = [1, 2, 3, 4, 5, 6]
const at = (n: number) => `https://reader.example/manga/tower/chapter-${n}`
type Title = { id: string; sourceId: string; lastReadChapterNumber?: number }

const web: Web = {
    page: url => {
        if (new URL(url).pathname === "/manga/tower")
            return { title: "Tower", links: NUMBERS.map(n => ({ href: at(n), text: `Chapter ${n}` })) }
        const n = NUMBERS.find(n => at(n) === url)
        return n
            ? { title: `Tower Chapter ${n}`, links: [{ href: "/manga/tower", text: "Tower" }], reader: true }
            : undefined
    }
}

beforeEach(quiet)

function browserWith(...origins: string[]) {
    const held = new Set(origins)
    const covers = (origin: string) => held.has(origin) || held.has(ALL)
    const apis = {
        "permissions.contains": async ({ origins = [] }: { origins?: string[] }) => origins.every(covers),
        "permissions.request": async () => false,
        "permissions.getAll": async () => ({ origins: [...held], permissions: [] })
    }
    return { held, apis: apis as never }
}

it("adds a site once when the browser tells of its access twice meanwhile", async () => {
    const { apis } = browserWith(ORIGIN)
    const worker = await startWorker(ENTRY, web, { at: NOW, databases: [], storage: {} }, apis)
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at(1))
    const added = worker.add(at(1))
    const told = [1, 2].map(() => worker.tell("permissions.onAdded", { origins: [ORIGIN] }))
    expect(await added).toMatchObject({ ok: true })
    await Promise.all(told)
    await worker.visit(at(2))
    const saved = await worker.save()
    expect(rowsOf(saved, "archProfiles").filter(row => (row as Title).id === "reader.example")).toHaveLength(1)
    expect(rowsOf<Title>(saved, "manga")).toMatchObject([{ sourceId: "reader.example", lastReadChapterNumber: 2 }])
})

it.each([false, true])(
    "leaves a site off that was taken back when all sites are allowed (restart: %s)",
    async restart => {
        const { held, apis } = browserWith(ORIGIN)
        let worker = await startWorker(ENTRY, web, { at: NOW, databases: [], storage: {} }, apis)
        await worker.tell("runtime.onInstalled", { reason: "install" })
        await worker.visit(at(1))
        await worker.add(at(1))
        await worker.visit(at(1))
        held.delete(ORIGIN)
        await worker.tell("permissions.onRemoved", { origins: [ORIGIN] })
        if (restart) {
            worker = await startWorker(ENTRY, web, { ...(await worker.save()), at: NOW + 2 * DAY }, apis)
            await worker.tell("runtime.onStartup")
        }
        held.add(ALL)
        await worker.tell("permissions.onAdded", { origins: [ALL] })
        const before = (await worker.check()).status
        expect(before).toMatchObject({ checked: 0, relinkTitles: [{ reason: "site-off" }] })
        held.add(ORIGIN)
        await worker.tell("permissions.onAdded", { origins: [ORIGIN] })
        const after = (await worker.check()).status
        expect(after).toMatchObject({ checked: 1, failed: 0 })
    }
)
