# OpenCode Voice Input Plugin

A small OpenCode v2 (TUI) plugin that lets you dictate into the active
session's prompt.

## How it works

1. Press **Ctrl + M** → recording starts from your system default audio input (a footer indicator shows `● REC m:ss`).
2. Press **Ctrl + M** again → recording stops, the WAV is sent to your local
   NeMo-Speech.cpp ASR server, and the returned transcript is **inserted into
   the composer** (the prompt text box) at the cursor.
3. You can now **edit** the text freely and press **Enter** yourself to send it.
   The plugin never sends the message for you.

Behind the scenes it:
1. Trims leading/trailing silence with `ffmpeg silenceremove` (disable with `OPENCODE_VOICE_TRIM=0`)
2. Transcribes with the NeMo-Speech.cpp Parakeet model on your LAN server
3. Translates the Czech transcript to English via the `rina-translate` NMT model on the NeMo-Speech.cpp server (`POST /v1/translations`, `cs -> en`). Disable with `OPENCODE_VOICE_TRANSLATE=0`
4. Polishes the translated text with your Ollama model (`qwen2.5:7b-instruct-q4_K_M` by default — strong at grammar/spelling cleanup, small enough for your RTX 5060's 8 GB VRAM). Disable with `OPENCODE_VOICE_CLEANUP=0`
5. Inserts the result into the composer (falls back to the Wayland clipboard via `wl-copy` if the composer isn't focused)

Set `OPENCODE_VOICE_ASR_LANG` to change the dictation language (default `cs`). Note this affects the ASR pass only — the translation step always maps `TRANSLATE_SRC` -> `TRANSLATE_TGT`.

## Requirements

- OpenCode v2 (`opencode` >= 2.x) with the Bun JS host for TypeScript plugins.
- A running NeMo-Speech.cpp server exposing `/v1/audio/transcriptions`.
- An audio source PipeWire/PulseAudio can read (default source).
- `ffmpeg` (used to record WAV).

## Install

The plugin is a directory under OpenCode's global plugins folder:

```
~/.config/opencode/plugins/voice/tui.tsx
```

OpenCode discovers it automatically on the next start (or after `opencode reload`).
Verify it with:

```
opencode plugin list
# or inside the TUI: /plugins
```

## Configuration (environment variables)

Read by the plugin at setup time:

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_VOICE_ASR_URL` | `http://192.168.1.65:8080` | Base URL of the NeMo-Speech.cpp server |
| `OPENCODE_VOICE_ASR_KEY` | _(none)_ | Optional `Bearer` token if the server was started with `--api-key` |
| `OPENCODE_VOICE_MAX_SECONDS` | `120` | Auto-stop safeguard for a recording |
| `OPENCODE_VOICE_AUDIO_BACKEND` | `alsa` | Capture backend: `alsa`, `pulse`, or `auto` (tries both) |
| `OPENCODE_VOICE_AUDIO_DEVICE` | `front:CARD=J370,DEV=0` | ALSA device string for the `alsa`/`auto` backend |
| `OPENCODE_VOICE_ASR_LANG` | `cs` | Language code for the ASR pass (Parakeet TDT v3 supports `cs`, `de`, `en`, `fr`, ...) |
| `OPENCODE_VOICE_TRANSLATE` | `1` | `1` = translate the transcript to English via the NeMo server's NMT model before cleanup; `0` disables |
| `OPENCODE_VOICE_TRANSLATE_URL` | `http://192.168.1.65:8080` | NMT endpoint base URL (defaults to the ASR server) |
| `OPENCODE_VOICE_TRANSLATE_SRC` | `cs` | Source language for the translation |
| `OPENCODE_VOICE_TRANSLATE_TGT` | `en` | Target language for the translation |
| `OPENCODE_VOICE_TRANSLATE_TIMEOUT_MS` | `15000` | Max time to wait for translation before falling back to the raw transcript |
| `OPENCODE_VOICE_CLEANUP` | `1` | `1` = fix grammar/spelling/punctuation via a local Ollama model before inserting; `0` disables |
| `OPENCODE_VOICE_CLEANUP_URL` | `http://192.168.1.65:11434` | Base URL of your Ollama server |
| `OPENCODE_VOICE_CLEANUP_MODEL` | `qwen2.5:7b-instruct-q4_K_M` | Ollama model for cleanup (fits easily in 8 GB VRAM) |
| `OPENCODE_VOICE_CLEANUP_TIMEOUT_MS` | `20000` | Max time to wait for cleanup before falling back to the raw transcript |
| `OPENCODE_VOICE_FAKE_TEXT` | _(unset)_ | Test hook: use this fixed transcript instead of ASR (cleanup is skipped) |

Set them in your shell/kitty environment before launching OpenCode, e.g. in `~/.bashrc`/kitty env:

```sh
export OPENCODE_VOICE_ASR_URL=http://192.168.1.65:8080
```

## Usage

- `Ctrl + M` — toggle recording on / off.
- `Ctrl + P` → "Voice input" — palette fallback (same action).
- After the transcript appears in the prompt, edit it, then press **Enter** to send.

## Fallbacks

- If the composer is not on screen (e.g. you're on the home screen), the insert does nothing — open a session first.
- If the `composer-edit` host request is unavailable on a future OpenCode build, the transcript is copied to your clipboard instead and a toast tells you to paste it.

## Troubleshooting

- Plugin not listed / failed: check `~/.local/share/opencode/log` (or `opencode debug paths`) and `/plugins` in the TUI. The plugin fails alone and never crashes the TUI.
- No audio / empty WAV: make sure the default PipeWire/Pulse source is unmuted (`wpctl get-volume @DEFAULT_AUDIO_SOURCE@`).
  If you want to record from a specific ALSA device instead of the Pulse default, set
  `OPENCODE_VOICE_AUDIO_BACKEND=alsa` and `OPENCODE_VOICE_AUDIO_DEVICE=<your-alsa-device>` (the plugin already
  defaults to `front:CARD=J370,DEV=0`, your Jabra Link 370). List ALSA devices with `arecord -L` or
  `cat /proc/asound/cards`.
- Server unreachable: `curl http://192.168.1.65:8080/health` should return `{"status":"ok"}`.
- Transcription never returns: the server may be busy; raise `OPENCODE_VOICE_MAX_SECONDS` or check server logs.

## Files

- `tui.tsx` — plugin source (TypeScript/JSX, runs on OpenCode's Bun JS host; no `node_modules` or build step).
