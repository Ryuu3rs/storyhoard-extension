// Bridge between the weeb.ltd site and the installed extension. Runs ONLY on
// weeb.ltd (and an optional dev origin). Implements the handshake the site half
// (H15, already deployed) expects - keep the attribute + event names and detail
// shapes stable; changing them needs an H-row so WEEB updates in lockstep.
//
//   Announce presence: set document.documentElement.dataset.storyhoard = <version>
//     and data-storyhoard-linked ("1" when an account is linked), and dispatch a
//     window CustomEvent("storyhoard:ready", { detail: { version, linked } }). The
//     dataset attributes are the reliable cross-world channel (they survive the
//     content-script / page isolation that can strip a CustomEvent's detail); the
//     event just wakes a site listener that mounted after we first announced.
//   Re-announce on window "storyhoard:ping" - covers the site mounting after us.
//   Open a title: listen for window CustomEvent("storyhoard:open",
//     { detail: { anilistId, title } }) and relay a validated site:open to the
//     background, which adds the title, opens it, and then looks for a source. The
//     reply can take as long as that search, so the page is not told of it; a failed
//     open only lets the same title be clicked again at once.
//
// Security: no externally_connectable is declared, so this content script is the only
// path a web page can reach the extension, and it only runs on weeb.ltd. A cross-origin
// iframe embedded on the page has its own window and cannot dispatch events into ours,
// so a same-window CustomEvent can only come from weeb.ltd's own page code.

import { createOpenGate, type OpenPayload } from "../src/features/account-sync/bridge-open-gate"

export default defineContentScript({
    matches: [
        "https://weeb.ltd/*",
        ...(import.meta.env.VITE_WEEB_SITE_ORIGIN ? [import.meta.env.VITE_WEEB_SITE_ORIGIN as string] : [])
    ],
    runAt: "document_start",
    async main() {
        const root = document.documentElement
        const version = browser.runtime.getManifest().version
        let linked = false

        function announce() {
            root.dataset.storyhoard = version
            root.dataset.storyhoardLinked = linked ? "1" : "0"
            try {
                window.dispatchEvent(new CustomEvent("storyhoard:ready", { detail: { version, linked } }))
            } catch {
                // detail may not cross the isolated world on some browsers; the dataset
                // attributes above already carry version + linked, so this is best-effort.
            }
        }

        // The site may mount its detector after our first announce; a ping re-announces.
        window.addEventListener("storyhoard:ping", () => announce())

        // Each open adds a row, searches and opens a tab, so it needs a user gesture (where the browser
        // reports one), and repeats and bursts are dropped. See bridge-open-gate.ts.
        const allowOpen = createOpenGate()
        window.addEventListener("storyhoard:open", event => {
            const detail = (event as CustomEvent).detail as { anilistId?: unknown; title?: unknown } | undefined
            const anilistId = Number(detail?.anilistId)
            if (!Number.isInteger(anilistId) || anilistId <= 0) return
            const title = typeof detail?.title === "string" ? detail.title.slice(0, 500) : ""
            if (!allowOpen({ anilistId, title }, navigator.userActivation?.isActive)) return
            void openTitle({ anilistId, title })
        })

        async function openTitle(payload: OpenPayload) {
            try {
                const res = (await browser.runtime.sendMessage({ type: "site:open", ...payload })) as
                    | { ok: boolean }
                    | undefined
                if (res?.ok !== true) allowOpen.failed(payload)
            } catch {
                // the background stopped before it answered
                allowOpen.failed(payload)
            }
        }

        // H34 link handoff. The welcome flow asks for a nonce, then hands back the one-time code it
        // minted bound to that nonce. The background mints/validates; the handler refuses unless the
        // linkHandoff flag is on, and the browser stamps the real sender origin it re-checks. Replies
        // go back through dataset attributes (reliable cross-world, like version/linked above), with a
        // wake event for a page listener that mounted late. See ECO_EXT_HANDOFF_PROTOCOL.md.
        window.addEventListener("storyhoard:link-hello", () => {
            void (async () => {
                try {
                    const res = (await browser.runtime.sendMessage({ type: "handoff:hello" })) as
                        | { ok: true; data?: { type?: string; nonce?: string } | null }
                        | { ok: false }
                        | undefined
                    const nonce = res && res.ok && res.data?.type === "handoff:nonce" ? res.data.nonce : undefined
                    if (!nonce) return
                    root.dataset.storyhoardLinkNonce = nonce
                    try {
                        window.dispatchEvent(new CustomEvent("storyhoard:link-nonce", { detail: { nonce } }))
                    } catch {
                        // dataset already carries the nonce; the event is only a wake-up
                    }
                } catch {
                    // extension unreachable; the page times out and offers the paste fallback
                }
            })()
        })

        window.addEventListener("storyhoard:link-code", event => {
            const detail = (event as CustomEvent).detail as { nonce?: unknown; code?: unknown } | undefined
            const nonce = typeof detail?.nonce === "string" ? detail.nonce : ""
            const code = typeof detail?.code === "string" ? detail.code : ""
            if (!nonce || !code) return
            void (async () => {
                try {
                    const res = (await browser.runtime.sendMessage({ type: "handoff:code", nonce, code })) as
                        | { ok: true; data?: { type?: string } | null }
                        | { ok: false }
                        | undefined
                    const done = !!res && res.ok && res.data?.type === "handoff:done"
                    root.dataset.storyhoardLinkResult = done ? "done" : "error"
                    if (done) root.dataset.storyhoardLinked = "1"
                    try {
                        window.dispatchEvent(new CustomEvent("storyhoard:link-result", { detail: { ok: done } }))
                    } catch {
                        // dataset already carries the result
                    }
                } catch {
                    root.dataset.storyhoardLinkResult = "error"
                }
            })()
        })

        // Announced only once every listener above is in place: the site shows its button from then on, and a
        // click may come before a busy background answers the status check (linked is false until it does).
        announce()
        try {
            const res = (await browser.runtime.sendMessage({ type: "account:status" })) as
                | { ok: true; data: { linked?: boolean } }
                | { ok: false }
                | undefined
            linked = !!res && res.ok && res.data.linked === true
        } catch {
            linked = false
        }
        announce()
    }
})
