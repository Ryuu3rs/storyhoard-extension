// Summary statistics for perf samples. Quantiles use linear interpolation between closest ranks.
export function quantile(values, q) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
    if (sorted.length === 0) return null
    const position = (sorted.length - 1) * q
    const lower = Math.floor(position)
    const upper = Math.ceil(position)
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

export function summarize(values) {
    const finite = values.filter(Number.isFinite)
    if (finite.length === 0) return { n: 0, median: null, p90: null, p25: null, p75: null, min: null, max: null }
    return {
        n: finite.length,
        median: quantile(finite, 0.5),
        p90: quantile(finite, 0.9),
        p25: quantile(finite, 0.25),
        p75: quantile(finite, 0.75),
        min: Math.min(...finite),
        max: Math.max(...finite)
    }
}

// Every numeric leaf of the sample objects, keyed by its dotted path, summarized across samples. A metric
// that is missing from a sample (a skipped step) counts as absent, not zero.
export function summarizeSamples(samples) {
    const series = new Map()
    const walk = (value, prefix) => {
        if (typeof value === "number") {
            if (!series.has(prefix)) series.set(prefix, [])
            series.get(prefix).push(value)
        } else if (value && typeof value === "object" && !Array.isArray(value)) {
            for (const [key, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${key}` : key)
        }
    }
    for (const sample of samples) walk(sample, "")
    return Object.fromEntries([...series].map(([key, values]) => [key, summarize(values)]))
}

// "50% or better" holds when the after-median is at most half the before-median and the interquartile
// ranges do not overlap (EXT_PERF_AUDIT section 5 protocol).
export function halvedWithoutOverlap(before, after) {
    if (before?.median == null || after?.median == null) return false
    return after.median <= before.median / 2 && after.p75 < before.p25
}
