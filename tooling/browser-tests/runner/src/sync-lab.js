import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { chromium } from "./chromium.js"

// What the sync round trip runs on: a recording proxy in front of a local or staging weeb.ltd, real browsers with the
// extension as the devices of one member, and two reader sites that exist only inside those browsers.

export const HARBOR = "harbor-demo.example"
export const ANCHOR = "anchor-demo.example"
const SITES = [HARBOR, ANCHOR]
const V2 = "/api/sync/v2"
const ACT_GAP_MS = 25
const LISTED = 5

export const seriesUrl = (site, slug) => `https://${site}/manga/${slug}/`
export const chapterUrl = (site, slug, n) => `https://${site}/manga/${slug}/chapter-${n}`
export const idOn = (site, slug) => `${site}:manga:${slug}`

// ---- the server ------------------------------------------------------------------------------

export function isAllowedUpstream(address) {
    const host = new URL(address).hostname
    return ["localhost", "127.0.0.1", "[::1]"].includes(host) || /^(staging|dev|test|qa|sandbox|preview)[.-]/.test(host)
}

// The server takes 240 requests a minute from one token and answers those above with 401, as if the token were dead. So
// each token waits for its turn, also after a run that ended just now.
const MINUTE = 60_000
const BUDGET = 220
const ASKS = join(tmpdir(), "sh-sync-asks.json")
const asksOf = new Map(existsSync(ASKS) ? JSON.parse(readFileSync(ASKS, "utf8")) : [])
process.on("exit", () => writeFileSync(ASKS, JSON.stringify([...asksOf])))
const recent = device => {
    const all = (asksOf.get(device) ?? []).filter(at => at > Date.now() - MINUTE)
    asksOf.set(device, all)
    return all
}
export const counts = device => recent(device).push(Date.now())
export const leastAsked = devices => [...devices].sort((a, b) => recent(a).length - recent(b).length)[0]
export async function roomFor(device) {
    while (recent(device).length > BUDGET) await pause(500)
}

const withoutRules = body => {
    const { rules: _rules, ...rest } = JSON.parse(body.toString("utf8"))
    return Buffer.from(JSON.stringify(rest))
}
const parsed = body => {
    try {
        return JSON.parse(body.toString("utf8"))
    } catch {
        return null
    }
}

// A device reaches the server only while the test syncs it, so its own timer never decides an order.
// Nothing but sync goes on: for a cover or for Discover the server would ask other sites about the invented titles.
// `plans` holds what happens to a device's next push: `failOn` refuses the n-th one before the server sees it, `lost`
// hands it on and drops the answer, `during` runs while it is on its way.
export async function startProxy({ upstream, port, deviceOf, stripRules }) {
    const seen = []
    const online = new Set()
    const plans = new Map()
    const server = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = Buffer.concat(chunks)
        const path = new URL(req.url, upstream).pathname
        const device = deviceOf(req.headers.authorization)
        const isSync = path.startsWith("/api/sync")
        const isPush = req.method === "POST" && path === V2
        const answer = (status, content = "{}") =>
            res.writeHead(status, { "content-type": "application/json" }).end(content)
        if (!isSync) return answer(404)
        if (device && !online.has(device)) return answer(503)
        const entry = {
            device,
            method: req.method,
            path,
            sync: req.headers["x-sh-sync"] ?? null,
            sent: isPush ? (parsed(body)?.items ?? []) : null,
            items: null,
            status: 0,
            answer: null
        }
        if (isPush) entry.items = entry.sent.length
        seen.push(entry)
        const plan = isPush ? plans.get(device) : undefined
        if (plan) plan.count = (plan.count ?? 0) + 1
        if (plan?.failOn === plan?.count && plan) {
            entry.status = 503
            return answer(503)
        }
        counts(device)
        try {
            if (plan?.during && plan.count === 1) await plan.during()
            const headers = { ...req.headers }
            delete headers.host
            delete headers["content-length"]
            const real = await fetch(upstream + req.url, {
                method: req.method,
                headers,
                redirect: "manual",
                body: ["GET", "HEAD"].includes(req.method) ? undefined : body
            })
            entry.status = real.status
            let out = Buffer.from(await real.arrayBuffer())
            if (path === V2 && real.ok) {
                entry.answer = parsed(out)
                if (stripRules) out = withoutRules(out)
            }
            if (plan?.lost && plan.count === 1) {
                entry.lost = true
                return answer(504)
            }
            const keep = {}
            real.headers.forEach((v, k) => {
                if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) keep[k] = v
            })
            res.writeHead(real.status, keep).end(out)
        } catch (error) {
            entry.problem = String(error)
            answer(502)
        }
    })
    await new Promise((ok, no) => server.once("error", no).listen(port, "localhost", ok))
    return { seen, online, plans, close: () => server.close() }
}

