import { describe, expect, it } from "vitest"
import {
    brokenHealLine,
    countFixProblems,
    fixBrokenKey,
    fixShortKey,
    fixRowKey,
    fixVisitKey,
    groupUpdateProblems,
    hasFixItWork,
    openGroups,
    isHostnameTitle,
    relinkCandidates,
    retryTitleIds,
    siteProblemCount,
    siteTitleNames,
    waitingCount,
    waitingLine,
    recheckNote,
    visitNote,
    type CheckRun,
    type UpdateStatusLike
} from "./fix-it-groups"

describe("titles left out because their site asked for a pause", () => {
    const status = {
        errors: [
            { mangaId: "gone", title: "Gone", message: "", sourceId: "s1", cause: "http-404" },
            { mangaId: "busy", title: "Busy", message: "", sourceId: "s1", cause: "http-429" }
        ],
        failedTitleIds: { s1: ["gone", "busy", "unlisted"] },
        notReachedIds: { s1: ["n1", "n2"], s2: [] },
        pausedUntil: { s1: 5_000 }
    }

    it("are shown and counted as waiting, not as failed", () => {
        const groups = groupUpdateProblems(status)
        expect(groups.waiting).toEqual([{ sourceId: "s1", mangaIds: ["n1", "n2"], until: 5_000 }])
        expect(countFixProblems(groups)).toBe(5)
        expect(hasFixItWork(groupUpdateProblems({ notReachedIds: { s1: ["n1"] } }))).toBe(true)
        expect(waitingLine(5_000, 1_000)).toMatch(/Nothing is sent to it before .+\./)
        expect(waitingLine(5_000, 6_000)).toContain("The next check starts with these titles.")
    })

    it("are counted in a row about their chapter list, and listed by themselves once the reader closed it", () => {
        const groups = groupUpdateProblems({
            ...status,
            shortLists: { s1: 2 },
            listTitles: ["n1", "busy"].map(mangaId => ({ mangaId, sourceId: "s1", kind: "short" as const }))
        })
        expect(groups.waiting).toEqual([{ sourceId: "s1", mangaIds: ["n2"], until: 5_000 }])
        expect(waitingCount(groups)).toBe(2)
        expect(openGroups(groups, {})).toEqual(groups)
        const hidden = { [fixShortKey("s1")]: true } as const
        const open = openGroups(groups, hidden)
        expect(open.short).toEqual([])
        expect(open.waiting).toEqual([{ sourceId: "s1", mangaIds: ["n2", "n1"], until: 5_000 }])
        expect(open.retry.map(title => title.mangaId)).toEqual(["unlisted", "busy"])
        expect([countFixProblems(groups), countFixProblems(groups, hidden)]).toEqual([5, 5])
    })

    it("are retried with every failed title, also one no row names, but not with a title whose page is gone", () => {
        expect(retryTitleIds(status, groupUpdateProblems(status)).sort()).toEqual(["busy", "n1", "n2", "unlisted"])
    })
})

