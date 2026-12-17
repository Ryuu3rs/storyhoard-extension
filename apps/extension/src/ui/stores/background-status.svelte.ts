import { onBackgroundReach, sendRuntimeMessage } from "../../runtime"

export const BACKGROUND_DOWN_NOTICE =
    "StoryHoard did not start properly. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

// Worker startup opens its source gate after at most 5 s, so a page that has heard nothing by then is not
// waiting on a slow start.
export const BACKGROUND_PROBE_TIMEOUT_MS = 15_000

// Whether the background answers this page. While it does not, a page shows one notice instead of its content:
// a library that could not be read must never look like an empty library, or a user may remove the extension
// and with it the data that was there all along.
class BackgroundStatusStore {
    // The browser said nobody is listening. Kept until the page is reloaded: what the page loaded before is
    // its empty defaults, not the user's data.
    #unreachable = $state(false)
    // The startup probe had no answer in time. Any later answer clears it.
    #silent = $state(false)
    readonly down = $derived(this.#unreachable || this.#silent)

    constructor() {
        onBackgroundReach(answered => {
            if (answered) this.#silent = false
            else this.#unreachable = true
        })
    }

    // One small request the page needs anyway. Resolves once it is answered, refused, or out of time.
    async check(timeoutMs = BACKGROUND_PROBE_TIMEOUT_MS): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined
        let answered = false
        const probe = sendRuntimeMessage({ type: "settings:get" }).then(
            () => (answered = true),
            () => (answered = true)
        )
        const timeout = new Promise<void>(resolve => {
            timer = setTimeout(() => {
                if (!answered) this.#silent = true
                resolve()
            }, timeoutMs)
        })
        await Promise.race([probe, timeout])
        clearTimeout(timer)
    }
}

export const backgroundStatus = new BackgroundStatusStore()
