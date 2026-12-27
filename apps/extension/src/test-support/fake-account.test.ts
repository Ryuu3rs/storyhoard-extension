import { beforeEach, describe, expect, it } from "vitest"
import { FakeAccount, type Item } from "./fake-account"
import { outranks } from "./fake-account-rules-2"

// The account of the sync tests under its second rules, held against the contract's own tables and examples: the tests
// that run devices against it are worth no more than it is.
describe("the test account under rules 2", () => {
    const NEW = "ext/2"
    let account: FakeAccount

    beforeEach(() => {
        account = new FakeAccount()
        account.rules = 2
        account.now = () => 100_000
    })

    const whole = (clientId: string, clientUpdatedAt: number, more: Record<string, unknown> = {}): Item => ({
        clientId,
        title: clientId,
        normalizedTitle: clientId,
        clientUpdatedAt,
        ...more
    })
    const patch = (clientId: string, clientUpdatedAt: number, more: Record<string, unknown>): Item => ({
        clientId,
        patch: true,
        clientUpdatedAt,
        ...more
    })
    const removal = (clientId: string, clientUpdatedAt: number, removed?: unknown, more = {}): Item =>
        whole(clientId, clientUpdatedAt, { deleted: true, ...(removed ? { removed } : {}), ...more })
    const send = (item: Item, client = NEW) => account.apply([item], client)
    const row = (id: string) => account.rows.get(id)!
    const shown = (id: string) => account.item(row(id), NEW) as unknown as Record<string, unknown>
    const outcome = (item: Item, client = NEW) => {
        const answer = send(item, client)
        return answer.rejected?.[0]?.reason ?? (answer.invalid?.length ? "invalid" : "accepted")
    }

    it("refuses an older change sent late (example A)", () => {
        send(whole("x", 1200, { rating: 5, at: { rating: 1000 } }))
        const before = row("x")
        expect(outcome(patch("x", 1300, { rating: 2, at: { rating: 900 } }))).toBe("stale")
        expect(row("x")).toEqual(before)
    })

    it("takes a newer change with an older row clock (example B)", () => {
        send(whole("x", 1200, { rating: 5, notes: "a", at: { rating: 1000 } }))
        expect(outcome(patch("x", 1150, { rating: 2, at: { rating: 1100 } }))).toBe("accepted")
        expect(shown("x")).toMatchObject({ rating: 2, notes: "a", clientUpdatedAt: 1201, at: { rating: 1100 } })
    })

    it("keeps the site the reader picked over one that was found (example C)", () => {
        const site = (name: string) => ({ sourceId: name, sourceMangaId: "1", mangaUrl: `https://${name}.test/1` })
        send(whole("x", 1200, { ...site("site-a"), at: { source: 1000 } }))
        expect(outcome(patch("x", 1300, site("site-b")))).toBe("stale")
        expect(shown("x")).toMatchObject(site("site-a"))
    })

    it("keeps a title read after a removal, not after the library was cleared (example D)", () => {
        const read = { lastReadChapterNumber: 3, lastReadAt: 1100, at: { placed: 500 } }
        send(whole("x", 1100, read))
        send(whole("y", 1100, read))
        expect(outcome(removal("x", 5000, { at: 1000, why: "reader" }))).toBe("stale")
        expect(outcome(removal("y", 1000, { at: 1000, why: "clear" }))).toBe("accepted")
        expect(row("y").deleted).toBe(true)
    })

    it("ends at the furthest chapter when a title is merged into a removed one (example E)", () => {
        send(whole("x", 900, { lastReadChapterNumber: 60, lastReadAt: 900 }))
        send(removal("x", 1000, { at: 1000, why: "reader" }))
        const sent = whole("x", 1100, { deleted: false, lastReadChapterNumber: 20, lastReadAt: 800 })
        expect(outcome(sent)).toBe("deleted")
        expect(outcome({ ...sent, at: { joined: 1100 } })).toBe("accepted")
        expect(shown("x")).toMatchObject({ lastReadChapterNumber: 60 })
    })

    it("starts a title that is added again fresh", () => {
        send(whole("x", 900, { lastReadChapterNumber: 60, lastReadAt: 900 }))
        send(removal("x", 1000, { at: 1000, why: "reader" }))
        send(whole("x", 1100, { deleted: false, progressResetAt: 1100, at: { placed: 1100 } }))
        expect(shown("x")).toMatchObject({ lastReadChapterNumber: null, progressResetAt: 1100 })
    })

    it.each<[unknown, unknown]>([
        [5, null],
        ["a", ""],
        [["a"], []],
        [false, null],
        [100, 30],
        ["a", "B"],
        [true, false],
        [
            ["s", "1", "https://s.test/b"],
            ["s", "1", "https://s.test/a"]
        ],
        ["\u{1F600}b", "\u{1F600}a"]
    ])("puts %j over %j when both were given at the same moment", (more, less) => {
        const larger = JSON.stringify(more) > JSON.stringify(less)
        const lessIsEmpty = less === null || less === "" || (Array.isArray(less) && less.length === 0)
        const [stands, goes] = larger || lessIsEmpty ? [more, less] : [less, more]
        expect([outranks(stands, goes), outranks(goes, stands), outranks(more, more)]).toEqual([true, false, false])
    })

    it("fills an empty dated value with an undated one, and leaves a filled one", () => {
        send(whole("x", 1000, { rating: null, notes: "mine", at: { rating: 900, notes: 900 } }))
        send(patch("x", 1100, { rating: 4, notes: "found" }))
        expect(shown("x")).toMatchObject({ rating: 4, notes: "mine" })
    })

    it("changes nothing when a message comes twice", () => {
        const messages = [
            whole("x", 1200, { rating: 5, at: { rating: 1000 } }),
            patch("x", 1150, { rating: 2, at: { rating: 1100 } }),
            removal("x", 1300, { at: 1300, why: "reader" }),
            whole("x", 1400, { deleted: false, progressResetAt: 1400, at: { placed: 1400 } }),
            removal("x", 1500, { at: 1500, why: "moved", to: "n", seen: 1401 })
        ]
        for (const message of messages) {
            send(message)
            const before = row("x")
            send(message)
            expect(row("x")).toEqual(before)
        }
    })

    it("answers both removals of one title by when and why they were made", () => {
        send(removal("x", 1000, { at: 1000, why: "reader" }))
        send(removal("x", 900, { at: 900, why: "clear" }))
        expect(shown("x")).toMatchObject({ removed: { at: 1000, why: "reader" } })
        send(removal("x", 900, { at: 1000, why: "clear" }))
        expect(shown("x")).toMatchObject({ removed: { at: 1000, why: "clear" } })
        expect(outcome(removal("x", 2000, { at: 2000, why: "moved", to: "n", seen: 0 }))).toBe("stale")
        send(removal("m", 1000, { at: 1000, why: "moved", to: "n", seen: 0 }))
        expect(outcome(removal("m", 2000, { at: 2000, why: "reader" }))).toBe("stale")
        expect(outcome(removal("m", 2000, { at: 2000, why: "moved", to: "o", seen: 0 }))).toBe("stale")
        expect(outcome(removal("m", 2000, { at: 2000, why: "moved", to: "n", seen: 0 }))).toBe("accepted")
        expect(shown("m")).toMatchObject({ removed: { to: "n", at: 1000 } })
    })

    it("refuses a move of a title changed since the mover saw it", () => {
        send(whole("x", 1000))
        send(patch("x", 1100, { rating: 3 }))
        const move = (seen: number) => removal("x", 2000, { at: 2000, why: "moved", to: "n", seen })
        expect(outcome(move(1000))).toBe("stale")
        expect(outcome(move(1100))).toBe("accepted")
    })

    it("tells the device when two titles were merged into each other", () => {
        send(whole("x", 1000))
        send(whole("n", 1000))
        send(removal("n", 1100, { at: 1100, why: "moved", to: "x", seen: 1000 }))
        const answer = send(removal("x", 1200, { at: 1200, why: "moved", to: "n", seen: 1000 }))
        expect(answer.rejected).toMatchObject([
            { clientId: "x", reason: "stale", server: { clientId: "x" }, target: { clientId: "n", deleted: true } }
        ])
        expect(row("x").deleted).toBe(false)
    })

    it("raises the chapter of a marker and of the title it became, without moving the marker", () => {
        send(whole("n", 1000, { lastReadChapterNumber: 5, lastReadAt: 1000 }))
        send(whole("x", 1000, { lastReadChapterNumber: 5, lastReadAt: 1000 }))
        send(removal("x", 1100, { at: 1100, why: "moved", to: "n", seen: 1000 }))
        const { seq, clientUpdatedAt } = row("x")
        const read = patch("x", 1200, { lastReadChapterNumber: 9, lastReadAt: 1200 })
        expect(outcome(read, "ext/1")).toBe("deleted")
        expect(row("x")).toMatchObject({ seq, clientUpdatedAt, lastReadChapterNumber: 9 })
        expect(shown("n")).toMatchObject({ lastReadChapterNumber: 9, clientUpdatedAt: 1001 })
    })

    it("stores a time in the future as its own, and says so", () => {
        const answer = send(whole("x", 100_030, { rating: 5, at: { rating: 900_000 } }))
        expect(answer.adjusted).toMatchObject([{ clientId: "x", fields: ["at"], server: { at: { rating: 100_000 } } }])
    })

    it.each([null, [], { rating: 1.5 }, { notes: 5 }, { source: 5 }, { other: 5 }])(
        "takes a row whose times are %j without them",
        at => {
            expect(outcome(whole("x", 1000, { rating: 5, sourceId: "s", at }))).toBe("accepted")
            expect(shown("x")).not.toHaveProperty("at")
        }
    )

    it("shows a device on 0.35.3 no times, no reasons, and the clock the mover knew", () => {
        send(whole("x", 1000, { rating: 5, at: { rating: 1000 } }))
        expect(account.pull(null).items[0]).not.toHaveProperty("at")
        send(removal("x", 2000, { at: 2000, why: "moved", to: "n", seen: 1000 }))
        expect(account.pull(null).items).toEqual([
            { clientId: "x", title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: 1000 }
        ])
    })

    it("dates what a device on 0.35.3 changed, and only that", () => {
        send(whole("x", 1000, { rating: 5, notes: "a", at: { rating: 900, notes: 900 } }))
        send(patch("x", 2000, { rating: 3, notes: "a" }), "ext/1")
        expect(shown("x")).toMatchObject({ rating: 3, at: { rating: 2000, notes: 900 } })
        expect(outcome(removal("x", 3000), "ext/1")).toBe("accepted")
        expect(shown("x")).not.toHaveProperty("removed")
    })

    it("lets a device on 0.35.3 add a removed title again, not one that was moved", () => {
        send(removal("x", 1000, { at: 1000, why: "clear" }))
        send(removal("m", 1000, { at: 1000, why: "moved", to: "n", seen: 0 }))
        const again = (id: string) => whole(id, 2000, { deleted: false, progressResetAt: 2000 })
        expect(outcome(again("x"), "ext/1")).toBe("accepted")
        expect(shown("x")).toMatchObject({ at: { placed: 2000 } })
        expect(outcome(again("m"), "ext/1")).toBe("deleted")
    })

    it("uses no old time after the account was on its old rules for a while", () => {
        send(whole("x", 1000, { rating: 5, at: { rating: 900 } }))
        account.rules = 1
        send(patch("x", 2000, { rating: 3 }))
        account.rules = 2
        expect(shown("x")).toMatchObject({ rating: 3, at: { rating: 2000 } })
        expect(outcome(patch("x", 3000, { rating: 4, at: { rating: 1500 } }))).toBe("stale")
    })

    it("answers with the times it goes by after its old rules wrote the row", () => {
        const at = { rating: 900, notes: 900, joined: 900 }
        send(whole("x", 1000, { rating: 5, notes: null, categories: null, title: "X", at }))
        account.rules = 1
        send(patch("x", 2000, { coverUrl: "https://covers.test/1" }))
        account.rules = 2
        const all = { title: 2000, rating: 2000, notes: 2000, joined: 2000 }
        expect(shown("x")["at"]).toEqual(all)
        expect(account.pull(null, NEW).items[0]).toMatchObject({ at: all })
        const [refused] = send(patch("x", 1500, { rating: 1, at: { rating: 1500 } })).rejected!
        expect(refused).toMatchObject({ reason: "stale", server: { at: all } })
        expect(outcome(patch("x", 1500, { notes: "a", at: { notes: 1500 } }))).toBe("stale")
        expect(outcome(patch("x", 1500, { categories: ["a"], at: { categories: 1500 } }))).toBe("accepted")
        send(removal("x", 3000, { at: 3000, why: "reader", seenJoined: 1000 }))
        expect(row("x").deleted).toBe(false)
    })

    it("keeps a note that filled a cleared one when the clear is sent again", () => {
        const clear = patch("x", 1100, { notes: null, at: { notes: 1100 } })
        send(whole("x", 1000, { notes: "old", at: { notes: 900 } }))
        send(clear)
        send(patch("x", 1200, { notes: "filled" }))
        for (const again of [clear, clear]) {
            const before = row("x")
            expect(outcome(again)).toBe("stale")
            expect(row("x")).toEqual(before)
        }
        expect(shown("x")).toMatchObject({ notes: "filled", at: { notes: 1100 } })
    })

    it.each([
        ["a patch", { patch: true }],
        ["a whole row", { title: "x", normalizedTitle: "x" }]
    ])("stores the later time of an equal value from %s", (_what, more) => {
        send(whole("x", 1000, { rating: 4, notes: "a", at: { rating: 900 } }))
        const same = { clientId: "x", clientUpdatedAt: 1000, rating: 4, notes: "a", ...more }
        expect(outcome({ ...same, at: { rating: 1500, notes: 1400 } })).toBe("accepted")
        expect(shown("x")).toMatchObject({ clientUpdatedAt: 1500, at: { rating: 1500, notes: 1400 } })
        const before = row("x")
        expect(outcome({ ...same, at: { rating: 1500, notes: 1400 } })).toBe("accepted")
        expect(outcome({ ...same, at: { rating: 1200 } })).toBe("accepted")
        expect(outcome(patch("x", 1600, { rating: 3, at: { rating: 1300 } }))).toBe("stale")
        expect(row("x")).toEqual(before)
    })

    it("still knows where a title moved after an older device removed the old one", () => {
        send(whole("n", 1000, { lastReadChapterNumber: 5, lastReadAt: 1000 }))
        send(removal("x", 1100, { at: 1100, why: "moved", to: "n", seen: 1000 }))
        const before = row("x")
        for (const client of ["ext/1", "", NEW]) expect(outcome(removal("x", 5000), client)).toBe("accepted")
        expect(row("x")).toEqual(before)
        send(patch("x", 6000, { lastReadChapterNumber: 9, lastReadAt: 6000 }), "ext/1")
        expect(shown("n")).toMatchObject({ lastReadChapterNumber: 9 })
    })

    it("counts a time that has not come yet as the last write when it writes the row again", () => {
        const ahead = 100_000 + 3_600_000
        send(whole("x", 1000, { lastReadChapterNumber: 5, lastReadAt: ahead, progressResetAt: ahead }), "ext/1")
        expect(row("x")).toMatchObject({ progressResetAt: ahead })
        account.now = () => 200_000
        send(patch("x", 2000, { rating: 3 }), "ext/1")
        account.now = () => 300_000
        send(patch("x", 3000, { notes: "a", at: { notes: 3000 } }))
        expect(row("x")).toMatchObject({ progressResetAt: ahead, lastReadAt: 100_000 })
        send(patch("x", 4000, { lastReadChapterNumber: 2, lastReadAt: 250_000, progressResetAt: 250_000 }))
        expect(shown("x")).toMatchObject({ lastReadChapterNumber: 2, progressResetAt: 250_000 })
    })

    // The account's time is 100 s here, so 130 s is a time it takes that has not come yet.
    const rated = (rating: number, at: number) => patch("x", 90_000, { rating, at: { rating: at } })

    it("writes a rating of a clock ahead once, however often it and an earlier equal one come (example F)", () => {
        send(whole("x", 1000))
        send(rated(4, 130_000))
        account.now = () => 101_000
        const before = row("x")
        for (const again of [rated(4, 130_000), rated(4, 120_000), rated(4, 130_000)]) {
            expect(outcome(again)).toBe("accepted")
            expect(row("x")).toEqual(before)
        }
        expect(shown("x")).toMatchObject({ at: { rating: 130_000 } })
        expect(outcome(rated(2, 110_000))).toBe("accepted")
        expect(shown("x")).toMatchObject({ rating: 2, at: { rating: 110_000 } })
    })

    it("lets the larger of two ratings stand that have exactly the same time ahead", () => {
        send(whole("x", 1000))
        send(rated(4, 130_000))
        const before = row("x")
        expect(outcome(rated(2, 130_000))).toBe("stale")
        expect(row("x")).toEqual(before)
        expect(outcome(rated(5, 130_000))).toBe("accepted")
        expect(shown("x")).toMatchObject({ rating: 5, at: { rating: 130_000 } })
    })

    it.each([
        ["status", { readingStatus: "paused" }, "readingStatusUpdatedAt"],
        ["chapter", { lastReadChapterNumber: 5 }, "lastReadAt"],
        ["fresh start", { lastReadChapterNumber: 5 }, "progressResetAt"],
        ["latest chapter", { latestChapterNumber: 5 }, "latestResetAt"]
    ])("writes nothing for an equal %s of an earlier time ahead", (_what, value, clock) => {
        const of = (at: number) => patch("x", 90_000, { ...value, [clock]: at })
        send(whole("x", 1000))
        send(of(130_000))
        const before = row("x")
        send(of(120_000))
        send(of(130_000))
        expect(row("x")).toEqual(before)
        expect(before).toMatchObject({ [clock]: 130_000 })
    })

    it("takes a removal of a clock ahead once, and the title again after it", () => {
        send(whole("x", 1000))
        const removed = (at: number) => removal("x", 90_000, { at, why: "reader" })
        send(removed(130_000))
        const before = row("x")
        for (const again of [removed(130_000), removed(120_000), removed(130_000)]) {
            expect(outcome(again)).toBe("accepted")
            expect(row("x")).toEqual(before)
        }
        expect(outcome(patch("x", 90_000, { lastReadChapterNumber: 3, lastReadAt: 90_000 }))).toBe("deleted")
        expect(shown("x")).toMatchObject({ removed: { at: 130_000 } })
        account.now = () => 110_000
        expect(outcome(whole("x", 110_000, { deleted: false, at: { placed: 110_000 } }))).toBe("accepted")
        expect(row("x").deleted).toBe(false)
    })

    it("shows the time and judges `seenJoined` as they are stored", () => {
        send(whole("x", 1000, { at: { joined: 130_000 } }))
        expect(shown("x")).toMatchObject({ at: { joined: 130_000 } })
        const remove = (seenJoined: number) => removal("x", 110_000, { at: 110_000, why: "reader", seenJoined })
        expect(outcome(remove(120_000))).toBe("stale")
        expect(outcome(remove(130_000))).toBe("accepted")
    })

    describe("a title joined at 110 s, and again by a clock ahead at 140 s", () => {
        const remove = (seenJoined: number) => removal("x", 120_000, { at: 120_000, why: "reader", seenJoined })
        beforeEach(() => {
            send(whole("x", 1000))
            for (const joined of [110_000, 140_000]) send(patch("x", 90_000, { at: { joined } }))
            account.now = () => 101_000
            send(rated(3, 101_000))
        })

        it("keeps the later time, and goes only with a remover that had seen it (test 28)", () => {
            expect(shown("x")).toMatchObject({ rating: 3, at: { joined: 140_000 } })
            expect(outcome(remove(110_000))).toBe("stale")
            expect(outcome(remove(140_000))).toBe("accepted")
        })

        it("does not come back for a join the remover had seen (test 29)", () => {
            send(remove(140_000))
            const again = (joined: number) => whole("x", 121_000, { deleted: false, at: { joined, placed: 1000 } })
            expect(outcome(again(140_000))).toBe("deleted")
            expect(row("x").deleted).toBe(true)
            expect(outcome(again(140_001))).toBe("accepted")
        })

        it("goes when the library is cleared after the last write", () => {
            expect(outcome(removal("x", 102_000, { at: 101_000, why: "clear" }))).toBe("stale")
            expect(outcome(removal("x", 102_000, { at: 102_000, why: "clear" }))).toBe("accepted")
        })
    })

    // The account keeps a reset as it was sent, and beside it the time it counts as (rule 8, tests 30 to 32).
    describe.each([
        ["read", "lastReadChapterNumber", "progressResetAt"],
        ["listed", "latestChapterNumber", "latestResetAt"]
    ] as const)("a chapter %s after a reset that had not come yet", (_what, field, reset) => {
        const chapter = (number: number, lastReadAt: number, more = {}) =>
            patch("x", 90_000, { [field]: number, lastReadAt, ...more })
        const at = (now: number, item: Item, client = NEW) => {
            account.now = () => now
            return send(item, client)
        }

        it.each([
            ["before", [0, 1]],
            ["after", [1, 0]]
        ])("stays when it comes %s the same reset once more", (_when, order) => {
            at(100_000, whole("x", 1000, { [field]: 5, lastReadAt: 103_000, [reset]: 103_000 }))
            const messages = [chapter(6, 101_000), chapter(5, 103_000, { [reset]: 103_000 })]
            order.forEach((which, i) => at(101_000 + i * 1000, messages[which]!))
            expect(shown("x")).toMatchObject({ [field]: 6, [reset]: 103_000 })
        })

        it("stays when the reset is one an older client stored a day ahead", () => {
            const late = 100_000 + 80_000_000
            at(100_000, whole("x", 1000, { [field]: 5, [reset]: late }), "ext/1")
            at(101_000, chapter(6, 101_000))
            const answer = at(102_000, chapter(5, 101_500, { [reset]: late }))
            expect(answer.adjusted?.flatMap(({ fields }) => fields) ?? []).not.toContain(reset)
            expect(shown("x")).toMatchObject({ [field]: 6, [reset]: late })
        })

        it("gives way to a reset made later, though that has the earlier time", () => {
            at(100_000, whole("x", 1000, { [field]: 5, lastReadAt: 105_000, [reset]: 105_000 }))
            at(104_000, chapter(3, 104_000, { [reset]: 104_000 }))
            expect(shown("x")).toMatchObject({ [field]: 3, [reset]: 104_000 })
        })

        it("gives way to any other reset more than a minute ahead, which is cut", () => {
            const late = 100_000 + 80_000_000
            at(100_000, whole("x", 1000, { [field]: 5, [reset]: late }), "ext/1")
            const answer = at(102_000, chapter(3, 102_000, { [reset]: late + 1 }))
            expect(answer.adjusted).toMatchObject([{ clientId: "x", fields: [reset], server: { [reset]: 102_000 } }])
            expect(shown("x")).toMatchObject({ [field]: 3, [reset]: 102_000 })
        })
    })
    it("changes nothing when a message from a clock half a minute ahead comes twice", () => {
        const at = 130_000
        const messages = [
            whole("x", at, { rating: 5, lastReadChapterNumber: 3, lastReadAt: at, at: { rating: at } }),
            patch("x", at + 1, { rating: 4, at: { rating: at + 1 } })
        ]
        for (const message of messages) {
            send(message)
            const before = row("x")
            expect(outcome(message)).toBe("accepted")
            expect(row("x")).toEqual(before)
        }
    })

    it("refuses two messages for one title in one request", () => {
        const answer = account.apply([removal("x", 1000), whole("x", 1100, { deleted: false })], NEW)
        expect(answer.invalid?.length).toBe(2)
        expect(account.rows.size).toBe(0)
    })
})
