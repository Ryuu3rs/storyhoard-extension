// How well each added site's chapter list has been reading, measured from its own update-check results. Kept
// apart from the update status, which each run replaces or merges: health needs the runs before this one.

export const PROFILE_HEALTH_KEY = "profileHealth"

export type ProfileHealthState = "healthy" | "degraded" | "broken"

export type ProfileHeal = { at: number; ok: boolean; message?: string; rolledBack?: boolean }

export type ProfileHealth = {
    state: ProfileHealthState
    badRuns: number
    degradedSince?: number
    lastRunAt: number
    // The titles, by id, whose lists end early because the addresses their pages name for them did not answer, since
    // one of the site last did.
    behind?: string[]
    // Those whose list was empty or short when it was last read, since the last run that spoke for the site.
    bad?: string[]
    heal?: ProfileHeal
    healedAt?: number
    runsSinceHeal?: number
}

// One source in one update-check run: titles whose list was read, and of those how many came back empty or short.
export type ProfileRunObservation = {
    checked: number
    empty: number
    short: number
    // The same by title: whether its list was empty or short.
    isBad?: Record<string, boolean>
    // The titles behind after the run, out of so many of the site, and whether the address of one was asked in it.
    behind?: { ids: string[]; of: number; isAsked: boolean }
}

const DAY_MS = 24 * 60 * 60 * 1000
const BAD_RUNS_TO_DEGRADE = 2
const BROKEN_AFTER_MS = 7 * DAY_MS
// A degraded site is still read, but on scheduled runs only once a day, so it stops costing every run. The same for a
// title by itself. An hour less: a run is noted when it ends, and with a daily schedule the next one would always come
// just too early.
export const SLOW_LANE_MS = DAY_MS - 60 * 60 * 1000
// Checks that follow each other sooner than this can all meet one short time that a site is away. An hour less than
// half a day, for a check twice a day.
const SAME_TIME_AWAY_MS = 11 * 60 * 60 * 1000
// A healed list that goes bad again this soon was the wrong list, so the one before it comes back.
const ROLLBACK_WINDOW_RUNS = 3

const count = (value: number): number => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

export function nextProfileHealth(
    previous: ProfileHealth | undefined,
    observation: ProfileRunObservation,
    now: number
): ProfileHealth | undefined {
    const checked = count(observation.checked)
    const { behind } = observation
    if (checked === 0 && !behind?.ids.length && !previous?.behind) return previous
    const { behind: _before, ...base }: ProfileHealth = previous ?? { state: "healthy", badRuns: 0, lastRunAt: now }
    // A site that shows no list at all any more is marked for that, whoever was behind before.
    const isBlank = checked > 1 && count(observation.empty) >= checked
    if (behind?.ids.length && !isBlank) Object.assign(base, { behind: behind.ids })
    const { isBad: lists = {} } = observation
    const badNow = [
        ...(base.bad ?? []).filter(id => lists[id] === undefined),
        ...Object.keys(lists).filter(id => lists[id])
    ]
    if (badNow.length > 0) base.bad = badNow
    else delete base.bad
    const isHealthy = base.state === "healthy"
    const isBad = checked > 0 && count(observation.empty) + count(observation.short) >= Math.min(2, checked)
    // Judged by all of the site's titles, because a check can hold only some of them. While too many are behind, lists
    // that are whole without an address do not clear the site, and only a check that asked for one speaks against it.
    const isBehind = !!behind && behind.ids.length >= Math.min(2, behind.of)
    const bad = isBad || (isBehind && behind.isAsked && !(isHealthy && wasJustBad(base, now)))
    if (!bad && (isBehind || checked === 0)) return isHealthy || !isBehind ? base : { ...base, lastRunAt: now }
    const { degradedSince: _since, runsSinceHeal: _runs, ...rest } = base
    const runsSinceHeal = base.runsSinceHeal === undefined ? undefined : base.runsSinceHeal + 1
    const next: ProfileHealth = {
        ...rest,
        lastRunAt: now,
        ...(runsSinceHeal !== undefined && runsSinceHeal <= ROLLBACK_WINDOW_RUNS ? { runsSinceHeal } : {})
    }
    if (!bad) {
        delete next.bad
        return { ...next, state: "healthy", badRuns: 0 }
    }
    const badRuns = base.badRuns + 1
    if (badRuns < BAD_RUNS_TO_DEGRADE) return { ...next, state: "healthy", badRuns }
    const wasDegraded = !isHealthy && base.degradedSince !== undefined && base.degradedSince <= now
    const degradedSince = wasDegraded ? base.degradedSince! : now
    return {
        ...next,
        state: now - degradedSince >= BROKEN_AFTER_MS ? "broken" : "degraded",
        badRuns,
        degradedSince
    }
}

// True when this run took a freshly healed source out of healthy: the heal's list is undone.
export function profileHealthNeedsRollBack(
    previous: ProfileHealth | undefined,
    next: ProfileHealth | undefined
): boolean {
    return (
        previous?.state === "healthy" &&
        next !== undefined &&
        next.state !== "healthy" &&
        next.runsSinceHeal !== undefined &&
        next.heal?.ok === true
    )
}

export function isDegradedHealth(record: ProfileHealth | undefined): boolean {
    return record?.state === "degraded" || record?.state === "broken"
}

