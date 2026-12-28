import "fake-indexeddb/auto"
import Dexie from "dexie"
import { IDBFactory } from "fake-indexeddb"
import { vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "./fake-storage"
import { databaseQuiet, dropTimers, moveClockTo, skipPauses } from "./skip-pauses"

// The real background entry point in a fake browser, driven only by what a browser and its pages send it: tab events,
// messages, the install event. Only the network, the browser and the pauses are faked. `load` names the entry point, so
// the same steps run on this version and on the exported code of a released one (fixtures/released-0.35.3). What a
// device holds can be saved as plain data and put into the next worker, whichever version that one is.

const LONGEST_PAUSE_MS = 4000
const PAGE = { url: "chrome-extension://storyhoard/app.html" }
export const TAB = 7
const MINUTE = 60_000
// When a device that holds nothing yet is first used.
const FIRST_DAY = Date.UTC(2026, 11, 1, 8)

type Listener = (...args: unknown[]) => unknown
type SavedStore = {
    name: string
    keyPath: string | string[] | null
    autoIncrement: boolean
    indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[]
    rows: unknown[]
}
type Message = { type: string } & Record<string, unknown>
type Injection = { args?: unknown[]; world?: string; target?: { tabId: number } }
type SavedDatabase = { name: string; version: number; stores: SavedStore[] }
export type SavedDevice = { at: number; databases: SavedDatabase[]; storage: Record<string, unknown> }

// A page of the fake web. A `reader` page looks like a chapter to the extension's page check. `script` is what else its
// HTML holds, which nobody sees on the page. With another `status` than 200 it is an error page.
export type WebPage = {
    title: string
    heading?: string
    cover?: string
    links: { href: string; text: string }[]
    reader?: boolean
    // What the page calls the chapter, which the panel sends along from a page of a site that is not added.
    label?: string
    // The address the browser loaded the page for, when a reader turned to this chapter by itself.
    loadedUrl?: string | undefined
    script?: string
    status?: number
    headers?: Record<string, string>
}
export type Web = {
    page: (url: string) => WebPage | undefined
    // What a page shows once its scripts have run. Only with this does the browser open tabs in the background.
    rendered?: (url: string) => WebPage | undefined
    // A page that never answers. Saved while the background waits for it, a device is as the browser leaves it when it
    // stops the background there.
    hangs?: (url: string) => boolean
    // The account server, asked for every address under /api/.
    api?: (url: URL, init: RequestInit | undefined) => unknown
}

const settled = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
const finished = (transaction: IDBTransaction) =>
    new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error)
    })

async function saveDatabases(factory: IDBFactory): Promise<SavedDatabase[]> {
    const saved: SavedDatabase[] = []
    for (const { name } of await factory.databases()) {
        const db = await settled(factory.open(name!))
        const stores: SavedStore[] = []
        for (const storeName of db.objectStoreNames) {
            const store = db.transaction(storeName).objectStore(storeName)
            const rows = await settled(store.getAll())
            const indexes = [...store.indexNames].map(indexName => {
                const { name, keyPath, unique, multiEntry } = store.index(indexName)
                return { name, keyPath, unique, multiEntry }
            })
            stores.push({
                name: storeName,
                keyPath: store.keyPath,
                autoIncrement: store.autoIncrement,
                indexes,
                rows: structuredClone(rows)
            })
        }
        saved.push({ name: name!, version: db.version, stores })
        db.close()
    }
    return saved
}

async function loadDatabases(factory: IDBFactory, databases: SavedDatabase[]): Promise<void> {
    for (const { name, version, stores } of databases) {
        const request = factory.open(name, version)
        request.onupgradeneeded = () => {
            for (const { name: storeName, keyPath, autoIncrement, indexes } of stores) {
                const store = request.result.createObjectStore(storeName, { keyPath, autoIncrement })
                for (const { name: indexName, keyPath: on, ...options } of indexes)
                    store.createIndex(indexName, on, options)
            }
        }
        const db = await settled(request)
        for (const store of stores.filter(({ rows }) => rows.length > 0)) {
            const transaction = db.transaction(store.name, "readwrite")
            for (const row of store.rows) transaction.objectStore(store.name).put(structuredClone(row))
            await finished(transaction)
        }
        db.close()
    }
}

