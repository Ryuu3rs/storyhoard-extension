import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { updateSettings } from "../../settings"
import { changesUrl, showChangesAfterUpdate } from "./changes-page"

const PAGE = "https://github.com/Ryuu3rs/storyhoard-extension/releases/tag/v"
const opened = vi.fn(async (_tab: { url?: string; active?: boolean }) => ({ id: 1 }))
const runs = (version: string) =>
    vi.spyOn(fakeBrowser.runtime, "getManifest").mockReturnValue({ version, manifest_version: 3, name: "StoryHoard" })

beforeEach(() => {
    fakeBrowser.reset()
    vi.stubGlobal("browser", fakeBrowser)
    opened.mockClear()
    vi.spyOn(fakeBrowser.tabs, "create").mockImplementation(opened as never)
    runs("1.2.3")
})
afterEach(() => vi.unstubAllGlobals())

describe("the page with the changes", () => {
    it("is the release of exactly this version", () => {
        expect(changesUrl("1.2.3")).toBe(`${PAGE}1.2.3`)
    })

    it("stays closed after an update unless the reader asked for it", async () => {
        await showChangesAfterUpdate()
        expect(opened).not.toHaveBeenCalled()
    })

    it("opens once per version, behind the page being read", async () => {
        await updateSettings({ showChangesAfterUpdate: true })
        await showChangesAfterUpdate()
        await showChangesAfterUpdate()
        expect(opened.mock.calls).toEqual([[{ url: `${PAGE}1.2.3`, active: false }]])

        runs("1.3.0")
        await showChangesAfterUpdate()
        expect(opened).toHaveBeenLastCalledWith({ url: `${PAGE}1.3.0`, active: false })
        expect(opened).toHaveBeenCalledTimes(2)
    })

    it("does not open for a version that was already here when the option was turned on", async () => {
        await showChangesAfterUpdate()
        await updateSettings({ showChangesAfterUpdate: true })
        await showChangesAfterUpdate()
        expect(opened).not.toHaveBeenCalled()
    })

    it("is not tried again for the same version when the browser could not open it", async () => {
        await updateSettings({ showChangesAfterUpdate: true })
        opened.mockRejectedValueOnce(new Error("no window"))
        await expect(showChangesAfterUpdate()).rejects.toThrow("no window")
        await showChangesAfterUpdate()
        expect(opened).toHaveBeenCalledTimes(1)
    })
})
