import { mount } from "svelte"
import App from "./App.svelte"
import { primeSidebarCollapsed } from "../../src/ui/sidebar-pref"
import { primeStartSection } from "../../src/ui/start-page"
import { loadDiscoverSection } from "./discover-section"
import { loadLibrarySection } from "./library-section"
import { installPagePerf } from "../../src/dev/perf/harness"
import "./style.css"

if (import.meta.env.PERF_HARNESS) installPagePerf()

const startSection = primeStartSection(window.location.search).then(async section => {
    if (section === "Discover") await loadDiscoverSection().catch(() => undefined)
    else if (section === "Library") await loadLibrarySection().catch(() => undefined)
})

void Promise.all([primeSidebarCollapsed(), startSection]).then(() =>
    mount(App, {
        target: document.getElementById("app")!
    })
)