describe("groupUpdateProblems", () => {
    // 0.35.3 stored the first 200 titles to relink in the order of the library, and every title's id.
    it("offers every site that is off with all its titles, also one whose titles are all past the stored rows", () => {
        const ids = (site: string) => Array.from({ length: 200 }, (_, i) => `${site}:${i}`)
        const status = {
            relinkTitles: ids("a").map(mangaId => ({
                mangaId,
                title: mangaId,
                sourceId: "a",
                reason: "site-off" as const
            })),
            relinkTitleIds: { a: ids("a"), b: ids("b"), c: ids("c") }
        }
        const groups = groupUpdateProblems(status)
        expect(groups.sites.map(site => [site.sourceId, site.titles.length])).toEqual([
            ["a", 200],
            ["b", 200],
            ["c", 200]
        ])
        expect(countFixProblems(groups)).toBe(600)
        expect(relinkCandidates(groups)).toHaveLength(600)
        const closed = Object.fromEntries(groups.sites[1]!.titles.map(title => [fixRowKey(title), true as const]))
        expect(countFixProblems(groups, closed)).toBe(400)
    })

    it("takes a title without a row to need what the others of its site need", () => {
        const row = (mangaId: string, sourceId: string, reason: "no-link" | "site-off" | "bad-link") => ({
            mangaId,
            title: mangaId,
            sourceId,
            reason
        })
        const groups = groupUpdateProblems({
            relinkTitles: [row("a1", "a", "bad-link"), row("b1", "b", "no-link"), row("b2", "b", "site-off")],
            relinkTitleIds: { a: ["a1", "a2"], b: ["b1", "b2", "b3"] }
        })
        expect(groups.lost.map(title => [title.mangaId, title.detail])).toEqual([
            ["a1", "Link can't be read"],
            ["b1", "No link saved"],
            ["a2", "Link can't be read"]
        ])
        expect(groups.sites.map(site => site.titles.map(title => title.mangaId))).toEqual([["b2", "b3"]])
    })

    it("sorts problems by the action that fixes them", () => {
        const groups = groupUpdateProblems({
            relinkTitles: [
                { mangaId: "a", title: "A", sourceId: "gone", reason: "site-off" },
                { mangaId: "b", title: "B", sourceId: "gone", reason: "site-off" },
                { mangaId: "c", title: "C", sourceId: "other", reason: "site-off" },
                { mangaId: "d", title: "D", sourceId: "s1", reason: "no-link" }
            ],
            errors: [
                {
                    mangaId: "e",
                    title: "E",
                    message: "Request failed with status 404",
                    sourceId: "s1",
                    cause: "http-404"
                },
                { mangaId: "f", title: "F", message: "Request failed", sourceId: "s2", cause: "network" },
                {
                    mangaId: "g",
                    title: "G",
                    message: "Request failed with status 503",
                    sourceId: "s2",
                    cause: "http-503"
                },
                { mangaId: "h", title: "H", message: "Something odd", sourceId: "s3", cause: "other" }
            ],
            needsVerify: [
                {
                    origin: "https://x.example",
                    sourceId: "x",
                    count: 2,
                    openUrl: "https://x.example/t",
                    sampleTitle: "X"
                }
            ]
        })

        expect(groups.sites.map(site => [site.sourceId, site.titles.length])).toEqual([
            ["gone", 2],
            ["other", 1]
        ])
        expect(groups.lost.map(t => [t.mangaId, t.detail])).toEqual([
            ["d", "No link saved"],
            ["e", "Page gone"]
        ])
        expect(groups.retry.map(t => t.mangaId)).toEqual(["f", "g"])
        expect(groups.other.map(t => [t.mangaId, t.detail])).toEqual([["h", "Something odd"]])
        expect(groups.visit).toHaveLength(1)
    })

    it("reads the cause from the message on an older stored status", () => {
        const groups = groupUpdateProblems({
            errors: [
                { mangaId: "a", title: "A", message: "Request failed with status 404" },
                { mangaId: "b", title: "B", message: "Request failed" },
                { mangaId: "c", title: "C", message: "Request limit of 20 exceeded" }
            ],
            relinkTitles: [{ mangaId: "d", title: "D", sourceId: "s" }]
        })
        expect(groups.lost.map(t => t.mangaId)).toEqual(["d", "a"])
        expect(groups.retry.map(t => t.mangaId)).toEqual(["b"])
        expect(groups.tooLong.map(t => t.mangaId)).toEqual(["c"])
    })

    it("gives a list too long to read its own group, never one that retries by itself", () => {
        const groups = groupUpdateProblems({
            errors: [
                {
                    mangaId: "a",
                    title: "A",
                    message: "Request limit of 20 exceeded",
                    sourceId: "s",
                    cause: "request-limit"
                }
            ]
        })
        expect(groups.retry).toEqual([])
        expect(groups.tooLong.map(t => [t.mangaId, t.detail])).toEqual([["a", "List too long to read"]])
        expect(hasFixItWork(groups)).toBe(true)
    })

    it("lists each site whose chapter list stops short, worst first, so its list can be read again", () => {
        const groups = groupUpdateProblems({ shortLists: { small: 1, big: 9, none: 0 } })
        expect(groups.short).toEqual([
            { sourceId: "big", count: 9, mangaIds: [] },
            { sourceId: "small", count: 1, mangaIds: [] }
        ])
        expect(hasFixItWork(groups)).toBe(true)
    })

    it("lists a title once even when it shows up twice", () => {
        const groups = groupUpdateProblems({
            relinkTitles: [{ mangaId: "a", title: "A", sourceId: "s", reason: "no-link" }],
            errors: [{ mangaId: "a", title: "A", message: "x", cause: "http-404" }]
        })
        expect(groups.lost).toHaveLength(1)
    })

    it("returns empty groups for no status", () => {
        expect(groupUpdateProblems(null)).toEqual({
            sites: [],
            visit: [],
            lost: [],
            retry: [],
            waiting: [],
            tooLong: [],
            short: [],
            broken: [],
            other: []
        })
    })

    it("gives each degraded or broken site one row, with its last repair, and no second short-list row", () => {
        const groups = groupUpdateProblems(
            { emptyLists: { a: 2 }, shortLists: { b: 3, c: 1 } },
            {
                a: { state: "degraded", badRuns: 2, lastRunAt: 1, heal: { at: 5, ok: false, message: "No list" } },
                b: {
                    state: "broken",
                    badRuns: 9,
                    lastRunAt: 1,
                    healedAt: 4,
                    heal: { at: 4, ok: true, rolledBack: true }
                },
                c: { state: "healthy", badRuns: 1, lastRunAt: 1 },
                d: { state: "degraded", badRuns: 2, lastRunAt: 1 }
            }
        )
        expect(groups.broken).toEqual([
            {
                sourceId: "b",
                count: 3,
                mangaIds: [],
                state: "broken",
                heal: { at: 4, ok: true, rolledBack: true },
                healedAt: 4
            },
            {
                sourceId: "a",
                count: 2,
                mangaIds: [],
                state: "degraded",
                heal: { at: 5, ok: false, message: "No list" }
            },
            { sourceId: "d", count: 0, mangaIds: [], state: "degraded" }
        ])
        expect(groups.short).toEqual([{ sourceId: "c", count: 1, mangaIds: [] }])
        expect(hasFixItWork(groupUpdateProblems(null, { d: { state: "degraded", badRuns: 2, lastRunAt: 1 } }))).toBe(
            true
        )
    })
})

