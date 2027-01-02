<script module lang="ts">
    // Counted from when the answer is in, so a little more than the 300 ms between two clicks of a slow double click.
    export const DOUBLE_CLICK_MS = 350
    const SAME_SPOT_PX = 24
    let last = { at: 0, x: 0, y: 0 }
    // The next card moves in under the pointer, so a second click on that spot was meant for the card that just left. A
    // click elsewhere and the keyboard, which has no spot, answer at once.
    const isSecondClick = ({ detail, clientX, clientY }: MouseEvent) =>
        detail > 0 &&
        Date.now() - last.at < DOUBLE_CLICK_MS &&
        Math.hypot(clientX - last.x, clientY - last.y) < SAME_SPOT_PX
</script>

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
    async function answer(event: MouseEvent, send: () => Promise<boolean>) {
        if (busy || isSecondClick(event)) return
        busy = true
        const button = event.currentTarget as HTMLElement
        const refocus = focusAfterRemoval(button, `[data-answer="${button.dataset.answer}"]`)
        const done = await send()
        if (done && event.detail > 0) last = { at: Date.now(), x: event.clientX, y: event.clientY }
        busy = false
        await refocus()
    }
    // The focus goes on to the next card, so Enter held down would answer one card after another.
    function noRepeat(event: KeyboardEvent) {
        if (event.repeat && event.key === "Enter") event.preventDefault()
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
            onkeydown={noRepeat}
            onclick={e => void answer(e, () => suggestions.quickAdd(title, "read"))}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg></button>
        <button
            type="button"
            aria-disabled={busy}
            data-answer="hide"
            title="Not interested"
            aria-label={`Not interested in ${title.title}`}
            onkeydown={noRepeat}
            onclick={e => void answer(e, () => suggestions.hide(title))}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg></button>
    </div>
</article>
