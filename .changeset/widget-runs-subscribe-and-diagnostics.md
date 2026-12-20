---
"cockpit": minor
---

Widgets can subscribe to live updates for the runs they submitted through `cockpit.runs.subscribe(cb)`. When a widget fails to load or does not send its `hello` handshake within 5 seconds, Cockpit shows a diagnostic banner over the panel with a **Reload** button, and **Settings > Widgets** adds **Reload Widgets** and **Open Widgets Folder** controls.
