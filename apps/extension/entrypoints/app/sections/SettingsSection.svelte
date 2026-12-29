<script module lang="ts">
    // Settings page: rail + filter + scroll-spy. Sections are literal markup below; this
    // index only drives the rail and the "find a setting" filter.
    const SETTINGS_SECTIONS = [
        {
            id: "library",
            label: "Library & updates",
            labels: [
                "Auto-add manga",
                "Track reading on the source site",
                "Update schedule",
                "Auto-pause after N days",
                "New-chapter notifications",
                "Daily automatic backup",
                "See what changed after an update",
                "Extension updates"
            ]
        },
        {
            id: "reader",
            label: "Reader",
            labels: [
                "Default view",
                "Reading direction",
                "Page fit",
                "Page width",
                "Show page number",
                "Double-page gap",
                "Remove gaps between pages (continuous mode)",
                "Preload pages",
                "Open chapters in",
                "Chapter language"
            ]
        },
        {
            id: "appearance",
            label: "Appearance & habits",
            labels: ["Theme", "Start page", "Community link", "Daily reading goal", "Blur NSFW covers"]
        },
        { id: "account", label: "weeb.ltd account", labels: ["weeb.ltd account", "Link this device"] },
        {
            id: "community",
            label: "Privacy & community",
            labels: ["Community features", "What we collect", "Community username", "Delete my community data"]
        },
        { id: "danger", label: "Danger zone", labels: ["Clear reading history", "Clear entire library"] }
    ] as const
    export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"]

    export type SettingsCommunityProfile = {
        enabled: boolean
        username: string
        userId: string
        consentVersion: number
        consentAt: number
        needsPermission: boolean
    }

    export type SettingsExtensionUpdate = { available: boolean; latestVersion: string; releaseUrl: string }

    // Kept for the life of the page rather than the section, so leaving Settings and coming back finds the
    // same filter, rail position and open confirmations as before.
    let settingsQuery = $state("")
    let settingsActive = $state<SettingsSectionId>("library")
    let showPolicy = $state(false)
    let clearConfirm = $state<"" | "history" | "all">("")
    let clearWorking = $state(false)
</script>

