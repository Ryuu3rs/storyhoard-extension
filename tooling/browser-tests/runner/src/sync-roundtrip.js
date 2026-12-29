// Account sync round trip: the real extension in real Chromium, on three devices of one member, against the real server
// code of weeb.ltd on this machine or a test host. It can never run against the live site.
//
//   node sync-roundtrip.js                     everything
//   node sync-roundtrip.js WEEB-114            the scenarios whose name starts so; several names may be given
//   node sync-roundtrip.js basics              the eleven steps of a member with two devices
//   node sync-roundtrip.js --list              the names
//   node sync-roundtrip.js --without-rules ... a control run: the devices never hear that the server has rules 2. It
//                                              shows which scenarios go red without them, and always ends in an error
//
// Needs:
//   SH_SYNC_EXT      a Chromium build made with VITE_WEEB_SITE_URL=http://localhost:<proxy port>
//                    and VITE_WEEB_SITE_ORIGIN=http://localhost:<proxy port>/*
//   SH_SYNC_TOKENS   a JSON file with one test member and three of its device tokens:
//                    { handle, tokens: [{ token }, ...] } or { name, a, b, c }
//   SH_SYNC_UPSTREAM weeb.ltd base (default http://localhost:3999): a local server, or a test
//                    host whose name starts with staging., dev., test., qa., sandbox. or preview.
//   SH_SYNC_PROXY_PORT the port baked into the build (default 3998)
// Skips (exit 0) only when neither SH_SYNC_EXT nor SH_SYNC_TOKENS is set. Anything else that is missing or wrong, a
// server without sync rules 2 included, is a failure.
//
// Every title is on an invented site and goes again at the end of its scenario. The proxy between the devices and the
// server records every sync request and can fail a chosen push, drop its answer or hold it, so all of that is real.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import {
    ANCHOR,
    counts,
    HARBOR,
    idOn,
    isAllowedUpstream,
    leastAsked,
    openDevice,
    roomFor,
    seriesUrl,
    showExchange,
    startProxy,
    valuesOf
} from "./sync-lab.js"
import { scenarios } from "./sync-scenarios.js"

const BASICS = "basics"
const args = process.argv.slice(2)
const isControl = args.includes("--without-rules")
const asked = args.filter(arg => !arg.startsWith("--"))
const names = [BASICS, ...Object.keys(scenarios)]
const chosen = asked.length === 0 ? names : names.filter(name => asked.some(start => name.startsWith(start)))

if (args.includes("--list")) {
    for (const name of names) console.log(`${name}: ${scenarios[name]?.says ?? "the eleven steps"}`)
    process.exit(0)
}

const EXT = process.env.SH_SYNC_EXT
const TOKENS = process.env.SH_SYNC_TOKENS
const UPSTREAM = (process.env.SH_SYNC_UPSTREAM ?? "http://localhost:3999").replace(/\/+$/, "")
const PROXY_PORT = Number(process.env.SH_SYNC_PROXY_PORT ?? 3998)

function refuse(why) {
    console.error(`sync round trip FAILED before it began: ${why}`)
    process.exit(1)
}

if (!EXT && !TOKENS) {
    console.log("sync round trip skipped: SH_SYNC_EXT and SH_SYNC_TOKENS are not set")
    process.exit(0)
}
const unknown = asked.filter(start => !names.some(name => name.startsWith(start)))
if (unknown.length > 0) refuse(`no scenario is called ${unknown.join(", ")}`)
if (!isAllowedUpstream(UPSTREAM)) refuse(`${new URL(UPSTREAM).hostname} is neither local nor a test host`)
if (!EXT || !existsSync(join(EXT, "manifest.json"))) refuse("SH_SYNC_EXT is not a built extension")
if (!TOKENS || !existsSync(TOKENS)) refuse("SH_SYNC_TOKENS file missing")
if (!readFileSync(join(EXT, "manifest.json"), "utf8").includes(`localhost:${PROXY_PORT}`)) {
    refuse(`the build at SH_SYNC_EXT does not point at localhost:${PROXY_PORT}`)
}
// The error of a file that cannot be read quotes what is in it.
function readTokens() {
    try {
        return JSON.parse(readFileSync(TOKENS, "utf8")) ?? {}
    } catch {
        return refuse("SH_SYNC_TOKENS is not a file with JSON in it")
    }
}
const stack = readTokens()
const [a, b, c] = Array.isArray(stack.tokens) ? stack.tokens.map(({ token }) => token) : [stack.a, stack.b, stack.c]
const tokens = { name: stack.handle ?? stack.name, A: a, B: b, C: c }
if (new Set([a, b, c].filter(Boolean)).size !== 3) refuse("SH_SYNC_TOKENS needs three device tokens")

