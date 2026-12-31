// Self-contained - serialized and injected into the page via scripting.executeScript.
// Must not reference any external variables or imports.
//
// ARCHITECTURE TRACK A (on-site pivot prototype): the floating reader-enhancement panel.
// Rests as a minimized handle, expands on click. Three explicit modes, chosen by the background:
// OFFICIAL/partner sites get the overlay + tracking and the reader toggles (off until the user
// flips one; saved view prefs are NOT auto-restored there, so a layout a toggle breaks never
// sticks); FOLLOWED sites additionally get their saved view prefs restored, the pop-up blocker on
// by default, and the keyboard shortcuts; DETECTED sites (a reader page the user has not followed)
// are observed only: label, on-page chapter list, prev/next and progress, with none of the above.
// Preserves the existing mechanics: luminance dark, scroll progress, Webtoons and hinted nav
// seeding, chapter:siblings, chapter:track.
import type { OfficialSite } from "../sources"
import type { PanelMode, PanelState, PanelStateInput, PanelText } from "./panel-state"

export type ChapterPromptSupport = {
    sourceName: string
    sourceUrl: string | null
    amrUrl: string
    amrLabel: string
    // ADDRESS_DECIMAL: a function injected into the page cannot import it.
    addressDecimal: string
}

// What the background hands the panel about a profile-backed source's rendered chapter list: the CSS
// selectors it declares for it ({} when it declares none). Null/undefined for every other site, which
// switches the list read off entirely.
export type RenderedListSelectors = { container?: string | undefined; item?: string | undefined }

type MarkOutcome = "marked" | "not-kept" | "failed"

