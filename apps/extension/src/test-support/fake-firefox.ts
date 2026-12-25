import { vi } from "vitest"
import { moveClockTo } from "./skip-pauses"
import { quiet, startWorker, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// How Firefox ends what the background has begun, for the whole-worker tests. Read in its source (ext-alarms.js,
// ExtensionParent.sys.mjs and ext-backgroundPage.js), not measured in a running one.

const HOUR = 60 * 60_000
export const FIREFOX_STOPS_AFTER_MS = 30_000

// These never leave the extension's own process, so Firefox does not count them.
const NOT_COUNTED = /^(storage\.local|runtime\.(sendMessage|getURL|getManifest))/

// From here on, the longest time in which the background neither got an event nor called the browser. Past
// FIREFOX_STOPS_AFTER_MS it would have been stopped.
export function watchSilence(): () => number {
    let last = Date.now()
    let longest = 0
    const heard = () => {
        longest = Math.max(longest, Date.now() - last)
        last = Date.now()
    }
    const watch = (target: object, path: string): object =>
        new Proxy(target, {
            get(inner, key) {
                const value = Reflect.get(inner, key) as unknown
                if (typeof key === "symbol") return value
                const at = path ? `${path}.${key}` : key
                if (NOT_COUNTED.test(at)) return value
                return value !== null && (typeof value === "object" || typeof value === "function")
                    ? watch(value as object, at)
                    : value
            },
            apply(inner, self, args: unknown[]) {
                heard()
                return Reflect.apply(inner as (...given: unknown[]) => unknown, self, args)
            }
        })
    vi.stubGlobal("browser", watch((globalThis as unknown as { browser: object }).browser, ""))
    return () => {
        heard()
        return longest
    }
}

type Alarm = { at: number; delayInMinutes?: number; periodInMinutes?: number }
type Load = () => Promise<unknown>

// One browser over many days. Its alarms are gone each time it closes.
export class FakeFirefox {
    readonly alarms = new Map<string, Alarm>()
    // Every alarm that rang, and when.
    readonly rang: { name: string; at: number }[] = []
    readonly apis = {
        "alarms.get": async (name: string) => this.alarms.get(name),
        "alarms.create": async (name: string, { delayInMinutes, periodInMinutes }: Omit<Alarm, "at">) => {
            const at = Date.now() + (delayInMinutes ?? periodInMinutes ?? 0) * 60_000
            this.alarms.set(name, {
                at,
                ...(delayInMinutes === undefined ? {} : { delayInMinutes }),
                ...(periodInMinutes === undefined ? {} : { periodInMinutes })
            })
        },
        "alarms.clear": async (name: string) => this.alarms.delete(name)
    }

    constructor(
        private readonly load: Load,
        private readonly web: Web,
        private readonly browserApis: Record<string, unknown> = {}
    ) {}

    // The browser starts at `at`, with what the device held. It tells the background of `events` as soon as that listens.
    async start(
        device: SavedDevice | undefined,
        at?: number,
        ...events: [event: string, detail?: unknown][]
    ): Promise<WholeWorker> {
        this.alarms.clear()
        const told = events.map(([event, detail]) => [
            `${event}.addListener`,
            (listener: (detail: unknown) => void) => void setTimeout(() => listener(detail))
        ])
        // startWorker starts a saved device an hour later.
        const then = device && at !== undefined ? { ...device, at: at - HOUR } : device
        return startWorker(this.load, this.web, then, {
            ...this.apis,
            ...this.browserApis,
            ...(Object.fromEntries(told) as Record<string, unknown>)
        })
    }

    // The browser stays open for so long, with nobody using it. What is due rings.
    async stayOpen(worker: WholeWorker, minutes: number): Promise<void> {
        const until = Date.now() + minutes * 60_000
        for (;;) {
            const [next] = [...this.alarms].filter(([, { at }]) => at <= until).sort(([, a], [, b]) => a.at - b.at)
            if (!next) break
            const [name, alarm] = next
            if (alarm.at > Date.now()) moveClockTo(alarm.at)
            if (alarm.periodInMinutes === undefined) this.alarms.delete(name)
            else this.alarms.set(name, { ...alarm, at: Date.now() + alarm.periodInMinutes * 60_000 })
            this.rang.push({ name, at: Date.now() })
            await worker.tell("alarms.onAlarm", { name })
        }
        if (Date.now() < until) moveClockTo(until)
        await quiet()
    }
}
