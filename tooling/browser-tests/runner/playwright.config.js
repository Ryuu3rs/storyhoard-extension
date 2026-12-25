import { defineConfig } from "@playwright/test"

export default defineConfig({
    testDir: "./src",
    testMatch: "*.test.js",
    // Four browsers at a time on a busy PC can take 20 s to start, which is not a hang.
    timeout: process.env.CI ? 30_000 : 60_000,
    // A test that fails once in a while is a fault to find, not one to try again.
    retries: 0,
    // Every test has its own profile, extension copy and port. CI splits the files over machines instead.
    workers: process.env.CI ? 1 : 4,
    reporter: process.env.CI
        ? [["line"], ["html", { outputFolder: "../artifacts/playwright-report", open: "never" }]]
        : "line",
    outputDir: "../artifacts/test-results",
    use: {
        // Frame capture crashes headless Chromium on Windows about once per 3,000-5,000 frames
        // (0xC0000005), whichever screenshot path or GPU setting is used. Keep traces, drop frames.
        trace: { mode: "retain-on-failure", screenshots: false },
        screenshot: "off"
    }
})
