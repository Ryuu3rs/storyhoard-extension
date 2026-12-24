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

// Firefox installs a held back update only on a reload or when the browser restarts. This runs when it is about to stop
// the idle background: what still runs then ends in the same second anyway. A reload would close an open StoryHoard page
// and lose what is typed there, so with one open, or when that cannot be told, the next sleep tries again.
export async function installBeforeSleep(): Promise<void> {
    if (!(await waitingUpdate())) return
    const open = await browser.runtime.getContexts({})
    if (open.every(({ contextType }) => contextType === "BACKGROUND")) browser.runtime.reload()
}
