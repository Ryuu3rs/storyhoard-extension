import { describe, expect } from "vitest"
import {
    type Act,
    type Device,
    type Ending,
    CATALOG,
    DAY,
    DETECTED,
    HARBOR,
    HOUR,
    SITE,
    account,
    addSite,
    catalogTitle,
    clearLibrary,
    everywhere,
    goBack,
    harbor,
    hold,
    importFile,
    later,
    merge,
    newDevice,
    note,
    on,
    play,
    rate,
    readTo,
    remove,
    send,
    setStatus,
    sharing,
    shuffled,
    sync,
    syncTimes,
    tag,
    tick,
    title,
    titlesOf,
    withSiteAdded
} from "../../test-support/devices-in-any-order"

const { createBackup, exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const titles = await import("../../core/repositories/titles")
const { mergeImportedManga, setMangaNote } = await import("../../core/repositories/library")
const { toSyncItem } = await import("./account")
const { resetSyncBaseline } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { migrateLegacyImport } = await import("../imports/legacy-import")

// A value that a library file or a restore point gives has no time of its own, so a clear another device made after it does
// not take it away again: the old value comes back everywhere, and nothing is lost (WEEB-85). Going by the date of the file
// instead lost newer values, in the cases under "a clear takes nothing that may be newer". Losing one is the worse of the
// two, so whoever tries it again has to pass those.

const PREFS = {
    readingDirection: "rtl",
    pageFit: "width",
    pageWidthPct: 70,
    noGapContinuous: true,
    continuousScroll: true,
    readerTheme: "dark"
} as const
const act = (device: Device, run: () => Promise<unknown>) => on(device, () => (tick(), run()))
const pref = (field: keyof typeof PREFS) => ({
    set: (device: Device, id: string) => act(device, () => titles.setReadingPrefs(id, { [field]: PREFS[field] })),
    clear: (device: Device, id: string) => act(device, () => titles.setReadingPrefs(id, { [field]: undefined }))
})

const VALUES = {
    rating: {
        set: (device: Device, id: string) => rate(device, id, 4),
        clear: (device: Device, id: string) => rate(device, id, 0)
    },
    notes: {
        set: (device: Device, id: string) => note(device, id, "old"),
        clear: (device: Device, id: string) => act(device, () => setMangaNote(id, undefined))
    },
    categories: {
        set: (device: Device, id: string) => tag(device, id, "Weekly", "Kite"),
        clear: (device: Device, id: string) => tag(device, id)
    },
    onHold: {
        set: (device: Device, id: string) => hold(device, id, true),
        clear: (device: Device, id: string) => hold(device, id, false)
    },
    nsfw: {
        set: (device: Device, id: string) => act(device, () => titles.setNsfw(id, true)),
        clear: (device: Device, id: string) => act(device, () => titles.setNsfw(id, false))
    },
    manualTracking: {
        set: (device: Device, id: string) => act(device, () => titles.setManualTracking(id, true)),
        clear: (device: Device, id: string) => act(device, () => titles.setManualTracking(id, false))
    },
    readingStatus: {
        set: (device: Device, id: string) => setStatus(device, id, "paused"),
        clear: (device: Device, id: string) => act(device, () => titles.setReadingStatus(id, undefined))
    },
    readingDirection: pref("readingDirection"),
    pageFit: pref("pageFit"),
    pageWidthPct: pref("pageWidthPct"),
    noGapContinuous: pref("noGapContinuous"),
    continuousScroll: pref("continuousScroll"),
    readerTheme: pref("readerTheme")
}
const FIELDS = Object.keys(VALUES) as (keyof typeof VALUES)[]
const setAll = async (device: Device, id: string) => {
    for (const field of FIELDS) await VALUES[field].set(device, id)
}
const clearAll = async (device: Device, id: string) => {
    for (const field of FIELDS) await VALUES[field].clear(device, id)
}

type Values = Record<string, unknown>
const NOTHING: Values = Object.fromEntries(FIELDS.map(field => [field, null]))
const EVERYTHING: Values = {
    ...NOTHING,
    ...PREFS,
    rating: 4,
    notes: "old",
    categories: ["Weekly", "Kite"],
    onHold: true,
    nsfw: true,
    manualTracking: true,
    readingStatus: "paused"
}
const plain = (value: unknown) =>
    value === "" || (Array.isArray(value) && value.length === 0)
        ? null
        : Array.isArray(value)
          ? value.toSorted()
          : value

// Every device and the account hold exactly `wanted`, and syncing again writes nothing.
async function endsWith(id: string, wanted: Values, ...devices: Device[]): Promise<Ending> {
    await syncTimes(3, ...devices)
    const { seq } = account
    await syncTimes(1, ...devices)
    const wrong = Object.entries(wanted).flatMap(([field, value]) => {
        const held = everywhere(id, field, ...devices).map(plain)
        return held.every(one => JSON.stringify(one) === JSON.stringify(plain(value))) ? [] : [{ [field]: held }]
    })
    const isQuiet = account.seq === seq
    return { right: wrong.length === 0 && isQuiet, ended: isQuiet ? wrong : [...wrong, "never quiet"] }
}

const fileOf = (device: Device) => on(device, async () => (tick(), structuredClone(await exportDatabase())))
const pointOf = (device: Device) => on(device, async () => (tick(), void (await createBackup("auto"))))
// As a pull of the backup kept elsewhere brings it: with no restore point it could be undone to.
const pullBackup = (device: Device, file: unknown) =>
    on(device, () => (tick(), resetSyncBaseline(side => importDatabase(file, {}, { account: side }))))
const steps = async (random: () => number, ...acts: (() => Promise<unknown>)[]) => {
    for (const act of shuffled(acts, random)) await act()
}
const syncs = (...devices: Device[]) => devices.map(device => () => sync(device))
const ORDERS = { orders: [1, 2, 3, 4, 5, 6, 7, 8] }
const dated = (name: string, run: Act) => play(name, run, 2, ORDERS)
// The clears should stand.
const open = (name: string, run: Act, why = "WEEB-85: the old values come back, nothing is lost") =>
    play(name, run, 2, { ...ORDERS, open: why })
// It should have the values: whoever made the file gave them after the clear.
const undated = (name: string, run: Act) =>
    open(name, run, "a file without a believable date leaves off what this device heard was cleared")
const either = (name: string, run: Act) => {
    play(`${name} (rules 1)`, run, 1, ORDERS)
    play(`${name} (rules 2)`, run, 2, ORDERS)
}

// A title B set every value on, a file of it, and B's clearing, all told to the account and to the devices in `met`.
async function clearedOnB(met: readonly Device[], b: Device, id = "t") {
    await syncTimes(1, b)
    await setAll(b, id)
    await syncTimes(1, b, ...met)
    const file = await fileOf(b)
    await clearAll(b, id)
    return file
}

describe("a library file brings back values B cleared", { timeout: 600_000 }, () => {
    const known = {
        "never had the title": () => [],
        "has the title, but on no account yet": () => [title("t")],
        "has the title with a rating of its own": () => [title("t", { rating: 2, updatedAt: Date.now() - 5000 })]
    }
    for (const [what, has] of Object.entries(known)) {
        open(`A ${what}: the clears stand`, async (random, seed) => {
            const [a, b, c] = [newDevice("A"), newDevice("B", title("t")), newDevice("C")] as const
            const third = seed % 2 ? [c] : []
            const file = await clearedOnB(third, b)
            const isOwn = what.includes("own")
            // Before the clear the account has a value with a time there, which one without gives way to anyhow.
            if (isOwn) await sync(b)
            a.stores["manga"] = has()
            await steps(random, () => importFile(a, file), ...syncs(b, a, b, ...third))
            await syncTimes(1, b)
            return endsWith("t", { ...NOTHING, rating: isOwn ? 2 : null }, a, b, ...third)
        })
    }

    open("A knew the values: the clears stand", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B", title("t")), newDevice("C")] as const
        const third = seed % 2 ? [c] : []
        const file = await clearedOnB([a, ...third], b)
        await steps(
            random,
            () => importFile(a, file),
            () => importFile(a, file),
            ...syncs(a, b, ...third)
        )
        return endsWith("t", NOTHING, a, b, ...third)
    })

    open("a pull of the backup does the same", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t"))] as const
        const file = await clearedOnB([], b)
        await steps(random, () => pullBackup(a, file), ...syncs(b, a, b))
        return endsWith("t", NOTHING, a, b)
    })

    open("what the reader sets after the import stays, and only that", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B", title("t")), newDevice("C")] as const
        const third = seed % 2 ? [c] : []
        const file = await clearedOnB(third, b)
        await sync(b)
        await importFile(a, file)
        const field = FIELDS[seed % FIELDS.length]!
        await rate(a, "t", 5)
        await VALUES[field].clear(a, "t")
        await VALUES[field].set(a, "t")
        await steps(random, ...syncs(a, b, ...third))
        const kept = { [field]: EVERYTHING[field], ...(field === "rating" ? {} : { rating: 5 }) }
        return endsWith("t", { ...NOTHING, ...kept }, a, b, ...third)
    })

    open("a tag set after the import stays without the old ones that were cleared", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t"))] as const
        const file = await clearedOnB([], b)
        await sync(b)
        await importFile(a, file)
        await tag(a, "t", "New")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { ...NOTHING, categories: ["New"] }, a, b)
    })

    const oneTagOff = (heardFirst: boolean) => async (random: () => number) => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t"))] as const
        await tag(b, "t", "Weekly", "Kite")
        await sync(b)
        const file = await fileOf(b)
        await tag(b, "t", "Kite")
        if (heardFirst) await syncTimes(1, b, a)
        await importFile(a, file)
        await steps(random, ...syncs(b, a, b))
        return endsWith("t", { categories: ["Kite"] }, a, b)
    }
    dated("a tag B took off stays off, the others stay", oneTagOff(false))
    // The account shows A the tags that are left, not that one was taken off: to A the file has one the title never had.
    play("a tag taken off before A got the title stays off", oneTagOff(true), 2, { ...ORDERS, open: "WEEB-292" })

    dated("a file made after the clear brings its value back, whichever A hears of first", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t", { rating: 4 }))] as const
        await sync(b)
        const copy = titlesOf(b)
        await rate(b, "t", 0)
        await sync(b)
        const file = { ...(await fileOf(b)), data: { ...(await fileOf(b)).data, manga: copy } }
        await steps(random, () => importFile(a, file), ...syncs(a, b, a))
        return endsWith("t", { rating: 4 }, a, b)
    })

    open("B on an older version clears without a time: the clears stand", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t", { rating: 4, notes: "old", onHold: true }))] as const
        await sync(b)
        const file = await fileOf(b)
        const cleared = { rating: null, notes: "", onHold: null }
        const clears = async () => {
            tick()
            const row = { ...toSyncItem(titlesOf(b)[0]!), ...cleared, clientUpdatedAt: Date.now(), patch: true }
            expect(account.apply([row as never], "ext/1").accepted).toEqual(["t"])
        }
        await steps(random, () => importFile(a, file), clears)
        await sync(a)
        return endsWith("t", { rating: null, notes: null, onHold: null }, a, b)
    })

    open("on a site added after the import the clears stand too", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", harbor(DETECTED, 2))] as const
        const id = `${DETECTED}:manga:harbor`
        await sync(b)
        await rate(b, id, 4)
        await hold(b, id, true)
        await sync(b)
        const file = await fileOf(b)
        await rate(b, id, 0)
        await hold(b, id, false)
        await sync(b)
        await importFile(a, file)
        await steps(
            random,
            () => addSite(a),
            () => addSite(b)
        )
        for (const device of shuffled([a, b, a, b], random)) await withSiteAdded(() => sync(device))
        for (const device of [a, b, a, b]) await withSiteAdded(() => sync(device))
        const values = ["rating", "onHold"].map(field => everywhere(HARBOR, field, a, b))
        return { right: values.flat().every(value => value === null), ended: values }
    })
})

