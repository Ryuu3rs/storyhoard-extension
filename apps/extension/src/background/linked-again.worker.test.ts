import "fake-indexeddb/auto"
import { describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { rowsOf, startWorker, type Web, type WholeWorker } from "../test-support/whole-worker"

// A title another device removed is put here again by the reader, who then links it to another chapter of the same
// series. It was put here after the removal, so it stays.
type Row = Record<string, any>
const [one, three] = [siteOf("plain", "one"), siteOf("plain", "three")]

describe.each([1, 2] as const)(
    "a title put here again and then linked again (rules %i)",
    { timeout: 60_000 },
    rules => {
        it.each<[string, (worker: WholeWorker, ids: string[], file: Row) => Promise<unknown>, boolean]>([
            [
                "linked to another site and back",
                async (worker, [first, third]) => {
                    await worker.ask({ type: "library:relink", mangaId: first, url: three.at("11") })
                    await worker.ask({ type: "library:relink", mangaId: third, url: one.at("11") })
                },
                false
            ],
            ["back from a file", (worker, _ids, file) => worker.ask({ type: "data:import", envelope: file }), true]
        ])("stays after it was %s", async (_name, putBack, isHeard) => {
            for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {})
            const account = new FakeAccount()
            account.rules = rules
            const web: Web = {
                page: webOf(
                    [one, three],
                    site => site.before,
                    () => true
                ),
                api: (url, init) => accountAnswer(account, url, init)
            }
            let worker = await startWorker(() => import("../../entrypoints/background"), web)
            for (const site of [one, three]) {
                const at = site.at(site.before[0]![0])
                await worker.visit(at)
                await worker.add(at)
            }
            const ids = rowsOf<Row>(await worker.save(), "manga").map(row => row["id"] as string)
            const [mine, other] = ids.sort()
            await worker.ask({ type: "library:remove", mangaId: other })
            await worker.ask({ type: "account:link", token: "made-up-token" })
            for (let i = 0; i < 2; i++) await worker.ask({ type: "account:sync" })
            const file = await worker.ask<Row>({ type: "data:export" })

            const at = Date.now() + 1
            const removal = { clientId: mine!, title: "Plain One", normalizedTitle: "plain one", deleted: true }
            const reason = rules === 2 ? { removed: { at, why: "reader" } } : {}
            account.apply([{ ...removal, clientUpdatedAt: at, ...reason }], `ext/${rules}`)
            worker = await startWorker(() => import("../../entrypoints/background"), web, await worker.save())
            if (isHeard) await worker.ask({ type: "account:sync" })
            await putBack(worker, ids, file)
            await worker.ask({ type: "library:relink", mangaId: mine, url: one.at("12") })
            for (let i = 0; i < 2; i++) await worker.ask({ type: "account:sync" })

            const here = rowsOf<Row>(await worker.save(), "manga").map(row => row["id"])
            expect(here).toEqual([mine])
            expect([...account.live().keys()]).toEqual([mine])
        })
    }
)
