This repo is the Chrome extension (this folder is loaded unpacked in Chrome). It has 5 git submodules, all under `lib/`:

- `lib/browser-agent-core`
- `lib/browser-agent-input-control`
- `lib/input-control-protocol`
- `lib/pi-browser-agent-bridge`
- `lib/python-input-control`

On each commit, always point the submodules to the correct last commit in the child repos.

Keep submodules only in `lib/`. Do not clone or duplicate them anywhere else.

The pi extension lives in the sibling folder `../pi-browser-agent`, which is its own standalone repo, not a submodule.

The `python-input-control` native messaging host is registered from `lib/python-input-control/.venv`. If that folder moves or its venv is rebuilt, re-run its `install.py` so the Chrome host manifest points to the right path.
