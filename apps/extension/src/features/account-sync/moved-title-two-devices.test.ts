import "fake-indexeddb/auto"
import { describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { FakeAccount, accountAnswer } from "../../test-support/fake-account"
import { movedSites } from "../../test-support/moved-sites"

// A title is moved to another site on one device, and read on at any site it was at on all of them. The other devices
// keep it where they read it, and it stays one title.
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
for (const level of ["info", "warn", "debug"] as const) vi.spyOn(console, level).mockImplementation(() => {})

const { addSite, capture, changeSource, chapterOf, db, pageOf, reset, stored } = await movedSites()
const { getProtected, setProtected } = await import("../../core/protected-store")
const { backgroundWorkSettled } = await import("../on-page/capture")
const { runAccountSync } = await import("./account-handlers")
const { libraryHandlers } = await import("../library/handlers")

const HOSTS = ["one.example", "two.example", "three.example"]
type Place = readonly [host: string, series: string]
const START = Date.UTC(2026, 11, 1)
const GARDEN = "one.example:manga:garden"
const HOME: Place = ["one.example", "garden"]
const TWO: Place = ["two.example", "garden-two"]
const THREE: Place = ["three.example", "garden-three"]
const HARBOR: Place = ["two.example", "harbor"]

let account: FakeAccount
const tick = () => vi.setSystemTime(Date.now() + 60_000)

class Device {
    tables: Record<string, unknown[]> = {}
    storage: [string, unknown][] = []
    profile: unknown = { token: "t", userId: "u1", invalid: false, lastPushAt: 0, lastSyncAt: 0, autoSync: true }

    async does<T>(act: () => Promise<T>): Promise<T> {
        tick()
        await db.transaction("rw", db.tables, async () => {
            for (const table of db.tables) {
                await table.clear()
                await table.bulkPut(this.tables[table.name] ?? [])
            }
        })
        stored.clear()
        for (const [key, value] of this.storage) stored.set(key, value)
        await setProtected("account", this.profile)
        const result = await act()
        await backgroundWorkSettled()
        for (const table of db.tables) this.tables[table.name] = await table.toArray()
        this.storage = [...stored]
        this.profile = await getProtected("account")
        return result
    }
    reads = ([host, series]: Place, number: number) => this.does(() => capture(chapterOf(host, series, number)))
    moves = (place: Place) => this.does(() => changeSource(GARDEN, ...place))
    removes = (mangaId: string) =>
        this.does(async () => {
            const request = { type: "library:remove", mangaId } as never
            await libraryHandlers["library:remove"]!(request, { sender: {} as never })
        })
    async syncs() {
        expect((await this.does(runAccountSync)).syncProblem).toBeUndefined()
    }
    get titles() {
        return this.tables["manga"] as LibraryManga[]
    }
    get reading() {
        return Object.fromEntries(this.titles.map(title => [title.id, title.lastReadChapterNumber]))
    }
    get address() {
        return this.titles.find(({ id }) => id === GARDEN)?.mangaUrl
    }
}

// Version 0.35.3: a title is at its own address or under its own id, and a pull never moves it.
class OldDevice {
    rows = new Map<string, { place: Place; read: number; at: number; sent?: Record<string, unknown> }>()
    cursor: string | null = null

    async reads(place: Place, number: number) {
        tick()
        const own = place.join(":manga:")
        const lives = [...this.rows].find(([, row]) => row.place.join() === place.join())?.[0]
        const id = lives ?? own
        const row = this.rows.get(id) ?? { place, read: 0 }
        this.rows.set(id, { ...row, read: Math.max(row.read, number), at: Date.now() })
    }
    async moves(place: Place) {
        tick()
        this.rows.set(GARDEN, { ...this.rows.get(GARDEN)!, place, at: Date.now() })
    }
    async syncs() {
        tick()
        for (let more = true; more; ) {
            const page = account.pull(this.cursor)
            for (const item of page.items as unknown as (Record<string, unknown> & { clientId: string })[]) {
                const row = this.rows.get(item.clientId)
                const place = [item["sourceId"], item["sourceMangaId"]] as unknown as Place
                const read = Math.max(row?.read ?? 0, (item["lastReadChapterNumber"] as number | null) ?? 0)
                const sent = row?.sent ?? this.item(item.clientId, { place, read, at: 0 })
                this.rows.set(item.clientId, { place, at: item["clientUpdatedAt"] as number, ...row, read, sent })
            }
            this.cursor = page.nextCursor
            more = page.hasMore
        }
        for (const [id, row] of this.rows) {
            const item = this.item(id, row)
            const edits = Object.entries(item).filter(([field, value]) => row.sent?.[field] !== value)
            if (edits.length === 0) continue
            const head = { clientId: id, clientUpdatedAt: row.at }
            const whole = { ...head, ...item, title: id, normalizedTitle: id, lastReadAt: row.at }
            const patch = {
                ...head,
                clientUpdatedAt: Date.now(),
                patch: true,
                ...Object.fromEntries(edits),
                lastReadAt: row.at
            }
            account.apply([(row.sent ? patch : whole) as never])
            row.sent = item
        }
    }
    item = (_id: string, { place, read }: { place: Place; read: number; at: number }) => ({
        sourceId: place[0],
        sourceMangaId: place[1],
        mangaUrl: pageOf(...place),
        lastReadChapterNumber: read
    })
    get reading() {
        return Object.fromEntries([...this.rows].map(([id, { read }]) => [id, read]))
    }
}

// 1: the account has one time for a whole title. 2: every value has its own.
const RULES = [1, 2] as const
type Rules = (typeof RULES)[number]

async function shared(rules: Rules): Promise<[Device, Device, OldDevice]> {
    vi.useFakeTimers({ toFake: ["Date"], now: START })
    await reset()
    for (const host of HOSTS) addSite(host)
    account = new FakeAccount()
    account.rules = rules
    account.now = () => Date.now()
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const answer = HOSTS.includes(url.hostname) ? undefined : accountAnswer(account, url, init)
        const response = new Response(JSON.stringify(answer ?? {}), { status: answer ? 200 : 404 })
        Object.defineProperty(response, "url", { value: String(input) })
        return response
    })
    const devices = [new Device(), new Device(), new OldDevice()] as [Device, Device, OldDevice]
    await devices[0].reads(HOME, 5)
    for (const device of devices) await device.syncs()
    return devices
}