export function injectChapterPrompt(
    pageUrl: string,
    officialSites: OfficialSite[],
    _support?: ChapterPromptSupport,
    renderedSelectors?: RenderedListSelectors | null,
    mode: PanelMode = "followed",
    readerDefaults?: {
        continuousScroll?: boolean
        fitWidth?: boolean
        noGap?: boolean
        theme?: "auto" | "light" | "dark"
    } | null
): void {
    const HOST_ID = "__amr-chapter-prompt__"
    // The panel belongs to a chapter, not a page of it. A reader that keeps the page in its address would
    // otherwise never match the saved chapter, and every page turn would look like a new chapter. Inline
    // copies of the ones in core/chapter-urls.ts (this function is serialised into the page and cannot import);
    // panel-state.test.ts keeps them in sync.
    const NON_TITLE_SEGMENTS = new Set(["chapter", "chapters", "chap", "viewer", "episode", "episodes", "reader"])
    const OPAQUE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i
    function chapterUrlWithoutPage(url: string): string {
        const parsed = new URL(url)
        const segments = parsed.pathname.split("/").filter(Boolean)
        const [marker, id, page] = segments.slice(-3)
        if (
            marker === undefined ||
            id === undefined ||
            page === undefined ||
            !NON_TITLE_SEGMENTS.has(marker.toLowerCase()) ||
            !OPAQUE_ID.test(id) ||
            !/^\d{1,4}$/.test(page)
        ) {
            return url
        }
        parsed.pathname = `/${segments.slice(0, -1).join("/")}`
        parsed.hash = ""
        return parsed.toString()
    }
    const chapterUrl = chapterUrlWithoutPage(pageUrl)
    // A panel of the same mode is already up: nothing to do. One of a different mode means the site was
    // just followed from the toolbar button, so the followed panel replaces it, opening straight away if
    // the one it replaces was open. The replaced panel stops itself once its host is gone. Which element is
    // the panel, its mode and whether it is open live in this isolated world only: the page can plant an
    // element with the panel's id or any data-amr-* attribute, and none of that is ever read back.
    const STATE_KEY = "__amrPanelState__"
    type PanelHandle = { host: HTMLElement; mode: PanelMode; isOpen: () => boolean }
    const previousPanel = (globalThis as any)[STATE_KEY] as PanelHandle | undefined
    const existingHost =
        previousPanel && previousPanel.host.ownerDocument === document && previousPanel.host.isConnected
            ? previousPanel.host
            : null
    if (existingHost && previousPanel!.mode === mode) return
    const reopen = existingHost !== null && previousPanel!.isOpen()
    // The panel being replaced stops at once, not on its next poll: its scroll listener and pending timers
    // would otherwise stay live for up to a second and could still act (mark a chapter) from the old panel.
    const CLEANUP_KEY = "__amrPanelCleanup__"
    const previousCleanup = (globalThis as any)[CLEANUP_KEY]
    if (typeof previousCleanup === "function") {
        try {
            previousCleanup()
        } catch {}
    }
    existingHost?.remove()
    const STORYHOARD_LOGO =
        "data:image/png;base64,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"

    const ext: any = (globalThis as any).browser ?? (globalThis as any).chrome

    // Everything this panel starts that outlives the call is stopped by teardown(): the listeners, the poll
    // and every pending timer. A torn-down panel's late callbacks do nothing.
    let tornDown = false
    const pendingTimers = new Set<number>()
    const poll: { id?: number } = {}
    function later(run: () => void, ms: number) {
        const id = window.setTimeout(() => {
            pendingTimers.delete(id)
            if (!tornDown) run()
        }, ms)
        pendingTimers.add(id)
    }
    function teardown() {
        if (tornDown) return
        tornDown = true
        for (const id of pendingTimers) window.clearTimeout(id)
        pendingTimers.clear()
        if (poll.id !== undefined) window.clearInterval(poll.id)
        window.removeEventListener("scroll", onScroll)
        document.removeEventListener("keydown", onKeyDown)
        window.visualViewport?.removeEventListener("scroll", keepInSight)
        window.visualViewport?.removeEventListener("resize", keepInSight)
        if ((globalThis as any)[CLEANUP_KEY] === teardown) delete (globalThis as any)[CLEANUP_KEY]
    }
    ;(globalThis as any)[CLEANUP_KEY] = teardown

    // The mode is resolved in the background (it knows the registered source and the official/partner
    // allowlist, baked default merged with the weeb.ltd feed) and passed in, so there is one source
    // of truth. Officialness keys off the REAL host, never a source profile's self-declared domain
    // (R3). On official sites the panel is overlay-only: no restyle, no blocker, lighter chrome.
    const isOfficial = mode === "official"
    const isFollowed = mode === "followed"
    const isDetected = mode === "detected"
    // Only a verified official site is labelled Official; a listed site that is not verified keeps the
    // overlay-only panel with no label. Inline copy of isVerifiedOfficialHost (this function cannot import).
    const labelledOfficial = (() => {
        try {
            const host = new URL(pageUrl).hostname
                .replace(/\.$/, "")
                .replace(/^www\./, "")
                .toLowerCase()
            return officialSites.some(
                site => site.verified === true && (host === site.domain || host.endsWith(`.${site.domain}`))
            )
        } catch {
            return false
        }
    })()

    function parseLuminance(css: string): number {
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        if (!m) return -1
        return (0.2126 * parseInt(m[1]!) + 0.7152 * parseInt(m[2]!) + 0.0722 * parseInt(m[3]!)) / 255
    }
    const bgCss =
        getComputedStyle(document.documentElement).backgroundColor || getComputedStyle(document.body).backgroundColor
    const pageIsLight = parseLuminance(bgCss) > 0.5

    // ---- page restyle layers ----
    // Shown on every recognized site (same neutral toolset everywhere, not singled out by site):
    // the reader controls and restyle layers apply wherever the panel injects.
    const styleEls: Record<string, HTMLStyleElement | undefined> = {}
    // The restyle layers act ONLY on the page-image container, never on every element whose class
    // happens to contain "chapter" or "page" (that hit navigation, headers and whole-layout wrappers
    // on sites whose markup reuses those words, and font-size:0 blanked their text). The containers
    // are found from the page itself: the parent of a run of page-sized images, marked with a data
    // attribute the CSS keys on. Re-marked whenever a layer is applied, since lazy readers add
    // images after load.
    const READER_ATTR = "data-amr-reader"
    function markReaderContainers() {
        const counts = new Map<Element, number>()
        for (const img of Array.from(document.querySelectorAll("img")).slice(0, 600)) {
            if (img.closest("#" + HOST_ID)) continue
            const w = Math.max(img.naturalWidth, img.clientWidth)
            const h = Math.max(img.naturalHeight, img.clientHeight)
            const lazy =
                img.hasAttribute("data-src") || img.hasAttribute("data-url") || img.hasAttribute("data-lazy-src")
            if (w < 300 || (h < 300 && !lazy)) continue
            const parent = img.parentElement
            if (parent) counts.set(parent, (counts.get(parent) ?? 0) + 1)
        }
        for (const old of Array.from(document.querySelectorAll("[" + READER_ATTR + "]"))) {
            if (!counts.has(old)) old.removeAttribute(READER_ATTR)
        }
        for (const [parent, n] of counts) {
            if (n >= 1 && parent.getAttribute(READER_ATTR) !== "1") parent.setAttribute(READER_ATTR, "1")
        }
    }
    function setLayer(key: string, css: string | null) {
        if (css === null) {
            styleEls[key]?.remove()
            styleEls[key] = undefined
            return
        }
        markReaderContainers()
        let el = styleEls[key]
        if (!el) {
            el = document.createElement("style")
            el.id = "__amr-layer-" + key
            document.head.appendChild(el)
            styleEls[key] = el
        }
        el.textContent = css
    }
    const DARK_CSS =
        "html,body{background-color:#111!important;color:#e2e8f0!important}" +
        ".chapter-container,.reading-content,.page-break,.wp-manga-chapter-img," +
        "[data-amr-reader]{background:#111!important}"
    // A page-at-a-time reader keeps its next pages preloaded but hidden (an inline display:none or the
    // hidden attribute). The layers force display:block, so they skip anything the page hid; otherwise
    // the preloaded pages stack under the current one and the site's own pager fights the strip.
    const SHOWN = ":not([hidden]):not([style*='display: none']):not([style*='display:none'])"
    const PAGE_IMGS = [".reading-content img", ".wp-manga-chapter-img", "._images img", "[data-amr-reader] img"]
        .map(selector => selector + SHOWN)
        .join(",")
    const FIT_CSS =
        PAGE_IMGS +
        "{max-width:900px!important;width:100%!important;height:auto!important;margin:0 auto!important;display:block!important}"
    const SCROLL_CSS = ".reading-content" + SHOWN + ",[data-amr-reader]" + SHOWN + "{display:block!important}"
    // Webtoon "no gap": kill the whitespace between stacked page images (inline-image gaps come
    // from font-size/line-height on the container) so pages read as one continuous strip.
    const NO_GAP_CSS =
        ".reading-content,._images,[data-amr-reader]{font-size:0!important;line-height:0!important}" +
        PAGE_IMGS +
        "{display:block!important;margin:0 auto!important;padding:0!important;border:0!important;vertical-align:top!important}"

    let theme: "auto" | "light" | "dark" = isFollowed && pageIsLight ? "dark" : "auto"
    function applyTheme() {
        setLayer("dark", theme === "dark" ? DARK_CSS : null)
    }
    applyTheme()

    // ---- pop-up / pop-under / redirect blocker (FOLLOWED sites only) ----
    // Two cooperating layers, both outside this isolated-world panel:
    //   - popupGuardMain (injected by the background into the MAIN world, so it is NOT subject to
    //     the page CSP) neuters window.open and cancels cross-site new-tab anchor/form/area clicks.
    //   - a declarativeNetRequest denylist (rules/popup-block.json) blocks the known ad/18+
    //     destinations at the network layer, which is the only thing that can stop a top-frame
    //     `location` redirect or an iframe-originated open that no in-page hook can reach.
    // This function is just the on/off switch: it flips the shared documentElement attribute the
    // MAIN-world guard reads. Protection is ON by default on followed sites (the ad-heavy scraper
    // hosts the block exists for - being sent to an 18+ pop-under on the first click is exactly
    // what must not happen before the user has even found the toggle); the toggle turns it off.
    function setPopupBlock(on: boolean) {
        document.documentElement.setAttribute("data-amr-block-popups", on ? "1" : "")
    }
    // The toggle shows on official and followed sites, but defaults ON only on followed (ad-heavy)
    // sites; on official partners it defaults OFF so a legitimate window.open (share/login) isn't
    // blocked before the user asks for it. A detected site is observed only: the blocker stays off
    // and has no toggle until the site is followed.
    setPopupBlock(isFollowed)

    // ---- synced per-title reading prefs (save on change; they ride the manga row, so a change on one
    // device shows on the next). Saved prefs and the remembered global defaults are only AUTO-RESTORED on
    // followed sites: an official site's own markup is not one these layers were fitted to, and restoring
    // a layout that breaks it would make the break persistent. The toggles themselves stay available
    // everywhere.
    let panelMangaId: string | null = null
    // Detected mode only: whether the background has answered the tracking-only record request, and
    // whether it declined to keep one (auto-add is off), which is a different thing from a failed read.
    let detectedRecorded = false
    let detectedDeclined = false
    // Followed mode: the background reports no kept title and will not add one (auto-add is off).
    let followedDeclined = false
    let setFitTog: ((v: boolean) => void) | null = null
    let setNoGapTog: ((v: boolean) => void) | null = null
    let setScrollTog: ((v: boolean) => void) | null = null
    let setWidth: ((pct: number) => void) | null = null
    let setThemeSeg: ((t: "auto" | "light" | "dark") => void) | null = null
    let autoMarkRead = false
    let autoMarked = false
    // Auto-mark must not fire on the initial pre-layout frame: before the page's images lay out,
    // scrollHeight - clientHeight is 0, so pct computes as 100 and a chapter the user never viewed
    // would be marked read the instant the panel mounts. Arm it only once the user actually scrolls
    // or after a settle delay (so a genuinely short, no-scroll chapter still auto-marks post-layout).
    let autoMarkArmed = false
    // panelMangaId is only known once chapter:siblings resolves (an async SW round-trip that can
    // cold-start the worker). A pref the user changes before then would be lost by a bare
    // `if (!panelMangaId) return`, so buffer it and flush once the id arrives. `touchedPrefs`
    // records which keys the user set so loadPrefs does not overwrite an in-flight change with the
    // older stored value.
    let pendingPrefs: Record<string, unknown> = {}
    let hasPendingPrefs = false
    const touchedPrefs = new Set<string>()
    function savePref(prefs: Record<string, unknown>) {
        for (const k of Object.keys(prefs)) touchedPrefs.add(k)
        if (!panelMangaId) {
            Object.assign(pendingPrefs, prefs)
            hasPendingPrefs = true
            return
        }
        ext.runtime.sendMessage({ type: "library:reading-prefs", mangaId: panelMangaId, ...prefs }).catch(() => {})
    }
    function flushPendingPrefs() {
        if (!panelMangaId || !hasPendingPrefs) return
        const prefs = pendingPrefs
        pendingPrefs = {}
        hasPendingPrefs = false
        ext.runtime.sendMessage({ type: "library:reading-prefs", mangaId: panelMangaId, ...prefs }).catch(() => {})
    }
    // Remember a reading-view control globally (not per title), so turning it on in the sidebar sticks
    // across every chapter and site, even an untracked title that has no per-title pref to save against.
    function saveReaderDefault(prefs: {
        continuousScroll?: boolean
        fitWidth?: boolean
        noGap?: boolean
        theme?: "auto" | "light" | "dark"
    }) {
        const settings: Record<string, unknown> = {}
        if (prefs.continuousScroll !== undefined) settings.readerContinuousScroll = prefs.continuousScroll
        if (prefs.fitWidth !== undefined) settings.readerFitWidth = prefs.fitWidth
        if (prefs.noGap !== undefined) settings.readerNoGap = prefs.noGap
        if (prefs.theme !== undefined) settings.readerTheme = prefs.theme
        ext.runtime.sendMessage({ type: "settings:update", settings }).catch(() => {})
    }
    function applyReaderDefaults() {
        if (!readerDefaults || !isFollowed) return
        if (readerDefaults.continuousScroll) {
            setLayer("scroll", SCROLL_CSS)
            document.documentElement.setAttribute("data-amr-continuous", "1")
            setScrollTog?.(true)
        }
        if (readerDefaults.fitWidth) {
            setLayer("fit", FIT_CSS)
            setFitTog?.(true)
        }
        if (readerDefaults.noGap) {
            setLayer("nogap", NO_GAP_CSS)
            setNoGapTog?.(true)
        }
        if (readerDefaults.theme && readerDefaults.theme !== "auto") setThemeSeg?.(readerDefaults.theme)
    }
    // Page width as a percent of the viewport (30-100), applied over the site's page images.
    function widthCss(pct: number): string {
        return (
            PAGE_IMGS +
            "{max-width:" +
            pct +
            "vw!important;width:100%!important;height:auto!important;margin:0 auto!important;display:block!important}"
        )
    }

    // ---- panel + handle shell ----
    // An element the page planted under the panel's id gives the id up, so the id names the real panel.
    for (const impostor of Array.from(document.querySelectorAll("[id='" + HOST_ID + "']"))) {
        impostor.removeAttribute("id")
    }
    const hostEl = document.createElement("div")
    hostEl.id = HOST_ID
    hostEl.setAttribute("data-amr-mode", mode)
    document.body.appendChild(hostEl)
    let panelOpen = false
    ;(globalThis as any)[STATE_KEY] = { host: hostEl, mode, isOpen: () => panelOpen } satisfies PanelHandle
    // Closed, so the page's scripts cannot reach the panel's controls to restyle them, move them under a decoy
    // or read what the panel shows. The page can still style the host element itself, which clickIsGenuine
    // checks at click time.
    const shadow = hostEl.attachShadow({ mode: "closed" })

    // A click that saves something (follow the site, mark read, a saved switch) must be the user's own, on
    // the control as they can see it. isTrusted rules out a page script's click(); the rest rules out a real
    // click the page steered onto the control by hiding it (opacity, visibility, a filter or mask on the
    // host) or by covering it with its own element. A keyboard press has no pointer position to test.
    function clickIsGenuine(event: MouseEvent, control: HTMLElement): boolean {
        if (!event.isTrusted || !hostEl.isConnected || !control.isConnected) return false
        const rect = control.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        let opacity = 1
        let node: Element | null = control
        while (node) {
            const css = getComputedStyle(node)
            opacity *= parseFloat(css.opacity) || 0
            if (/opacity\(|blur\(/i.test(css.filter || "")) return false
            if (node === hostEl) {
                const mask = (css as any).maskImage || (css as any).webkitMaskImage || "none"
                if ((css.filter || "none") !== "none" || mask !== "none") return false
                if ((css.mixBlendMode || "normal") !== "normal") return false
            }
            const root: any = node.getRootNode()
            node = node.parentElement ?? (root && root !== document && root.host ? root.host : null)
        }
        if (opacity < 0.9 || getComputedStyle(control).visibility !== "visible") return false
        const pointed = event.detail > 0 || event.clientX !== 0 || event.clientY !== 0
        if (!pointed) return true
        if (document.elementFromPoint(event.clientX, event.clientY) !== hostEl) return false
        const hitInPanel = (shadow as any).elementFromPoint
        if (typeof hitInPanel !== "function") return true
        const hit = hitInPanel.call(shadow, event.clientX, event.clientY) as Element | null
        return !!hit && (hit === control || control.contains(hit))
    }

    // Panel chrome theme is fixed at construction: a light page on an official site gets a
    // light panel; followed and detected panels stay dark (the segmented control themes the PAGE, not the
    // panel chrome, in this prototype).
    const panelIsLight = isOfficial && pageIsLight
    const T = panelIsLight
        ? { panel: "#ffffff", surface: "#eef1f6", border: "#d6dbe4", text: "#1a2230", muted: "#5b6878" }
        : { panel: "#11161d", surface: "#182338", border: "#1b2538", text: "#f0f4fa", muted: "#6b7a8d" }

    const style = document.createElement("style")
    style.textContent = `
      :host{all:initial}
      *{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,sans-serif}
      .wrap{position:fixed;right:16px;bottom:16px;z-index:2147483647;touch-action:none}
      .handle[hidden]{display:none}
      .handle{height:48px;display:inline-flex;align-items:center;gap:8px;background:${T.surface};
        border:1px solid ${T.border};border-radius:999px;padding:0 16px 0 6px;cursor:grab;user-select:none;
        box-shadow:0 12px 40px rgba(0,0,0,.45);color:${T.text};font-size:13px;font-weight:600}
      .handle.dragging{cursor:grabbing}
      .handle .ring{width:38px;height:38px;border-radius:999px;background:${T.panel};display:grid;place-items:center;
        border:2px solid ${isFollowed ? "#8b5cf6" : T.border}}
      .mono{width:16px;height:16px;border-radius:5px;background:linear-gradient(135deg,#8b5cf6,#5b8def);
        display:grid;place-items:center;color:#fff;font-size:10px;font-weight:700}
      .panel{width:264px;max-height:70vh;overflow:auto;background:${T.panel};border:1px solid ${T.border};
        border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.5);color:${T.text};
        animation:si .18s cubic-bezier(.22,.6,.36,1) both}
      @keyframes si{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
      @media (prefers-reduced-motion:reduce){.panel{animation:none}}
      .rail{height:2px;background:${T.surface}}
      .rail>span{display:block;height:100%;background:#8b5cf6;width:0%}
      .pad{padding:14px}
      .hd{display:flex;align-items:center;gap:8px;margin-bottom:12px}
      .brand{display:flex;align-items:center;gap:7px;font-weight:700;font-size:13px}
      .badge{font-size:11px;display:inline-flex;align-items:center;gap:4px;background:${T.surface};
        padding:2px 8px;border-radius:999px;color:${T.muted}}
      .badge .d{width:6px;height:6px;border-radius:999px;background:${T.muted}}
      .badge.enh{color:#c4b5fd}.badge.enh .d{background:#8b5cf6}
      .sp{margin-left:auto;display:flex;align-items:center;gap:6px;color:${T.muted}}
      .mini{width:32px;height:32px;border-radius:8px;display:grid;place-items:center;border:1px solid ${T.border};
        color:${T.text};cursor:pointer;background:${T.surface};padding:0}
      .mini::before{content:"";width:14px;height:3px;border-radius:2px;background:currentColor}
      .mini:hover{border-color:${T.muted}}
      .title{font-size:15px;font-weight:700;line-height:1.25}
      .chapwrap{margin-top:6px}
      .chapsel{width:100%;background:${T.surface};color:${T.text};border:1px solid ${T.border};border-radius:8px;
        padding:6px 8px;font:inherit;font-size:12px;cursor:pointer;appearance:auto}
      .acts1{margin-top:10px;display:flex;gap:6px;align-items:stretch}
      .btn{border:0;border-radius:8px;font:inherit;font-weight:600;font-size:13px;padding:8px 10px;cursor:pointer;color:${T.text}}
      .btn.ico{background:${T.surface};border:1px solid ${T.border};width:38px;display:grid;place-items:center;flex:none;padding:0}
      .btn.ico:disabled{opacity:.3;cursor:default}
      .pri{background:#8b5cf6;color:#fff;flex:1}
      .sec{background:${T.surface};border:1px solid ${T.border};color:${T.text}}
      .pri:hover{background:#7c3aed}
      .btn.full{width:100%;background:${T.surface};border:1px solid ${T.border};margin-top:4px}
      .sethead{display:flex;align-items:center;gap:8px;margin-bottom:4px}
      .setttl{font-weight:700;font-size:14px}
      .slider{width:100%;accent-color:#8b5cf6;margin:2px 0 4px}
      .lbl{font-size:10px;letter-spacing:.05em;text-transform:uppercase;color:${T.muted};margin:14px 0 6px}
      .seg{display:flex;background:${T.surface};border:1px solid ${T.border};border-radius:8px;padding:2px}
      .seg button{flex:1;border:0;background:none;color:${T.muted};font:inherit;font-size:12px;font-weight:600;
        padding:6px;border-radius:6px;cursor:pointer}
      .seg button.on{background:${T.panel};color:${T.text}}
      .tog{display:flex;align-items:center;justify-content:space-between;padding:7px 0;font-size:12px;font-weight:600}
      .tog .s2{color:${T.muted};font-weight:400;font-size:11px}
      .sw{width:34px;height:20px;border-radius:999px;background:${T.surface};position:relative;flex:none;cursor:pointer;border:0}
      .sw.on{background:#8b5cf6}
      .sw::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:#fff;transition:left .15s}
      .sw.on::after{left:16px}
      .div{height:1px;background:${T.border};margin:12px 0}
      .attr{font-size:11px;color:${T.muted};display:flex;align-items:center;justify-content:space-between}
      .explain{font-size:11px;color:${T.muted};margin-top:6px}
    `

    function el(tag: string, cls?: string, text?: string): HTMLElement {
        const e = document.createElement(tag)
        if (cls) e.className = cls
        if (text !== undefined) e.textContent = text
        return e
    }
    function logoImg(size: number): HTMLImageElement {
        const img = document.createElement("img")
        img.src = STORYHOARD_LOGO
        img.width = size
        img.height = size
        img.alt = ""
        img.style.display = "block"
        return img
    }

    const wrap = el("div", "wrap")

    // minimized handle
    const handle = el("div", "handle")
    const ring = el("span", "ring")
    ring.appendChild(logoImg(26))
    const handleLabel = el("span", undefined, "")
    handle.append(ring, handleLabel)

    // expanded panel
    const panel = el("div", "panel")
    panel.hidden = true
    const rail = el("div", "rail")
    const railFill = el("span")
    rail.appendChild(railFill)
    const pad = el("div", "pad")

    const hd = el("div", "hd")
    const brand = el("div", "brand")
    brand.append(logoImg(22), document.createTextNode("StoryHoard"))
    const badge = el("div", isFollowed ? "badge enh" : "badge")
    const badgeText = document.createTextNode(isFollowed ? "Enhanced" : isDetected ? "Detected" : "Official")
    badge.append(el("span", "d"), badgeText)
    const sp = el("div", "sp")
    const minBtn = el("button", "mini")
    minBtn.setAttribute("aria-label", "Minimize")
    sp.append(minBtn)
    hd.append(brand, ...(isOfficial && !labelledOfficial ? [] : [badge]), sp)

    const CHEV_L =
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>'
    const CHEV_R =
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>'

    let chapLabel = ""

    const nowTitle = el("div", "title", "Detecting chapter...")

    // chapter dropdown
    const chapSel = document.createElement("select")
    chapSel.className = "chapsel"
    const curOpt = document.createElement("option")
    curOpt.textContent = "This chapter"
    curOpt.value = chapterUrl
    chapSel.appendChild(curOpt)
    const chapWrap = el("div", "chapwrap")
    chapWrap.appendChild(chapSel)

    // Shown only when every bounded rescan ran and the chapter list still could not be read.
    const retryBtn = el("button", "btn sec full", "Try again") as HTMLButtonElement
    retryBtn.hidden = true

    // compact one-row actions: prev | mark read | next
    const bprev = document.createElement("button")
    bprev.className = "btn ico"
    bprev.innerHTML = CHEV_L
    bprev.disabled = true
    bprev.setAttribute("aria-label", "Previous chapter")
    const bnext = document.createElement("button")
    bnext.className = "btn ico"
    bnext.innerHTML = CHEV_R
    bnext.disabled = true
    bnext.setAttribute("aria-label", "Next chapter")
    const btrack = el("button", "btn pri", "Mark read") as HTMLButtonElement
    // What Mark read says when auto-add is off (or its caps are reached) and the title is not kept yet.
    const NOT_KEPT = "Not in library"
    const acts = el("div", "acts1")
    acts.append(bprev, btrack, bnext)
    // Shown once a Mark read finds the title not kept. The page can draw over this panel, so it never adds
    // a title itself; the toolbar button can.
    const notKeptHelp = el(
        "div",
        "explain",
        isDetected
            ? "To add it, add this site with the StoryHoard button in the browser toolbar, then use Add to library there."
            : "To add it, use the StoryHoard button in the browser toolbar."
    )
    notKeptHelp.hidden = true

    // "More chapters elsewhere" hint. Hidden until work:best-for-url says the ranker has a
    // clearly-better version (silent-unless-clearly-better). Copy is fixed and neutral; only a
    // verified official site is ever named (D2 / R7). Inline-styled so the injected panel stays
    // self-contained.
    const hint = el("div")
    // Default hidden via display:none (NOT the `hidden` attribute - the inline display below would
    // override it, which is why "Go there" used to show on every site regardless of hasBetter).
    // Revealed by setting display:flex only when work:best-for-url reports a clearly-better version.
    hint.style.cssText =
        "margin-top:8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.35;" +
        "background:rgba(139,92,246,.12);border:1px solid rgba(139,92,246,.5);display:none;flex-direction:column;gap:6px"
    const hintText = el("div")
    const hintBtn = el("button", "btn pri", "Go there") as HTMLButtonElement
    hintBtn.style.alignSelf = "flex-start"
    hint.append(hintText, hintBtn)

    // True when the page shows one page image and keeps its siblings preloaded but hidden.
    function pageAtATime(): boolean {
        const hidden = (img: HTMLImageElement) =>
            img.hidden || img.style.display === "none" || getComputedStyle(img).display === "none"
        for (const img of Array.from(document.querySelectorAll<HTMLImageElement>("img"))) {
            if (img.closest("#" + HOST_ID) || !hidden(img)) continue
            const siblings = Array.from(img.parentElement?.children ?? []).filter(
                (node): node is HTMLImageElement => node instanceof HTMLImageElement && node !== img
            )
            if (siblings.some(other => !hidden(other))) return true
        }
        return false
    }
    let syncScrollToggle = () => {}

    const mkTog = (
        label: string,
        sub: string | null,
        on: boolean,
        onToggle: (v: boolean) => void,
        register?: (api: { set: (v: boolean) => void }) => void
    ) => {
        const row = el("div", "tog")
        const left = el("span")
        left.append(document.createTextNode(label))
        if (sub) {
            left.append(document.createTextNode(" "))
            left.append(el("span", "s2", sub))
        }
        const sw = el("button", on ? "sw on" : "sw")
        sw.setAttribute("role", "switch")
        sw.setAttribute("aria-label", label)
        let state = on
        sw.addEventListener("click", (event: MouseEvent) => {
            // These save state (auto mark-read, the pop-up blocker, saved reading defaults): only the user's
            // own click on the visible switch counts.
            if (!clickIsGenuine(event, sw)) return
            state = !state
            sw.className = state ? "sw on" : "sw"
            onToggle(state)
        })
        // Lets loaded prefs flip the switch WITHOUT firing onToggle (which would re-save).
        if (register) register({ set: (v: boolean) => ((state = v), (sw.className = v ? "sw on" : "sw")) })
        row.append(left, sw)
        return row
    }

    // Fullscreen + mark-read-and-next, shown on every mode.
    const acts2 = el("div")
    acts2.style.cssText = "display:flex;gap:6px;margin-top:6px"
    const bfull = el("button", "btn sec", "Fullscreen") as HTMLButtonElement
    bfull.style.flex = "1"
    bfull.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted) return
        track("fullscreen")
        try {
            if (document.fullscreenElement) void document.exitFullscreen()
            else void document.documentElement.requestFullscreen()
        } catch {}
    })
    const bmarknext = el("button", "btn sec", "Mark & next") as HTMLButtonElement
    bmarknext.style.flex = "1"
    bmarknext.addEventListener("click", (event: MouseEvent) => {
        if (!clickIsGenuine(event, bmarknext)) return
        track("mark-next")
        bmarknext.disabled = true
        bmarknext.textContent = "Marking..."
        // Leaves only once the mark is saved: a failed mark stays on this chapter and says so, rather than
        // losing the chapter behind a navigation the user cannot see past.
        void trackChapter().then(outcome => {
            if (tornDown) return
            showMarkOutcome(bmarknext, outcome)
            if (outcome !== "marked" || !nextUrl) return
            window.removeEventListener("scroll", onScroll)
            window.location.href = nextUrl
        })
    })
    acts2.append(bfull, bmarknext)

    // ---- MAIN view ----
    const mainView = el("div")
    mainView.append(nowTitle, chapWrap, retryBtn, acts, acts2, notKeptHelp, hint)
    // Detected sites only: where to follow the site. Following happens in the toolbar popup, never from a
    // button here: the page can draw its own content over this panel (even content the pointer passes
    // through), so no click on the page may follow a site or grant it anything.
    const followOffer = el(
        "div",
        "explain",
        "To track this site for new-chapter updates and reader tools, use the StoryHoard button in the browser toolbar."
    )
    if (isDetected) mainView.append(followOffer)
    // Reader controls render on official and followed sites (uniform neutral toolset). A detected site is
    // observed only, so the restyle controls wait until the site is followed.
    if (!isDetected) {
        mainView.append(el("div", "lbl", "Reading view"))
        const seg = el("div", "seg")
        const segBtns: Record<string, HTMLElement> = {}
        // Apply a theme choice to the buttons + page. `save` is false when loadPrefs restores it
        // (so restoring doesn't echo a write back).
        const applyThemeChoice = (t: "auto" | "light" | "dark", save: boolean) => {
            theme = t
            for (const k of Object.keys(segBtns)) segBtns[k]!.className = k === t ? "on" : ""
            applyTheme()
            if (save) {
                savePref({ readerTheme: t })
                saveReaderDefault({ theme: t })
            }
        }
        for (const t of ["auto", "light", "dark"] as const) {
            const b = el("button", t === theme ? "on" : undefined, t[0]!.toUpperCase() + t.slice(1))
            // The theme is a saved reading default for every followed site: only the user's own click sets it.
            b.addEventListener("click", (event: MouseEvent) => {
                if (event.isTrusted) applyThemeChoice(t, true)
            })
            segBtns[t] = b
            seg.appendChild(b)
        }
        setThemeSeg = t => applyThemeChoice(t, false)
        mainView.appendChild(seg)
        mainView.appendChild(
            mkTog(
                "Fit width",
                null,
                false,
                v => {
                    setLayer("fit", v ? FIT_CSS : null)
                    savePref({ pageFit: v ? "width" : null })
                    saveReaderDefault({ fitWidth: v })
                },
                api => (setFitTog = api.set)
            )
        )
        mainView.appendChild(
            mkTog(
                "No gap",
                null,
                false,
                v => {
                    setLayer("nogap", v ? NO_GAP_CSS : null)
                    savePref({ noGapContinuous: v ? true : null })
                    saveReaderDefault({ noGap: v })
                },
                api => (setNoGapTog = api.set)
            )
        )
        const scrollTog = mkTog(
            "Continuous scroll",
            null,
            false,
            v => {
                // Two layers: SCROLL_CSS stacks images on long-strip readers; the attribute
                // drives the MAIN-world DM5 flattener on paginated readers (fanfox etc.).
                setLayer("scroll", v ? SCROLL_CSS : null)
                document.documentElement.setAttribute("data-amr-continuous", v ? "1" : "")
                savePref({ continuousScroll: v ? true : null })
                saveReaderDefault({ continuousScroll: v })
            },
            api => (setScrollTog = api.set)
        )
        // A page-at-a-time reader keeps its other pages hidden, and the layers never unhide them (see SHOWN),
        // so the switch could not do anything there. The site's own long-strip mode can.
        const scrollHint = el(
            "div",
            "explain",
            "This reader shows one page at a time. For a continuous strip, turn on long-strip mode in the site's own reader settings."
        )
        scrollHint.setAttribute("data-amr-scroll-hint", "")
        mainView.append(scrollTog, scrollHint)
        syncScrollToggle = () => {
            const paged = pageAtATime()
            scrollTog.style.display = paged ? "none" : ""
            scrollHint.style.display = paged ? "" : "none"
        }
        syncScrollToggle()
        mainView.appendChild(mkTog("Block pop-ups", null, isFollowed, v => setPopupBlock(v)))

        // Start the controls in the user's remembered global state. A per-title choice still wins:
        // loadPrefs runs later and overrides these for a tracked title. api.set only flips the visual
        // switch (no onToggle), so applying the default here never echoes a save back. A named function
        // (not an inline call) so the toggle setters read as their declared type, not the null they are
        // narrowed to before mkTog's register callback runs.
        applyReaderDefaults()
    }

    // ---- SETTINGS view (opened by the cog) ----
    const setView = el("div")
    setView.hidden = true
    const backBtn = el("button", "mini", "‹")
    backBtn.setAttribute("aria-label", "Back")
    const setHead = el("div", "sethead")
    setHead.append(backBtn, el("span", "setttl", "Settings"))
    setView.append(setHead)
    if (!isDetected) {
        setView.append(el("div", "lbl", "Page width"))
        const slider = document.createElement("input")
        slider.type = "range"
        slider.min = "30"
        slider.max = "100"
        slider.value = "100"
        slider.className = "slider"
        // Apply without saving (used by loadPrefs); saving happens on user input below.
        setWidth = (pct: number) => {
            slider.value = String(pct)
            setLayer("width", pct >= 100 ? null : widthCss(pct))
        }
        slider.addEventListener("input", (event: Event) => {
            if (!event.isTrusted) return
            const pct = parseInt(slider.value, 10) || 100
            setLayer("width", pct >= 100 ? null : widthCss(pct))
            savePref({ pageWidthPct: pct >= 100 ? null : pct })
        })
        setView.append(slider)
    }
    setView.append(mkTog("Auto mark-read at end", null, false, v => (autoMarkRead = v)))
    const openApp = el("button", "btn sec full", "Open full settings")
    openApp.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted) return
        try {
            window.open(ext.runtime.getURL("app.html"), "_blank", "noopener")
        } catch {}
    })
    setView.append(openApp)

    pad.append(hd, mainView, setView)
    pad.append(el("div", "div"))
    const attr = el("div", "attr")
    const footerText = document.createTextNode("detecting chapter...")
    attr.append(footerText)
    const gear = el("button", "mini", "⚙")
    gear.style.border = "0"
    gear.setAttribute("aria-label", "Settings")
    attr.append(gear)
    pad.append(attr)

    // cog <-> back toggles the settings view
    function toggleSettings(open: boolean) {
        setView.hidden = !open
        mainView.hidden = open
    }
    let settingsOpen = false
    gear.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted) return
        settingsOpen = !settingsOpen
        toggleSettings(settingsOpen)
    })
    backBtn.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted) return
        settingsOpen = false
        toggleSettings(false)
    })

    // Apply the resolved chapter title to whichever option is currently the selected one. Used by
    // both the chapter:siblings response and the dropdown rebuild, so whichever wins the race, the
    // label lands on a live node (the old code wrote to a detached placeholder when the list
    // rebuild ran after siblings resolved).
    function applyCurrentChapterLabel() {
        if (!chapLabel) return
        const sel = chapSel.selectedOptions[0] ?? curOpt
        if (sel && sel.isConnected) sel.textContent = chapLabel
    }

    // populate the chapter dropdown from the tracked chapter list. Re-run after the panel records a list
    // it read from the page, so a source with no fetchable list fills its dropdown on the same visit.
    function loadChapterDropdown() {
        ext.runtime
            .sendMessage({ type: "work:chapter-list", url: chapterUrl })
            .then((resp: any) => {
                type Listed = { url: string; title: string; sortKey: number; isOpen?: boolean }
                const list = resp?.ok ? (resp.data as Listed[]) : null
                if (!Array.isArray(list) || list.length === 0) return
                chapSel.innerHTML = ""
                const open = list.find(c => c.url === chapterUrl) ?? list.find(c => c.isOpen)
                if (!open) {
                    chapSel.appendChild(curOpt)
                    curOpt.selected = true
                }
                for (const c of list) {
                    const o = document.createElement("option")
                    o.value = c.url
                    // Unnumbered chapters carry a non-finite sortKey (Infinity, which serializes to
                    // null over the message boundary) - never render "Chapter null"/"Chapter Infinity".
                    const hasNumber = typeof c.sortKey === "number" && Number.isFinite(c.sortKey)
                    o.textContent =
                        c.title && c.title !== "N/A" ? c.title : hasNumber ? "Chapter " + c.sortKey : "Extra"
                    if (c === open) o.selected = true
                    chapSel.appendChild(o)
                }
                applyCurrentChapterLabel()
                renderPanelState()
            })
            .catch(() => {})
    }
    loadChapterDropdown()
    chapSel.addEventListener("change", (event: Event) => {
        if (!event.isTrusted) return
        const target = chapSel.value
        if (target && target !== chapterUrl) {
            window.removeEventListener("scroll", onScroll)
            window.location.href = target
        }
    })

    panel.append(rail, pad)
    wrap.append(handle, panel)
    shadow.append(style, wrap)

    // expand / minimize
    function show(expanded: boolean) {
        panel.hidden = !expanded
        handle.hidden = expanded
        panelOpen = expanded
        if (expanded) syncScrollToggle()
    }

    // Docking: the wrap snaps to a viewport corner. Default bottom-right, but if that corner is
    // already occupied by a fixed site element (e.g. an on-site pop-up/chat widget), nudge to
    // the first clear corner so we never sit under the site's own UI. User can drag to re-dock.
    type Corner = "br" | "bl" | "tr" | "tl"
    const CORNER_KEY = "__amr_panel_corner__"
    function placeCorner(c: Corner) {
        wrap.style.left = wrap.style.right = wrap.style.top = wrap.style.bottom = "auto"
        if (c === "br") {
            wrap.style.right = "16px"
            wrap.style.bottom = "16px"
        } else if (c === "bl") {
            wrap.style.left = "16px"
            wrap.style.bottom = "16px"
        } else if (c === "tr") {
            wrap.style.right = "16px"
            wrap.style.top = "16px"
        } else {
            wrap.style.left = "16px"
            wrap.style.top = "16px"
        }
        wrap.style.transform = ""
        if (!holdsStill()) bringIntoSight()
    }
    // The part of the page the reader sees. A phone shows a part of a page that is wider than its screen, while
    // "fixed" counts from the edges of all of it. The shift comes from the two sizes alone: where the panel is drawn
    // says nothing while a page still slides in. A strip as thin as a scroll bar is one, and hides nothing.
    const SCROLL_BAR = 20 / Math.min(1, window.devicePixelRatio || 1)
    const pageScale = /initial-scale\s*=\s*([\d.]+)/.exec(
        document.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content ?? ""
    )
    const ownScale = Math.max(1, Number(pageScale?.[1]) || 1)
    let normalScale = ownScale
    let isZoomed = false
    let openHeight = 0
    let laidOut = { width: window.innerWidth, height: window.innerHeight }
    function shownPart() {
        const v = window.visualViewport
        return v
            ? { left: v.offsetLeft, top: v.offsetTop, right: v.offsetLeft + v.width, bottom: v.offsetTop + v.height }
            : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
    }
    // On a page read from right to left, what a phone does not show is on the left of its first view.
    function fixedArea() {
        const { direction } = getComputedStyle(document.body ?? document.documentElement)
        const right = direction === "rtl" ? document.documentElement.clientWidth : window.innerWidth
        return { left: right - window.innerWidth, right }
    }
    function bringIntoSight() {
        const shown = shownPart()
        const area = fixedArea()
        const hidden = (size: number) => (size > SCROLL_BAR ? size : 0)
        const x = corner.endsWith("r") ? -hidden(area.right - shown.right) : hidden(shown.left - area.left)
        const y = corner.startsWith("b") ? -hidden(window.innerHeight - shown.bottom) : hidden(shown.top)
        const shift = x || y ? `translate(${x}px, ${y}px)` : ""
        if (wrap.style.transform !== shift) wrap.style.transform = shift
        const height = `min(70vh, ${Math.floor(shown.bottom - shown.top) - 32}px)`
        if (panel.style.maxHeight !== height) panel.style.maxHeight = height
    }
    // A reader who zooms in looks at the page, and one who types needs the space above the keyboard.
    function holdsStill() {
        const v = window.visualViewport
        if (!v) return true
        const { innerWidth, innerHeight } = window
        // Turning the phone lays the page out anew, and the browser may scale it to fit: that is nobody zooming in.
        if (innerWidth !== laidOut.width || Math.abs(innerHeight - laidOut.height) > laidOut.height / 4) {
            laidOut = { width: innerWidth, height: innerHeight }
            openHeight = 0
            if (!isZoomed) normalScale = Math.max(ownScale, v.scale)
            return false
        }
        isZoomed = v.scale > normalScale + 0.01
        if (isZoomed) return true
        const height = v.height * v.scale
        const isTyping = document.activeElement?.matches("input, textarea, [contenteditable], iframe")
        if (!isTyping || !openHeight) openHeight = height
        return height < openHeight * 0.85
    }
    let sightPending = false
    function keepInSight() {
        if (sightPending || dragging) return
        sightPending = true
        requestAnimationFrame(() => {
            sightPending = false
            if (!tornDown && !dragging && !holdsStill()) bringIntoSight()
        })
    }
    function cornerPoint(c: Corner): [number, number] {
        const { left, top, right, bottom } = shownPart()
        if (c === "br") return [right - 40, bottom - 40]
        if (c === "bl") return [left + 40, bottom - 40]
        if (c === "tr") return [right - 40, top + 40]
        return [left + 40, top + 40]
    }
    function cornerBlocked(c: Corner): boolean {
        const [x, y] = cornerPoint(c)
        const elAt = document.elementFromPoint(x, y)
        if (!elAt || elAt === document.body || elAt === document.documentElement) return false
        // Walk up: blocked if an ancestor is fixed/sticky (a site widget sitting in that corner).
        let node: Element | null = elAt
        for (let i = 0; node && i < 6; i++) {
            const pos = getComputedStyle(node).position
            if (pos === "fixed" || pos === "sticky") return true
            node = node.parentElement
        }
        return false
    }
    let corner: Corner = "br"
    try {
        const saved = localStorage.getItem(CORNER_KEY)
        if (saved === "br" || saved === "bl" || saved === "tr" || saved === "tl") corner = saved
    } catch {}
    // If the chosen corner is blocked by a site element, pick the first clear one.
    if (cornerBlocked(corner)) {
        corner = (["tr", "bl", "tl", "br"] as Corner[]).find(c => !cornerBlocked(c)) ?? corner
    }
    // Drag the handle to re-dock; a short press without movement counts as a click (expand).
    let dragging = false
    placeCorner(corner)
    window.visualViewport?.addEventListener("scroll", keepInSight, { passive: true })
    window.visualViewport?.addEventListener("resize", keepInSight, { passive: true })
    let startX = 0,
        startY = 0,
        moved = false,
        isTouch = false,
        isHeld = false
    handle.addEventListener("pointerdown", e => {
        if (!e.isTrusted) return
        dragging = true
        moved = false
        isTouch = e.pointerType !== "mouse"
        isHeld = false
        startX = e.clientX
        startY = e.clientY
        handle.setPointerCapture(e.pointerId)
        handle.classList.add("dragging")
    })
    handle.addEventListener("pointermove", e => {
        if (!dragging) return
        if (Math.abs(e.clientX - startX) > 6 || Math.abs(e.clientY - startY) > 6) moved = true
        if (!moved) return
        wrap.style.right = wrap.style.bottom = "auto"
        wrap.style.transform = ""
        wrap.style.left = e.clientX - 24 + "px"
        wrap.style.top = e.clientY - 24 + "px"
    })
    handle.addEventListener("pointerup", e => {
        if (!dragging) return
        dragging = false
        handle.classList.remove("dragging")
        try {
            handle.releasePointerCapture(e.pointerId)
        } catch {}
        if (!moved) {
            if (isHeld) show(true)
            return
        }
        // Snap to nearest corner by pointer position.
        const shown = shownPart()
        const right = e.clientX > (shown.left + shown.right) / 2
        const bottom = e.clientY > (shown.top + shown.bottom) / 2
        corner = (bottom ? (right ? "br" : "bl") : right ? "tr" : "tl") as Corner
        placeCorner(corner)
        try {
            localStorage.setItem(CORNER_KEY, corner)
        } catch {}
    })
    // Not on pointerup: a touch clicks after it, on what is under the finger by then, and that would be the open panel.
    // Firefox for Android sends no click after a long press, but asks for a menu while the finger is still down.
    handle.addEventListener("contextmenu", event => {
        isHeld = event.isTrusted && dragging && isTouch
    })
    handle.addEventListener("click", event => {
        if (event.isTrusted && !moved) show(true)
    })
    handle.addEventListener("pointercancel", () => {
        if (!dragging) return
        dragging = false
        handle.classList.remove("dragging")
        placeCorner(corner)
    })
    minBtn.addEventListener("click", (event: MouseEvent) => {
        if (event.isTrusted) show(false)
    })

    // Honest panel state. Both helpers below are inline copies of the ones in panel-state.ts (this
    // function is serialised into the page and cannot import); panel-state.test.ts keeps them in sync.
    function selectPanelState(input: PanelStateInput): PanelState {
        const resolved = input.mangaResolved || input.listCount > 1
        if (input.mode === "official") {
            return resolved || input.backoffExhausted || input.labelResolved ? "tracking-page" : "detecting"
        }
        if (resolved) return input.mode === "detected" ? "needs-follow" : "followed"
        if (input.backoffExhausted) return input.keepDeclined ? "tracking-page" : "couldnt-read-list"
        return input.hasNeighbour || input.labelResolved ? "tracking-page" : "detecting"
    }
    function panelStateText(state: PanelState, label: string): PanelText {
        if (state === "detecting")
            return { handle: label || "Detecting...", footer: "detecting chapter...", retry: false }
        if (state === "tracking-page")
            return { handle: label || "This page", footer: "tracking this page", retry: false }
        if (state === "needs-follow") {
            return { handle: label || "Detected", footer: "not followed yet", retry: false }
        }
        if (state === "couldnt-read-list") {
            return { handle: "Couldn't read list", footer: "couldn't read the chapter list", retry: true }
        }
        return { handle: label || "Tracking", footer: "tracked by StoryHoard", retry: false }
    }
    let rescansDone = 0
    // The chapters in the dropdown, without the entry that stands for this one while no list has it.
    const listedCount = () => chapSel.options.length - (curOpt.parentNode === chapSel ? 1 : 0)
    function currentPanelState(): PanelState {
        return selectPanelState({
            mode,
            labelResolved: chapLabel !== "",
            listCount: listedCount(),
            mangaResolved: !!panelMangaId || detectedDeclined,
            hasNeighbour: !!prevUrl || !!nextUrl,
            backoffExhausted: rescansDone >= RESCAN_DELAYS.length,
            keepDeclined: detectedDeclined || followedDeclined
        })
    }
    function renderPanelState() {
        const state = currentPanelState()
        const text = panelStateText(state, chapLabel)
        // Runs on every scroll frame: write only what changed, so a steady scroll mutates nothing.
        if (handleLabel.textContent !== text.handle) handleLabel.textContent = text.handle
        if (footerText.textContent !== text.footer) footerText.textContent = text.footer
        if (retryBtn.hidden !== !text.retry) retryBtn.hidden = !text.retry
        if (retryBtn.disabled !== scanTimerPending) retryBtn.disabled = scanTimerPending
        // Once the panel stops detecting and no kept title has named the page (a followed site with auto-add
        // off, or a page the background declined), the heading shows the page's own name. A kept title's name
        // from loadSiblings replaces it.
        if (nowTitle.textContent === "Detecting chapter...") {
            if (state === "couldnt-read-list") nowTitle.textContent = "Couldn't read the chapter list"
            else if (state !== "detecting") nowTitle.textContent = pageName()
        }
    }
    function pageName(): string {
        const ogTitle = document.querySelector<HTMLMetaElement>("meta[property='og:title']")?.content ?? ""
        return (ogTitle || document.title).replace(/\s+/g, " ").trim().slice(0, 120) || "This page"
    }

    // scroll progress -> rail + handle label
    let railPct = -1
    function updateProgress() {
        if (tornDown) return
        const r = document.documentElement
        const scrollable = r.scrollHeight - r.clientHeight
        // A chapter that fits the viewport (nothing to scroll) is fully visible = at the end, so
        // treat it as 100% (otherwise auto-mark-read could never fire on short chapters).
        const pct = scrollable > 0 ? Math.round((window.scrollY / scrollable) * 100) : 100
        // The rail moves in whole percents: a frame inside the same percent leaves it untouched.
        if (pct !== railPct) {
            railPct = pct
            railFill.style.width = pct + "%"
        }
        // Auto mark-read once, when the reader reaches the end - but only after arming (see above),
        // so the pre-layout mount frame can't mark an unviewed chapter read.
        if (autoMarkRead && autoMarkArmed && !autoMarked && pct >= 98) {
            autoMarked = true
            track("auto-mark")
            void trackChapter()
        }
        renderPanelState()
    }
    let rafPending = false
    function onScroll() {
        autoMarkArmed = true // a real scroll means the page has laid out and the user is engaged
        if (rafPending) return
        rafPending = true
        requestAnimationFrame(() => {
            updateProgress()
            rafPending = false
        })
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    // A short chapter that needs no scroll still arms after a settle delay (enough for images to
    // lay out), so "auto mark-read at end" works there too without firing on the pre-layout frame.
    later(() => {
        autoMarkArmed = true
        updateProgress()
    }, 2500)

    // The chapter label the page itself shows: the selected entry of a chapter dropdown, else the link to
    // this chapter in a chapter list, else the document title when it names a chapter: a title that only ends
    // in a number ("Mob Psycho 100") is the series name. The background reads the chapter number from it for
    // a site whose URL carries only an internal chapter id.
    function currentChapterLabel(): string {
        const titleNamesChapter =
            /(?:\b(?:chapter|chap|ch|episode|ep|issue|no)\b\.?\s*|#\s*|[第제]\s*)\d|\d\s*(?:话|話|章|回|集|화)/i
        const text = pageChapterLabel() || (titleNamesChapter.test(document.title) ? document.title : "")
        return text.replace(/\s+/g, " ").trim().slice(0, 200)
    }
    function pageChapterLabel(): string {
        const SELECTED = [
            "select[class*='chapter' i] option:checked",
            "select[id*='chapter' i] option:checked",
            "select[name*='chapter' i] option:checked",
            "[class*='chapter' i] [aria-current]",
            "[id*='chapter' i] [aria-current]",
            "[class*='chapter' i] .active",
            "[class*='chapter' i] .current",
            "[id*='chapter' i] .active",
            "[id*='chapter' i] .current"
        ].join(", ")
        let text = ""
        try {
            text = (document.querySelector(SELECTED)?.textContent ?? "").trim()
            if (!text) {
                for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).slice(0, 3000)) {
                    if (a.closest("#" + HOST_ID) || a.href.split("#")[0] !== chapterUrl.split("#")[0]) continue
                    text = (a.textContent ?? "").trim()
                    if (text) break
                }
            }
        } catch {}
        return text.replace(/\s+/g, " ").trim().slice(0, 200)
    }
    // With no chapter list and no resolved label, the dropdown's lone entry shows the page's own chapter label
    // instead of "This chapter". Run from the bounded rescans, not on every scroll frame: it reads the DOM.
    function settlePageChapterLabel() {
        const state = currentPanelState()
        if (state === "detecting" || state === "couldnt-read-list") return
        if (chapLabel || listedCount() > 1 || curOpt.textContent !== "This chapter") return
        const own = pageChapterLabel()
        if (own) curOpt.textContent = own
    }
    // Marks this chapter read. A click here and the end-of-chapter auto-mark are treated alike: the page can
    // draw over the panel, so neither adds a title the auto-add setting (and, on a detected site, its caps)
    // would not. Resolves "marked" when the chapter was recorded on a title the library keeps, "not-kept" when
    // the title is not in the library and may not be added from the page, and "failed" for anything else.
    function trackChapter(): Promise<MarkOutcome> {
        if (tornDown) return Promise.resolve("failed")
        const label = currentChapterLabel()
        // A detected page has no registered source for chapter:track to resolve; the background keeps its
        // own tracking-only record instead.
        const message = isDetected
            ? { type: "work:track-detected", url: chapterUrl, markRead: true }
            : { type: "chapter:track", url: chapterUrl }
        return ext.runtime
            .sendMessage({ ...message, ...(label ? { label } : {}) })
            .then((resp: any): MarkOutcome => {
                if (resp?.ok !== true) return "failed"
                if (resp.data?.tracked === true) return "marked"
                return resp.data?.reason === "not-kept" ? "not-kept" : "failed"
            })
            .catch((): MarkOutcome => "failed")
    }
    // Says what a Mark read came to. A title the page may not add is pointed at the toolbar button, which can.
    function showMarkOutcome(button: HTMLButtonElement, outcome: MarkOutcome) {
        if (outcome === "marked") {
            button.textContent = "Marked ✓"
            return
        }
        if (outcome === "not-kept") {
            button.textContent = NOT_KEPT
            notKeptHelp.hidden = false
            return
        }
        button.textContent = "Couldn't mark, try again"
        button.disabled = false
    }

    function track(action: string) {
        ext.runtime
            .sendMessage({ type: "analytics:record", event: "panel_action", detail: JSON.stringify({ action }) })
            .catch(() => {})
    }

    let prevUrl: string | null = null
    let nextUrl: string | null = null
    // Set when the page's own prev/next control supplied a side. On an official source the site's own
    // nav link is the authoritative adjacent chapter (the fetched list can be partial or paginated, which
    // would otherwise make the dropdown-derived sibling skip episodes), so a page-seeded side is kept
    // rather than overwritten by the list sibling.
    let prevFromPage = false
    let nextFromPage = false
    // The page's own previous and next links, kept apart from what the buttons currently point at.
    let pagePrevUrl: string | null = null
    let pageNextUrl: string | null = null

    // The chapter number spelled out in an address's last segment, ignoring a trailing page file.
    function chapterNumberInUrl(url: string): number | null {
        try {
            const segments = new URL(url).pathname.split("/").filter(Boolean)
            if (/^\d+\.html$/i.test(segments[segments.length - 1] ?? "")) segments.pop()
            const last = segments[segments.length - 1] ?? ""
            const number = `(\\d+${_support?.addressDecimal ?? ""})`
            const match =
                new RegExp(`^${number}(?:[-_]\\d{3,})?$`, "i").exec(last) ??
                new RegExp(`(?:^|[-_.])(?:chapter|chap|ch|episode|ep|c)[-_.]*${number}(?![0-9a-z])`, "i").exec(last)
            if (!match) return null
            const value = Number(match[1]!.replace(/[_-](?:part[_-])?/i, "."))
            return Number.isFinite(value) ? value : null
        } catch {
            return null
        }
    }
    // The stored list can be partial, so its neighbour may skip chapters. The page's own link wins when the
    // numbers prove it is a nearer chapter. A link with no readable number is never preferred: a "next" that
    // turns a page inside this chapter must not replace the next chapter. One beside this page, in a folder with a chapter
    // number of its own the list's neighbour is not in, turns a page too ("/chapter-5/3" to "/chapter-5/4").
    function pageStepIsCloser(pageUrl: string, listUrl: string, direction: 1 | -1): boolean {
        const [folder, folderOfLink, folderInList] = [chapterUrl, pageUrl, listUrl].map(url =>
            url.replace(/[?#].*/, "").replace(/(?:\/(?:pages?|pg|p))?\/[^/]*\/?$/i, "")
        )
        if (folder === folderOfLink && folder !== folderInList && chapterNumberInUrl(folder!) !== null) return false
        const here = chapterNumberInUrl(chapterUrl)
        const page = chapterNumberInUrl(pageUrl)
        const list = chapterNumberInUrl(listUrl)
        if (here === null || page === null || list === null) return false
        return direction === 1 ? here < page && page < list : list < page && page < here
    }

    // A site that lists its chapters out of order links "next" to the chapter that stands beside this one in its list,
    // which can be an earlier one. That shows only in two addresses that differ in the chapter's number alone: another
    // volume, season or side story counts from 1 again. From 1000 up the number can be an id (SHORT_ID_MIN).
    function goesBackwards(pageUrl: string, direction: 1 | -1): boolean {
        const [own, link] = [chapterUrl, pageUrl].map(url =>
            /^(.*?)(\d+)((?:\.html?)?\/?(?:\?.*)?)$/i.exec(url.replace(/#.*/, ""))
        )
        const here = chapterNumberInUrl(chapterUrl)
        const page = chapterNumberInUrl(pageUrl)
        if (!own || !link || own[1] !== link[1] || own[3] !== link[3]) return false
        if (here === null || page === null || Math.max(here, page) >= 1000) return false
        // Part 10 comes after part 9, though 10.10 is the lower number.
        return (page - here) * direction < 0 && (Number(link[2]) - Number(own[2])) * direction < 0
    }

    ;(function seedNavFromDom() {
        try {
            const cu = new URL(chapterUrl)
            const epNo = Number(cu.searchParams.get("episode_no"))
            const titleNo = cu.searchParams.get("title_no")
            if (!epNo || !titleNo || isNaN(epNo)) return
            const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="episode_no="]'))
            for (const a of anchors) {
                try {
                    const au = new URL(a.href || a.getAttribute("href") || "", location.origin)
                    if (au.searchParams.get("title_no") !== titleNo) continue
                    const aEpNo = Number(au.searchParams.get("episode_no"))
                    if (aEpNo === epNo - 1 && !prevUrl) {
                        prevUrl = au.toString()
                        bprev.disabled = false
                    }
                    if (aEpNo === epNo + 1 && !nextUrl) {
                        nextUrl = au.toString()
                        bnext.disabled = false
                    }
                } catch {}
            }
        } catch {}
    })()
    // A previous / next hint left in this isolated world before the panel ran (the local testing build sets
    // one for a site whose own controls the generic seed below cannot read). Only a link on this origin
    // fills a side that is still empty.
    ;(function seedNavFromHint() {
        try {
            const hint = (globalThis as { __amrNavHint__?: { url?: unknown; prev?: unknown; next?: unknown } })
                .__amrNavHint__
            if (!hint || hint.url !== pageUrl) return
            const sameOrigin = (value: unknown): value is string =>
                typeof value === "string" && new URL(value).origin === location.origin
            if (sameOrigin(hint.prev) && !prevUrl) {
                prevUrl = hint.prev
                bprev.disabled = false
            }
            if (sameOrigin(hint.next) && !nextUrl) {
                nextUrl = hint.next
                bnext.disabled = false
            }
        } catch {}
    })()

    // Generic prev/next seed from the page's own controls. Before a chapter list is recorded there is no
    // database neighbour, but the page itself usually carries its own previous / next chapter controls
    // (rel="prev"/"next", or a link labelled that way). Read those, accepting only a link to another
    // page on this origin with the same path shape as this chapter (so a "next page" of a series
    // listing, a login link, or an ad never becomes the next chapter). Idempotent: fills only a side
    // that is still empty, and is re-run once the page has finished rendering. Official sources are
    // included now too: their own next/prev button is the ground truth when the fetched list is partial.
    function seedGenericNavFromDom() {
        if (pagePrevUrl && pageNextUrl) return
        try {
            const here = new URL(chapterUrl)
            // A trailing page file ("/c001/1.html") is a page of the chapter, not part of its address.
            const chapterSegments = (pathname: string): string[] => {
                const segments = pathname.split("/").filter(Boolean)
                if (/^\d+\.html$/i.test(segments[segments.length - 1] ?? "")) segments.pop()
                return segments
            }
            const hereSegments = chapterSegments(here.pathname)
            const withoutNumber = (segment: string | undefined): string => (segment ?? "").replace(/\d+$/, "")
            const PREV = /\bprev(?:ious)?\b|←|上一?[章话話回集]|前の?話|이전\s*화/i
            const NEXT = /\bnext\b|→|下一?[章话話回集]|次の?話|다음\s*화/i
            const usable = (a: HTMLAnchorElement): string | null => {
                if (a.closest("#" + HOST_ID)) return null
                if (a.getAttribute("aria-disabled") === "true" || /\bdisabled\b/i.test(a.className)) return null
                try {
                    const u = new URL(
                        chapterUrlWithoutPage(new URL(a.getAttribute("href") ?? "", location.href).toString())
                    )
                    if (u.origin !== here.origin) return null
                    const segments = chapterSegments(u.pathname)
                    if (segments.length !== hereSegments.length) return null
                    if (segments.join("/") === hereSegments.join("/")) return null
                    // A flat address is one segment, so the title and number share it: only the number may differ.
                    const sameArea =
                        segments.length === 1
                            ? withoutNumber(segments[0]) === withoutNumber(hereSegments[0])
                            : segments[0] === hereSegments[0]
                    return sameArea ? u.toString() : null
                } catch {
                    return null
                }
            }
            for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).slice(0, 1000)) {
                const label = [
                    (a.textContent ?? "").trim().slice(0, 40),
                    a.getAttribute("aria-label") ?? "",
                    a.getAttribute("title") ?? "",
                    a.getAttribute("rel") ?? ""
                ].join(" ")
                const wantsPrev = !pagePrevUrl && PREV.test(label)
                const wantsNext = !pageNextUrl && NEXT.test(label)
                if (!wantsPrev && !wantsNext) continue
                const target = usable(a)
                if (!target || goesBackwards(target, wantsPrev ? -1 : 1)) continue
                if (wantsPrev) pagePrevUrl = target
                else if (wantsNext) pageNextUrl = target
                if (pagePrevUrl && pageNextUrl) break
            }
            if (pagePrevUrl && (!prevUrl || pageStepIsCloser(pagePrevUrl, prevUrl, -1))) {
                prevUrl = pagePrevUrl
                prevFromPage = true
                bprev.disabled = false
            }
            if (pageNextUrl && (!nextUrl || pageStepIsCloser(pageNextUrl, nextUrl, 1))) {
                nextUrl = pageNextUrl
                nextFromPage = true
                bnext.disabled = false
            }
        } catch {}
    }
    seedGenericNavFromDom()

    // The chapter list the site renders in the user's own page (a dropdown or list its script built),
    // read from the DOM only - the panel never requests anything. Scoped to the profile's declared
    // selectors when it has them, else to the usual chapter-list containers; an anchor or option
    // outside those (a "latest updates" widget, a footer) is never read.
    const LIST_ITEM_CAP = 2000
    function readRenderedChapterList(): Array<{ url: string; text: string }> {
        const KNOWN_CONTAINERS = [
            "select[class*='chapter' i]",
            "select[id*='chapter' i]",
            "select[name*='chapter' i]",
            "[class*='chapter-list' i]",
            "[class*='chapterlist' i]",
            "[class*='chapters' i]",
            "[class*='episode-list' i]",
            "[id*='chapter-list' i]",
            "[id*='chapterlist' i]",
            "[id*='chapters' i]",
            "ul.chapters",
            "#chapters"
        ].join(", ")
        const query = (root: ParentNode, selector: string): Element[] => {
            try {
                return Array.from(root.querySelectorAll(selector))
            } catch {
                return []
            }
        }
        type Item = { url: string; text: string }
        const items = new Map<string, Item>()
        const names = new Map<string, Item>()
        // Whether a text can name the half chapter its address can be: "Chapter 13.1" for "/chapter-13-1-the-gate". So
        // can the name of a series, "2.5 Dimensional Demo", so it never replaces another text: the background decides.
        const canNameHalf = ({ url, text }: Item) =>
            [...text.normalize("NFKC").matchAll(/(?<!\d[.,]?)0{0,3}(\d{1,6})[.,](\d\d?)(?![.,]?\d)/g)].some(
                ([, whole, part]) => new RegExp(`(?<!\\d)0*${whole}[-_]${part}(?!\\d)`).test(url)
            )
        const add = (raw: string | null, text: string | null) => {
            if (!raw) return
            let absolute: string
            try {
                absolute = new URL(raw, location.href).toString()
            } catch {
                return
            }
            const item = { url: absolute, text: (text ?? "").replace(/\s+/g, " ").trim().slice(0, 200) }
            const first = items.get(absolute)
            if (!first && items.size < LIST_ITEM_CAP) items.set(absolute, item)
            // A picture or "Latest" can link to a chapter before the name that says it is a half does.
            if (first && item.text !== first.text && canNameHalf(item)) names.set(`${absolute} ${item.text}`, item)
        }
        // Where a menu goes when a chapter is picked. Its value can be only the chapter's name in the address ("chapter-8").
        // Then the address beside it that ends in that name counts. Without one the name stands in the folder of this
        // chapter, when the menu has this chapter's own name picked. A bare number can be a page of this chapter.
        const [, folder, ownName, slash] = /^(.*\/)([^/]+)(\/?)$/.exec(chapterUrl.replace(/[?#].*/, "")) ?? []
        const addressOf = (option: HTMLOptionElement): string => {
            const name = option.value
            if (!/^[a-z][\w-]*\d[\w-]*$/i.test(name)) return name
            const address = option.getAttribute("data-redirect")
            if (address?.replace(/\/$/, "").endsWith("/" + name)) return address
            return option.closest("select")?.value === ownName ? folder + name + slash : name
        }
        const containers = renderedSelectors?.container
            ? query(document, renderedSelectors.container)
            : query(document, KNOWN_CONTAINERS)
        for (const container of containers.slice(0, 10)) {
            if (container.closest("#" + HOST_ID)) continue
            const entries = renderedSelectors?.item
                ? query(container, renderedSelectors.item)
                : query(container, "a[href], option[value]")
            for (const entry of entries.slice(0, LIST_ITEM_CAP)) {
                if (entry instanceof HTMLOptionElement) add(addressOf(entry), entry.textContent)
                else if (entry instanceof HTMLAnchorElement) add(entry.getAttribute("href"), entry.textContent)
                else add(entry.querySelector("a[href]")?.getAttribute("href") ?? null, entry.textContent)
            }
        }
        return [...items.values(), ...names.values()].slice(0, LIST_ITEM_CAP)
    }

    // Send the list read from the page to the background (only when it changed since the last send),
    // which keeps just this site's own chapters, fills the dropdown and notices new chapters. Sent on
    // followed and detected sites; the background ignores any other source and validates every link.
    let renderedListSignature = ""
    function reportRenderedList() {
        // Official and followed sources report their on-page list too, not just detected ones: a source
        // whose list the extension fetches slowly, partially or not at all (a JS-rendered, paginated or
        // bot-walled list) still fills its dropdown from the user's own page at once instead of stranding
        // the panel on "Detecting chapter...". Every link is re-validated against the source's own origins
        // and chapter shape in the background (chaptersFromObservedList), so reading generic containers is
        // safe; a source with declared selectors still uses them.
        if (isDetected && !detectedRecorded) return
        const items = readRenderedChapterList()
        if (items.length === 0) return
        const signature = JSON.stringify(items)
        if (signature === renderedListSignature) return
        ext.runtime
            .sendMessage({
                type: "work:record-chapter-list",
                url: chapterUrl,
                ...(panelMangaId ? { mangaId: panelMangaId } : {}),
                items
            })
            .then((resp: any) => {
                if (!resp?.ok || !resp.data || (!resp.data.recorded && !resp.data.advanced)) return
                // Remember this list as sent ONLY after the worker confirms it recorded/advanced. A
                // send that lands on a cold worker (sources not yet registered) records nothing;
                // leaving the signature unset lets the next backoff scan re-send instead of caching
                // the failure and skipping forever - the first-load "stuck on This chapter" bug.
                renderedListSignature = signature
                loadChapterDropdown()
                loadSiblings()
            })
            .catch(() => {})
    }
    // A cold service worker (still registering sources) or a script-built list not yet in the DOM
    // both make the first scan come back empty. Retry on a bounded geometric backoff, re-running the
    // whole resolve each tick (generic nav + on-page list report + dropdown + siblings), and stop as
    // soon as the dropdown has filled past the lone "This chapter" entry. Replaces the old two fixed
    // 1.5s/6s timeouts, which could not recover when the first list report landed on a cold worker
    // (see reportRenderedList).
    const RESCAN_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000]
    let rescanIndex = 0
    // Knowing the title is not enough to stop: on a first visit it is saved before its chapter list, so
    // stopping there leaves the dropdown and prev/next empty until the page is opened again.
    function scanSettled(): boolean {
        return listedCount() > 1
    }
    // A detected page has no registered source, so no title exists for its list to attach to until the
    // background has kept its tracking-only record of the visit. Success-gated like the list report:
    // asked again on each rescan until the background answers, and again once the page shows a readable
    // chapter label when the address alone carries no chapter number.
    function ensureDetectedRecord() {
        if (tornDown) return
        if (!isDetected || detectedRecorded) return
        const label = currentChapterLabel()
        ext.runtime
            .sendMessage({ type: "work:track-detected", url: chapterUrl, ...(label ? { label } : {}) })
            .then((resp: any) => {
                if (!resp?.ok || !resp.data?.supported || resp.data.retry) return
                detectedRecorded = true
                if (!resp.data.tracked) {
                    detectedDeclined = true
                    renderPanelState()
                    return
                }
                loadSiblings()
                reportRenderedList()
            })
            .catch(() => {})
    }
    // True from the moment a scan is scheduled until it runs: a scan chain is in flight, and another must not
    // be started beside it (two chains would share rescanIndex and double every request).
    let scanTimerPending = false
    function scheduleRescan() {
        if (rescanIndex >= RESCAN_DELAYS.length) return
        scanTimerPending = true
        later(() => {
            scanTimerPending = false
            scanRenderedPage()
        }, RESCAN_DELAYS[rescanIndex++]!)
    }
    function scanRenderedPage() {
        if (!hostEl.isConnected) return
        rescansDone += 1
        seedGenericNavFromDom()
        bprev.disabled = !prevUrl
        bnext.disabled = !nextUrl
        ensureDetectedRecord()
        reportRenderedList()
        if (!scanSettled()) {
            loadChapterDropdown()
            loadSiblings()
        }
        if (!scanSettled()) scheduleRescan()
        renderPanelState()
        settlePageChapterLabel()
        syncScrollToggle()
    }
    // Manual retry after the bounded backoff gave up: start the whole resolve over.
    function retryScan() {
        if (scanTimerPending) return
        rescanIndex = 0
        rescansDone = 0
        renderedListSignature = ""
        if (nowTitle.textContent === "Couldn't read the chapter list") nowTitle.textContent = "Detecting chapter..."
        renderPanelState()
        scheduleRescan()
    }
    retryBtn.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted || retryBtn.disabled || scanTimerPending) return
        track("retry-list")
        retryScan()
    })
    ensureDetectedRecord()
    scheduleRescan()

    function loadSiblings() {
        ext.runtime
            .sendMessage({ type: "chapter:siblings", url: chapterUrl })
            .then((resp: any) => {
                if (!resp?.ok || !resp.data) return
                const d = resp.data as {
                    prevUrl: string | null
                    nextUrl: string | null
                    mangaTitle: string | null
                    chapterTitle: string | null
                    mangaId: string | null
                    autoAdd?: boolean
                }
                if (isFollowed) followedDeclined = d.mangaId === null && d.autoAdd === false
                // On an official source the page's own nav link wins: the fetched list can be partial
                // (a paginated or fast-pass-gated series), so its adjacent sibling would skip episodes
                // the site's own next button steps through correctly.
                const keepPagePrev = pagePrevUrl && d.prevUrl && pageStepIsCloser(pagePrevUrl, d.prevUrl, -1)
                const keepPageNext = pageNextUrl && d.nextUrl && pageStepIsCloser(pageNextUrl, d.nextUrl, 1)
                if (d.prevUrl !== null && !(isOfficial && prevFromPage) && !keepPagePrev) prevUrl = d.prevUrl
                if (d.nextUrl !== null && !(isOfficial && nextFromPage) && !keepPageNext) nextUrl = d.nextUrl
                if (d.mangaTitle) nowTitle.textContent = d.mangaTitle
                if (d.chapterTitle) {
                    chapLabel = d.chapterTitle
                    applyCurrentChapterLabel()
                }
                bprev.disabled = !prevUrl
                bnext.disabled = !nextUrl
                updateProgress()
                if (d.mangaId) {
                    const firstResolve = panelMangaId !== d.mangaId
                    panelMangaId = d.mangaId
                    if (firstResolve) {
                        loadPrefs(d.mangaId)
                        flushPendingPrefs()
                    }
                }
            })
            .catch(() => {})
    }
    loadSiblings()

    // Load this title's saved reading prefs and apply them on a followed site, flipping the toggles
    // without re-saving. Official sites skip this (see the note above the prefs state).
    function loadPrefs(mangaId: string) {
        if (!isFollowed) return
        ext.runtime
            .sendMessage({ type: "library:get", mangaId })
            .then((resp: any) => {
                const m = resp?.ok ? resp.data : null
                if (!m) return
                // Skip any key the user already changed since the panel opened (buffered in
                // pendingPrefs) - their in-flight choice wins over the older stored value.
                if (!touchedPrefs.has("pageFit") && m.pageFit === "width") {
                    setLayer("fit", FIT_CSS)
                    setFitTog?.(true)
                }
                if (!touchedPrefs.has("noGapContinuous") && m.noGapContinuous === true) {
                    setLayer("nogap", NO_GAP_CSS)
                    setNoGapTog?.(true)
                }
                if (!touchedPrefs.has("continuousScroll") && m.continuousScroll === true) {
                    setLayer("scroll", SCROLL_CSS)
                    document.documentElement.setAttribute("data-amr-continuous", "1")
                    setScrollTog?.(true)
                }
                if (
                    !touchedPrefs.has("readerTheme") &&
                    (m.readerTheme === "auto" || m.readerTheme === "light" || m.readerTheme === "dark")
                ) {
                    setThemeSeg?.(m.readerTheme)
                }
                if (
                    !touchedPrefs.has("pageWidthPct") &&
                    typeof m.pageWidthPct === "number" &&
                    m.pageWidthPct >= 30 &&
                    m.pageWidthPct < 100
                ) {
                    setWidth?.(m.pageWidthPct)
                }
            })
            .catch(() => {})
    }

    // Ask the ranker whether a clearly-better version exists for this title. Shows the quiet hint
    // only when it does; the button opens the best source's own page in this tab (user action).
    ext.runtime
        .sendMessage({ type: "work:best-for-url", url: chapterUrl })
        .then((resp: any) => {
            if (!resp?.ok || !resp.data?.hasBetter) return
            // Only a verified official site is ever offered here (the handler returns nothing for a
            // better-but-unofficial version), so we never point a reader at another scanlation.
            const d = resp.data as { bestUrl?: string; bestIsOfficial?: boolean }
            if (!d.bestUrl || !d.bestIsOfficial) return
            hintText.textContent = "More chapters on the official site"
            hintBtn.addEventListener("click", (event: MouseEvent) => {
                if (!event.isTrusted) return
                track("open-better")
                // Only navigate to an http(s) destination (defense in depth with the handler guard).
                if (!/^https?:\/\//i.test(d.bestUrl!)) return
                try {
                    location.assign(d.bestUrl!)
                } catch {}
            })
            hint.style.display = "flex"
        })
        .catch(() => {})

    btrack.addEventListener("click", (event: MouseEvent) => {
        if (!clickIsGenuine(event, btrack)) return
        track("mark-read")
        btrack.disabled = true
        btrack.textContent = "Marking..."
        void trackChapter().then(outcome => {
            if (!tornDown) showMarkOutcome(btrack, outcome)
        })
    })
    bprev.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted || !prevUrl) return
        track("prev")
        bprev.textContent = "← Going..."
        bprev.disabled = true
        bnext.disabled = true
        window.removeEventListener("scroll", onScroll)
        window.location.href = prevUrl
    })
    bnext.addEventListener("click", (event: MouseEvent) => {
        if (!event.isTrusted || !nextUrl) return
        track("next")
        bnext.textContent = "Going... →"
        bprev.disabled = true
        bnext.disabled = true
        window.removeEventListener("scroll", onScroll)
        window.location.href = nextUrl
    })

    // Keyboard navigation: Left/[ = prev chapter, Right/] = next, F = fullscreen. Ignored while the
    // user is typing in a field, and when a modifier is held (so site/browser shortcuts still work).
    // FOLLOWED sites only: official sites are overlay-only, detected sites are observe-only, and the panel must not preventDefault
    // the arrow keys / hijack F over the site's own native reader.
    function onKeyDown(e: KeyboardEvent) {
        if (tornDown) return
        if (e.ctrlKey || e.metaKey || e.altKey) return
        // e.target is retargeted to the shadow host for a key pressed inside a shadow tree (our own width
        // slider and chapter select, or a site's own shadow-DOM inputs), so read the real origin from the
        // composed path, and leave keys pressed anywhere in the panel to the panel's own controls.
        const path = e.composedPath()
        if (path.includes(hostEl)) return
        const t = (path[0] ?? null) as HTMLElement | null
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ""))) return
        if ((e.key === "ArrowLeft" || e.key === "[") && prevUrl) {
            e.preventDefault()
            track("key-prev")
            window.removeEventListener("scroll", onScroll)
            window.location.href = prevUrl
        } else if ((e.key === "ArrowRight" || e.key === "]") && nextUrl) {
            e.preventDefault()
            track("key-next")
            window.removeEventListener("scroll", onScroll)
            window.location.href = nextUrl
        } else if (e.key === "f" || e.key === "F") {
            try {
                if (document.fullscreenElement) void document.exitFullscreen()
                else void document.documentElement.requestFullscreen()
            } catch {}
        }
    }
    if (isFollowed) document.addEventListener("keydown", onKeyDown)

    // SPA chapter changes (history pushState, no full reload) don't re-fire the background's
    // inject (it's gated on tabs.onUpdated status:"complete"), so without this the panel keeps the
    // PREVIOUS chapter's url, prev/next and progress - and "Mark read" would track the wrong
    // chapter. The content script runs in the isolated world and can't hook the page's own
    // pushState, so poll location.href; on a real url change, tear this panel down and re-inject a
    // fresh one for the new url. Only same-document changes reach here (a full navigation unloads
    // the page), so this never double-injects over a normal load.
    const withoutHash = (u: string) => u.split("#")[0]
    poll.id = window.setInterval(() => {
        // Replaced by a panel of another mode (the site was just followed), or removed by the page: stop,
        // leave the page alone. The replacing panel normally tears this one down first; this is the fallback.
        if (!hostEl.isConnected) {
            teardown()
            return
        }
        // A page that grows wider than the screen after the panel came up tells nobody.
        keepInSight()
        // Lazy readers add (and size) their page images after load, so keep the marked containers
        // current while any restyle layer is on.
        if (Object.values(styleEls).some(Boolean)) markReaderContainers()
        if (withoutHash(chapterUrlWithoutPage(location.href)) === withoutHash(chapterUrl)) return
        teardown()
        hostEl.remove()
        // The mode this panel was built with may be stale (the site was followed, or no longer is, since): ask
        // the background which one the new page belongs to. If it cannot say, keep the mode it had.
        const landedUrl = location.href
        const reinject = (nextMode: PanelMode, nextSelectors: RenderedListSelectors | null | undefined) =>
            injectChapterPrompt(landedUrl, officialSites, _support, nextSelectors, nextMode)
        ext.runtime
            .sendMessage({ type: "panel:resolve-mode", url: landedUrl })
            .then((resp: any) => {
                const next = resp?.ok ? resp.data : null
                if (next && (next.mode === "official" || next.mode === "followed" || next.mode === "detected")) {
                    reinject(next.mode, next.renderedSelectors ?? null)
                } else if (resp?.ok && isDetected) {
                    // A detected panel records titles as it opens. When the background says the new page is
                    // no reader page (or no longer reads as one), none goes back up on the page's word.
                    return
                } else {
                    reinject(mode, renderedSelectors)
                }
            })
            .catch(() => reinject(mode, renderedSelectors))
    }, 1200)

    if (reopen) show(true)
    updateProgress()
}
