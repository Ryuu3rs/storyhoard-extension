import { BackgroundRequestError, onBackgroundReach, sendRuntimeMessage } from "../../runtime"

export const BACKGROUND_DOWN_NOTICE =
    "StoryHoard did not start properly. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

export const LIBRARY_UNREADABLE_NOTICE =
    "StoryHoard could not open your library. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

// Worker startup opens its source gate after at most 5 s, so a page that has heard nothing by then is not
// waiting on a slow start.
export const BACKGROUND_PROBE_TIMEOUT_MS = 15_000

// After a missed message on a page that had answers, how long until the store asks again by itself, doubling
// up to the last value while the background stays away.
const RECHECK_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000]

// Whether the background answers this page. While it does not, a page shows one notice: a library that could
// not be read must never look like an empty library, or a user may remove the extension and with it the data
// that was there all along.
class BackgroundStatusStore {
    // Some message on this page was answered. Before that, the page holds only its empty defaults.
    #answered = false
    // The browser said nobody is listening before any answer came. Kept until the page is reloaded: what the
    // page loaded before is its empty defaults, not the user's data.
    #unreachable = $state(false)
    // The startup probe had no answer in time. Any later answer clears it.
    #silent = $state(false)
    // A message missed after the page had answers, as when the worker restarts. The next answer clears it.
    #missed = $state(false)
    // The background answered, but its library database did not open.
    #unreadable = $state(false)
    #recheck: ReturnType<typeof setTimeout> | undefined
    #rechecks = 0

    readonly down = $derived(this.#unreachable || this.#silent || this.#missed || this.#unreadable)
    // The page's content is replaced by the notice. A miss after answers leaves it mounted under the notice,
    // so open drawers and half-typed forms survive a worker restart.
    readonly blocking = $derived(this.#unreachable || this.#silent || this.#unreadable)
    readonly notice = $derived(
        this.#unreadable && !(this.#unreachable || this.#silent || this.#missed)
            ? LIBRARY_UNREADABLE_NOTICE
            : BACKGROUND_DOWN_NOTICE
    )

    constructor() {
        onBackgroundReach(answered => {
            if (answered) {
                this.#answered = true
                this.#silent = false
                this.#missed = false
                this.#rechecks = 0
                clearTimeout(this.#recheck)
                this.#recheck = undefined
            } else if (this.#answered) {
                this.#missed = true
                this.#scheduleRecheck()
            } else {
                this.#unreachable = true
            }
        })
    }

    #scheduleRecheck(): void {
        if (this.#recheck !== undefined) return
        const wait = RECHECK_MS[Math.min(this.#rechecks, RECHECK_MS.length - 1)]
        this.#rechecks += 1
        this.#recheck = setTimeout(() => {
            this.#recheck = undefined
            void this.check()
        }, wait)
    }

    // One small request that opens the library database. Resolves once it is answered, refused, or out of time.
    async check(timeoutMs = BACKGROUND_PROBE_TIMEOUT_MS): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined
        let settled = false
        const probe = sendRuntimeMessage({ type: "health:ping" }).then(
            () => {
                settled = true
                this.#unreadable = false
            },
            (error: unknown) => {
                settled = true
                if (error instanceof BackgroundRequestError) this.#unreadable = true
            }
        )
        const timeout = new Promise<void>(resolve => {
            timer = setTimeout(() => {
                if (!settled) {
                    if (this.#answered) {
                        this.#missed = true
                        this.#scheduleRecheck()
                    } else this.#silent = true
                }
                resolve()
            }, timeoutMs)
        })
        await Promise.race([probe, timeout])
        clearTimeout(timer)
    }
}

export const backgroundStatus = new BackgroundStatusStore()
