import { readFileSync } from "node:fs"
import { beforeAll, beforeEach, vi } from "vitest"
import { accountAnswer, type FakeAccount, type Row } from "./fake-account"
import { chapterOf, folderWeb, SHAPES, SITES, type LANTERN, type Site } from "./folder-sites"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// The real background on every shape of folder-sites.ts: on a fresh device, and on one that 0.35.3 left behind
// (fixtures/released-0.35.3/folders.json, written by its own code).

export const ENTRY = () => import("../../entrypoints/background")
export const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/folders.json", import.meta.url), "utf8")
) as SavedDevice & { account: Row[] }

// The last chapter that is out on every site, and whether the page of a chapter has the list of them too.
export const shown = { out: 5, listed: false }
export const web = { page: folderWeb(() => shown.out, { listed: () => shown.listed }) }

// For every test file that uses these sites, called at its top.
export function resetsFolderSites(): void {
    // The first worker of a file loads the whole background, which takes many times as long as any test here.
    beforeAll(async () => void (await startWorker(ENTRY, web)), 180_000)
    beforeEach(() => {
        vi.restoreAllMocks()
        shown.out = 5
        shown.listed = false
    })
}

export const siteOf = (shape: string, use: Site["use"]) => SITES.find(site => site.shape === shape && site.use === use)!
export const paths = (shape: string, series: typeof LANTERN, ...numbers: number[]) =>
    numbers.map(number => SHAPES[shape]!.chapter(series, number)).sort()
export const read = async (worker: WholeWorker, site: Site, series: typeof LANTERN, ...numbers: number[]) => {
    for (const number of numbers) await worker.visit(chapterOf(site, series, number))
}
export const rowsOn = (device: SavedDevice, { host }: Site) =>
    rowsOf<Record<string, any>>(device, "chapters").filter(({ url }) => new URL(url).host === host)
export const FOLDED = ["language", "volume", "volume-in-word", "issue"]

const LINK = { type: "account:link", token: "made-up-token" }
export const webWith = (account: FakeAccount): Web => ({
    ...web,
    api: (url, init) => accountAnswer(account, url, init)
})
export const syncs = async (worker: WholeWorker) => {
    await worker.ask(LINK)
    await worker.ask({ type: "account:sync" })
}

export const shuffled = <T>(items: readonly T[], seed: number): T[] => {
    let state = seed
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return items
        .map(item => [next(), item] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => item)
}
