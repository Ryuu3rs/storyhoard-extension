import type { PushResult, SyncItem } from "../features/account-sync/account"
import { RulesTwo, storedTimes, type Removed } from "./fake-account-rules-2"

// An in-memory account that applies the server's merge rules for rows, patches and deletes (weeb-ltd
// lib/sync/merge-rules.ts), so held and adjusted answers come from the same decisions the real account makes.

export type Row = Record<string, unknown> & { clientId: string; clientUpdatedAt: number; deleted: boolean; seq: number }
export type Merged =
    | { kind: "write"; columns: Record<string, unknown>; adjusted: string[] }
    | { kind: "noop"; adjusted: string[] }
    | { kind: "reject"; reason: "stale" | "deleted" | "held" }
    | { kind: "unknown" }

const ROW_CLOCK = [
    "anilistId",
    "coverUrl",
    "genres",
    "status",
    "rating",
    "notes",
    "categories",
    "onHold",
    "manualTracking",
    "nsfw",
    "pageWidthPct",
    "readingDirection",
    "pageFit",
    "noGapContinuous",
    "continuousScroll",
    "readerTheme"
]
const NULL_KEEPS = ["sourceId", "sourceMangaId", "mangaUrl"]
const NOT_DATA = new Set(["clientId", "clientUpdatedAt", "patch", "deleted", "at", "removed"])
export const WIPED = Object.fromEntries(
    [
        ...ROW_CLOCK,
        ...NULL_KEEPS,
        "readingStatus",
        "lastReadChapterNumber",
        "lastReadChapterUrl",
        "latestChapterNumber",
        "lastReadAt",
        "readingStatusUpdatedAt",
        "progressResetAt",
        "latestResetAt"
    ].map(key => [key, null])
)

export type Item = Record<string, unknown> & { clientId: string; clientUpdatedAt: number }
export const num = (v: unknown): number | null => (typeof v === "number" ? v : null)
const comparable = (v: unknown) => JSON.stringify(v ?? null)

function inVocabulary(raw: Item): Item {
    const out = { ...raw }
    if (typeof out["status"] === "string" && !["ongoing", "completed", "hiatus", "cancelled"].includes(out["status"]))
        delete out["status"]
    const rating = out["rating"]
    if (typeof rating === "number" && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) delete out["rating"]
    return out
}

// What counts of a message: a time further ahead than `latest` is none.
export function counted(raw: Item, latest: number): Item {
    const out = inVocabulary(raw)
    for (const time of ["lastReadAt", "readingStatusUpdatedAt", "progressResetAt", "latestResetAt"])
        if (typeof out[time] === "number" && out[time] > latest) out[time] = 0
    return out
}

export function mergeProgress(stored: Row | null, item: Item): Record<string, unknown> {
    const reset = num(item["progressResetAt"]) || null
    const storedReset = num(stored?.["progressResetAt"])
    if (reset !== null && (storedReset === null || reset > storedReset)) {
        const number = num(item["lastReadChapterNumber"])
        return {
            lastReadChapterNumber: number,
            lastReadChapterUrl: number === null ? null : (item["lastReadChapterUrl"] ?? null),
            lastReadAt: number === null ? null : reset,
            progressResetAt: reset
        }
    }
    const number = item["lastReadChapterNumber"]
    const read = num(item["lastReadAt"]) || null
    const storedNumber = num(stored?.["lastReadChapterNumber"])
    const storedRead = num(stored?.["lastReadAt"])
    const sinceReset = storedReset === null || (read !== null && read >= storedReset)
    const claimsNumber = typeof number === "number"
    const rises = claimsNumber && sinceReset && (storedNumber === null || number > storedNumber)
    const behind = claimsNumber && storedNumber !== null && number < storedNumber
    const readRises = read !== null && sinceReset && !behind && (storedRead === null || read > storedRead)
    const storedUrl = stored?.["lastReadChapterUrl"] ?? null
    const sameAgain = claimsNumber && number === storedNumber && readRises && item["lastReadChapterUrl"] != null
    return {
        lastReadChapterNumber: rises ? number : storedNumber,
        lastReadChapterUrl: rises
            ? (item["lastReadChapterUrl"] ?? null)
            : sameAgain
              ? item["lastReadChapterUrl"]
              : storedUrl,
        lastReadAt: readRises ? read : storedRead
    }
}

