import type { AniListConfig } from "./anilist"

const SWITCHES = ["syncMembership", "statusPush", "statusPull"] as const
export type AniListSwitch = (typeof SWITCHES)[number]
export const switchedOn = (config: AniListConfig): AniListSwitch[] => SWITCHES.filter(name => config[name])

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
    // How many parts, up to three, began at the place where the round is now and did not get past it. Four: AniList
    // answered something else after that, so this is the last try.
    tries: number
    // The switches that were on for every title so far. One that is on now and is not among them needs all of them again.
    switches: AniListSwitch[]
    // AniList ids this round put on the reader's list, or found there, that the list read at its start does not have.
    added: number[]
    // For each title read or changed here since the round began: when, as it was at the title's turn. One that has a
    // later time by the end of the round gets another turn.
    seen?: Record<string, number>

    // Why the last part ended early, and until when the next one waits.
    problem?: "limit" | "offline" | "token" | undefined
    waitUntil?: number | undefined
}

// Kept apart from the round itself, which is written after every title.
export type RoundTitles = {
    startedAt: number
    ids: string[]
    // The AniList ids on the reader's list. It is asked for once in a round, with membership sync, and `listedAt` says
    // that this is done, also when AniList gave no list.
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

// Why AniList gave no answer. Undefined when it did, about this title only: it does not know it, or refuses the change.
export function problemOf(error: unknown): AniListRound["problem"] {
    const text = String((error as { message?: string }).message)
    const status = answerStatus(error)
    if (status === 429) return "limit"
    if (status === 401 || /invalid token/i.test(text)) return "token"
    const aboutTitle =
        status === undefined ? text.startsWith("AniList: ") : status < 500 && status !== 403 && status !== 408
    return aboutTitle ? undefined : "offline"
}

// The round as it waits after an error, still at the same title. Undefined when the error is about this title only, or
// when it is the third part that got no answer.
export function pausedBy(error: unknown, round: AniListRound): AniListRound | undefined {
    const { retryAfterMs = MINUTE } = error as { retryAfterMs?: number }
    const problem = problemOf(error)
    const wait = (ms: number, tries = 0): AniListRound => ({ ...round, problem, tries, waitUntil: Date.now() + ms })
    if (problem === "limit") return wait(Math.min(retryAfterMs, HOUR))
    if (problem === "token") return wait(HOUR)
    return !problem || round.tries >= 2 ? undefined : wait(10 * MINUTE, round.tries)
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