export const rowsOf = <T>(device: SavedDevice, store: string): T[] =>
    (device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === store)?.rows ?? []) as T[]

// Every browser API answers with nothing unless named here, and every listener is kept by event name.
function installBrowser(answers: Record<string, unknown>): Map<string, Listener[]> {
    const listeners = new Map<string, Listener[]>()
    const node = (path: string): unknown => {
        if (path in answers) return answers[path]
        return new Proxy(function () {}, {
            get: (_target, key) =>
                key === "then" || typeof key === "symbol" ? undefined : node(path ? `${path}.${key}` : key),
            apply: (_target, _this, args: unknown[]) => {
                if (!path.endsWith(".addListener")) return Promise.resolve(undefined)
                const event = path.slice(0, -".addListener".length)
                listeners.set(event, [...(listeners.get(event) ?? []), args[0] as Listener])
                return undefined
            }
        })
    }
    vi.stubGlobal("browser", node(""))
    return listeners
}

// Not made for each worker: vitest keeps every one of them, and with it the whole background it was made beside.
const ignore = () => {}
// The notice names five titles at most; the log of the check that sends it names them all.
let announced: string[] = []
const noteAnnounced = (line: string, detail: unknown) => {
    if (line.startsWith("[StoryHoard:update-check] run "))
        announced = (detail as { updatedTitles: string[] }).updatedTitles
}

// The browser stops the background: its timers end, and what is still under way gets no answer to the next thing it asks
// for, so it goes no further.
async function stopWorker(): Promise<void> {
    const never = () => new Promise(() => {})
    const gone: unknown = new Proxy(never, { get: (_target, key) => (typeof key === "symbol" ? undefined : gone) })
    vi.stubGlobal("browser", gone)
    vi.stubGlobal("fetch", never)
    dropTimers()
    await databaseQuiet()
    dropTimers()
}

// Until nothing is under way: the longest pause ends after every shorter one begun before it.
export async function quiet(): Promise<void> {
    await databaseQuiet()
    await new Promise<void>(resolve => setTimeout(resolve, LONGEST_PAUSE_MS))
    await databaseQuiet()
}

