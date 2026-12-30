<script lang="ts">
    import { focusAfterRemoval } from "../../src/ui/focus-after-removal"
    import type { CatalogTitle } from "../../src/features/discover/catalog-search"
    import type { coverCrossOrigin } from "../../src/features/library/cover-crossorigin"
    import { proxiedCoverUrl } from "../../src/features/library/cover-crossorigin"
    import { suggestions } from "../../src/ui/stores/suggestions.svelte"

    let {
        title,
        follows = null,
        rating = null,
        reason = null,
        rank = null,
        line = false,
        opener,
        coverHue,
        coverMode,
        onopen
    }: {
        title: CatalogTitle
        follows?: string | null
        rating?: number | null
        reason?: string | null
        rank?: number | null
        line?: boolean
        opener: string
        coverHue: (title: string) => number
        coverMode: (src: string) => ReturnType<typeof coverCrossOrigin>
        onopen: (title: CatalogTitle, opener: string) => void
    } = $props()

    let broken = $state(false)
    let busy = $state(false)
    async function answer(button: HTMLElement, send: () => Promise<unknown>) {
        if (busy) return
        busy = true
        const refocus = focusAfterRemoval(button, `[data-answer="${button.dataset.answer}"]`)
        await send()
        busy = false
        await refocus()
    }
</script>

<article class="pick" class:pick-line={line} class:pick-ranked={rank !== null}>
    <button type="button" class="pick-open" data-opener={opener} onclick={() => onopen(title, opener)}>
        <span class="pick-art">
            {#if rank !== null}<span class="pick-rank" class:pick-rank-long={rank > 9} aria-hidden="true">{rank}</span
                >{/if}
            <span class="pick-cover">
                {#if title.cover && !broken}<img
                        crossorigin={coverMode(title.cover)}
                        src={proxiedCoverUrl(title.cover)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        onerror={() => (broken = true)} />{:else}<span
                        class="cover-initial"
                        style="--ph-hue:{coverHue(title.title)}">{title.title.charAt(0)}</span
                    >{/if}
            </span>
        </span>
        <span class="pick-text">
            <span class="pick-title" title={title.title}>{title.title}</span>
            {#if follows}<span class="pick-fact">{follows}</span>{/if}
            {#if rating}<span class="pick-fact"
                    ><span class="pick-star" aria-hidden="true">★</span> {rating} on AniList</span
                >{/if}
            {#if reason}<span class="pick-reason" title={reason}>{reason}</span>{/if}
        </span>
    </button>
    <div class="pick-answers">
        <button
            type="button"
            aria-disabled={busy}
            data-answer="read"
            title="Already read"
            aria-label={`Already read ${title.title}`}
            onclick={e => void answer(e.currentTarget, () => suggestions.quickAdd(title, "read"))}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg></button>
        <button
            type="button"
            aria-disabled={busy}
            data-answer="hide"
            title="Not interested"
            aria-label={`Not interested in ${title.title}`}
            onclick={e => void answer(e.currentTarget, () => suggestions.hide(title))}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg></button>
    </div>
</article>