const asDevice = (device, path, init = {}) =>
    fetch(UPSTREAM + path, {
        redirect: "manual",
        signal: AbortSignal.timeout(120_000),
        ...init,
        headers: {
            Authorization: `Bearer ${tokens[device]}`,
            "X-SH-Sync": "ext/2",
            "Content-Type": "application/json"
        }
    })
for (const device of ["A", "B", "C"]) {
    await roomFor(device)
    counts(device)
    const res = await asDevice(device, "/api/sync/v2").catch(() => undefined)
    if (!res) refuse(`no server at ${UPSTREAM}`)
    if (!res.ok) refuse(`the server answered device ${device} with ${res.status}`)
    const { rules } = await res.json()
    if (rules !== 2)
        refuse(`the server at ${UPSTREAM} answers rules ${rules ?? "none"}, not 2: nothing would be proven`)
}

const direct = async (path, init) => {
    const device = leastAsked(["A", "B", "C"])
    await roomFor(device)
    counts(device)
    const res = await asDevice(device, path, init)
    if (!res.ok) throw new Error(`the server answered ${path.split("?")[0]} with ${res.status}`)
    return res.json()
}
const accountCount = async () => (await direct("/api/sync/status")).itemCount
// What the account holds and shows, by its id. Each time only what changed since the last: every removal stays in the
// list for good, so from the start it is long.
const live = new Map()
let cursor = ""
async function accountRows() {
    for (let hasMore = true; hasMore; ) {
        const page = await direct(`/api/sync/v2${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)
        for (const item of page.items) {
            if (item.deleted) live.delete(item.clientId)
            else live.set(item.clientId, item)
        }
        hasMore = page.hasMore === true && page.nextCursor !== cursor
        cursor = page.nextCursor ?? cursor
    }
    return new Map(live)
}
// A device keeps only rows it can open: ones with a site address, or a Work row. Rows added on the
// site alone have neither and stay on the account.
const isPlaceable = item => item.clientId.startsWith("weeb:work:") || (item.sourceId && item.mangaUrl)

const deviceOf = auth => ["A", "B", "C"].find(name => auth === `Bearer ${tokens[name]}`)
const proxy = await startProxy({ upstream: UPSTREAM, port: PROXY_PORT, deviceOf, stripRules: isControl })
const { seen, plans, online } = proxy

const results = []
let part = BASICS
function check(name, ok, detail) {
    results.push({ part, name, ok: !!ok })
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " " + JSON.stringify(detail)}`)
}
const pick = r =>
    r && {
        rating: r.rating ?? null,
        notes: r.notes ?? null,
        status: r.readingStatus ?? null,
        lastRead: r.lastReadChapterNumber ?? null
    }

// ---- syncing --------------------------------------------------------------------------------
async function whileOnline(d, run, plan) {
    await roomFor(d.name)
    online.add(d.name)
    if (plan) plans.set(d.name, plan)
    try {
        return await run()
    } finally {
        online.delete(d.name)
        plans.delete(d.name)
    }
}
const trySync = (d, plan) => whileOnline(d, () => d.act({ type: "account:sync" }), plan)
async function syncOne(d, plan) {
    const p = await trySync(d, plan)
    if (p.invalid || p.syncProblem) throw new Error(`${d.name} sync problem ${p.syncProblem ?? "invalid"}`)
    return p
}
async function sync(...devices) {
    for (const d of devices) await syncOne(d)
}
async function mustFail(d, plan) {
    const p = await trySync(d, plan)
    if (p.syncProblem !== "failed") throw new Error(`${d.name} had nothing to push, so nothing was lost`)
}
const linkedAt = []
async function signIn(d) {
    linkedAt.push({ device: d.name, from: seen.length })
    return whileOnline(d, () => d.act({ type: "account:link", token: tokens[d.name] }))
}
const signOut = d => d.act({ type: "account:unlink" })
const pushesSince = (from, device) =>
    seen.slice(from).filter(r => r.method === "POST" && r.path === "/api/sync/v2" && (!device || r.device === device))

// ---- the eleven steps -----------------------------------------------------------------------
async function basics({ A, B, C, base, linked, first }) {
    const failNext = (d, failOn) => trySync(d, { failOn })
    const rows = async (d, title) => (await d.list()).filter(r => r.title === title)
    const stamp = String(Date.now())
    const title = `SH sync check ${stamp}`
    const sid = `shcheck${stamp}`
    const addOn = (d, suffix = "") =>
        d.act({
            type: "library:add",
            sourceId: HARBOR,
            sourceMangaId: `${sid}${suffix}`,
            mangaUrl: seriesUrl(HARBOR, `${sid}${suffix}`),
            title: `${title}${suffix ? " " + suffix : ""}`
        })

    // 0. link the devices (first sync pulls everything)
    check(
        "0 every device links as the test member",
        Object.values(linked).every(name => name === tokens.name)
    )
    check(
        "0 first sync leaves every device with the account's titles",
        Object.values(first).every(count => count === base.placeable),
        { account: base.count, placeable: base.placeable, ...first }
    )

    // 1. add + fields on A reach B as one row
    const aId = (await addOn(A)).mangaId
    await A.act({ type: "library:rate", mangaId: aId, rating: 4 })
    await A.act({ type: "library:note", mangaId: aId, note: "first note" })
    await A.act({ type: "library:numbers", mangaId: aId, lastReadChapterNumber: 3 })
    await sync(A)
    await sync(B)
    let b = await rows(B, title)
    check("1 a title added on A reaches B as one row", b.length === 1, b.length)
    const bId = b[0]?.id
    check(
        "1 rating, note and progress reach B",
        b[0]?.rating === 4 && b[0]?.notes === "first note" && b[0]?.lastReadChapterNumber === 3,
        pick(b[0])
    )

    // 2. a clear and progress made on B reach A
    await B.act({ type: "library:note", mangaId: bId, note: "" })
    await B.act({ type: "library:numbers", mangaId: bId, lastReadChapterNumber: 10 })
    await sync(B)
    await sync(A)
    let a = (await rows(A, title))[0]
    check("2 a note cleared on B is cleared on A", a && a.notes == null, pick(a))
    check("2 progress raised on B reaches A", a?.lastReadChapterNumber === 10, pick(a))

    // 3. ratchet: a stale lower value never wins; a reset on purpose does, and reading after it counts
    await A.act({ type: "library:numbers", mangaId: aId, lastReadChapterNumber: 5 })
    await sync(A)
    await sync(B)
    b = await rows(B, title)
    check("3 progress lowered on purpose on A reaches B", b[0]?.lastReadChapterNumber === 5, pick(b[0]))
    await B.act({ type: "library:numbers", mangaId: bId, lastReadChapterNumber: 12 })
    await sync(B)
    await sync(A)
    a = (await rows(A, title))[0]
    check("3 reading past the reset on B reaches A", a?.lastReadChapterNumber === 12, pick(a))

    // 4. different fields edited on both before either syncs: both survive
    await A.act({ type: "library:rate", mangaId: aId, rating: 2 })
    await B.act({ type: "library:status", mangaId: bId, status: "paused" })
    await sync(A)
    await sync(B)
    await sync(A)
    a = (await rows(A, title))[0]
    b = await rows(B, title)
    check("4 both edits are on A", a?.rating === 2 && a?.readingStatus === "paused", pick(a))
    check("4 both edits are on B", b[0]?.rating === 2 && b[0]?.readingStatus === "paused", pick(b[0]))

    // 5. a quiet resync sends nothing
    const before5 = seen.length
    await sync(A)
    await sync(B)
    const posts5 = pushesSince(before5)
    check("5 a sync with nothing changed pushes nothing", posts5.length === 0, { posts: posts5.length })

    // 6. a failed push is retried on the next sync; nothing lost, nothing doubled
    await A.act({ type: "library:rate", mangaId: aId, rating: 5 })
    const failed = await failNext(A, 1)
    check("6 the failed push is reported", failed.syncProblem === "failed", failed.syncProblem ?? null)
    await sync(A)
    await sync(B)
    b = await rows(B, title)
    check("6 the retried push reaches B once", b.length === 1 && b[0]?.rating === 5, pick(b[0]))

    // 7. restore: a backup's older value does not overwrite newer account data
    const tmp = await addOn(A, "x")
    await A.act({ type: "library:merge", primaryId: aId, loserIds: [tmp.mangaId] })
    const backup = (await A.send({ type: "data:backup:list" })).find(x => x.reason === "pre-merge")
    await B.act({ type: "library:rate", mangaId: bId, rating: 1 })
    await sync(B)
    await sync(A)
    a = (await rows(A, title))[0]
    check("7 A has B's newer rating before the restore", a?.rating === 1, pick(a))
    await A.send({ type: "data:backup:restore", id: backup.id })
    const restored = (await rows(A, title))[0]
    await sync(A)
    await sync(B)
    a = (await rows(A, title))[0]
    b = await rows(B, title)
    check("7 after the restore A ends on the newer account value", a?.rating === 1, {
        restored: pick(restored),
        after: pick(a)
    })
    check("7 B keeps the newer value", b[0]?.rating === 1, pick(b[0]))
    for (const r of await rows(A, `${title} x`)) await A.act({ type: "library:remove", mangaId: r.id })

    // 7b. a title whose removal already reached the account comes back everywhere with a restore
    await sync(A)
    await sync(B)
    check("7b the title is gone from B first", (await rows(B, `${title} x`)).length === 0)
    await A.send({ type: "data:backup:restore", id: backup.id })
    await sync(A, B, A)
    const backOn = { A: (await rows(A, `${title} x`)).length, B: (await rows(B, `${title} x`)).length }
    check("7b the restored title stays on A and reaches B", backOn.A === 1 && backOn.B === 1, backOn)
    for (const r of await rows(A, `${title} x`)) await A.act({ type: "library:remove", mangaId: r.id })

    // 8. remove and add again before a sync: one fresh row on B
    await A.act({ type: "library:remove", mangaId: aId })
    await addOn(A)
    await sync(A)
    await sync(B)
    b = await rows(B, title)
    check(
        "8 a title removed and added again arrives as one fresh row",
        b.length === 1 && b[0]?.rating == null && b[0]?.lastReadChapterNumber == null,
        {
            count: b.length,
            ...pick(b[0])
        }
    )

    // 9. a push batch failing partway (B4): what landed stays landed, only the rest is resent
    const envelope = await A.send({ type: "data:export" })
    const template = (await rows(A, title))[0]
    const now = Date.now()
    const bulk = Array.from({ length: 450 }, (_, i) => ({
        ...template,
        id: idOn(HARBOR, `shbulk${stamp}-${i}`),
        title: `SH bulk ${stamp} ${i}`,
        normalizedTitle: `sh bulk ${stamp} ${i}`,
        addedAt: now,
        updatedAt: now
    }))
    const emptied = Object.fromEntries(Object.entries(envelope.data).map(([k, v]) => [k, Array.isArray(v) ? [] : v]))
    await A.send({ type: "data:import", envelope: { ...envelope, data: { ...emptied, manga: bulk } } })
    const before9 = seen.length
    const partial = await failNext(A, 2)
    const firstTry = pushesSince(before9, "A")
    const landed = (await accountCount()) - base.count
    check(
        "9 the push went out in more than one batch and the second failed",
        firstTry.length >= 2 && firstTry[1]?.status === 503 && partial.syncProblem === "failed",
        {
            batches: firstTry.map(r => ({ items: r.items, status: r.status }))
        }
    )
    check("9 the first batch stayed on the account", landed >= firstTry[0]?.items - 1, {
        landed,
        firstBatch: firstTry[0]?.items
    })
    const before9b = seen.length
    await sync(A)
    const retry = pushesSince(before9b, "A")
    const resent = retry.reduce((n, r) => n + (r.items ?? 0), 0)
    const firstTotal = firstTry.reduce((n, r) => n + (r.items ?? 0), 0)
    check(
        "9 the retry sends only what had not landed",
        resent > 0 && resent <= firstTotal - (firstTry[0]?.items ?? 0),
        { resent, firstTotal }
    )
    await sync(B)
    const bBulk = (await B.list()).filter(r => r.title.startsWith(`SH bulk ${stamp} `))
    const bulkTitles = new Set(bBulk.map(r => r.title))
    check("9 B has every bulk title once", bBulk.length === 450 && bulkTitles.size === 450, {
        rows: bBulk.length,
        distinct: bulkTitles.size
    })

    // 10. what every request asks for: see `asksForRules`, which looks at the whole run

    // 11. removals on both devices reach the other; the account ends where it started
    for (const r of await A.list())
        if (r.title.startsWith(`SH bulk ${stamp} `)) await A.act({ type: "library:remove", mangaId: r.id })
    const bRow = (await rows(B, title))[0]
    if (bRow) await B.act({ type: "library:remove", mangaId: bRow.id })
    await sync(A)
    await sync(B)
    await sync(A)
    check("11 a removal on B reaches A", (await rows(A, title)).length === 0)
    check(
        "11 removals on A reach B",
        (await B.list()).filter(r => r.title.startsWith(`SH bulk ${stamp} `)).length === 0
    )
    const end = await accountCount()
    check("11 the account is back to its starting size", end === base.count, { base: base.count, end })
    await sync(C)
}

// 10. A device asks with ext/1 until the account says that it has rules 2, and from then on with ext/2 (contract, "How a
// client asks for it"). Requests that carry no titles keep ext/1. Every answer with titles says rules 2.
function asksForRules() {
    const all = seen.filter(r => r.path.startsWith("/api/sync"))
    const withTitles = all.filter(r => r.path === "/api/sync/v2")
    const silent = withTitles.filter(r => r.answer && r.answer.rules !== 2)
    const answered = withTitles.filter(r => r.answer)
    check("10 every answer of the server carries rules 2", answered.length > 0 && silent.length === 0, {
        answers: answered.length,
        without: silent.length
    })
    const others = all.filter(r => r.path !== "/api/sync/v2" && r.sync !== "ext/1")
    check("10 requests without titles carry ext/1", others.length === 0, others.length)
    for (const { device, from } of linkedAt) {
        const next = linkedAt.find(l => l.device === device && l.from > from)?.from
        const [hears, ...rest] = seen
            .slice(from, next)
            .filter(r => r.device === device && r.path === "/api/sync/v2")
            .map(r => r.sync)
        const others = rest.filter(asked => asked !== "ext/2").length
        const isRight = hears === "ext/1" && rest.length > 0 && others === 0
        if (!isRight || next === undefined || others > 0)
            check(`10 ${device} asks with ext/1 once and with ext/2 from then on`, isRight, {
                first: hears,
                after: rest.length,
                others
            })
    }
}

// The times and the reason go out with what the reader does, and the account gives them back.
async function sendsTimes({ A, B, C, slug }) {
    const x = slug("tide")
    const X = idOn(HARBOR, x)
    await A.act({ type: "library:add-series", url: seriesUrl(HARBOR, x) })
    await sync(A, B, C)
    const from = seen.length
    const sentOf = () =>
        pushesSince(from, "A")
            .flatMap(r => r.sent)
            .filter(item => item.clientId === X)
    // A browser's clock is a millisecond or so off this one. The acts are far enough apart to tell them from each other
    // and from the sync.
    const isWithin = (time, [start, end]) => Number.isInteger(time) && time >= start - 10 && time <= end + 10
    const timed = async message => {
        await pause(100)
        const start = Date.now()
        await A.act(message)
        return [start, Date.now()]
    }
    const rated = await timed({ type: "library:rate", mangaId: X, rating: 4 })
    const noted = await timed({ type: "library:note", mangaId: X, note: "mine" })
    await pause(100)
    await sync(A)
    const [row] = sentOf()
    check(
        "rules a rating and a note go out with the times they were given at",
        row && isWithin(row.at?.rating, rated) && isWithin(row.at?.notes, noted),
        { rated, noted, at: row?.at }
    )
    const held = (await accountRows()).get(X)
    check(
        "rules the account gives those times back",
        !!row?.at && held?.at?.rating === row.at.rating && held?.at?.notes === row.at.notes,
        held?.at
    )
    const removed = await timed({ type: "library:remove", mangaId: X })
    await pause(100)
    await sync(A)
    const gone = sentOf().find(item => item.deleted)
    check(
        "rules a removal goes out with when and why",
        gone?.removed?.why === "reader" && isWithin(gone.removed.at, removed),
        { at: removed, removed: gone?.removed }
    )
}

// ---- the scenarios --------------------------------------------------------------------------
const places = async devices => [
    ...(await Promise.all(devices.map(async d => [d.name, new Map((await d.list()).map(r => [r.id, r]))]))),
    ["account", new Map([...(await accountRows())].filter(([, item]) => isPlaceable(item)))]
]
// Letters only: digits in the address of a series can stand for a chapter or a changing hash.
const SYLLABLES = [..."bdfghklmnprstvz"].flatMap(x => [..."aeiou"].map(y => x + y))
const inLetters = n =>
    (n < SYLLABLES.length ? "" : inLetters(Math.floor(n / SYLLABLES.length))) + SYLLABLES[n % SYLLABLES.length]
let made = Date.now()

// The account loses its titles without a word to any device: for what a run that was stopped left behind.
async function takeOffAccount(ids) {
    const at = Date.now()
    const items = ids.map(clientId => ({
        clientId,
        title: clientId,
        normalizedTitle: clientId,
        deleted: true,
        clientUpdatedAt: at,
        removed: { at, why: "reader", seenJoined: at }
    }))
    if (items.length > 0) await direct("/api/sync/v2", { method: "POST", body: JSON.stringify({ items }) })
}
const isInvented = id => id.startsWith(`${HARBOR}:`) || id.startsWith(`${ANCHOR}:`) || /^anilist:manga:9\d{8}$/.test(id)

async function cleanUp({ devices, base }) {
    const isOurs = id => !base.ids.has(id)
    for (let tries = 0; tries < 3; tries++) {
        for (const d of devices)
            for (const row of await d.list())
                if (isOurs(row.id)) await d.act({ type: "library:remove", mangaId: row.id })
        await sync(...devices)
        if ((await places(devices)).every(([, titles]) => ![...titles.keys()].some(isOurs))) return
    }
    await takeOffAccount([...(await accountRows()).keys()].filter(isOurs))
    throw new Error("a scenario's titles would not go with a removal on every device")
}

// Which page a device reads a title from is its own: a pull never moves it (mergeSyncedManga's caller says why), and the
// latest chapter is counted on that page. Where a site has to be the same, the scenario says so in what it wants.
function sharedValues(titles, ended) {
    const isOnePage = id => new Set(ended.map(([, all]) => all[id]?.mangaUrl)).size === 1
    return Object.fromEntries(
        Object.entries(titles).map(([id, { sourceId: _site, mangaUrl: _page, latest, ...values }]) => [
            id,
            isOnePage(id) ? { ...values, latest } : values
        ])
    )
}

async function playScenario(lab, name) {
    const { says, orders, play } = scenarios[name]
    const { devices, base } = lab
    console.log(`\n${name}: ${says}`)
    for (const order of orders) {
        const label = `${name} [${Object.values(order).join(", ")}]`
        const code = inLetters(++made)
        const from = seen.length
        const settle = async letters => {
            const inTurn = [...letters].map(letter => lab[letter])
            await sync(...inTurn)
            await sync(...inTurn, ...inTurn)
        }
        const redBefore = results.filter(r => !r.ok).length
        try {
            const wanted = await play(
                {
                    ...lab,
                    sync,
                    settle,
                    signIn,
                    signOut,
                    slug: word => `${word}-${code}`,
                    anilistId: 900_000_000 + (made % 90_000_000),
                    during: (d, run) => syncOne(d, { during: run }),
                    losesAnswer: d => mustFail(d, { lost: true }),
                    pushFails: d => mustFail(d, { failOn: 1 })
                },
                order
            )
            await settle(order.syncs)
            const ended = (await places(devices)).map(([place, titles]) => [
                place,
                Object.fromEntries([...titles].filter(([id]) => !base.ids.has(id)).map(([id, r]) => [id, valuesOf(r)]))
            ])
            const ids = Object.keys(wanted).sort().join()
            const isRight = ([place, titles]) =>
                Object.keys(titles).sort().join() === ids &&
                Object.entries(wanted).every(([id, { on, ...values }]) =>
                    Object.entries({ ...values, ...on?.[place] }).every(
                        ([field, value]) => JSON.stringify(titles[id][field]) === JSON.stringify(value)
                    )
                )
            const allRight = ended.every(isRight)
            const shown = allRight ? wanted : { wanted, ended: Object.fromEntries(ended) }
            check(`${label} ends right in all four places`, allRight, shown)
            const texts = ended.map(([, titles]) => JSON.stringify(Object.entries(sharedValues(titles, ended)).sort()))
            const isSame = new Set(texts).size === 1
            check(`${label} what the reader set is the same in all four places`, isSame, isSame ? undefined : texts)
            const quiet = seen.length
            await sync(...devices)
            const again = pushesSince(quiet)
            check(
                `${label} and then nothing more is sent`,
                again.length === 0,
                again.length === 0 ? undefined : again.map(r => ({ device: r.device, items: r.sent }))
            )
        } catch (error) {
            check(`${label} runs to its end`, false, String(error))
        }
        if (results.filter(r => !r.ok).length > redBefore) showExchange(seen.slice(from))
        await cleanUp(lab)
    }
}

// ---- the run --------------------------------------------------------------------------------
let exitCode = 1
const devices = []
try {
    const began = Date.now()
    await takeOffAccount([...(await accountRows()).keys()].filter(isInvented))
    const start = await accountRows()
    const base = {
        ids: new Set(start.keys()),
        count: await accountCount(),
        placeable: [...start.values()].filter(isPlaceable).length
    }
    for (const name of ["A", "B", "C"]) {
        const d = await openDevice(name, EXT)
        devices.push(d)
        for (const site of [HARBOR, ANCHOR]) await d.addSite(site)
        // The visits that added the sites were read as chapters. The account never hears of them.
        for (const row of await d.list()) await d.act({ type: "library:remove", mangaId: row.id })
    }
    const [A, B, C] = devices
    const linked = {}
    const first = {}
    for (const d of devices) {
        linked[d.name] = (await signIn(d)).name
        first[d.name] = (await d.list()).length
    }
    const lab = { A, B, C, devices, base }
    for (const name of chosen) {
        part = name
        const at = Date.now()
        if (name === BASICS) {
            await basics({ ...lab, linked, first })
            await sendsTimes({ ...lab, slug: word => `${word}-${inLetters(++made)}` })
            await cleanUp(lab)
        } else await playScenario(lab, name)
        console.log(`(${name} took ${Math.round((Date.now() - at) / 1000)} s)`)
    }
    part = "rules"
    asksForRules()
    const left = await accountCount()
    check("the account is as it was before the run", left === base.count, { before: base.count, after: left })

    const bad = results.filter(r => !r.ok)
    console.log("\nper scenario:")
    for (const name of [...chosen, "rules"]) {
        const of = results.filter(r => r.part === name)
        const red = of.filter(r => !r.ok).length
        console.log(`  ${red ? "RED  " : "green"} ${name}: ${of.length - red} passed, ${red} failed`)
    }
    console.log(
        `\n${results.length - bad.length} passed, ${bad.length} failed in ${Math.round((Date.now() - began) / 1000)} s`
    )
    exitCode = bad.length > 0 ? 1 : 0
    if (isControl) {
        console.log("CONTROL RUN without rules 2: red is what it should show, and it never counts as a pass")
        exitCode = 2
    }
} catch (error) {
    console.error(error)
} finally {
    for (const d of devices) await d.close().catch(() => undefined)
    proxy.close()
}
process.exit(exitCode)
