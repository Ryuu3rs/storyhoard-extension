import { ADDRESS_DECIMAL } from "@amr/source-sdk"
import {
    isPostOutsideSeries,
    detectedPageFor,
    findSource,
    getCachedOfficialSites,
    isOfficialHost,
    isProfileSource,
    readingSourceFor,
    renderedSelectorsOf,
    sourceAddressFor
} from "../sources"
import { userSourcesReady } from "../../background/user-sources-ready"
import { LAB_BUILD } from "../../build-flavor"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { getSettings } from "../../settings"
import { AMR_KOFI_URL, AMR_SUPPORT_LABEL } from "../../support"
import { injectChapterPrompt, type ChapterPromptSupport } from "./inject-chapter-prompt"
import type { PanelMode } from "./panel-state"
import { popupGuardMain } from "./popup-guard"
import { dm5ContinuousScrollMain } from "./paginated-reader"
import { labSiteNavHint } from "../../lab/site-nav"

// HOST_ID in inject-chapter-prompt.ts, which is serialised into the page and cannot share it.
const PANEL_HOST_ID = "__amr-chapter-prompt__"

// Put the on-site panel (and its main-world helpers) on a chapter page of a recognised source.
// Resolves false when the URL is not a chapter page of any registered source, on its own address or its www
// twin. Used when a navigation finishes loading, and right after a site is added so the panel appears without a
// reload.
//
// `panelMode: "detected"` puts the observe-only panel on a reader page that has no registered source: the
// caller has confirmed the page is a reader and that host access is already held. It never injects the
// main-world helpers (the pop-up guard and the continuous-scroll flattener belong to followed sites),
// and resolves false for a page a registered source records (on its own address or its www twin) or an official
// partner, which have their own modes.
export async function injectPanelForTab(tabId: number, url: string, panelMode?: "detected"): Promise<boolean> {
    let parsedUrl: URL
    try {
        parsedUrl = new URL(url)
    } catch {
        return false
    }
    if (panelMode === "detected") return injectDetectedPanel(tabId, url, parsedUrl)
    // A chapter on the www twin of a registered site gets that site's panel; the panel keeps the page's own
    // address, and the background files what it sends under the site's address. A page number in the address comes
    // off before the twin is looked up, as the site reads the chapter's address.
    const ownUrl = findSource(parsedUrl) ? parsedUrl : new URL(sourceAddressFor(chapterUrlWithoutPage(url)))
    const source = findSource(ownUrl)
    if (source?.match(ownUrl) !== "chapter" || (await isPostOutsideSeries(source, ownUrl))) return false

    const support: ChapterPromptSupport = {
        sourceName: source.manifest.name,
        sourceUrl: source.manifest.supportUrl ?? null,
        amrUrl: AMR_KOFI_URL,
        amrLabel: AMR_SUPPORT_LABEL,
        addressDecimal: ADDRESS_DECIMAL
    }
    // Global reading-view defaults, so the sidebar toggles start in the user's remembered state even
    // on a title with no stored per-title choice (a per-title choice still overrides, via loadPrefs).
    const [officialSites, settings] = await Promise.all([getCachedOfficialSites(), getSettings()])
    // Officialness keys off the REAL host, never a source profile's self-declared domain (R3).
    // isOfficialHost strips a trailing dot (absolute FQDN) and www, so an official site reached via
    // an absolute FQDN is not misclassified and wrongly given the restyle + blocker.
    const mode: PanelMode = isOfficialHost(parsedUrl.hostname, officialSites) ? "official" : "followed"
    const readerDefaults = {
        continuousScroll: settings.readerContinuousScroll,
        fitWidth: settings.readerFitWidth,
        noGap: settings.readerNoGap,
        theme: settings.readerTheme
    }
    if (LAB_BUILD) {
        await browser.scripting.executeScript({ target: { tabId }, func: labSiteNavHint, args: [url] }).catch(() => {})
    }
    await browser.scripting
        .executeScript({
            target: { tabId },
            func: injectChapterPrompt,
            args: [
                url,
                officialSites,
                support,
                isProfileSource(source.manifest.id) ? (renderedSelectorsOf(source.manifest.id) ?? {}) : null,
                mode,
                readerDefaults
            ]
        })
        .catch(() => {})
    // The two MAIN-world helpers below share nothing and each reads its own <html> flag lazily, so they go
    // in together, after the panel.
    await Promise.all([
        // Pop-up/pop-under guard in the MAIN world (NOT CSP-gated, unlike an inline
        // <script> the content script would append). Inert until the isolated panel
        // flips data-amr-block-popups=1 (followed sites, default on). It leaves clicks in the
        // panel host alone, so it never cancels our own.
        browser.scripting
            .executeScript({
                target: { tabId },
                world: "MAIN",
                func: popupGuardMain,
                args: [PANEL_HOST_ID]
            })
            .catch(() => {}),
        // Continuous-scroll for paginated DM5-engine readers (also MAIN world, for the
        // same CSP reason + to reach the site's own requestimagedata). Inert until the
        // panel flips data-amr-continuous=1, and a no-op on any non-DM5 page.
        browser.scripting
            .executeScript({
                target: { tabId },
                world: "MAIN",
                func: dm5ContinuousScrollMain
            })
            .catch(() => {})
    ])
    return true
}

