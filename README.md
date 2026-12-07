<div align="center">

<img src="build/icon.png" width="96" height="96" alt="VideoRescue icon">

# VideoRescue

**Repair videos that won't play.**

A recording that was cut off. A download that never finished. A file that got damaged while copying.
VideoRescue shows you how much of the video is still there, then makes that part play again.
Free, for Windows. Your videos never leave your computer.

[![Latest release](https://img.shields.io/github/v/release/alistotleLB/VideoRescue?label=latest%20version&color=0f766e)](https://github.com/alistotleLB/VideoRescue/releases/latest)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-0f766e)](LICENSE)
![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%C2%B7%2011-0f766e)

<br>

[![Download VideoRescue for Windows](https://img.shields.io/badge/Download%20for%20Windows-VideoRescue--Setup.exe-0f766e?style=for-the-badge&logo=windows11&logoColor=white)](https://github.com/alistotleLB/VideoRescue/releases/latest/download/VideoRescue-Setup.exe)

</div>

### Get it running in a minute

1. Click the green **Download for Windows** button above. A file called `VideoRescue-Setup.exe` lands in your Downloads folder.
2. Open that file. If Windows shows a blue box saying "Windows protected your PC", click **More info**, then **Run anyway**. (Windows shows this for small free apps that haven't paid for a certificate.)
3. Click **Install**, then **Finish**. VideoRescue opens by itself.
4. Drag your damaged video onto the window.

Don't want to install anything? Get the [portable version](#download) instead.

<div align="center">

[First repair](#your-first-repair) · [What it can fix](#what-it-can-fix) · [Questions](#questions)

<br>

<img src="docs/img/repaired.png" width="900" alt="VideoRescue after a repair: the words Video repaired, eight pictures taken from the repaired video with a tick under each, and a strip showing where the three holes in the file were">

*After a repair, VideoRescue shows you pictures from the repaired video as proof that it plays.*

</div>

## Why VideoRescue

When a video is damaged, most players just say "can't open this file" and leave you guessing. Often almost all of the video is still there: only the part that tells the player how to read it is missing or broken.

VideoRescue reads what is left, tells you in plain words what happened, and builds a new video that plays. It never guesses in secret: you see where the damage is before you repair, and pictures from the result afterwards.

## What you can do with it

- **See what's wrong before you do anything.** Drop a video in and get a plain answer: can it be repaired, how much of it can be saved, and where the damage sits in the file.
- **Keep your original safe.** The repair is written to a new file next to the original. The damaged file is never changed unless you choose "Repair in place", and even that has an Undo.
- **Rescue unfinished downloads.** A video that stopped downloading halfway has holes in it. VideoRescue skips the holes cleanly and makes everything else play.
- **Rescue recordings that were cut off.** A camera, phone or drone that lost power while recording leaves a file nothing can open. Give VideoRescue a short healthy clip from the same camera and it rebuilds the recording.
- **Check the result at a glance.** After every repair the new video is tested at several moments, including right after each hole, and you see a picture from each one.
- **Repair from the right-click menu.** Switch it on in Settings, then right-click any video and choose "Repair with VideoRescue".

## A look around

| | |
|---|---|
| <img src="docs/img/first-screen.png" width="440" alt="The first screen: Drop a damaged video here"> | <img src="docs/img/file-checked.png" width="440" alt="A checked file: the verdict, a strip showing three holes, and the repair settings"> |
| **Start here.** Drop a video on the window, or press "Choose file…". | **The verdict.** What happened to the video, how much can be saved, and where the holes are. |
| <img src="docs/img/repaired.png" width="440" alt="The result of a repair with eight checked pictures"> | <img src="docs/img/repaired-light.png" width="440" alt="The same result in the light colour mode"> |
| **The result.** "Play repaired video" is one click away, with pictures as proof. | **Light or dark.** VideoRescue follows your Windows colour mode. |
| <img src="docs/img/settings.png" width="440" alt="Settings: where repaired videos are saved, the right-click menu, notifications"> | <img src="docs/img/about-update-ready.png" width="440" alt="About VideoRescue, showing that a new version is ready with a Restart to update button"> |
| **Settings.** Choose where repaired videos go and add the right-click menu. | **Updates.** New versions download by themselves. You decide when to restart. |

## Download

| File | Who it's for |
|---|---|
| [**VideoRescue-Setup.exe**](https://github.com/alistotleLB/VideoRescue/releases/latest/download/VideoRescue-Setup.exe) | Most people. Installs VideoRescue with a Start menu and desktop shortcut, and keeps itself up to date. |
| [**VideoRescue-Portable.exe**](https://github.com/alistotleLB/VideoRescue/releases/latest/download/VideoRescue-Portable.exe) | No installation: one file you can keep anywhere, even on a USB stick. It tells you when a new version is out, but doesn't update itself. |

Needs Windows 10 or 11 (64-bit). About 100 MB.

> **"Windows protected your PC"?** That blue box appears because VideoRescue isn't signed with a paid certificate. Click **More info**, then **Run anyway**.

## Your first repair

1. Open VideoRescue and drop a damaged video on the window (or press **Choose file…**).
2. Wait a few seconds while it checks the file. You'll see a verdict, such as "This video can be repaired", and a strip showing where the damage is.
3. Press **Repair video**.
4. When it says **Video repaired**, look at the pictures, then press **Play repaired video**.

The repaired video is saved next to the original with "repaired" in its name. You can choose another folder under **Output file**, or in Settings.

If VideoRescue asks for a **sample clip**, it needs a healthy video from the same camera, recorded with the same settings, to learn how the damaged one was made. Any short clip from that camera will do. No sample clip? Press **Try without a sample clip** to get the picture back, and the sound too if your camera records uncompressed sound (most professional cameras do).

## What it can fix

| Kind of file | What VideoRescue does |
|---|---|
| **MKV and WebM** | Rebuilds the video when its start is destroyed, when it has holes from an unfinished download, when its end is cut off, or when it won't seek. Sound and subtitles are kept. |
| **MP4 and MOV recordings that won't open** (camera, phone, drone, screen recorder) | Rebuilds the recording with the help of a sample clip from the same device. Without one, it can still bring back the picture, and the sound from most professional cameras. |
| **Unfinished MP4 downloads** | Makes the downloaded part play, skipping the holes and keeping sound in step. Some files need a sample clip. |
| **AVI, TS, FLV and MPG** | Saves everything that can still be read into a new MKV file. |

### What it can't do

- It can't bring back parts of a video that are really gone. Holes are skipped, so playback jumps past them. If the file came from an unfinished download, resuming that download is the only way to get the missing parts back.
- A file with no video left in it at all, for example one that was overwritten or encrypted, can't be repaired. VideoRescue says so instead of producing a broken file.
- Without a sample clip, a recording that lost its whole index comes back with its sound only if the camera recorded uncompressed sound (most professional cameras do; phones and drones usually don't). Without sound, you choose its playback speed yourself (your camera's frame rate).

## Privacy

VideoRescue works entirely on your computer. Your videos are never uploaded anywhere. The only time it uses the internet is to ask GitHub whether a newer version exists, and to download that version.

## Questions

**Is it really free?**
Yes. No trial, no watermark, no account. The code is open under the MIT licence.

**Will it damage my original video?**
No. By default VideoRescue only reads the original and writes a new file. "Repair in place" (for MKV files) does change the original, but it saves what it changed first, and **Undo the repair…** puts the file back exactly as it was.

**The repaired video jumps in a few places. Why?**
Those are the holes: parts of the file that were never downloaded or were destroyed. VideoRescue skips them so the rest plays cleanly. The result screen tells you how much was skipped.

**It asked for a sample clip. What do I pick?**
A healthy video from the same camera, phone or app, recorded with the same settings (same resolution and quality). It can be a few seconds long. For a download, another video from the same source usually works. If you have none, **Try without a sample clip** rebuilds the picture, and the sound from cameras that record it uncompressed. If the sound can't come back, set **Playback speed** to your camera's frame rate before repairing.

**Which download should I choose?**
`VideoRescue-Setup.exe` if you're not sure. Choose the portable one only if you can't or don't want to install software.

**How do updates work?**
The installed version checks for a new version when it starts and downloads it in the background. When it's ready you'll see "Update ready" at the top of the window: open it to see what's new, then press **Restart to update**. You can always check by hand under the **?** button.

**Something went wrong. Where do I ask?**
[Open an issue](https://github.com/alistotleLB/VideoRescue/issues) and say what kind of file it was and what VideoRescue told you. Under **Advanced** there's a technical log with a "Copy the log" button; pasting it helps a lot.

## Build it yourself

You need Windows, [Node.js](https://nodejs.org) and a copy of FFmpeg. The steps are in [docs/DEVELOPING.md](docs/DEVELOPING.md), and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the app is put together.

## Credits and licence

Created by **Ali Chehade Farhat**. Released under the [MIT licence](LICENSE).

VideoRescue is built with [Electron](https://www.electronjs.org) and includes a small build of [FFmpeg](https://ffmpeg.org) (LGPL v2.1), which it uses to read and check videos. Details of that build are in [docs/DEVELOPING.md](docs/DEVELOPING.md#the-bundled-ffmpeg).
