import { fakeBrowser } from "wxt/testing"
import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import {
    DAY,
    SKEWS,
    type Act,
    type Device,
    type Row,
    account,
    newDevice,
    titlesOf,
    on,
    tick,
    anHourLater,
    sync,
    syncTimes,
    sharing,
    title,
    SITE,
    DETECTED,
    HARBOR,
    HARBOR_DETECTED,
    harborChapter,
    harbor,
    withSiteAdded,
    send,
    rate,
    remove,
    openHarbor,
    addSite,
    everywhere,
    titlesEverywhere,
    all,
    harborRead,
    shuffled,
    startOver,
    scenario,
    ends
} from "../../test-support/devices-in-any-order"

const { db } = await import("../../core/db/database")
const { createBackup } = await import("../../core/repositories/backups")
const { getMovedTitles, toSyncItem } = await import("./account")
const { runAccountSync } = await import("./account-handlers")
const { answerRequest } = await import("../../background/dispatch")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { moveTitlesUnder } = await import("../sources")

describe("a detected title moves under its site", () => {
    scenario("removed on A, read again there and moved before A syncs starts over everywhere", async random => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 8))) as [Device, Device]
        await addSite(b)
        const syncB = () => withSiteAdded(() => sync(b))
        for (const step of [syncB, () => sync(a), syncB]) await step()
        await remove(a, HARBOR)
        await openHarbor(a, false, 2)
        await addSite(a)
        const syncA = () => withSiteAdded(() => sync(a))
        for (const step of [...shuffled([syncA, syncB], random), syncA, syncB, syncA, syncB]) await step()
        return ends(everywhere(HARBOR, "lastReadChapterNumber", a, b), 2)
    })
    for (const isAddedOnB of [false, true]) {
        const act: Act = async random => {
            const first = { ...harbor(DETECTED, 8), rating: 5 }
            const [a, b] = (await sharing(["A", "B"], title("y"), first)) as [Device, Device]
            await remove(a, HARBOR_DETECTED)
            await openHarbor(a, false, 2)
            await addSite(a)
            if (isAddedOnB) await addSite(b)
            const syncA = () => withSiteAdded(() => sync(a))
            const syncB = () => (isAddedOnB ? withSiteAdded(() => sync(b)) : sync(b))
            for (const step of [...shuffled([syncA, syncB], random), syncA, syncB, syncA, syncB]) await step()
            const ended = ["lastReadChapterNumber", "rating"].map(field => everywhere(HARBOR, field, a, b))
            return { right: all(ended[0]!, 2) && ended[1]!.every(value => value == null), ended }
        }
        // With one time for a whole title, B adding the site is a later change of it than the removal.
        scenario(
            `removed on A, read again there and moved before the account hears of it starts over${isAddedOnB ? ", also when B added the site" : ""}`,
            act,
            isAddedOnB ? { open: "WEEB-142" } : {}
        )
    }
    for (const start of ["never synced", "synced before"]) {
        for (const both of [false, true]) {
            scenario(
                `both devices read it, ${start}, ${both ? "both add" : "one adds"} the site: position, marks and history stay`,
                async random => {
                    const synced = start === "synced before"
                    const [a, b] = (
                        synced
                            ? await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))
                            : [newDevice("A"), newDevice("B")]
                    ) as [Device, Device]
                    const skew = SKEWS[Math.floor(random() * 3)]!
                    const added = new Set<Device>()
                    const at = (device: Device, run: () => Promise<unknown>) =>
                        anHourLater(device === a ? skew : 0, run)
                    const syncs = (device: Device) =>
                        at(device, () => (added.has(device) ? withSiteAdded(() => sync(device)) : sync(device)))
                    const reads = new Map<Device, number[]>([
                        [a, []],
                        [b, []]
                    ])
                    const reads2to11 = shuffled([2, 3, 4, 5, 6, 7, 8, 9, 10, 11], random)
                    const reading = (device: Device, n: number) => () =>
                        at(device, async () => {
                            await openHarbor(device, added.has(device), n)
                            reads.get(device)!.push(n)
                        })
                    const adding = (device: Device) => () =>
                        at(device, () => {
                            added.add(device)
                            return addSite(device)
                        })
                    const steps = [
                        ...[a, a, b, b].map((device, i) => reading(device, reads2to11[i]!)),
                        adding(a),
                        ...(both ? [adding(b)] : []),
                        ...(synced ? [() => syncs(a), () => syncs(b)] : [])
                    ]
                    for (const step of shuffled(steps, random)) await step()
                    for (const device of shuffled([a, b], random)) await syncs(device)
                    for (const device of [a, b, a, b, a, b]) await syncs(device)
                    const furthest = Math.max(...reads2to11.slice(0, 4))
                    const position = everywhere(HARBOR, "lastReadChapterNumber", a, b)
                    const ids = titlesEverywhere(a, b)
                    const lost = [a, b].flatMap(device => {
                        const kept = harborRead(device)
                        return reads.get(device)!.filter(n => !kept.has(n))
                    })
                    return {
                        right: all(position, furthest) && all(ids, [HARBOR]) && lost.length === 0,
                        ended: { furthest, position, ids, lost }
                    }
                }
            )
        }
    }

    for (const when of ["after", "before"]) {
        scenario(
            `a rating B gave its detected copy ${when} the move on A stands`,
            async random => {
                const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 5))) as [Device, Device]
                const skew = SKEWS[Math.floor(random() * 3)]!
                const syncA = () => anHourLater(skew, () => withSiteAdded(() => sync(a)))
                const syncB = () => anHourLater(0, () => sync(b))
                await anHourLater(skew, () => rate(a, HARBOR_DETECTED, 2))
                const rates = () => anHourLater(0, () => rate(b, HARBOR_DETECTED, 4))
                const moves = () => anHourLater(skew, () => addSite(a))
                const [first, second] = when === "after" ? [moves, rates] : [rates, moves]
                await first()
                if (when === "after" && random() < 0.4) await syncA()
                await second()
                for (const step of shuffled([syncA, syncB], random)) await step()
                for (const step of [syncA, syncB, syncA, syncB, syncA, syncB]) await step()
                const ratings = ends(everywhere(HARBOR, "rating", a, b), 4)
                const ids = titlesEverywhere(a, b)
                return { right: ratings.right && all(ids, [HARBOR]), ended: [ratings.ended, ids] }
            },
            when === "before" ? { open: "WEEB-143" } : {}
        )
    }

    // A and B share the title. B read chapters 2 to 4 of it, A moved it and the account knows.
    async function movedWhileBReads(random: () => number, extra: Partial<LibraryManga> = {}) {
        const [a, b] = (await sharing(["A", "B"], title("y"), { ...harbor(DETECTED, 1), ...extra })) as [Device, Device]
        for (const n of shuffled([2, 3, 4], random)) await openHarbor(b, false, n)
        await addSite(a)
        const syncA = () => withSiteAdded(() => sync(a))
        await syncA()
        const isOneTitle = (...others: Device[]) => {
            const [ids, kept] = [titlesEverywhere(a, b, ...others), [...harborRead(b)].sort()]
            const position = everywhere(HARBOR, "lastReadChapterNumber", a, b, ...others)
            return {
                right: all(ids, [HARBOR]) && all([kept], [2, 3, 4]) && all(position, 4),
                ended: { ids, kept, position } as unknown
            }
        }
        const settle = async () => {
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
        }
        return { a, b, syncA, settle, isOneTitle }
    }
    // All a device has of its detected copy.
    const oldCopy = (device: Device) => {
        const of = (rows: unknown[] | undefined) =>
            (rows as { id?: string; mangaId?: string }[]).filter(row => (row.mangaId ?? row.id) === HARBOR_DETECTED)
        const { manga, chapters, progress, historyEvents, sourceLinks } = device.stores
        return JSON.stringify([manga, chapters, progress, historyEvents, sourceLinks].map(of))
    }

    for (const pageSize of [1, 2, 100]) {
        scenario(`it is one title when its old id is gone on an earlier page, pages of ${pageSize}`, async random => {
            const { a, b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
            await rate(a, HARBOR, 5)
            await syncA()
            const [gone, moved] = [account.rows.get(HARBOR_DETECTED)!, account.rows.get(HARBOR)!]
            account.pageSize = pageSize
            await sync(b)
            const atOnce = harborRead(b).size === 3 && titlesOf(b).length === 2
            await settle()
            const { right, ended } = isOneTitle()
            const ratings = everywhere(HARBOR, "rating", a, b)
            return {
                right: right && atOnce && gone.seq < moved.seq && all(ratings, 5),
                ended: [ended, atOnce, ratings]
            }
        })
    }

    scenario("a pull that breaks off on any page loses nothing and leaves one title", async random => {
        const { a, b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
        const others = ["v", "w", "x"]
        for (const id of others) await on(a, () => (tick(), db.manga.put(title(id))))
        if (random() < 0.5) await rate(a, HARBOR, 5)
        await syncA()
        account.pageSize = 1
        const pull = account.pull.bind(account)
        const wrong: unknown[] = []
        for (let left = 0; left < 8; left++) {
            const start = structuredClone(b)
            let pages = left
            account.pull = (cursor, client) => {
                if (pages-- <= 0) throw new TypeError("offline")
                return pull(cursor, client)
            }
            await on(b, runAccountSync)
            account.pull = pull
            const kept = harborRead(b)
            if (kept.size !== 3) wrong.push({ left, kept: [...kept] })
            if (left < 7) Object.assign(b, start)
        }
        await settle()
        const ids = titlesEverywhere(a, b)
        const { ended } = isOneTitle()
        const right = wrong.length === 0 && all(ids, [HARBOR, ...others].sort()) && harborRead(b).size === 3
        return { right, ended: [wrong, ended] }
    })

    for (const when of ["before", "after"]) {
        scenario(`a worker stopped right ${when} it writes the move leaves one whole title`, async random => {
            const { b, settle, isOneTitle } = await movedWhileBReads(random)
            const { profile } = structuredClone(b)
            const started = oldCopy(b)
            const forget = db.syncShadow.delete.bind(db.syncShadow)
            const stop = vi.spyOn(db.syncShadow, "delete").mockImplementation(id => {
                if (id === HARBOR_DETECTED && when === "before") throw new Error("stopped")
                return forget(id)
            })
            await on(b, runAccountSync)
            stop.mockRestore()
            const known = await on(b, getMovedTitles)
            const untouched = when === "after" || oldCopy(b) === started
            // Stopped before the place in the account's list was saved, so the same pages come again.
            b.profile = { ...(b.profile as object), pullCursor: (profile as { pullCursor?: string }).pullCursor }
            await settle()
            const { right, ended } = isOneTitle()
            return { right: right && untouched && known[HARBOR_DETECTED] === HARBOR, ended: [ended, untouched, known] }
        })
    }

    scenario("the same page twice in one pull changes nothing more", async random => {
        const { b, settle, isOneTitle } = await movedWhileBReads(random)
        const entriesOf = ({ stores }: Device) => stores["historyEvents"]!.length
        const before = entriesOf(b)
        const pull = account.pull.bind(account)
        // A cursor with a space at its end is the same place, so its page comes again.
        account.pull = (cursor, client) => {
            const page = pull(cursor, client)
            return cursor?.endsWith(" ") ? page : { ...page, nextCursor: `${cursor ?? 0} `, hasMore: true }
        }
        await sync(b)
        const first = entriesOf(b)
        account.pull = pull
        await settle()
        const { right, ended } = isOneTitle()
        const entries = [first, entriesOf(b)]
        return { right: right && all(entries, before), ended: [ended, before, entries] }
    })

    for (const start of ["synced before", "never synced"]) {
        scenario(`it moves on A while B's push is on the way, ${start}: one title with B's marks`, async random => {
            const known = start === "synced before"
            const [a, b] = (await sharing(["A", "B"], title("y"), ...(known ? [harbor(DETECTED, 1)] : []))) as [
                Device,
                Device
            ]
            if (!known) await openHarbor(a, false, 1)
            for (const n of shuffled([2, 3, 4], random)) await openHarbor(b, false, n)
            const rated = random() < 0.5
            if (rated) await rate(b, HARBOR_DETECTED, 4)
            await addSite(a)
            const moved = toSyncItem(titlesOf(a).find(({ id }) => id === HARBOR)!)
            const gone = { clientId: HARBOR_DETECTED, title: HARBOR_DETECTED, normalizedTitle: HARBOR_DETECTED }
            const apply = account.apply.bind(account)
            account.apply = (items, client) => {
                account.apply = apply
                apply([moved, { ...gone, deleted: true, clientUpdatedAt: Date.now() }] as never)
                return apply(items, client)
            }
            await sync(b)
            const atOnce = harborRead(b).size
            const syncA = () => withSiteAdded(() => sync(a))
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
            const ids = titlesEverywhere(a, b)
            const position = everywhere(HARBOR, "lastReadChapterNumber", a, b)
            const ratings = everywhere(HARBOR, "rating", a, b)
            return {
                right:
                    atOnce === 3 &&
                    harborRead(b).size === 3 &&
                    all(ids, [HARBOR]) &&
                    all(position, 4) &&
                    all(ratings, rated ? 4 : null),
                ended: { atOnce, ids, position, ratings }
            }
        })
    }

    it("a rating given on A after the browser stopped it while it moved the titles of the site stands", async () => {
        await startOver()
        const kite = { ...harbor(DETECTED, 1), id: `${DETECTED}:manga:kite`, sourceMangaId: "kite", title: "Kite" }
        const held = { ...kite, normalizedTitle: "kite", mangaUrl: `https://${SITE}/manga/kite` }
        const rated = { ...harbor(DETECTED, 1), rating: 3 }
        const [a, b] = (await sharing(["A", "B"], title("y"), rated, held)) as [Device, Device]
        await syncTimes(1, a, b)

        // Nothing is written any more from the moment the second title starts to move.
        const atSecond = db.manga.get.bind(db.manga)
        let isStopped = false
        const reads = vi.spyOn(db.manga, "get").mockImplementation(((id: string) => {
            isStopped ||= id === held.id
            if (isStopped) throw new Error("stopped")
            return atSecond(id)
        }) as typeof db.manga.get)
        const store = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local)
        const writes = vi.spyOn(fakeBrowser.storage.local, "set").mockImplementation(async items => {
            if (isStopped) throw new Error("stopped")
            return store(items)
        })
        await on(a, async () => {
            await expect(withSiteAdded(() => moveTitlesUnder(DETECTED, SITE))).rejects.toThrow("stopped")
            reads.mockRestore()
            writes.mockRestore()
        })
        expect(titlesOf(a).map(({ id }) => id)).toContain(HARBOR)

        const syncA = () => withSiteAdded(() => sync(a))
        await on(a, () => withSiteAdded(() => moveTitlesUnder(DETECTED, SITE)))
        await rate(a, HARBOR, 4)
        await openHarbor(b, false, 6)
        for (const step of [() => sync(b), syncA, () => sync(b), syncA]) await step()
        expect(everywhere(HARBOR, "rating", a, b)).toEqual([4, 4, 4])
        expect(everywhere(HARBOR, "lastReadChapterNumber", a, b)).toEqual([6, 6, 6])
    })

    scenario("on a device whose clock is a day behind, it is one title that all read on", async (random, seed) => {
        const names = seed % 2 ? ["A", "B"] : ["A", "B", "C"]
        const devices = await sharing(names, title("y"), harbor(DETECTED, 1))
        const [a, ...others] = devices as [Device, ...Device[]]
        const at = (device: Device, run: () => Promise<unknown>) => anHourLater(device === a ? -DAY : 0, run)
        const syncs = (device: Device) =>
            at(device, () => (device === a ? withSiteAdded(() => sync(device)) : sync(device)))
        const reading = (n: number) => () => {
            const device = others[n % others.length]!
            return at(device, () => openHarbor(device, false, n))
        }
        const steps = [...[2, 3, 4].map(reading), () => at(a, () => addSite(a)), ...others.map(d => () => syncs(d))]
        for (const step of shuffled(steps, random)) await step()
        for (let i = 0; i < 4; i++) for (const device of shuffled(devices, random)) await syncs(device)
        const { seq } = account
        for (const device of devices) await syncs(device)
        const ended = [titlesEverywhere(...devices), everywhere(HARBOR, "lastReadChapterNumber", ...devices)]
        const right = all(ended[0]!, [HARBOR]) && all(ended[1]!, 4) && account.seq === seq
        return { right, ended: [ended, account.seq - seq] }
    })

    scenario("B adds the site later: its marks and history stay", async random => {
        const { b, syncA, settle, isOneTitle } = await movedWhileBReads(random)
        const syncB = () => withSiteAdded(() => sync(b))
        await sync(b)
        if (random() < 0.5) await settle()
        await addSite(b)
        await openHarbor(b, true, 3)
        for (const step of shuffled([syncA, syncB], random)) await step()
        for (const step of [syncA, syncB, syncA, syncB]) await step()
        return isOneTitle()
    })

    for (const where of ["A", "B"]) {
        scenario(`a restore point of ${where} from before the move brings no second title`, async random => {
            const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))) as [Device, Device]
            for (const n of [2, 3, 4]) await openHarbor(b, false, n)
            if (random() < 0.5) await sync(b)
            const device = where === "A" ? a : b
            const point = await on(device, () => (tick(), createBackup("auto")))
            const syncA = () => withSiteAdded(() => sync(a))
            await addSite(a)
            await syncA()
            await sync(b)
            await on(device, () => {
                tick()
                const restore = () => send(dataSyncSettingsHandlers, { type: "data:backup:restore", id: point })
                return device === a ? withSiteAdded(restore) : restore()
            })
            for (const step of shuffled([syncA, () => sync(b)], random)) await step()
            for (const step of [syncA, () => sync(b), syncA, () => sync(b)]) await step()
            const ids = titlesEverywhere(a, b)
            return { right: all(ids, [HARBOR]) && harborRead(b).size === 3, ended: [ids, [...harborRead(b)]] }
        })
    }

    scenario("a title page and a reader open on the old copy go on with the moved title", async (random, seed) => {
        const { a, b, settle } = await movedWhileBReads(random)
        const ask = (message: Row, sender: Row = {}) =>
            on(b, () => (tick(), answerRequest({ mangaId: HARBOR_DETECTED, ...message } as never, { sender } as never)))
        const base = fakeBrowser.runtime.getURL("" as never)
        const page = { url: `${base}app.html` }
        const reader = { url: harborChapter(4), tab: { id: 10, url: harborChapter(4) } }
        if (seed % 2) await ask({ type: "library:rate", rating: 2 }, page)
        await sync(b)
        await ask({ type: "library:rate", rating: 5 }, page)
        await ask({ type: "library:note", note: "typed later" }, page)
        await ask({ type: "library:categories", categories: ["shelf"] }, page)
        await ask({ type: "library:reading-prefs", pageFit: "width" }, reader)
        const seen = (await ask({ type: "library:get" }, reader)) as Row
        await settle()
        const fields = ["rating", "notes", "categories", "pageFit"]
        const ended = [...fields.map(field => everywhere(HARBOR, field, a, b)), titlesEverywhere(a, b), [seen["id"]]]
        const wanted = [5, "typed later", ["shelf"], "width", [HARBOR], HARBOR]
        return { right: ended.every((values, i) => all(values, wanted[i])), ended }
    })

    scenario("its last chapter opened again after the move is one read chapter", async (random, seed) => {
        const { b } = await movedWhileBReads(random)
        const addsItself = seed % 2 === 1
        await (addsItself ? addSite(b) : sync(b))
        await openHarbor(b, addsItself, 4)
        const events = b.stores["historyEvents"] as { type: string }[]
        const finished = events.filter(({ type }) => type === "completed").length
        return ends([finished, b.stores["progress"]!.length], 3)
    })

    scenario("removed from a page open on the old copy it is gone everywhere", async random => {
        const { a, b, settle } = await movedWhileBReads(random)
        await sync(b)
        await on(b, () => (tick(), answerRequest({ type: "library:remove", mangaId: HARBOR_DETECTED }, {} as never)))
        await settle()
        return ends(titlesEverywhere(a, b), [])
    })

    scenario("one the reader removes on A goes from B as well, whatever else is on that site", async random => {
        const lantern = { ...harbor(SITE, 2), id: `${SITE}:manga:lantern`, sourceMangaId: "lantern" }
        const other = { ...lantern, mangaUrl: `https://${SITE}/manga/lantern` }
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 5), other)) as [Device, Device]
        if (random() < 0.5) {
            await openHarbor(b, false, 6)
            await syncTimes(1, b, a)
        }
        await remove(a, HARBOR_DETECTED)
        await syncTimes(1, ...shuffled([a, b], random))
        await syncTimes(2, a, b)
        return ends(titlesEverywhere(a, b), [other.id])
    })

    // B pulls a second time in one run, and that brings a title of the site it has added.
    scenario(
        "its old id leaves the account only once the new one is there",
        async () => {
            const elsewhere = { sourceId: "detected:other.example", mangaUrl: "https://other.example/manga/z" }
            const z = title("detected:other.example:manga:z", { ...elsewhere, sourceMangaId: "z" })
            const [b] = (await sharing(["B"], title("y"), z)) as [Device]
            await rate(b, z.id, 4)
            const apply = account.apply.bind(account)
            const orphaned: string[] = []
            const watched: typeof account.apply = (items, client) => {
                const answer = apply(items, client)
                if (!account.live().has(HARBOR)) {
                    orphaned.push(...items.flatMap(item => (item["deleted"] === true ? item.clientId : [])))
                }
                return answer
            }
            account.apply = (items, client) => {
                account.apply = watched
                const gone = { clientId: z.id, title: "z", normalizedTitle: "z", deleted: true }
                const read = { ...harbor(DETECTED, 5), updatedAt: Date.now() - 1000 }
                apply([toSyncItem(read), { ...gone, clientUpdatedAt: Date.now() }] as never)
                return apply(items, client)
            }
            for (let i = 0; i < 2; i++) await withSiteAdded(() => sync(b))
            const ids = titlesEverywhere(b)
            return { right: orphaned.length === 0 && all(ids, [HARBOR]), ended: [orphaned, ids] }
        },
        { orders: [1] }
    )

    // A device on version 0.35.3 takes a move for a removal: what it had of the title goes, also what it read since.
    class OldDevice {
        rows = new Map<string, { read: number | undefined; at: number; sent: boolean }>()
        cursor: string | null = null
        reads(id: string, n: number) {
            tick()
            const row = this.rows.get(id)
            if (row) this.rows.set(id, { read: Math.max(row.read ?? 0, n), at: Date.now(), sent: false })
        }
        sync() {
            tick()
            for (let more = true; more; ) {
                const page = account.pull(this.cursor)
                for (const item of page.items as unknown as (Row & { clientId: string; clientUpdatedAt: number })[]) {
                    const row = this.rows.get(item.clientId)
                    const read = item["lastReadChapterNumber"] as number | null
                    if (item["deleted"] !== true) {
                        const furthest = [read, row?.read].filter(n => typeof n === "number")
                        const at = Math.max(item.clientUpdatedAt, row?.at ?? 0)
                        const sent = row?.sent ?? true
                        this.rows.set(item.clientId, { read: furthest.sort((x, y) => y - x)[0], at, sent })
                    } else if (row && row.at <= item.clientUpdatedAt) this.rows.delete(item.clientId)
                }
                this.cursor = page.nextCursor
                more = page.hasMore
            }
            for (const [clientId, row] of this.rows) {
                if (row.sent) continue
                const read = { lastReadChapterNumber: row.read, lastReadAt: row.at }
                const { rejected } = account.apply([{ clientId, patch: true, clientUpdatedAt: Date.now(), ...read }])
                if (rejected.some(({ reason }) => reason === "deleted")) this.rows.delete(clientId)
                else row.sent = true
            }
        }
    }

    scenario("with a device on version 0.35.3 beside them, both keep one title and all they read", async random => {
        const [a, b] = (await sharing(["A", "B"], title("y"), harbor(DETECTED, 1))) as [Device, Device]
        const c = new OldDevice()
        c.sync()
        const syncA = () => withSiteAdded(() => sync(a))
        for (const n of [2, 3, 4]) await openHarbor(b, false, n)
        let heard = false
        const steps = [
            async () => {
                await addSite(a)
                await syncA()
            },
            () => sync(b),
            async () => c.reads(HARBOR_DETECTED, 8),
            async () => {
                c.sync()
                heard ||= [...account.rows.values()].some(row => row["lastReadChapterNumber"] === 8)
            }
        ]
        for (const step of shuffled([...steps, steps[3]!], random)) await step()
        for (const step of [syncA, () => sync(b), async () => c.sync(), syncA, () => sync(b)]) await step()
        c.sync()
        const ids = [...titlesEverywhere(a, b), [...c.rows.keys()].filter(id => id !== "y")]
        const position = [...everywhere(HARBOR, "lastReadChapterNumber", a, b), c.rows.get(HARBOR)?.read]
        // An account that knows where a title went gives what C read of the old one to the new one, also later.
        const wanted = heard || (account.rules === 2 && position[0] === 8) ? 8 : 4
        const right = all(ids, [HARBOR]) && all(position, wanted) && harborRead(b).size === 3
        return { right, ended: { ids, position, heard } }
    })

    scenario("three devices, one or more add the site, pulls break off: one title with all they read", async random => {
        const devices = (await sharing(["A", "B", "C"], title("y"), harbor(DETECTED, 1))) as [Device, Device, Device]
        const added = new Set<Device>()
        const reads = new Map(devices.map(device => [device, [] as number[]]))
        const syncs = async (device: Device, breaksOff = false) => {
            const pull = account.pull.bind(account)
            let pages = breaksOff ? Math.floor(random() * 3) : Infinity
            account.pull = (cursor, client) => {
                if (pages-- <= 0) throw new TypeError("offline")
                return pull(cursor, client)
            }
            const run = async () => void (await (breaksOff ? on(device, runAccountSync) : sync(device)))
            await (added.has(device) ? withSiteAdded(run) : run())
            account.pull = pull
        }
        const numbers = shuffled([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], random)
        const any = () => devices[Math.floor(random() * 3)]!
        const read = (n: number) => async () => {
            const device = any()
            await openHarbor(device, added.has(device), n)
            reads.get(device)!.push(n)
        }
        const add = (device: Device) => async () => {
            added.add(device)
            await addSite(device)
        }
        const more = random() < 0.5 ? [add(devices[1])] : []
        const steps = [
            ...numbers.slice(0, 6).map(read),
            ...Array.from({ length: 6 }, () => () => syncs(any(), random() < 0.4)),
            add(devices[0]),
            ...more
        ]
        for (const step of shuffled(steps, random)) await step()
        for (let i = 0; i < 4; i++) for (const device of shuffled(devices, random)) await syncs(device)
        const ids = titlesEverywhere(...devices)
        const position = everywhere(HARBOR, "lastReadChapterNumber", ...devices)
        const lost = devices.flatMap(device => {
            const kept = harborRead(device)
            return reads.get(device)!.filter(n => !kept.has(n))
        })
        const furthest = Math.max(...numbers.slice(0, 6))
        const right = all(ids, [HARBOR]) && all(position, furthest) && lost.length === 0
        return { right, ended: { ids, position, furthest, lost } }
    })
})