// Whether a scheduled run leaves a title of a degraded or broken source alone, because it was read in the last day. Only
// the titles that spoke against the source are left alone, each since its own last check: those with a bad list, and
// those behind when there are two or more. The others keep their usual turn, since a few titles can be broken on a site
// that works. A record that names none of them holds all titles, since the last run that read the source.
export function inSlowLane(
    record: ProfileHealth | undefined,
    now: number,
    id: string,
    checkedAt: number | undefined
): boolean {
    if (!record || !isDegradedHealth(record)) return false
    const { behind = [], bad = [], lastRunAt } = record
    const own = behind.length > 1 ? [...behind, ...bad] : bad
    const isOwn = own.length > 0
    if (isOwn && !own.includes(id)) return false
    const since = now - (isOwn ? (checkedAt ?? -Infinity) : lastRunAt)
    return since >= 0 && since < SLOW_LANE_MS
}

// The last run was a bad one, a short time ago.
const wasJustBad = ({ badRuns, lastRunAt }: ProfileHealth, now: number): boolean =>
    badRuns > 0 && Math.abs(now - lastRunAt) < SAME_TIME_AWAY_MS

const STATES = new Set<string>(["healthy", "degraded", "broken"])
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0

function sanitizeHeal(value: unknown): ProfileHeal | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const { at, ok, message, rolledBack } = value as Record<string, unknown>
    if (!isTime(at) || typeof ok !== "boolean") return undefined
    return {
        at,
        ok,
        ...(typeof message === "string" ? { message: message.slice(0, 300) } : {}),
        ...(rolledBack === true ? { rolledBack: true } : {})
    }
}

const idsOf = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.filter(id => typeof id === "string") : undefined

function sanitizeRecord(value: unknown): ProfileHealth | undefined {
    if (typeof value !== "object" || value === null) return undefined
    const raw = value as Record<string, unknown>
    if (typeof raw["state"] !== "string" || !STATES.has(raw["state"])) return undefined
    if (!isTime(raw["badRuns"]) || !isTime(raw["lastRunAt"])) return undefined
    const heal = sanitizeHeal(raw["heal"])
    const [behind, bad] = [idsOf(raw["behind"]), idsOf(raw["bad"])]
    return {
        state: raw["state"] as ProfileHealthState,
        badRuns: Math.floor(raw["badRuns"]),
        lastRunAt: raw["lastRunAt"],
        ...(isTime(raw["degradedSince"]) ? { degradedSince: raw["degradedSince"] } : {}),
        ...(behind ? { behind } : {}),
        ...(bad ? { bad } : {}),
        ...(heal ? { heal } : {}),
        ...(isTime(raw["healedAt"]) ? { healedAt: raw["healedAt"] } : {}),
        ...(isTime(raw["runsSinceHeal"]) ? { runsSinceHeal: Math.floor(raw["runsSinceHeal"]) } : {})
    }
}

export function sanitizeProfileHealth(value: unknown): Record<string, ProfileHealth> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
    const kept: Record<string, ProfileHealth> = {}
    for (const [id, record] of Object.entries(value)) {
        const clean = sanitizeRecord(record)
        if (clean) kept[id] = clean
    }
    return kept
}

export async function readProfileHealth(): Promise<Record<string, ProfileHealth>> {
    const stored = await browser.storage.local.get(PROFILE_HEALTH_KEY).catch(() => ({}))
    return sanitizeProfileHealth((stored as Record<string, unknown>)[PROFILE_HEALTH_KEY])
}

async function updateProfileHealth(
    change: (records: Record<string, ProfileHealth>) => Record<string, ProfileHealth>
): Promise<void> {
    const next = change(await readProfileHealth())
    await browser.storage.local.set({ [PROFILE_HEALTH_KEY]: next })
}

// Folds one update-check run into the stored records. A source this run pushed out of healthy within a few
// runs of a heal gets its earlier list back through rollBack, and the record says so.
export async function recordProfileRuns(
    observations: ReadonlyMap<string, ProfileRunObservation>,
    now: number,
    rollBack: (sourceId: string) => Promise<boolean>
): Promise<void> {
    if (observations.size === 0) return
    const records = await readProfileHealth()
    const rolledBack = new Set<string>()
    for (const [sourceId, observation] of observations) {
        const previous = records[sourceId]
        const next = nextProfileHealth(previous, observation, now)
        if (!next) continue
        records[sourceId] = next
        if (profileHealthNeedsRollBack(previous, next) && (await rollBack(sourceId).catch(() => false))) {
            rolledBack.add(sourceId)
        }
    }
    await updateProfileHealth(current => {
        const merged = { ...current }
        for (const sourceId of observations.keys()) {
            const record = records[sourceId]
            if (!record) continue
            if (rolledBack.has(sourceId)) {
                const { runsSinceHeal: _done, ...rest } = record
                merged[sourceId] = { ...rest, heal: { ...(record.heal ?? { at: now, ok: true }), rolledBack: true } }
            } else {
                merged[sourceId] = record
            }
        }
        return merged
    })
}

// What the last try to repair a source's list from the user's visit came to.
export async function recordHealAttempt(sourceId: string, now: number, failure: string | undefined): Promise<void> {
    await updateProfileHealth(records => {
        const previous = records[sourceId] ?? { state: "degraded", badRuns: 0, lastRunAt: now }
        if (failure !== undefined) {
            return { ...records, [sourceId]: { ...previous, heal: { at: now, ok: false, message: failure } } }
        }
        const { degradedSince: _since, behind: _behind, bad: _bad, ...rest } = previous
        return {
            ...records,
            [sourceId]: {
                ...rest,
                state: "healthy",
                badRuns: 0,
                heal: { at: now, ok: true },
                healedAt: now,
                runsSinceHeal: 0
            }
        }
    })
}

export async function forgetProfileHealth(sourceId: string): Promise<void> {
    await updateProfileHealth(({ [sourceId]: _gone, ...rest }) => rest)
}
