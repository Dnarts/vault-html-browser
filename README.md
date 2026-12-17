# Vault HTML Browser

Open and read local `.html` / `.htm` files stored inside your vault with text highlights, strikethroughs, comments, reading position sync, and image previews on macOS Desktop and Mobile.

## Features

- **Local HTML viewer**: renders `.html` and `.htm` files directly inside tabs on macOS Desktop (sandboxed Electron `<webview>`) and Mobile (sandboxed `iframe`).
- **Annotations**: highlight text, strike through, and attach persistent comments stored in the plugin's `highlights/` directory.
- **Reading position sync**: saves scroll position and viewport ratio per file in per-device state files so you can continue reading from the same spot across devices.
- **Image preview & drag-and-drop**: inspect embedded local images and drag PNGs from HTML pages into Markdown notes (Desktop).
- **Security**: strict Content Security Policy and opt-in JavaScript execution per vault.

## Installation

### From Community Plugins (once published)
1. Open **Settings → Community plugins → Browse**.
2. Search for **Vault HTML Browser**.
3. Click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<Vault>/.obsidian/plugins/vault-html-browser/`.
3. Reload Obsidian and enable **Vault HTML Browser** in **Settings → Community plugins**.

## Desktop file access

On desktop, the viewer writes its bundled helper modules to the plugin directory for the isolated Electron viewer. It also resolves vault paths, reads local resources, stores annotations and progress, and creates temporary PNGs for drag and drop. Keep this directory writable. Mobile uses a sandboxed frame with a fixed, hash-checked viewer script.

## Build

Run `npm run build` with Node.js 22 or later to generate `main.js` from `src/`. No dependencies are required. Check the output with `git diff --exit-code -- main.js`. The stylesheet ships unchanged.

## Reading state across devices

Each installation writes its own `state-<random-id>.json` in this plugin's folder.
Sync these files along with your vault. The installation ID and a retry copy of
local edits stay in Obsidian's device-local storage. Each file's newest position
wins by timestamp, even when you scroll back. Keep device clocks synchronized.
The plugin imports existing `data.json` and Syncthing conflict copies without
changing or deleting them. Older positions remain available in the original files.
It also reads conflict copies of device state. Restart or reload the plugin on
each device after upgrading. Devices running the old version cannot read new state.
These files contain vault paths and reading activity. Keep them private.

Run `npm test` to simulate offline edits, reconnection, restart and write recovery.

This changes reading positions only. Annotation and course progress storage are unchanged.
