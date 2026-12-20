---
"cockpit": patch
---

Kids mode now covers secondary displays with blank themed windows while active. macOS full screen reclaims the top-left space reserved for the window traffic lights, and the tab folder filter normalizes `~` and full home paths so tabs group consistently. Security and reliability fixes strip `Authorization`, `Cookie`, and `Proxy-Authorization` headers on cross-origin and `https:` to `http:` widget `fetch` redirects, deny browser permissions and `file:` navigations in web panes, pass `--` before agent prompts so leading dashes are not read as flags, use atomic writes and clean watcher error handling for config, storage, and secrets, and harden PTY cleanup, git and `gh` execution, RunStore locking, and UTF-8 diff path decoding.
