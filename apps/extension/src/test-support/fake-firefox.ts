import { vi } from "vitest"
import { startWorker, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// How Firefox starts and stops the background, for the whole-worker tests. Read in its source (ext-runtime.js,
// ExtensionParent.sys.mjs and ext-backgroundPage.js) and seen in a running Firefox 150: when it stops the background,
// what keeps it awake, and an update at a browser start (firefox-update-at-start.js in tooling/browser-tests).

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

// The browser starts at `at`, with what the device held. It tells the background of `events` as soon as that listens.
export function startFirefox(
    load: () => Promise<unknown>,
    web: Web,
    { device, at, apis = {} }: { device?: SavedDevice | undefined; at?: number; apis?: Record<string, unknown> },
    ...events: [event: string, detail?: unknown][]
): Promise<WholeWorker> {
    const told = events.map(([event, detail]) => [
        `${event}.addListener`,
        (listener: (detail: unknown) => void) => void setTimeout(() => listener(detail))
    ])
    // startWorker starts a saved device an hour later.
    const then = device && at !== undefined ? { ...device, at: at - HOUR } : device
    return startWorker(load, web, then, { ...apis, ...(Object.fromEntries(told) as Record<string, unknown>) })
}
