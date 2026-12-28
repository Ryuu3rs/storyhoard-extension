import { expect, it } from "vitest"
import { linksOf as linksAt, withTitlesLike } from "../test-support/script-lists"
import { moveClockTo } from "../test-support/skip-pauses"
import { rowsOf, startWorker, type Web } from "../test-support/whole-worker"

// Each ring of the schedule reads every title that is due once. The last titles of a ring are read many minutes after
// it, some of them in a second run, and a ring may come a little early: none of this may cost a title the next ring. A dropped one has its turn every sixth
// hour. The background is stopped after each ring, as a browser does with an idle one.

const load = () => import("../../entrypoints/background")
const MIN = 60_000
const HOUR = 60 * MIN
const RINGS = 18
const NAMES = Array.from({ length: 24 }, (_, i) => `open-${String.fromCharCode(97 + i)}a`)
const DROPPED = ["open-ca", "open-xa"]
const seriesAt = (name: string) => `https://open.example/manga/${name}`

it("reads every title at each ring, a dropped one every six hours, however late in the ring its turn came", async () => {
    let asked: string[] = []
    let isSlow = false
    const web: Web = {
        page: url => {
            const [, name = "", chapter] = /\/manga\/([a-z-]+)(\/chapter-\d+)?$/.exec(url) ?? []
            if (!name) return undefined
            if (chapter) return { title: `${name} Chapter 2`, links: [], reader: true }
            asked.push(name)
            if (isSlow) moveClockTo(Date.now() + 50_000)
            const links = linksAt(name, [1, 2, 3])
            const href = (text: string) => `${seriesAt(name)}/${text.toLowerCase().replace(" ", "-")}`
            return { title: name, links: links.map(({ text }) => ({ href: href(text), text })) }
        }
    }
    let worker = await startWorker(load, web)
    const first = `${seriesAt(NAMES[0]!)}/chapter-2`
    await worker.visit(first)
    expect(await worker.add(first)).toMatchObject({ ok: true })
    await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: 60 } })
    await worker.check()
    let device = withTitlesLike(await worker.save(), NAMES[0]!, NAMES.slice(1))
    for (const row of rowsOf<{ sourceMangaId: string; readingStatus?: string }>(device, "manga"))
        if (DROPPED.includes(row.sourceMangaId)) row.readingStatus = "dropped"
    delete device.storage["updateLastChecked"]
    isSlow = true

    const begin = device.at + HOUR
    const reads: string[][] = []
    for (let ring = 0; ring < RINGS; ring++) {
        // Now and then a minute and a half early, as after a slow start of the background for the one before.
        const at = begin + ring * HOUR + (ring % 4 === 0 ? 1.5 * MIN : 0)
        worker = await startWorker(load, web, { ...device, at: at - HOUR })
        asked = []
        await worker.checkOnSchedule(at)
        const inFirstRun = asked.length
        expect(inFirstRun).toBeLessThan(NAMES.length - DROPPED.length)
        // A minute later the browser rings for the rest.
        device = await worker.save()
        worker = await startWorker(load, web, { ...device, at: device.at + MIN - HOUR })
        await worker.checkOnSchedule(device.at + MIN, "check-manga-updates-continue")
        expect(asked.length).toBeGreaterThan(inFirstRun)
        reads.push([...asked].sort())
        device = await worker.save()
    }

    const ringsOf = (name: string) => reads.flatMap((names, ring) => names.filter(at => at === name).map(() => ring))
    const every = (rings: number) => Array.from({ length: RINGS / rings }, (_, i) => i * rings)
    for (const name of NAMES) expect(ringsOf(name), name).toEqual(every(DROPPED.includes(name) ? 6 : 1))
    // What is kept of the rounds is what a dropped title needs.
    expect((device.storage["updateRounds"] as unknown[]).length).toBeLessThan(15)
}, 180_000)
