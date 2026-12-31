import { describe, expect, it } from "vitest"
import type { LibraryManga, LogEntry } from "../../core/db/database"
import type { SourceLabelInfo } from "../../core/source-labels"
import type { SupportFacts } from "./facts"
import { supportLog, titleInfo } from "./support-text"

const NOW = Date.UTC(2026, 11, 27, 12)
const HOUR = 3_600_000
const SITE = "reader.example"

const title = (name: string, more: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `${more.sourceId ?? SITE}:manga:${name}`,
    title: `Title ${name}`,
    normalizedTitle: `title ${name}`,
    sourceId: SITE,
    sourceUrl: `https://${more.sourceId ?? SITE}/manga/${name}`,
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    ...more
})
const label = (id: string, position: number, more: Partial<SourceLabelInfo> = {}): SourceLabelInfo => ({
    id,
    position,
    label: `Source ${position}`,
    official: false,
    used: true,
    domains: [id],
    registered: true,
    ...more
})
const facts = (more: Partial<SupportFacts> = {}): SupportFacts => ({
    at: NOW,
    app: "0.35.4",
    browser: "Waterfox 6.5",
    system: "win",
    account: { on: false },
    gist: { on: false },
    anilist: { on: false },
    library: [],
    lastChecked: {},
    backoff: {},
    titles: {},
    sites: {},
    labels: [label(SITE, 1), label("other.example", 2)],
    sessions: [],
    access: { [SITE]: true },
    secrets: [],
    logs: [],
    latest: {},
    stored: {},
    rules: { [SITE]: { at: NOW - 40 * 24 * HOUR, added: true } },
    waits: {},
    pages: { used: {}, perSite: 24, all: 0, perDay: 48 },
    rests: {},
    ...more
})
const lineOf = (text: string, part: string) => text.split("\n").find(line => line.includes(part)) ?? ""

describe("a title whose latest number is far above its site's list", () => {
    const moon = title("moon", { latestChapterNumber: 57004, lastReadChapterNumber: 115, latestChapterId: "row" })
    const known = facts({
        library: [title("fine", { latestChapterNumber: 9, lastReadChapterNumber: 9 }), moon],
        titles: { [moon.id]: { at: NOW - HOUR, listAt: NOW - HOUR, count: 118, first: 1, last: 116 } },
        latest: {
            [moon.id]: {
                url: `https://${SITE}/comics/moon-over-town/chapter-116-57004`,
                sourceId: SITE,
                number: 57004,
                visit: true
            }
        },
        logs: [
            {
                ts: Date.UTC(2026, 11, 20, 9),
                level: "info",
                scope: "library",
                message: "latest number jumped: Title moon",
                detail: JSON.stringify({ mangaId: moon.id, was: 116, now: 57004, by: "visit" })
            }
        ]
    })

    it.each([
        ["the support log", supportLog(known)],
        ["the title's own info", titleInfo(known, moon.id)!]
    ])("is explained by %s", (_, text) => {
        expect(text).toContain('- "Title moon" (Source 1)')
        expect(text).toContain("read: 115 | latest: 57004 (from: visit, 2026-12-20)")
        expect(text).toContain("address: /comics/<name>/chapter-<3 digits>-57004")
        expect(text).toContain("list: 118 chapters, 1 to 116 (2026-12-27)")
        expect(text).toContain("last check: 2026-12-27 11:00, list read")
        expect(text).toContain("odd: latest is far above the end of the list")
        expect(text).toContain("latest number jumped: Title moon (was: 116, now: 57004, by: visit)")
        expect(text).not.toContain("Title fine")
    })

    it("says what is stored here when no check has read its list with this version", () => {
        const text = supportLog({ ...known, titles: {}, stored: { [moon.id]: { count: 116, first: 1, last: 116 } } })
        expect(text).toContain("list: 116 chapters, 1 to 116 (saved here) | last check: never")
        expect(text).toContain("odd: latest is far above the end of the list")
    })

    it.each<[string, Partial<LibraryManga>, SupportFacts["latest"][string] | undefined, string]>([
        ["typed", { latestWas: { number: 116, left: 57004 } }, undefined, "typed"],
        ["given by the account", { latestWas: { number: 116, left: 57004, given: true } }, undefined, "account"],
        [
            "left by another source",
            {},
            { url: "", sourceId: "other.example", number: 57004, visit: false },
            "earlier source"
        ],
        ["in the list once", {}, { url: "", sourceId: SITE, number: 57004, visit: false }, "earlier list or visit"],
        ["saved without a chapter", {}, undefined, "unknown"]
    ])("says that the number was %s", (_, row, chapter, from) => {
        const text = supportLog({
            ...known,
            logs: [],
            library: [{ ...moon, ...row }],
            latest: chapter ? { [moon.id]: chapter } : {}
        })
        expect(text).toContain(`latest: 57004 (from: ${from}, `)
    })
})