describe("brokenHealLine", () => {
    const now = Date.parse("2026-01-10T12:00:00")
    const row = { sourceId: "s", count: 1, mangaIds: [], state: "degraded" as const }

    it("says what the last repair from a visit came to", () => {
        expect(brokenHealLine(row, now)).toBe("")
        expect(brokenHealLine({ ...row, heal: { at: 1, ok: false, message: "No list on this page." } }, now)).toBe(
            "Last try: No list on this page."
        )
        expect(brokenHealLine({ ...row, heal: { at: now - 1000, ok: true }, healedAt: now - 1000 }, now)).toMatch(
            /^Repaired today, /
        )
        expect(
            brokenHealLine({ ...row, heal: { at: 1, ok: true, rolledBack: true }, healedAt: now - 3 * 86_400_000 }, now)
        ).toBe("Went back to the earlier list.")
    })
})

describe("titles a stopped-listing site is about", () => {
    const degraded = { s: { state: "degraded" as const, badRuns: 2, lastRunAt: 1 } }
    const library = new Map([
        ["a", "Alpha Story"],
        ["b", "Beta Story"],
        ["c", "Gamma Story"],
        ["d", "Delta Story"],
        ["e", "Epsilon Story"],
        ["blank", "   "]
    ])
    const titleOf = (id: string) => library.get(id)
    const brokenRow = (ids: string[], counts: { empty?: number; short?: number } = {}) => {
        const [row] = groupUpdateProblems(
            {
                listTitles: ids.map((mangaId, i) => ({ mangaId, sourceId: "s", kind: i % 2 ? "short" : "empty" })),
                emptyLists: { s: counts.empty ?? 0 },
                shortLists: { s: counts.short ?? 0 }
            },
            degraded
        ).broken
        return row!
    }

    it("keeps the named titles on the site's row, once each, and not another site's", () => {
        const [row] = groupUpdateProblems(
            {
                listTitles: [
                    { mangaId: "a", sourceId: "s", kind: "empty" },
                    { mangaId: "x", sourceId: "other", kind: "empty" },
                    { mangaId: "a", sourceId: "s", kind: "short" },
                    { mangaId: "b", sourceId: "s", kind: "short" }
                ],
                emptyLists: { s: 1 }
            },
            degraded
        ).broken
        expect(row).toMatchObject({ sourceId: "s", mangaIds: ["a", "b"], count: 2 })
    })

    it("names a single title by its library name", () => {
        expect(siteTitleNames(brokenRow(["a"], { empty: 1 }), titleOf, true)).toEqual({
            names: [{ mangaId: "a", name: "Alpha Story" }],
            more: 0,
            canShowAll: false,
            allRemoved: false
        })
    })

    it("names the first few of several and counts the rest, which can be shown in full", () => {
        const row = brokenRow(["a", "b", "c", "d", "e"], { empty: 3, short: 2 })
        const preview = siteTitleNames(row, titleOf, true)
        expect(preview.names.map(title => title.name)).toEqual(["Alpha Story", "Beta Story", "Gamma Story"])
        expect(preview).toMatchObject({ more: 2, canShowAll: true, allRemoved: false })
        const all = siteTitleNames(row, titleOf, true, Infinity)
        expect(all.names).toHaveLength(5)
        expect(all).toMatchObject({ more: 0, canShowAll: false })
    })

    it("counts titles the check did not name in the rest, without offering to show them", () => {
        const row = brokenRow(["a"], { empty: 4 })
        expect(siteTitleNames(row, titleOf, true)).toMatchObject({
            names: [{ mangaId: "a", name: "Alpha Story" }],
            more: 3,
            canShowAll: false
        })
    })

    it("shows a title with no name as Untitled", () => {
        expect(siteTitleNames(brokenRow(["blank"], { empty: 1 }), titleOf, true).names).toEqual([
            { mangaId: "blank", name: "Untitled" }
        ])
    })

    it("leaves out titles no longer in the library, and says when all of them are gone", () => {
        const some = siteTitleNames(brokenRow(["gone-1", "a", "gone-2"], { empty: 3 }), titleOf, true)
        expect(some).toMatchObject({ names: [{ mangaId: "a", name: "Alpha Story" }], more: 0, allRemoved: false })

        const none = siteTitleNames(brokenRow(["gone-1", "gone-2"], { empty: 2 }), titleOf, true)
        expect(none).toEqual({ names: [], more: 0, canShowAll: false, allRemoved: true })
    })

    it("names nothing and calls nothing gone before the library has loaded", () => {
        const nothing = { names: [], more: 0, canShowAll: false, allRemoved: false }
        const unloaded = () => undefined
        expect(siteTitleNames(brokenRow(["gone-1", "gone-2"], { empty: 2 }), unloaded, false)).toEqual(nothing)
        expect(siteTitleNames(brokenRow(["a", "b", "c", "d"], { empty: 4 }), titleOf, false)).toEqual(nothing)
        expect(siteTitleNames(brokenRow(["gone-1", "gone-2"], { empty: 2 }), unloaded, true).allRemoved).toBe(true)
    })

    it("names the titles on a list that stops short, and only those", () => {
        const [short] = groupUpdateProblems({
            listTitles: [
                { mangaId: "a", sourceId: "short-site", kind: "empty" },
                { mangaId: "b", sourceId: "short-site", kind: "short" },
                { mangaId: "c", sourceId: "short-site", kind: "short" },
                { mangaId: "d", sourceId: "elsewhere", kind: "short" }
            ],
            shortLists: { "short-site": 2 }
        }).short
        expect(short).toEqual({ sourceId: "short-site", count: 2, mangaIds: ["b", "c"] })
        expect(siteTitleNames(short!, titleOf, true).names.map(title => title.name)).toEqual([
            "Beta Story",
            "Gamma Story"
        ])
    })

    it("leaves out titles that only update when the reader visits", () => {
        const groups = groupUpdateProblems({
            shortLists: { s1: 1 },
            listTitles: [
                { mangaId: "a", sourceId: "s1", kind: "short" },
                { mangaId: "b", sourceId: "s1", kind: "visit" }
            ]
        })
        expect(groups.short).toEqual([{ sourceId: "s1", count: 1, mangaIds: ["a"] }])
    })

    it("gives a stopped site no title count when the checks counted none, but still counts it as one problem", () => {
        const groups = groupUpdateProblems({}, degraded)
        expect(groups.broken).toEqual([{ sourceId: "s", count: 0, mangaIds: [], state: "degraded" }])
        expect(siteProblemCount(groups.broken[0]!)).toBe(1)
        expect(countFixProblems(groups)).toBe(1)
        expect(siteTitleNames(groups.broken[0]!, titleOf, true)).toEqual({
            names: [],
            more: 0,
            canShowAll: false,
            allRemoved: false
        })
    })

    it("names nothing and claims nothing for a site whose check named no titles", () => {
        expect(siteTitleNames(brokenRow([], { empty: 2 }), titleOf, true)).toEqual({
            names: [],
            more: 2,
            canShowAll: false,
            allRemoved: false
        })
    })
})