describe("a restore point brings back values B cleared", { timeout: 600_000 }, () => {
    for (const edits of ["nobody", "A", "B", "A and B"]) {
        const says = edits.includes("A") ? open : dated
        says(`A restores a point from before, then ${edits} edits: the clears stand`, async (random, seed) => {
            const [b, a, c] = (await sharing(seed % 2 ? ["B", "A", "C"] : ["B", "A"], title("t"))) as [
                Device,
                Device,
                Device?
            ]
            const third = c ? [c] : []
            await setAll(b, "t")
            await syncTimes(1, b, a, ...third)
            await pointOf(a)
            await clearAll(b, "t")
            await steps(random, ...syncs(b, a, ...third))
            await goBack(a, "auto")
            if (edits.includes("A")) await note(a, "t", "from A")
            if (edits.includes("B")) await rate(b, "t", 2)
            await steps(random, ...syncs(a, b, ...third))
            const notes = edits.includes("A") ? "from A" : null
            return endsWith("t", { ...NOTHING, notes, rating: edits.includes("B") ? 2 : null }, a, b, ...third)
        })
    }

    open("a point made after B's clear, before A heard of it, still holds the old values", async random => {
        const [b, a] = (await sharing(["B", "A"], title("t"))) as [Device, Device]
        await setAll(b, "t")
        await syncTimes(1, b, a)
        await clearAll(b, "t")
        await sync(b)
        await pointOf(a)
        const isLost = random() < 0.5
        if (isLost) a.stores["manga"] = []
        else await sync(a)
        await goBack(a, "auto")
        await note(a, "t", "from A")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { ...NOTHING, notes: "from A" }, a, b)
    })

    dated("a value given again after the clear and lost before a sync comes back", async random => {
        const [b, a] = (await sharing(["B", "A"], title("t", { rating: 4 }))) as [Device, Device]
        await rate(b, "t", 0)
        await syncTimes(1, b, a)
        await rate(a, "t", 5)
        await pointOf(a)
        a.stores["manga"] = []
        await goBack(a, "auto")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { rating: 5 }, a, b)
    })

    for (const told of [true, false]) {
        const says = told ? dated : open
        says(
            `${told ? "a restore after a removal that synced brings all back" : "a restore after a removal that did not sync leaves the clears"}`,
            async random => {
                const [b, a] = (await sharing(["B", "A"], title("y"), title("t"))) as [Device, Device]
                await setAll(b, "t")
                await syncTimes(1, b, a)
                await pointOf(a)
                await clearAll(b, "t")
                await syncTimes(1, b, a)
                await remove(a, "t")
                if (told) await sync(a)
                await goBack(a, "auto")
                await steps(random, ...syncs(a, b))
                if (!told) return endsWith("t", NOTHING, a, b)
                // The removal took the clears off the account. B still has that of the status, if it has not heard of it.
                const { readingStatus: _status, ...rest } = EVERYTHING
                return endsWith("t", rest, a, b)
            }
        )
    }
})