describe("a site that turned the first of its titles away", () => {
    const library = Array.from({ length: 64 }, (_, n) => title(`t${n}`, { latestChapterNumber: 5 }))
    const [first] = library
    const known = facts({
        library,
        titles: { [first!.id]: { at: NOW - HOUR, why: "challenge" } },
        sites: {
            [SITE]: {
                at: NOW - HOUR,
                mangaId: first!.id,
                seconds: 17,
                why: "challenge",
                steps: [
                    "answered 200 (1 s)",
                    "opened in a tab (1 s)",
                    "bot check on the page x5 (17 s)",
                    "3 links on the page (17 s)"
                ]
            }
        },
        status: {
            checked: 0,
            updated: 0,
            failed: 0,
            checkedAt: NOW - HOUR,
            needsVerify: [{ sourceId: SITE, count: 64, titleIds: { [SITE]: library.map(({ id }) => id) } }]
        },
        backoff: { [SITE]: { until: NOW + HOUR } }
    })

    it("is explained step by step, with how many were held back", () => {
        const text = supportLog(known)
        expect(text).toContain("problems: needs verify: 64")
        expect(text).toContain("- Source 1: 64 title(s) - open the site once")
        expect(text).toContain(
            "asked 2026-12-27 11:00: answered 200 (1 s), opened in a tab (1 s), bot check on the page x5 (17 s), 3 links on the page (17 s)"
        )
        expect(text).toContain(
            "gave up: the site asks to prove you are human | waited: 17 s | held back: 63 | paused until: 2026-12-27 13:00"
        )
        expect(text).toContain("titles: 64 | kind: added, rules from 2026-11-17 | access: given | browser session: off")
        expect(text).toContain("- and 63 more title(s)")
        expect(text.split("\n").length).toBeLessThan(45)
    })

    it("is told for one title too", () => {
        expect(titleInfo(known, first!.id)).toContain(
            "last check: 2026-12-27 11:00, gave up, the site asks to prove you are human"
        )
        expect(titleInfo(known, library[5]!.id)).toContain("last check: never, held back, its site is paused")
    })
})

describe("a title that was not read this time", () => {
    const moon = title("moon", { latestChapterNumber: 5 })
    const checked = { [moon.id]: { at: NOW } }
    const used = { used: { [SITE]: 24 }, perSite: 24, all: 30, perDay: 48 }

    it.each<[string, Partial<SupportFacts>, string]>([
        [
            "whose site has no page left today",
            { waits: { [moon.id]: "site" }, pages: used },
            "waits for a page, the 24 a day of its site are used up"
        ],
        [
            "on a day without pages left",
            { waits: { [moon.id]: "day" }, pages: { ...used, all: 48 } },
            "waits for a page, the 48 a day of all sites are used up"
        ],
        [
            "that others go before",
            { waits: { [moon.id]: "turn" }, pages: used },
            "waits for a page, other titles go first"
        ],
        ["for a reason nobody noted", {}, "no list read this time"]
    ])("says so: one %s", (_, more, said) => {
        const text = titleInfo(facts({ library: [moon], titles: checked, ...more }), moon.id)!
        expect(text).toContain(`last check: 2026-12-27 12:00, ${said}`)
    })

    it("is counted at its site, with the pages that are used up", () => {
        const library = Array.from({ length: 40 }, (_, n) => title(`t${n}`))
        const waits = Object.fromEntries(library.map(({ id }) => [id, "site" as const]))
        const text = supportLog(facts({ library, waits, pages: used }))
        expect(text).toContain("pages used today: 24 of 24 here, 30 of 48 in all | titles waiting for one: 40")
        expect(text).toContain("titles with something odd: 40")
        expect(text).not.toContain('"Title t1"')
    })

    it("is named when it is left alone for a day for its own bad list, and only counted for its site's", () => {
        const other = title("other")
        const text = supportLog(facts({ library: [moon, other], rests: { [moon.id]: "own", [other.id]: "site" } }))
        expect(text).toContain('"Title moon"')
        expect(text).toContain("odd: left alone for a day, its own list was bad")
        expect(text).not.toContain('"Title other"')
        expect(titleInfo(facts({ library: [other], rests: { [other.id]: "site" } }), other.id)).toContain(
            "odd: left alone for a day, the lists of its site were bad"
        )
    })
})

