import {
    SEEDS,
    account,
    applyUpdateCheckResult,
    converge,
    ctx,
    db,
    libraryHandlers,
    on,
    rateHere,
    rng,
    saveProgress,
    saveResolvedChapter,
    settled,
    shuffle,
    startWith,
    sync,
    tick,
    title,
    titles,
    trackExternalChapter,
    useListedLatest,
    type Device
} from "../../test-support/two-devices"
import { describe, expect, it } from "vitest"

// The address holds only an id, and the site gives its newest chapter another number. Both devices have it, a read it.
describe.each([
    [13, 13.5],
    [12.5, 13],
    [13.5, 13]
])("a newest chapter that its site lists as %s and then as %s, on two devices", (wrong, right) => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const url = `${series}/chapter/9475013`
    const LINK = { mangaId: id, sourceId: "demo", sourceMangaId: "m" }
    const row = (number: number, at = `${series}/chapter/${9475000 + number}`) => ({
        ...{ id: `demo:chapter:m:${number}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${number}`, url: at, sortKey: number }
    })

    it.each(SEEDS)("both have it once and read, and only the next one is told (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", sourceUrl: url, mangaUrl: series, latestChapterNumber: wrong },
                ...{ lastReadChapterNumber: 12, lastReadAt: Date.now() }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([row(12), row(wrong, url)])
                const latest = { latestChapterId: row(wrong).id, latestChapterAt: 7 }
                await db.manga.update(id, { lastReadChapterId: row(12).id, ...latest })
            })
        const list = [row(12), row(right, url)]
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
            on(device, async () => {
                tick()
                const now = Date.now()
                const { title, normalizedTitle, authors, status, addedAt } = (await db.manga.get(id))!
                const opened = await saveResolvedChapter({
                    manga: { id, title, normalizedTitle, authors, status, addedAt, updatedAt: now },
                    chapter: { ...row(Number.POSITIVE_INFINITY, url), id: "demo:chapter:m:9475013" },
                    sourceLink: { ...LINK, url: series, addedAt: 1, updatedAt: now }
                })
                if (!opened) throw new Error("the title is gone")
                const page = { pageIndex: 0, pageCount: 1, completed: true, updatedAt: now }
                await saveProgress({ ...page, mangaId: id, chapterId: opened.id }, url)
            })
        await open(a)
        const steps = [
            ...[() => check(a), () => check(b), () => open(b), () => sync(a), () => sync(b)],
            ...[() => check(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        const highest = Math.max(wrong, right)
        for (const device of [a, b])
            await on(device, async () => {
                const rows = (await db.chapters.toArray()).filter(chapter => chapter.url === url)
                expect(rows).toMatchObject([{ id: row(right).id, sortKey: right }])
                expect(await db.progress.get(row(right).id)).toMatchObject({ completed: true })
                const kept = await db.manga.get(id)
                expect(kept).toMatchObject({ lastReadChapterNumber: highest, latestChapterAt: 7 })
                if (right > wrong) expect(kept).toMatchObject({ latestChapterId: row(right).id })
            })
        for (const title of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(title).toMatchObject({ latestChapterNumber: highest, lastReadChapterNumber: highest })
            expect(title?.latestResetAt ?? title?.progressResetAt ?? undefined).toBeUndefined()
        }
        expect(told).toEqual([])

        list.push(row(14))
        for (const step of shuffle([() => check(a), () => check(b), () => sync(a), () => sync(b)], rng(seed)))
            await step()
        await converge(a, b)
        for (const device of [a, b]) await check(device)
        for (const title of [a.manga[0], b.manga[0], account.rows.get(id)])
            expect(title).toMatchObject({ latestChapterNumber: 14 })
        expect(told.length).toBeGreaterThan(0)
        expect(new Set(told).size).toBe(told.length)
        await converge(a, b)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a list check over chapters 0.35.3 misread, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const forms = {
        id: { tail: ["-98600", "-98700", "-98765", "-98801"], wrong: [10.986, 11.987, 12.98765, 13.98801] },
        date: {
            tail: ["-2024-01-05", "-2024-01-12", "-2024-01-19", "-2024-01-26"],
            wrong: [10, 11, 12, 13].map(n => n + 0.2024)
        }
    }
    // Chapters 10 to 12, and 13 once it is out, as each version numbers them.
    const listed = (form: keyof typeof forms, version: "this" | "0.35.3", isOut: boolean) =>
        [10, 11, 12, ...(isOut ? [13] : [])].map((whole, i) => {
            const number = version === "this" ? whole : forms[form].wrong[i]!
            const url = `${series}/chapter-${whole}${forms[form].tail[i]}`
            return {
                id: `demo:chapter:m:${number}`,
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${number}`,
                url,
                sortKey: number
            }
        })

    it.each(
        (["id", "date"] as const).flatMap(form =>
            (["this", "0.35.3"] as const).flatMap(other =>
                [false, true].flatMap(isNew => SEEDS.map(seed => ({ form, other, isNew, seed })))
            )
        )
    )(
        "$form, the other device on $other, new chapter $isNew: one row per chapter, nothing goes back (seed $seed)",
        async ({ form, other, isNew, seed }) => {
            const { wrong } = forms[form]
            const old = listed(form, "0.35.3", false)
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    sourceUrl: old[2]!.url,
                    mangaUrl: series,
                    latestChapterNumber: wrong[2]!,
                    lastReadChapterNumber: wrong[1]!,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            const held = async () => {
                await db.chapters.bulkPut(old)
                for (const row of old.slice(0, 2)) {
                    const read = { mangaId: id, chapterId: row.id }
                    await db.progress.put({ ...read, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
                    await db.historyEvents.add({ ...read, type: "completed", occurredAt: row.sortKey })
                }
                await db.manga.update(id, { lastReadChapterId: old[1]!.id, latestChapterId: old[2]!.id })
            }
            await on(a, held)
            await on(b, held)
            let isOut = false
            const check = (device: Device, version: "this" | "0.35.3") =>
                on(device, async () => {
                    tick()
                    const chapters = listed(form, version, isOut)
                    const before = await db.manga.get(id)
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters,
                        latest: chapters.at(-1),
                        previousLatestChapterId: before?.latestChapterId,
                        previousLatestChapterNumber: before?.latestChapterNumber,
                        profileListed: true
                    })
                    if (version === "this") expect(result.stoppedShort, "stops short").toBe(false)
                })
            const read = (device: Device, version: "this" | "0.35.3") =>
                on(device, () => {
                    tick()
                    const { url, sortKey } = listed(form, version, false)[2]!
                    return trackExternalChapter({
                        ...{ url, sourceId: "demo", number: sortKey, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = shuffle(
                [
                    () => check(a, "this"),
                    () => check(a, "this"),
                    () => check(b, other),
                    () => read(a, "this"),
                    () => read(b, other),
                    () => on(b, () => rateHere(id, 5)),
                    ...(isNew ? [async () => void (isOut = true)] : []),
                    () => sync(a),
                    () => sync(b),
                    () => sync(a)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const [device, version] of [
                [a, "this"],
                [b, other]
            ] as const)
                await check(device, version)
            await converge(a, b)

            const [ours, theirs, saved] = [a.manga[0]!, b.manga[0]!, account.rows.get(id)!]
            for (const row of [ours, theirs, saved]) {
                expect(row).toMatchObject({ rating: 5, lastReadChapterNumber: ours.lastReadChapterNumber })
                expect(row).toMatchObject({ latestChapterNumber: ours.latestChapterNumber })
                expect(row.progressResetAt ?? row.latestResetAt ?? undefined).toBeUndefined()
            }
            expect(ours.lastReadChapterNumber).toBeGreaterThanOrEqual(12)
            expect(ours.latestChapterNumber).toBeGreaterThanOrEqual(isNew ? 13 : wrong[2]!)
            for (const [device, version] of [
                [a, "this"],
                [b, other]
            ] as const) {
                const rows = device.reading.chapters as { id: string; url: string; sortKey: number }[]
                const wanted = listed(form, version, isNew)
                expect(rows.map(row => [row.url, row.sortKey]).sort()).toEqual(
                    wanted.map(c => [c.url, c.sortKey]).sort()
                )
                const reads = device.reading.progress as { chapterId: string; completed: boolean }[]
                expect(
                    reads
                        .filter(row => row.completed)
                        .map(row => row.chapterId)
                        .sort()
                ).toEqual(
                    wanted
                        .slice(0, 3)
                        .map(c => c.id)
                        .sort()
                )
                const history = device.reading.historyEvents as { chapterId: string; occurredAt: number }[]
                for (const [i, chapter] of wanted.slice(0, 2).entries()) {
                    expect(history).toContainEqual(
                        expect.objectContaining({ chapterId: chapter.id, occurredAt: wrong[i] })
                    )
                }
            }
            const sent = account.answers.length
            await converge(a, b)
            expect(account.answers.length, "pushes after both devices settled").toBe(sent)
            for (const device of [a, b]) await settled(device)
        }
    )
})

describe("Caught up on a title one device read past the newest listed chapter", () => {
    const caughtUp = (device: Device) =>
        on(device, () => {
            tick()
            const request = { type: "library:numbers", mangaId: "t", lastReadChapterNumber: 40, forwardOnly: true }
            return libraryHandlers["library:numbers"]!(request as never, ctx)
        })
    const typed = (device: Device, lastReadChapterNumber: number | null) =>
        on(device, () => {
            tick()
            return titles.setChapterNumbers("t", { lastReadChapterNumber })
        })
    const both = (a: Device, b: Device) =>
        [a.manga[0], b.manga[0], account.rows.get("t")].map(row => row?.["lastReadChapterNumber"])
    const stored = title("t", { lastReadChapterNumber: 38, latestChapterNumber: 40, lastReadAt: 1 })

    it.each(SEEDS)("keeps the furthest chapter on both (seed %i)", async seed => {
        const [a, b] = await startWith(stored)
        await typed(a, 45)
        const steps = [() => caughtUp(a), () => caughtUp(b), () => caughtUp(b), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(both(a, b)).toEqual([45, 45, 45])
        for (const device of [a, b]) {
            expect(device.manga[0]!.progressResetAt).toBeUndefined()
            await settled(device)
        }
    })

    it.each(SEEDS)("brings a dropped title back to reading on both, at the furthest chapter (seed %i)", async seed => {
        const dropped = { readingStatus: "dropped", readingStatusUpdatedAt: 1 } as const
        const [a, b] = await startWith({ ...stored, ...dropped, lastReadChapterNumber: 45 })
        const steps = [() => caughtUp(a), () => caughtUp(b), () => sync(a), () => sync(b)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await converge(a, b)
        expect(both(a, b)).toEqual([45, 45, 45])
        for (const device of [a, b]) {
            expect(device.manga[0]!.readingStatus ?? null).toBeNull()
            expect(device.manga[0]!.progressResetAt).toBeUndefined()
            await settled(device)
        }
    })

    it.each(SEEDS)("a chapter typed lower by hand still reaches the other device (seed %i)", async seed => {
        const [a, b] = await startWith({ ...stored, lastReadChapterNumber: 45 })
        for (const step of shuffle([() => caughtUp(a), () => caughtUp(b), () => sync(b)], rng(seed))) await step()
        await typed(a, 12)
        await converge(a, b)
        expect(both(a, b)).toEqual([12, 12, 12])
    })

    // B presses Caught up before it has pulled what A did. Clearing the status there is no reading, so the number A
    // set stays: a misread chapter corrected, progress moved back, and Reset progress.
    it.each(
        (["paused", "dropped"] as const).flatMap(status =>
            (
                [
                    [450, 40],
                    [45, 12],
                    [45, null]
                ] as const
            ).flatMap(([from, to]) => SEEDS.map(seed => ({ status, from, to, seed })))
        )
    )(
        "$from lowered to $to on A wins over Caught up on B, $status (seed $seed)",
        async ({ status, from, to, seed }) => {
            const random = rng(seed)
            const putAside = { readingStatus: status, readingStatusUpdatedAt: 1 }
            const [a, b] = await startWith({ ...stored, ...putAside, lastReadChapterNumber: from })
            const lowered = async () => {
                await typed(a, to)
                if (random() < 0.5) await sync(a)
            }
            for (const step of shuffle([lowered, () => caughtUp(b)], random)) await step()
            for (const step of shuffle([() => sync(a), () => sync(b)], random)) await step()
            await converge(a, b)
            expect(both(a, b).map(number => number ?? null)).toEqual([to, to, to])
            for (const device of [a, b]) {
                expect(device.manga[0]!.readingStatus ?? null).toBeNull()
                await settled(device)
            }
        }
    )
})

describe("a site's list that ends below the chapter one device read", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        id: `demo:chapter:m:${n}`,
        mangaId: id,
        sourceId: "demo",
        title: `Ch.${n}`,
        url: `${series}/chapter-${n}`,
        sortKey: n
    })
    it.each([false, true].flatMap(isNew => SEEDS.map(seed => ({ isNew, seed }))))(
        "leaves both at what was read, and announces only a chapter after it: $isNew (seed $seed)",
        async ({ isNew, seed }) => {
            const [a, b] = await startWith(
                title(id, { sourceMangaId: "m", mangaUrl: series, lastReadChapterNumber: 10, lastReadAt: 1 })
            )
            for (const device of [a, b])
                await on(device, async () => {
                    await db.chapters.put(chapter(10))
                    await db.manga.update(id, { lastReadChapterId: chapter(10).id })
                })
            let end = 3
            const announced = new Map<Device, number[]>([
                [a, []],
                [b, []]
            ])
            const check = (device: Device) =>
                on(device, async () => {
                    tick()
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters: [chapter(end)],
                        latest: chapter(end),
                        previousLatestChapterId: undefined,
                        previousLatestChapterNumber: undefined,
                        profileListed: true
                    })
                    if (result.advanced) announced.get(device)!.push(end)
                    expect(result.stoppedShort).toBe(end === 3)
                })
            const read = () =>
                on(a, () => {
                    tick()
                    const { url } = chapter(12)
                    return trackExternalChapter({
                        ...{ url, sourceId: "demo", number: 12, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = [read, () => check(a), () => check(b), () => sync(a), () => sync(b), () => check(b)]
            for (const step of shuffle(steps, rng(seed))) await step()
            await converge(a, b)
            if (isNew) {
                end = 13
                for (const step of shuffle([() => check(a), () => sync(a), () => check(b), () => sync(b)], rng(seed)))
                    await step()
                await converge(a, b)
            }
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 12, latestChapterNumber: isNew ? 13 : 12 })
                expect(row?.latestResetAt ?? undefined).toBeUndefined()
                expect(row?.progressResetAt ?? undefined).toBeUndefined()
            }
            const told = [...announced.values()]
            expect(told.every(ends => ends.length <= 1 && ends.every(n => n === 13))).toBe(true)
            expect(told.flat().length > 0).toBe(isNew)
            for (const device of [a, b]) await settled(device)
        }
    )
})

// The other device got the reading from the account and holds no row of the chapter, so its own check starts the title at
// the end of the cut list.
describe("a cut list that the device without the read chapter checks first", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        ...{ id: `demo:chapter:m:${n}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${n}`, url: `${series}/chapter-${n}`, sortKey: n }
    })
    it.each(SEEDS)("leaves both at the chapter that was read (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, { sourceMangaId: "m", mangaUrl: series, lastReadChapterNumber: 12, lastReadAt: 1 })
        )
        await on(a, async () => {
            await db.chapters.put(chapter(12))
            await db.manga.update(id, { lastReadChapterId: chapter(12).id })
        })
        const told: number[] = []
        const check = (device: Device, end = 3) =>
            on(device, async () => {
                tick()
                const { advanced } = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: [chapter(end)], latest: chapter(end), profileListed: true },
                    ...{ previousLatestChapterId: undefined, previousLatestChapterNumber: undefined }
                })
                if (advanced) told.push(end)
            })
        await check(b)
        await sync(b)
        const steps = [() => sync(a), () => check(a), () => check(b), () => sync(b), () => sync(a)]
        for (const step of shuffle(steps, rng(seed))) await step()
        await sync(a)
        await check(a)
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const row of everywhere()) {
            expect(row).toMatchObject({ latestChapterNumber: 12, lastReadChapterNumber: 12 })
            expect(row?.latestResetAt ?? undefined).toBeUndefined()
        }
        for (const device of [a, b]) await check(device)
        await converge(a, b)
        for (const row of everywhere()) expect(row).toMatchObject({ latestChapterNumber: 12 })
        expect(told).toEqual([])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a latest chapter the reader takes back to the site's number on one device", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (n: number) => ({
        ...{ id: `demo:chapter:m:${n}`, mangaId: id, sourceId: "demo" },
        ...{ title: `Ch.${n}`, url: `${series}/chapter-${n}`, sortKey: n }
    })
    it.each(SEEDS)("is taken back on both, whatever they do meanwhile (seed %s)", async seed => {
        const [a, b] = await startWith(
            title(id, {
                ...{ sourceMangaId: "m", mangaUrl: series, sourceUrl: chapter(110).url, latestChapterNumber: 110 },
                ...{ lastReadChapterNumber: 11, lastReadAt: 1 }
            })
        )
        for (const device of [a, b])
            await on(device, async () => {
                await db.chapters.bulkPut([11, 12, 110].map(chapter))
                await db.manga.update(id, { lastReadChapterId: chapter(11).id, latestChapterId: chapter(110).id })
            })
        const told: number[] = []
        const check = (device: Device, end = 12) =>
            on(device, async () => {
                tick()
                const result = await applyUpdateCheckResult({
                    ...{ mangaId: id, chapters: [chapter(11), chapter(12), chapter(end)], latest: chapter(end) },
                    ...{ previousLatestChapterId: undefined, previousLatestChapterNumber: undefined },
                    profileListed: true
                })
                if (result.advanced) told.push(end)
            })
        const read = (device: Device) =>
            on(device, () => {
                tick()
                return trackExternalChapter({
                    ...{ url: chapter(12).url, sourceId: "demo", number: 12, createIfMissing: false },
                    mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                })
            })
        const steps = [
            () => (tick(), on(a, () => useListedLatest(id, 12))),
            ...[() => read(b), () => on(b, () => rateHere(id, 4)), () => check(a), () => check(b)],
            ...[() => sync(a), () => sync(b), () => sync(a)]
        ]
        for (const step of shuffle<() => Promise<unknown>>(steps, rng(seed))) await step()
        await converge(a, b)
        const everywhere = () => [a.manga[0], b.manga[0], account.rows.get(id)]
        for (const row of everywhere())
            expect(row).toMatchObject({ latestChapterNumber: 12, lastReadChapterNumber: 12, rating: 4 })
        expect(told).toEqual([])
        for (const device of [a, b]) await check(device, 13)
        await converge(a, b)
        for (const row of everywhere())
            expect(row).toMatchObject({ latestChapterNumber: 13, lastReadChapterNumber: 12 })
        expect(told).toEqual([13, 13])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a chapter the site links as 10, 010 and 10.0, on two devices", () => {
    const id = "demo:manga:m"
    const series = "https://demo.example/manga/m"
    const chapter = (written: string) => ({
        id: `demo:chapter:m:${written}`,
        mangaId: id,
        sourceId: "demo",
        title: `Ch.${written}`,
        url: `${series}/chapter-${written}`,
        sortKey: Number(written)
    })
    it.each(["10", "010", "10.0"].flatMap(now => SEEDS.map(seed => ({ now, seed }))))(
        "is one read chapter on both, listed as $now (seed $seed)",
        async ({ now, seed }) => {
            const [a, b] = await startWith(
                title(id, {
                    ...{ sourceMangaId: "m", mangaUrl: series, latestChapterNumber: 10 },
                    ...{ lastReadChapterNumber: 9, lastReadAt: 1 }
                })
            )
            // As an older release stored them, each read on one of the devices.
            for (const [device, read] of [
                [a, "010"],
                [b, "10.0"]
            ] as const)
                await on(device, async () => {
                    await db.chapters.bulkPut(["9", "10", "010", "10.0"].map(chapter))
                    const mark = { mangaId: id, chapterId: chapter(read).id }
                    await db.progress.put({ ...mark, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
                    await db.historyEvents.add({ ...mark, type: "completed", occurredAt: 5 })
                    await db.manga.update(id, { lastReadChapterId: mark.chapterId, latestChapterId: mark.chapterId })
                })
            const check = (device: Device) =>
                on(device, async () => {
                    tick()
                    const result = await applyUpdateCheckResult({
                        mangaId: id,
                        chapters: ["9", now].map(chapter),
                        latest: chapter(now),
                        previousLatestChapterId: undefined,
                        previousLatestChapterNumber: 10,
                        profileListed: true
                    })
                    expect(result).toMatchObject({ advanced: false, stoppedShort: false })
                })
            const visit = (device: Device, written: string) =>
                on(device, () => {
                    tick()
                    return trackExternalChapter({
                        ...{ url: chapter(written).url, sourceId: "demo", number: 10, createIfMissing: false },
                        mangaInfo: { sourceMangaId: "m", mangaUrl: series }
                    })
                })
            const steps = [
                ...[() => check(a), () => check(b), () => visit(a, "10.0"), () => visit(b, "010")],
                ...[() => sync(a), () => sync(b), () => sync(a)]
            ]
            for (const step of shuffle(steps, rng(seed))) await step()
            for (const device of [a, b]) await check(device)
            await converge(a, b)
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({ lastReadChapterNumber: 10, latestChapterNumber: 10 })
                expect(row?.latestResetAt ?? row?.progressResetAt ?? undefined).toBeUndefined()
            }
            for (const device of [a, b]) {
                const { chapters, progress, historyEvents } = device.reading as Record<string, any[]>
                expect(chapters!.map(row => row.sortKey).toSorted((x, y) => x - y)).toEqual([9, 10])
                const ten = chapters!.find(row => row.sortKey === 10).id
                expect(progress!.map(row => [row.chapterId, row.completed])).toEqual([[ten, true]])
                expect(new Set(historyEvents!.map(event => event.chapterId))).toEqual(new Set([ten]))
                expect(device.manga[0]!.lastReadChapterId).toBe(ten)
                await settled(device)
            }
        }
    )
})
