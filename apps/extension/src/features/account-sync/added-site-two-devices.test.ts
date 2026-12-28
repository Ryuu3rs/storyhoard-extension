import {
    SEEDS,
    account,
    accountHandlers,
    cases,
    chapterUrl,
    clearHere,
    converge,
    ctx,
    db,
    findSource,
    libraryHandlers,
    linkMangaToUrl,
    listChaptersForSource,
    newDevice,
    on,
    putChapters,
    rateHere,
    removeHere,
    resolveChapterUrl,
    rng,
    runAccountSync,
    settled,
    shuffle,
    sourceRegistry,
    startListReading,
    startNewAccount,
    startWith,
    sync,
    tick,
    title,
    titles,
    trackExternalChapter,
    type Device
} from "../../test-support/two-devices"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { Row } from "../../test-support/fake-account"
import type { LibraryManga } from "../../core/db/database"

// WEEB-90. A site that keeps its series under one folder must not have two of them land on one title, on any device.
describe("a chapter page that cannot be read, and a series whose slug changed", () => {
    const series = "https://demo.example/manga/quiet-garden/"
    // /manga/<series>/ with chapters at /<series>-chapter-<n>/, which the source's rule reads no series from.
    const rootSeries = (url: string) => /^\/manga\/([^/]+)\/?$/.exec(new URL(url).pathname)?.[1]
    const visitUnreadable = (n: number) => {
        tick()
        return trackExternalChapter({
            url: `https://demo.example/quiet-garden-chapter-${n}/`,
            sourceId: "demo",
            domains: ["demo.example"],
            number: n,
            matchers: { seriesIdOf: rootSeries, normalizeSlug: slug => slug.toLowerCase() }
        })
    }
    it.each(SEEDS)("unreadable chapter page keeps notes, rating and position everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:quiet-garden"
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "quiet-garden",
                mangaUrl: series,
                sourceUrl: "https://demo.example/quiet-garden-chapter-10/",
                lastReadChapterNumber: 10,
                notes: "my note",
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visitUnreadable(7)),
                () => on(b, () => visitUnreadable(11)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const want = { lastReadChapterNumber: 11, notes: "my note", rating: 4 }
        const got = (r: unknown) => {
            const row = r as Record<string, unknown>
            return { lastReadChapterNumber: row["lastReadChapterNumber"], notes: row["notes"], rating: row["rating"] }
        }
        expect({ a: got(a.manga[0]), b: got(b.manga[0]), account: got(account.rows.get(id)) }).toEqual({
            a: want,
            b: want,
            account: want
        })
    })

    const novel = (slug: string) => `https://demo.example/novel/${slug}`
    const visit = (slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${novel(slug)}/chapter-${n}`,
            sourceId: "demo",
            domains: ["demo.example"],
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: novel(slug) },
            matchers: {
                seriesIdOf: (url: string) => /\/novel\/([^/]+)/.exec(url)?.[1],
                normalizeSlug: (slug: string) => slug.replace(/-[0-9a-f]{8}$/, "").toLowerCase()
            }
        })
    }
    it.each(SEEDS)("a changed hash read on both devices stays one title (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:quiet-1a2b3c4d"
        const [a, b] = await startWith(
            title(id, {
                sourceMangaId: "quiet-1a2b3c4d",
                mangaUrl: novel("quiet-1a2b3c4d"),
                lastReadChapterNumber: 10,
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet-9f8e7d6c", 12)),
                () => on(b, () => visit("quiet-1a2b3c4d", 11)),
                () => on(b, () => visit("quiet-9f8e7d6c", 13)),
                () => on(a, () => visit("harbor-5a5b5c5d", 3)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const read = (d: Device) => Object.fromEntries(d.manga.map(m => [m.id, m.lastReadChapterNumber]).sort())
        const want = { "demo:manga:harbor-5a5b5c5d": 3, [id]: 13 }
        expect([read(a), read(b)]).toEqual([want, want])
        for (const device of [a, b]) await settled(device)
    })
})

describe("a site read without adding it, on two devices", () => {
    it.each(SEEDS)("two series under one folder of a site not added (seed %i)", async seed => {
        const random = rng(seed)
        const src = "detected:demo.example"
        const url = (s: string) => `https://demo.example/novel/${s}`
        const visit = (s: string, n: number) => {
            tick()
            return trackExternalChapter({
                url: `${url(s)}/chapter-${n}`,
                sourceId: src,
                number: n,
                mangaInfo: { sourceMangaId: s, mangaUrl: url(s) }
            })
        }
        const id = `${src}:manga:quiet`
        const [a, b] = await startWith(
            title(id, { sourceId: src, sourceMangaId: "quiet", mangaUrl: url("quiet"), lastReadChapterNumber: 10 })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet", 11)),
                () => on(a, () => visit("harbor", 40)),
                () => on(b, () => visit("harbor", 41)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)
        const read = (d: Device) => Object.fromEntries(d.manga.map(m => [m.id, m.lastReadChapterNumber]).sort())
        const want = { [`${src}:manga:harbor`]: 41, [id]: 11 }
        expect([read(a), read(b)]).toEqual([want, want])
    })
})