describe("one unreadable title of a site", () => {
    it("holds back no other, and the log says so", () => {
        const [bad, fine] = [title("bad"), title("fine")]
        const steps = ["answered 403 (0 s)"]
        const text = supportLog(
            facts({
                library: [bad, fine],
                titles: { [bad.id]: { at: NOW, why: "challenge" } },
                sites: { [SITE]: { at: NOW, mangaId: bad.id, steps, seconds: 9, why: "challenge" } },
                status: {
                    checked: 1,
                    updated: 0,
                    failed: 0,
                    checkedAt: NOW,
                    needsVerify: [{ sourceId: SITE, count: 1, titleIds: { [SITE]: [bad.id] } }]
                }
            })
        )
        expect(text).toContain("held back: 0, its other titles go on")
        expect(text).not.toContain("paused until")
    })
})

describe("the setting around it", () => {
    it("says that the automatic save to GitHub is held back", () => {
        const result = "held back, another device saved a newer copy"
        expect(supportLog(facts({ gist: { on: true, at: NOW, result } }))).toContain(
            "gist: on, last 2026-12-27 12:00, held back, another device saved a newer copy"
        )
    })

    it("is on lines of its own, under names that never change", () => {
        const text = supportLog(
            facts({
                updated: { from: "0.35.3", to: "0.35.4", at: NOW - 24 * HOUR },
                started: { at: NOW - HOUR, why: "alarm" },
                checkEvery: 360,
                nextCheck: NOW + HOUR,
                storageUsed: 0.93,
                safetyCopy: NOW - 2 * HOUR,
                account: { on: true, at: NOW - HOUR, result: "failed" },
                library: [title("a"), title("b")]
            })
        )
        expect(text.split("\n").slice(0, 9)).toEqual([
            "StoryHoard support log (format 2)",
            "made: 2026-12-27 12:00 (all times UTC)",
            "app: 0.35.4 (updated from 0.35.3, 2026-12-26 12:00)",
            "browser: Waterfox 6.5 | system: win",
            "library: 2 title(s) on 1 site(s)",
            "checks: every 360 min | last: never | next: 2026-12-27 13:00",
            "background started: 2026-12-27 11:00 (alarm)",
            "account sync: on, last 2026-12-27 11:00, failed | gist: off | AniList: off",
            "storage: 93% used, nearly full | last safety copy: 2026-12-27 10:00"
        ])
    })

    it("is there for an empty library too", () => {
        expect(supportLog(facts())).toContain("titles with something odd: 0")
    })
})

describe("a library with very much wrong in it", () => {
    const library = Array.from({ length: 300 }, (_, n) =>
        title(`t${n}`, {
            sourceId: `site-${n % 20}.example`,
            latestChapterNumber: 5000 + n,
            lastReadChapterNumber: n % 3 === 0 ? 40 : 3
        })
    )
    const text = supportLog(
        facts({
            library,
            titles: Object.fromEntries(
                library.map(({ id }, n) => [
                    id,
                    {
                        at: NOW,
                        listAt: NOW,
                        count: n % 5 ? 30 : 0,
                        ...(n % 5 ? { first: 1, last: 30 } : {}),
                        why: "timeout"
                    }
                ])
            ),
            logs: Array.from({ length: 1000 }, (_, n) => ({
                ts: NOW - n,
                level: "warn",
                scope: "sites",
                message: "paused"
            }))
        })
    )

    it("still fits about 60 lines, the worst first", () => {
        expect(text.split("\n").length).toBeLessThanOrEqual(66)
        expect(lineOf(text, '- "Title')).toContain("Title t299")
        expect(text).toContain("titles with something odd: 300")
        expect(text).toContain("- and 294 more title(s)")
        expect(text).toContain("- and 16 more site(s)")
    })
})

