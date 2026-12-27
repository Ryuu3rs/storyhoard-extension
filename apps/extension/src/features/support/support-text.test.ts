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

describe("the setting around it", () => {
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