// A turns a site on, or adds it, while chapters of it are open in other tabs there.
describe("a site added on one device with its chapters open in other tabs", () => {
    const SITE = "reader.example"
    const DETECTED = `detected:${SITE}`
    const seriesUrl = (slug: string) => `https://${SITE}/manga/${slug}`
    const chapterOf = (slug: string, n: number) => `${seriesUrl(slug)}/chapter-${n}`
    const slugOf = (url: URL) => /^\/manga\/([^/]+)\/chapter-/.exec(url.pathname)?.[1]
    const adapter = {
        manifest: { id: SITE, name: "Reader", domains: [SITE] },
        match: (url: URL) => (slugOf(url) ? "chapter" : "none"),
        parseMangaUrl: (url: URL) => {
            const slug = slugOf(url)
            return slug ? { sourceMangaId: slug, mangaUrl: seriesUrl(slug) } : undefined
        }
    } as unknown as NonNullable<ReturnType<typeof findSource>>
    const siteTitle = (sourceId: string, slug: string, n: number) =>
        title(`${sourceId}:manga:${slug}`, {
            sourceId,
            sourceMangaId: slug,
            mangaUrl: seriesUrl(slug),
            sourceUrl: chapterOf(slug, n),
            lastReadChapterNumber: n
        })
    const openTabs = new Map<number, string>()

    beforeEach(async () => {
        const { closeTab } = await import("../on-page/tab-updated")
        for (const id of openTabs.keys()) closeTab(id)
        openTabs.clear()
        vi.mocked(resolveChapterUrl).mockRejectedValue(new Error("offline"))
        vi.spyOn(fakeBrowser.tabs, "query").mockImplementation(
            async () => [...openTabs].map(([id, url]) => ({ id, url, status: "complete" })) as never
        )
    })

    afterEach(() => vi.mocked(fakeBrowser.tabs.query).mockRestore())

    async function openTab(id: number, url: string): Promise<void> {
        const { handleTabUpdated } = await import("../on-page/tab-updated")
        openTabs.set(id, url)
        await handleTabUpdated(id, { url, status: "loading" }, { url })
    }

    async function siteIsOn<T>(act: () => Promise<T>): Promise<T> {
        const { backgroundWorkSettled } = await import("../on-page/capture")
        vi.mocked(findSource).mockImplementation(url => (url.hostname === SITE ? adapter : undefined))
        sourceRegistry.upsert(adapter)
        try {
            const result = await act()
            await backgroundWorkSettled()
            return result
        } finally {
            sourceRegistry.unregister(SITE)
            vi.mocked(findSource).mockReset()
        }
    }

    const joinTabs = async () => {
        const { joinOpenTabs } = await import("../on-page")
        tick()
        await joinOpenTabs(SITE)
    }

    it.each(SEEDS)("leaves each title once on both, under the site (seed %i)", async seed => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        const { readerHandlers } = await import("../on-page/handlers")
        const [a, b] = await startWith(siteTitle(DETECTED, "quiet", 2), siteTitle(DETECTED, "harbor", 5), title("y"))
        await on(a, () => openTab(8, chapterOf("harbor", 6)))
        await on(a, () => openTab(9, chapterOf("meadow", 3)))
        const add = () =>
            on(a, () =>
                siteIsOn(async () => {
                    tick()
                    const moves: [string, string][] = []
                    await promoteDetectedManga(DETECTED, SITE, undefined, (f, t) => moves.push([f, t]))
                    for (const [f, t] of moves) await recordTombstone(f, t)
                })
            )
        const marked = () =>
            on(a, () =>
                siteIsOn(async () => {
                    tick()
                    const url = chapterOf("lantern", 9)
                    const answer = await readerHandlers["work:track-detected"]!(
                        { type: "work:track-detected", url, markRead: true },
                        { sender: { tab: { id: 10, url } } } as never
                    )
                    expect(answer).toMatchObject({ tracked: true })
                })
            )
        const random = rng(seed)
        const joined = () => on(a, () => siteIsOn(joinTabs))
        const steps = shuffle(
            [joined, marked, () => sync(a), () => sync(b), () => on(b, () => rateHere("y", 4))],
            random
        )
        steps.splice(Math.floor(random() * 2), 0, add)
        for (const step of steps) await step()
        await converge(a, b)
        await converge(a, b)

        const read = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        const want = {
            [`${SITE}:manga:harbor`]: 6,
            [`${SITE}:manga:lantern`]: 9,
            [`${SITE}:manga:meadow`]: 3,
            [`${SITE}:manga:quiet`]: 2,
            y: undefined
        }
        expect([read(a.manga), read(b.manga)]).toEqual([want, want])
        expect([...account.live().keys()].sort()).toEqual(Object.keys(want).sort())
        for (const device of [a, b]) await settled(device)
    })

    // The site was added before this version, which left the series under its detected title, on the www address.
    const heldOnTwin = (): LibraryManga => ({
        ...siteTitle(DETECTED, "harbor", 2),
        mangaUrl: `https://www.${SITE}/manga/harbor`,
        sourceUrl: `https://www.${SITE}/manga/harbor/chapter-2`,
        rating: 4
    })
    const readOn = (device: Device, hasSite: boolean) => async (n: number) => {
        const { readerHandlers } = await import("../on-page/handlers")
        const type = hasSite ? "chapter:track" : "work:track-detected"
        const url = chapterOf("harbor", n)
        const read = async () => {
            tick()
            return readerHandlers[type]!({ type, url } as never, { sender: { tab: { id: 10, url } } } as never)
        }
        expect(await on(device, () => (hasSite ? siteIsOn(read) : read()))).toMatchObject({ tracked: true })
    }
    // What an update check of the added site finds on the title, wherever the title is by then.
    const checkedOn = (device: Device) => async (last: number) => {
        const { applyUpdateCheckResult } = await import("../../core/repositories/library")
        await on(device, async () => {
            tick()
            const [held] = await db.manga.toArray()
            const chapters = Array.from({ length: last }, (_, i) => ({
                id: `${SITE}:chapter:harbor:${i + 1}`,
                mangaId: held!.id,
                sourceId: SITE,
                title: `Chapter ${i + 1}`,
                url: chapterOf("harbor", i + 1),
                sortKey: i + 1
            }))
            await applyUpdateCheckResult({
                mangaId: held!.id,
                chapters,
                latest: chapters.at(-1),
                previousLatestChapterId: held!.latestChapterId,
                previousLatestChapterNumber: held!.latestChapterNumber,
                profileListed: true
            })
        })
    }
    const steppedOn = (bHasSite: boolean, a: Device, b: Device) => {
        const syncOn = (device: Device, hasSite: boolean) => () =>
            hasSite ? siteIsOn(() => sync(device)) : sync(device)
        return {
            readA: readOn(a, true),
            readB: readOn(b, bHasSite),
            syncA: syncOn(a, true),
            syncB: syncOn(b, bHasSite)
        }
    }

    it.each(SEEDS.flatMap(seed => [true, false].map(bHasSite => ({ seed, bHasSite }))))(
        "a detected title read on goes on as one title with its rating (seed $seed, B has the site: $bHasSite)",
        async ({ seed, bHasSite }) => {
            const [a, b] = await startWith(heldOnTwin())
            const { readA, readB, syncA, syncB } = steppedOn(bHasSite, a, b)
            const random = rng(seed)
            const steps = shuffle([() => readA(3), () => readB(4), () => readA(5), syncA, syncA, syncB, syncB], random)
            for (const step of steps) {
                await step()
                expect([a.manga.length, b.manga.length]).toEqual([1, 1])
            }
            for (const step of [syncA, syncB, syncA, syncB]) await step()

            const kept = (rows: Partial<LibraryManga>[]) =>
                rows.map(row => [row.id, row.rating, row.lastReadChapterNumber])
            expect(kept(a.manga)).toEqual([[a.manga[0]!.id, 4, 5]])
            expect(kept(b.manga)).toEqual(kept(a.manga))
            expect([...account.live().keys()]).toEqual([a.manga[0]!.id])
            for (const device of [a, b]) await settled(device)
        }
    )

    it.each(SEEDS)("checks of a detected title change only its latest chapter (seed %i)", async seed => {
        const after = async (checks: boolean) => {
            startNewAccount()
            const [a, b] = await startWith(heldOnTwin())
            const { readA, readB, syncA, syncB } = steppedOn(true, a, b)
            const checkA = async (last: number) => (checks ? checkedOn(a)(last) : undefined)
            const steps = [() => checkA(8), () => checkA(9), () => readA(3), () => readB(4), syncA, syncA, syncB, syncB]
            for (const step of [...shuffle(steps, rng(seed)), () => checkA(9), syncA, syncB, syncA, syncB]) {
                await step()
                expect([a.manga.length, b.manga.length]).toEqual([1, 1])
            }
            for (const device of [a, b]) await settled(device)
            return [a, b].map(({ manga: [only] }) => ({
                id: only!.id,
                rating: only!.rating,
                read: only!.lastReadChapterNumber,
                latest: only!.latestChapterNumber
            }))
        }
        const [a, b] = await after(true)
        expect(b).toEqual(a)
        expect(await after(false)).toEqual([a, b].map(row => ({ ...row, latest: undefined })))
        expect(a).toMatchObject({ rating: 4, latest: 9 })
    })

    // B adds the site, which moves its detected title under it, while the other devices never add it.
    const movedOn = (device: Device) => async () => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        const { recordTombstone } = await import("./account")
        await on(device, () =>
            siteIsOn(async () => {
                tick()
                const moves: [string, string][] = []
                await promoteDetectedManga(DETECTED, SITE, undefined, (f, t) => moves.push([f, t]))
                for (const [f, t] of moves) await recordTombstone(f, t)
            })
        )
    }
    const harborOn = (...devices: Device[]) =>
        devices.map(({ manga }) => manga.filter(row => row.id !== "y").map(row => [row.id, row.lastReadChapterNumber]))
    const isHarborAt = (n: number, ...devices: Device[]) =>
        expect(harborOn(...devices)).toEqual(devices.map(() => [[`${SITE}:manga:harbor`, n]]))

    it("a detected title first read on A after B moved its own copy does not lower how far B read", async () => {
        const [a, b] = await startWith(title("y"))
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        await syncB()
        await movedOn(b)()
        await syncB()
        await readOn(a, false)(2)
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("early chapters opened on A and C leave the title as far as B read (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = await startWith(title("y"))
        const c = newDevice("C")
        await sync(c)
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        if (random() < 0.5) await syncB()
        const steps = [() => readOn(a, false)(2), () => readOn(c, false)(3), () => sync(a), () => sync(c), syncB]
        for (const step of shuffle([movedOn(b), ...steps, ...steps.slice(2)], random)) await step()
        for (let i = 0; i < 4; i++) for (const step of shuffle(steps.slice(2), random)) await step()
        isHarborAt(5, a, b, c)
        for (const device of [a, b, c]) await settled(device)
    })

    it.each(cases(["before B's move is known", "after the removal was sent", "after the move arrived"]))(
        "removed on A $timing and read again there starts over on both (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
            const syncB = () => siteIsOn(() => sync(b))
            const sent = timing === "after the removal was sent"
            const arrived = timing === "after the move arrived"
            await movedOn(b)()
            if (arrived || (!sent && seed % 2)) await syncB()
            if (arrived) await sync(a)
            await on(a, () => removeHere(a.manga.find(row => row.id !== "y")!.id))
            if (sent) {
                await sync(a)
                await syncB()
            }
            await readOn(a, false)(2)
            for (const step of shuffle([() => sync(a), syncB], rng(seed))) await step()
            for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
            isHarborAt(2, a, b)
        }
    )

    it("a title that started over once does not start over again when B moves it", async () => {
        const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
        const syncB = () => siteIsOn(() => sync(b))
        const both = async () => {
            for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        }
        await on(a, () => removeHere(`${DETECTED}:manga:harbor`))
        await sync(a)
        await readOn(a, false)(8)
        await both()
        await movedOn(b)()
        await syncB()
        await sync(a)
        tick()
        a.manga.push({ ...siteTitle(DETECTED, "harbor", 2), addedAt: Date.now(), updatedAt: Date.now() })
        await both()
        isHarborAt(8, a, b)
    })

    describe("A removes the site's title that B is still using", () => {
        const HARBOR = `${SITE}:manga:harbor`
        const WWW = { mangaUrl: `https://www.${SITE}/manga/harbor`, sourceUrl: heldOnTwin().sourceUrl }
        // B moved the title under the site and A, without the site, has it from the account, read to 8.
        async function heldByBoth(at: Partial<LibraryManga> = {}) {
            const [a, b] = await startWith(title("y"), { ...siteTitle(DETECTED, "harbor", 8), ...at })
            const syncA = () => sync(a)
            const syncB = () => siteIsOn(() => sync(b))
            const settle = async (...steps: (() => Promise<unknown>)[]) => {
                for (let i = 0; i < 4; i++) for (const step of steps) await step()
            }
            await movedOn(b)()
            await settle(syncB, syncA)
            isHarborAt(8, a, b)
            return { a, b, syncA, syncB, settle }
        }
        const onB = {
            "rated it": (b: Device) => on(b, () => rateHere(HARBOR, 4)),
            "opened chapter 9": (b: Device) => readOn(b, true)(9)
        }

        it.each(Object.keys(onB).flatMap(did => SEEDS.flatMap(seed => [{}, WWW].map(at => ({ did, seed, at })))))(
            "and reads chapter 2, B $did and syncs first: it starts over on both (seed $seed, $at)",
            async step => {
                const { a, b, syncA, syncB, settle } = await heldByBoth(step.at)
                const act = () => onB[step.did as keyof typeof onB](b)
                const read = () => readOn(a, false)(2)
                await on(a, () => removeHere(HARBOR))
                const [first, last] = shuffle([act, read], rng(step.seed))
                await first!()
                if (step.seed % 3 === 0) await syncB()
                await last!()
                await settle(syncB, syncA)
                isHarborAt(last === act && step.did === "opened chapter 9" ? 9 : 2, a, b)
                for (const device of [a, b]) await settled(device)
            }
        )

        it("and reads chapter 2 and adds the site before its sync: it starts over on both", async () => {
            const { a, b, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            await readOn(a, false)(2)
            await movedOn(a)()
            await settle(syncB, () => siteIsOn(() => sync(a)))
            isHarborAt(2, a, b)
        })

        it("and adds it back by hand: it starts over on both", async () => {
            const { a, b, syncA, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            tick()
            const { lastReadChapterNumber: _read, ...unread } = siteTitle(SITE, "harbor", 1)
            a.manga.push({ ...unread, addedAt: Date.now(), updatedAt: Date.now() })
            await settle(syncA, syncB)
            expect(harborOn(a, b)).toEqual([[[HARBOR, undefined]], [[HARBOR, undefined]]])
        })

        it("and reads nothing: it goes from B and stays away", async () => {
            const { a, b, syncA, syncB, settle } = await heldByBoth()
            await on(a, () => removeHere(HARBOR))
            await settle(syncA, syncB)
            expect(harborOn(a, b)).toEqual([[], []])
            expect([...account.live().keys()]).toEqual(["y"])
        })

        it.each(["read again", "not read"])(
            "and B's rating brings it back: a copy A opens after that does not start over (%s)",
            async how => {
                const { a, b, syncA, syncB, settle } = await heldByBoth()
                await on(a, () => removeHere(HARBOR))
                await onB["rated it"](b)
                if (how === "read again") await readOn(a, false)(2)
                await settle(syncB, syncA)
                const read = how === "read again" ? 2 : 8
                isHarborAt(read, a, b)
                tick()
                a.manga.push({ ...siteTitle(DETECTED, "harbor", 1), addedAt: Date.now(), updatedAt: Date.now() })
                await settle(syncA, syncB)
                isHarborAt(read, a, b)
            }
        )
    })

    it("a removed detected title that comes back as the site's own does not start over later", async () => {
        const [a, b] = await startWith(title("y"), siteTitle(DETECTED, "harbor", 5))
        const syncB = () => siteIsOn(() => sync(b))
        await movedOn(b)()
        // What B did with it is why it comes back: a title nobody used goes with the removal.
        await on(b, () => rateHere(`${SITE}:manga:harbor`, 4))
        await on(a, () => removeHere(`${DETECTED}:manga:harbor`))
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
        tick()
        a.manga.push({ ...siteTitle(DETECTED, "harbor", 2), addedAt: Date.now(), updatedAt: Date.now() })
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(5, a, b)
    })

    it.each(SEEDS)("a number lowered by hand on the copy A opened stays lowered on both (seed %i)", async seed => {
        const [a, b] = await startWith(title("y"))
        const syncB = () => siteIsOn(() => sync(b))
        b.manga.push(siteTitle(DETECTED, "harbor", 5))
        await syncB()
        await movedOn(b)()
        await syncB()
        await readOn(a, false)(6)
        tick()
        await on(a, () => titles.setChapterNumbers(`${DETECTED}:manga:harbor`, { lastReadChapterNumber: 2 }))
        for (const step of shuffle([() => sync(a), () => sync(a), syncB, syncB], rng(seed))) await step()
        for (let i = 0; i < 3; i++) for (const step of [() => sync(a), syncB]) await step()
        isHarborAt(2, a, b)
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("A without the site reads on in B's title, added from the www address (seed %i)", async seed => {
        const [a, b] = await startWith({ ...heldOnTwin(), id: `${SITE}:manga:harbor`, sourceId: SITE })
        const syncB = () => siteIsOn(() => sync(b))
        const reads = [3, 4, 6].map(n => () => readOn(a, false)(n))
        for (const step of shuffle([...reads, () => readOn(b, true)(5), () => sync(a), syncB, syncB], rng(seed))) {
            await step()
            expect([a.manga.length, b.manga.length]).toEqual([1, 1])
        }
        for (const step of [() => sync(a), syncB, () => sync(a), syncB]) await step()
        isHarborAt(6, a, b)
        expect([a, b].map(({ manga }) => manga[0]!.rating)).toEqual([4, 4])
        for (const device of [a, b]) await settled(device)
    })

    it.each(SEEDS)("a detected title removed on B leaves one title at most, the same on both (seed %i)", async seed => {
        const [a, b] = await startWith(heldOnTwin())
        const { readA, syncA, syncB } = steppedOn(false, a, b)
        const remove = async () => {
            tick()
            await on(b, () => removeHere(b.manga[0]!.id))
        }
        const steps = shuffle([remove, () => readA(3), syncA, syncB], rng(seed))
        for (const step of steps) await step()
        for (const step of [syncA, syncB, syncA, syncB]) await step()

        const ids = (device: Device) => device.manga.map(row => row.id)
        expect(ids(a).length).toBeLessThanOrEqual(1)
        expect(ids(b)).toEqual(ids(a))
        expect([...account.live().keys()]).toEqual(ids(a))
    })

    const HARBOR = `${SITE}:manga:harbor`
    const removals = ["removed there", "added and removed there", "removed here", "not removed"] as const
    it.each(cases(removals))(
        "opened before its title was $timing: turning the site on keeps that (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(
                ...(timing === "added and removed there" ? [] : [siteTitle(SITE, "harbor", 5)]),
                title("y")
            )
            const openedAt = Date.now() + 1000
            const open = () => {
                vi.setSystemTime(openedAt)
                return openTab(8, chapterOf("harbor", 6))
            }
            await on(a, open)
            // Both devices share this worker, so what B's removal does to A's open tab is undone.
            const removeThere = async () => {
                const { closeTab } = await import("../on-page/tab-updated")
                await on(b, () => removeHere(HARBOR))
                const now = Date.now()
                closeTab(8)
                await on(a, open)
                vi.setSystemTime(now)
            }
            const addThere = () =>
                on(b, async () => {
                    tick()
                    await db.manga.put(siteTitle(SITE, "harbor", 5))
                })
            const inOrder: Record<(typeof removals)[number], (() => Promise<unknown>)[]> = {
                "removed there": [removeThere, () => sync(b), () => sync(a)],
                "added and removed there": [addThere, () => sync(b), removeThere, () => sync(b), () => sync(a)],
                "removed here": [() => on(a, () => removeHere(HARBOR))],
                "not removed": []
            }
            const random = rng(seed)
            const steps: (() => Promise<unknown>)[] = shuffle(
                [() => on(b, () => rateHere("y", 4)), () => sync(a), () => sync(b)],
                random
            )
            let at = 0
            for (const step of inOrder[timing]) {
                at += Math.floor(random() * (steps.length - at + 1))
                steps.splice(at++, 0, step)
            }
            for (const step of steps) await step()
            await on(a, () => siteIsOn(joinTabs))
            await converge(a, b)
            await converge(a, b)

            const want = timing === "not removed" ? [HARBOR, "y"] : ["y"]
            expect([a.manga.map(m => m.id).sort(), b.manga.map(m => m.id).sort()]).toEqual([want, want])
            expect([...account.live().keys()].sort()).toEqual(want)
            if (timing === "not removed") {
                expect(b.manga.find(m => m.id === HARBOR)?.lastReadChapterNumber).toBe(6)
            }
        }
    )

    // Minutes B's clock is off by.
    const clocks = { "is right": 0, "is a minute slow": -1, "is an hour slow": -60, "is an hour fast": 60 }
    it.each(cases(Object.keys(clocks) as (keyof typeof clocks)[]))(
        "removed on the other device, whose clock $timing: a page heard of before stays without it, one opened later adds it (seed $seed)",
        async ({ timing, seed }) => {
            const [a, b] = await startWith(title("y"))
            let isOpen = false
            let isRemoved = false
            let heardFirst: "page" | "removal" | undefined
            const open = async () => {
                isOpen = true
                heardFirst ??= "page"
                await on(a, () => openTab(8, chapterOf("harbor", 6)))
            }
            const syncA = async () => {
                await sync(a)
                if (isRemoved) heardFirst ??= "removal"
            }
            const thenB = (act: () => Promise<unknown>) => async () => {
                const now = Date.now()
                vi.setSystemTime(now + clocks[timing] * 60_000)
                await act()
                vi.setSystemTime(now + 5000)
                // Both devices share this worker, so what B does to A's open tab is undone.
                const { closeTab } = await import("../on-page/tab-updated")
                closeTab(8)
                if (isOpen) await on(a, () => openTab(8, chapterOf("harbor", 6)))
            }
            const random = rng(seed)
            const steps = [
                thenB(() => on(b, () => db.manga.put(siteTitle(SITE, "harbor", 5)))),
                thenB(() => sync(b)),
                thenB(() => on(b, () => removeHere(HARBOR))),
                thenB(async () => {
                    await sync(b)
                    isRemoved = true
                }),
                syncA
            ]
            for (const step of [open, syncA, syncA]) steps.splice(Math.floor(random() * (steps.length + 1)), 0, step)
            for (const step of steps) await step()
            expect(account.rows.get(HARBOR)?.deleted).toBe(true)

            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual(heardFirst === "page" ? ["y"] : [HARBOR, "y"])
            if (heardFirst !== "page") return
            await converge(a, b)
            expect([a.manga.map(m => m.id), b.manga.map(m => m.id)]).toEqual([["y"], ["y"]])
        }
    )

    it.each(SEEDS)("a removal made here does not count again when the account tells of it (seed %i)", async seed => {
        const [a, b] = await startWith(siteTitle(SITE, "harbor", 5), title("y"))
        await on(a, () => removeHere(HARBOR))
        tick()
        const steps = [() => sync(a), () => sync(a), () => on(a, () => rateHere("y", 4))]
        const open = () => on(a, () => openTab(8, chapterOf("harbor", 6)))
        for (const step of [open, ...shuffle(steps, rng(seed))]) await step()
        await on(a, () => siteIsOn(joinTabs))
        await converge(a, b)
        expect([a.manga.map(m => m.id).sort(), b.manga.map(m => m.id).sort()]).toEqual([
            [HARBOR, "y"],
            [HARBOR, "y"]
        ])
    })

    it.each(["elsewhere.example", "detected:elsewhere.example"])(
        "removing the title of the same name on %s does not count against the one open here, after a sync either",
        async sourceId => {
            const id = `${sourceId}:manga:harbor`
            const mangaUrl = "https://elsewhere.example/manga/harbor"
            const elsewhere = { sourceId, sourceMangaId: "harbor", mangaUrl, sourceUrl: `${mangaUrl}/chapter-5` }
            const [a] = await startWith(title(id, elsewhere), title("y"))
            await on(a, () => openTab(8, chapterOf("harbor", 6)))
            await on(a, () => removeHere(id))
            await sync(a)
            await sync(a)
            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual([HARBOR, "y"])
        }
    )

    it("a removal the account answers a push with keeps the open tab from adding the title", async () => {
        const [a, b] = await startWith(siteTitle(SITE, "harbor", 5), title("y"))
        await on(a, () => openTab(8, chapterOf("harbor", 6)))
        await on(a, () => rateHere(HARBOR, 4))
        tick()
        account.duringNextPush = async () => {
            account.apply([
                { clientId: HARBOR, title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: Date.now() }
            ])
        }
        await sync(a)
        expect(account.answers.flatMap(answer => answer.rejected.map(r => r.reason))).toContain("deleted")
        expect(a.manga.map(m => m.id)).toEqual(["y"])
        await on(a, () => siteIsOn(joinTabs))
        await converge(a, b)
        expect([a.manga.map(m => m.id), b.manga.map(m => m.id)]).toEqual([["y"], ["y"]])
    })

    it.each([
        ["before the page of the removal came keeps its title out", 0, ["y"]],
        ["after it adds its title, though the last page is still to come", 1, [HARBOR, "y"]]
    ])("a chapter of a title removed elsewhere, opened %s", async (_when, page, expected) => {
        const [a, b] = await startWith(title("y"))
        await on(b, () => db.manga.add(siteTitle(SITE, "harbor", 5)))
        for (const change of [() => removeHere(HARBOR), () => rateHere("y", 4)]) {
            await sync(b)
            await on(b, change)
        }
        await sync(b)
        const { handleTabUpdated } = await import("../on-page/tab-updated")
        const url = chapterOf("harbor", 6)
        account.pageSize = 1
        const pull = account.pull.bind(account)
        let pages = 0
        vi.spyOn(account, "pull").mockImplementation(cursor => {
            if (pages++ === page) {
                openTabs.set(8, url)
                void handleTabUpdated(8, { url, status: "loading" }, { url })
            }
            return pull(cursor)
        })
        await sync(a)
        vi.mocked(account.pull).mockRestore()
        expect(pages).toBeGreaterThan(1)
        await on(a, () => siteIsOn(joinTabs))
        expect(a.manga.map(m => m.id).sort()).toEqual(expected)
    })

    describe("many removals in one answer", () => {
        const id = (slug: string) => `${SITE}:manga:${slug}`
        const books = (count: number) => Array.from({ length: count }, (_, i) => `book-${i}`)
        type Marks = [number, { page: string; titleRemoved?: true }][]
        const marks = async (): Promise<Marks> =>
            ((await fakeBrowser.storage.session.get("openChapterPages"))["openChapterPages"] ?? []) as Marks
        const flagged = (held: Marks) => held.filter(([, mark]) => mark.titleRemoved).map(([, mark]) => mark.page)
        const here = async () => (await db.manga.toCollection().primaryKeys()) as string[]

        let begin: (typeof import("../../background/user-sources-ready"))["beginUserSourcesInit"]
        beforeEach(async () => {
            begin = (await import("../../background/user-sources-ready")).beginUserSourcesInit
            account.pageSize = 300
            await fakeBrowser.storage.session.clear()
        })
        afterEach(async () => {
            const { session } = fakeBrowser.storage
            if (vi.isMockFunction(session.set)) vi.mocked(session.set).mockRestore()
            await begin(async () => undefined)
        })

        // Both devices hold the books; B removes them, and only then are chapters of them opened on A.
        async function removedThere(slugs: string[], opened: string[]): Promise<Device> {
            const [a, b] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)), title("y"))
            for (const slug of slugs) await on(b, () => removeHere(id(slug)))
            await sync(b)
            tick()
            for (const [i, slug] of opened.entries()) await on(a, () => openTab(100 + i, chapterOf(slug, 2)))
            await marks()
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            return a
        }

        // Runs `during` before each write of the marks, and leaves the write enough time for a deletion that does not
        // wait for it.
        function watchWrites(during: (next: Marks, nth: number) => Promise<void> = async () => undefined) {
            const write = fakeBrowser.storage.session.set
            let nth = 0
            return vi.spyOn(fakeBrowser.storage.session, "set").mockImplementation(async items => {
                await new Promise(resolve => setTimeout(resolve, 3))
                await during(structuredClone(items["openChapterPages"]) as Marks, ++nth)
                await write(items)
            })
        }

        const staysGone = async (a: Device, left: string[]) => {
            await on(a, () => siteIsOn(joinTabs))
            expect(a.manga.map(m => m.id).sort()).toEqual(left)
        }

        it("lists the tabs once, and marks each page before its title goes", async () => {
            const slugs = books(30)
            const a = await removedThere(slugs, [...slugs.slice(5, 15), "unrelated"])
            const set = watchWrites(async next => {
                const known = await here()
                const stored = flagged(await marks())
                for (const page of flagged(next).filter(page => !stored.includes(page))) {
                    expect(known).toContain(id(slugOf(new URL(page))!))
                }
            })
            await sync(a)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            expect(set).toHaveBeenCalledTimes(10)
            set.mockRestore()
            expect(flagged(await marks()).sort()).toEqual(
                slugs
                    .slice(5, 15)
                    .map(slug => chapterOf(slug, 2))
                    .sort()
            )
            await staysGone(a, [id("unrelated"), "y"])
        })

        it("lists the tabs once for titles this device cleared itself, and writes nothing more", async () => {
            const slugs = books(30)
            const [a] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)))
            await on(a, () => openTab(100, chapterOf("book-3", 2)))
            await on(a, () => clearHere())
            await sync(a)
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            const set = watchWrites()
            await sync(a)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            expect(set).not.toHaveBeenCalled()
            set.mockRestore()
            await staysGone(a, [])
        })

        it.each(["rates", "removes"])("lists the tabs once when the account turns down what A %s", async what => {
            const slugs = books(6)
            const [a] = await startWith(...slugs.map(slug => siteTitle(SITE, slug, 1)))
            await on(a, () => openTab(100, chapterOf("book-3", 2)))
            for (const slug of slugs) {
                await on(a, () => (what === "rates" ? rateHere(id(slug), 4) : removeHere(id(slug))))
            }
            tick()
            account.duringNextPush = async () => {
                account.apply(
                    slugs.map(slug => ({
                        clientId: id(slug),
                        title: "x",
                        normalizedTitle: "x",
                        deleted: true,
                        clientUpdatedAt: Date.now()
                    }))
                )
            }
            vi.mocked(fakeBrowser.tabs.query).mockClear()
            await sync(a)
            expect(account.answers.at(-1)?.rejected).toHaveLength(6)
            expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
            await staysGone(a, [])
        })

        it.each(["handled at once", "handled only after the sync"])(
            "keeps out a title whose page is opened midway, the page %s",
            async when => {
                const a = await removedThere(books(6), ["book-0"])
                let ready!: () => void
                if (when !== "handled at once") {
                    void begin(() => new Promise<void>(resolve => (ready = resolve)))
                }
                let opening: Promise<void> | undefined
                const set = watchWrites(async (_next, nth) => {
                    if (nth > 1) return
                    expect(await here()).toHaveLength(7)
                    opening = openTab(200, chapterOf("book-4", 2))
                })
                await sync(a)
                set.mockRestore()
                expect(fakeBrowser.tabs.query).toHaveBeenCalledTimes(1)
                expect(flagged(await marks())).toContain(chapterOf("book-4", 2))
                ready?.()
                await opening
                await staysGone(a, ["y"])
            }
        )

        it("keeps nothing of a private tab opened midway", async () => {
            const a = await removedThere(books(6), ["book-0"])
            const { handleTabUpdated } = await import("../on-page/tab-updated")
            const url = chapterOf("book-4", 2)
            const set = watchWrites(async (_next, nth) => {
                if (nth === 1) await handleTabUpdated(200, { url, status: "loading" }, { url, incognito: true })
            })
            await sync(a)
            set.mockRestore()
            expect((await marks()).map(([tabId]) => tabId)).toEqual([100])
        })

        it("keeps the titles out when no mark can be written, and holds no mark that would add one", async () => {
            const slugs = books(4)
            const a = await removedThere(slugs, slugs)
            expect(await marks()).toHaveLength(4)
            const set = vi.spyOn(fakeBrowser.storage.session, "set").mockRejectedValue(new Error("full"))
            await sync(a)
            expect(await marks()).toEqual([])
            set.mockRestore()
            await staysGone(a, ["y"])
        })

        it("applies removals after the other changes, in the order the account sent them", async () => {
            const [a, b] = await startWith(...books(3).map(slug => siteTitle(SITE, slug, 1)), title("y"), title("z"))
            for (const step of [
                () => removeHere(id("book-0")),
                () => rateHere("y", 4),
                () => removeHere(id("book-1")),
                () => rateHere("z", 5),
                () => removeHere(id("book-2"))
            ]) {
                await on(b, step)
                await sync(b)
            }
            tick()
            for (const [i, slug] of books(3).entries()) await on(a, () => openTab(100 + i, chapterOf(slug, 2)))
            await marks()
            const seen: string[] = []
            const set = watchWrites(async () => {
                const rows = await db.manga.toArray()
                seen.push(rows.map(row => `${row.id.split(":").at(-1)}${row.rating ?? ""}`).join(" "))
            })
            await sync(a)
            set.mockRestore()
            expect(seen).toEqual(["book-0 book-1 book-2 y4 z5", "book-1 book-2 y4 z5", "book-2 y4 z5"])
            await staysGone(a, ["y", "z"])
        })

        it("leaves every title that went marked, and the others whole, when the sync stops halfway", async () => {
            const slugs = books(6)
            const a = await removedThere(slugs, slugs)
            let stopped: Promise<unknown> | undefined
            const set = watchWrites(async (_next, nth) => {
                if (nth === 3) stopped = accountHandlers["account:unlink"]!({ type: "account:unlink" } as never, ctx)
            })
            await on(a, async () => {
                await runAccountSync()
                await stopped
            })
            set.mockRestore()
            const left = a.manga.map(m => m.id)
            expect(left).toEqual([...slugs.slice(3).map(id), "y"])
            expect(flagged(await marks()).sort()).toEqual(slugs.slice(0, 3).map(slug => chapterOf(slug, 2)))
            await staysGone(a, left)
            expect(a.manga.find(m => m.id === id("book-5"))?.lastReadChapterNumber).toBe(2)
        })
    })
})