describe("lines that say the same", () => {
    const row = title("t1")
    const flood = (n: number, more: (at: number) => Partial<LogEntry>): LogEntry[] =>
        Array.from({ length: n }, (_, i) => ({
            ts: NOW - i * HOUR,
            level: "warn",
            scope: "cover-backfill",
            message: `no cover found for ${SITE}`,
            detail: JSON.stringify({ mangaId: row.id }),
            ...more(NOW - i * HOUR)
        }))
    const removed: LogEntry = {
        ts: NOW - 900 * HOUR,
        level: "info",
        scope: "library",
        message: "title removed: Old One",
        detail: JSON.stringify({ mangaId: row.id, by: "removed by the reader" })
    }
    const eventsOf = (text: string) => text.slice(text.indexOf("last events:")).split("\n").slice(1)

    it("are one line, the newest with how many there are, and leave room for the others", () => {
        const given = facts({ library: [row], logs: [...flood(300, () => ({})), removed] })
        for (const text of [supportLog(given), titleInfo(given, row.id)!]) {
            expect(eventsOf(text)).toEqual([
                "- 2026-12-27 12:00 warn cover-backfill: no cover found for Source 1 x300 since 2026-12-15 01:00",
                expect.stringContaining("library: title removed: Old One (by: removed by the reader)")
            ])
        }
    })

    it("are also those of a site that is paused again and again, each time until later", () => {
        const pauses = flood(300, at => ({
            scope: "sites",
            message: `paused ${SITE}`,
            detail: JSON.stringify({ why: "challenge", until: at + HOUR })
        }))
        expect(eventsOf(supportLog(facts({ library: [row], logs: [...pauses, removed] })))).toEqual([
            "- 2026-12-27 12:00 warn sites: paused Source 1 (why: challenge, until: 2026-12-27 13:00) x300 since 2026-12-15 01:00",
            expect.stringContaining("title removed: Old One")
        ])
    })

    it("stay apart when they tell how the latest number of a title went", () => {
        const jumps = [1, 2, 3, 4].map(n => ({
            ...removed,
            ts: NOW - n * HOUR,
            message: "latest number jumped: Old One",
            detail: JSON.stringify({ mangaId: row.id, was: n % 2 ? 200 : 5368, now: n % 2 ? 5368 : 200 })
        }))
        const events = eventsOf(supportLog(facts({ library: [row], logs: jumps })))
        expect(events.map(line => /now: (\d+)/.exec(line)?.[1])).toEqual(["5368", "200", "5368", "200"])
    })

    it("are not those of two titles, sites or reasons", () => {
        const logs = [
            removed,
            { ...removed, message: "title removed: Another One" },
            ...["challenge", "blocked"].map(why => ({
                ...removed,
                scope: "sites",
                message: `paused ${SITE}`,
                detail: JSON.stringify({ why, until: NOW })
            })),
            { ...removed, scope: "sites", message: "paused other.example" }
        ]
        const events = eventsOf(supportLog(facts({ library: [row], logs })))
        expect(events).toHaveLength(5)
        expect(events.join()).not.toMatch(/x\d/)
    })
})

describe("a latest number at the end of its site's list", () => {
    type List = { count: number; first: number; last: number; below?: number }
    const oddOf = (list: List, more: Partial<LibraryManga> = {}, isStored = false) => {
        const moon = title("moon", { latestChapterNumber: list.last, lastReadChapterNumber: 1, ...more })
        const known = isStored
            ? { stored: { [moon.id]: list } }
            : { titles: { [moon.id]: { at: NOW, listAt: NOW, ...list } } }
        return /odd: (.*)/.exec(titleInfo(facts({ library: [moon], ...known }), moon.id)!)?.[1]
    }
    const STRAY = "latest is far above the chapter below it"

    it.each<[string, List]>([
        ["only the newest 50", { count: 50, first: 532, last: 581, below: 580 }],
        ["the newest 50 and the first", { count: 51, first: 1, last: 258, below: 257 }],
        ["the newest 50 of a very long series and the first", { count: 51, first: 1, last: 3200, below: 3199 }],
        ["only the newest 50, read by an older version", { count: 50, first: 532, last: 581 }],
        ["the newest 50 and the first, read by an older version", { count: 51, first: 1, last: 258 }],
        ["a gap of some hundred chapters", { count: 60, first: 1, last: 700, below: 59 }]
    ])("is nothing odd with %s", (_, list) => {
        expect(oddOf(list)).toBeUndefined()
        expect(oddOf(list, {}, true)).toBeUndefined()
    })

    it.each<[string, List]>([
        ["chapters 1 to 138 and one 5368", { count: 139, first: 1, last: 5368, below: 138 }],
        ["the same, read by an older version", { count: 139, first: 1, last: 5368 }]
    ])("is odd with %s", (_, list) => {
        expect(oddOf(list)).toBe(STRAY)
        expect(oddOf(list, {}, true)).toBe(STRAY)
    })

    it("is not odd for a title that was read past the rest of the list", () => {
        const list = { count: 139, first: 1, last: 5368, below: 138 }
        expect(oddOf(list, { lastReadChapterNumber: 5367 })).toBeUndefined()
    })
})

