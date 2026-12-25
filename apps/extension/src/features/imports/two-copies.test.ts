import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ImportGroup } from "../../core/repositories/library"
import { cpuMs } from "../../test-support/cpu-time"

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../../core/db/database")
const { importHandlers } = await import("./handlers")
const ctx = { sender: {} as never }

// A Mihon backup, written the way the app writes it.
const varint = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...varint(Math.floor(n / 128))])
const number = (field: number, n: number) => [...varint(field << 3), ...varint(n)]
const message = (field: number, bytes: number[]) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes]
const text = (field: number, s: string) => message(field, [...new TextEncoder().encode(s)])
const float = (field: number, n: number) => [
    ...varint((field << 3) | 5),
    ...new Uint8Array(new Float32Array([n]).buffer)
]
const TAGS = ["Favourites", "Weekly", "Lent out"]
const STATUS = { paused: 3, dropped: 4, planning: 5 }

type Copy = {
    title?: string
    read?: number
    anilistId?: number
    status?: keyof typeof STATUS
    tag?: number
    notes?: string
    cover?: string
    genre?: string
    ongoing?: boolean
}
const series = ({ title = "Moon Garden", read, anilistId, status, tag, notes, cover, genre, ongoing }: Copy) => [
    ...text(3, title),
    ...(genre ? text(7, genre) : []),
    ...(ongoing ? number(8, 1) : []),
    ...(cover ? text(9, cover) : []),
    ...(read ? message(16, [...number(4, 1), ...float(9, read)]) : []),
    ...(tag !== undefined ? message(17, varint(tag)) : []),
    ...(anilistId || status
        ? message(18, [
              ...number(1, 2),
              ...(status ? number(9, STATUS[status]) : []),
              ...(anilistId ? number(100, anilistId) : [])
          ])
        : []),
    ...(notes ? text(110, notes) : [])
]
const file = (copies: Copy[]) =>
    btoa(
        [
            ...copies.map(copy => message(1, series(copy))),
            ...TAGS.map((name, order) => message(2, [...text(1, name), ...number(2, order)]))
        ]
            .map(bytes => String.fromCharCode(...bytes))
            .join("")
    )

type Result = { counts: Record<ImportGroup, number>; samples: Partial<Record<ImportGroup, { mangaId?: string }[]>> }
const run = (copies: Copy[], preview = false) =>
    importHandlers["import:reader"]!(
        { type: "import:reader", format: "mihon", dataB64: file(copies), preview },
        ctx
    ) as Promise<Result>

// The one row the copies became, with its notes and tags in no particular order.
async function onlyRow() {
    const rows = await db.manga.toArray()
    expect(rows).toHaveLength(1)
    const { notes, categories, ...row } = rows[0]!
    return { ...row, notes: notes?.split("\n\n").sort(), categories: categories?.toSorted() }
}
const orders = <T>(list: T[]): T[][] =>
    list.length < 2
        ? [list]
        : list.flatMap((one, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [one, ...rest]))

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("one series from several sites in one file", () => {
    const FURTHER: Copy = { read: 80, tag: 1, notes: "started in spring" }
    const REST: Copy = {
        read: 12,
        tag: 0,
        notes: "lent to Sam",
        status: "paused",
        cover: "https://covers.example/moon.jpg",
        genre: "Fantasy",
        ongoing: true
    }
    const BOTH = {
        lastReadChapterNumber: 80,
        latestChapterNumber: 80,
        notes: ["lent to Sam", "started in spring"],
        categories: ["Favourites", "Weekly"],
        readingStatus: "paused",
        coverUrl: "https://covers.example/moon.jpg",
        genres: ["Fantasy"],
        status: "ongoing"
    }

    it.each([
        ["neither tracked", {}, {}],
        ["both tracked", { anilistId: 77 }, { anilistId: 77 }],
        ["the further read one tracked", { anilistId: 77 }, {}],
        ["the other one tracked", {}, { anilistId: 77 }],
        ["both tracked, under two names", { anilistId: 77 }, { anilistId: 77, title: "The Garden on the Moon" }]
    ] as [string, Copy, Copy][])("keeps what each copy says, whichever comes first (%s)", async (_name, a, b) => {
        const copies = [
            { ...FURTHER, ...a },
            { ...REST, ...b }
        ]
        for (const order of orders(copies)) {
            await db.manga.clear()
            const preview = await run(order, true)
            const done = await run(order)
            expect(done.counts).toEqual(preview.counts)
            expect(done.counts.new).toBe(1)
            const row = await onlyRow()
            expect(row).toMatchObject({ ...BOTH, ...(a.anilistId || b.anilistId ? { anilistId: 77 } : {}) })
            for (const { mangaId } of Object.values(done.samples).flat()) expect(mangaId).toBe(row.id)

            const again = await run(order)
            expect(again.counts).toMatchObject({ new: 0, progress: 0, updated: 0 })
            expect(await onlyRow()).toEqual(row)
        }
    })

    it("joins three copies to the same title in every order", async () => {
        const copies: Copy[] = [
            { ...FURTHER, anilistId: 77 },
            { ...REST, anilistId: 77 },
            { read: 30, tag: 2, notes: "third site" }
        ]
        for (const order of orders(copies)) {
            await db.manga.clear()
            await run(order)
            expect(await onlyRow()).toMatchObject({
                ...BOTH,
                anilistId: 77,
                notes: ["lent to Sam", "started in spring", "third site"],
                categories: ["Favourites", "Lent out", "Weekly"]
            })
        }
    })

    it("does not repeat a note both copies carry", async () => {
        await run([
            { read: 3, notes: "same words" },
            { read: 5, notes: "same words" }
        ])
        expect((await onlyRow()).notes).toEqual(["same words"])
    })

    it("does not leave a title on Plan to read when one copy of it was read", async () => {
        for (const order of orders<Copy>([{ status: "planning" }, { read: 5 }])) {
            await db.manga.clear()
            await run(order)
            const row = await onlyRow()
            expect(row.lastReadChapterNumber).toBe(5)
            expect(row.readingStatus).toBeUndefined()
        }
    })

    it("keeps Plan to read when no copy was read", async () => {
        await run([{ status: "planning", notes: "one" }, { notes: "two" }])
        expect(await onlyRow()).toMatchObject({ readingStatus: "planning", notes: ["one", "two"] })
    })

    it("still imports two works that only share a name", async () => {
        const { counts } = await run([
            { anilistId: 1, notes: "the manga" },
            { anilistId: 2, notes: "the novel" }
        ])
        expect(counts.new).toBe(2)
        expect((await db.manga.toArray()).map(row => row.notes)).toEqual(["the manga", "the novel"])
    })

    it("takes linear time over a file full of copies", async () => {
        const copies = Array.from({ length: 12000 }, (_, i) => ({
            title: `Series number ${i % 4000}`,
            read: (i % 7) + 1,
            notes: `site ${i % 3}`
        }))
        const start = cpuMs()
        const { counts } = await run(copies, true)
        expect(counts.new).toBe(4000)
        expect(cpuMs() - start).toBeLessThan(10_000)
    })
})