// Both devices read titles on a site while it was off. A then turns it on from the Library or Sources page; B never does.
describe("a site turned on from the Library on one device, with titles read before", () => {
    const SITE = "reader.example"
    const FROM = `detected:${SITE}`
    const seriesUrl = (slug: string) => `https://${SITE}/manga/${slug}`
    const profile = {
        profileFormat: 2,
        id: SITE,
        name: "Reader",
        engine: "generic",
        origin: `https://${SITE}`,
        domains: [SITE],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${SITE}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" }
    }
    const held = (sourceId: string, slug: string, n: number) =>
        title(`${sourceId}:manga:${slug}`, {
            sourceId,
            sourceMangaId: slug,
            mangaUrl: seriesUrl(slug),
            sourceUrl: `${seriesUrl(slug)}/chapter-${n}`,
            lastReadChapterNumber: n,
            lastReadAt: Date.now()
        })
    const read = (sourceId: string, slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${seriesUrl(slug)}/chapter-${n}`,
            sourceId,
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: seriesUrl(slug) }
        })
    }

    afterEach(async () => {
        sourceRegistry.unregister(SITE)
        await db.archProfiles.clear()
        vi.restoreAllMocks()
    })

    it.each(SEEDS)("leaves each title once on both, with the furthest read (seed %i)", async seed => {
        const { fixItHandlers } = await import("../sources/fix-it-handlers")
        const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
        const { putArchProfile } = await import("../../core/repositories/sources")
        vi.spyOn(fakeBrowser.permissions, "contains").mockImplementation((async () => true) as never)
        vi.spyOn(fakeBrowser.permissions, "getAll").mockImplementation((async () => ({ origins: [] })) as never)
        vi.spyOn(fakeBrowser.tabs, "query").mockImplementation((async () => []) as never)
        const random = rng(seed)
        const [a, b] = await startWith(
            held(FROM, "quiet", 2),
            held(FROM, "harbor", 5),
            held(SITE, "harbor", 3),
            title("y")
        )
        await converge(a, b)
        // Only A has the site, and only once it is turned on.
        let turnedOn = false
        const onA = <T>(act: () => Promise<T>) =>
            on(a, async () => {
                await putArchProfile(SITE, profile as never, "user")
                if (turnedOn) await resyncStoredArchProfiles()
                return act().finally(async () => {
                    sourceRegistry.unregister(SITE)
                    await db.archProfiles.clear()
                })
            })
        const syncA = async () => {
            tick()
            expect((await onA(() => runAccountSync())).syncProblem).toBeUndefined()
        }
        const turnOn = async () => {
            tick()
            turnedOn = true
            const answer = await onA(() =>
                fixItHandlers["fixit:enable-site"]!({ type: "fixit:enable-site", sourceId: SITE } as never, ctx)
            )
            expect(answer).toEqual({ enabled: true })
            expect(a.manga.map(row => row.id).sort()).toEqual([`${SITE}:manga:harbor`, `${SITE}:manga:quiet`, "y"])
        }
        const steps = shuffle(
            [
                turnOn,
                () => onA(() => read(turnedOn ? SITE : FROM, "quiet", 6)),
                () => onA(() => rateHere("y", 4)),
                () => on(b, () => rateHere("y", 5)),
                syncA,
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        for (let i = 0; i < 4; i++) {
            await syncA()
            await sync(b)
        }

        const want = { [`${SITE}:manga:harbor`]: 5, [`${SITE}:manga:quiet`]: 6, y: undefined }
        const numbers = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        expect([numbers(a.manga), numbers(b.manga)]).toEqual([want, want])
        expect([...account.live().keys()].sort()).toEqual(Object.keys(want).sort())
        const sent = account.answers.length
        await syncA()
        await sync(b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

describe("two series of one site opened on two devices", () => {
    const seriesUrl = (slug: string) => `https://demo.example/novel/${slug}`
    const seriesIdOf = (url: string) => /\/novel\/([^/]+)/.exec(url)?.[1]
    const visit = (slug: string, n: number) => {
        tick()
        return trackExternalChapter({
            url: `${seriesUrl(slug)}/chapter-${n}`,
            sourceId: "demo",
            number: n,
            mangaInfo: { sourceMangaId: slug, mangaUrl: seriesUrl(slug) },
            matchers: { seriesIdOf, normalizeSlug: slug => slug.toLowerCase() }
        })
    }

    it.each(SEEDS)("keeps two titles with their own read position everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const [a, b] = await startWith(
            title("demo:manga:quiet", {
                sourceMangaId: "quiet",
                mangaUrl: seriesUrl("quiet"),
                lastReadChapterNumber: 10,
                rating: 4
            })
        )
        const steps = shuffle(
            [
                () => on(a, () => visit("quiet", 11)),
                () => on(a, () => visit("harbor", 40)),
                () => on(b, () => visit("harbor", 41)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)

        const read = (rows: Partial<LibraryManga>[]) =>
            Object.fromEntries(rows.map(row => [row.id, row.lastReadChapterNumber]).sort())
        const expected = { "demo:manga:harbor": 41, "demo:manga:quiet": 11 }
        expect(read(a.manga)).toEqual(expected)
        expect(read(b.manga)).toEqual(expected)
        expect(account.rows.get("demo:manga:quiet")).toMatchObject({ lastReadChapterNumber: 11, rating: 4 })
        expect(account.rows.get("demo:manga:harbor")).toMatchObject({ lastReadChapterNumber: 41 })
        for (const device of [a, b]) await settled(device)
    })
})

// WEEB-89. A title moved with Change source keeps the id of its old site, so reading there once more, on either
// device, must not move it back or mix the two sites' addresses.
describe("a title moved to another site and read once more on the old one", () => {
    const OTHER = { sourceId: "other", sourceMangaId: "s-two", mangaUrl: "https://other.example/manga/s-two" }
    const address = (row: Partial<LibraryManga> | Row | undefined) => ({
        sourceId: row?.sourceId,
        sourceMangaId: row?.sourceMangaId,
        mangaUrl: row?.mangaUrl
    })
    const readOld = (n: number) => {
        tick()
        return trackExternalChapter({
            url: chapterUrl("demo:manga:s", n),
            sourceId: "demo",
            number: n,
            mangaInfo: { sourceMangaId: "s", mangaUrl: "https://demo.example/manga/demo:manga:s" }
        })
    }

    it.each(SEEDS)("stays on the site it was moved to, with the furthest read everywhere (seed %i)", async seed => {
        const random = rng(seed)
        const id = "demo:manga:s"
        const [a, b] = await startWith(title(id, { sourceMangaId: "s", lastReadChapterNumber: 4, rating: 3 }))
        const home = address(b.manga[0])
        vi.mocked(listChaptersForSource).mockResolvedValue(
            [1, 2, 3, 4, 5, 6].map(n => ({
                id: `other:s:${n}`,
                mangaId: id,
                sourceId: "other",
                title: `Chapter ${n}`,
                url: `https://other.example/manga/s/ch-${n}`,
                sortKey: n
            })) as never
        )
        await on(a, async () => {
            tick()
            await libraryHandlers["library:switch"]!({ type: "library:switch", mangaId: id, ...OTHER } as never, ctx)
        })
        if (random() < 0.5) await sync(a)
        const steps = shuffle(
            [
                () => on(a, () => readOld(7)),
                () => on(b, () => readOld(8)),
                () => on(b, () => rateHere(id, 5)),
                () => sync(a),
                () => sync(b)
            ],
            random
        )
        for (const step of steps) await step()
        await converge(a, b)

        expect(address(a.manga[0])).toEqual(OTHER)
        expect(address(b.manga[0])).toEqual(home)
        expect(address(account.rows.get(id))).toEqual(OTHER)
        for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
            expect(row).toMatchObject({ lastReadChapterNumber: 8, rating: 5 })
        }
        const sent = account.answers.length
        await converge(a, b)
        expect(account.answers.length, "pushes after both devices settled").toBe(sent)
        for (const device of [a, b]) await settled(device)
    })
})

