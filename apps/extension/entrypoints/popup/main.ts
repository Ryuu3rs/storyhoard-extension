import { mount } from "svelte"
import App from "./App.svelte"
import { installPagePerf } from "../../src/dev/perf/harness"
import "./style.css"

if (import.meta.env.PERF_HARNESS) installPagePerf()

mount(App, {
    target: document.getElementById("app")!
})
