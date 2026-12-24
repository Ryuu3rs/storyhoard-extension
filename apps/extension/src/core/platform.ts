// Firefox for Android shows every tab an extension opens in the reader's own tab tray, so nothing opens one there
// unless the reader asked for it.
export async function onAndroid(): Promise<boolean> {
    try {
        return (await browser.runtime.getPlatformInfo()).os === "android"
    } catch {
        return false
    }
}