describe.each(RULES)("a title moved on another device, on an account of rules %i", rules => {
    it("is read on where that device moved it, and stays where it is read here", async () => {
        const [a, b] = await shared(rules)
        await a.moves(TWO)
        await a.syncs()
        await b.syncs()
        await b.reads(TWO, 6)
        expect(b.reading).toEqual({ [GARDEN]: 6 })
        expect(b.address).toBe(pageOf(...HOME))
        await b.syncs()
        await a.syncs()
        expect(a.reading).toEqual({ [GARDEN]: 6 })
        expect(a.address).toBe(pageOf(...TWO))
    })

    it("does not count a series that was picked by mistake there, once that is put right", async () => {
        for (const right of [["two.example", "garden-two"] as Place, HOME, THREE]) {
            const [a, b] = await shared(rules)
            await a.moves(HARBOR)
            await a.syncs()
            await b.syncs()
            await a.moves(right)
            await a.syncs()
            await b.syncs()
            await b.reads(HARBOR, 90)
            await b.reads(right, 7)
            expect(b.reading).toEqual({ [GARDEN]: 7, "two.example:manga:harbor": 90 })
        }
    })

    it("does not take back a mistake put right here, also with what 0.35.3 noted of the account", async () => {
        const [a] = await shared(rules)
        await a.moves(HARBOR)
        await a.syncs()
        for (const shadow of a.tables["syncShadow"]!) delete (shadow as { accountPlace?: string }).accountPlace
        await a.moves(TWO)
        for (let i = 0; i < 2; i++) await a.syncs()
        await a.reads(HARBOR, 90)
        expect(a.reading).toEqual({ [GARDEN]: 5, "two.example:manga:harbor": 90 })
    })

    it("counts the place that device moved it to after it was moved elsewhere here", async () => {
        const [a, b] = await shared(rules)
        await a.moves(TWO)
        await a.syncs()
        await b.syncs()
        await b.moves(THREE)
        for (const device of [b, a, b]) await device.syncs()
        await b.reads(TWO, 6)
        await a.reads(THREE, 7)
        expect([a.reading, b.reading]).toEqual([{ [GARDEN]: 7 }, { [GARDEN]: 6 }])
    })

    it("keeps a place it was read at here when that device moves it on", async () => {
        const [a, b] = await shared(rules)
        await a.moves(TWO)
        await a.syncs()
        await b.syncs()
        await b.reads(TWO, 6)
        await a.moves(THREE)
        await a.syncs()
        await b.syncs()
        await b.reads(TWO, 7)
        await b.reads(THREE, 8)
        expect(b.reading).toEqual({ [GARDEN]: 8 })
    })

    it("leaves a second title of 0.35.3 its own reading", async () => {
        const [a, b, old] = await shared(rules)
        await a.moves(TWO)
        for (const device of [a, b, old]) await device.syncs()
        await old.reads(TWO, 2)
        for (const device of [old, a, b]) await device.syncs()
        const second = TWO.join(":manga:")
        await b.reads(TWO, 3)
        expect(b.reading).toEqual({ [GARDEN]: 5, [second]: 3 })
        for (const device of [b, a, old]) await device.syncs()
        for (const device of [a, old]) expect(device.reading).toEqual({ [GARDEN]: 5, [second]: 3 })
    })
})

