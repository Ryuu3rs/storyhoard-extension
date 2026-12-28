// GitHub Gist sync for the library/progress/settings backup. Stores a personal
// access token (gist scope) + gist id in the protected store. Snapshot-based:
// push uploads the full human-readable JSON export; pull imports it (bulkPut
// merge). Last push wins at the gist level - per-record LWW merge is future work.

import { diag } from "../../core/log"
import { getProtected, setProtected } from "../../core/protected-store"
import { syncDataAllowed, SyncDataPermissionError } from "../account-sync"

const GIST_FILENAME = "amr-library.json"
const GIST_DESCRIPTION = "StoryHoard library backup"
const API = "https://api.github.com"
const RAW_GIST_ORIGIN = "https://gist.githubusercontent.com"

export type SyncConfig = {
    token?: string
    gistId?: string
    autoSync: boolean
    lastPushedAt?: number
    lastPulledAt?: number
    // "<gistId>:<content hash>" of the last successful push, so the hourly auto-push can skip
    // re-uploading an unchanged library. Tied to the gist id so pointing at a new gist re-pushes.
    lastPushedSig?: string
    // How GitHub marked the gist when this device last pushed to it or took it in, see marksOf.
    seen?: GistSeen | undefined
    // The same for a pull whose import is still under way: it counts only once the library holds it.
    pulled?: GistSeen | undefined
    // The gist an automatic push did not write over, because another device may have written it.
    heldBack?: string | undefined
    // Stored before the first gist is asked for, and gone once its id is stored, see findBegun.
    begun?: GistBegun | undefined
}

// `by`: a fingerprint of the token. `sent`: the signature of the content.
type GistBegun = { at: number; by: string; sent: string }
type GistSeen = { id: string; marks: string[] }
type GistFile = { content?: string; truncated?: boolean; raw_url?: string; size?: number }
type GistAnswer = {
    id?: string
    description?: string | null
    created_at?: string
    updated_at?: string
    history?: { version?: string }[]
    files?: Record<string, GistFile | undefined>
}

// exportedAt changes on every export, so it is left out: the signature tracks library content only.
export async function exportContentSignature(envelope: unknown): Promise<string> {
    const { exportedAt: _exportedAt, ...rest } = (envelope ?? {}) as Record<string, unknown>
    return sha256(JSON.stringify(rest))
}

async function sha256(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")
}

const defaultSyncConfig: SyncConfig = { autoSync: false }

export async function getSyncConfig(): Promise<SyncConfig> {
    return { ...defaultSyncConfig, ...(await getProtected<Partial<SyncConfig>>("syncConfig")) }
}

export async function setSyncConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
    const next = { ...(await getSyncConfig()), ...patch, ...(patch.gistId ? { begun: undefined } : {}) }
    await setProtected("syncConfig", next)
    return next
}

// Token-free view for the UI - never ship the token back to the page.
export async function getSyncStatus(): Promise<{
    hasToken: boolean
    gistId?: string
    autoSync: boolean
    lastPushedAt?: number
    lastPulledAt?: number
    heldBack?: true
}> {
    const c = await getSyncConfig()
    return {
        hasToken: Boolean(c.token),
        ...(c.gistId ? { gistId: c.gistId } : {}),
        autoSync: c.autoSync,
        ...(c.lastPushedAt ? { lastPushedAt: c.lastPushedAt } : {}),
        ...(c.lastPulledAt ? { lastPulledAt: c.lastPulledAt } : {}),
        ...(c.gistId && c.heldBack === c.gistId ? { heldBack: true } : {})
    }
}

async function githubFetch(path: string, token: string, init?: RequestInit): Promise<Response> {
    const res = await fetch(`${API}${path}`, {
        ...init,
        credentials: "omit",
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(init?.headers ?? {})
        }
    })
    if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 200)
        throw new Error(`GitHub API ${res.status}${detail ? `: ${detail}` : ""}`)
    }
    return res
}

// GitHub's own time and revision of a gist. They are only ever compared with each other, never with this PC's clock.
function marksOf(id: string, answer: GistAnswer): GistSeen {
    const marks = [answer.updated_at, answer.history?.[0]?.version]
    return { id, marks: marks.filter((mark): mark is string => Boolean(mark)) }
}

// Whether the gist holds a copy this device neither wrote nor took in. Settings of 0.35.3 know no marks yet, so there
// the content decides: it is this device's own when it is what it last pushed, or what it is about to push.
async function holdsUnseenCopy(id: string, config: SyncConfig, answer: GistAnswer, signature: string) {
    const file = answer.files?.[GIST_FILENAME]
    if (!file?.content && !file?.truncated) return false
    const { marks } = marksOf(id, answer)
    if (config.seen?.id === id && marks.some(mark => config.seen?.marks.includes(mark))) return false
    if (file.truncated) return true
    try {
        const held = await exportContentSignature(JSON.parse(file.content ?? ""))
        return held !== signature && config.lastPushedSig !== `${id}:${held}`
    } catch {
        return true
    }
}

