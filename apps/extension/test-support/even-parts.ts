import { BaseSequencer, type TestSpecification } from "vitest/node"
import seconds from "./test-seconds.json"

const SECONDS = new Map(Object.entries(seconds))
// A file that is not on the list takes less than 5 s, or is new.
const SHORT_FILE_SECONDS = 1

const inExtension = (path: string) => path.replaceAll("\\", "/").replace(/^.*\/apps\/extension\//, "")
const secondsOf = (path: string) => SECONDS.get(inExtension(path)) ?? SHORT_FILE_SECONDS

export function longestFirst<T>(files: readonly T[], pathOf: (file: T) => string): T[] {
    const keyed = files.map(file => ({ file, path: inExtension(pathOf(file)), seconds: secondsOf(pathOf(file)) }))
    return keyed
        .sort((a, b) => b.seconds - a.seconds || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map(({ file }) => file)
}

// Every file goes to the part that has the least to do so far. Each machine works this out for itself, so it may
// depend on nothing but the names of the files.
export function evenParts<T>(files: readonly T[], count: number, pathOf: (file: T) => string): T[][] {
    const parts = Array.from({ length: count }, () => ({ files: [] as T[], seconds: 0 }))
    for (const file of longestFirst(files, pathOf)) {
        const part = parts.reduce((least, next) => (next.seconds < least.seconds ? next : least))
        part.files.push(file)
        part.seconds += secondsOf(pathOf(file))
    }
    return parts.map(({ files }) => files)
}

// vitest divides the files over the parts by a hash of their names, which made one part take twice as long as another.
export class EvenParts extends BaseSequencer {
    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
        const { index, count } = this.ctx.config.shard!
        return evenParts(files, count, file => file.moduleId)[index - 1]!
    }

    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
        return longestFirst(files, file => file.moduleId)
    }
}
