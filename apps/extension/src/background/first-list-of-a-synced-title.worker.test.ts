import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, startWorker, type Web, type WholeWorker } from "../test-support/whole-worker"

// A title is added on one device and reaches the account before anyone has read its list. The first list another device
// reads holds chapters that were there all along: none of them is news.
const ENTRY = () => import("../../entrypoints/background")
const HOST = "https://tower.example"
const NOW = Date.UTC(2026, 11, 1, 8)
const HOUR = 3_600_000

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

function world(account: FakeAccount) {
    let last = 6
    const page: Web["page"] = url => {
        const { pathname } = new URL(url)
        const numbers = Array.from({ length: last }, (_, i) => i + 1)
        if (pathname === "/series/tower")
            return {
                title: "Glass Tower",
                links: numbers.map(n => ({ href: `/series/tower/chapter-${n}`, text: `Chapter ${n}` }))
            }
        const n = numbers.find(n => pathname === `/series/tower/chapter-${n}`)
        const links = [{ href: "/series/tower", text: "Glass Tower" }]
        return n === undefined ? undefined : { title: `Glass Tower Chapter ${n}`, links, reader: true }
    }
    const web: Web = { page, api: (url, init) => accountAnswer(account, url, init) }
    return { web, publish: () => void last++ }
}

async function device(web: Web, at: number): Promise<WholeWorker> {
    const worker = await startWorker(ENTRY, web, { at, databases: [], storage: {} })
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
    return worker
}

async function addAt(worker: WholeWorker, chapter: number): Promise<void> {
    const url = `${HOST}/series/tower/chapter-${chapter}`
    await worker.visit(url)
    const answer = await worker.add(url)
    if (!answer["carriedOver"]) await worker.ask({ type: "page:capture", url })
}

it.each([1, 2, 5])("tells nothing of the first list when chapter %i is read on the second device", async chapter => {
    const { web, publish } = world(new FakeAccount())
    const first = await device(web, NOW)
    await addAt(first, 1)
    await first.ask({ type: "account:sync" })

    const second = await device(web, NOW + 6 * HOUR)
    await addAt(second, chapter)
    await second.save()
    await second.check()
    expect(second.notices).toEqual([])

    publish()
    await second.check(24 * 60)
    expect(second.notices).toEqual(["Glass Tower"])
})
