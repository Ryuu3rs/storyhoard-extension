import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The same title on two of the reader's devices, each with the real background, over one account.
type Row = Record<string, any>
const one = siteOf("plain", "one")
const AT = one.at("10")

let account: FakeAccount
const web: Web = {
    page: webOf(
        [one],
        site => site.before,
        () => true
    ),
    api: (url, init) => accountAnswer(account, url, init)
}
const start = (device?: SavedDevice) => startWorker(() => import("../../entrypoints/background"), web, device)
const mangaIn = (device: SavedDevice) => rowsOf<Row>(device, "manga")[0]!
const link = (worker: WholeWorker) => worker.ask({ type: "account:link", token: "made-up-token" })
const sync = (worker: WholeWorker) => worker.ask({ type: "account:sync" })

// One device after another starts, syncs and stops, until all have heard of everything.
async function syncAll(devices: SavedDevice[]): Promise<SavedDevice[]> {
    const saved = [...devices]
    for (let round = 0; round < 2; round++)
        for (const [i, device] of saved.entries()) {
            const worker = await start(device)
            await sync(worker)
            saved[i] = await worker.save()
        }
    return saved
}

beforeEach(() => {
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    account = new FakeAccount()
})

describe.each([1, 2] as const)("one title on two devices (rules %i)", { timeout: 60_000 }, rules => {
    beforeEach(() => {
        account.rules = rules
    })

    it("has the tags of both when each gave it one before they shared an account", async () => {
        const tagged = async (tag: string) => {
            const worker = await start()
            await worker.visit(AT)
            await worker.add(AT)
            const mangaId = mangaIn(await worker.copy())["id"]
            await worker.ask({ type: "library:categories", mangaId, add: [tag] })
            return worker
        }
        const devices: SavedDevice[] = []
        for (const tag of ["Osprey", "Kite"]) {
            const worker = await tagged(tag)
            await link(worker)
            devices.push(await worker.save())
        }
        for (const device of await syncAll(devices))
            expect([...mangaIn(device)["categories"]].sort()).toEqual(["Kite", "Osprey"])
    })
})

describe("one title on two devices", { timeout: 60_000 }, () => {
    it("has the rating that was given last, also when the account shows that one already", async () => {
        account.rules = 2
        const worker = await start()
        await worker.visit(AT)
        await worker.add(AT)
        const mangaId = mangaIn(await worker.copy())["id"]
        await worker.ask({ type: "library:rate", mangaId, rating: 4 })
        await link(worker)
        await sync(worker)
        const shared = await worker.save()

        const rated = async (...ratings: number[]) => {
            const device = await start(shared)
            for (const rating of ratings) await device.ask({ type: "library:rate", mangaId, rating })
            return device.save()
        }
        const [other, mine] = [await rated(2), await rated(3, 4)]
        const heard = await start(mine)
        await sync(heard)
        const next = await start(other)
        await sync(next)
        expect(mangaIn(await next.save())["rating"]).toBe(4)
        for (const device of await syncAll([mine, other])) expect(mangaIn(device)["rating"]).toBe(4)
    })
})
