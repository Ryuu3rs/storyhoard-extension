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
import { LAB_BUILD } from "../../build-flavor"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { getSettings } from "../../settings"
import { AMR_KOFI_URL, AMR_SUPPORT_LABEL } from "../../support"
import { injectChapterPrompt, type ChapterPromptSupport } from "./inject-chapter-prompt"
import type { PanelMode } from "./panel-state"
import { popupGuardMain } from "./popup-guard"
import { dm5ContinuousScrollMain } from "./paginated-reader"
import { labSiteNavHint } from "../../lab/site-nav"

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
        // flips data-amr-block-popups=1 (followed sites, default on). "__amr-chapter-
        // prompt__" must match HOST_ID in inject-chapter-prompt.ts (the panel host id
        // the guard whitelists so it never cancels our own clicks).
        browser.scripting
            .executeScript({
                target: { tabId },
                world: "MAIN",
                func: popupGuardMain,
                args: ["__amr-chapter-prompt__"]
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