<script lang="ts">
    import { onMount } from "svelte"
    import SiteAccessNotice from "../SiteAccessNotice.svelte"
    import { SITE_BASE } from "../../../src/core/config"
    import {
        allSitesHeld,
        followedThroughAllSites,
        requestAccess,
        siteNames,
        turnOffAllSites,
        type AllSitesOff
    } from "../../../src/features/sources/detect-all-sites"
    import { ALL_SITES_ORIGIN } from "../../../src/features/sources/permissions"
    import { plural } from "../../../src/features/data-sync/data-safety"
    import { analyticsConfigured } from "../../../src/features/stats/analytics-usage"
    import { communityConfigured } from "../../../src/features/community/community"
    import { changesUrl } from "../../../src/features/self-update/changes-page"
    import { openExternal } from "../../../src/ui/open-external"
    import { DATA_COLLECTED, POLICY_URL, PRIVACY_POLICY, USAGE_ANALYTICS_LINE } from "../../../src/ui/privacy-policy"
    import { sendRuntimeMessage } from "../../../src/runtime"
    import { account } from "../../../src/ui/stores/account.svelte"
    import { updateSetting } from "../../../src/ui/save-setting"
    import { settingsStore } from "../../../src/ui/stores/settings.svelte"

    let {
        jumpTo,
        onjumped,
        onlibrarycleared,
        startSignIn,
        updateIntervalSelection,
        updateIntervalSaved,
        changeUpdateInterval,
        noGapSelection,
        noGapSelectionSaved,
        changeNoGapContinuous,
        autoPauseDays,
        changeAutoPauseDays,
        canSelfUpdate,
        extensionUpdate,
        checkingExtUpdate,
        checkForExtensionUpdate,
        usageDataGranted,
        setUsageAnalytics,
        communityProfile,
        communityUsernameInput = $bindable(),
        communityRegisterError,
        registerCommunity,
        toggleCommunity,
        requestCommunityConsent,
        deleteDataConfirm = $bindable(),
        deleteDataWorking,
        deleteCommunityData,
        reloadLibrary
    }: {
        jumpTo: SettingsSectionId | null
        onjumped: () => void
        onlibrarycleared: () => void
        startSignIn: () => void
        updateIntervalSelection: number
        updateIntervalSaved: boolean
        changeUpdateInterval: (value: string) => Promise<void>
        noGapSelection: boolean
        noGapSelectionSaved: boolean
        changeNoGapContinuous: (enabled: boolean) => Promise<void>
        autoPauseDays: number
        changeAutoPauseDays: (input: HTMLInputElement) => Promise<void>
        canSelfUpdate: boolean
        extensionUpdate: SettingsExtensionUpdate | null
        checkingExtUpdate: boolean
        checkForExtensionUpdate: () => Promise<void>
        usageDataGranted: boolean
        setUsageAnalytics: (input: HTMLInputElement) => Promise<void>
        communityProfile: SettingsCommunityProfile | null
        communityUsernameInput: string
        communityRegisterError: string
        registerCommunity: () => Promise<void>
        toggleCommunity: (enabled: boolean, input?: HTMLInputElement) => Promise<void>
        requestCommunityConsent: (input: HTMLInputElement) => void
        deleteDataConfirm: boolean
        deleteDataWorking: boolean
        deleteCommunityData: () => Promise<void>
        reloadLibrary: () => Promise<void>
    } = $props()

    const settings = $derived(settingsStore.value)
    const { version } = browser.runtime.getManifest()

    function settingMatches(label: string): boolean {
        const q = settingsQuery.trim().toLowerCase()
        return !q || label.toLowerCase().includes(q)
    }
    function sectionVisible(id: string): boolean {
        const s = SETTINGS_SECTIONS.find(x => x.id === id)
        return !s || s.labels.some(settingMatches)
    }
    function jumpToSettings(id: SettingsSectionId): void {
        settingsActive = id
        document.getElementById("settings-" + id)?.scrollIntoView({ behavior: "smooth", block: "start" })
    }
    function settingsScrollSpy(node: HTMLElement): { destroy(): void } {
        const io = new IntersectionObserver(
            entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue
                    const id = (entry.target as HTMLElement).dataset.settingsSection
                    if (id) settingsActive = id as SettingsSectionId
                }
            },
            { rootMargin: "-15% 0px -70% 0px" }
        )
        for (const el of node.querySelectorAll("[data-settings-section]")) io.observe(el)
        return { destroy: () => io.disconnect() }
    }

    // A jump asked for from elsewhere in the page (e.g. "open my account") lands once the section shows.
    $effect(() => {
        if (jumpTo) {
            jumpToSettings(jumpTo)
            onjumped()
        }
    })

    let allSitesGranted = $state(false)
    let allSitesBusy = $state(false)
    let allSitesLeftOn = $state<Exclude<AllSitesOff, "off"> | null>(null)
    let allSitesDenied = $state(false)
    let losesAccess = $state<string[]>([])
    const LEFT_ON = {
        unread: "This was left on because the sites you follow could not be checked, so try again in a moment.",
        unkept: "This was left on because your browser did not let the sites you follow keep their access. Try again.",
        refused:
            "This could not be turned off because your browser kept the access. You can remove it in your browser's extension settings."
    }

    async function readAllSites() {
        allSitesGranted = await allSitesHeld()
        if (allSitesGranted) allSitesDenied = false
        else allSitesLeftOn = null
        // Not waited for: the switch is usable again before the sites have been counted.
        void followedThroughAllSites()
            .catch(() => [])
            .then(sites => (losesAccess = siteNames(sites)))
    }

    onMount(() => {
        const onChanged = () => void readAllSites()
        onChanged()
        browser.permissions.onAdded.addListener(onChanged)
        browser.permissions.onRemoved.addListener(onChanged)
        // A site followed in another tab changes how many lose access.
        document.addEventListener("visibilitychange", onChanged)
        return () => {
            document.removeEventListener("visibilitychange", onChanged)
            browser.permissions.onAdded.removeListener(onChanged)
            browser.permissions.onRemoved.removeListener(onChanged)
        }
    })

    // The request is the first await so the click still counts as the user's gesture in Firefox.
    async function setDetectAllSites(input: HTMLInputElement) {
        const turningOn = input.checked
        allSitesLeftOn = null
        allSitesDenied = false
        allSitesBusy = true
        if (turningOn) {
            await requestAccess([ALL_SITES_ORIGIN])
        } else {
            const result = await turnOffAllSites()
            if (result !== "off") allSitesLeftOn = result
        }
        await readAllSites()
        input.checked = allSitesGranted
        allSitesDenied = turningOn && !allSitesGranted
        allSitesBusy = false
    }

    async function changeAutoAdd(enabled: boolean) {
        await updateSetting({ autoAdd: enabled })
    }

    async function executeClear(scope: "history" | "all") {
        clearWorking = true
        try {
            await sendRuntimeMessage({ type: scope === "all" ? "library:clear" : "library:clear-history" })
            if (scope === "all") onlibrarycleared()
            clearConfirm = ""
        } finally {
            clearWorking = false
        }
    }
</script>

