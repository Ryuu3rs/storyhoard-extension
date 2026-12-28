import { beforeAll, describe, expect, it } from "vitest"
import { groupsOf, needsLabel, opened, readOn, SHAPES, shuffled, siteFor } from "../test-support/chapter-numbers"
import { webOf } from "../test-support/chapter-sites"
import { startWorker, type WholeWorker } from "../test-support/whole-worker"

// Every opened chapter is read once and under its own number, whichever page the site was added from and in whatever
// order the chapters are opened.

const ENTRY = () => import("../../entrypoints/background")
// Loading the background is no part of a test's time.
beforeAll(() => startWorker(ENTRY, { page: () => undefined }), 600_000)

const WAYS = { "a site that is added": true, "a site that is only read, with its list on each page": false }
const ORDERS = ["in reading order", "shuffled"]

describe.each(Object.entries(WAYS))("%s", (_, add) => {
    describe.each(ORDERS)("has every opened chapter read once under its own number, %s", order => {
        it.each(groupsOf(14))(
            "%s",
            async (_name, group) => {
                const sites = group.map(shape => siteFor(shape, "order"))
                const page = webOf(
                    sites,
                    site => site.before,
                    () => !add
                )
                // A series page that lists only its first chapter tells nothing of the halves before they are opened.
                let isListed = !add || order === "shuffled"
                const web = {
                    page: (address: string) => {
                        const found = page(address)
                        const links =
                            found?.links.map(link => ({ ...link, href: new URL(link.href, address).href })) ?? []
                        return found && { ...found, links: isListed || needsLabel(address) ? links : links.slice(-1) }
                    }
                }
                const orders = new Map(
                    sites.map((site, at) => [
                        site,
                        order === "shuffled"
                            ? shuffled(site.before, 1000 + at + SHAPES.indexOf(group[0]!))
                            : site.before
                    ])
                )
                const open = async (worker: WholeWorker, from: number, to: number) => {
                    for (const site of sites)
                        for (const [ending] of orders.get(site)!.slice(from, to)) await worker.visit(site.at(ending))
                }

                const first = await startWorker(ENTRY, web)
                await open(first, 0, 1)
                if (add)
                    for (const site of sites) {
                        const url = site.at(orders.get(site)![0]![0])
                        await first.visit(url)
                        expect(await first.add(url), url).toMatchObject({ ok: true })
                    }
                await open(first, 1, 3)
                if (order === "shuffled") await first.check()
                const halfway = await first.save()
                expect(readOn(halfway, sites)).toEqual(opened(sites, orders, 3))

                const second = await startWorker(ENTRY, web, halfway)
                await open(second, 3, 6)
                isListed = true
                await second.check()
                expect(readOn(await second.save(), sites)).toEqual(opened(sites, orders, 6))
            },
            60_000
        )
    })
})
