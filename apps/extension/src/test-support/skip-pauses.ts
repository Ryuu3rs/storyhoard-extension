// Lets a test run through the pauses the code takes (between two requests, before a retry, while a page settles)
// without sitting them out. The pauses still end in the order they fall due, each one only once the database work
// under way has finished, and the clock moves on by what was left of it, so code that reads the time sees the pause
// as taken. An interval ticks once more each time the clock has moved past its next tick that way.

const SHORTEST_PAUSE_MS = 50
// fake-indexeddb runs every request and transaction step in a setImmediate, so turns of the event loop that start
// none mean no database work is under way.
const QUIET_TURNS = 5

const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    setImmediate: globalThis.setImmediate,
    now: Date.now.bind(Date)
}

type Pause = { due: number; run: () => void }
const pauses = new Set<Pause>()
type Interval = { due: number; every: number; run: () => void }
const intervals = new Map<ReturnType<typeof setInterval>, Interval>()
let skippedMs = 0
let started = 0
let longestPause: number | undefined
let ending = false
// Limits whose time is over and that wait for the database work under way.
const overdue = new Set<unknown>()
// Timers that keep their real length and have not ended.
const timers = new Set<ReturnType<typeof setTimeout>>()

const clock = () => real.now() + skippedMs

async function quietOr(isOver: () => boolean): Promise<void> {
    for (let turns = 0; turns < QUIET_TURNS && !isOver(); ) {
        const before = started
        await new Promise<void>(resolve => real.setImmediate(resolve))
        turns = started === before ? turns + 1 : 0
    }
}

// Settles once no database work is under way. Work that only waits, on a pause or on the test itself, does not count.
export const databaseQuiet = (): Promise<void> => quietOr(() => false)

const nextPause = () => [...pauses].reduce<Pause | undefined>((a, b) => (a && a.due <= b.due ? a : b), undefined)

async function endPauses(): Promise<void> {
    if (ending) return
    ending = true
    while (pauses.size > 0) {
        await quietOr(() => (nextPause()?.due ?? 0) <= clock())
        const pause = nextPause()
        if (!pause) break
        pauses.delete(pause)
        skippedMs += Math.max(0, pause.due - clock())
        for (const interval of intervals.values()) {
            if (interval.due > clock()) continue
            interval.due = clock() + interval.every
            queueMicrotask(interval.run)
        }
        // Not called here: what it throws must surface as it would from a real timer.
        queueMicrotask(pause.run)
    }
    ending = false
}

function startTimer(run: () => unknown, ms: number) {
    const timer = real.setTimeout(() => {
        timers.delete(timer)
        run()
    }, ms)
    timers.add(timer)
    return timer
}

// Ends every timer without running it, as it goes for those of a background the browser stops.
export function dropTimers(): void {
    pauses.clear()
    overdue.clear()
    for (const timer of timers) real.clearTimeout(timer)
    timers.clear()
    for (const timer of intervals.keys()) real.clearInterval(timer)
    intervals.clear()
}

// A process that got no time from a busy computer finds its limits over before it could do the work they limit. So a
// limit counts only once no database work is under way: what hangs is still ended.
function setLimit(run: (...args: unknown[]) => void, ms: number, args: unknown[]) {
    const timer = startTimer(async () => {
        overdue.add(timer)
        await quietOr(() => !overdue.has(timer))
        // Not called here: what it throws must surface as it would from a real timer.
        if (overdue.delete(timer)) queueMicrotask(() => run(...args))
    }, ms)
    return timer
}

// Skips every setTimeout of up to `longestMs` for the rest of the test file. Longer ones, such as the limit on a
// request, keep their real length, and so do waits too short to matter.
export function skipPauses(longestMs: number): void {
    const installed = longestPause !== undefined
    longestPause = longestMs
    if (installed) return
    globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
        if (ms < SHORTEST_PAUSE_MS) return startTimer(() => run(...args), ms)
        if (ms > longestPause!) return setLimit(run, ms, args)
        const pause: Pause = { due: clock() + ms, run: () => run(...args) }
        pauses.add(pause)
        void endPauses()
        return pause
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((timer: unknown) => {
        overdue.delete(timer)
        timers.delete(timer as ReturnType<typeof setTimeout>)
        if (!pauses.delete(timer as Pause)) real.clearTimeout(timer as Parameters<typeof clearTimeout>[0])
    }) as typeof clearTimeout
    globalThis.setInterval = ((run: (...args: unknown[]) => void, every = 0, ...args: unknown[]) => {
        const timer = real.setInterval(run, every, ...args)
        intervals.set(timer, { due: clock() + every, every, run: () => run(...args) })
        return timer
    }) as unknown as typeof setInterval
    globalThis.clearInterval = ((timer: ReturnType<typeof setInterval>) => {
        intervals.delete(timer)
        real.clearInterval(timer)
    }) as typeof clearInterval
    globalThis.setImmediate = ((run: (...args: unknown[]) => void, ...args: unknown[]) => {
        started++
        return real.setImmediate(run, ...args)
    }) as typeof setImmediate
    Date.now = clock
}

// After skipPauses, sets the clock those tests read. It goes on from there.
export function moveClockTo(time: number): void {
    skippedMs = time - real.now()
}
