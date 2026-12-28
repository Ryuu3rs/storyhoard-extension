import { appendFileSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it, vi } from "vitest"
import { drawActs, live, shortest, type Act, type Life } from "../test-support/months-of-reading"
import type { SavedDevice } from "../test-support/whole-worker"

// A few fixed lives here. For more, from apps/extension:
//   MONTHS_SEEDS=1-40       the seeds to run; odd ones have one device, even ones two
//   MONTHS_DAYS=60          how long each life lasts
//   MONTHS_DEVICES=1        the number of devices for every seed
//   MONTHS_RELEASED=1       the first device starts from a library of 0.35.3
//   MONTHS_FILE=<path>      where the results are written, one line per seed
//   MONTHS_LOG=1            every act in that file too
//   MONTHS_SIZES=1          what is stored after a third of the life and at its end
//   MONTHS_SHORTEN=1        a failing life is cut down to the few acts that still fail
const FIXED = [
    { seed: 3, isReleased: false },
    { seed: 4, isReleased: false },
    { seed: 5, isReleased: true },
    { seed: 6, isReleased: true }
]
const FIXED_DAYS = 15

const env = (name: string) => process.env[`MONTHS_${name}`]
const ENTRY = () => import("../../entrypoints/background")
const RELEASED = new URL("../../fixtures/released-0.35.3/library.json", import.meta.url)
const released = JSON.parse(readFileSync(fileURLToPath(RELEASED), "utf8")) as SavedDevice
const DAYS = Number(env("DAYS") ?? FIXED_DAYS)

const seedsOf = (ranges: string) =>
    ranges.split(",").flatMap(part => {
        const [from = 1, to = from] = part.split("-").map(Number)
        return Array.from({ length: to - from + 1 }, (_, i) => from + i)
    })
const LIVES = env("SEEDS") ? seedsOf(env("SEEDS")!).map(seed => ({ seed, isReleased: !!env("RELEASED") })) : FIXED

const lifeOf = (seed: number, isReleased: boolean): Life => ({
    seed,
    days: DAYS,
    devices: (Number(env("DEVICES")) || (seed % 2 ? 1 : 2)) as 1 | 2,
    rules: seed % 4 < 2 ? 1 : 2,
    allSites: seed % 3 !== 0,
    ...(isReleased ? { released: structuredClone(released) } : {})
})

function write(line: string) {
    if (env("FILE")) appendFileSync(env("FILE")!, `${line}\n`)
}

// What went wrong, without the day, the title and the numbers.
const kindOf = (wrong: string | undefined) =>
    wrong
        ?.split("\n")[0]!
        .replace(/^day \d+, device \d: /, "")
        .replace(/[\d.]+/g, "#")
        .replace(/[A-Z][a-z]+ [A-Z][a-z]+/g, "T")

async function writeShortest(life: Life, acts: Act[], wrong: string) {
    const day = Number(/^day (\d+)/.exec(wrong)?.[1] ?? life.days)
    const few = await shortest(
        acts.filter(act => act.day <= day),
        async some => kindOf((await live(ENTRY, life, some)).wrong) === kindOf(wrong)
    )
    write(`--- shortest of seed ${life.seed}`)
    await live(ENTRY, life, few, write)
}

afterEach(() => vi.restoreAllMocks())

it.each(LIVES)(
    "a reader finds everything as it was left: seed $seed, from 0.35.3: $isReleased",
    async ({ seed, isReleased }) => {
        const life = lifeOf(seed, isReleased)
        const acts = drawActs(life)
        const { wrong, sizes } = await live(ENTRY, life, acts, env("LOG") ? write : undefined)
        write(`seed ${seed}: ${wrong ?? "fine"}`)
        if (env("SIZES")) write(JSON.stringify([sizes.find(({ day }) => day! >= DAYS / 3), sizes.at(-1)]))
        if (wrong && env("SHORTEN")) await writeShortest(life, acts, wrong)
        expect(wrong).toBeUndefined()
    },
    3_600_000
)
