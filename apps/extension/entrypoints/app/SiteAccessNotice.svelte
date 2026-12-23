<script lang="ts">
    import { onMount, untrack } from "svelte"
    import {
        dismissLostAccess,
        lostAccess,
        requestAccess,
        siteNames,
        type LostAccess
    } from "../../src/features/sources/detect-all-sites"
    import { SITE_ACCESS_NOTICE_KEY } from "../../src/features/sources/library-site-access"
    import { nav } from "../../src/ui/stores/nav.svelte"
    import { sources } from "../../src/ui/stores/sources.svelte"

    // Raw, not a deep proxy: the origins go straight to the permissions API, which cannot clone a proxy.
    let lost = $state.raw<LostAccess>({ followed: [], required: [] })
    const names = $derived(siteNames(lost.followed))
    let run = 0
    let asking = $state(false)

    async function refresh() {
        const mine = ++run
        const next = await lostAccess().catch(() => undefined)
        if (next && mine === run) lost = next
    }

    // Removing a site changes what is still worth asking for.
    $effect(() => {
        void nav.section
        void sources.added
        untrack(() => void refresh())
    })

    onMount(() => {
        const onChanged = () => void refresh()
        const onStored = (changes: Record<string, unknown>) => {
            if (SITE_ACCESS_NOTICE_KEY in changes) void refresh()
        }
        browser.permissions.onAdded.addListener(onChanged)
        browser.permissions.onRemoved.addListener(onChanged)
        browser.storage.onChanged.addListener(onStored)
        return () => {
            browser.permissions.onAdded.removeListener(onChanged)
            browser.permissions.onRemoved.removeListener(onChanged)
            browser.storage.onChanged.removeListener(onStored)
        }
    })

    // The request is the first await so the click still counts as the user's gesture in Firefox.
    async function allow(origins: string[]) {
        if (asking) return
        asking = true
        await requestAccess(origins)
        asking = false
        await refresh()
    }

    async function dismiss(which: keyof LostAccess) {
        run++
        lost = { ...lost, [which]: [] }
        await dismissLostAccess(which)
    }
</script>

{#snippet notice(which: keyof LostAccess, text: string, button: string)}
    <div class="slim-notice" role="status">
        <span class="slim-notice-text">{text}</span>
        <button type="button" class="btn-sm" disabled={asking} onclick={() => void allow(lost[which])}>{button}</button>
        <button
            type="button"
            class="slim-notice-close"
            aria-label="Close this notice"
            onclick={() => void dismiss(which)}>×</button>
    </div>
{/snippet}

{#if names.length > 0}
    {@render notice(
        "followed",
        `${names.length === 1 ? "1 site you follow" : `${names.length} sites you follow`} lost access: ${names.join(", ")}.`,
        "Allow them again"
    )}
{/if}
{#if lost.required.length > 0}
    {@render notice(
        "required",
        "StoryHoard lost access to its own services, so account sync, AniList and the official sources do not work. Restarting your browser usually brings them back too.",
        "Allow access"
    )}
{/if}

<style>
    .slim-notice {
        margin-top: 12px;
        padding-block: 8px;
    }
</style>
