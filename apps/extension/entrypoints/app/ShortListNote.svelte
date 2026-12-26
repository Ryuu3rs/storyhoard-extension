<script lang="ts">
    import type { UpdateStatusLike } from "../../src/features/sources/fix-it-groups"
    import { sendRuntimeMessage } from "../../src/runtime"

    // A title whose chapter list ended below the chapter it is saved with: on its own page, or in a list with its name.
    type Props = { status: UpdateStatusLike | null | undefined; mangaId: string; name?: string }
    let { status, mangaId, name }: Props = $props()

    const row = $derived(status?.listTitles?.find(title => title.mangaId === mangaId && title.listed !== undefined))
    let isBusy = $state(false)
    let note = $state("")

    async function useListed() {
        isBusy = true
        note = ""
        const isUsed = await sendRuntimeMessage<boolean>({ type: "updates:use-listed-number", mangaId }).catch(
            () => undefined
        )
        if (isUsed === undefined) note = "That didn't work. Try again."
        else if (!isUsed) note = "You have read past the site's list, so nothing was changed."
        isBusy = false
    }
</script>

{#if row && (row.saved !== undefined || !name)}
    <p class="muted fixit-note" data-short-list>
        {name ? `${name}: the` : "The"} last check found chapters up to {row.listed}{#if row.saved !== undefined}, but
            {row.saved} is saved. If {row.saved} is wrong:
            <button type="button" class="link-btn" disabled={isBusy} onclick={() => void useListed()}
                >Use the site's number</button
            >.{:else}.{/if}
        {#if !name}
            {row.saved === undefined
                ? "Newer"
                : "If it is right, the site shows more on its own page than a check can see: newer"}
            chapters are picked up when you open this title there.
        {/if}
        {note}
    </p>
{/if}
