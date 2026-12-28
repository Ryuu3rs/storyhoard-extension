// Two-device account sync round trip against a local or staging weeb.ltd. Never points at the live site.
//
// Needs:
//   SH_SYNC_EXT      a Chromium build made with VITE_WEEB_SITE_URL=http://localhost:<proxy port>
//                    and VITE_WEEB_SITE_ORIGIN=http://localhost:<proxy port>/*
//   SH_SYNC_TOKENS   the JSON printed by weeb.ltd's `scripts/dev-sync-stack.mts --tokens 2`
//                    (or { name, a, b }): one local test member and two of its device tokens
//   SH_SYNC_UPSTREAM weeb.ltd base (default http://localhost:3999): a local server, or a test
//                    host whose name starts with staging., dev., test., qa., sandbox. or preview.
//   SH_SYNC_PROXY_PORT the port baked into the build (default 3998)
// Skips (exit 0) when any of these is missing or the local server is not answering.
//
// The proxy between the devices and the server records every sync request and can fail a
// chosen push, so a batch failing partway is tested for real.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "./chromium.js"

const EXT = process.env.SH_SYNC_EXT
const TOKENS = process.env.SH_SYNC_TOKENS
const UPSTREAM = (process.env.SH_SYNC_UPSTREAM ?? "http://localhost:3999").replace(/\/+$/, "")
const PROXY_PORT = Number(process.env.SH_SYNC_PROXY_PORT ?? 3998)

function skip(why) {
    console.log(`sync round trip skipped: ${why}`)
    process.exit(0)
}

if (!EXT || !existsSync(join(EXT, "manifest.json"))) skip("SH_SYNC_EXT is not a built extension")
if (!TOKENS || !existsSync(TOKENS)) skip("SH_SYNC_TOKENS file missing")
const upstreamHost = new URL(UPSTREAM).hostname
const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(upstreamHost)
const isTestHost = /^(staging|dev|test|qa|sandbox|preview)[.-]/.test(upstreamHost)
if (!isLocal && !isTestHost) skip(`upstream ${upstreamHost} is neither local nor a test host`)
if (!readFileSync(join(EXT, "manifest.json"), "utf8").includes(`localhost:${PROXY_PORT}`)) {
    skip(`the build at SH_SYNC_EXT does not point at localhost:${PROXY_PORT}`)
}
const stack = JSON.parse(readFileSync(TOKENS, "utf8"))
const tokens = Array.isArray(stack.tokens)
    ? { name: stack.handle, a: stack.tokens[0]?.token, b: stack.tokens[1]?.token }
    : stack
if (!tokens.a || !tokens.b) skip("SH_SYNC_TOKENS needs two device tokens")
try {
    const res = await fetch(`${UPSTREAM}/api/sync/status`, {
        headers: { Authorization: `Bearer ${tokens.a}` },
        signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) skip(`local server answered ${res.status}`)
} catch {
    skip(`no local server at ${UPSTREAM}`)
}

// ---- proxy ----------------------------------------------------------------------------------
const seen = []
let failPlan = null
const deviceOf = auth => (auth === `Bearer ${tokens.a}` ? "A" : auth === `Bearer ${tokens.b}` ? "B" : "?")
const proxy = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)
    const path = new URL(req.url, UPSTREAM).pathname
    const entry = {
        device: deviceOf(req.headers.authorization),
        method: req.method,
        path,
        sync: req.headers["x-sh-sync"] ?? null,
        items: null,
        status: 0
    }
    if (req.method === "POST" && path === "/api/sync/v2") {
        try {
            entry.items = JSON.parse(body.toString("utf8")).items?.length ?? null
        } catch {
            entry.items = null
        }
    }
    seen.push(entry)
    if (failPlan && entry.method === "POST" && path === "/api/sync/v2" && entry.device === failPlan.device) {
        failPlan.count++
        if (failPlan.count === failPlan.failOn) {
            entry.status = 503
            res.writeHead(503, { "content-type": "application/json" }).end("{}")
            return
        }
    }
    const headers = { ...req.headers }
    delete headers.host
    delete headers["content-length"]
    const upstream = await fetch(UPSTREAM + req.url, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body
    })
    entry.status = upstream.status
    const out = Buffer.from(await upstream.arrayBuffer())
    const keep = {}
    upstream.headers.forEach((v, k) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) keep[k] = v
    })
    res.writeHead(upstream.status, keep).end(out)
})
await new Promise(ok => proxy.listen(PROXY_PORT, "127.0.0.1", ok))