// A title both devices know at two places is removed on one and read again there at either. What each does with it after
// that, and when each syncs, is in any order.
describe.each(RULES)("a moved title that is removed and read again, on an account of rules %i", rules => {
    it.each([HOME, TWO])("is one title everywhere, read again first at %s", async (...first) => {
        for (let seed = 1; seed <= 12; seed++) {
            const { pick } = seeded(seed * 7919)
            const [a, b] = await shared(rules)
            await a.moves(TWO)
            await a.reads(TWO, 6)
            for (const device of [a, b]) await device.syncs()
            await b.reads(TWO, 7)
            for (const device of [b, a]) await device.syncs()

            await a.removes(GARDEN)
            const log: string[] = []
            if (seed % 2) await a.syncs()
            if (seed % 3 === 0) await b.syncs()
            let read = 8
            await a.reads(first, read)
            const known = new Set(rules === 2 && seed % 3 ? [a, b] : [a])
            for (let step = 0; step < 8; step++) {
                const device = pick([a, b])
                if (known.has(device) && pick([true, false])) {
                    const place = pick([HOME, TWO])
                    await device.reads(place, ++read)
                    log.push(`${device === a ? "A" : "B"} reads ${place} ${read}`)
                } else {
                    // After it heard of the removal, B has the title again once A has sent it.
                    await a.syncs()
                    await device.syncs()
                    if (device === b) known.add(b)
                    log.push(`${device === a ? "A" : "B"} syncs`)
                }
            }
            for (const device of [a, b, a, b]) await device.syncs()
            const wanted = { [first.join(":manga:")]: read }
            expect([a.reading, b.reading], [`seed ${seed}`, ...log].join("\n")).toEqual([wanted, wanted])
            expect(JSON.stringify([...account.rows.values()])).not.toMatch(/formerIds|removedTitlePlaces/)
        }
    })

    it.each([HOME, TWO])("is one title when B reads on before it hears of the removal, A at %s", async (...first) => {
        for (const isSentFirst of [true, false]) {
            const [a, b] = await shared(rules)
            await a.moves(TWO)
            await a.reads(TWO, 6)
            for (const device of [a, b, a]) await device.syncs()
            await a.removes(GARDEN)
            if (isSentFirst) await a.syncs()
            await a.reads(first, 8)
            await b.reads(HOME, 9)
            for (const device of [a, b, a, b, a, b]) await device.syncs()
            // With one time for a whole title the removal takes along what was read under the old id (WEEB-142).
            const read = rules === 1 && first[0] === TWO[0] ? 8 : 9
            const wanted = { [first.join(":manga:")]: read }
            expect([a.reading, b.reading]).toEqual([wanted, wanted])
        }
    })
    // Neither can know of the other's. Each going into the other would lose both.
    it.fails("is one title when both read it again, each somewhere else, before they hear of each other", async () => {
        const [a, b] = await shared(rules)
        await a.moves(TWO)
        await a.reads(TWO, 6)
        for (const device of [a, b, a]) await device.syncs()
        await a.removes(GARDEN)
        for (const device of [a, b]) await device.syncs()
        await a.reads(HOME, 8)
        await b.reads(TWO, 9)
        for (const device of [a, b, a, b, a]) await device.syncs()
        for (const { titles } of [a, b]) expect(titles).toHaveLength(1)
    })

    it("is one title on a device that hears of the new one before the removal", async () => {
        const [a, b] = await shared(rules)
        await a.moves(TWO)
        await a.reads(TWO, 6)
        for (const device of [a, b, a]) await device.syncs()
        await a.removes(GARDEN)
        await a.reads(TWO, 7)
        await a.syncs()
        const told = [GARDEN, TWO.join(":manga:")].map(id => account.rows.get(id)!)
        const [last, first] = [Math.max(...told.map(row => row.seq)), Math.min(...told.map(row => row.seq))]
        told[0]!.seq = last
        told[1]!.seq = first
        await b.syncs()
        await b.reads(HOME, 8)
        expect(b.reading).toEqual({ [TWO.join(":manga:")]: 8 })
    })
})

function seeded(seed: number) {
    const random = () => {
        seed = (seed + 0x6d2b79f5) | 0
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return { random, pick: <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]! }
}

