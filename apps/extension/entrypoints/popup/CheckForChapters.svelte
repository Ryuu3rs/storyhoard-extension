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
    type Status = Partial<Record<"trackingOnly" | "emptyLists" | "shortLists", Record<string, number>>> & {
        updated?: number
    }

    let isStarting = $state(false)
    // Only a check of the whole library started here has counts that say something about it.
    let isOurs = false
    // The record of the check before ours. A start clears one that was left running, which does not end ours.
    let startedBefore: number | undefined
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

    const sum = (counts: Record<string, number> = {}) => Object.values(counts).reduce((all, n) => all + n, 0)
    const titles = (n: number) => `${n} title${n === 1 ? "" : "s"}`

    function showResult(ended: Progress, status: Status = {}) {
        hasUnchecked = false
        const { updated } = status
        if (ended.checked === undefined || updated === undefined) {
            result = "The check stopped before it was done. Press the button to try again."
        } else if (ended.total === 0) {
            result = "None of your titles can be checked for new chapters."
        } else {
            // Their sites are read when the reader opens them, so nothing failed.
            const onVisit = sum(status.trackingOnly)
            const isUnread = ended.checked + onVisit < ended.total
            // Lists that were empty or ended early say nothing of new chapters.
            const cut = sum(status.emptyLists) + sum(status.shortLists)
            const read = ended.checked - cut
            hasUnchecked = isUnread || cut > 0
            result = [
                updated > 0 && `New chapters in ${titles(updated)}.`,
                updated === 0 && read > 0 && (cut > 0 ? `No new chapters in ${titles(read)}.` : "No new chapters."),
                cut > 0 && `The chapter list of ${titles(cut)} was empty or too short.`,
                isUnread &&
                    (ended.checked > 0 ? "Some titles could not be checked." : "None of your titles could be checked."),
                onVisit > 0 && `${titles(onVisit)} ${onVisit === 1 ? "updates" : "update"} when you open their site.`
            ]
                .filter(Boolean)
                .join(" ")
        }
    }

    onMount(() => {
        const onStored = (changes: Record<string, { newValue?: unknown }>, area: string) => {
            if (area !== "local" || !changes["updateProgress"]) return
            const next = changes["updateProgress"].newValue as Progress | undefined
            const wasRunning = isRunning
            progress = next
            if (isOurs && next && !next.running && next.startedAt === startedBefore) return
            isStarting = false
            if (next?.running && !isOurs) clearResult()
            if (!next || next.running || !wasRunning) return
            if (isOurs) showResult(next, changes["updateStatus"]?.newValue as Status | undefined)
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

    // A background that was stopped mid-check writes nothing more. Any message starts it again, and a fresh start marks
    // the check it was in as ended.
    $effect(() => {
        if (!isRunning) return
        const timer = setInterval(async () => {
            await sendRuntimeMessage({ type: "health:ping" }).catch(() => undefined)
            const stored = await browser.storage.local.get("updateProgress").catch(() => undefined)
            if (stored && progress?.running) progress = stored["updateProgress"] as Progress | undefined
        }, 30_000)
        return () => clearInterval(timer)
    })

    function clearResult() {
        result = ""
        hasUnchecked = false
    }

    async function check() {
        if (isRunning) return
        startedBefore = progress?.startedAt
        isStarting = true
        isOurs = true
        clearResult()
        try {
            const { started } = await sendRuntimeMessage<{ started: boolean }>({ type: "updates:check" })
            if (started) return
            isOurs = false
            isStarting = false
            if (!isRunning) result = "Another check is running."
        } catch {
            isOurs = false
            isStarting = false
            result = "The check could not be started. Try again."
        }
    }

    function openFixUpdates() {
        void browser.tabs.create({ url: `${browser.runtime.getURL("/app.html")}?section=fix` })
    }
</script>

<div class="check">
    <button type="button" class="icon" onclick={check} aria-disabled={isRunning}>{label}</button>
    <div role="status">
        {#if result}<p class="muted">{result}</p>{/if}
    </div>
    {#if hasUnchecked}
        <button type="button" class="link" onclick={openFixUpdates}>See details</button>
    {/if}
</div>
