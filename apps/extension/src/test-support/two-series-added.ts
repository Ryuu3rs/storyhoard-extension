import { accountAnswer, FakeAccount } from "./fake-account"
import { seasonWeb, seriesOn, type Host } from "./season-sites"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "./whole-worker"

// Two devices of one account on the sites of season-sites.ts, where every series has a season, part, language or volume
// of the same name.

const ENTRY = () => import("../../entrypoints/background")
export const SERIES = ["Lantern Keeper", "Iron Harbor"] as const
export type Title = (typeof SERIES)[number]
export type Device = "A" | "B"
export type Run = (worker: WholeWorker) => Promise<unknown>
export type Row = Record<string, any>

export const addressOf = (host: Host, title: Title, n: number) => `https://${host}${seriesOn(host, title).chapter(n)}`

export function devices(saved: Partial<Record<Device, SavedDevice>> = {}) {
    const account = new FakeAccount()
    const web: Web = { page: seasonWeb, api: (url, init) => accountAnswer(account, url, init) }
    let now = Math.max(Date.UTC(2026, 11, 20, 8), ...Object.values(saved).map(({ at }) => at))
    return {
        saved: saved as Record<Device, SavedDevice>,
        async on(device: Device, ...runs: Run[]) {
            for (const run of runs) {
                const { databases = [], storage = {} } = saved[device] ?? {}
                const worker = await startWorker(ENTRY, web, { databases, storage, at: now })
                await run(worker)
                saved[device] = await worker.save()
                now = saved[device]!.at
            }
        }
    }
}
export const syncs: Run = async worker => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
}

const pathOf = (address: string) => new URL(address).pathname
// Of each title of a site: the series its page is of, the one its last chapter is of, and the number of that.
export const titlesOn = (device: SavedDevice, host: Host) =>
    rowsOf<Row>(device, "manga")
        .filter(({ mangaUrl }) => new URL(mangaUrl).hostname === host)
        .map(row => [
            pathOf(row["mangaUrl"]).split("/")[2],
            pathOf(row["lastReadChapterUrl"]).split("/")[2],
            row["lastReadChapterNumber"]
        ])
        .sort((a, b) => (String(a) < String(b) ? -1 : 1))
export const idsOn = (device: SavedDevice, host: Host) =>
    rowsOf<Row>(device, "manga").flatMap(({ id }) => (id.startsWith(`${host}:`) ? [id.split(":manga:")[1]] : []))

export function shuffled<T>(steps: readonly T[], seed: number): T[] {
    let state = seed * 6007
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return steps
        .map(step => [next(), step] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([, step]) => step)
}
