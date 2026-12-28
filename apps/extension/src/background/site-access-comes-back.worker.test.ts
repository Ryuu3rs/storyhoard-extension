import "fake-indexeddb/auto"
import { beforeEach, expect, it } from "vitest"
import { quiet, rowsOf, startWorker, type Web } from "../test-support/whole-worker"

// A site's access can be taken away and given back in the browser's own settings, where no page of the extension turns
// the site on again. Chapters read after that count, also when the background had started without the access.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
const ORIGIN = "https://reader.example/*"
const NUMBERS = [1, 2, 3, 4, 5, 6]
const FORMS: Record<string, (n: number) => string> = {
    "an id": n => `https://reader.example/manga/tower/chapter/${9_475_000 + n * 10}`,
    "a number": n => `https://reader.example/manga/tower/chapter-${n}`
}
type Title = { lastReadChapterNumber?: number }

beforeEach(quiet)

it.each(
    Object.keys(FORMS).flatMap(form => [
        { form, restarts: false },
        { form, restarts: true }
    ])
)("records what is read once access is back: address with $form, restarted without it: $restarts", async options => {
    const at = FORMS[options.form]!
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
    const held = new Set([ORIGIN])
    const apis = {
        "permissions.contains": async ({ origins = [] }: { origins?: string[] }) =>
            origins.every(origin => held.has(origin)),
        "permissions.request": async () => false,
        "permissions.getAll": async () => ({ origins: [...held], permissions: [] })
    }
    let worker = await startWorker(ENTRY, web, { at: NOW, databases: [], storage: {} }, apis as never)
    const positions = async () =>
        rowsOf<Title>(await worker.save(), "manga").map(({ lastReadChapterNumber }) => lastReadChapterNumber)
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at(1))
    expect(await worker.add(at(1))).toMatchObject({ ok: true })
    await worker.visit(at(1))
    expect(await positions()).toEqual([1])

    held.delete(ORIGIN)
    await worker.tell("permissions.onRemoved", { origins: [ORIGIN] })
    if (options.restarts) {
        worker = await startWorker(ENTRY, web, { ...(await worker.save()), at: NOW + 2 * DAY }, apis as never)
        await worker.tell("runtime.onStartup")
    }
    held.add(ORIGIN)
    await worker.tell("permissions.onAdded", { origins: [ORIGIN] })
    await worker.visit(at(2))
    expect(await positions()).toEqual([2])
})