describe("what a public text never holds", () => {
    const SECRETS = {
        host: "hidden-reader.example",
        cdn: "cdn77.pictures.example",
        siteName: "Hidden Reader",
        typedName: "my secret corner",
        token: "ghp_9f8e7d6c5b4a39281706f5e4d3c2",
        account: "user-5f0c21",
        user: "samreads",
        mail: "sam.stone@mail.example",
        folder: "sam.stone",
        note: "told by my doctor",
        tag: "hospital list",
        slug: "very-private-slug",
        query: "s3cr3tvalue"
    }
    const id = `${SECRETS.host}:manga:${SECRETS.slug}`
    const detected = `detected:${SECRETS.cdn}`
    const row = title(SECRETS.slug, {
        id,
        title: `Moon - ${SECRETS.siteName} https://${SECRETS.host}/x ${SECRETS.mail} ${SECRETS.token}`,
        sourceId: SECRETS.host,
        sourceUrl: `https://${SECRETS.host}/manga/${SECRETS.slug}/chapter-3?auth=${SECRETS.query}`,
        mangaUrl: `https://www.${SECRETS.host}/manga/${SECRETS.slug}`,
        latestChapterNumber: 900,
        lastReadChapterNumber: 900,
        lastReadChapterUrl: `https://${SECRETS.host}/u/${SECRETS.account}/${SECRETS.slug}/900#${SECRETS.query}`,
        categories: [SECRETS.tag],
        ...({ note: SECRETS.note, rating: 5 } as object)
    })
    const other = title("b", { id: `${detected}:manga:b`, sourceId: detected, latestChapterNumber: 3 })
    const messages: [string, string, unknown][] = [
        ["update-check", `failed for ${SECRETS.host}`, { mangaId: id, message: `403 from https://${SECRETS.host}/a` }],
        ["update-check", `new chapter: ${row.title}`, { sourceId: SECRETS.host, prev: 1, latest: 900 }],
        [
            "add-site",
            `chapter list route: tab ${SECRETS.cdn}`,
            { origin: `https://${SECRETS.cdn}`, by: SECRETS.account }
        ],
        ["startup", "added sources failed", `no file C:\\Users\\${SECRETS.folder}\\AppData\\x.json`],
        ["startup", `could not read C:\\Users\\${SECRETS.folder}\\AppData\\x.json`, undefined],
        ["account-sync", `${SECRETS.user} ${SECRETS.account} token=${SECRETS.token}`, { clientId: id }],
        ["sites", `paused ${detected}`, { why: "challenge", until: NOW }],
        ["library", `title moved to another address: ${row.title}`, { mangaId: id, was: 1, now: 900, by: "visit" }]
    ]
    const logs = messages.map(
        ([scope, message, detail], n): LogEntry => ({
            ts: NOW - n,
            level: "error",
            scope,
            message,
            ...(detail === undefined ? {} : { detail: typeof detail === "string" ? detail : JSON.stringify(detail) })
        })
    )
    const known = facts({
        library: [row, other],
        labels: [
            label(SECRETS.host, 1, { name: SECRETS.typedName, suggestion: SECRETS.siteName, host: SECRETS.host }),
            label(detected, 2, { domains: [`*.${SECRETS.cdn}`] })
        ],
        logs,
        titles: { [id]: { at: NOW, listAt: NOW, count: 3, first: 1, last: 3, why: "network" } },
        sites: { [SECRETS.host]: { at: NOW, mangaId: id, seconds: 1, steps: ["no answer (1 s)"], why: "network" } },
        status: {
            checked: 1,
            updated: 0,
            failed: 1,
            checkedAt: NOW,
            needsVerify: [{ sourceId: detected, count: 1, titleIds: { [detected]: [other.id] } }]
        },
        rules: { [SECRETS.host]: { at: 1, added: true } },
        sessions: [SECRETS.host],
        secrets: [SECRETS.token, SECRETS.account, SECRETS.user]
    })

    it.each([
        ["the support log", supportLog(known)],
        ["a title's info", titleInfo(known, id)!],
        ["the info on a detected title", titleInfo(known, other.id)!]
    ])("in %s", (_, text) => {
        expect(text.length).toBeGreaterThan(200)
        for (const secret of Object.values(SECRETS)) expect(text.toLowerCase()).not.toContain(secret.toLowerCase())
        expect(text).not.toMatch(/https?:|[a-z]\.example/i)
    })

    it("while the title and what happened stay readable", () => {
        const text = supportLog(known)
        expect(text).toContain('"Moon - [site] [address] [email] [hidden]"')
        expect(text).toContain("update-check: failed for Source 1")
        expect(text).toContain("sites: paused Source 2 (why: challenge, until: 2026-12-27 12:00)")
        expect(text).toContain("browser session: on")
    })
})