// ---- the sites -------------------------------------------------------------------------------

const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
// "sync-12-old-tide" is the series "Sync 12 Old Tide".
export const nameOf = slug => slug.replace(/(^|-)([a-z0-9])/g, (_, dash, c) => (dash ? " " : "") + c.toUpperCase())

const page = (title, body) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`
const seriesPage = (slug, latest) => {
    const rows = Array.from({ length: latest }, (_, i) => latest - i)
        .map(n => `<li><a href="/manga/${slug}/chapter-${n}">Chapter ${n}</a></li>`)
        .join("")
    const name = nameOf(slug)
    return page(name, `<h1>${name}</h1><ul class="chapters">${rows}</ul>`)
}
const chapterPage = (slug, n) => {
    const name = nameOf(slug)
    const step = (to, rel) => `<a href="/manga/${slug}/chapter-${to}" rel="${rel}">${rel}</a>`
    const image = i =>
        `<img class="wp-manga-chapter-img" width="800" height="1200" src="/img/${i}.png" alt="page ${i}">`
    return page(
        `${name} - Chapter ${n}`,
        `<h1>${name}</h1><h2>Chapter ${n}</h2><nav>${step(Math.max(1, n - 1), "prev")}${step(n + 1, "next")}</nav>
        <div class="reading-content" id="readerarea">${[1, 2, 3].map(image).join("")}</div>`
    )
}

const latestOf = new Map()
// The site brings out chapters up to `latest`.
export const publishes = (slug, latest) => latestOf.set(slug, latest)

async function serveSites(context) {
    await context.route(/^https?:\/\/(?!localhost[:/])/, async route => {
        const { hostname, pathname } = new URL(route.request().url())
        const html = body => route.fulfill({ status: 200, contentType: "text/html", body })
        const [, slug, chapter] = /^\/manga\/([a-z0-9-]+?)(?:\/chapter-(\d+))?\/?$/.exec(pathname) ?? []
        const reply = !SITES.includes(hostname)
            ? route.fulfill({ status: 404, body: "" })
            : pathname.startsWith("/img/")
              ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
              : chapter
                ? html(chapterPage(slug, Number(chapter)))
                : slug
                  ? html(seriesPage(slug, latestOf.get(slug) ?? LISTED))
                  : route.fulfill({ status: 404, body: "" })
        await reply.catch(() => undefined)
    })
}

// ---- the devices -----------------------------------------------------------------------------

async function until(what, ask, limitMs = 20_000) {
    const end = Date.now() + limitMs
    for (;;) {
        const got = await ask()
        if (got) return got
        if (Date.now() > end) throw new Error(`waited ${limitMs} ms for ${what}`)
        await pause(100)
    }
}

// The reader's permission window cannot be answered in a headless browser, so the sites' access is in the manifest of
// this device's own copy of the build.
function ownBuild(build, directory) {
    cpSync(build, directory, { recursive: true, filter: source => basename(source) !== "_metadata" })
    const file = join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(file, "utf8"))
    const access = SITES.flatMap(host => [`https://${host}/*`, `https://www.${host}/*`])
    manifest.host_permissions = [...(manifest.host_permissions ?? []), ...access]
    writeFileSync(file, JSON.stringify(manifest))
}

