import { vi } from "vitest"
import type { HandlerContext } from "../background/handler-types"

const fromPage = { sender: { url: "chrome-extension://storyhoard/app.html" } } as unknown as HandlerContext

// The background's own handlers for sites over a fake database, so what a mounted page is told follows the stored
// sites, the reader's choices and the access held. The test stubs `browser`, permissions and storage included, and
// imports "fake-indexeddb/auto" before anything else.
export async function siteBackground() {
    async function start() {
        vi.resetModules()
        const { addSourceHandlers } = await import("../features/sources/add-source-handlers")
        const { fixItHandlers } = await import("../features/sources/fix-it-handlers")
        return {
            handlers: { ...addSourceHandlers, ...fixItHandlers },
            arch: await import("../features/sources/arch-sources"),
            approvals: await import("../features/sources/site-approvals"),
            ready: await import("../background/user-sources-ready"),
            protectedStore: await import("../core/protected-store"),
            rows: await import("../core/repositories/sources"),
            db: (await import("../core/db/database")).db
        }
    }
    let worker = await start()
    // As the background does on every permission change.
    const note = () => void worker.approvals.noteSiteAccess().catch(() => undefined)
    browser.permissions.onAdded.addListener(note)
    browser.permissions.onRemoved.addListener(note)
    await worker.protectedStore.setProtected("approvedSiteOrigins", [])
    const register = () => worker.arch.resyncStoredArchProfiles()
    await worker.ready.beginUserSourcesInit(register)

    return {
        get worker() {
            return worker
        },
        // Undefined for a request it does not know.
        answer: async (request: { type: string }): Promise<unknown> => {
            const handler = worker.handlers[request.type as keyof typeof worker.handlers]
            if (!handler) return undefined
            try {
                return { ok: true, data: await handler(request as never, fromPage) }
            } catch (error) {
                return { ok: false, error: { code: "REQUEST_FAILED", message: String(error) } }
            }
        },
        // The browser stopped the worker and started it again: only what is stored is left.
        async restart(): Promise<void> {
            worker = await start()
            await worker.ready.beginUserSourcesInit(register)
        },
        // A site the reader added, read on its bare address and, with `www`, that one too.
        async follow(host: string, { www = false, chosen = true } = {}): Promise<void> {
            const domains = www ? [host, `www.${host}`] : [host]
            const origins = domains.map(domain => `https://${domain}/*`)
            const profile = {
                profileFormat: 2,
                id: host,
                name: "Added Site",
                engine: "generic",
                origin: `https://${host}`,
                domains,
                languages: ["en"],
                capabilities: ["chapters", "manga"],
                requestRateLimit: { requests: 3, intervalMs: 1000 },
                origins,
                match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
                series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
                list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
            }
            await worker.rows.putArchProfile(host, profile, "user")
            if (chosen) await worker.approvals.approveSiteOrigins(origins)
            await register()
        }
    }
}
