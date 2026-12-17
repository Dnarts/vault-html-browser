# Vault HTML Browser

Open and read local `.html` / `.htm` files stored inside your vault with text highlights, strikethroughs, comments, reading position sync, and image previews on macOS Desktop and Mobile.

## Features

- **Local HTML viewer**: renders `.html` and `.htm` files directly inside tabs on macOS Desktop (sandboxed Electron `<webview>`) and Mobile (sandboxed `iframe`).
- **Annotations**: highlight text, strike through, and attach persistent comments stored in the plugin's `highlights/` directory.
- **Reading position sync**: saves scroll position and viewport ratio per file in `data.json` so you can continue reading from the same spot across devices.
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