// ---- devices --------------------------------------------------------------------------------
const profiles = []
async function device(name) {
    const dir = mkdtempSync(join(tmpdir(), `sh-sync-${name}-`))
    profiles.push(dir)
    const context = await chromium.launchPersistentContext(dir, {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const id = new URL(worker.url()).host
    const page = await context.newPage()
    await page.goto(`chrome-extension://${id}/app.html`)
    const send = async msg => {
        const res = await page.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(msg)})`)
        if (!res?.ok) throw new Error(`${name} ${msg.type}: ${JSON.stringify(res?.error)}`)
        return res.data
    }
    const list = async () => {
        const l = await send({ type: "library:list" })
        return Array.isArray(l) ? l : (l.items ?? l.manga ?? [])
    }
    return { name, context, send, list }
}

const results = []
function check(name, ok, detail) {
    results.push({ name, ok: !!ok })
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : " " + JSON.stringify(detail)}`)
}
const pick = r =>
    r && {
        rating: r.rating ?? null,
        notes: r.notes ?? null,
        status: r.readingStatus ?? null,
        lastRead: r.lastReadChapterNumber ?? null
    }

const A = await device("A")
const B = await device("B")
const sync = async d => {
    const p = await d.send({ type: "account:sync" })
    if (p.invalid || p.syncProblem) throw new Error(`${d.name} sync problem ${p.syncProblem ?? "invalid"}`)
    return p
}
const accountCount = async () =>
    (await (await fetch(`${UPSTREAM}/api/sync/status`, { headers: { Authorization: `Bearer ${tokens.a}` } })).json())
        .itemCount
// A device keeps only rows it can open: ones with a site address, or a Work row. Rows added on the
// site alone have neither and stay on the account.
async function placeableCount() {
    let count = 0
    let cursor = ""
    for (let i = 0; i < 50; i++) {
        const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""
        const page = await (
            await fetch(`${UPSTREAM}/api/sync/v2${q}`, {
                headers: { Authorization: `Bearer ${tokens.a}`, "X-SH-Sync": "ext/1" }
            })
        ).json()
        for (const item of page.items ?? []) {
            if (item.deleted) continue
            if (item.clientId.startsWith("weeb:work:") || (item.sourceId && item.mangaUrl)) count++
        }
        if (page.hasMore !== true || !page.nextCursor || page.nextCursor === cursor) break
        cursor = page.nextCursor
    }
    return count
}
const rows = async (d, title) => (await d.list()).filter(r => r.title === title)

