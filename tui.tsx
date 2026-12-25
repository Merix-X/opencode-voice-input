/** @jsxImportSource @opentui/solid */
// OpenCode voice-input plugin
// Press Ctrl+M to start/stop recording from the default audio input.
// On stop the WAV is sent to a local NeMo-Speech.cpp ASR server (Czech by
// default), translated to English on the same server (NMT), cleaned up by a
// local Ollama model, and inserted into the composer (prompt) for you to
// review/edit before sending.
import { Plugin } from "@opencode/plugin/tui";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Translate text via the NeMo-Speech.cpp /v1/translations endpoint. Returns the original text on failure. */
async function translateText(text: string): Promise<string> {
  try {
    const res = await fetch(`${TRANSLATE_URL}/v1/translations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) },
      body: JSON.stringify({ input: text, source_language: TRANSLATE_SRC, target_language: TRANSLATE_TGT }),
      signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { translations?: Array<{ text?: string }> };
    const translated = json.translations?.[0]?.text?.trim();
    if (!translated) throw new Error("empty translation");
    return translated;
  } catch (err: any) {
    console.error(`[voice] translation failed, using raw text: ${err?.message ?? err}`);
    return text;
  }
}

const CLEANUP_SYSTEM = `You are a transcript cleanup engine. The user dictates in English (occasionally mixing Czech). Fix only clear errors: spelling, grammar, punctuation, casing. Keep the speaker's wording, style and meaning as much as possible. Do NOT add information, do NOT answer questions, do NOT translate, do NOT reformat or wrap in quotes. If anything is ambiguous, keep it. Output ONLY the cleaned text, nothing else.`;

/** Run the raw transcript through the local Ollama cleanup model. Returns raw text on failure. */
async function cleanupTranscript(raw: string): Promise<string> {
  try {
    const res = await fetch(`${CLEANUP_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: CLEANUP_MODEL,
        messages: [
          { role: "system", content: CLEANUP_SYSTEM },
          { role: "user", content: raw },
        ],
        stream: false,
        options: { temperature: 0.15, num_predict: 512 },
      }),
      signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
    const json = (await res.json()) as { message?: { content?: string } };
    const cleaned = (json.message?.content ?? "").trim();
    if (!cleaned) throw new Error("empty cleanup response");
    return cleaned;
  } catch (err: any) {
    console.error(`[voice] cleanup failed, using raw transcript: ${err?.message ?? err}`);
    return raw;
  }
}

// Minimal shape of the OpenTUI text renderable's editor surface used here.
type EditorRenderable = { insertText(text: string): void };
const PLUGIN_ID = "voice.input";
// Local NeMo-Speech.cpp server (verified live at build time).
const ASR_URL = (process.env.OPENCODE_VOICE_ASR_URL as string | undefined) ?? "http://192.168.1.65:8080";
const API_KEY = process.env.OPENCODE_VOICE_ASR_KEY ?? undefined;
const MAX_SECONDS = Math.max(10, Number(process.env.OPENCODE_VOICE_MAX_SECONDS ?? 120));
// Audio capture source. Defaults to your Jabra Link 370 ALSA device.
const AUDIO_BACKEND = (process.env.OPENCODE_VOICE_AUDIO_BACKEND ?? "alsa") as "alsa" | "pulse" | "auto";
const AUDIO_DEVICE = process.env.OPENCODE_VOICE_AUDIO_DEVICE ?? "front:CARD=J370,DEV=0";
// Source language of your dictation (Parakeet TDT v3 supports cs, de, en, ...).
const ASR_LANG = process.env.OPENCODE_VOICE_ASR_LANG ?? "cs";
// Optional translation step: NMT on the same NeMo server (cs -> en by default).
const TRANSLATE_ENABLED = (process.env.OPENCODE_VOICE_TRANSLATE ?? "1") !== "0";
const TRANSLATE_URL = process.env.OPENCODE_VOICE_TRANSLATE_URL ?? ASR_URL;
const TRANSLATE_SRC = process.env.OPENCODE_VOICE_TRANSLATE_SRC ?? "cs";
const TRANSLATE_TGT = process.env.OPENCODE_VOICE_TRANSLATE_TGT ?? "en";
const TRANSLATE_TIMEOUT_MS = Math.max(5000, Number(process.env.OPENCODE_VOICE_TRANSLATE_TIMEOUT_MS ?? 15000));
// Optional cleanup pass of the (translated) transcript via a local Ollama model.
const CLEANUP_ENABLED = (process.env.OPENCODE_VOICE_CLEANUP ?? "1") !== "0";
const CLEANUP_URL = process.env.OPENCODE_VOICE_CLEANUP_URL ?? "http://192.168.1.65:11434";
const CLEANUP_MODEL = process.env.OPENCODE_VOICE_CLEANUP_MODEL ?? "qwen2.5:7b-instruct-q4_K_M";
const CLEANUP_TIMEOUT_MS = Math.max(5000, Number(process.env.OPENCODE_VOICE_CLEANUP_TIMEOUT_MS ?? 20000));
// Test hook: if set, skip the ASR request and use this fixed transcript.
const FAKE_TEXT = process.env.OPENCODE_VOICE_FAKE_TEXT ?? "";

type Phase = "idle" | "recording" | "transcribing";

// Recorder handle: a spawned child process whose exit we await.
type RecHandle = {
  kill: (sig?: NodeJS.Signals) => void;
  exited: Promise<number>;
};

let proc: RecHandle | null = null;
let startTs = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let wavPath = "";
let guardId: ReturnType<typeof setTimeout> | null = null;
let active = true; // false once the plugin is disposed

function elapsedSeconds(): number {
  return Math.floor((Date.now() - startTs) / 1000);
}
function fmt(s: number): string {
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function spawnHandle(cmd: string, args: string[]): RecHandle {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? -1));
    child.once("error", () => resolve(-1));
  });
  return { kill: (sig?: NodeJS.Signals) => child.kill(sig), exited };
}

/** Start recording to `file`. Returns a handle or null if no backend works. */
function startRecorder(file: string): RecHandle | null {
  const attempts: [string, string[]][] = [];
  if (AUDIO_BACKEND === "alsa" || AUDIO_BACKEND === "auto") {
    attempts.push(["ffmpeg", ["-f", "alsa", "-i", AUDIO_DEVICE, "-ar", "16000", "-ac", "1", "-y", file]]);
  }
  if (AUDIO_BACKEND === "pulse" || AUDIO_BACKEND === "auto") {
    attempts.push(["ffmpeg", ["-f", "pulse", "-i", "default", "-ar", "16000", "-ac", "1", "-y", file]]);
    // PipeWire/Pulse native recorder as a secondary pulse fallback.
    attempts.push(["parecord", ["--file-format=wav", "--rate=16000", "--channels=1", file]]);
  }
  let lastErr: unknown = null;
  for (const [cmd, args] of attempts) {
    try {
      return spawnHandle(cmd, args);
    } catch (err) {
      lastErr = err;
    }
  }
  console.error(`[voice] could not start recorder (backend=${AUDIO_BACKEND}, device=${AUDIO_DEVICE}): ${lastErr}`);
  return null;
}

/** Copy `text` to the Wayland clipboard (falling back to X11 tools). */
async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: [string, string[]][] = process.env.WAYLAND_DISPLAY
    ? [["wl-copy", ["--"]], ["xsel", ["--clipboard", "--input"]], ["xclip", ["-selection", "clipboard"]]]
    : [["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]], ["wl-copy", ["--"]]];
  for (const [cmd, args] of candidates) {
    const ok = await new Promise<boolean>((resolve) => {
      try {
        const p = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
        p.on("error", () => resolve(false));
        p.on("close", (code) => resolve(code === 0));
        p.stdin.end(text);
      } catch {
        resolve(false);
      }
    });
    if (ok) return true;
  }
  return false;
}

/** Insert `text` into the active session's composer (prompt). */
async function insertText(text: string, pluginCtx: any): Promise<void> {
  // Primary: insert at the focused editor (the composer is a focused text area).
  const editor = pluginCtx?.renderer?.currentFocusedEditor as EditorRenderable | null | undefined;
  if (editor && typeof editor.insertText === "function") {
    try {
      editor.insertText(text);
      await pluginCtx.ui.toast.show({ variant: "success", message: "Transcript inserted into prompt" });
      return;
    } catch (err: any) {
      console.error(`[voice] insertText into editor failed: ${err?.message ?? err}`);
    }
  } else {
    console.error(
      `[voice] no focused editor (renderer=${typeof pluginCtx?.renderer}, editor=${typeof editor}); falling back to clipboard`,
    );
  }
  // Fallback: clipboard so the user can paste manually.
  const copied = await copyToClipboard(text);
  await pluginCtx.ui.toast.show(
    copied
      ? { variant: "warning", message: "Copied to clipboard — paste into the prompt" }
      : { variant: "error", message: "Could not insert into prompt or copy to clipboard" },
  );
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup(pluginCtx) {
    // Ephemeral UI state (phase + seconds). Not persisted to disk.
    const [state, setState] = pluginCtx.storage.memory<{ phase: Phase; seconds: number }>("voice", {
      initial: { phase: "idle", seconds: 0 },
    });

    // Status indicator in the prompt footer area.
    const unclaim = pluginCtx.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        if (state.phase === "idle") return <text>{""}</text>;
        const tag = state.phase === "recording" ? "● REC " : "… ";
        return (
          <text fg={state.phase === "recording" ? "red" : "text.muted"}>
            {tag + fmt(state.seconds)}
          </text>
        );
      },
    });

    pluginCtx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: `${PLUGIN_ID}.toggle`,
          title: "Voice input",
          bind: "ctrl+m",
          palette: true,
          run: async () => {
            if (state.phase === "transcribing") return; // ignore while transcribing
            if (state.phase === "idle") {
              await startRecording(pluginCtx);
            } else {
              await stopAndTranscribe(pluginCtx);
            }
          },
        },
      ],
    }));

    async function startRecording(ctx: any) {
      if (proc) return;
      const name = `opencode-voice-${Date.now()}.wav`;
      wavPath = join(tmpdir(), name);
      startTs = Date.now();
      const child = startRecorder(wavPath);
      if (!child) {
        await ctx.ui.toast.show({
          variant: "error",
          message: "Voice: could not start audio recorder",
        });
        return;
      }
      proc = child;
      setState((draft) => {
        draft.phase = "recording";
        draft.seconds = 0;
      });
      timer = setInterval(() => {
        setState((draft) => {
          draft.seconds = elapsedSeconds();
        });
      }, 1000);
      guardId = setTimeout(() => {
        if (active && proc) {
          void stopAndTranscribe(pluginCtx);
        }
      }, MAX_SECONDS * 1000);
      guardId.unref?.();
      await ctx.ui.toast.show({
        variant: "info",
        message: "Voice recording started — press Ctrl+M to stop",
      });
    }

    async function stopAndTranscribe(ctx: any) {
      if (!proc) return;
      setState((draft) => {
        draft.phase = "transcribing";
      });
      clearInterval(timer);
      timer = null;
      if (guardId) {
        clearTimeout(guardId);
        guardId = null;
      }
      proc.kill("SIGINT");
      const code = await proc.exited;
      proc = null;
      const file = wavPath;
      wavPath = "";
      setState((draft) => {
        draft.phase = "idle";
        draft.seconds = 0;
      });

      if (code !== 0) {
        console.error(`[voice] recorder exited ${code}`);
      }

      let text = "";
      if (FAKE_TEXT) {
        text = FAKE_TEXT; // test hook: skip ASR, translation and cleanup entirely
      } else {
      try {
        const buf = await Bun.file(file).arrayBuffer();
        const form = new FormData();
        form.append("file", new File([buf], "voice.wav", { type: "audio/wav" }));
        form.append("response_format", "json");
        form.append("language", ASR_LANG);
        const headers: Record<string, string> = {};
        if (API_KEY) headers["Authorization"] = `Bearer ${API_KEY}`;
        const res = await fetch(`${ASR_URL}/v1/audio/transcriptions`, {
          method: "POST",
          body: form,
          headers,
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`server HTTP ${res.status}`);
        const json = (await res.json()) as { text?: string };
        text = json.text ?? "";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.ui.toast.show({ variant: "error", message: `Voice transcription failed: ${msg}` });
        try {
          await rm(file).catch(() => {});
        } catch {}
        return;
      }
      if (TRANSLATE_ENABLED && text) {
        text = await translateText(text);
      }
      if (CLEANUP_ENABLED && text) {
        text = await cleanupTranscript(text);
      }
      }

      const cleanupFiles = async () => {
        try {
          await rm(file).catch(() => {});
        } catch {}
      };

      if (!text) {
        await ctx.ui.toast.show({ variant: "info", message: "Voice: no speech detected" });
        await cleanupFiles();
        return;
      }

      await cleanupFiles();

      if (text) {
        await insertText(text, ctx);
      }
    }

    console.error("[voice] plugin setup complete");
    return () => {
      active = false;
      unclaim();
      if (timer) clearInterval(timer);
      if (guardId) clearTimeout(guardId);
      if (proc) proc.kill("SIGINT");
    };
  },
});