export function mergeLatest(stored: Row | null, item: Item): Record<string, unknown> {
    const reset = num(item["latestResetAt"]) || null
    const storedReset = num(stored?.["latestResetAt"])
    if (reset !== null && (storedReset === null || reset > storedReset))
        return { latestChapterNumber: item["latestChapterNumber"] ?? null, latestResetAt: reset }
    const number = item["latestChapterNumber"]
    const storedNumber = num(stored?.["latestChapterNumber"])
    const rises = typeof number === "number" && (storedNumber === null || number > storedNumber)
    return { latestChapterNumber: rises ? number : storedNumber }
}

export function mergeReadingStatus(stored: Row | null, item: Item): Record<string, unknown> {
    if (item["readingStatus"] === undefined) return {}
    const stamp = num(item["readingStatusUpdatedAt"]) || null
    const storedStamp = num(stored?.["readingStatusUpdatedAt"])
    if (stamp === null) return storedStamp === null ? { readingStatus: item["readingStatus"] } : {}
    if (storedStamp !== null && stamp <= storedStamp) return {}
    return { readingStatus: item["readingStatus"], readingStatusUpdatedAt: stamp }
}

export function differing(stored: Row | null, columns: Record<string, unknown>): Record<string, unknown> {
    if (!stored) return columns
    return Object.fromEntries(Object.entries(columns).filter(([key, v]) => comparable(v) !== comparable(stored[key])))
}

export function notTaken(raw: Item, stored: Row | null, columns: Record<string, unknown>): string[] {
    return Object.entries(raw)
        .filter(([key, value]) => {
            if (NOT_DATA.has(key) || value === undefined) return false
            return comparable(value) !== comparable(key in columns ? columns[key] : stored?.[key])
        })
        .map(([key]) => key)
}

export function mergeFullRow(cur: Row | null, raw: Item, latest: number): Merged {
    const clock = raw.clientUpdatedAt
    const storedClock = cur?.clientUpdatedAt ?? -1
    if (clock < storedClock) return { kind: "reject", reason: "stale" }
    if (raw["deleted"] === true) {
        if (clock === storedClock)
            return cur?.deleted ? { kind: "noop", adjusted: [] } : { kind: "reject", reason: "stale" }
        return {
            kind: "write",
            columns: { ...WIPED, title: raw.clientId, normalizedTitle: raw.clientId, deleted: true },
            adjusted: []
        }
    }
    if (cur?.deleted && raw["deleted"] !== false) return { kind: "reject", reason: "deleted" }
    const stored = cur && !cur.deleted ? cur : null
    const item = counted(raw, latest)
    const columns: Record<string, unknown> = {
        ...(cur?.deleted ? WIPED : {}),
        deleted: false,
        title: item["title"],
        normalizedTitle: item["normalizedTitle"],
        ...mergeProgress(stored, item),
        ...mergeLatest(stored, item),
        ...mergeReadingStatus(stored, item)
    }
    for (const key of ROW_CLOCK) if (item[key] !== undefined) columns[key] = item[key]
    for (const key of NULL_KEEPS) if (item[key] != null) columns[key] = item[key]
    // A display title describes the title it was cleaned from.
    if (stored && item["title"] !== stored["title"]) columns["displayTitle"] = null
    const changes = differing(cur, columns)
    const adjusted = notTaken(raw, cur, columns)
    if (clock === storedClock)
        return Object.keys(changes).length > 0 ? { kind: "reject", reason: "stale" } : { kind: "noop", adjusted }
    return { kind: "write", columns: changes, adjusted }
}