// `browserApis` are answers of the browser a test wants to give or watch itself, by path ("runtime.reload").
export async function startWorker(
    load: () => Promise<unknown>,
    web: Web,
    device?: SavedDevice,
    browserApis: Record<string, unknown> = {}
) {
    skipPauses(LONGEST_PAUSE_MS)
    await stopWorker()
    moveClockTo(device ? device.at + 60 * MINUTE : FIRST_DAY)
    storageReturnsCopies()
    vi.stubEnv("VITE_ANALYTICS_API_URL", "")
    vi.stubGlobal("defineBackground", (main: () => void) => main)
    vi.spyOn(console, "info").mockImplementation(ignore)
    vi.spyOn(console, "warn").mockImplementation(ignore)
    vi.spyOn(console, "debug").mockImplementation(noteAnnounced)

    // The next worker gets a copy of what was stored.
    const factory = new IDBFactory()
    Dexie.dependencies.indexedDB = factory
    await loadDatabases(factory, device?.databases ?? [])
    fakeBrowser.reset()
    await fakeBrowser.storage.local.set(structuredClone(device?.storage ?? {}))

    const notices: string[] = []
    const openedPages: string[] = []
    const inBackground = new Map<number, string>()
    let open: { id: number; url: string; status: string } | undefined
    let panel: { url: string; detected: boolean } | undefined
    const listeners = installBrowser({
        "storage.local": fakeBrowser.storage.local,
        "storage.session": fakeBrowser.storage.session,
        "alarms.get": fakeBrowser.alarms.get,
        "alarms.create": fakeBrowser.alarms.create,
        "permissions.contains": async () => true,
        "permissions.request": async () => true,
        "permissions.getAll": async () => ({ origins: ["https://*/*"] }),
        "runtime.getURL": (path = "") => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        "runtime.getManifest": () => ({ version: "0.0.0", host_permissions: [] }),
        "tabs.get": async (id: number) =>
            inBackground.has(id) ? { id, url: inBackground.get(id), status: "complete" } : open,
        "tabs.query": async () => (open ? [open] : []),
        "tabs.create": async ({ url }: { url: string }) => {
            if (!web.rendered) throw new Error("this browser opens no tabs")
            const id = 100 + openedPages.push(url)
            inBackground.set(id, url)
            return { id, url, status: "loading" }
        },
        "tabs.remove": async (id: number) => void inBackground.delete(id),
        "notifications.create": async (_id: string, { message }: { message: string }) => void notices.push(message),
        "scripting.executeScript": async ({ args, world, target }: Injection) => {
            const rendering = inBackground.get(target?.tabId ?? -1)
            if (rendering !== undefined) {
                if (web.hangs?.(rendering)) return new Promise(() => {})
                const page = web.rendered?.(rendering)
                return [{ result: page ? htmlOf(page) : "" }]
            }
            // A new version takes the panel of the one before off an open page, and asks whether one stood there.
            if (args?.[0] === "__amr-chapter-prompt__" && world !== "MAIN") {
                const stood = panel !== undefined
                panel = undefined
                return [{ result: stood }]
            }
            if (args && open && args[0] === open.url) panel = { url: open.url, detected: args[4] === "detected" }
            if (args || !open) return [{ result: undefined }]
            const page = web.page(open.url)
            return page ? [{ result: signalsOf(open.url, page) }] : []
        },
        ...browserApis
    })
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.pathname.startsWith("/api/")) {
            const answer = web.api?.(url, init)
            return new Response(JSON.stringify(answer ?? {}), {
                status: answer === undefined ? 503 : 200,
                headers: { "content-type": "application/json" }
            })
        }
        if (web.hangs?.(url.href)) return new Promise(() => {})
        const page = web.page(url.href)
        const response = page
            ? new Response(htmlOf(page), {
                  status: page.status ?? 200,
                  headers: { "content-type": "text/html", ...page.headers }
              })
            : new Response("gone", { status: 404 })
        return Object.defineProperty(response, "url", { value: url.href })
    })

    vi.resetModules()
    const { default: main } = (await load()) as { default: () => void }
    main()
    await quiet()

    async function ask<T = Record<string, unknown>>(message: Message, sender: unknown = PAGE): Promise<T> {
        const answer = listeners.get("runtime.onMessage")![0]!(message, sender)
        const { ok, data, error } = (await answer) as { ok: boolean; data?: unknown; error?: unknown }
        if (!ok) throw new Error(`${message.type}: ${JSON.stringify(error)}`)
        return data as T
    }
    const emit = (event: string, ...args: unknown[]) => {
        for (const listener of listeners.get(event) ?? []) listener(...args)
    }
    // What the panel put on a page sends by itself once it is there.
    async function panelLoads(url: string): Promise<void> {
        const sender = { tab: { id: TAB, url }, url }
        const { detected } = panel!
        const page = web.page(url)
        const label = page?.label === undefined ? {} : { label: page.label }
        if (detected) await ask({ type: "work:track-detected", url, ...label }, sender)
        const items = page?.links.map(({ href, text }) => ({ url: href, text })) ?? []
        if (items.length > 0) await ask({ type: "work:record-chapter-list", url, items }, sender)
        await ask({ type: "work:chapter-list", url }, sender)
        await ask({ type: "chapter:siblings", url }, sender)
    }

    // What is stored at this moment, whatever is still under way.
    const copy = async (): Promise<SavedDevice> => ({
        at: Date.now(),
        storage: structuredClone(await fakeBrowser.storage.local.get()),
        databases: await saveDatabases(factory)
    })

    // Until the check for new chapters that was just started has ended, and what is stored then.
    async function checkEnds() {
        for (;;) {
            await quiet()
            const stored = (await fakeBrowser.storage.local.get()) as {
                updateProgress?: { running: boolean }
                updateStatus?: Record<string, unknown>
            }
            if (!stored.updateProgress?.running) return stored
        }
    }

    return {
        ask,
        copy,
        // What the browser showed the reader.
        notices,
        // The addresses of the tabs the extension opened by itself, and how many of them are still open.
        openedPages,
        stillOpen: () => inBackground.size,
        // Something the browser tells the worker, and all the work that starts.
        async tell(event: string, ...args: unknown[]): Promise<void> {
            emit(event, ...args)
            await quiet()
        },
        // Firefox is about to stop the idle worker. It waits for what the listeners return; later work is lost.
        async sleeps(): Promise<void> {
            await Promise.all((listeners.get("runtime.onSuspend") ?? []).map(listener => listener()))
        },
        // The browser tells a new version that it replaced an older one. `left` is the page still open in the tab with
        // the dead panel of the old version. Answers with the panel this version put in its place.
        async updated(left?: { url: string; detected: boolean }): Promise<{ detected: boolean } | undefined> {
            if (left) open = { id: TAB, url: left.url, status: "complete" }
            panel = left
            emit("runtime.onInstalled", { reason: "update", previousVersion: "0.35.3" })
            await quiet()
            if (!panel || panel === left) return undefined
            await panelLoads(panel.url)
            await quiet()
            return panel
        },
        // The page is opened in the tab and its panel, if it got one, does what it does by itself.
        async visit(url: string, { withPanel = true } = {}): Promise<{ detected: boolean } | undefined> {
            // Reading a chapter takes a while.
            moveClockTo(Date.now() + 5 * MINUTE)
            panel = undefined
            open = { id: TAB, url, status: "loading" }
            emit("tabs.onUpdated", TAB, { status: "loading", url }, open)
            await databaseQuiet()
            open = { id: TAB, url, status: "complete" }
            emit("tabs.onUpdated", TAB, { status: "complete" }, open)
            await quiet()
            if (panel && withPanel) await panelLoads(url)
            await quiet()
            return panel
        },
        // The popup's Add on the page now open.
        async add(url: string): Promise<Record<string, unknown>> {
            const answer = await ask({ type: "source:add-from-tab", url, tabId: TAB })
            await quiet()
            return answer
        },
        // The popup's Turn on, on a page of a stored site that is off.
        async turnOn(url: string): Promise<Record<string, unknown>> {
            const answer = await ask({ type: "source:turn-on", url, tabId: TAB })
            await quiet()
            return answer
        },
        // A check for new chapters some time later, what it says of itself, the titles it found one for and how many of
        // them the browser told the reader of. Of the whole library, or of the `sites` named.
        async check(
            minutes = 360,
            sites?: string[]
        ): Promise<{ status: Record<string, unknown>; announced: string[]; told: number }> {
            announced = []
            const before = notices.length
            moveClockTo(Date.now() + minutes * MINUTE)
            await ask({ type: "updates:check", ...(sites ? { sourceIds: sites } : {}) })
            const { updateStatus = {} } = await checkEnds()
            const told = notices.slice(before).map(notice => {
                const [names, more] = notice.split(/, and (?=\d+ more$)/)
                return names!.split(", ").length + Number.parseInt(more ?? "0")
            })
            return { status: updateStatus, announced, told: told.reduce((a, b) => a + b, 0) }
        },
        // The check on the schedule, or the rest of one, started by the browser at this time.
        async checkOnSchedule(at: number, name = "check-manga-updates"): Promise<void> {
            moveClockTo(at)
            emit("alarms.onAlarm", { name })
            await checkEnds()
        },
        async save(): Promise<SavedDevice> {
            await quiet()
            return copy()
        }
    }
}
export type WholeWorker = Awaited<ReturnType<typeof startWorker>>

const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
const htmlOf = ({ title, heading, cover, links, script = "" }: WebPage) =>
    `<html><head><title>${escaped(title)}</title><meta property="og:title" content="${escaped(title)}">${
        cover === undefined ? "" : `<meta property="og:image" content="${escaped(cover)}">`
    }</head><body>${
        heading === undefined ? "" : `<h1>${escaped(heading)}</h1>`
    }${links.map(({ href, text }) => `<a href="${escaped(href)}">${escaped(text)}</a>`).join("")}${script}</body></html>`

const signalsOf = (url: string, { title, heading, links, reader, loadedUrl = url }: WebPage) => ({
    url,
    loadedUrl,
    ogTitle: title,
    docTitle: title,
    ...(heading === undefined ? {} : { heading }),
    links,
    images: [],
    largeImages: reader ? 5 : 0,
    readerContainer: !!reader
})