async function injectDetectedPanel(tabId: number, url: string, parsedUrl: URL): Promise<boolean> {
    if (readingSourceFor(new URL(chapterUrlWithoutPage(url))) || detectedPageFor(url) === undefined) return false
    const officialSites = await getCachedOfficialSites()
    if (isOfficialHost(parsedUrl.hostname, officialSites)) return false
    const support: ChapterPromptSupport = {
        sourceName: parsedUrl.hostname,
        sourceUrl: null,
        amrUrl: AMR_KOFI_URL,
        amrLabel: AMR_SUPPORT_LABEL,
        addressDecimal: ADDRESS_DECIMAL
    }
    // `{}` turns the on-page chapter list read on without declaring any selectors: there is no profile to
    // supply them, so the panel reads the usual chapter-list containers only.
    await browser.scripting
        .executeScript({
            target: { tabId },
            func: injectChapterPrompt,
            args: [url, officialSites, support, {}, "detected"]
        })
        .catch(() => {})
    return true
}

// Runs in the page. Resolves whether a panel of an older version stood there. The world of that version is out of reach,
// so its panel is known by not being the one this version put up. Without its element an old script still running stops.
function removeOldPanel(hostId: string): boolean {
    const own = (globalThis as { __amrPanelState__?: { host: Element } }).__amrPanelState__?.host
    const old = [...document.querySelectorAll(`[id='${hostId}']`)].filter(element => element !== own)
    if (old.length === 0) return false
    for (const element of [...old, ...document.querySelectorAll("style[id^='__amr-layer-']")]) element.remove()
    return true
}

// After an update the open pages still show the panel of the version before, whose buttons reach nothing any more.
// A chapter of an added or official site gets a working one in its place, and nothing is recorded. A panel for a site
// that was only recognised records the page by itself, which would bring back a title that was removed meanwhile: such a
// page gets its panel with the next chapter that is opened.
export async function renewOpenPanels(): Promise<void> {
    await userSourcesReady()
    const open = await browser.tabs.query({})
    await Promise.all(
        open.map(async ({ id, url, status, discarded }) => {
            // A page still loading, or loaded again when it is shown, gets its panel from its "complete" event.
            if (id === undefined || !url || status === "loading" || discarded) return
            const [page] = await browser.scripting
                .executeScript({ target: { tabId: id }, func: removeOldPanel, args: [PANEL_HOST_ID] })
                .catch(() => [])
            if (page?.result) await injectPanelForTab(id, url)
        })
    )
}