describe("the places a title was at before it moved", () => {
    const [GONE, SEEN] = ["gone-reader.example", "seen-reader.example"]
    const places = [`${GONE}:manga:left-behind-slug`, `detected:${SEEN}:manga:seen-slug`, "shadyscans:manga:old-slug"]
    const moved = title("moon", {
        id: places[0]!,
        title: `Moon | ${GONE}`,
        formerIds: [...places, "anilist:manga:555"],
        latestChapterNumber: 900,
        latestWas: { number: 1, left: 900 }
    })
    const lines = [
        `title moved to another address: Moon - ${SEEN}`,
        `kept ${places[0]}, listed ${places[1]} and ${places[2]}:x`,
        "left shadyscans",
        "AniList sync ended"
    ]
    const known = facts({
        library: [moved],
        logs: lines.map((message, n) => ({
            ts: NOW - n,
            level: "warn",
            scope: "library",
            message,
            detail: JSON.stringify({ mangaId: moved.id, was: places[0], now: places[1], by: places[2] })
        })),
        latest: {
            [moved.id]: { url: `https://${GONE}/manga/left-behind-slug/900`, sourceId: GONE, number: 900, visit: false }
        }
    })

    it.each([
        ["the support log", supportLog(known)],
        ["the title's info", titleInfo(known, moved.id)!]
    ])("are in no line of %s", (_, text) => {
        expect(text).toContain("Moon | [site]")
        expect(text).toContain("AniList sync ended")
        expect(text).not.toMatch(/gone-reader|seen-reader|shadyscans|slug|\.example|:manga:/i)
    })
})

