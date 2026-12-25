export const WAITING_UPDATE_KEY = "waitingUpdate"

// Kept in storage.session, which ends with this version: a mark can never outlive its update and cause another reload.
// One that cannot be stored leaves the update waiting for the browser to restart.
export async function noteWaitingUpdate({ version }: { version: string }): Promise<void> {
    await browser.storage.session.set({ [WAITING_UPDATE_KEY]: version })
}

// The version that is downloaded and held back.
export async function waitingUpdate(): Promise<string | undefined> {
    const version = (await browser.storage.session.get(WAITING_UPDATE_KEY))[WAITING_UPDATE_KEY]
    return typeof version === "string" ? version : undefined
}

let stopping = false

// Firefox takes the stop back when something comes in meanwhile: a chapter is opened, a button in the panel is pressed.
export function stopTakenBack(): void {
    stopping = false
}

// Firefox installs a held back update only on a reload or when the browser restarts. This runs when it is about to stop
// the idle background: what still runs then ends in the same second anyway, unless the stop is taken back. A reload
// would close an open StoryHoard page and lose what is typed there, so with one open, or when that cannot be told, the
// next sleep tries again. So it does while a hidden tab of ours is open: a reload forgets which tabs are ours, and
// nothing would close that one.
export async function installBeforeSleep(hiddenTabOpen: () => boolean, keepNotice: () => Promise<void>): Promise<void> {
    stopping = true
    if (!(await waitingUpdate())) return
    await keepNotice()
    const open = await browser.runtime.getContexts({})
    if (!stopping || hiddenTabOpen() || open.some(({ contextType }) => contextType !== "BACKGROUND")) return
    browser.runtime.reload()
}

const LOOK_AGAIN_MS = 500
const LOOKS = 60
const REOPEN_KEY = "reopenAfterUpdate"
const REOPEN_WITHIN_MS = 10 * 60_000

let busy = 0

// Counts the work a reload would cut off: what a page asked for and is not answered yet (an import, a restore, a sync),
// a chapter visit that is being recorded, and what an alarm began.
export async function whileBusy<T>(run: () => Promise<T>): Promise<T> {
    busy++
    try {
        return await run()
    } finally {
        busy--
    }
}

// The app's "Update now". The reload would cut off what still runs, so it waits for that, and gives up after half a
// minute. `stopLongWork` asks the work that can go on later to stop, and says whether any of it still runs.
export async function installNow(
    stopLongWork: () => boolean,
    keepNotice: () => Promise<void>
): Promise<{ started: boolean }> {
    if (!(await waitingUpdate())) return { started: false }
    for (let looks = 1; stopLongWork() || busy > 0; looks++) {
        if (looks > LOOKS) return { started: false }
        await new Promise(resolve => setTimeout(resolve, LOOK_AGAIN_MS))
    }
    await Promise.all([keepNotice(), browser.storage.local.set({ [REOPEN_KEY]: Date.now() })])
    browser.runtime.reload()
    return { started: true }
}

// The reload closed the app the reader was in. An installation that failed must not open it days later.
export async function reopenAfterUpdate(): Promise<void> {
    const askedAt = (await browser.storage.local.get(REOPEN_KEY))[REOPEN_KEY]
    if (typeof askedAt !== "number") return
    await browser.storage.local.remove(REOPEN_KEY)
    if (Date.now() - askedAt < REOPEN_WITHIN_MS) await browser.tabs.create({ url: browser.runtime.getURL("/app.html") })
}
