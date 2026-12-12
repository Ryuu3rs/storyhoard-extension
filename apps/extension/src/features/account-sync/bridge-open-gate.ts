// Gate for the weeb.ltd bridge's storyhoard:open event. Each open adds a library row, runs a search
// and opens a tab, so a page that fires the event in a loop (a bug, or injected script on the site)
// must not be able to flood the user. An open needs a recent user gesture where the browser can
// report one, at most one goes through per OPEN_INTERVAL_MS, and the same title fired again within
// REPEAT_WINDOW_MS (a double click, a re-render re-dispatching) is dropped. An open that failed may be tried
// again sooner, but never within OPEN_INTERVAL_MS of the last one.
const OPEN_INTERVAL_MS = 3000
const REPEAT_WINDOW_MS = 30_000

export type OpenPayload = { anilistId: number; title: string }

const keyOf = (payload: OpenPayload) => `${payload.anilistId}\u0000${payload.title}`

export function createOpenGate(now: () => number = Date.now) {
    let lastAt = Number.NEGATIVE_INFINITY
    let lastKey: string | undefined
    // userActive is navigator.userActivation?.isActive: undefined where the API is missing, so older
    // browsers still work under the throttle alone.
    const allow = (payload: OpenPayload, userActive: boolean | undefined): boolean => {
        if (userActive === false) return false
        const at = now()
        const key = keyOf(payload)
        if (at - lastAt < OPEN_INTERVAL_MS) return false
        if (key === lastKey && at - lastAt < REPEAT_WINDOW_MS) return false
        lastAt = at
        lastKey = key
        return true
    }
    const failed = (payload: OpenPayload): void => {
        if (lastKey === keyOf(payload)) lastKey = undefined
    }
    return Object.assign(allow, { failed })
}
