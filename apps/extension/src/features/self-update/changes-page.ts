import { getSettings } from "../../settings"

const SEEN_KEY = "changesSeenFor"

export const changesUrl = (version: string): string =>
    `https://github.com/Ryuu3rs/storyhoard-extension/releases/tag/v${version}`

// A first install has nothing to show, and neither has a reload of it by hand.
export const noteFirstVersion = (): Promise<void> =>
    browser.storage.local.set({ [SEEN_KEY]: browser.runtime.getManifest().version })

// Every update passes here, wanted or not: an extension reloaded by hand reports an update too, and only the version
// kept from the last time tells that nothing is new. It is kept before the page opens, so a start that is cut off never
// opens it again. The page opens behind the one being read.
export async function showChangesAfterUpdate(): Promise<void> {
    const { version } = browser.runtime.getManifest()
    if ((await browser.storage.local.get(SEEN_KEY))[SEEN_KEY] === version) return
    await browser.storage.local.set({ [SEEN_KEY]: version })
    if ((await getSettings()).showChangesAfterUpdate)
        await browser.tabs.create({ url: changesUrl(version), active: false })
}
