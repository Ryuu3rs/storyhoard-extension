<script lang="ts">
    // Shown on a cover tile while a cover refresh is looking for its image: a ring with one wave
    // packet travelling round it. Reduced motion gets the same ring, still.
    import { RADIUS, RESTING_RING, followRing } from "../../src/ui/cover-loader-ring"

    let path = $state(RESTING_RING)

    $effect(() => {
        if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
        return followRing(next => (path = next))
    })
</script>

<svg class="cover-loader" viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r={RADIUS} class="track" />
    <path d={path} class="wave" />
</svg>

<style>
    .cover-loader {
        width: min(64%, 96px);
        aspect-ratio: 1;
        overflow: visible;
    }
    .track {
        fill: none;
        stroke: hsl(var(--ph-hue, 265) 45% 75% / 0.18);
        stroke-width: 2;
    }
    .wave {
        fill: none;
        stroke: hsl(var(--ph-hue, 265) 70% 82%);
        stroke-width: 2.4;
        stroke-linejoin: round;
        filter: drop-shadow(0 0 3px hsl(var(--ph-hue, 265) 80% 70% / 0.55));
    }
</style>
