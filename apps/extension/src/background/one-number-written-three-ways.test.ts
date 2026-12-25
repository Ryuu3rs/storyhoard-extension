import { describe, expect, it } from "vitest"
import { rowsOf, startWorker, type SavedDevice, type Web } from "../test-support/whole-worker"

// A site that links one chapter as 10, 010 and 10.0 has one chapter 10, for a check, a visit and a library in which an
// older release stored it three times.

const ENTRY = () => import("../../entrypoints/background")
const SERIES = "https://reader.example/manga/lantern"
const at = (written: string) => `${SERIES}/chapter-${written}`
const wholes = (to: number) => Array.from({ length: to }, (_, i) => String(i + 1))

let listed: string[] = []
const web: Web = {
    page: url => {
        const written = /\/chapter-([\d.]+)$/.exec(url)?.[1]
        if (written) return { title: `Lantern Chapter ${Number(written)}`, links: [], reader: true }
        const links = listed.map(n => ({ href: at(n), text: `Chapter ${n}` })).reverse()
        return url.replace(/\/$/, "") === SERIES ? { title: "Lantern", links } : undefined
    }
}

type Title = { id: string; lastReadChapterId: string; lastReadChapterNumber: number; latestChapterNumber: number }
type Row = { id: string; mangaId: string; url: string; sortKey: number }
type Mark = { chapterId: string; mangaId: string; completed?: boolean }
const byNumber = (a: unknown, b: unknown) => Number(a) - Number(b)
const kept = (device: SavedDevice) => {
    const [title] = rowsOf<Title>(device, "manga")
    const rows = rowsOf<Row>(device, "chapters").toSorted((a, b) => a.sortKey - b.sortKey)
    const numberOf = new Map(rows.map(row => [row.id, row.sortKey]))
    return {
        numbers: rows.map(row => row.sortKey),
        readAt: numberOf.get(title!.lastReadChapterId),
        read: rowsOf<Mark>(device, "progress")
            .map(row => row.completed && numberOf.get(row.chapterId))
            .toSorted(byNumber),
        seen: [...new Set(rowsOf<Mark>(device, "historyEvents").map(event => numberOf.get(event.chapterId)))].toSorted(
            byNumber
        ),
        title: [title!.lastReadChapterNumber, title!.latestChapterNumber]
    }
}
const numbersTo = (to: number) => wholes(to).map(Number)

async function added() {
    listed = wholes(10)
    const worker = await startWorker(ENTRY, web)
    await worker.visit(at("9"))
    expect(await worker.add(at("9"))).toMatchObject({ ok: true })
    await worker.visit(at("10"))
    await worker.check()
    return worker
}

describe("a chapter number written three ways", () => {
    const EVERY_ORDER = [
        ["10", "010", "10.0", "011", "11"],
        ["10.0", "11", "011", "010", "10"],
        ["011", "11", "010", "10.0"]
    ]
    it.each(EVERY_ORDER)("is one chapter (%s, %s, %s, %s)", async (...written) => {
        const worker = await added()
        listed = [...wholes(9), ...written.filter(Boolean)]
        await worker.check()
        const read = [9, 10]
        const expected = { numbers: numbersTo(11), readAt: 10, read, seen: read, title: [10, 11] }
        expect(kept(await worker.save())).toEqual(expected)
        expect(worker.notices).toEqual(["Lantern"])

        for (const again of ["010", "10.0", "10"]) await worker.visit(at(again))
        expect(kept(await worker.save())).toEqual(expected)
        await worker.check()
        expect(kept(await worker.save())).toEqual(expected)
        expect(worker.notices).toEqual(["Lantern"])
    })

    it.each(["10", "010", "10.0"])("stored three times is one again, with its reading (listed as %s)", async now => {
        const device = await (await added()).save()
        const rows = (name: string) =>
            device.databases.flatMap(db => db.stores).find(store => store.name === name)!.rows
        const ten = (rows("chapters") as Row[]).find(row => row.sortKey === 10)!
        const mark = (rows("progress") as Mark[]).find(row => row.chapterId === ten.id)!
        const idOf = (written: string) => ten.id.replace(/10$/, written)
        for (const written of ["010", "10.0"]) {
            rows("chapters").push({ ...ten, id: idOf(written), url: at(written) })
            rows("progress").push({ ...mark, chapterId: idOf(written) })
        }
        const [title] = rows("manga") as Title[]
        title!.lastReadChapterId = idOf("010")
        for (const event of rows("historyEvents") as Mark[])
            if (event.chapterId === ten.id) event.chapterId = idOf("10.0")

        const worker = await startWorker(ENTRY, web, device)
        listed = [...wholes(9), now]
        await worker.check()
        const read = [9, 10]
        expect(kept(await worker.save())).toEqual({
            numbers: numbersTo(10),
            readAt: 10,
            read,
            seen: read,
            title: [10, 10]
        })
        expect(worker.notices).toEqual([])
    })
})

it("part 10 of a chapter is not its part 1", async () => {
    listed = [...wholes(12), "13.1", "13.10"]
    const worker = await startWorker(ENTRY, web)
    await worker.visit(at("13.1"))
    await worker.add(at("13.1"))
    await worker.check()
    const urls = rowsOf<Row>(await worker.save(), "chapters").map(row => row.url)
    expect(urls.filter(url => url.includes("13"))).toHaveLength(2)
})