describe("what the log of failed updates kept out before", () => {
    const status = (more: object) => facts({ status: { checked: 9, updated: 1, failed: 1, checkedAt: NOW, ...more } })
    const event = (message: string, detail: object = {}) => ({
        logs: [{ ts: NOW, level: "warn" as const, scope: "update-check", message, detail: JSON.stringify(detail) }]
    })

    it.each([
        "failed, Cookie: cf_clearance=SECRETA; other=SECRETB",
        "rejected Authorization: Bearer SECRETC",
        "bad token=SECRETD and session_id=SECRETE",
        "Set-Cookie: sid=SECRETF",
        "https://reader.example/x?token=SECRETG",
        "Request was redirected to a disallowed origin: https://hidden-mirror.example",
        "fetch failed for https://hidden-mirror.example/manga/x"
    ])("stays out, in the text of an event and beside it: %s", message => {
        for (const text of [supportLog(facts(event(message))), supportLog(facts(event("failed", { message })))])
            expect(text).not.toMatch(/SECRET[A-G]|hidden-mirror|reader\.example/)
    })

    it("stays out: the name of a site in every count of the last check", () => {
        const counts = { shadyscans: 4, "dark.example": 2 }
        const text = supportLog(
            status({
                skippedSources: counts,
                needsRelink: counts,
                trackingOnly: counts,
                emptyLists: counts,
                shortLists: counts,
                failuresBySource: counts,
                causesBySource: { shadyscans: { timeout: 1 } },
                needsVerify: [
                    { sourceId: "shadyscans", count: 3 },
                    { sourceId: "shadyscans", count: 1 }
                ]
            })
        )
        expect(text).toContain(
            "problems: failed: 1 | needs verify: 4 | skipped: 6 | needs relink: 6 | updates on a visit: 6 | empty list: 6 | short list: 6"
        )
        expect(text).not.toMatch(/shadyscans|dark\.example/)
    })

    // Lines of 0.35.3 name a site by its id. One whose titles and site are gone since has no label any more.
    it.each([
        ["update-check", "failed for shadyscans", "failed for Unlisted source"],
        ["update-check", "empty chapter list from shadyscans", "empty chapter list from Unlisted source"],
        ["sites", "paused shadyscans", "paused Unlisted source"],
        ["update-check", "failed for reader.example", "failed for Source 1"],
        ["library", "title added: Waiting for Spring", "title added: Waiting for Spring"]
    ])("stays out: the id of a site that is no longer there, in %s: %s", (scope, message, said) => {
        const text = supportLog(facts({ logs: [{ ts: NOW, level: "warn", scope, message }] }))
        expect(text).toContain(`warn ${scope}: ${said}`)
    })

    it("stays out of the line of a list that Resume could not read, which keeps its words", () => {
        const moon = title("moon")
        const detail = JSON.stringify({ mangaId: moon.id, error: "refused by https://hidden-mirror.example/x" })
        const message = "Resume could not read the list"
        const text = titleInfo(
            facts({ library: [moon], logs: [{ ts: NOW, level: "info", scope: "chapters", message, detail }] }),
            moon.id
        )
        expect(text).toContain(message)
        expect(text).not.toContain("hidden-mirror")
    })

    it("stays out beside an event too, whatever a detail holds", () => {
        const detail = JSON.stringify({ why: "refused by https://hidden-mirror.example/x" })
        const text = supportLog(facts({ logs: [{ ts: NOW, level: "warn", scope: "jobs", message: "failed", detail }] }))
        expect(text).toContain("failed (why: refused by [address])")
    })

    it("does not grow with the length of what is in it", () => {
        const long = "ab-1.c".repeat(20_000)
        const odd = title("long", { title: long, latestChapterNumber: 900, latestWas: { number: 1, left: 900 } })
        const text = supportLog(facts({ library: [odd], ...event(`title added: ${long}`) }))
        expect(text.length).toBeLessThan(2_000)
        expect(supportLog(facts(event("word ".repeat(9_000)))).length).toBeLessThan(2_000)
    })

    it("stays out: the site of a title that needs a new link", () => {
        const lost = title("lost", { sourceId: "shadyscans" })
        const relinkTitles = [{ mangaId: lost.id, title: lost.title, sourceId: "shadyscans", reason: "bad-link" }]
        const text = supportLog({
            ...status({ relinkTitles, needsRelink: { shadyscans: 350 } }),
            library: [lost]
        })
        expect(text).toContain("needs relink: 350")
        expect(text).toContain("odd: the link cannot be read")
        expect(text).not.toContain("shadyscans")
    })

    it("cannot be made up by a title or a message with a line break in it", () => {
        const odd = { latestChapterNumber: 900, latestWas: { number: 1, left: 900 } }
        const evil = title("evil", { title: "Evil\n- Fake Title", ...odd })
        const text = supportLog(facts({ library: [evil], ...event("line1\nline2\n- line3") }))
        expect(text).toContain('- "Evil - Fake Title" (Source 1)')
        expect(text).toContain("update-check: line1 line2 - line3")
    })

    it("gets no wrong number from a broken count or time", () => {
        const needsVerify = [{ sourceId: "a", count: Number.NaN }]
        const text = supportLog(status({ skippedSources: { a: 2, b: Number.NaN }, needsVerify, checkedAt: Number.NaN }))
        expect(text).toContain("problems: failed: 1 | skipped: 2")
        expect(text).toContain("last check of all: unknown")
        expect(text).not.toContain("NaN")
    })
})
