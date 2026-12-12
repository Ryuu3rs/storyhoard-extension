import assert from "node:assert/strict"
import test from "node:test"
import { halvedWithoutOverlap, quantile, summarize, summarizeSamples } from "./stats.js"

test("quantile interpolates between ranks and ignores non-finite values", () => {
    assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
    assert.equal(quantile([10, 1, NaN, 5], 0.5), 5)
    assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9.1)
    assert.equal(quantile([], 0.5), null)
})

test("summarize reports median, p90 and quartiles", () => {
    assert.deepEqual(summarize([4, 1, 3, 2]), { n: 4, median: 2.5, p90: 3.7, p25: 1.75, p75: 3.25, min: 1, max: 4 })
    assert.equal(summarize([]).median, null)
})

test("summarizeSamples summarizes every numeric leaf by path, skipping absent values", () => {
    const summary = summarizeSamples([
        { sw: { evalMs: 10, gateMs: 2 }, hidden: { skipped: "visible" } },
        { sw: { evalMs: 20, gateMs: 4 }, hidden: { refreshes: 21 } }
    ])
    assert.equal(summary["sw.evalMs"].median, 15)
    assert.equal(summary["sw.gateMs"].n, 2)
    assert.equal(summary["hidden.refreshes"].n, 1)
    assert.equal(summary["hidden.skipped"], undefined)
})

test("halvedWithoutOverlap needs half the median and separate interquartile ranges", () => {
    const before = summarize([100, 110, 120, 130])
    assert.equal(halvedWithoutOverlap(before, summarize([40, 45, 50, 55])), true)
    assert.equal(halvedWithoutOverlap(before, summarize([50, 60, 70, 80])), false)
    assert.equal(halvedWithoutOverlap(before, summarize([10, 20, 30, 140, 150])), false)
})
