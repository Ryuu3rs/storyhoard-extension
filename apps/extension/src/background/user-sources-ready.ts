// Profile-backed sources (user-added and seeded) live only in memory and are re-registered from
// IndexedDB each time the service worker starts. A worker woken BY a navigation or a message runs the
// event handler immediately, so a handler that consults the source registry before registration has
// finished sees an already-added site as unknown: the chapter is not captured, the panel is not
// injected and the "add" hint is offered again. Handlers await this gate before any source decision.

// A registration that never settles must not stall every handler forever.
const READY_TIMEOUT_MS = 5000

let ready: Promise<void> = Promise.resolve()
// Until a registration starts and succeeds, nothing says the added sources are in the registry.
let registered: Promise<boolean> = Promise.resolve(false)
let atWorkerStart: (() => Promise<unknown>) | undefined

// Start (or restart) registration. Never rejects: a failing registration is logged and the gate
// still opens, so handlers fall back to whatever did register. A run that resolves to false ran but
// did not register the added sources.
export function beginUserSourcesInit(run: () => Promise<unknown>): Promise<void> {
    atWorkerStart ??= run
    let timer: ReturnType<typeof setTimeout> | undefined
    const started = Promise.resolve()
        .then(run)
        .then(
            result => result !== false,
            error => {
                console.error("[StoryHoard] User-source registration failed", error)
                return false
            }
        )
    const timeout = new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS)
    })
    registered = Promise.race([started, timeout]).finally(() => clearTimeout(timer))
    ready = registered.then(() => undefined)
    return ready
}

// The registration of the worker's start once more, for a library that could not be opened then.
export function restartUserSourcesInit(): Promise<void> {
    return atWorkerStart ? beginUserSourcesInit(atWorkerStart) : ready
}

export function userSourcesReady(): Promise<void> {
    return ready
}

// Whether the added sources actually registered: false when registration failed, was still running at the
// timeout, or never started. Work that would remove data for a site it cannot recognise waits on this.
export function userSourcesRegistered(): Promise<boolean> {
    return registered
}
