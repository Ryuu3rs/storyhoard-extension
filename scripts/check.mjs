// The full check behind `npm run check`: the steps of one stage run side by side, the stages in order. Typecheck and
// the builds stay apart because both write apps/extension/.wxt.
import { spawn } from "node:child_process"

const stages = [["format:check", "lint", "typecheck"], ["build"], ["build:firefox"], ["check:bundle-budget"], ["test"]]

const run = step =>
    new Promise(resolve => {
        const started = Date.now()
        const child = spawn(`npm run ${step}`, { shell: true, stdio: ["ignore", "pipe", "pipe"] })
        const output = []
        child.stdout.on("data", chunk => output.push(chunk))
        child.stderr.on("data", chunk => output.push(chunk))
        child.on("error", error => output.push(Buffer.from(`${error.message}\n`)))
        child.on("close", code => {
            process.stdout.write(Buffer.concat(output))
            console.log(`[check] ${step}: exit ${code}, ${Math.round((Date.now() - started) / 1000)} s`)
            resolve(code === 0)
        })
    })

for (const stage of stages) {
    const passed = await Promise.all(stage.map(run))
    if (passed.includes(false)) {
        console.log(`[check] FAILED: ${stage.filter((_, i) => !passed[i]).join(", ")}`)
        process.exit(1)
    }
}
console.log("[check] all steps passed")
