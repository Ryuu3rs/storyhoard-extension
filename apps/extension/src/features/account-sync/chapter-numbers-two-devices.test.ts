import {
    SEEDS,
    account,
    applyUpdateCheckResult,
    chaptersFromObservedList,
    converge,
    db,
    detectedPageFor,
    on,
    putChapters,
    rateHere,
    recordObservedChapters,
    rng,
    settled,
    shuffle,
    startListReading,
    startWith,
    sync,
    tick,
    title,
    titles,
    trackExternalChapter,
    type Device
} from "../../test-support/two-devices"
import { beforeEach, describe, expect, it } from "vitest"
import type { Table } from "dexie"

describe("a chapter in parts, on a device with this version and one with version 0.35.3", () => {
    const site = "https://demo.example"
    const src = "detected:demo.example"
    const part = "/manga/quiet/chapter-5-part-2"
    const visit = (path: string, number: number) => {
        tick()
        return trackExternalChapter({
            url: site + path,
            sourceId: src,
            number,
            mangaInfo: { sourceMangaId: "quiet", mangaUrl: `${site}/manga/quiet` }
        })
    }
    const here = (path: string) => visit(path, detectedPageFor(site + path)!.numberOf(new URL(site + path))!)
    const mangaId = `${src}:manga:quiet`
    const stored = title(mangaId, {
        sourceId: src,
        sourceMangaId: "quiet",
        mangaUrl: `${site}/manga/quiet`,
        sourceUrl: site + part,
        lastReadChapterNumber: 5,
        latestChapterNumber: 5
    })
    const showList = (...paths: string[]) => {
        tick()
        const { allowedOrigins, match, ownerOf, numberOf } = detectedPageFor(site + paths[0]!)!
        const items = paths.map(path => ({ url: site + path, text: "Read" }))
        const page = { sourceId: src, allowedOrigins, match, ownerOf, numberOf, numberFromUrl: true }
        const chapters = chaptersFromObservedList({ ...page, sourceMangaId: "quiet", mangaId, items })
        return recordObservedChapters({ mangaId, chapters })
    }
    const listHere = () =>
        showList(part, "/manga/quiet/chapter-5-part-1", "/manga/quiet/chapter-4", "/manga/quiet/chapter-3")
    const positions = (a: Device, b: Device) =>
        [a.manga[0], b.manga[0], account.rows.get(mangaId)].map(row => row?.["lastReadChapterNumber"])

    it.each(["on this device", "on the other one"])("a position set back %s stays when a list is read", async where => {
        const [a, b] = await startWith(stored)
        await on(a, () => visit(part, 5))
        await converge(a, b)
        tick()
        const setBack = () => titles.setChapterNumbers(mangaId, { lastReadChapterNumber: 3 })
        await on(where === "on this device" ? a : b, setBack)
        await converge(a, b)
        await on(a, listHere)
        await converge(a, b)
        expect(positions(a, b)).toEqual([3, 3, 3])
        await on(a, () => here(part))
        await converge(a, b)
        expect(positions(a, b)).toEqual([5.2, 5.2, 5.2])
    })

    const WORDS = ["chapter", "episode"] as const
    it.each(SEEDS.flatMap(seed => WORDS.map(word => [word, seed] as const)))(
        "%s 5 opened beside its part keeps both, on an older list row of the part (seed %i)",
        async (word, seed) => {
            const [whole, half] = [`/manga/quiet/${word}-5`, `/manga/quiet/${word}-5-part-2`] as const
            const [a, b] = await startWith(stored)
            await on(a, async () => {
                const row = { mangaId, chapterId: `${src}:chapter:quiet:5` }
                await db.chapters.put({
                    ...{ id: row.chapterId, mangaId, sourceId: src },
                    ...{ title: "Ch.5", url: site + half, sortKey: 5 }
                })
                await db.progress.put({ ...row, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 1 })
                await db.manga.update(mangaId, { lastReadChapterId: row.chapterId })
            })
            const steps = shuffle(
                [
                    () => on(a, () => here(whole)),
                    () => on(a, () => here(half)),
                    () => on(b, () => here(whole)),
                    () => on(b, () => visit(half, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
            const done = (a.reading.progress as { chapterId: string; completed: boolean }[]).filter(p => p.completed)
            const read = held.filter(row => done.some(progress => progress.chapterId === row.id))
            expect(read.map(row => [row.sortKey, row.url]).sort()).toEqual([
                [5, site + whole],
                [5.2, site + half]
            ])
            for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
                expect(row).toMatchObject({ title: stored.title, lastReadChapterNumber: 5.2 })
            }
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)("a part read as 5 and then as 5.2 only goes forward (seed %i)", async seed => {
        const [a, b] = await startWith(stored)
        await on(a, () => visit(part, 5))
        const steps = shuffle(
            [
                () => on(a, () => here(part)),
                () => on(a, listHere),
                () => on(b, () => visit(part, 5)),
                () => on(b, () => here("/manga/quiet/chapter-4")),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
        expect(held.filter(row => row.url === site + part).map(row => row.sortKey)).toEqual([5.2])
        expect(a.manga[0]!.lastReadChapterId).toBe(held.find(row => row.sortKey === 5.2)!.id)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
            expect(row).toMatchObject({
                title: stored.title,
                sourceMangaId: "quiet",
                mangaUrl: stored.mangaUrl,
                lastReadChapterNumber: 5.2
            })
            expect(row?.progressResetAt ?? undefined).toBeUndefined()
        }
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("a half chapter before the site's own words, read as 5 and then as 5.5 (seed %i)", async seed => {
        const at = (number: string) => `/manga/quiet/chapter-${number}-vf`
        const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 4, latestChapterNumber: 5.5 })
        const listVf = () => showList(...["5-5", "5", "4", "3"].map(at))
        await on(a, () => here(at("5-5")))
        const steps = shuffle(
            [
                () => on(a, listVf),
                () => on(a, listVf),
                () => on(b, () => visit(at("5-5"), 5.5)),
                () => on(b, () => visit(at("4"), 4)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        const held = a.reading.chapters as { id: string; url: string; sortKey: number }[]
        expect(held.sort((x, y) => x.sortKey - y.sortKey).map(row => [row.url, row.sortKey])).toEqual(
            ["3", "4", "5", "5-5"].map(number => [site + at(number), Number(number.replace("-", "."))])
        )
        const read = (a.reading.progress as { chapterId: string }[]).map(row => row.chapterId)
        expect(read).toEqual([held.find(row => row.sortKey === 5.5)!.id])
        for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 5.5, latestChapterNumber: 5.5 })
        }
        for (const device of [a, b]) await settled(device)
    })

    const NEXT_PARTS = [
        ["5-1-the-gate", 5.1, "5-2-the-gate", 5.2],
        ["5-1-the-gate", 5.1, "5-2-the-key", 5.2],
        ["5-1-the-gate", 5.1, "5-10-the-gate", 5.1],
        ["5-the-gate", 5, "5-2-the-gate", 5.2]
    ] as const
    it.each(
        NEXT_PARTS.flatMap(parts =>
            SEEDS.flatMap(seed =>
                (["this version", "version 0.35.3"] as const).map(other => [...parts, other, seed] as const)
            )
        )
    )(
        "%s read (%d) before %s came out (%d), with %s on the other device (seed %i)",
        async (first, firstNumber, second, secondNumber, other, seed) => {
            const [one, two] = [`/manga/quiet/chapter-${first}`, `/manga/quiet/chapter-${second}`] as const
            const rest = ["/manga/quiet/chapter-4-the-calm", "/manga/quiet/chapter-3-home"]
            const isSame = other === "this version"
            const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 4, latestChapterNumber: 4 })
            await on(a, () => here(one))
            expect(a.manga[0]).toMatchObject({ lastReadChapterNumber: 5, latestChapterNumber: 5 })
            const lists = [
                () => showList(one, ...rest),
                () => showList(two, one, ...rest),
                () => showList(two, ...rest)
            ]
            const steps = shuffle(
                [
                    ...lists.map(list => () => on(a, list)),
                    () => on(a, () => here(one)),
                    () => on(b, () => (isSame ? here(one) : visit(one, firstNumber))),
                    ...(isSame ? lists.map(list => () => on(b, list)) : []),
                    () => sync(a),
                    () => sync(b),
                    () => sync(a)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const device of isSame ? [a, b] : [a]) await on(device, lists[1]!)
            await converge(a, b)
            for (const row of [a.manga[0], b.manga[0], account.rows.get(mangaId)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: firstNumber, latestChapterNumber: secondNumber })
                expect(row?.progressResetAt ?? row?.latestResetAt ?? undefined).toBeUndefined()
            }
            for (const device of isSame ? [a, b] : [a]) {
                const rows = device.reading.chapters as { id: string; url: string; sortKey: number }[]
                expect(rows.map(row => [row.url, row.sortKey]).sort()).toEqual([
                    [site + rest[1]!, 3],
                    [site + rest[0]!, 4],
                    ...[
                        [site + one, firstNumber],
                        [site + two, secondNumber]
                    ].sort()
                ])
                const read = rows.find(row => row.url === site + one)!.id
                expect((device.reading.progress as { chapterId: string }[]).map(row => row.chapterId)).toEqual([read])
                const history = device.reading.historyEvents as { chapterId: string }[]
                expect(new Set(history.map(event => event.chapterId))).toEqual(new Set([read]))
                expect(device.manga[0]!.lastReadChapterId).toBe(read)
            }
            for (const device of [a, b]) await settled(device)
        }
    )
})

// An older release read "chapter-6-2024-01-06" as 6.2024 and "chapter-14-2-years-later" as 14.2. The read number it
// left on the title is not lowered here, so no device can lose a further read over it.
describe("a chapter filed under a misread number, opened again on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const read = (n: number, tail = "") => {
        tick()
        return trackExternalChapter({
            url: `${series}/chapter-${n}${tail}`,
            sourceId: "demo",
            number: n,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const misread = [
        { timing: "dated", right: 6, wrong: 6.2024, tail: "-2024-01-06" },
        { timing: "titled", right: 14, wrong: 14.2, tail: "-2-years-later" }
    ] as const
    // `on` keeps what an account carries and the settings, so the rows only this device has are kept here.
    const rowTables: Table[] = [db.chapters, db.progress, db.historyEvents]
    const onRows = async <T>(device: Device, held: Map<Device, unknown[][]>, act: () => Promise<T>): Promise<T> =>
        on(device, async () => {
            for (const [i, rows] of (held.get(device) ?? []).entries()) await rowTables[i]!.bulkPut(rows)
            const result = await act()
            held.set(device, await Promise.all(rowTables.map(table => table.toArray())))
            return result
        })
    const fileUnder = async (wrong: number, url: string) => {
        const chapterId = `${id}:ext:ch-${wrong}`
        await db.chapters.put({
            id: chapterId,
            mangaId: id,
            sourceId: "demo",
            title: `Chapter ${wrong}`,
            url,
            sortKey: wrong
        })
        await db.progress.put({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
        await db.historyEvents.add({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        await db.manga.update(id, { lastReadChapterId: chapterId })
    }

    it.each(misread.flatMap(form => SEEDS.flatMap(seed => [false, true].map(further => ({ ...form, seed, further })))))(
        "$timing, one row each and the furthest read everywhere (seed $seed, further read $further)",
        async ({ right, wrong, tail, seed, further }) => {
            const url = `${series}/chapter-${right}${tail}`
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: url,
                    mangaUrl: series,
                    lastReadChapterNumber: wrong,
                    lastReadChapterUrl: url,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = new Map<Device, unknown[][]>()
            for (const device of [a, b]) await onRows(device, held, () => fileUnder(wrong, url))
            const steps = shuffle(
                [
                    () => onRows(a, held, () => read(right, tail)),
                    () => onRows(b, held, () => read(right, tail)),
                    () => onRows(a, held, () => read(right, tail)),
                    ...(further ? [() => onRows(b, held, () => read(right + 3))] : []),
                    () => on(a, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            const position = further ? right + 3 : wrong
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: position, rating: 5 })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
            }
            for (const device of [a, b]) {
                await onRows(device, held, async () => {
                    const rows = (await db.chapters.toArray()).filter(row => row.url === url)
                    expect(rows.map(row => row.sortKey)).toEqual([right])
                    expect(await db.progress.get(rows[0]!.id)).toMatchObject({ completed: true })
                    const finished = (await db.historyEvents.toArray()).filter(
                        event => event.chapterId === rows[0]!.id && event.type === "completed"
                    )
                    expect(finished.map(event => event.occurredAt)).toEqual([5])
                })
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )

    // The misread chapter was also the latest one. A opens it again; B only holds the old number, or reads on.
    it.each(
        misread.flatMap(form =>
            SEEDS.flatMap(seed =>
                [false, true].flatMap(further => [false, true].map(wasRead => ({ ...form, seed, further, wasRead })))
            )
        )
    )(
        "$timing, nothing is left as new and no number goes down (seed $seed, further read $further, read before $wasRead)",
        async ({ right, wrong, tail, seed, further, wasRead }) => {
            const url = `${series}/chapter-${right}${tail}`
            const before = wasRead ? wrong : right - 1
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: url,
                    mangaUrl: series,
                    latestChapterNumber: wrong,
                    lastReadChapterNumber: before,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = new Map<Device, unknown[][]>()
            for (const device of [a, b]) await onRows(device, held, () => fileUnder(wrong, url))
            const steps = shuffle(
                [
                    () => onRows(a, held, () => read(right, tail)),
                    () => onRows(a, held, () => read(right, tail)),
                    ...(further ? [() => onRows(b, held, () => read(right + 3))] : []),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            const position = further ? right + 3 : wrong
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({
                    lastReadChapterNumber: position,
                    latestChapterNumber: position,
                    rating: 5
                })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )
})

// A part that was kept as the whole chapter ("chapter-13-part-2" as 13) is the latest of both devices.
describe("a latest chapter whose number is corrected, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const url = `${series}/chapter-13-part-2`
    const row = (number: number, at = `${series}/chapter-${number}`) => ({
        ...{ id: `demo:chapter:m:${number}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${number}`, url: at, sortKey: number }
    })

    it.each(SEEDS)("both and the account have it, and only the next one is told (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", sourceUrl: url, mangaUrl: series, latestChapterNumber: 13 },
                ...{ lastReadChapterNumber: 12, lastReadAt: Date.now() }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([row(12), row(13, url)])
                const latest = { latestChapterId: row(13).id, latestChapterAt: 7 }
                await db.manga.update(id, { lastReadChapterId: row(12).id, ...latest })
            })
        const list = [row(12), row(13.2, url)]
        const told: string[] = []
        const check = (device: Device) =>
            on(device, async () => {
                tick()
                const before = await db.manga.get(id)
                const { advanced } = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: list, latest: list.at(-1), profileListed: true },
                    previousLatestChapterId: before?.latestChapterId,
                    previousLatestChapterNumber: before?.latestChapterNumber
                })
                if (advanced) told.push(device.name)
            })
        const open = (device: Device) =>
            on(device, () => {
                tick()
                return trackExternalChapter({
                    ...{ url, sourceId: "demo", number: 13.2, createIfMissing: false },
                    mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                })
            })
        const steps = [
            ...[() => check(a), () => check(b), () => open(a), () => sync(a), () => sync(b)],
            ...[() => check(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const title of everywhere()) {
            expect(title).toMatchObject({ latestChapterNumber: 13.2, lastReadChapterNumber: 13.2 })
            expect(title?.latestResetAt ?? title?.progressResetAt ?? undefined).toBeUndefined()
        }
        expect(told).toEqual([])
        for (const { manga } of [a, b])
            expect(manga[0]).toMatchObject({ latestChapterId: row(13.2).id, latestChapterAt: 7 })

        list.push(row(14))
        for (const step of shuffle([() => check(a), () => check(b), () => sync(a), () => sync(b)], rng(seed)))
            await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        for (const title of everywhere()) expect(title).toMatchObject({ latestChapterNumber: 14 })
        expect(told.length).toBeGreaterThan(0)
        expect(new Set(told).size).toBe(told.length)
        await converge(a, b)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a half chapter with a title in its address, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const WHOLE = `${series}/chapter-12-the-middle`
    const HALF = `${series}/chapter-12-5-the-extra`
    const half = `${id}:ext:ch-12.5`
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const hold = async (rows: [number, string][]) => {
        for (const [sortKey, url] of rows) {
            const chapterId = `${id}:ext:ch-${sortKey}`
            await db.chapters.put({
                id: chapterId,
                mangaId: id,
                sourceId: "demo",
                title: `Chapter ${sortKey}`,
                url,
                sortKey
            })
            await db.progress.put({ mangaId: id, chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
            await db.historyEvents.add({ mangaId: id, chapterId, type: "completed", occurredAt: 5 })
        }
    }
    const rowTables: Table[] = [db.chapters, db.progress, db.historyEvents]
    let held: Map<Device, unknown[][]>
    const onRows = async <T>(device: Device, act: () => Promise<T>): Promise<T> =>
        on(device, async () => {
            for (const [i, rows] of (held.get(device) ?? []).entries()) await rowTables[i]!.bulkPut(rows)
            const result = await act()
            held.set(device, await Promise.all(rowTables.map(table => table.toArray())))
            return result
        })
    const numbersOn = (device: Device) =>
        onRows(device, async () => (await db.chapters.toArray()).map(row => row.sortKey).sort((x, y) => x - y))

    beforeEach(() => {
        held = new Map()
    })

    it.each(["A", "B"].flatMap(first => SEEDS.map(seed => ({ first, seed }))))(
        "opened first on the device that has no row for it, then synced ($first first, seed $seed)",
        async ({ first, seed }) => {
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: WHOLE,
                    mangaUrl: series,
                    latestChapterNumber: 12.5,
                    lastReadChapterNumber: 12.5,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            await onRows(a, () =>
                hold([
                    [12, WHOLE],
                    [12.5, HALF]
                ])
            )
            await onRows(b, () => hold([[12, WHOLE]]))
            await onRows(b, () => open(12, HALF))
            for (const device of first === "A" ? [a, b] : [b, a]) await sync(device)
            const steps = shuffle(
                [
                    () => onRows(a, () => open(12, HALF)),
                    () => onRows(b, () => open(12, HALF)),
                    () => onRows(a, () => open(12, WHOLE)),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)

            expect([await numbersOn(a), await numbersOn(b)]).toEqual([
                [12, 12.5],
                [12, 12.5]
            ])
            await onRows(a, async () => {
                expect((await db.chapters.get(half))?.url).toBe(HALF)
                expect(await db.progress.get(half)).toMatchObject({ completed: true })
                const events = await db.historyEvents.where("chapterId").equals(half).toArray()
                expect(events.filter(event => event.type === "completed").map(event => event.occurredAt)).toEqual([5])
            })
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 12.5, rating: 5 })
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )

    // The list reads the half chapter as 12, and the whole one tells it apart. A holds both from visits, B only that one.
    it.each(SEEDS)("keeps every read chapter when both devices refresh the list (seed %i)", async seed => {
        const listedId = (n: number) => `demo:chapter:m:${n}`
        const refresh = async () => {
            tick()
            const listed = [
                { n: 12, url: HALF },
                { n: 13, url: `${series}/chapter-13-the-calm` }
            ].map(({ n, url }) => ({
                id: listedId(n),
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${n}`,
                url,
                sortKey: n
            }))
            await putChapters(listed, { reading: await startListReading(id), counted: listed, foldVisits: true })
        }
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "m",
                sourceUrl: WHOLE,
                mangaUrl: series,
                latestChapterNumber: 12.5,
                lastReadChapterNumber: 12.5,
                lastReadAt: Date.now(),
                rating: 3
            })
        )
        await onRows(a, () =>
            hold([
                [12, WHOLE],
                [12.5, HALF]
            ])
        )
        await onRows(b, () => hold([[12, WHOLE]]))
        const steps = shuffle(
            [
                () => onRows(a, refresh),
                () => onRows(b, refresh),
                () => onRows(a, refresh),
                () => onRows(a, () => open(12, WHOLE)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)

        expect([await numbersOn(a), await numbersOn(b)]).toEqual([
            [12, 12.5, 13],
            [12, 12.5, 13]
        ])
        const readOn = (device: Device) =>
            onRows(device, async () => {
                const rows = new Map((await db.chapters.toArray()).map(row => [row.id, row.sortKey]))
                const done = (await db.progress.toArray()).filter(row => row.completed)
                const events = (await db.historyEvents.toArray()).filter(event => event.type === "completed")
                expect(events.every(event => rows.has(event.chapterId))).toBe(true)
                return done.map(row => rows.get(row.chapterId)).sort()
            })
        expect([await readOn(a), await readOn(b)]).toEqual([[12, 12.5], [12]])
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 13, rating: 5 })
            expect(row?.progressResetAt ?? undefined).toBeUndefined()
            expect(row?.latestResetAt ?? undefined).toBeUndefined()
        }
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a series with numbers in its name, on two devices", () => {
    const id = "demo:manga:2-5-dimensional-demo"
    const series = "https://demo.example/manga/2-5-dimensional-demo"
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "2-5-dimensional-demo", mangaUrl: series }
        })
    }

    it.each(
        ["/chapter-2", "?chapter=2", "#/chapter/2", "/5e8a1b2c9d0f4e7a"].flatMap(page =>
            SEEDS.map(seed => ({ page, seed }))
        )
    )("keeps chapter 2.5 new on both when chapter 2 is read at $page (seed $seed)", async ({ page, seed }) => {
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "2-5-dimensional-demo",
                sourceUrl: series,
                mangaUrl: series,
                latestChapterNumber: 2.5,
                lastReadChapterNumber: 1,
                lastReadAt: Date.now()
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => open(2, `${series}${page}`)),
                () => on(b, () => open(1, `${series}/chapter-1`)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            rng(seed)
        )
        for (const step of steps) await step()
        await converge(a, b)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 2, latestChapterNumber: 2.5, rating: 5 })
        }
        for (const device of [a, b]) await settled(device)
    })
})

describe("a misread chapter opened on a device that was offline", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const row = (sortKey: number, url: string) => ({
        id: `demo:chapter:m:${sortKey}`,
        mangaId: id,
        sourceId: "demo",
        title: "Read",
        url,
        sortKey
    })
    const open = (number: number, url: string) => {
        tick()
        return trackExternalChapter({
            url,
            sourceId: "demo",
            number,
            createIfMissing: false,
            mangaInfo: { sourceMangaId: "m", mangaUrl: series }
        })
    }
    const start = (latest: number, read: number) =>
        startWith(
            title(id, {
                sourceMangaId: "m",
                sourceUrl: series,
                mangaUrl: series,
                latestChapterNumber: latest,
                lastReadChapterNumber: read,
                lastReadAt: Date.now()
            })
        )

    it.each(
        [
            { form: "titled", wrong: 14.2, right: 14, url: `${series}/chapter-14-2-years-later` },
            { form: "dated", wrong: 13.2024, right: 13, url: `${series}/chapter-13-2024-01-06` }
        ].flatMap(chapter => (["visit", "list"] as const).map(act => ({ ...chapter, act })))
    )("takes no newer chapter off the others ($form, $act)", async ({ wrong, right, url, act }) => {
        const [a, b] = await start(wrong, right - 1)
        const later = [15, 16, 17, 18, 19, 20].map(n => row(n, `${series}/chapter-${n}`))
        await on(b, () => recordObservedChapters({ mangaId: id, chapters: later }))
        await sync(b)
        await on(a, async () => {
            await db.chapters.put(row(wrong, url))
            if (act === "visit") await open(right, url)
            else await recordObservedChapters({ mangaId: id, chapters: [row(right, url)] })
            // A number that opens a title can be a part or half, so a list leaves the row as it is.
            const held = act === "list" && wrong === 14.2 ? wrong : right
            expect((await db.chapters.toArray()).map(chapter => chapter.sortKey)).toEqual([held])
        })
        await converge(a, b)
        for (const held of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(held).toMatchObject({ latestChapterNumber: 20 })
        }
    })

    it.each(["A", "B"])("an unread half chapter is new until its own page is opened (%s syncs first)", async first => {
        const [whole, half] = [`${series}/chapter-12-the-middle`, `${series}/chapter-12-5-the-extra`]
        const [a, b] = await start(12.5, 11)
        const settle = async () => {
            for (const device of first === "A" ? [a, b] : [b, a]) await sync(device)
            await converge(a, b)
            return [a, b].map(device => [device.manga[0]?.lastReadChapterNumber, device.manga[0]?.latestChapterNumber])
        }
        const onB = (number: number, url: string) =>
            on(b, async () => {
                await db.chapters.put(row(12.5, half))
                await open(number, url)
            })
        await onB(12, whole)
        expect(await settle()).toEqual([
            [12, 12.5],
            [12, 12.5]
        ])
        await onB(12, half)
        expect(await settle()).toEqual([
            [12.5, 12.5],
            [12.5, 12.5]
        ])
    })
})