describe("isHostnameTitle", () => {
    it("flags a bare site name and keeps real titles", () => {
        expect(isHostnameTitle("mangadex.org")).toBe(true)
        expect(isHostnameTitle("www.example.co.uk")).toBe(true)
        expect(isHostnameTitle("Dr. Stone")).toBe(false)
        expect(isHostnameTitle("Solo Leveling")).toBe(false)
        expect(isHostnameTitle("Vol.2")).toBe(false)
    })

    it("does not take a dotted real title for a hostname", () => {
        expect(isHostnameTitle("Dr.STONE")).toBe(false)
        expect(isHostnameTitle("Dr.Slump")).toBe(false)
    })
})

describe("hasFixItWork", () => {
    it("is false only when the last check left nothing to fix", () => {
        expect(hasFixItWork(groupUpdateProblems(null))).toBe(false)
        expect(hasFixItWork(groupUpdateProblems({ errors: [], relinkTitles: [], needsVerify: [] }))).toBe(false)
    })

    it("is true for titles on a site that is not connected, even with no errors", () => {
        const status = { relinkTitles: [{ mangaId: "a", title: "A", sourceId: "gone", reason: "site-off" as const }] }
        expect(hasFixItWork(groupUpdateProblems(status))).toBe(true)
    })

    it("is true for a lost link, a retry, another error or a site asking for a visit", () => {
        const one = (status: Parameters<typeof groupUpdateProblems>[0]) => hasFixItWork(groupUpdateProblems(status))
        expect(one({ relinkTitles: [{ mangaId: "a", title: "A", sourceId: "s", reason: "no-link" }] })).toBe(true)
        expect(one({ errors: [{ mangaId: "a", title: "A", message: "Request failed", cause: "network" }] })).toBe(true)
        expect(one({ errors: [{ mangaId: "a", title: "A", message: "odd", cause: "other" }] })).toBe(true)
        expect(
            one({ needsVerify: [{ origin: "https://a.test", sourceId: "s", count: 1, openUrl: "", sampleTitle: "A" }] })
        ).toBe(true)
    })
})

