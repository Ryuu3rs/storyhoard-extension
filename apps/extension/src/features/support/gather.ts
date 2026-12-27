import { CHECKED_SITES_KEY, CHECKED_TITLES_KEY } from "../../core/check-trace"
import type { LibraryManga } from "../../core/db/database"
import type { SourceLabelInfo } from "../../core/source-labels"
import { sendRuntimeMessage, type RuntimeRequest } from "../../runtime"
import type { CheckStatus, SupportFacts, SupportRows } from "./facts"
import { STARTED_KEY, UPDATED_KEY } from "./start-keys"
import { supportLog, titleInfo } from "./support-text"

// Built in the page that shows the button, only when it is pressed: nothing of it is kept or sent anywhere.

const STATUS_KEY = "updateStatus"
const LAST_CHECKED_KEY = "updateLastChecked"
const BACKOFF_KEY = "updateHostBackoff"
const CHECK_ALARM = "check-manga-updates"
// Fields of an account that say who the reader is, or open it.
const PRIVATE_FIELD = /token|secret|key|name|mail|id$/i
const BRANDS = ["Edg", "OPR", "Vivaldi", "YaBrowser", "SamsungBrowser", "Chrome"]
const BRAND_NAMES: Record<string, string> = { Edg: "Edge", OPR: "Opera", YaBrowser: "Yandex Browser" }

type Account = Record<string, unknown> & {
    token?: string
    autoSync?: boolean
    lastSyncAt?: number
    invalid?: boolean
    syncProblem?: string
}
type Connection = {
    hasToken?: boolean
    autoSync?: boolean
    lastSyncAt?: number
    lastPushedAt?: number
    missed?: number
    heldBack?: boolean
}

// A fork of Firefox says its own name here. A Chromium browser only does in its user agent, if at all.
async function browserText(): Promise<string> {
    const runtime = browser.runtime as { getBrowserInfo?: () => Promise<{ name: string; version: string }> }
    const info = await runtime.getBrowserInfo?.().catch(() => undefined)
    if (info) return `${info.name} ${info.version}`
    const agent = navigator.userAgent
    for (const brand of BRANDS) {
        const version = new RegExp(`\\b${brand}/([\\d.]+)`).exec(agent)?.[1]
        if (version) return `${"brave" in navigator ? "Brave" : (BRAND_NAMES[brand] ?? brand)} ${version}`
    }
    return "unknown"
}

const hostOf = (address: string) => {
    try {
        return new URL(address).hostname
    } catch {
        return undefined
    }
}

async function accessOf(library: readonly LibraryManga[]): Promise<Record<string, boolean>> {
    const hosts = new Map<string, string>()
    for (const { sourceId, mangaUrl, sourceUrl } of library) {
        const host = hosts.has(sourceId) ? undefined : hostOf(mangaUrl ?? sourceUrl)
        if (host) hosts.set(sourceId, host)
    }
    const given = [...hosts].map(async ([sourceId, host]) => {
        const held = await browser.permissions.contains({ origins: [`https://${host}/*`] }).catch(() => undefined)
        return held === undefined ? [] : [[sourceId, held] as const]
    })
    return Object.fromEntries((await Promise.all(given)).flat())
}

async function gather(mangaId?: string): Promise<SupportFacts> {
    // One part that cannot be read must not cost the reader the rest of the log.
    const ask = <T>(request: RuntimeRequest) => sendRuntimeMessage<T>(request).catch(() => undefined)
    const [library, rows, stored, settings, account, gist, anilist, copies] = await Promise.all([
        sendRuntimeMessage<LibraryManga[]>({ type: "library:list" }),
        sendRuntimeMessage<SupportRows>({ type: "support:rows", ...(mangaId ? { mangaId } : {}) }),
        browser.storage.local.get([
            STATUS_KEY,
            LAST_CHECKED_KEY,
            BACKOFF_KEY,
            CHECKED_TITLES_KEY,
            CHECKED_SITES_KEY,
            STARTED_KEY,
            UPDATED_KEY
        ]) as Promise<Record<string, never>>,
        ask<{ updateIntervalMinutes?: number }>({ type: "settings:get" }),
        ask<Account>({ type: "account:status" }),
        ask<Connection>({ type: "sync:status" }),
        ask<Connection>({ type: "anilist:status" }),
        ask<{ createdAt: number }[]>({ type: "data:backup:list" })
    ])
    const [labels, sessions, alarm, space, platform, name, access] = await Promise.all([
        ask<SourceLabelInfo[]>({ type: "source:labels" }),
        ask<{ origin: string; enabled: boolean }[]>({ type: "site-session:list" }),
        browser.alarms.get(CHECK_ALARM).catch(() => undefined),
        navigator.storage?.estimate?.().catch(() => undefined),
        browser.runtime.getPlatformInfo().catch(() => undefined),
        browserText(),
        accessOf(library.filter(({ id }) => !mangaId || id === mangaId))
    ])
    const secrets = [account, gist, anilist].flatMap(from =>
        Object.entries(from ?? {}).flatMap(([field, value]) =>
            typeof value === "string" && PRIVATE_FIELD.test(field) ? [value] : []
        )
    )
    const trouble = account?.invalid ? "signed out by the server" : account?.syncProblem
    return {
        ...rows,
        at: Date.now(),
        app: browser.runtime.getManifest().version,
        updated: stored[UPDATED_KEY],
        started: stored[STARTED_KEY],
        browser: name,
        system: platform?.os ?? "unknown",
        checkEvery: settings?.updateIntervalMinutes,
        nextCheck: alarm?.scheduledTime,
        storageUsed: space?.quota ? (space.usage ?? 0) / space.quota : undefined,
        safetyCopy: copies?.[0]?.createdAt,
        account: {
            on: !!account?.token && account.autoSync !== false,
            at: account?.lastSyncAt,
            result: trouble ?? "ok"
        },
        gist: {
            on: !!gist?.hasToken && !!gist.autoSync,
            at: gist?.lastPushedAt,
            result: gist?.heldBack ? "held back, another device saved a newer copy" : undefined
        },
        anilist: {
            on: !!anilist?.hasToken && !!anilist.autoSync,
            at: anilist?.lastSyncAt,
            result: anilist?.missed ? `${anilist.missed} title(s) not taken` : "ok"
        },
        library,
        status: stored[STATUS_KEY] as CheckStatus | undefined,
        lastChecked: stored[LAST_CHECKED_KEY] ?? {},
        backoff: stored[BACKOFF_KEY] ?? {},
        titles: stored[CHECKED_TITLES_KEY] ?? {},
        sites: stored[CHECKED_SITES_KEY] ?? {},
        labels: labels ?? [],
        sessions: (sessions ?? []).flatMap(({ origin, enabled }) =>
            enabled ? [(hostOf(origin) ?? "").replace(/^www\./, "")] : []
        ),
        access,
        secrets
    }
}

// The support log, or with an id the info on that one title.
export async function supportText(mangaId?: string): Promise<string> {
    const facts = await gather(mangaId)
    const text = mangaId ? titleInfo(facts, mangaId) : supportLog(facts)
    if (text === undefined) throw new Error("The title is no longer in the library")
    return text
}