export async function openDevice(name, build) {
    const own = mkdtempSync(join(tmpdir(), `sh-sync-${name}-`))
    const extension = join(own, "extension")
    ownBuild(build, extension)
    // No name but localhost resolves, so nothing but the proxy can be reached, whatever the build asks for.
    const context = await chromium.launchPersistentContext(join(own, "profile"), {
        channel: "chromium",
        headless: true,
        args: [
            `--disable-extensions-except=${extension}`,
            `--load-extension=${extension}`,
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"
        ]
    })
    await serveSites(context)
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const app = await context.newPage()
    await app.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`)

    const send = async message => {
        const res = await app.evaluate(m => chrome.runtime.sendMessage(m), message)
        if (!res?.ok) throw new Error(`${name} ${message.type}: ${JSON.stringify(res?.error)}`)
        return res.data
    }
    // Something the reader does. Two of them are never in the same moment.
    const act = async message => {
        await pause(ACT_GAP_MS)
        return send(message)
    }
    // As a reader who checks by hand: a check that begins by itself would change titles in the middle of a scenario.
    await send({ type: "settings:update", settings: { updateIntervalMinutes: 0 } })
    const list = async () => {
        const l = await send({ type: "library:list" })
        return Array.isArray(l) ? l : (l.items ?? l.manga ?? [])
    }
    const row = async id => (await list()).find(r => r.id === id)

    const open = async url => {
        const tab = await context.newPage()
        await tab.goto(url, { waitUntil: "load" })
        return tab
    }
    // As the toolbar popup does it, on a chapter page of the site.
    const addSite = async site => {
        const url = chapterUrl(site, "first-visit", 3)
        const tab = await open(url)
        const tabId = await app.evaluate(async u => (await chrome.tabs.query({ url: u }))[0]?.id, url)
        const added = await send({ type: "source:add-from-tab", url, tabId })
        if (!added.ok) throw new Error(`${name} could not add ${site}: ${added.message}`)
        await tab.close()
        if (added.id !== site) throw new Error(`${name} has ${site} as ${added.id}`)
    }
    // Opens the chapter as a reader would; the extension notes it by itself.
    const reads = async (id, site, slug, n) => {
        await pause(ACT_GAP_MS)
        const tab = await open(chapterUrl(site, slug, n))
        await until(`${name} to note chapter ${n} of ${id}`, async () => (await row(id))?.lastReadChapterNumber === n)
        await tab.close()
    }
    const checks = async (id, latest) => {
        const { started } = await act({ type: "updates:check", mangaIds: [id] })
        if (!started) throw new Error(`${name} is still at another check`)
        await until(`${name} to find chapter ${latest}`, async () => (await row(id))?.latestChapterNumber === latest)
        const isRunning = () =>
            app.evaluate(async () => (await chrome.storage.local.get("updateProgress")).updateProgress)
        await until(`${name} to end its check`, async () => (await isRunning())?.running !== true)
    }
    return {
        name,
        send,
        act,
        list,
        row,
        reads,
        checks,
        addSite,
        close: async () => {
            await context.close()
            rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        }
    }
}

// ---- what is compared ------------------------------------------------------------------------

// One name for a value on a device and on the account, and one word for having none.
const FIELDS = {
    title: "title",
    sourceId: "sourceId",
    mangaUrl: "mangaUrl",
    rating: "rating",
    notes: "notes",
    categories: "categories",
    readingStatus: "readingStatus",
    lastReadChapterNumber: "lastRead",
    latestChapterNumber: "latest",
    onHold: "onHold"
}
const plain = value =>
    value === undefined || value === "" || value === false || (Array.isArray(value) && value.length === 0)
        ? null
        : value
export const valuesOf = r =>
    Object.fromEntries(Object.entries(FIELDS).map(([field, name]) => [name, plain(r[field] ?? null)]))

const lean = item =>
    item && Object.fromEntries(Object.entries(item).filter(([, v]) => v !== null && v !== undefined && v !== false))

// The requests and answers of a failed scenario, without empty values. They hold no token.
export function showExchange(entries) {
    for (const e of entries) {
        if (e.path !== V2) continue
        const head = `    ${e.device} ${e.method} ${e.sync} -> ${e.status}${e.lost ? " (answer dropped)" : ""}`
        if (e.method === "GET") {
            const items = (e.answer?.items ?? []).map(lean)
            console.log(`${head} rules ${e.answer?.rules ?? "none"} gives ${JSON.stringify(items)}`)
            continue
        }
        const { accepted, rejected = [], adjusted = [], invalid } = e.answer ?? {}
        console.log(`${head} rules ${e.answer?.rules ?? "none"} sends ${JSON.stringify(e.sent.map(lean))}`)
        const refused = rejected.map(r => ({ ...r, server: lean(r.server), target: lean(r.target) }))
        const changed = adjusted.map(a => ({ ...a, server: lean(a.server) }))
        console.log(`      answer ${JSON.stringify({ accepted, rejected: refused, adjusted: changed, invalid })}`)
    }
}
