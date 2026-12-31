# OmniView

Universal image and video viewer for Windows. It opens the formats Windows does not handle out of the box, **without** any codec installed on the system (including the Windows **N** editions, which lack the Media Feature Pack).

## Supported formats

| Category | Formats | How |
|---|---|---|
| Apple / modern images | HEIC, HEIF | software decoding with libheif (WebAssembly) |
| Next-gen images | AVIF, WebP | native Chromium decoding |
| Classic images | JPG, PNG, GIF, BMP, SVG, ICO, APNG | native Chromium decoding |
| Professional images | TIFF (.tif/.tiff) | software decoding (utif2) |
| Modern video | HEVC/H.265 (.hevc, .h265, .mov, .mp4, .mkv) | played directly or converted with the bundled ffmpeg |
| Classic video | MP4, MOV, MKV, WebM, AVI, WMV, TS/MTS/M2TS, MPG, 3GP | played directly or converted |

## Features

- **One compact bar**: the toolbar is the title bar, and it adapts to any window size, resolution and Windows scaling. What does not fit moves to the `···` menu (also on right-click)
- **Open** from a dialog, by drag & drop, or by double-clicking in Explorer (file associations are set by the installer)
- **Thumbnails in Explorer** for HEIC, AVIF, WebP and videos (including HEVC), without any codec from the Store (installer version only)
- **Browse** every media file in the folder with the arrow keys; neighbours are decoded in advance, so the next picture is instant
- **Zoom** at the cursor, pan, fit, true 100% (one image pixel per screen pixel), rotate, mirror
- **Video controls** that stay readable at any video size: seek, volume, speed, loop, picture in picture
- **Automatic conversion** when a video cannot play directly. Compatible codecs are only rewrapped into MP4, which takes seconds. Videos with AC-3/DTS sound get their audio converted in the background
- **Save or copy** any image, or the current video frame, as PNG or JPEG
- **Slideshow**, file details, move to Recycle Bin, full screen with auto-hiding bars

### Shortcuts

| Key | Action | Key | Action |
|---|---|---|---|
| `Ctrl+O` | open | `Space` | play / pause |
| `←` `→` | previous / next file | `Shift+←` `Shift+→` | back / forward 5 s |
| `+` `-` or wheel | zoom | `↑` `↓` / `M` | volume / mute |
| `0` / `1` | fit / 100% | `L` / `P` | loop / picture in picture |
| `R` / `H` | rotate / mirror | `S` | slideshow |
| `Ctrl+S` / `Ctrl+Shift+S` | save as PNG / JPEG | `I` | file details |
| `Ctrl+C` | copy image | `F` or `F11` | full screen |
| `Ctrl+E` | show in Explorer | `Del` | move to Recycle Bin |

Press `?` in the app for the full list.

## Install

Download the latest version from [Releases](../../releases): `OmniView.Setup.x.x.x.exe` (installer) or `OmniView.x.x.x.exe` (portable).

## Development

```bash
npm install
npm start          # run the app
npm test           # unit tests
npm run test:ui    # drives the real window with generated media
npm run dist       # build the installer and the portable version into release/
```

Requires Node.js 22+. `npm run dist` also needs 64-bit `g++` (MinGW-w64, for example from [MSYS2](https://www.msys2.org/)) in `PATH`, to compile the Explorer thumbnail handler.

## Releases

`.github/workflows/release.yml` runs the unit tests and builds the executables for every version tag:

```bash
git tag v1.2.0
git push origin v1.2.0
```

A few minutes later a new release appears with the files attached. It can also be started by hand from the **Actions** tab.

## Architecture

- **Main process**
  - [src/main.js](src/main.js): window, dialogs, IPC
  - [src/window-state.js](src/window-state.js): remembers the window and keeps it on screen when the resolution changes
  - [src/decoder-pool.js](src/decoder-pool.js), [src/decoder-worker.js](src/decoder-worker.js): HEIC/TIFF decoding on separate threads, with priorities; idle threads are released
  - [src/video.js](src/video.js): rewraps or converts videos into a temporary folder (cleaned on exit); a conversion stops when you move to another file
- **Renderer** ([src/renderer](src/renderer)): `renderer.js` holds the UI and the current/neighbour images, `view-math.js` the zoom and pan geometry
- **Explorer thumbnails**
  - [native/thumbnail-provider.cpp](native/thumbnail-provider.cpp): the COM DLL Explorer loads. It decodes nothing itself, so a damaged file cannot crash Explorer
  - [src/thumbnail.js](src/thumbnail.js): makes the picture, in a separate `OmniView.exe` process without a window. HEIC uses the small copy stored by the camera when there is one
  - [build/installer.nsh](build/installer.nsh): registers the DLL, and puts the previous handlers back on uninstall

## License

MIT
