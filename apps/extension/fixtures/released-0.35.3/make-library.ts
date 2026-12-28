import { writeFileSync } from "node:fs"
import { it } from "vitest"
import { FakeAccount, accountAnswer } from "../../src/test-support/fake-account"
import { folderWeb, readInFolders } from "../../src/test-support/folder-sites"
import { AHEAD_NUMBER, LIBRARY, page, READ_AHEAD, readAsBefore } from "../../src/test-support/released-library"
import { readInSeasons, seasonWeb } from "../../src/test-support/season-sites"
import { countingAgain, goingOn, readInVolumes, volumeWeb } from "../../src/test-support/volume-sites"
import { rowsOf, startWorker, type SavedDevice } from "../../src/test-support/whole-worker"

// Writes the JSON files of this folder with the real background of 0.35.3. From the repo's root:
//   mkdir .v0353
//   git archive v0.35.3 tsconfig.base.json apps/extension packages | tar -x -C .v0353
//   mkdir .v0353/apps/extension/.wxt && cp apps/extension/.wxt/tsconfig.json .v0353/apps/extension/.wxt/
//   cd apps/extension && npx vitest run --config fixtures/released-0.35.3/make.config.ts
// Then delete .v0353 again. The files are never edited by hand.

const ENTRY = new URL("../../../../.v0353/apps/extension/entrypoints/background.ts", import.meta.url).href
// The log and the usage counts say nothing about a library.
const LEFT_OUT = ["logs", "analyticsEvents"]

// One line for each row, so a change to the sample can be read.
function asText(value: unknown, depth: number): string {
    if (depth === 0 || typeof value !== "object" || value === null) return JSON.stringify(value)
    const inner = Array.isArray(value)
        ? value.map(item => asText(item, depth - 1))
        : Object.entries(value)
              .filter(([, item]) => item !== undefined)
              .map(([key, item]) => `${JSON.stringify(key)}: ${asText(item, depth - 1)}`)
    const [open, close] = Array.isArray(value) ? "[]" : "{}"
    return inner.length === 0 ? `${open}${close}` : `${open}\n${inner.join(",\n")}\n${close}`
}
const write = (name: string, value: unknown, depth: number) =>
    writeFileSync(new URL(name, import.meta.url), `${asText(value, depth)}\n`)
const withoutLogs = ({ databases }: SavedDevice) =>
    databases.map(database => ({
        ...database,
        stores: database.stores.map(store => (LEFT_OUT.includes(store.name) ? { ...store, rows: [] } : store))
    }))

it("writes the sample library", async () => {
    const account = new FakeAccount()
    const worker = await startWorker(() => import(/* @vite-ignore */ ENTRY), {
        page: page(site => site.before),
        api: (url, init) => accountAnswer(account, url, init)
    })
    await readAsBefore(worker)
    const titles = rowsOf<{ id: string; sourceMangaId: string }>(await worker.save(), "manga")
    const missing = LIBRARY.map(({ site }) => site.name).filter(name => !titles.some(row => row.sourceMangaId === name))
    if (missing.length > 0)
        throw new Error(`no title for ${missing.join(", ")} in ${titles.map(row => row.id).join(", ")}`)
    for (const { id: mangaId, sourceMangaId } of titles) {
        await worker.ask({ type: "library:rate", mangaId, rating: 4 })
        await worker.ask({ type: "library:categories", mangaId, categories: ["Kept"] })
        await worker.ask({ type: "library:note", mangaId, note: `About ${sourceMangaId}` })
    }
    const ahead = titles.find(title => title.sourceMangaId === READ_AHEAD)!.id
    await worker.ask({ type: "library:numbers", mangaId: ahead, lastReadChapterNumber: AHEAD_NUMBER })
    await worker.check()
    const device = await worker.save()
    write("backup.json", await worker.ask({ type: "data:export" }), 4)
    // The device is kept as it was without an account, as its first sync gives some titles another id.
    await worker.ask({ type: "account:link", token: "made-up-token-of-the-sample" })
    await worker.ask({ type: "account:sync" })
    write("library.json", { ...device, databases: withoutLogs(device), account: [...account.rows.values()] }, 6)
})

it.each([
    ["folders.json", folderWeb(() => 5), readInFolders],
    [
        "volumes.json",
        volumeWeb(
            () => countingAgain(3),
            () => goingOn(12)
        ),
        readInVolumes
    ],
    ["seasons.json", seasonWeb, readInSeasons]
])("writes %s, the library of series behind other folders", async (name, page, readBefore) => {
    const account = new FakeAccount()
    const worker = await startWorker(() => import(/* @vite-ignore */ ENTRY), {
        page,
        api: (url, init) => accountAnswer(account, url, init)
    })
    await readBefore(worker)
    await worker.check()
    await worker.ask({ type: "account:link", token: "made-up-token-of-the-sample" })
    await worker.ask({ type: "account:sync" })
    const device = await worker.save()
    write(name, { ...device, databases: withoutLogs(device), account: [...account.rows.values()] }, 6)
})