<h1>Settings</h1>
{#if account.showNudge}
    <div class="account-nudge">
        <button type="button" class="account-nudge-x" aria-label="Dismiss" onclick={() => account.dismissNudge()}
            >✕</button>
        <p class="account-nudge-title">Get more from your library</p>
        <p class="muted">
            A free weeb.ltd account syncs your library across devices, keeps an automatic cloud backup, and unlocks
            community features. Recommended.
        </p>
        <div class="account-nudge-actions">
            <button type="button" onclick={startSignIn}>Create a free account</button>
            <button type="button" class="btn-outline" onclick={() => jumpToSettings("account")}>
                I already have a code
            </button>
        </div>
    </div>
{/if}
<div class="settings-shell">
    <aside class="settings-rail">
        <input
            class="settings-search"
            type="search"
            placeholder="Find a setting"
            aria-label="Find a setting"
            bind:value={settingsQuery} />
        <nav aria-label="Settings sections">
            {#each SETTINGS_SECTIONS as s (s.id)}
                <button
                    type="button"
                    class:active={settingsActive === s.id}
                    class:danger={s.id === "danger"}
                    hidden={!sectionVisible(s.id)}
                    onclick={() => jumpToSettings(s.id)}>
                    {s.label}
                </button>
            {/each}
        </nav>
    </aside>
    <div class="settings-body" use:settingsScrollSpy>
        <section
            id="settings-library"
            class="settings-section"
            data-settings-section="library"
            hidden={!sectionVisible("library")}>
            <header>
                <h2>Library &amp; updates</h2>
                <p class="muted">
                    What gets saved, how often we look for new chapters, and how the extension itself updates.
                </p>
            </header>
            <div class="settings-grid">
                <div class="settings-row" hidden={!settingMatches("Auto-add manga")}>
                    <div>
                        <p class="row-label">Auto-add manga</p>
                        <p class="muted">Save titles automatically when a supported chapter is opened.</p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.autoAdd ?? true}
                            onchange={e => changeAutoAdd(e.currentTarget.checked)} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Track reading on the source site")}>
                    <div>
                        <p class="row-label">Track reading on the source site</p>
                        <p class="muted">
                            Mark a chapter read when you open it on the source site, not just in the StoryHoard reader.
                            Only ever moves progress forward.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.markReadOnVisit ?? true}
                            onchange={e => void updateSetting({ markReadOnVisit: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Detect on all sites")}>
                    <div>
                        <p class="row-label">Detect on all sites</p>
                        <p class="muted">
                            Show the panel on any reader page you open, without allowing each site first. Your browser
                            asks once for access to all websites. StoryHoard looks at each page you open to see whether
                            it is a reader, and what it reads stays on your device. Off by default.
                        </p>
                        {#if allSitesGranted && import.meta.env.BROWSER !== "firefox"}
                            <p class="muted">
                                When you turn this off, your browser asks once more so that account sync, AniList and
                                the official sources keep working.
                            </p>
                        {:else if losesAccess.length > 0}
                            <p class="muted">
                                When you turn this off, {losesAccess.length === 1
                                    ? "1 site you follow loses"
                                    : `${losesAccess.length} sites you follow lose`} access until you allow {losesAccess.length ===
                                1
                                    ? "it"
                                    : "them"} again with the button shown here.
                            </p>
                        {/if}
                        {#if allSitesLeftOn}
                            <p class="notice">{LEFT_ON[allSitesLeftOn]}</p>
                        {:else if allSitesDenied}
                            <p class="notice">Access wasn't given, so nothing changed.</p>
                        {/if}
                        <SiteAccessNotice />
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Detect on all sites"
                            checked={allSitesGranted}
                            disabled={allSitesBusy}
                            onchange={e => void setDetectAllSites(e.currentTarget)} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Follow recognised sites automatically")}>
                    <div>
                        <p class="row-label">Follow recognised sites automatically</p>
                        <p class="muted">
                            When a reader page is recognised on a site you have already allowed, follow the site without
                            waiting for you to add it from the toolbar button. Off by default.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.autoFollowDetected ?? false}
                            onchange={e => void updateSetting({ autoFollowDetected: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Update schedule")}>
                    <div>
                        <p class="row-label">Update schedule</p>
                        <p class="muted">
                            How often to look for new chapters. Fast schedules check titles you are reading; paused,
                            planned and dropped titles are checked every 6 h at most.
                        </p>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center">
                        <select
                            aria-label="Update schedule"
                            value={updateIntervalSelection}
                            onchange={e => changeUpdateInterval(e.currentTarget.value)}>
                            <option value={0}>Manual</option>
                            <option value={5}>Every 5 min</option>
                            <option value={10}>Every 10 min</option>
                            <option value={15}>Every 15 min</option>
                            <option value={30}>Every 30 min</option>
                            <option value={60}>Every hour</option>
                            <option value={180}>Every 3 h</option>
                            <option value={360}>Every 6 h</option>
                            <option value={720}>Every 12 h</option>
                            <option value={1440}>Daily</option>
                        </select>
                        {#if updateIntervalSaved}<span class="saved-flash">✓ Saved</span>{/if}
                    </div>
                </div>
                <div class="settings-row" hidden={!settingMatches("Auto-pause after N days")}>
                    <div>
                        <p class="row-label">Auto-pause after N days</p>
                        <p class="muted">
                            Titles with no reading for this many days show as paused. 0 disables auto-pause.
                        </p>
                    </div>
                    <input
                        type="number"
                        min="0"
                        step="1"
                        aria-label="Auto-pause after days of no reading"
                        style="width:96px"
                        value={autoPauseDays}
                        onchange={e => void changeAutoPauseDays(e.currentTarget)} />
                </div>
                <div class="settings-row" hidden={!settingMatches("New-chapter notifications")}>
                    <div>
                        <p class="row-label">New-chapter notifications</p>
                        <p class="muted">Show a desktop notification when an update check finds new chapters.</p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.notifyNewChapters ?? true}
                            onchange={e => void updateSetting({ notifyNewChapters: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Daily automatic backup")}>
                    <div>
                        <p class="row-label">Daily automatic backup</p>
                        <p class="muted">
                            Keep a rolling on-device restore point, refreshed daily when your library changes. Restore
                            from Data.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.autoBackup !== false}
                            onchange={e => void updateSetting({ autoBackup: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("See what changed after an update")}>
                    <div>
                        <p class="row-label">See what changed after an update</p>
                        <p class="muted">
                            Open the list of changes on GitHub in a new tab when StoryHoard has updated. You have
                            <a href={changesUrl(version)} target="_blank" rel="noopener">v{version}</a>.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="See what changed after an update"
                            checked={settings?.showChangesAfterUpdate ?? false}
                            onchange={e => void updateSetting({ showChangesAfterUpdate: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!canSelfUpdate || !settingMatches("Extension updates")}>
                    <div>
                        <p class="row-label">Extension updates</p>
                        <p class="muted">
                            {#if extensionUpdate?.available}
                                v{extensionUpdate.latestVersion} is available.
                            {:else if extensionUpdate}
                                Up to date (v{extensionUpdate.latestVersion}).
                            {:else}
                                Check for a new version of StoryHoard.
                            {/if}
                        </p>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center">
                        {#if extensionUpdate?.available}
                            <button
                                type="button"
                                class="btn-sm"
                                onclick={() => openExternal(extensionUpdate!.releaseUrl)}>
                                Download ↗
                            </button>
                        {/if}
                        <button
                            type="button"
                            class="btn-outline btn-sm"
                            disabled={checkingExtUpdate}
                            onclick={() => void checkForExtensionUpdate()}>
                            {checkingExtUpdate ? "Checking…" : "Check now"}
                        </button>
                    </div>
                </div>
            </div>
        </section>
        <section
            id="settings-reader"
            class="settings-section"
            data-settings-section="reader"
            hidden={!sectionVisible("reader")}>
            <header>
                <h2>Reading</h2>
                <p class="muted">
                    Defaults for on-site reading. Each can still be changed per title from the on-site panel.
                </p>
            </header>
            <div class="settings-grid">
                <div class="settings-row" hidden={!settingMatches("Default view")}>
                    <div>
                        <p class="row-label">Default view</p>
                        <p class="muted">
                            How a title opens the first time. Strip is one continuous scroll; Single is one page at a
                            time; Double shows two-page spreads. Your per-title choice in the reader is remembered and
                            overrides this.
                        </p>
                    </div>
                    <select
                        aria-label="Default view"
                        value={(settings?.readingSpread ?? 1) === 2
                            ? "double"
                            : (settings?.readingMode ?? "continuous") === "single"
                              ? "single"
                              : "strip"}
                        onchange={e => {
                            const v = e.currentTarget.value
                            void updateSetting(
                                v === "strip"
                                    ? { readingMode: "continuous", readingSpread: 1 }
                                    : v === "single"
                                      ? { readingMode: "single", readingSpread: 1 }
                                      : { readingMode: "single", readingSpread: 2 }
                            )
                        }}>
                        <option value="strip">Strip (continuous scroll)</option>
                        <option value="single">Single page</option>
                        <option value="double">Double page</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Reading direction")}>
                    <div>
                        <p class="row-label">Reading direction</p>
                        <p class="muted">Left-to-right, right-to-left (manga), or vertical (webtoon).</p>
                    </div>
                    <select
                        aria-label="Reading direction"
                        value={settings?.readingDirection ?? "ltr"}
                        onchange={e =>
                            void updateSetting({
                                readingDirection: e.currentTarget.value as "ltr" | "rtl" | "vertical"
                            })}>
                        <option value="ltr">Left to right</option>
                        <option value="rtl">Right to left</option>
                        <option value="vertical">Vertical</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Page fit")}>
                    <div>
                        <p class="row-label">Page fit</p>
                        <p class="muted">How pages are scaled to the viewport.</p>
                    </div>
                    <select
                        aria-label="Page fit"
                        value={settings?.pageFit ?? "width"}
                        onchange={e =>
                            void updateSetting({
                                pageFit: e.currentTarget.value as "width" | "height" | "contain" | "original" | "actual"
                            })}>
                        <option value="width">Fit width</option>
                        <option value="height">Fit height</option>
                        <option value="contain">Fit screen</option>
                        <option value="original">Original size</option>
                        <option value="actual">Actual size (native resolution)</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Page width")}>
                    <div>
                        <p class="row-label">Page width</p>
                        <p class="muted">
                            How much of the width Fit-width fills: {settings?.pageWidthPct ?? 100}%. Lower it for long
                            strips, raise it to fill the screen.
                        </p>
                    </div>
                    <input
                        type="range"
                        min="30"
                        max="100"
                        step="5"
                        aria-label="Page width percent"
                        value={settings?.pageWidthPct ?? 100}
                        onchange={e => void updateSetting({ pageWidthPct: Number(e.currentTarget.value) })} />
                </div>
                <div class="settings-row" hidden={!settingMatches("Show page number")}>
                    <div>
                        <p class="row-label">Show page number</p>
                        <p class="muted">Overlay the current page number while reading.</p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.showPageNumber ?? true}
                            onchange={e => void updateSetting({ showPageNumber: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Double-page gap")}>
                    <div>
                        <p class="row-label">Double-page gap</p>
                        <p class="muted">
                            Space between the two pages in Double-page mode: {settings?.spreadGapPx ?? 8}px. Seamless
                            spreads ignore this.
                        </p>
                    </div>
                    <input
                        type="range"
                        min="0"
                        max="40"
                        step="1"
                        aria-label="Double-page gap in pixels"
                        value={settings?.spreadGapPx ?? 8}
                        onchange={e => void updateSetting({ spreadGapPx: Number(e.currentTarget.value) })} />
                </div>
                <div class="settings-row" hidden={!settingMatches("Remove gaps between pages (continuous mode)")}>
                    <div>
                        <p class="row-label">Remove gaps between pages (continuous mode)</p>
                        <p class="muted">Seamless webtoon-style scroll with no vertical gap between page images.</p>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center">
                        <label class="toggle">
                            <input
                                type="checkbox"
                                checked={noGapSelection}
                                onchange={e => void changeNoGapContinuous(e.currentTarget.checked)} />
                            <span class="track"></span>
                        </label>
                        {#if noGapSelectionSaved}<span class="saved-flash">✓ Saved</span>{/if}
                    </div>
                </div>
                <div class="settings-row" hidden={!settingMatches("Preload pages")}>
                    <div>
                        <p class="row-label">Preload pages</p>
                        <p class="muted">How many upcoming pages load eagerly (0-10).</p>
                    </div>
                    <input
                        type="number"
                        min="0"
                        max="10"
                        aria-label="Preload pages"
                        value={settings?.preloadPages ?? 3}
                        onchange={e =>
                            void updateSetting({
                                preloadPages: Math.max(0, Math.min(10, Number(e.currentTarget.value) || 0))
                            })} />
                </div>
                <div class="settings-row" hidden={!settingMatches("Open chapters in")}>
                    <div>
                        <p class="row-label">Open chapters in</p>
                        <p class="muted">
                            Your resume chapter, or the source's main page - both open on the source site.
                            (Ctrl/middle-click always opens the source page.)
                        </p>
                    </div>
                    <select
                        aria-label="Open chapters in"
                        value={settings?.openChapterIn ?? "reader"}
                        onchange={e =>
                            void updateSetting({
                                openChapterIn: e.currentTarget.value as "reader" | "browser"
                            })}>
                        <option value="reader">Resume chapter</option>
                        <option value="browser">Source page</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Chapter language")}>
                    <div>
                        <p class="row-label">Chapter language</p>
                        <p class="muted">Preferred translation language for chapter listings.</p>
                    </div>
                    <select
                        aria-label="Chapter language"
                        value={settings?.language ?? "en"}
                        onchange={e => void updateSetting({ language: e.currentTarget.value })}>
                        <option value="en">English</option>
                        <option value="es">Spanish</option>
                        <option value="es-la">Spanish (Latin America)</option>
                        <option value="fr">French</option>
                        <option value="pt-br">Portuguese (Brazil)</option>
                        <option value="de">German</option>
                        <option value="ru">Russian</option>
                        <option value="id">Indonesian</option>
                        <option value="it">Italian</option>
                        <option value="pl">Polish</option>
                        <option value="ja">Japanese</option>
                        <option value="ko">Korean</option>
                        <option value="zh">Chinese</option>
                        <option value="zh-hk">Chinese (Hong Kong)</option>
                        <option value="ar">Arabic</option>
                        <option value="vi">Vietnamese</option>
                    </select>
                </div>
            </div>
        </section>
        <section
            id="settings-appearance"
            class="settings-section"
            data-settings-section="appearance"
            hidden={!sectionVisible("appearance")}>
            <header>
                <h2>Appearance &amp; habits</h2>
                <p class="muted">Theme, your daily goal, and what stays blurred on the shelf.</p>
            </header>
            <div class="settings-grid">
                <div class="settings-row" hidden={!settingMatches("Theme")}>
                    <div>
                        <p class="row-label">Theme</p>
                        <p class="muted">Dark, light, or follow your system setting.</p>
                    </div>
                    <select
                        aria-label="Theme"
                        value={settings?.theme ?? "dark"}
                        onchange={e =>
                            void updateSetting({
                                theme: e.currentTarget.value as "dark" | "light" | "system"
                            })}>
                        <option value="dark">Dark</option>
                        <option value="light">Light</option>
                        <option value="system">System</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Start page")}>
                    <div>
                        <p class="row-label">Start page</p>
                        <p class="muted">Which page StoryHoard opens to.</p>
                    </div>
                    <select
                        aria-label="Start page"
                        value={settings?.startPage ?? "discover"}
                        onchange={e =>
                            void updateSetting({
                                startPage: e.currentTarget.value as "discover" | "library"
                            })}>
                        <option value="discover">Discover</option>
                        <option value="library">Library</option>
                    </select>
                </div>
                <div class="settings-row" hidden={!settingMatches("Community link")}>
                    <div>
                        <p class="row-label">Show weeb.ltd Community link</p>
                        <p class="muted">
                            Adds a Community link to the sidebar and footer. Hides automatically if the site is
                            unreachable.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            aria-label="Show weeb.ltd Community link"
                            checked={settings?.showCommunity ?? true}
                            onchange={e => void updateSetting({ showCommunity: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
                <div class="settings-row" hidden={!settingMatches("Daily reading goal")}>
                    <div>
                        <p class="row-label">Daily reading goal</p>
                        <p class="muted">Chapters per day to aim for (0 disables). Shown on the Stats tab.</p>
                    </div>
                    <input
                        type="number"
                        min="0"
                        max="50"
                        aria-label="Daily reading goal"
                        value={settings?.dailyGoal ?? 0}
                        onchange={e =>
                            void updateSetting({
                                dailyGoal: Math.max(0, Math.min(50, Number(e.currentTarget.value) || 0))
                            })} />
                </div>
                <div class="settings-row" hidden={!settingMatches("Blur NSFW covers")}>
                    <div>
                        <p class="row-label">Blur NSFW covers</p>
                        <p class="muted">Blur covers of titles you've marked NSFW (from the detail view).</p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={settings?.blurNsfw ?? true}
                            onchange={e => void updateSetting({ blurNsfw: e.currentTarget.checked })} />
                        <span class="track"></span>
                    </label>
                </div>
            </div>
        </section>
        <section
            id="settings-account"
            class="settings-section"
            data-settings-section="account"
            hidden={!sectionVisible("account")}>
            <header>
                <h2>weeb.ltd account</h2>
                <p class="muted">Sync your library across browsers and devices through your weeb.ltd account.</p>
            </header>
            <div class="settings-grid">
                {#if account.profile?.token}
                    <div class="settings-row" hidden={!settingMatches("weeb.ltd account")}>
                        <div>
                            <p class="row-label">
                                Linked{account.profile.name ? ` as ${account.profile.name}` : ""}
                                {#if account.profile.invalid}<span class="muted"> · token revoked</span>{/if}
                                {#if account.profile.syncProblem === "suspended"}<span class="muted">
                                        · account suspended, sync paused</span
                                    >{:else if account.profile.syncProblem === "failed"}<span class="muted">
                                        · last sync failed</span
                                    >{:else if account.profile.syncProblem === "permission"}<span class="muted">
                                        · waiting for Firefox to allow sending</span
                                    >{/if}
                            </p>
                            <p class="muted">
                                {account.profile.lastSyncAt
                                    ? `Last synced ${new Date(account.profile.lastSyncAt).toLocaleString()} · ${plural(account.profile.itemCount ?? 0, "title", "titles")} on the account.`
                                    : "Not synced yet."}
                            </p>
                            {#if account.notTaken}<p class="muted refused-values">{account.notTaken}</p>{/if}
                        </div>
                        <div class="sync-actions">
                            <button
                                type="button"
                                onclick={() => void account.syncNow(reloadLibrary)}
                                disabled={account.busy || account.profile.invalid}>
                                {account.busy ? "Syncing…" : "Sync now"}
                            </button>
                            <button type="button" class="btn-outline" onclick={() => void account.unlink()}
                                >Unlink</button>
                        </div>
                    </div>
                {:else}
                    <div class="settings-row" hidden={!settingMatches("Link this device")}>
                        <div>
                            <p class="row-label">Link this device</p>
                            <p class="muted">
                                Sync your library across browsers and devices. Create a link token at
                                <a href={`${SITE_BASE}/account`} target="_blank" rel="noopener noreferrer"
                                    >weeb.ltd/account</a>
                                and paste it here. Stored locally on this device only.
                            </p>
                        </div>
                        <div class="sync-token">
                            <input
                                type="password"
                                placeholder="weeb_…"
                                bind:value={account.linkToken}
                                onkeydown={e => {
                                    if (e.key === "Enter") void account.link()
                                }} />
                            <button
                                type="button"
                                onclick={() => void account.link()}
                                disabled={!account.linkToken.trim() || account.busy}>
                                {account.busy ? "Linking…" : "Link"}
                            </button>
                        </div>
                    </div>
                {/if}
            </div>
            {#if account.message}<p class="notice">{account.message}</p>{/if}
        </section>
        <section
            id="settings-community"
            class="settings-section"
            data-settings-section="community"
            hidden={!sectionVisible("community")}>
            <header>
                <h2>Privacy &amp; community</h2>
                <p class="muted">Community features are opt-in.</p>
            </header>
            <div class="settings-grid">
                {#if !communityConfigured}
                    <p class="muted">Community features are not configured in this build.</p>
                {/if}
                <div class="settings-row" hidden={!settingMatches("Community features")}>
                    <div>
                        <p class="row-label">Community features</p>
                        <p class="muted">
                            Send your reading activity and a username for leaderboards and community picks.
                        </p>
                    </div>
                    <label class="toggle">
                        <input
                            type="checkbox"
                            checked={communityProfile?.enabled ?? false}
                            onchange={e =>
                                e.currentTarget.checked
                                    ? requestCommunityConsent(e.currentTarget)
                                    : void toggleCommunity(false, e.currentTarget)} />
                        <span class="track"></span>
                    </label>
                </div>
                {#if communityProfile?.needsPermission}
                    <div class="settings-row" hidden={!settingMatches("Community features")}>
                        <div>
                            <p class="row-label">Community features are paused</p>
                            <p class="muted">
                                You turned them on before, but Firefox now needs your permission to send community data.
                                Nothing is sent until you allow it.
                            </p>
                        </div>
                        <div class="sync-actions">
                            <button type="button" class="btn-outline" onclick={() => void toggleCommunity(true)}
                                >Allow and turn on</button>
                            <button type="button" class="btn-outline" onclick={() => void toggleCommunity(false)}
                                >Turn off</button>
                        </div>
                    </div>
                {/if}
                {#if analyticsConfigured}
                    <div class="settings-row" hidden={!settingMatches("Usage analytics")}>
                        <div>
                            <p class="row-label">Usage analytics</p>
                            <p class="muted">{USAGE_ANALYTICS_LINE}</p>
                        </div>
                        <label class="toggle">
                            <input
                                type="checkbox"
                                checked={(settings?.usageAnalytics ?? true) && usageDataGranted}
                                onchange={e => void setUsageAnalytics(e.currentTarget)} />
                            <span class="track"></span>
                        </label>
                    </div>
                {/if}
                <div
                    class="settings-row"
                    style="flex-direction:column;align-items:flex-start;gap:6px"
                    hidden={!settingMatches("What we collect")}>
                    <p class="row-label">What we collect</p>
                    <ul class="policy-list">
                        {#each DATA_COLLECTED as item}<li>{item}</li>{/each}
                    </ul>
                    <button type="button" class="link-btn" onclick={() => (showPolicy = !showPolicy)}>
                        {showPolicy ? "Hide privacy policy" : "Read the full privacy policy"}
                    </button>
                    {#if showPolicy}
                        <div class="policy-doc">
                            {#each PRIVACY_POLICY as section}
                                <h4>{section.heading}</h4>
                                {#each section.body as line}<p class="muted">{line}</p>{/each}
                            {/each}
                            <p class="muted">
                                Hosted copy:
                                <a href={POLICY_URL} target="_blank" rel="noopener noreferrer">{POLICY_URL}</a>
                            </p>
                        </div>
                    {/if}
                    {#if communityProfile}
                        <p class="muted">
                            {#if communityProfile.consentVersion > 0}
                                You accepted v{communityProfile.consentVersion} on {new Date(
                                    communityProfile.consentAt
                                ).toLocaleDateString()}.
                            {:else}
                                Community features are off. Nothing is collected.
                            {/if}
                        </p>
                    {/if}
                </div>
                {#if communityProfile?.enabled}
                    <div
                        class="settings-row"
                        style="flex-direction:column;align-items:flex-start;gap:8px"
                        hidden={!settingMatches("Community username")}>
                        <div>
                            <p class="row-label">Community username</p>
                            <p class="muted">
                                {#if communityProfile.userId}
                                    Registered as <strong>{communityProfile.username}</strong>. Your reading data syncs
                                    hourly.
                                {:else}
                                    Choose a display name for the leaderboard. Letters, numbers, emoji, _ and - allowed.
                                {/if}
                            </p>
                        </div>
                        {#if !communityProfile.userId}
                            <div style="display:flex;gap:8px;align-items:center;width:100%">
                                <input
                                    type="text"
                                    placeholder="your-username"
                                    maxlength="30"
                                    style="flex:1"
                                    bind:value={communityUsernameInput}
                                    onkeydown={e => {
                                        if (e.key === "Enter") void registerCommunity()
                                    }} />
                                <button onclick={() => void registerCommunity()}>Join</button>
                            </div>
                            {#if communityRegisterError}
                                <p class="muted" style="color:var(--color-warn)">
                                    {communityRegisterError}
                                </p>
                            {/if}
                        {/if}
                    </div>
                {/if}
                {#if communityProfile?.userId}
                    <div
                        class="settings-row"
                        style="flex-direction:column;align-items:flex-start;gap:8px"
                        hidden={!settingMatches("Delete my community data")}>
                        <div>
                            <p class="row-label">Delete my community data</p>
                            <p class="muted">
                                Permanently removes your username, votes, and reading events from our server.
                            </p>
                        </div>
                        {#if deleteDataConfirm}
                            <div style="display:flex;gap:8px">
                                <button
                                    type="button"
                                    class="btn-sm confirm-remove-btn armed"
                                    disabled={deleteDataWorking}
                                    onclick={() => void deleteCommunityData()}
                                    >{deleteDataWorking ? "Deleting…" : "Confirm delete"}</button>
                                <button type="button" class="btn-sm" onclick={() => (deleteDataConfirm = false)}
                                    >Cancel</button>
                            </div>
                        {:else}
                            <button type="button" class="btn-sm" onclick={() => (deleteDataConfirm = true)}
                                >Delete my community data</button>
                        {/if}
                    </div>
                {/if}
            </div>
        </section>
        <section
            id="settings-danger"
            class="settings-section danger"
            data-settings-section="danger"
            hidden={!sectionVisible("danger")}>
            <header>
                <h2>Danger zone</h2>
                <p class="muted">These cannot be undone. Take a backup from the Data tab first.</p>
            </header>
            <div class="settings-grid">
                <div
                    class="settings-row"
                    style="flex-direction:column;align-items:flex-start;gap:10px"
                    hidden={!settingMatches("Clear reading history")}>
                    <div>
                        <p class="row-label">Clear reading history</p>
                        <p class="muted">
                            Removes all history events and reading progress. Library manga and chapters are kept.
                        </p>
                    </div>
                    {#if clearConfirm === "history"}
                        <p class="muted" style="color:var(--color-warn)">
                            This removes all history and progress and cannot be undone.
                        </p>
                        <div style="display:flex;gap:8px">
                            <button class="btn-outline" onclick={() => (clearConfirm = "")}>Cancel</button>
                            <button
                                class="btn-danger"
                                disabled={clearWorking}
                                onclick={() => void executeClear("history")}>
                                {clearWorking ? "Clearing…" : "Yes, clear history"}
                            </button>
                        </div>
                    {:else}
                        <button class="btn-outline" onclick={() => (clearConfirm = "history")}>Clear history</button>
                    {/if}
                </div>
                <div
                    class="settings-row"
                    style="flex-direction:column;align-items:flex-start;gap:10px"
                    hidden={!settingMatches("Clear entire library")}>
                    <div>
                        <p class="row-label">Clear entire library</p>
                        <p class="muted">
                            Wipes all manga, chapters, history, bookmarks, and covers. With a linked weeb.ltd account,
                            every title is removed from the account and your other devices too. Cannot be undone.
                        </p>
                    </div>
                    {#if clearConfirm === "all"}
                        <p class="muted" style="color:var(--color-warn)">Everything will be deleted permanently.</p>
                        <div style="display:flex;gap:8px">
                            <button class="btn-outline" onclick={() => (clearConfirm = "")}>Cancel</button>
                            <button class="btn-danger" disabled={clearWorking} onclick={() => void executeClear("all")}>
                                {clearWorking ? "Clearing…" : "Yes, wipe everything"}
                            </button>
                        </div>
                    {:else}
                        <button class="btn-danger" onclick={() => (clearConfirm = "all")}>Clear library</button>
                    {/if}
                </div>
            </div>
        </section>
    </div>
</div>