describe("countFixProblems", () => {
    const groups = groupUpdateProblems({
        relinkTitles: [
            { mangaId: "a", title: "A", sourceId: "off", reason: "site-off" },
            { mangaId: "b", title: "B", sourceId: "s1", reason: "no-link" }
        ],
        errors: [{ mangaId: "c", title: "C", message: "Request failed", cause: "network" }],
        needsVerify: [{ origin: "https://v.example", sourceId: "v", count: 3, openUrl: "", sampleTitle: "V" }]
    })

    it("counts every title the page lists, a visit row by its title count", () => {
        expect(countFixProblems(groups)).toBe(6)
        expect(countFixProblems(groupUpdateProblems(null))).toBe(0)
    })

    it("leaves out the rows the user closed", () => {
        const hidden = { [fixRowKey(groups.lost[0]!)]: true, [fixVisitKey("https://v.example")]: true } as const
        expect(countFixProblems(groups, hidden)).toBe(2)
    })

    it("counts a list too long to read and each title on a list that stops short", () => {
        const more = groupUpdateProblems({
            errors: [{ mangaId: "d", title: "D", message: "Request limit of 20 exceeded", cause: "request-limit" }],
            shortLists: { s2: 4 }
        })
        expect(countFixProblems(more)).toBe(5)
        expect(countFixProblems(more, { [fixShortKey("s2")]: true })).toBe(1)
    })

    it("counts the titles behind a site that stopped listing chapters, unless its row is closed", () => {
        const broken = groupUpdateProblems(
            { emptyLists: { s3: 2 } },
            { s3: { state: "degraded", badRuns: 2, lastRunAt: 1 }, s4: { state: "broken", badRuns: 2, lastRunAt: 1 } }
        )
        expect(countFixProblems(broken)).toBe(3)
        expect(countFixProblems(broken, { [fixBrokenKey("s3")]: true })).toBe(1)
    })

    it("lists titles on a site that is off and titles that lost their link for relinking", () => {
        expect(relinkCandidates(groups).map(title => title.mangaId)).toEqual(["a", "b"])
    })
})

