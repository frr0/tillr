# Voice dictation

[Back to the README](../README.md)

The daemon can turn a short recording into text on your own machine with [whisper.cpp](https://github.com/ggml-org/whisper.cpp); audio is never sent to a third party and is deleted right after transcription. Linux only (x86_64, aarch64). Nothing is downloaded until you ask for it (`POST /api/transcription/install`): the engine (about 10 MB) and one model, `base` (60 MB, faster) or `small` (190 MB, more accurate, default), stored under `~/.local/share/tillr/transcription` with pinned checksums. Clips are limited to 300 seconds.

Settings live under `transcription` in `config.json`: `{ "model": "small", "language": "auto" }`, where `language` is `auto` or a Whisper language code such as `en` or `it`.
