# Developing VideoRescue

For people who want to build VideoRescue themselves or change its code. To just use the app, see the [README](../README.md).

## What you need

- Windows 10 or 11 (64-bit) and [Node.js](https://nodejs.org) 20 or newer.
- The small FFmpeg program the app uses, at `resources/ffmpeg/ffmpeg.exe`. It is not stored in this repository (it is a 10 MB binary). Either copy it from an installed VideoRescue (`resources\ffmpeg\ffmpeg.exe` in the app's folder) or build your own, see [The bundled FFmpeg](#the-bundled-ffmpeg).
- For the tests only: a full `ffmpeg` on your PATH (for example `winget install Gyan.FFmpeg`). It makes the damaged test videos; the bundled one cannot encode.

## Build, run, test

```bash
npm install          # Electron, the builder, and the app's one runtime package (electron-updater)
npm start            # run the app from source
npm run dist         # build release/VideoRescue-Setup.exe, release/VideoRescue-Portable.exe and release/win-unpacked
npm test             # the engine tests, then the interface checks on the freshly built app
```

- The app's code is in `resources/app` (plain JavaScript, no bundler). Its `package.json` holds the one version number.
- The root `package.json` holds only the build settings and scripts.
- One interface check: `node tests/ui.js --built --only cancel`. Without `--built` the checks run on a loose copy of the app next to `tests/` (an Electron folder with `resources/app` inside), which is quicker while editing.
- Screenshots of every state: `node tests/ui.js --built --shots <folder>`.

### How the interface checks run

The interface checks start the real app, but it never gets in the way: with `VR_AUTOTEST` set, a development copy opens its window behind all other windows without taking focus, and sends no notification. (Putting it at the back needs `send-to-back.ps1` in `~/.claude/bin`; without that script the window stays see-through and click-through instead.) A copy counts as a development copy only when it runs from source or has `tests/ui.js` next to its exe; the test run puts that marker into `release/win-unpacked` and removes it at the end, so an installed app can never be switched into this mode. The run ends by confirming that no test window ever came to the front. Each check uses a throw-away profile, so your own settings and right-click menu are untouched.

## The installer

`build/installer.nsh` sets the installer's pages, colours and words (electron-builder includes it). `npm run installer-art` redraws its pictures from `tools/installer-art.html` (drawn off screen by Electron).

To look at the installer without anything appearing on screen, build a renamed test copy and click through it on a hidden Windows desktop. This really installs the test copy, so remove it afterwards:

```bash
npx electron-builder --win nsis --publish never -c.extraMetadata.name=videorescue-installtest "-c.productName=VideoRescue Install Test" -c.appId=com.alichehade.videorescue.installtest "-c.nsis.shortcutName=VideoRescue Install Test" -c.nsis.artifactName=VideoRescue-InstallTest.exe -c.directories.output=release-test
powershell -NoProfile -ExecutionPolicy Bypass -File tools/installer-check.ps1 -Installer release-test/VideoRescue-InstallTest.exe -Out <folder>
"%LOCALAPPDATA%\Programs\VideoRescue Install Test\Uninstall VideoRescue Install Test.exe" /S
```

## Releasing

`npm run release` builds, checks that `latest.yml` matches the installer, and creates the GitHub release `v<version>` with all four files at once (`-- --draft` for a draft; `-- --built` uploads the files already in `release/`, the ones the tests ran on, instead of building again). It refuses to run with uncommitted or unpushed work, and needs `docs/RELEASE-NOTES-<version>.md`. The download names carry no version, so `releases/latest/download/VideoRescue-Setup.exe` always points at the newest one.

Before a release: raise `version` in `resources/app/package.json`, add a section to `resources/app/CHANGELOG.md` (the app shows it as "What's new"), write the release notes, run `npm run dist` and `npm test`. Keep "What's new" as the first list in the release notes: the app shows that list before updating.

Two slower checks try the shipped files themselves, with nothing on screen. Run them when the update code, the app's start-up, the installer or the build settings changed:

```bash
node tools/portable-check.cjs   # starts release/VideoRescue-Portable.exe on a hidden desktop (1 minute)
node tools/update-e2e.cjs       # installs an old test copy, lets it download and install the new one, removes it (5 minutes)
```

## README screenshots

`node tools/readme-shots.cjs` retakes the pictures in `docs/img/` from the built app, quietly. The footage in them is made up: `tools/sample/` holds six generated stills, which the script turns into a two-minute clip and then damages.

## The bundled FFmpeg

A slim LGPL v2.1 build of FFmpeg n7.1 ([source](https://github.com/FFmpeg/FFmpeg/tree/n7.1)), cross-compiled with MinGW-w64. Only what VideoRescue uses is switched on. It was configured with:

```
--arch=x86_64 --target-os=mingw32 --cross-prefix=x86_64-w64-mingw32- --enable-static --disable-shared --pkg-config=false
--extra-ldflags=-static --disable-everything --disable-doc --disable-debug --disable-ffplay --disable-ffprobe
--disable-network --disable-autodetect --enable-w32threads --enable-d3d11va --enable-dxva2 --enable-protocol='file,pipe'
--enable-demuxer='matroska,mov,avi,mpegts,mpegtsraw,flv,mpegps,mpegvideo,h264,hevc,aac,ac3,eac3,dts,truehd,mp3,flac,wav,srt,ass,m4v'
--enable-muxer='matroska,webm,null,image2pipe,rawvideo,mjpeg,mov,mp4,ipod,wav'
--enable-decoder='h264,hevc,mpeg1video,mpeg2video,mpeg4,msmpeg4v3,vc1,wmv3,vp8,vp9,prores,mjpeg,dnxhd,aac,aac_latm,ac3,eac3,dca,truehd,mlp,mp1,mp2,mp3,flac,opus,vorbis,alac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le,pcm_u8,pcm_alaw,pcm_mulaw,pcm_bluray,pcm_dvd,subrip,srt,ass,ssa,pgssub,dvdsub,mov_text,webvtt'
--enable-encoder='mjpeg,rawvideo,wrapped_avframe,pcm_s16le,pcm_s24le,pcm_s16be,pcm_s24be,pcm_f32le'
--enable-parser='h264,hevc,aac,aac_latm,ac3,dca,mpegaudio,mpegvideo,mpeg4video,vc1,vp8,vp9,flac,opus,vorbis,mlp,dvdsub,mjpeg'
--enable-bsfs --enable-filter='scale,format,aformat,null,anull,aresample,trim,atrim,setpts,asetpts,copy,acopy,hwdownload,hwupload'
--enable-hwaccel='h264_d3d11va,h264_d3d11va2,h264_dxva2,hevc_d3d11va,hevc_d3d11va2,hevc_dxva2,mpeg2_d3d11va,mpeg2_d3d11va2,mpeg2_dxva2,vp9_d3d11va,vp9_d3d11va2,vp9_dxva2,vc1_d3d11va,vc1_dxva2'
--enable-swscale --enable-swresample
```

VideoRescue starts it as a separate program and does not link to it. Its licence text ships with the app (`resources/ffmpeg/COPYING.LGPLv2.1`).

## Command line

The repair engine also runs without the window (needs Node.js): `node resources/app/cli.js <file> [--out out.mkv] [--ref sample.mkv]`.

How the pieces fit together is in [ARCHITECTURE.md](ARCHITECTURE.md).