describe("visitNote", () => {
    const refused: CheckRun = { running: false, startedAt: 1, checked: 0 }

    it("names the browser session box only while it is there and off", () => {
        expect(visitNote(refused, false)).toContain("Tick 'Use my browser session'")
        expect(visitNote(refused, true)).toBe(
            "The site asked for a browser check again, even with your browser session. A chapter you open there is still recorded, and newer ones too if its page lists them."
        )
        expect(visitNote(refused, undefined)).toBe(
            "The site asked for a browser check again. A chapter you open there is still recorded, and newer ones too if its page lists them."
        )
    })

    it("asks only to open the site again when the box was ticked during the check", () => {
        expect(visitNote(refused, false, true)).toBe(
            "The site asked for a browser check again. Open it once more to let update checks use the one you passed."
        )
    })

    it("says nothing of the site when the check did not finish", () => {
        expect(visitNote(undefined, false)).toBe(recheckNote(undefined))
        expect(visitNote({ running: false, startedAt: 1 }, true)).toBe(recheckNote(undefined))
    })
})

describe("failed titles without a stored row", () => {
    const row = (mangaId: string, sourceId: string, cause: string) => ({
        mangaId,
        title: mangaId,
        message: "",
        sourceId,
        cause
    })
    const grouped = (status: UpdateStatusLike) => {
        const { lost, retry, tooLong, other } = groupUpdateProblems(status)
        const ids = (titles: { mangaId: string }[]) => titles.map(title => title.mangaId)
        return { lost: ids(lost), retry: ids(retry), tooLong: ids(tooLong), other: ids(other) }
    }
    const none = { lost: [], retry: [], tooLong: [], other: [] }

    it("are listed with those of their site that failed for a moment", () => {
        const errors = [row("gone", "a", "http-404"), row("busy", "a", "http-503")]
        const status = { errors, failedTitleIds: { a: ["gone", "busy", "past"] } }
        expect(grouped(status)).toEqual({ ...none, lost: ["gone"], retry: ["busy", "past"] })
    })

    it("are listed with the others when nothing of their site is retried", () => {
        const errors = [row("gone", "a", "http-404"), row("long", "b", "request-limit"), row("busy", "c", "timeout")]
        const status = { errors, failedTitleIds: { a: ["gone", "gone too"], b: ["long", "long too"], c: ["busy"] } }
        const groups = groupUpdateProblems(status)
        expect(grouped(status)).toEqual({
            ...none,
            lost: ["gone", "gone too"],
            tooLong: ["long", "long too"],
            retry: ["busy"]
        })
        expect(retryTitleIds(status, groups)).toEqual(["busy"])
    })

    it("follow the causes counted for a site that has no row at all, as 0.35.3 stored it", () => {
        const status = {
            errors: [],
            failedTitleIds: { a: ["gone"], b: ["busy"], c: ["unknown"] },
            causesBySource: { a: { "http-404": 1 }, b: { parse: 3, "http-502": 1 } }
        }
        expect(grouped(status)).toEqual({ ...none, lost: ["gone"], retry: ["busy", "unknown"] })
    })

    it("are not listed twice while they wait for their site or need a link", () => {
        const status = {
            failedTitleIds: { a: ["waits", "off"] },
            notReachedIds: { a: ["waits"] },
            relinkTitles: [{ mangaId: "off", title: "off", sourceId: "a", reason: "site-off" as const }]
        }
        expect(grouped(status)).toEqual(none)
    })
})