let exitCode = 1
try {
    const stamp = String(Date.now())
    const title = `SH sync check ${stamp}`
    const sid = `shcheck${stamp}`
    const addOn = (d, suffix = "") =>
        d.send({
            type: "library:add",
            sourceId: "mangadex",
            sourceMangaId: `${sid}${suffix}`,
            mangaUrl: `https://mangadex.org/title/${sid}${suffix}`,
            title: `${title}${suffix ? " " + suffix : ""}`
        })

    // 0. link both devices (first sync pulls everything)
    const base = await accountCount()
    const placeable = await placeableCount()
    const linkA = await A.send({ type: "account:link", token: tokens.a })
    const linkB = await B.send({ type: "account:link", token: tokens.b })
    check("0 both devices link as the test member", linkA.name === tokens.name && linkB.name === tokens.name, {
        A: linkA.name,
        B: linkB.name
    })
    const firstA = (await A.list()).length
    const firstB = (await B.list()).length
    check("0 first sync leaves both devices with the account's titles", firstA === placeable && firstB === placeable, {
        account: base,
        placeable,
        A: firstA,
        B: firstB
    })

    // 1. add + fields on A reach B as one row
    const aId = (await addOn(A)).mangaId
    await A.send({ type: "library:rate", mangaId: aId, rating: 4 })
    await A.send({ type: "library:note", mangaId: aId, note: "first note" })
    await A.send({ type: "library:numbers", mangaId: aId, lastReadChapterNumber: 3 })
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
    await B.send({ type: "library:note", mangaId: bId, note: "" })
    await B.send({ type: "library:numbers", mangaId: bId, lastReadChapterNumber: 10 })
    await sync(B)
    await sync(A)
    let a = (await rows(A, title))[0]
    check("2 a note cleared on B is cleared on A", a && a.notes == null, pick(a))
    check("2 progress raised on B reaches A", a?.lastReadChapterNumber === 10, pick(a))

    // 3. ratchet: a stale lower value never wins; a reset on purpose does, and reading after it counts
    await A.send({ type: "library:numbers", mangaId: aId, lastReadChapterNumber: 5 })
    await sync(A)
    await sync(B)
    b = await rows(B, title)
    check("3 progress lowered on purpose on A reaches B", b[0]?.lastReadChapterNumber === 5, pick(b[0]))
    await B.send({ type: "library:numbers", mangaId: bId, lastReadChapterNumber: 12 })
    await sync(B)
    await sync(A)
    a = (await rows(A, title))[0]
    check("3 reading past the reset on B reaches A", a?.lastReadChapterNumber === 12, pick(a))

    // 4. different fields edited on both before either syncs: both survive
    await A.send({ type: "library:rate", mangaId: aId, rating: 2 })
    await B.send({ type: "library:status", mangaId: bId, status: "paused" })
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
    const posts5 = seen.slice(before5).filter(r => r.method === "POST" && r.path === "/api/sync/v2")
    check("5 a sync with nothing changed pushes nothing", posts5.length === 0, { posts: posts5.length })

    // 6. a failed push is retried on the next sync; nothing lost, nothing doubled
    await A.send({ type: "library:rate", mangaId: aId, rating: 5 })
    failPlan = { device: "A", failOn: 1, count: 0 }
    const failed = await A.send({ type: "account:sync" })
    failPlan = null
    check("6 the failed push is reported", failed.syncProblem === "failed", failed.syncProblem ?? null)
    await sync(A)
    await sync(B)
    b = await rows(B, title)
    check("6 the retried push reaches B once", b.length === 1 && b[0]?.rating === 5, pick(b[0]))

    // 7. restore: a backup's older value does not overwrite newer account data
    const tmp = await addOn(A, "x")
    await A.send({ type: "library:merge", primaryId: aId, loserIds: [tmp.mangaId] })
    const backup = (await A.send({ type: "data:backup:list" })).find(x => x.reason === "pre-merge")
    await B.send({ type: "library:rate", mangaId: bId, rating: 1 })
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
    for (const r of await rows(A, `${title} x`)) await A.send({ type: "library:remove", mangaId: r.id })

    // 7b. a title whose removal already reached the account comes back everywhere with a restore
    await sync(A)
    await sync(B)
    check("7b the title is gone from B first", (await rows(B, `${title} x`)).length === 0)
    await A.send({ type: "data:backup:restore", id: backup.id })
    for (const device of [A, B, A]) await sync(device)
    const backOn = { A: (await rows(A, `${title} x`)).length, B: (await rows(B, `${title} x`)).length }
    check("7b the restored title stays on A and reaches B", backOn.A === 1 && backOn.B === 1, backOn)
    for (const r of await rows(A, `${title} x`)) await A.send({ type: "library:remove", mangaId: r.id })

    // 8. remove and add again before a sync: one fresh row on B
    await A.send({ type: "library:remove", mangaId: aId })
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
        id: `mangadex:manga:shbulk${stamp}-${i}`,
        title: `SH bulk ${stamp} ${i}`,
        normalizedTitle: `sh bulk ${stamp} ${i}`,
        addedAt: now,
        updatedAt: now
    }))
    const emptied = Object.fromEntries(Object.entries(envelope.data).map(([k, v]) => [k, Array.isArray(v) ? [] : v]))
    await A.send({ type: "data:import", envelope: { ...envelope, data: { ...emptied, manga: bulk } } })
    const before9 = seen.length
    failPlan = { device: "A", failOn: 2, count: 0 }
    const partial = await A.send({ type: "account:sync" })
    failPlan = null
    const firstTry = seen
        .slice(before9)
        .filter(r => r.device === "A" && r.method === "POST" && r.path === "/api/sync/v2")
    const landed = (await accountCount()) - base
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
    const retry = seen.slice(before9b).filter(r => r.device === "A" && r.method === "POST" && r.path === "/api/sync/v2")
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

    // 10. header on every sync request
    const syncReqs = seen.filter(r => r.path.startsWith("/api/sync"))
    const missing = syncReqs.filter(r => r.sync !== "ext/1")
    check("10 every sync request carries X-SH-Sync: ext/1", syncReqs.length > 0 && missing.length === 0, {
        requests: syncReqs.length,
        missing: missing.map(r => `${r.method} ${r.path}`)
    })

    // 11. removals on both devices reach the other; the account ends where it started
    for (const r of await A.list())
        if (r.title.startsWith(`SH bulk ${stamp} `)) await A.send({ type: "library:remove", mangaId: r.id })
    const bRow = (await rows(B, title))[0]
    if (bRow) await B.send({ type: "library:remove", mangaId: bRow.id })
    await sync(A)
    await sync(B)
    await sync(A)
    check("11 a removal on B reaches A", (await rows(A, title)).length === 0)
    check(
        "11 removals on A reach B",
        (await B.list()).filter(r => r.title.startsWith(`SH bulk ${stamp} `)).length === 0
    )
    const end = await accountCount()
    check("11 the account is back to its starting size", end === base, { base, end })

    const bad = results.filter(r => !r.ok).length
    console.log(`\n${results.length - bad} passed, ${bad} failed`)
    exitCode = bad ? 1 : 0
} catch (error) {
    console.error(error)
} finally {
    await A.context.close()
    await B.context.close()
    proxy.close()
    for (const dir of profiles) rmSync(dir, { recursive: true, force: true })
}
process.exit(exitCode)
