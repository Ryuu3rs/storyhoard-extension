import { beforeAll, describe, expect, it } from "vitest"
import { groupsOf, opened, ordersOf, readOn, siteFor } from "../test-support/chapter-numbers"
import { webOf, type Chapter, type ReaderSite } from "../test-support/chapter-sites"
import { startWorker } from "../test-support/whole-worker"

const ENTRY = () => import("../../entrypoints/background")
// Loading the background is no part of a test's time.
beforeAll(() => startWorker(ENTRY, { page: () => undefined }), 600_000)

// Without a list a half is only known by the two chapters beside it, so whichever is opened last tells it.
describe.each([true, false])("has a half read once under its own number without any list, added: %s", add => {
    it.each(groupsOf(5))(
        "%s",
        async (_name, group) => {
            const orders = new Map<ReaderSite, Chapter[]>()
            for (const shape of group.filter(shape => !shape.needsLabel))
                ordersOf([2, 3, 4].map(at => shape.chapters[at]!)).forEach((order, at) =>
                    orders.set(siteFor(shape, `order-${at}`), order)
                )
            const sites = [...orders.keys()]
            const page = webOf(sites, site => site.before)
            const unlisted = (address: string) => {
                const found = page(address)
                return found && { ...found, links: [] }
            }
            const worker = await startWorker(ENTRY, { page: unlisted })
            for (const [site, order] of orders) {
                for (const [at, [ending]] of order.entries()) {
                    await worker.visit(site.at(ending))
                    if (add && at === 0) expect(await worker.add(site.at(ending))).toMatchObject({ ok: true })
                }
            }
            await worker.check()
            expect(readOn(await worker.save(), sites)).toEqual(opened(sites, orders, 3))
        },
        60_000
    )
})