// The gist of a first push that ended before its id was stored: the one backup GitHub made since. One with other content
// may be another device's. An automatic push takes it and is held back as with any known gist; a push by hand would
// write over it, so that one makes a gist of its own.
async function findBegun(begun: GistBegun, token: string, signature: string, automatic: boolean) {
    const look = { method: "GET", cache: "no-store" } as const
    const list = await githubFetch("/gists", token, look)
    const gists = (await list.json()) as GistAnswer[]
    // The note has this PC's time, and a gist has GitHub's, in whole seconds.
    const ahead = Date.parse(list.headers.get("Date") ?? "") - Date.now() || 0
    const isSince = ({ created_at: made = "" }: GistAnswer) => Date.parse(made) + 1000 > begun.at + ahead
    const [found, another] = gists.filter(
        gist => gist.description === GIST_DESCRIPTION && gist.files?.[GIST_FILENAME] && isSince(gist)
    )
    if (!found?.id || another) return undefined
    const answer = (await (await githubFetch(`/gists/${found.id}`, token, look)).json()) as GistAnswer
    const held = await gistFileText(answer.files?.[GIST_FILENAME] ?? {})
        .then(text => exportContentSignature(JSON.parse(text)))
        .catch(() => undefined)
    if (held && (held === begun.sent || held === signature))
        return { gistId: found.id, lastPushedSig: `${found.id}:${held}`, seen: marksOf(found.id, answer) }
    return automatic ? { gistId: found.id } : undefined
}

// Before a first gist is made: takes the one an earlier push made, or notes that one is being made now. When GitHub does
// not tell, the earlier note stays for the next push.
async function beginGist(token: string, signature: string, automatic: boolean): Promise<SyncConfig> {
    const by = await sha256(token)
    const { begun } = await getSyncConfig()
    try {
        const found = begun?.by === by ? await findBegun(begun, token, signature, automatic) : undefined
        return await setSyncConfig(found ?? { begun: { at: Date.now(), by, sent: signature } })
    } catch {
        return await getSyncConfig()
    }
}

// An automatic push looks at the gist first and leaves it alone when another device may have written it. A push by
// hand is the reader's own choice and always writes.
export async function pushToGist(envelope: unknown, automatic = false): Promise<{ gistId: string }> {
    let config = await getSyncConfig()
    if (!config.token) throw new Error("No GitHub token configured")
    if (!(await syncDataAllowed())) throw new SyncDataPermissionError()
    const content = JSON.stringify(envelope, null, 2)
    const files = { [GIST_FILENAME]: { content } }
    const signature = await exportContentSignature(envelope)
    const { token } = config
    if (!config.gistId) config = await beginGist(token, signature, automatic)

    if (config.gistId) {
        const { gistId } = config
        if (automatic) {
            const look = await githubFetch(`/gists/${gistId}`, token, { method: "GET", cache: "no-store" })
            if (await holdsUnseenCopy(gistId, config, (await look.json()) as GistAnswer, signature)) {
                if (config.heldBack !== gistId)
                    diag.info("jobs", "automatic GitHub save held back", { why: "newer copy" })
                await setSyncConfig({ heldBack: gistId })
                return { gistId }
            }
        }
        const res = await githubFetch(`/gists/${gistId}`, token, {
            method: "PATCH",
            body: JSON.stringify({ description: GIST_DESCRIPTION, files })
        })
        // The push is done, also when its answer cannot be read: the next look then goes by the content.
        const answer = (await res.json().catch(() => ({}))) as GistAnswer
        await notePushed(gistId, answer, signature)
        return { gistId }
    }

    const res = await githubFetch(`/gists`, token, {
        method: "POST",
        body: JSON.stringify({ description: GIST_DESCRIPTION, public: false, files })
    })
    const json = (await res.json()) as GistAnswer & { id: string }
    await notePushed(json.id, json, signature)
    return { gistId: json.id }
}

async function notePushed(gistId: string, answer: GistAnswer, signature: string): Promise<void> {
    await setSyncConfig({
        gistId,
        lastPushedAt: Date.now(),
        lastPushedSig: `${gistId}:${signature}`,
        seen: marksOf(gistId, answer),
        heldBack: undefined
    })
}

// The library holds all of the last pulled copy now, so an automatic push may write over it.
export async function notePulled(): Promise<void> {
    const { pulled } = await getSyncConfig()
    if (pulled) await setSyncConfig({ seen: pulled, pulled: undefined, heldBack: undefined })
}

const TOO_LARGE =
    "The backup in your gist is too large for GitHub to send in full. Open the gist on github.com, " +
    "use Download ZIP, unzip it, and import amr-library.json under Import & Export > Restore backup."

// The gist API returns at most 1 MB of each file and marks the rest truncated; the full file is at
// raw_url (up to 10 MB). Secret gists' raw URLs need no token, so none is sent.
async function gistFileText(file: GistFile): Promise<string> {
    if (!file.truncated) return file.content ?? ""
    let raw: URL
    try {
        raw = new URL(file.raw_url ?? "")
    } catch {
        throw new Error(TOO_LARGE)
    }
    if (raw.origin !== RAW_GIST_ORIGIN) throw new Error(TOO_LARGE)
    const res = await fetch(raw.href, { credentials: "omit" })
    if (!res.ok) throw new Error(`GitHub ${res.status} while reading the backup file`)
    const text = await res.text()
    if (typeof file.size === "number" && new TextEncoder().encode(text).length < file.size) {
        throw new Error(TOO_LARGE)
    }
    return text
}

export async function pullFromGist(): Promise<unknown> {
    const config = await getSyncConfig()
    if (!config.token || !config.gistId) throw new Error("Sync is not configured")
    const res = await githubFetch(`/gists/${config.gistId}`, config.token, { method: "GET" })
    const json = (await res.json()) as GistAnswer
    const file = json.files?.[GIST_FILENAME]
    if (!file?.content && !file?.truncated) throw new Error("Backup file not found in the gist")
    const text = await gistFileText(file)
    // Parse before updating the timestamp - a corrupted/truncated backup would
    // otherwise mark the pull as successful even though import never runs.
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new Error(file.truncated ? TOO_LARGE : "The backup in your gist is not valid JSON")
    }
    await setSyncConfig({ lastPulledAt: Date.now(), pulled: marksOf(config.gistId, json) })
    return parsed
}
