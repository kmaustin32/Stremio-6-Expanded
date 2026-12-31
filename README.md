# Stremio 6 Expanded

A Windows fork of [Stremio's official Rust shell](https://github.com/Stremio/stremio-shell-ng) with custom Library lists, richer sorting, and extra mpv playback controls.

[**Download for Windows x64**](https://github.com/kmaustin32/Stremio-6-Expanded/releases/latest) · [All releases](https://github.com/kmaustin32/Stremio-6-Expanded/releases)

## What's new in 5.4.0

- Open **Playback Tools** with **Alt+X** and drag **Blur strength** from **1** to **50** to adjust the background live, including while paused. Higher values soften the borders more. The slider works independently of the **Ambient blur** switch.
- **Save current preset** stores the strength separately for Anime, Live Action and Global. Older presets and Default use the configured mpv radius (20 by default). The playback report shows the current strength.

## What's new in 5.3.8

- Playback Tools selects your saved **Anime** or **Live Action** preset for each video. It uses **Global** when the category is unknown or has no saved preset, then **Default** if Global is missing.
- Reopening Playback Tools shows the last preset applied to the current video. Selecting another preset previews its settings until you click **Apply preset**.

## What's new in 5.3.7

- **Playback Tools → Copy playback report** now shows the audio format, sample rate and channel count mpv sends to Windows alongside the source track details.
- The report keeps the last 24 audio events for the current video, including reported underruns, device list changes and output resets. Each entry includes the playback position and elapsed time since the event.
- If audio cuts out, press **Alt+X** and copy the report after sound returns, before switching videos. Bluetooth interruptions can occur after Windows receives the audio and may leave no event in mpv.

## What's new in 5.3.6

- Updated the official streaming server to **4.25.2** and included the upstream GPL-3.0 license.
- The [built-in mpv defaults](mpv.conf) use **gpu-next**, ambient blur with a radius of **20**, and **ewa_lanczos** for both image and chroma scaling.
- mpv caches media in memory with limits of **2 GiB ahead** and **1 GiB behind**. The streaming server manages its own cache separately.
- To override these defaults, choose a file under **Settings → Playback and app → Custom mpv config** and fully restart Expanded. The packaged `mpv.conf` is a reference copy of the embedded defaults. Saved Playback Tools presets still control blur, upscaling and sharpening.

## What's new in 5.3.5

- **Automatic playback recovery** checks for a stall after five seconds without progress. If there’s a gap in the buffer, it can retry the current position or step forward by up to a quarter second to a playable point. It waits up to 12 seconds for buffering caused by a recovery seek. Regular buffering, pauses and manual seeks stay under the player’s control.
- **Playback Tools** offers **Reload video** when recovery runs out of safe options. Once the same source is ready, the player seeks to the stalled position if the source supports seeking. You can turn automatic recovery off here.
- **After a freeze**, press **Alt+X → Copy playback report**. You can reload the video first. The report separates live playback from the most recent detected stall, including the time, buffer coverage, audio and video timing, recovery steps and outcome. The app keeps one incident in memory until another replaces it or you fully exit.

## What's new in 5.3.4

- Playback Tools applies your saved **Global** preset once the video is ready. If you haven't saved Global, playback starts on **Default**. Changes to Global take effect on the next video unless you choose **Apply preset** for the current video.

## What's new in 5.3.3

- **Subtitle sizes and next episode.** The 25% and 50% subtitle options and the manual **Watch now** prompt are more resilient to Stremio web interface changes. The prompt can appear with Auto Play off when the countdown is enabled.
- **Library.** The standard Library stays usable when Expanded cannot recognize the layout or read title data. Expanded can initialize custom lists even if a legacy list file is damaged. The old file remains available for recovery.
- **Episode artwork.** Late image failures are ignored after you switch episodes. Unwatched previews keep their spoiler blur through artwork fallbacks.
- **Playback Tools.** The desktop player applies **Default** when each video starts. Choose **Apply preset** to use a saved preset for that video. The player also reports when the current source fails to open.

## What's new in 5.3.2

- Black-bar detection crops up to three source pixels inside each confirmed edge to cut away thin dark lines. Tested with Ambient Blur, FSR, and Anime4K on the 5.3.0 player.

## What's new in 5.3.0

This release brings in the official Windows shell through **5.0.31** and updates the bundled streaming server to **4.24.0**.

- **Picture-in-picture** opens a resizable, always-on-top mini player. Closing it returns to the main window.
- **Audio delay** lets you correct sound that plays ahead of or behind the picture. The player also reports the active Windows audio output, including devices selected in `mpv.conf`.
- **Audio passthrough** sends supported formats to a compatible receiver. When the output cannot accept the format, mpv falls back to decoded audio.
- The manual **Watch now** prompt works again with the current hosted player when Auto Play is off and the next-episode countdown is enabled.

Expanded keeps its own Stable and Beta updates in **Settings → Help and about**. Your Library lists, playback presets, and custom shortcuts carry over when you upgrade.

## What's new in 5.2.18

- Playback Tools starts the current video on Default and keeps manual presets available after rapid source changes.
- Library backups keep separate lists when an older name was reused. A fresh installation restores list order and Home visibility.
- Recently watched Library titles use alternate artwork or a show background when their poster is missing or fails to load.

## What's new in 5.2.17

- **Ctrl+Shift+C** detects baked-in side bars even when a dark scene obscures part of the picture edge. The crop preserves the full picture height when only side bars are present.

## What's new in 5.2.16

- **Ctrl+Shift+C** detects baked-in black bars whose edges have been softened by GPU video scaling. Ambient blur can then fill the space around the cropped picture. Videos without baked-in bars keep their original framing.

## What's new in 5.2.15

- **Ctrl+Shift+C** detects baked-in bars with faint grain while preserving dark picture detail. Detection also continues when mpv refreshes the current frame during slow playback. Seeking to another position still cancels the scan.

## What's new in 5.2.14

- **Ctrl+Shift+C** detects baked-in bars on all four sides. Seeking while detection is running cancels the scan. A completed crop stays locked for the video.
- The Windows installer adds Stremio 6 Expanded to **Default apps** for `stremio:` links, magnet links, and `.torrent` files. Existing defaults stay selected.

## What's new in 5.2.13

- **Ctrl+Shift+C** gives slow or briefly buffering videos more time to confirm baked-in black bars. Detection checks two frames for picture detail near the edges and can recognize bars that contain a small corner logo.

## What's new in 5.2.12

- Merged the official shell 5.0.29 version update and restored the 25% and 50% subtitle sizes after a change to Stremio’s hosted player.

## What's new in 5.2.11

- **Default** uses ambient border blur, upscaling off, and Enhancement at 0%. Choose **Apply preset** to switch during playback.

## What's new in 5.2.9

- Updated the bundled Stremio streaming server to **4.23.0** and merged the latest official Windows shell maintenance changes. Expanded continues to use its own installer and update channel.

## What's new in 5.2.8

- Keyboard focus rings fit inside rounded controls in Playback Tools, the update panel, and Library. The first and last options in shared dropdown menus follow the menu’s corners, and the Library’s multi-selection highlight fits inside the poster.

## What's new in 5.2.7

- Choose **Anime**, **Live Action**, **Global**, or **Default** in **Playback Tools**, then click **Apply preset** to change the current video. Existing Anime, Live Action, and Global presets carry over when you update.
- Black-bar cropping has its own **Restore Frame** control.

## What's new in 5.2.6

- **Space** pauses or resumes playback even when the **Playback Tools** button has focus. **Alt+X** still toggles the panel, and **Enter** opens it when its button has focus.

## What's new in 5.2.4

- A single click on the video pauses or resumes. **J** and **L** seek ten seconds, and **K** also pauses or resumes.
- Library rating and release-date sorts reuse recent metadata across launches. The hosted artwork tests now cover Stremio's updated episode views.

## What's new in 5.2.2

The smaller subtitle sizes are **25%** and **50%**, available in **Settings → Player** and the subtitle menu during playback. The `-` and `=` shortcuts also step through them. Version 5.2.2 removes the 33% and 67% options. Subtitles using original ASS styling can keep the size authored in the subtitle file.

## What's new in 5.2.0

- **Library** has three new sorts after **Last Watched**. Choose **Highest Rated** to sort from highest to lowest, or **Newest** and **Oldest** to sort by the original release or premiere.
- **Playback Tools** now has an **Enhancement** slider for FidelityFX CAS sharpening from **0% to 150%**. It works with GPU Next even when upscaling is off, starts at 0% when the app opens, and keeps playback at the selected speed while you drag.
- **Alt+X** opens and closes Playback Tools during playback, even with the player controls hidden. The on-screen button uses the active theme and clears its fill on hover.

## Install and update

Run the Windows x64 installer, or extract the portable ZIP and open **Stremio 6 Expanded.exe**. The installer adds a **Stremio 6 Expanded** Start menu entry and installs WebView2 if needed. Upgrading an existing Expanded installation keeps its profile, Library lists, and player settings.

Go to **Settings → Help and about** to see the installed Expanded version and **Check for updates**. Choose **Stable** for regular releases or **Beta** to include previews. The app checks this project's GitHub releases and verifies the download before it offers to open the installer or the portable ZIP's folder.

## Library

- Use **All**, **Anime**, **Live Action**, and **Most Watched**, or create your own lists. **Add to list** is in each title's three-dot menu. Use **Ctrl+click** to select several titles at once. A title can belong to multiple custom lists.
- Sort the active list by name, last watched, rating, or release date. **Watched** and **Not Watched** filter the selected list, and the movie and series filter works alongside those options.
- Rating and release sorts use available title metadata, including public Cinemeta and Kitsu lookups. Kitsu ratings are put on the same 10-point scale. A known release year works when the full date is unavailable. Titles with no data for the selected sort stay at the end.
- Anime and Live Action are filled automatically. Manual moves are saved, and you can choose which lists appear on Home.
- Lists are saved on each device for each Stremio account. Use **Library → Back up lists** to export a JSON file with memberships, Home visibility, and manual category choices. On another device, sign in and open that file in the same dialog to preview the restore. A fresh Library restores Home visibility and list order. A Library with existing lists merges memberships and keeps its local preferences. This backup covers Expanded lists and preferences for those lists.

## Playback

Open **Playback Tools** above the seek bar for ambient border blur, black-bar detection and restore, upscaling, and sharpening. The translucent panel follows the selected Stremio theme. **Copy playback report** includes the audio codec, output backend, sample rate, A/V sync, decoder, frame timing, buffer and video processing details available from mpv. It omits titles, filenames, stream URLs, device names and account details.

For audio dropouts, copy the report before switching videos. It shows the output format and up to 24 recent audio events, including buffer underruns, device list changes and output reconfiguration. The times are relative to the report. Bluetooth interruptions after Windows receives the audio may leave no event in mpv.

Set up Ambient blur, Blur strength, upscaling and Enhancement, then choose **Anime**, **Live Action** or **Global** under **Playback preset** and click **Save current preset**. The player honors your manual Library assignments first. It can also use anime IDs, the Library's anime index and public Cinemeta genres. If the local lists and anime index cannot identify an IMDb title, the lookup sends its ID and media type to Cinemeta.

The player starts with Global or Default while it checks the category. A manual **Apply preset** takes priority for the rest of that video. **Clear preset** removes the saved settings for future videos.

| Shortcut | Action |
| --- | --- |
| **Alt+X** | Open or close Playback Tools |
| **Space** | Pause or resume playback |
| **J / K / L** | Go back 10 seconds, pause or resume, or go forward 10 seconds |
| **Ctrl+B** | Toggle ambient border blur |
| **Ctrl+Shift+C** | Detect baked-in black bars for the current video. Press again to restore the full frame. |
| **Ctrl+1–6** | Select an Anime4K HQ preset |
| **Ctrl+7** | Select FSR upscaling |
| **Ctrl+8** | Clear the active shaders |

Black-bar detection keeps the original framing when the bars cannot be confirmed. Use **Ctrl+B** to toggle blur in the newly exposed space.

With **Auto Play** off, the next-episode prompt can still show **Watch now** near the end of an episode. The popup-duration setting controls when it appears, and **Disabled** hides it.

mpv handles fonts embedded in the media or subtitle file and installed system fonts. Subtitles with separate font URLs stay in the WebUI libass renderer.

## Artwork and spoiler blur

Home and Library posters, episode details, the player episode panel, and next-episode prompts handle missing or broken artwork. Episode previews try episode-specific images first, including absolute episode numbers for supported anime, then fall back to show artwork or a placeholder. Unwatched-episode blur follows the image through each fallback.

## Build and upstream updates

On Windows with Rust, MSVC build tools, and Inno Setup, run `./build.ps1` to produce the installer, portable ZIP, and SHA-256 checksums in `preview-output`. Release CI tests the Windows package and checks Library, artwork, and playback controls against the hosted Stremio interface.

Follow the [step-by-step maintenance guide](docs/MAINTENANCE.md) to merge official shell updates, test the fork, and publish a stable Windows release.

Official shell updates and hosted interface updates follow separate release cycles. See [upstream integration and compatibility checks](docs/UPSTREAM.md) for the details behind the maintenance workflow.

## License

Copyright © 2021-2026 Smart Code OOD. Released under the GPL-3.0 license, see [LICENSE](/LICENSE.md).