describe("nothing else is lost", { timeout: 600_000 }, () => {
    either("values never cleared come from the file", async (random, seed) => {
        const [a, b, c] = [newDevice("A"), newDevice("B", title("t")), newDevice("C")] as const
        const third = seed % 2 ? [c] : []
        const made = newDevice("made", title("t"))
        await setAll(made, "t")
        const file = await fileOf(made)
        await steps(random, () => importFile(a, file), ...syncs(b, a, ...third))
        return endsWith("t", EVERYTHING, a, b, ...third)
    })

    either("a file imported before the first link keeps all it has", async random => {
        const made = newDevice("made", title("t"), catalogTitle())
        await setAll(made, "t")
        await readTo(made, "t", 9)
        await rate(made, CATALOG, 3)
        const file = await fileOf(made)
        const [a, b] = [newDevice("A"), newDevice("B")] as const
        await importFile(a, file)
        await steps(random, ...syncs(a, b))
        const ended = await endsWith("t", { ...EVERYTHING, lastReadChapterNumber: 9 }, a, b)
        const other = await endsWith(CATALOG, { rating: 3 }, a, b)
        return { right: ended.right && other.right, ended: [ended.ended, other.ended] }
    })

    either("a library lost on A comes back from its restore point", async random => {
        const [b, a] = (await sharing(["B", "A"], title("t"))) as [Device, Device]
        await setAll(a, "t")
        await readTo(a, "t", 9)
        if (random() < 0.5) await sync(a)
        await pointOf(a)
        await clearLibrary(a)
        if (random() < 0.5) await sync(a)
        await goBack(a, "auto")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { ...EVERYTHING, lastReadChapterNumber: 9 }, a, b)
    })

    open("undoing the import leaves the title as B has it", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t"))] as const
        const file = await clearedOnB([], b)
        await sync(b)
        await sync(a)
        await importFile(a, file)
        if (random() < 0.5) await sync(a)
        await goBack(a, "pre-import")
        await steps(random, ...syncs(a, b))
        return endsWith("t", NOTHING, a, b)
    })

    dated("a file does not bring back reading that was set back since", async random => {
        const [a, b] = [newDevice("A"), newDevice("B", title("t"))] as const
        await readTo(b, "t", 9)
        await sync(b)
        const file = await fileOf(b)
        await act(b, () => send(libraryHandlers, { type: "library:numbers", mangaId: "t", lastReadChapterNumber: 2 }))
        await steps(random, () => importFile(a, file), ...syncs(b, a, b))
        return endsWith("t", { lastReadChapterNumber: 2 }, a, b)
    })
})

