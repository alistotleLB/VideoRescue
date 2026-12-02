VideoRescue 3.2.0 — repairs damaged and unfinished video files
==============================================================

Install with VideoRescue-Setup.exe (per-user, no admin rights; it keeps itself up to date), or keep
VideoRescue-Portable.exe anywhere and run it (no installation; it doesn't update itself). Drop a damaged video on the window (or click "Choose file…"),
review the diagnosis, then press "Repair video". The repaired copy is written next to
the original as "<name>.repaired.mkv" — the damaged file is never modified.

New in 3.2.0 (clearer, calmer window)
  • Clear answers: a cancelled or failed repair now says plainly what happened and whether your original is safe.
  • Result first: after a repair, the result and “Play repaired video” are at the top of the window.
  • Plain words: technical terms are gone from the main screen; the details are one click away.
  • Less disk space: a repair asks only for the room the repaired copy really needs, not the size of the damaged file.
  • Light and dark: VideoRescue follows your Windows colour mode.
  • Help and about (the ? button, or F1): a short tour, “What’s new”, and updates that install themselves
    (new versions download in the background; “Restart to update” installs them).
  • Shortcuts: Ctrl+O choose a file, Ctrl+Enter repair or play, Ctrl+, settings, F1 help.

New in 3.1.1 (safety fixes)
  • The repaired copy can no longer be saved over the damaged original.
  • Repairs are written to "<name>.partial" and renamed only when finished; Cancel, errors or closing the
    window delete the unfinished copy (closing during a repair now asks first).
  • A file repaired in place can't be patched in place a second time (that used to lose the Undo), Undo is
    offered again when the file is reopened later, and Undo refuses to run if the file changed since.
  • In-place repair is not offered while a download manager may still own the file.
  • Verification also checks right after every repaired hole, and check points are now correct for videos
    whose start was lost.
  • Opening a second copy of VideoRescue no longer moves the right-click menu to that copy.

New in 3.1
  • Unfinished MP4 downloads, no reference needed: when the download's index (moov) is missing or only
    partly downloaded, VideoRescue uses whatever part of the index survived (usually the sound track's
    map) to cut the video frames out exactly, works out the frame rate and the sound format, skips the
    holes and keeps the sound in sync after each one. Output is MP4; video and sound are copied, not
    re-encoded. The video's decoder settings are rebuilt automatically for x265 encodes; for videos
    from hardware encoders (graphics card / Apple), choose one sample video encoded the same way, for
    example another release from the same uploader.

New in 3.0
  • Camera / drone / phone recordings that won't open ("moov atom not found"): choose a short healthy
    clip recorded on the same device with the same settings as a reference, and VideoRescue rebuilds
    the recording. H.264 and HEVC video, PCM/AAC/AC-3 audio. Output is MOV (DaVinci Resolve-friendly);
    AAC sound is saved as 24-bit PCM because its frame sizes were in the lost index.
  • HEVC (H.265) MKVs with a lost header: settings found in the stream, taken from a reference file, or
    rebuilt automatically for x265 encodes (block sizes, bit depth, SAO, AMP, transform depths …).
  • Plain-language summary of what happened and what you'll get, with technical details folded away.
  • Taskbar progress, a notification when a long repair finishes, right-click "Repair with VideoRescue"
    (in Settings), and your options/window size are remembered.

What it repairs
  • MKV / WebM (deep rebuild): destroyed headers, zero-filled holes from unfinished
    downloads, truncated endings, broken seek index. Every intact cluster is salvaged
    and a fresh header, track list and seek index are written.
  • Lost H.264 decoder configuration: when the header that held the SPS/PPS is gone,
    VideoRescue reconstructs it from the surviving slice data (slice-header analysis +
    decode experiments + image statistics) and verifies it by decoding.
  • Audio/subtitles are identified from their raw data: DTS, AC-3, E-AC-3, TrueHD,
    MP2/MP3, AAC (configuration found by test decoding), SRT/ASS text, PGS.
  • MP4 / MOV / AVI / TS / FLV / MPG: error-tolerant salvage remux into MKV.
  • Optional reference file: a healthy file from the same camera / release lets it
    copy the exact original track setup instead of reconstructing it.

Repair modes
  • New repaired copy (default): the original is never touched. Reading and writing overlap,
    so the speed is set by your disks; saving to a different drive than the original is faster
    (the app suggests one, and checks there is enough free space first).
  • Repair in place (MKV): patches the damaged file directly — a new header in the dead area at
    the start, damaged blocks turned into padding, a fresh seek index at the end. Takes seconds
    even for huge files. An undo journal "<file>.vrundo" is saved first; "Undo" restores the
    original byte-for-byte.

Files with many / very long gaps (unfinished downloads)
  • The scan reads the start and end of the file fully, probes the middle sparsely and finds the
    exact edges of every gap with a binary search — a few seconds even for huge, mostly-empty files.
  • "Keep damaged frames after holes": off (default) = playback skips cleanly to the next intact
    keyframe after each hole; on = more footage survives, with smearing until the next keyframe.

After repairing, the result is test-decoded at five points across the timeline and
thumbnails are shown, so you can see the repair worked before opening it.

Tip: if the file came from an unfinished download (FDM, torrent, browser), resuming
that download restores the missing bytes exactly — VideoRescue makes the part you
already have playable now.

Command line (same engine, needs Node.js):  node cli.js <file> [--out out.mkv] [--ref ref.mkv]

Bundled ffmpeg: slim LGPL build of FFmpeg 7.1 (10 MB) — see resources\ffmpeg\README.txt.