// Moves, visits, wrong picks put right and syncs on two devices and one on 0.35.3, in any order. A device opens the
// title where it read it and where the account last said it is. Then a series picked by mistake is opened on each.
async function history(seed: number, rules: Rules): Promise<string | undefined> {
    const { random, pick } = seeded(seed)
    const [a, b, old] = await shared(rules)
    const all = [a, b, old]
    const names = new Map<object, string>([
        [a, "A"],
        [b, "B"],
        [old, "0.35.3"]
    ])
    const log: string[] = []
    let read = 5
    const homes = new Map<object, Place>(all.map(device => [device, HOME]))
    const places = new Map<object, Place[]>(all.map(device => [device, [HOME]]))
    const named = new Map<object, Place>(all.map(device => [device, HOME]))
    const heard = new Map<object, Place>()
    const wrongPicks: Place[] = []
    // The wrong pick the account named last, until it names another place that B has not sent.
    let notPutRight: string | undefined
    const onAccount = (): Place => {
        const { sourceId, sourceMangaId } = account.rows.get(GARDEN)! as unknown as Record<string, string>
        return [sourceId!, sourceMangaId!]
    }
    const syncs = async (device: Device | OldDevice) => {
        log.push(`${names.get(device)} syncs`)
        const before = onAccount()
        if (before.join() !== named.get(device)!.join()) {
            heard.delete(device)
            if (!before[1].startsWith("harbor")) heard.set(device, before)
        }
        await device.syncs()
        named.set(device, onAccount())
        if (device === b || onAccount().join() === before.join()) return
        notPutRight = onAccount()[1].startsWith("harbor") ? onAccount().join() : undefined
    }
    const moves = async (device: Device | OldDevice, place: Place) => {
        log.push(`${names.get(device)} moves to ${place}`)
        homes.set(device, place)
        await device.moves(place)
    }
    const reads = async (device: Device | OldDevice, place: Place) => {
        log.push(`${names.get(device)} reads ${place} ${++read}`)
        await device.reads(place, read)
    }
    for (let step = 0; step < 14; step++) {
        const device = pick(all)
        const what = random()
        if (what < 0.2) {
            const place: Place = [pick(HOSTS), `garden-n${step}`]
            // Another series of the site the title is on says that one was a mistake.
            const [host, series] = homes.get(device)!
            if (host === place[0])
                places.set(
                    device,
                    places.get(device)!.filter(at => at.join() !== `${host},${series}`)
                )
            await moves(device, place)
            places.get(device)!.push(place)
            await reads(device, place)
        } else if (what < 0.3 && device === a) {
            const back = homes.get(a)!
            const mistake: Place = [pick(HOSTS.filter(host => host !== back[0])), `harbor-w${step}`]
            await moves(a, mistake)
            if (random() < 0.7) await syncs(a)
            if (random() < 0.7) await syncs(b)
            const right: Place = [mistake[0], `garden-r${step}`]
            await moves(a, right)
            places.get(a)!.push(right)
            await reads(a, right)
            wrongPicks.push(mistake)
        } else if (what < 0.65) await syncs(device)
        else {
            const place = heard.get(device)
            const isOpenedThere = place && device !== old && random() < 0.5
            await reads(device, isOpenedThere ? place : device === old ? homes.get(old)! : pick(places.get(device)!))
            if (isOpenedThere) places.get(device)!.push(place)
        }
        const second = [a, b].find(({ titles }) => titles.length !== 1)
        if (second) return [`a second title on ${names.get(second)}`, ...log, JSON.stringify(second.titles)].join("\n")
    }
    for (let round = 0; round < 3; round++) for (const device of all) await syncs(device)
    const told = JSON.stringify(all.map(({ reading }) => reading))
    if (told !== JSON.stringify(all.map(() => ({ [GARDEN]: read })))) return [`read ${told}`, ...log].join("\n")
    for (const device of [a, b]) {
        const { address } = device
        if (address !== pageOf(...homes.get(device)!))
            return [`${names.get(device)} is at ${address}`, ...log].join("\n")
        // Where the later pick stands, one of B keeps what A put right before it from the account: B cannot know of it.
        const isUntold = (mistake: Place) => rules === 2 && device === b && mistake.join() === notPutRight
        for (const [i, mistake] of wrongPicks.entries()) if (!isUntold(mistake)) await device.reads(mistake, 200 + i)
        if (device.reading[GARDEN] !== read) return [`${names.get(device)} counts a mistake`, ...log].join("\n")
    }
    return undefined
}

it.each(RULES.flatMap(rules => [0, 1, 2, 3].map(part => [rules, part] as const)))(
    "moves, visits and syncs in any order leave one title with all that was read (rules %i, part %i)",
    async (rules, part) => {
        for (let run = part * 6; run < part * 6 + 6; run++)
            expect(await history(run * 7919 + 13, rules)).toBeUndefined()
    }
)