// Here B cleared the title long ago, and A has values from before their times were kept, given a day later.
describe("a clear takes nothing that may be newer", { timeout: 600_000 }, () => {
    const own = () => title("t", { rating: 5, notes: "mine", categories: ["own"], updatedAt: Date.now() })
    const OWN = { rating: 5, notes: "mine", categories: ["own"] }
    async function clearedLongAgo(ago = DAY) {
        const b = newDevice("B", title("t"))
        await clearedOnB([], b)
        await sync(b)
        tick(ago)
        return b
    }
    const lost = async (a: Device) => {
        a.stores["manga"] = []
        await goBack(a, "auto")
    }

    const restored: Record<string, (a: Device) => Promise<unknown>> = {
        "after the library was lost": async a => {
            a.stores["manga"] = [own()]
            await pointOf(a)
            await lost(a)
        },
        "when an import is undone": async a => {
            a.stores["manga"] = [own()]
            await importFile(a, await fileOf(newDevice("made", title("t", { notes: "other", categories: ["else"] }))))
            await goBack(a, "pre-import")
        },
        "from a point made after an import": async a => {
            await importFile(a, await fileOf(newDevice("made", own())))
            await pointOf(a)
            await lost(a)
        },
        "after the library was cleared before the first link": async a => {
            a.stores["manga"] = [own()]
            await pointOf(a)
            await clearLibrary(a)
            await goBack(a, "auto")
        }
    }
    for (const [when, run] of Object.entries(restored)) {
        dated(`restored ${when}`, async random => {
            const b = await clearedLongAgo()
            const a = newDevice("A")
            await run(a)
            await steps(random, ...syncs(a, b))
            return endsWith("t", OWN, a, b)
        })
    }

    dated("but it takes what a point made before the clear has", async random => {
        const [a, b] = (await sharing(["A", "B"], title("t"))) as [Device, Device]
        await rate(a, "t", 5)
        await syncTimes(1, a, b)
        await pointOf(a)
        await rate(a, "t", 0)
        await steps(random, ...syncs(a, b))
        await goBack(a, "auto")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { rating: null }, a, b)
    })

    const mine = (field: string, value: string | null, devices: Device[]) => {
        const held = everywhere("t", field, ...devices)
        const has = (one: unknown) => (Array.isArray(one) ? one : String(one).split("\n")).includes(value)
        return { right: held.every(has), ended: held }
    }
    const both = (devices: Device[]): Ending => {
        const [notes, tags, rating] = [
            mine("notes", "mine", devices),
            mine("categories", "own", devices),
            everywhere("t", "rating", ...devices)
        ]
        return {
            right: notes.right && tags.right && rating.every(value => value === 5),
            ended: [notes.ended, tags.ended, rating]
        }
    }
    dated("an older file was joined to values of A's own", async random => {
        const b = newDevice("B", title("t"))
        const file = await clearedOnB([], b)
        await sync(b)
        tick(DAY)
        const a = newDevice("A", own())
        await importFile(a, file)
        await steps(random, ...syncs(a, b))
        await syncTimes(3, a, b)
        return both([a, b])
    })
    dated("a title of a file was merged into one with values of A's own", async random => {
        const file = await fileOf(newDevice("made", title("u", { rating: 3, notes: "file", categories: ["file"] })))
        const b = await clearedLongAgo()
        const a = newDevice("A", own())
        await importFile(a, file)
        await merge(a, "t", "u")
        await steps(random, ...syncs(a, b))
        await syncTimes(3, a, b)
        return both([a, b])
    })

    const files: Record<string, (file: Awaited<ReturnType<typeof fileOf>>) => unknown> = {
        "by a clock ten minutes ahead": file => ({ ...file, exportedAt: file.exportedAt + 600_000 }),
        "with a date that cannot be true": file => ({ ...file, exportedAt: file.exportedAt + 400 * DAY }),
        "without a date": ({ exportedAt: _date, ...file }) => file
    }
    for (const [how, dates] of Object.entries(files)) {
        for (const heard of [false, true]) {
            const says = heard ? undated : dated
            says(
                `a newer file made ${how}, which A imports ${heard ? "after" : "before"} it hears of the clear`,
                async random => {
                    const b = await clearedLongAgo()
                    const file = dates(await fileOf(newDevice("made", own())))
                    const a = newDevice("A")
                    if (heard) await sync(a)
                    await importFile(a, file)
                    await steps(random, ...syncs(a, b))
                    return endsWith("t", OWN, a, b)
                }
            )
        }
    }
    // B cleared the title after a file gave A its values, and then the reader gives A the same ones again.
    const other = (a: Device, id: string, more: object) =>
        act(a, () =>
            mergeImportedManga([title(id, { ...OWN, updatedAt: Date.now(), ...more })], {
                mergeMatches: true,
                raiseProgress: true
            })
        )
    const again: Record<string, (a: Device) => Promise<unknown>> = {
        "with the backup of another app": a => other(a, "t", {}),
        "by adding the tag to several titles": a => act(a, () => titles.changeCategories("t", { add: ["own"] })),
        "with a file that has no date": async a =>
            importFile(a, files["without a date"]!(await fileOf(newDevice("made", own())))),
        "with a file of the old app": async a => {
            const { data, ...file } = await fileOf(newDevice("made", own()))
            await importFile(a, { ...file, data: { ...data, fromOldApp: true } })
        },
        "with a title that is merged into it": async a => {
            await other(a, "u", { title: "Another Longer Name" })
            await merge(a, "t", "u")
        }
    }
    for (const [how, give] of Object.entries(again)) {
        dated(`the reader gives the same values again ${how}`, async random => {
            const a = newDevice("A")
            await importFile(a, await fileOf(newDevice("made", own())))
            const b = await clearedLongAgo(HOUR)
            await give(a)
            await steps(random, ...syncs(a, b))
            return endsWith("t", OWN, a, b)
        })
    }
    dated("B cleared other values than the file has", async random => {
        const file = await fileOf(newDevice("made", own()))
        const b = await clearedLongAgo(HOUR)
        const a = newDevice("A")
        await importFile(a, file)
        await steps(random, ...syncs(a, b))
        return endsWith("t", OWN, a, b)
    })
    dated("a newer file comes from a device whose clock is three hours behind", async random => {
        const b = await clearedLongAgo(HOUR)
        const file = await later(0, -3 * HOUR, () => fileOf(newDevice("made", own())))
        const a = newDevice("A")
        await importFile(a, file)
        await steps(random, ...syncs(a, b))
        return endsWith("t", OWN, a, b)
    })
    // The account dates what version 0.35.3 sends by the last thing done to the title.
    dated(
        "B cleared the title in version 0.35.3 before the file was made, and read a chapter after it",
        async random => {
            const b = newDevice("B", title("t", { rating: 3, notes: "from B", categories: ["B"] }))
            await sync(b)
            tick(HOUR)
            const file = await fileOf(newDevice("made", own()))
            tick(HOUR)
            const [cleared, readAt] = [{ rating: null, notes: null, categories: null }, Date.now()]
            const read = { lastReadChapterNumber: 3, lastReadAt: readAt, clientUpdatedAt: readAt }
            const row = { ...toSyncItem(titlesOf(b)[0]!), ...cleared, ...read, patch: true }
            expect(account.apply([row as never], "ext/1").accepted).toEqual(["t"])
            const a = newDevice("A")
            await importFile(a, file)
            await steps(random, ...syncs(a, b))
            return endsWith("t", OWN, a, b)
        }
    )
    // Members import that file again while they move over, so it gives nothing that A knows was cleared.
    const NONE = { rating: null, notes: null, categories: null }
    for (const [when, heard, wanted] of [
        ["leaves off what A heard was cleared", true, NONE],
        ["keeps what it gave A before A heard of the clear", false, OWN]
    ] as const) {
        dated(`a file of the old app ${when}, however often it comes`, async random => {
            const b = await clearedLongAgo()
            const { data, ...file } = await fileOf(newDevice("made", own()))
            const old = { ...file, data: { ...data, fromOldApp: true } }
            const a = newDevice("A")
            if (heard) await sync(a)
            await importFile(a, old)
            await steps(random, () => importFile(a, old), ...syncs(a, b))
            return endsWith("t", wanted, a, b)
        })
    }
    dated("an older and then a newer file with the same values", async random => {
        const a = newDevice("A")
        const old = await fileOf(newDevice("made", own()))
        const b = await clearedLongAgo()
        const newer = await fileOf(newDevice("made", own()))
        await steps(
            random,
            () => importFile(a, old),
            () => importFile(a, newer)
        )
        await steps(random, ...syncs(a, b))
        return endsWith("t", OWN, a, b)
    })

    // What the old app says of a title is when its site had a new chapter last, not when the reader gave it a tag.
    describe("tags of the old app", () => {
        const KITES = { categories: ["Kites"] }
        const oldApp = () => {
            const [u, l] = [`https://${SITE}/manga/lantern`, `https://${SITE}/manga/lantern/chapter-3`]
            return migrateLegacyImport({ mangas: [{ n: "Lantern", u, l, c: KITES.categories, ut: Date.now() }] })
                .envelope
        }
        async function start(tagged?: string) {
            const file = oldApp()
            const probe = newDevice("probe")
            await importFile(probe, file)
            const { id } = titlesOf(probe)[0]!
            const a = newDevice("A", ...(tagged ? [title(id)] : []))
            if (tagged) await tag(a, id, tagged)
            tick(HOUR)
            const b = newDevice("B", title(id))
            await sync(b)
            await tag(b, id, "B")
            await tag(b, id)
            await sync(b)
            tick(DAY)
            return { file, id, b, a }
        }
        const ways: Record<string, (a: Device, file: unknown) => Promise<unknown>> = {
            imported: async (a, file) => importFile(a, file),
            "imported and restored from a point": async (a, file) => {
                await importFile(a, file)
                await pointOf(a)
                await lost(a)
            },
            "imported, and another import after a point was undone": async (a, file) => {
                a.stores["manga"] = [title("other")]
                await importFile(a, await fileOf(newDevice("made", title("more"))))
                await importFile(a, file)
                await rate(a, titlesOf(a).find(row => row.title === "Lantern")!.id, 3)
                a.stores["backups"] = (a.stores["backups"] as { reason: string }[]).slice(0, 1)
                await goBack(a, "pre-import")
            }
        }
        for (const [how, run] of Object.entries(ways)) {
            dated(`stay when they are ${how}`, async random => {
                const { file, id, a, b } = await start()
                await run(a, file)
                await steps(random, ...syncs(a, b))
                return endsWith(id, KITES, a, b)
            })
        }
        dated("stay when they are joined with an older one of the reader's own and restored", async random => {
            const { file, id, a, b } = await start("own")
            await importFile(a, file)
            await pointOf(a)
            await lost(a)
            await steps(random, ...syncs(a, b))
            return endsWith(id, { categories: ["own", "Kites"] }, a, b)
        })
    })

    for (const [what, back] of [
        ["a file", importFile],
        ["a restore point", (a: Device) => goBack(a, "auto")]
    ] as const) {
        dated(`${what} is read by a clock three hours behind`, async random => {
            const b = await clearedLongAgo(HOUR)
            const a = newDevice("A", own())
            await pointOf(a)
            const file = await fileOf(newDevice("made", own()))
            a.stores["manga"] = []
            await later(60_000, -3 * HOUR, () => back(a, file))
            await steps(random, ...syncs(a, b))
            return endsWith("t", OWN, a, b)
        })
    }
    dated("a file says of a title that it was changed after the file was made", async random => {
        const b = await clearedLongAgo()
        const file = await fileOf(newDevice("made", own()))
        const a = newDevice("A")
        await importFile(a, { ...file, exportedAt: file.exportedAt - 2 * DAY })
        await steps(random, ...syncs(a, b))
        return endsWith("t", OWN, a, b)
    })
    dated("the reader took a file's copy over their own, which has the same values", async random => {
        const file = await fileOf(newDevice("made", own()))
        const b = await clearedLongAgo()
        const a = newDevice("A", own())
        await act(a, () => importDatabase(file, { t: "overwrite" }))
        await steps(random, ...syncs(a, b))
        return endsWith("t", OWN, a, b)
    })
    dated("tags a file gave a title on no account yet are joined with later ones of another device", async random => {
        const file = await fileOf(newDevice("made", title("t", { categories: ["own"] })))
        const [a, b] = [newDevice("A", title("t")), newDevice("B", title("t"))] as const
        await sync(b)
        tick(DAY)
        await tag(b, "t", "new")
        await sync(b)
        await importFile(a, file)
        await steps(random, ...syncs(a, b))
        return endsWith("t", { categories: ["new", "own"] }, a, b)
    })
})

