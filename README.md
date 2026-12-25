# Vault HTML Browser

Open local `.html` / `.htm` files and edit the text in place on macOS and mobile. The viewer also supports highlights, strikethroughs, comments, reading position sync and image previews.

## Features

- **Local HTML viewer**: renders `.html` and `.htm` files directly inside tabs on macOS Desktop (sandboxed Electron `<webview>`) and Mobile (sandboxed `iframe`).
- **Annotations**: highlight text, strike through, and attach persistent comments stored in the plugin's `highlights/` directory.
- **Reading position sync**: saves scroll position and viewport ratio per file in per-device state files so you can continue reading from the same spot across devices.
- **Image preview & drag-and-drop**: inspect embedded local images and drag PNGs from HTML pages into Markdown notes (Desktop).
- **Security**: strict Content Security Policy and vault-wide JavaScript permission on desktop and per-version approval for changed pages on mobile.

## Editing local HTML and HTM

Select **Edit** beside the JS switch. Click the displayed text, then **Save** or
Cmd/Ctrl+S. Esc or **Отмена** discards the draft after confirmation. Text fragments
separated by links and formatting can be edited individually. The viewer edits
UTF-8 HTML directly, without reserializing the page. It checks for concurrent
changes before saving. Only the text is editable. Layout, media and executable
code stay in the source. The editing surface runs without page scripts.

If an approved script generates a label, a dotted underline identifies it.
These edits are stored in a non-executable HTML comment at the end of the file.
Vault HTML Browser displays the replacement when the original text appears
at the same location in the rendered document. Outside the plugin, the
page's scripts still display their original output. Moving or changing a
generated label can prevent a saved replacement from matching.

## Editing interlinear lesson cards

On a lesson containing numbered example cards, select **E** beside **HE** or **RU**
to edit only that card. Select **Edit** beside the JS switch to edit several cards.
The translation, Hebrew words and their individual readings become editable in place.
Use **Save** (Cmd/Ctrl+S) to write the changed fields to the open HTML file, or **Отмена**
(Esc) to discard. No JavaScript permission is required. The editor supports the
structured translation/token/reading/word template, including em and strong emphasis.
It cannot create or reorder tokens.

Save checks that the source file is unchanged. If another editor changed the file,
copy your pending corrections before reopening. Save before closing Obsidian.
After saving on mobile, a changed file requires fresh permission to run its own scripts.

## Allow JavaScript on mobile

Open a changed page and tap **JS off**. Check the file path and choose **Trust this version** only if you trust the contents. Cancel leaves the page readable with annotations. A local approval allows inline scripts and the existing integrity-checked libraries. It does not authorize new external libraries. Scripts can interact with the page and lesson state.

The viewer checks the file path and SHA-256 on each load. After an edit, reload the page to review the new version. Moving a page or opening it on another device also requires new approval. Tap **JS on** to revoke your approval. Built-in verified pages keep their existing on/off switch. Approvals are stored in local Obsidian storage, outside the synced vault.

## Installation

### From Community Plugins
1. Open **Settings → Community plugins → Browse**.
2. Search for **Vault HTML Browser**.
3. Click **Install**, then **Enable**.

### Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release.
2. Place them into `<Vault>/.obsidian/plugins/vault-html-browser/`.
3. Reload Obsidian and enable **Vault HTML Browser** in **Settings → Community plugins**.

## Desktop file access

On desktop, the viewer uses the Obsidian vault adapter to read and write bundled helper modules in the plugin directory. Changed modules are staged and verified byte for byte before replacement. Use a regular plugin directory and ordinary helper files. Symbolic links to the plugin folder and linked helper files are rejected.

The isolated Electron viewer still needs native filesystem operations for file type checks, atomic replacement, streaming local resources and native image drag support. It also resolves vault paths, reads local resources, stores annotations and progress, and creates temporary PNGs for drag and drop. Keep this directory writable. Mobile uses a sandboxed frame with a fixed, hash-checked viewer script.

## Build

Use Node.js 22 or later. Run `npm ci`, then `npm run build` to generate `main.js` from `src/`. The build bundles parse5 with esbuild. The installed plugin does not require npm. Check the output with `git diff --exit-code -- main.js`. The stylesheet ships unchanged.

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

### Syncing annotations

Sync the entire highlights/ directory in the plugin folder. Use version 1.8.0 or later on all devices and restart Obsidian after updating. Each device writes one file per edited page. The viewer combines these files with existing legacy annotations and applies explicit deletions by ID. Keep the original files and the device files together. Concurrent edits of the same comment can produce two versions. Changes appear after the sync service transfers them and the viewer refreshes.

## Actions for selected text

When Draw SVG Concept 1.8.0 or later is enabled, the illustration button in the selection toolbar can create, replace and remove illustrations. With Dnarts Theme Control 1.3.0 and Agent Client enabled on desktop, **?** appears to the right of that button. It adds the selected text to the chat draft for review. This action does not call an image generator or send the message. The two integrations can be enabled independently.
