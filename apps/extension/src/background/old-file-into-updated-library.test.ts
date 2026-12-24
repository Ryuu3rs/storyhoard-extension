import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { keptOf, LIBRARY, page, SITES } from "../test-support/released-library"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// A file that 0.35.3 exported, imported into the library it came from after the update. By then the new version has
// moved chapters that 0.35.3 numbered wrongly to other rows, and the file still names the old ones.

const ENTRY = () => import("../../entrypoints/background")
const fixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../fixtures/released-0.35.3/${name}`, import.meta.url), "utf8"))
const released: SavedDevice = fixture("library.json")
type Event = { mangaId: string; chapterId: string; type: string; occurredAt: number }
type Envelope = { data: { historyEvents: Event[] } }

// Every reading as its title, kind and moment, with the address of its chapter on either host of the site.
function readings(device: SavedDevice): string[] {
    const urls = new Map(
        rowsOf<{ id: string; url: string }>(device, "chapters").map(row => [row.id, row.url.replace("//www.", "//")])
    )
    const names = new Map(rowsOf<{ id: string; title: string }>(device, "manga").map(row => [row.id, row.title]))
    return rowsOf<Event>(device, "historyEvents")
        .map(event =>
            [names.get(event.mangaId), event.type, event.occurredAt, urls.get(event.chapterId) ?? event.chapterId].join(
                " "
            )
        )
        .toSorted()
}
const FIRST = {
    "a check": worker => worker.check(),
    "the last read chapters opened again": async worker => {
        for (const { site, at } of LIBRARY) await worker.visit(at(site.before[2]![0]))
    },
    "nothing yet": async () => {}
} satisfies Record<string, (worker: Awaited<ReturnType<typeof startWorker>>) => Promise<unknown>>

describe.each(Object.entries(FIRST))("a file of 0.35.3 imported after the update and %s", (_, first) => {
    const updated = async () => {
        const worker = await startWorker(ENTRY, { page: page(site => site.before) }, released)
        await worker.updated()
        await first(worker)
        return { worker, before: await worker.save() }
    }

    it("adds no second reading for a visit the library has", async () => {
        const { worker, before } = await updated()
        for (const time of ["first", "second"]) {
            await worker.ask({ type: "data:import", envelope: fixture("backup.json") })
            expect(rowsOf(await worker.save(), "historyEvents"), time).toHaveLength(readings(before).length)
        }
        await worker.check()
        await worker.check()
        const after = await worker.save()
        const alone = await startWorker(ENTRY, { page: page(site => site.before) }, before)
        await alone.check()
        await alone.check()
        const without = await alone.save()
        expect(readings(after)).toEqual(readings(without))
        for (const site of SITES) {
            const [was, is] = [keptOf(without, site), keptOf(after, site)]
            expect([is.titles, is.lowered, is.position], site.name).toEqual([1, false, was.position])
            const marks = ({ chapters }: typeof is) => chapters.map(([ending, , read, seen]) => [ending, read, seen])
            expect(marks(is), site.name).toEqual(expect.arrayContaining(marks(was)))
        }
    })

    // On a site that is only read no check looks at the row the file brought back; opening the chapter does.
    it("leaves one entry of each chapter that is opened again", async () => {
        const { worker } = await updated()
        await worker.ask({ type: "data:import", envelope: fixture("backup.json") })
        await worker.check()
        const again = (site: (typeof SITES)[number]) => site.before[2]![0]
        for (const { site, at } of LIBRARY) await worker.visit(at(again(site)))
        const device = await worker.save()
        const entries = SITES.map(site => [
            site.name,
            keptOf(device, site).chapters.flatMap(([ending, , read, seen]) =>
                ending === again(site) ? [[read, seen]] : []
            )
        ])
        expect(entries).toEqual(SITES.map(site => [site.name, [[true, true]]]))
    })

    it("adds the readings of the same chapters at other times", async () => {
        const { worker, before } = await updated()
        const envelope: Envelope = fixture("backup.json")
        for (const event of envelope.data.historyEvents) event.occurredAt -= 60_000
        await worker.ask({ type: "data:import", envelope })
        const all = readings(before).length + envelope.data.historyEvents.length
        expect(rowsOf(await worker.save(), "historyEvents")).toHaveLength(all)
        await worker.check()
        expect(rowsOf(await worker.save(), "historyEvents")).toHaveLength(all)
    })
})

// Wrong today, for a half chapter in a page file since 0.35.4: the file puts the half's address back on the row of the
// whole chapter, and the next visit there takes the reading of the whole one along to the half.
it.fails(
    "known to be wrong: a reading of a whole chapter stays on it when a file from before it is imported",
    async () => {
        const { site, at } = LIBRARY.find(({ site }) => site.name === "file-seen")!
        const worker = await startWorker(ENTRY, { page: page(site => site.before) }, released)
        await worker.visit(at("11"))
        const before = readings(await worker.save())
        await worker.ask({ type: "data:import", envelope: fixture("backup.json") })
        await worker.visit(at("11"))
        expect(keptOf(await worker.save(), site).chapters).toContainEqual(["11-5", 11.5, true, true])
        expect(readings(await worker.save())).toEqual(before)
    }
)