// What a restore point holds can be later than the times of its values say, so no clear takes them for old ones.
describe("a restored library says nothing of how old its values are", { timeout: 600_000 }, () => {
    const emptied: Record<string, (a: Device) => unknown> = {
        cleared: clearLibrary,
        lost: a => void (a.stores["manga"] = [])
    }
    const restore = async (a: Device, how: string) => {
        await emptied[how]!(a)
        await goBack(a, "auto")
    }

    // B takes its note and tag off without a connection. The reader gives A its own, which its first sync joins with
    // B's, and only then B is online again.
    dated("a note and tags that an account answer joined, and the library cleared", async random => {
        const b = newDevice("B", title("t"))
        await sync(b)
        await note(b, "t", "from B")
        await tag(b, "t", "B")
        await sync(b)
        tick(HOUR)
        await act(b, () => setMangaNote("t", undefined))
        await tag(b, "t")
        tick(HOUR)
        const a = newDevice("A", title("t", { notes: "mine", categories: ["own"], updatedAt: Date.now() }))
        await sync(a)
        await pointOf(a)
        await restore(a, "cleared")
        await sync(b)
        await steps(random, ...syncs(a, b))
        await syncTimes(3, a, b)
        const [notes, tags] = [everywhere("t", "notes", a, b), everywhere("t", "categories", a, b)]
        const right = notes.every(one => String(one).includes("mine")) && tags.every(one => String(one).includes("own"))
        return { right, ended: [notes, tags] }
    })
    dated("the same rating again from a newer file, and the library cleared", async random => {
        const a = newDevice("A", title("t"))
        await rate(a, "t", 5)
        const b = newDevice("B")
        await syncTimes(1, a, b)
        tick(HOUR)
        await rate(b, "t", 0)
        tick(HOUR)
        await importFile(a, await fileOf(newDevice("made", title("t", { rating: 5, updatedAt: Date.now() }))))
        await pointOf(a)
        await restore(a, "cleared")
        await sync(b)
        await steps(random, ...syncs(a, b))
        return endsWith("t", { rating: 5 }, a, b)
    })
    open("a rating cleared later on another device stays cleared", async random => {
        const [a, b] = [newDevice("A", title("t")), newDevice("B", title("t"))] as const
        await rate(a, "t", 5)
        await pointOf(a)
        await rate(b, "t", 5)
        tick(HOUR)
        await rate(b, "t", 0)
        await sync(b)
        await restore(a, "lost")
        await steps(random, ...syncs(a, b))
        return endsWith("t", { rating: null }, a, b)
    })
})
