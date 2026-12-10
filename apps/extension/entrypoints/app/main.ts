import { mount } from "svelte"
import App from "./App.svelte"
import { primeSidebarCollapsed } from "../../src/sidebar-pref"
import { primeStartSection } from "../../src/start-page"
import { installPagePerf } from "../../src/perf/harness"
import "./style.css"

if (import.meta.env.PERF_HARNESS) installPagePerf()

void Promise.all([primeSidebarCollapsed(), primeStartSection()]).then(() =>
    mount(App, {
        target: document.getElementById("app")!
    })
)