describe("a title linked by hand to another site, on two devices", () => {
    const id = "demo:manga:m"
    const oldId = (n: number) => `demo:chapter:m:${n}`
    const newId = (n: number) => `other:chapter:n:${n}`
    const series = "https://other.example/manga/n"
    const link = async () => {
        tick()
        const at = { sourceId: "other", sourceMangaId: "n" }
        await linkMangaToUrl(
            id,
            { ...at, mangaUrl: series, updatedAt: Date.now() },
            { ...at, mangaId: id, url: series, title: "M", addedAt: 1, updatedAt: Date.now() }
        )
    }
    // The new site lists 1 to 8.
    const refresh = async () => {
        tick()
        const listed = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({
            id: newId(n),
            mangaId: id,
            sourceId: "other",
            title: `Ch.${n}`,
            url: `${series}/chapter-${n}`,
            sortKey: n
        }))
        await putChapters(listed, { reading: await startListReading(id), counted: listed })
    }
    // Chapters 1 to 5 and 9 of the old site, of which this device opened `read`.
    const hold = async (read: number[]) => {
        for (const n of [1, 2, 3, 4, 5, 9])
            await db.chapters.put({
                id: oldId(n),
                mangaId: id,
                sourceId: "demo",
                title: `Ch.${n}`,
                url: chapterUrl("m", n),
                sortKey: n
            })
        for (const n of read) {
            const at = { mangaId: id, chapterId: oldId(n) }
            await db.progress.put({ ...at, pageIndex: 0, pageCount: 1, completed: true, updatedAt: n })
            await db.historyEvents.add({ ...at, type: "completed", occurredAt: n })
        }
    }

    // A device keeps its own site for a title, so where B links nothing the other site's list is not taken there.
    it.each(cases(["linked on both", "linked on A"]))(
        "$timing, keeps every read mark and one row a chapter (seed $seed)",
        async ({ timing, seed }) => {
            const both = timing === "linked on both"
            const [a, b] = await startWith(
                title(id, {
                    sourceMangaId: "m",
                    mangaUrl: "https://demo.example/manga/m",
                    latestChapterNumber: 5,
                    lastReadChapterNumber: 5,
                    lastReadAt: Date.now(),
                    rating: 3
                })
            )
            await on(a, () => hold([3, 5]))
            await on(b, () => hold([2, 9]))
            const steps = shuffle(
                [
                    () => on(a, link),
                    ...(both ? [() => on(b, link)] : []),
                    () => on(a, refresh),
                    () => on(b, refresh),
                    () => on(b, () => rateHere(id, 5)),
                    () => sync(a),
                    () => sync(b)
                ],
                rng(seed)
            )
            for (const step of steps) await step()
            await converge(a, b)
            for (const device of [a, b]) await on(device, refresh)
            await converge(a, b)

            const kept = (device: Device) =>
                on(device, async () => ({
                    rows: (await db.chapters.orderBy("sortKey").toArray()).map(row => row.id),
                    progress: (await db.progress.orderBy("updatedAt").toArray()).map(row => row.chapterId),
                    history: (await db.historyEvents.orderBy("occurredAt").toArray()).map(event => event.chapterId)
                }))
            const listed = [1, 2, 3, 4, 5, 6, 7, 8].map(newId)
            const onA = [3, 5].map(newId)
            const onB = [both ? newId(2) : oldId(2), oldId(9)]
            const rowsOnB = [...(both ? listed : [1, 2, 3, 4, 5].map(oldId)), oldId(9)]
            expect(await kept(a)).toEqual({ rows: listed, progress: onA, history: onA })
            expect(await kept(b)).toEqual({ rows: rowsOnB, progress: onB, history: onB })
            for (const row of [a.manga[0], b.manga[0], account.rows.get(id)]) {
                expect(row).toMatchObject({
                    lastReadChapterNumber: 5,
                    latestChapterNumber: both || row !== b.manga[0] ? 8 : 5,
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
