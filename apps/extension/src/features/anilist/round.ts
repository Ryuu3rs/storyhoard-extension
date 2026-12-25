import type { AniListConfig } from "./anilist"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

// One sync of the whole library. A big one takes far longer than the browser lets the background run, so it is done in
// parts: the place is kept after every finished title, and the next part goes on from there.
export type AniListRound = {
    startedAt: number
    // The titles of a round are fixed when it starts (see RoundTitles): `done` of `total` are gone through.
    done: number
    total: number
    // When a title was last finished.
    at?: number | undefined
    // Titles AniList refused, or never answered about.
    missed: number
    // How often in a row the title at the place got no answer.
    tries: number
    // AniList ids this round put on the reader's list, or found there, that the list read at its start does not have.
    added: number[]
    // Why the last part ended early, and until when the next one waits.
    problem?: "limit" | "offline" | "token" | undefined
    waitUntil?: number | undefined
}

// Kept apart from the round itself, which is written after every title.
export type RoundTitles = {
    startedAt: number
    ids: string[]
    // The AniList ids on the reader's list, read at `listedAt`. Only with membership sync.
    onList?: number[]
    listedAt?: number
}

export type AniListStatus = {
    hasToken: boolean
    autoSync: boolean
    syncMembership: boolean
    statusPush: boolean
    statusPull: boolean
    viewerName?: string
    lastSyncAt?: number
    missed?: number
    round?: { done: number; total: number; at: number }
    problem?: "limit" | "offline" | "token" | "permission"
}

// No wait is longer than an hour: one that looks longer was set before the clock was put back, and is over.
export const waitLeft = (round: AniListRound): number => {
    const left = (round.waitUntil ?? 0) - Date.now()
    return left > HOUR ? 0 : left
}

export const answerStatus = (error: unknown): number | undefined => {
    const status = /AniList API (\d+)/.exec(error instanceof Error ? error.message : "")?.[1]
    return status === undefined ? undefined : Number(status)
}

// The round as it waits after an error, still at the same title. Undefined when AniList did answer, about this title
// only (it does not know it, or refuses the change), or left it without an answer three times: the others can go on.
export function pausedBy(error: unknown, round: AniListRound): AniListRound | undefined {
    const { message, retryAfterMs = MINUTE } = error as { message?: string; retryAfterMs?: number }
    const text = String(message)
    const status = answerStatus(error)
    const wait = (problem: AniListRound["problem"], ms: number, tries = round.tries): AniListRound => ({
        ...round,
        problem,
        tries,
        waitUntil: Date.now() + ms
    })
    if (status === 429) return wait("limit", Math.min(retryAfterMs, HOUR))
    if (status === 401 || /invalid token/i.test(text)) return wait("token", HOUR)
    const aboutTitle =
        status === undefined ? text.startsWith("AniList: ") : status < 500 && status !== 403 && status !== 408
    return aboutTitle || round.tries >= 2 ? undefined : wait("offline", 10 * MINUTE, round.tries + 1)
}

// What the page may know: never the token.
export function aniListStatusOf(config: AniListConfig): AniListStatus {
    const { round } = config
    return {
        hasToken: Boolean(config.token),
        autoSync: config.autoSync,
        syncMembership: config.syncMembership,
        statusPush: config.statusPush ?? false,
        statusPull: config.statusPull ?? false,
        ...(config.token && config.viewerName ? { viewerName: config.viewerName } : {}),
        ...(config.lastSyncAt ? { lastSyncAt: config.lastSyncAt } : {}),
        ...(config.missed ? { missed: config.missed } : {}),
        ...(config.token && round
            ? {
                  round: { done: round.done, total: round.total, at: round.at ?? round.startedAt },
                  ...(round.problem ? { problem: round.problem } : {})
              }
            : {})
    }
}
