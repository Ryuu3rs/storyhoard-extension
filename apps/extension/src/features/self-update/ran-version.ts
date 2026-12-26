const RAN_KEY = "ranVersion"
const COPY_TRIES = 3

// How far the steps after the update to `version` got. `tries`: how often its safety copy was begun. `backedUp`: whether
// that copy is there, once this is known. `done`: nothing is left.
export type RanVersion = { version: string; tries?: number; backedUp?: boolean; done?: boolean }

const save = (ran: RanVersion) => browser.storage.local.set({ [RAN_KEY]: ran })

// Firefox says "update" only when one goes in while the browser is open. One that was held back until the browser starts
// again goes in without a word, and 0.35.3 holds every update back. So the version that ran last is kept, and each start
// of the background compares. 0.35.3 and older versions kept none: with titles in the library one of them ran before,
// without titles this is a first install, or the reader has emptied everything.
export async function updateLeft(hasTitles: () => Promise<boolean>): Promise<RanVersion | undefined> {
    const ran = (await browser.storage.local.get(RAN_KEY))[RAN_KEY] as RanVersion | undefined
    const { version } = browser.runtime.getManifest()
    if (ran?.version === version) return ran.done ? undefined : ran
    if (ran || (await hasTitles())) return { version }
    await save({ version, done: true })
    return undefined
}

// The safety copy, then what a new version changes in the library. In Firefox each step is stored, so a background that
// is stopped in between goes on at its next start. It does not copy again then: only the newest copies are kept, and the
// one made before any change must not be pushed out. A copy that stops the background each time is given up.
export async function finishUpdate(
    left: RanVersion,
    copy: () => Promise<unknown>,
    change: (backedUp: boolean) => Promise<unknown>
): Promise<void> {
    let ran = left
    const note = async (step: Partial<RanVersion>) => {
        ran = { ...ran, ...step }
        if (import.meta.env.BROWSER === "firefox") await save(ran)
    }
    if (ran.backedUp === undefined) {
        const tries = (ran.tries ?? 0) + 1
        await note({ tries })
        const copied = async () => {
            await copy()
            return true
        }
        await note({ backedUp: tries <= COPY_TRIES && (await copied().catch(() => false)) })
    }
    await change(ran.backedUp === true)
    await note({ done: true })
}
