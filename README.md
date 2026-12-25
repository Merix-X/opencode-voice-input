# OpenCode Voice Input Plugin

A small OpenCode v2 (TUI) plugin that lets you dictate into the active
session's prompt — Czech or English — and have the result inserted into the
composer for review before sending.

## How it works

1. Press **Ctrl + M** → recording starts from your configured audio input (a footer indicator shows `● REC m:ss`).
2. Press **Ctrl + M** again → recording stops, the WAV is sent to your local
   NeMo-Speech.cpp ASR server, optionally translated, cleaned up, and the
   result is **inserted into the composer** (the prompt text box) at the cursor.
3. You can now **edit** the text freely and press **Enter** yourself to send it.
   The plugin never sends the message for you.

Pipeline:

1. Transcribes with the NeMo-Speech.cpp Parakeet model on your LAN server
2. Optionally translates the transcript (default `cs` → `en`) via the `rina-translate` NMT model on the NeMo-Speech.cpp server (`POST /v1/translations`)
3. Optionally polishes the text with your Ollama model (`qwen2.5:7b-instruct-q4_K_M` by default — strong at grammar/spelling cleanup, small enough for 8 GB VRAM)
4. Inserts the result into the composer (falls back to the Wayland clipboard via `wl-copy` if the composer isn't focused)

## Requirements

- OpenCode v2 (`opencode` >= 2.x) with the Bun JS host for TypeScript plugins.
- A running NeMo-Speech.cpp server exposing `/v1/audio/transcriptions` (and `/v1/translations` for the translation step).
- `ffmpeg` (used to record WAV).
- Linux audio: `alsa` (default), or `pulse`/`pipewire` via `parecord`/`parec`.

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

## Settings (in the TUI)

Everything is editable from inside OpenCode — no restarts, no env vars needed:

- **`/voice-settings`** (or command palette → "Voice input settings…") opens a
  dialog where you can change:
  - NeMo server URL (`/v1/audio/transcriptions` and `/v1/translations` live there)
  - ASR language code (`cs`, `en`, `de`, …)
  - Translation on/off, and source/target language codes
  - Ollama server URL
  - Cleanup model name
  - Cleanup pass on/off
  - Reset everything to defaults
- **`/voice-translate`** toggles the cs→en translation step on the fly.

Settings are persisted by OpenCode itself in its TUI storage (`voice.settings`)
and survive restarts. Env vars below only seed the **first** run; after that,
whatever you set in the TUI wins.

## Configuration (environment variables — first-run seeds)

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_VOICE_ASR_URL` | `http://192.168.1.65:8080` | Base URL of the NeMo-Speech.cpp server |
| `OPENCODE_VOICE_ASR_KEY` | _(none)_ | Optional `Bearer` token if the server was started with `--api-key` |
| `OPENCODE_VOICE_MAX_SECONDS` | `120` | Auto-stop safeguard for a recording |
| `OPENCODE_VOICE_AUDIO_BACKEND` | `alsa` | Capture backend: `alsa`, `pulse`, or `auto` (tries both) |
| `OPENCODE_VOICE_AUDIO_DEVICE` | `front:CARD=J370,DEV=0` | ALSA device string for the `alsa`/`auto` backend |
| `OPENCODE_VOICE_ASR_LANG` | `cs` | Language code for the ASR pass |
| `OPENCODE_VOICE_TRANSLATE` | `1` | `1` = translate via the NeMo server's NMT model before cleanup; `0` disables |
| `OPENCODE_VOICE_TRANSLATE_SRC` | `cs` | Source language for the translation |
| `OPENCODE_VOICE_TRANSLATE_TGT` | `en` | Target language for the translation |
| `OPENCODE_VOICE_TRANSLATE_TIMEOUT_MS` | `15000` | Max time to wait for translation before falling back to the raw transcript |
| `OPENCODE_VOICE_CLEANUP` | `1` | `1` = fix grammar/spelling/punctuation via a local Ollama model before inserting; `0` disables |
| `OPENCODE_VOICE_OLLAMA_URL` | `http://192.168.1.65:11434` | Base URL of your Ollama server |
| `OPENCODE_VOICE_CLEANUP_MODEL` | `qwen2.5:7b-instruct-q4_K_M` | Ollama model for cleanup (fits easily in 8 GB VRAM) |
| `OPENCODE_VOICE_CLEANUP_TIMEOUT_MS` | `20000` | Max time to wait for cleanup before falling back to the raw transcript |
| `OPENCODE_VOICE_FAKE_TEXT` | _(unset)_ | Test hook: use this fixed transcript instead of ASR (cleanup is skipped) |

Set them in your shell environment before launching OpenCode, e.g. in `~/.bashrc`:

```sh
export OPENCODE_VOICE_ASR_URL=http://192.168.1.65:8080
```

Note: translation runs on the NeMo-Speech.cpp server (`/v1/translations`), not on
Ollama — there is no separate translate URL.

## Usage

- `Ctrl + M` — toggle recording on / off.
- `Ctrl + P` → "Voice input" — palette fallback (same action).
- `/voice-settings` — open the settings dialog.
- `/voice-translate` — toggle cs→en translation.
- After the transcript appears in the prompt, edit it, then press **Enter** to send.

## Fallbacks

- If the composer is not focused (e.g. you're on the home screen), the text is
  copied to the clipboard instead and a toast tells you to paste it.
- If translation or cleanup fails (server busy, model missing, …), the raw ASR
  transcript is inserted instead — you always get something.

## Troubleshooting

- Plugin not listed / failed: check `~/.local/share/opencode/log` (or `opencode debug paths`) and `/plugins` in the TUI. The plugin fails alone and never crashes the TUI.
- No audio / empty WAV: check your input device is unmuted. List ALSA devices with `arecord -L` or `cat /proc/asound/cards`, then set `OPENCODE_VOICE_AUDIO_DEVICE` (or pick the right backend with `OPENCODE_VOICE_AUDIO_BACKEND=pulse`).
- Server unreachable: `curl http://192.168.1.65:8080/health` should return `{"status":"ok"}`.
- Transcription never returns: the server may be busy; the plugin times out after 30 s and shows an error toast.
- Settings seem stuck to a value: remember env vars only seed the first run — use `/voice-settings` → "Reset everything to defaults" to start over.

## Files

- `tui.tsx` — plugin source (TypeScript/JSX, runs on OpenCode's Bun JS host; no `node_modules` or build step).
