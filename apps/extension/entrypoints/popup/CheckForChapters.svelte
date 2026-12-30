<script lang="ts">
    import { onMount } from "svelte"
    import { sendRuntimeMessage } from "../../src/runtime"
    import { isCheckDead } from "../../src/features/updates/update-schedule"

    let { onChecked }: { onChecked: () => void } = $props()

    type Progress = {
        running: boolean
        done: number
        total: number
        startedAt: number
        at?: number
        // Titles whose list was read. Missing when the check broke off.
        checked?: number
    }

    let isStarting = $state(false)
    // Only a check of the whole library started here has counts that say something about it.
    let isOurs = false
    let progress = $state.raw<Progress | undefined>()
    let result = $state("")
    let hasUnchecked = $state(false)
    const isRunning = $derived(isStarting || (progress?.running === true && !isCheckDead(progress, Date.now())))
    const label = $derived(
        !isRunning
            ? "Check for new chapters"
            : progress?.running && progress.total > 0
              ? `Checking ${progress.done} of ${progress.total}…`
              : "Checking…"
    )

    function showResult(ended: Progress, updated: number | undefined) {
        hasUnchecked = false
        if (ended.checked === undefined || updated === undefined) {
            result = "The check stopped before it was done. Press the button to try again."
        } else if (ended.total === 0) {
            result = "None of your titles is on a site that can be checked."
        } else {
            hasUnchecked = ended.checked < ended.total
            const found =
                updated > 0 ? `New chapters in ${updated} title${updated === 1 ? "" : "s"}.` : "No new chapters."
            result = hasUnchecked ? `${found} Some titles could not be checked.` : found
        }
    }

    onMount(() => {
        const onStored = (changes: Record<string, { newValue?: unknown }>, area: string) => {
            if (area !== "local" || !changes["updateProgress"]) return
            const next = changes["updateProgress"].newValue as Progress | undefined
            const wasRunning = isRunning
            progress = next
            isStarting = false
            if (!next || next.running || !wasRunning) return
            if (isOurs)
                showResult(next, (changes["updateStatus"]?.newValue as { updated?: number } | undefined)?.updated)
            isOurs = false
            onChecked()
        }
        browser.storage.onChanged.addListener(onStored)
        void browser.storage.local
            .get("updateProgress")
            .then(stored => (progress ??= stored["updateProgress"] as Progress | undefined))
            .catch(() => undefined)
        return () => browser.storage.onChanged.removeListener(onStored)
    })

    async function check() {
        isStarting = true
        isOurs = true
        result = ""
        hasUnchecked = false
        try {
            const { started } = await sendRuntimeMessage<{ started: boolean }>({ type: "updates:check" })
            if (started) return
            // Another check runs already: its own progress shows here.
            isOurs = false
            isStarting = false
        } catch {
            isOurs = false
            isStarting = false
            result = "The check could not be started. Try again."
        }
    }

    function openSources() {
        void browser.tabs.create({ url: `${browser.runtime.getURL("/app.html")}?section=sources` })
    }
</script>

<div class="check">
    <button type="button" class="icon" onclick={check} disabled={isRunning}>{label}</button>
    <div role="status">
        {#if result}<p class="muted">{result}</p>{/if}
    </div>
    {#if hasUnchecked}
        <button type="button" class="link" onclick={openSources}>See which</button>
    {/if}
</div>