export function mergePatchRow(cur: Row | null, raw: Item, latest: number): Merged {
    if (!cur) return { kind: "unknown" }
    if (cur.deleted) return { kind: "reject", reason: "deleted" }
    const clock = raw.clientUpdatedAt
    if (clock <= cur.clientUpdatedAt) return { kind: "reject", reason: "stale" }
    const item = counted(raw, latest)
    const columns: Record<string, unknown> = {
        ...mergeProgress(cur, item),
        ...mergeLatest(cur, item),
        ...mergeReadingStatus(cur, {
            ...item,
            readingStatusUpdatedAt: item["readingStatusUpdatedAt"] ?? clock
        })
    }
    for (const key of [...ROW_CLOCK, ...NULL_KEEPS, "title", "normalizedTitle"])
        if (item[key] !== undefined) columns[key] = item[key]
    if (item["title"] !== undefined && item["title"] !== cur["title"]) columns["displayTitle"] = null
    const changes = differing(cur, columns)
    const adjusted = notTaken(raw, cur, columns)
    if (Object.keys(changes).length === 0 && adjusted.length > 0) return { kind: "reject", reason: "held" }
    return { kind: "write", columns: changes, adjusted }
}

export class FakeAccount {
    rows = new Map<string, Row>()
    seq = 0
    pageSize = 2
    // Runs while a push is on the network, before the account applies it.
    duringNextPush: (() => Promise<void>) | undefined
    // The account takes the next push, but the device never hears back.
    loseNextAnswer = false
    answers: PushResult[] = []
    // The longest value of a field it takes; a row with a longer one is refused whole.
    limits: Record<string, number> = {}
    // The time where the account is, whatever a device's own clock says.
    now = () => Date.now()
    // 1: one time for a whole row. 2: every value has its own time (see fake-account-rules-2). Both take every client.
    rules: 1 | 2 = 1
    // Under rules 2, a proposal: every answer has a reset as it was sent, and the account keeps the time it counts as.
    keepsResets = false

    // Puts rows an account held before into this one.
    holds(rows: Row[]): void {
        for (const row of rows) this.rows.set(row.clientId, row)
        this.seq = Math.max(...rows.map(row => row.seq))
    }

    item(row: Row, client = "ext/1", pulled = false): SyncItem {
        const { seq: _seq, deleted, at: _at, updatedAt: _updatedAt, counts: _counts, removed: why, ...rest } = row
        const removed = why as Removed | null | undefined
        const dated = this.rules === 2 && knowsTimes(client)
        if (deleted) {
            return {
                clientId: row.clientId,
                title: row.clientId,
                normalizedTitle: row.clientId,
                deleted: true,
                clientUpdatedAt:
                    this.rules === 2 && !dated && pulled && removed?.why === "moved" && removed.seen
                        ? removed.seen
                        : row.clientUpdatedAt,
                ...(dated && removed ? { removed } : {})
            } as SyncItem
        }
        const times = dated ? storedTimes(row) : {}
        return {
            lastReadChapterUrl: null,
            ...rest,
            ...(Object.keys(times).length > 0 ? { at: times } : {})
        } as unknown as SyncItem
    }

    pull(cursor: string | null, client = "ext/1") {
        const after = Number(cursor ?? 0)
        const pending = [...this.rows.values()].filter(row => row.seq > after).sort((a, b) => a.seq - b.seq)
        const page = pending.slice(0, this.pageSize)
        const last = page.at(-1)?.seq
        return {
            items: page.map(row => this.item(row, client, true)),
            nextCursor: last !== undefined ? String(last) : cursor,
            hasMore: pending.length > page.length,
            serverTime: this.now(),
            ...(this.rules === 2 ? { rules: 2 } : {})
        }
    }

