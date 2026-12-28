// When the app last began to look through all covers by itself. It does so again when it is opened this long after.
const KEY = "lastCoverBackfillAt"
const EVERY_MS = 8 * 60 * 60_000

const lastPass = async () => (await browser.storage.local.get(KEY))[KEY] as number | undefined

export async function isCoverPassDue(): Promise<boolean> {
    const last = await lastPass()
    return !last || Date.now() - last >= EVERY_MS
}

export const noteCoverPass = () => browser.storage.local.set({ [KEY]: Date.now() })

// A title waits for its site until then, so the next pass is due no later.
export async function dueCoverPassAt(time: number): Promise<void> {
    const last = await lastPass()
    if (last && last > time - EVERY_MS) await browser.storage.local.set({ [KEY]: time - EVERY_MS })
}
