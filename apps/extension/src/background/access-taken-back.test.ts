import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { expect, it, vi } from "vitest"
import { fakePermissions } from "../test-support/fake-permissions"

const ONE = "https://one.example/*"
const TWO = "https://two.example/*"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

// Storage and permissions answer; every other browser API accepts any call and answers with nothing.
const permissions = fakePermissions("chromium")
const nothing: unknown = new Proxy(function () {}, {
    get: (_target, key) => (key === "then" || typeof key === "symbol" ? undefined : nothing),
    apply: () => Promise.resolve(undefined)
})
vi.stubGlobal(
    "browser",
    new Proxy({} as Record<string, unknown>, {
        get: (_target, key) =>
            key === "permissions"
                ? permissions.api
                : key === "storage"
                  ? { local: fakeBrowser.storage.local, onChanged: nothing }
                  : nothing
    })
)

it("forgets the choice of a site as soon as its access is taken back in the browser settings", async () => {
    for (const level of ["debug", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    const { approveSiteOrigins } = await import("../features/sources/site-approvals")
    const { getProtected } = await import("../core/protected-store")
    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    main()
    // The start looks at the access held too, so it has to be over first.
    const { userSourcesReady } = await import("./user-sources-ready")
    await userSourcesReady()
    permissions.allow(ONE, TWO)
    await approveSiteOrigins([ONE, TWO])

    permissions.change(now => now.delete(TWO))
    await vi.waitFor(async () => expect(await getProtected("approvedSiteOrigins")).toEqual([ONE]))
}, 60_000)