    apply(items: Item[], client = "ext/1"): PushResult {
        const result: Required<Pick<PushResult, "accepted" | "rejected" | "adjusted" | "invalid">> = {
            accepted: [],
            rejected: [],
            adjusted: [],
            invalid: []
        }
        const write = (row: Row): Row => {
            const written = { ...row, seq: ++this.seq }
            this.rows.set(row.clientId, written)
            return written
        }
        const rulesTwo = new RulesTwo(this.rows, () => this.now(), write, this.keepsResets)
        const twice = new Set(items.map(item => item.clientId).filter((id, i, all) => all.indexOf(id) !== i))
        for (const sent of items) {
            if (this.rules === 2 && knowsTimes(client) && twice.has(sent.clientId)) {
                result.invalid.push({ clientId: sent.clientId, issues: ["clientId: more than one message"] })
                continue
            }
            const latest = this.now() + 24 * 3_600_000
            const raw: Item = { ...sent, clientUpdatedAt: Math.min(sent.clientUpdatedAt, latest) }
            const over = Object.keys(this.limits).filter(field => String(raw[field] ?? "").length > this.limits[field]!)
            if (over.length > 0) {
                const issues = over.map(
                    field => `${field}: Too big: expected string to have <=${this.limits[field]} characters`
                )
                result.invalid.push({ clientId: raw.clientId, issues: issues.slice(0, 3) })
                continue
            }
            if (raw["patch"] === true && (raw["title"] === undefined) !== (raw["normalizedTitle"] === undefined)) {
                const issues = [": send title and normalizedTitle together"]
                result.invalid.push({ clientId: raw.clientId, issues })
                continue
            }
            const cur = this.rows.get(raw.clientId) ?? null
            if (this.rules === 2) {
                const outcome = rulesTwo.take(sent, client)
                if (outcome.kind === "unknown") {
                    result.invalid.push({ clientId: raw.clientId, issues: ["patch: unknown clientId"] })
                } else if (outcome.kind === "reject") {
                    result.rejected.push({
                        clientId: raw.clientId,
                        reason: outcome.reason,
                        server: this.item(this.rows.get(raw.clientId)!, client),
                        ...(outcome.target && knowsTimes(client) ? { target: this.item(outcome.target, client) } : {})
                    })
                } else {
                    result.accepted.push(raw.clientId)
                    if (outcome.adjusted.length > 0 && outcome.row) {
                        const server = this.item(outcome.row, client)
                        result.adjusted.push({ clientId: raw.clientId, fields: outcome.adjusted, server })
                    }
                }
                continue
            }
            const merged = raw["patch"] === true ? mergePatchRow(cur, raw, latest) : mergeFullRow(cur, raw, latest)
            if (merged.kind === "unknown") {
                result.invalid.push({ clientId: raw.clientId, issues: ["patch: unknown clientId"] })
                continue
            }
            if (merged.kind === "reject") {
                result.rejected.push({ clientId: raw.clientId, reason: merged.reason, server: this.item(cur!) })
                continue
            }
            let row = cur
            if (merged.kind === "write") {
                const base = merged.columns["deleted"] === true ? {} : (cur ?? {})
                row = {
                    ...base,
                    ...merged.columns,
                    ...(cur?.["removed"] ? { removed: null } : {}),
                    clientId: raw.clientId,
                    clientUpdatedAt: raw.clientUpdatedAt,
                    deleted:
                        merged.columns["deleted"] === true ||
                        (merged.columns["deleted"] === undefined && !!cur?.deleted),
                    ...(cur?.["updatedAt"] === undefined ? {} : { updatedAt: this.now() }),
                    seq: ++this.seq
                } as Row
                this.rows.set(raw.clientId, row)
            }
            result.accepted.push(raw.clientId)
            if (merged.adjusted.length > 0 && row) {
                result.adjusted.push({ clientId: raw.clientId, fields: merged.adjusted, server: this.item(row) })
            }
        }
        return { ...result, serverTime: this.now(), ...(this.rules === 2 ? { rules: 2 } : {}) }
    }

    live(): Map<string, Row> {
        return new Map([...this.rows].filter(([, row]) => !row.deleted))
    }
}

const knowsTimes = (client: string) => Number(/^ext\/(\d+)$/.exec(client)?.[1] ?? 0) >= 2

// The account's answers to a device that asks for them over the network; undefined for any other address.
export function accountAnswer(account: FakeAccount, url: URL, init: RequestInit | undefined): unknown {
    const key = `${init?.method ?? "GET"} ${url.pathname}`
    if (key === "GET /api/sync/status") return { userId: "u1", name: "Reader", image: null, itemCount: 0 }
    const client = new Headers(init?.headers).get("X-SH-Sync") ?? ""
    if (key === "GET /api/sync/v2") return account.pull(url.searchParams.get("cursor"), client)
    if (key !== "POST /api/sync/v2") return undefined
    return account.apply((JSON.parse(String(init!.body)) as { items: Item[] }).items, client)
}
