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
async function translateText(text: string, s: Settings): Promise<string> {
  try {
    const res = await fetch(`${s.asrUrl}/v1/translations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}) },
      body: JSON.stringify({ input: text, source_language: s.translateSrc, target_language: s.translateTgt }),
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
async function cleanupTranscript(raw: string, s: Settings): Promise<string> {
  try {
    const res = await fetch(`${s.ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: s.cleanupModel,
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

/** User-editable settings, persisted in the OpenCode TUI storage ("voice.settings"). */
type Settings = {
  /** NeMo-Speech.cpp base URL (serves /v1/audio/transcriptions and /v1/translations). */
  asrUrl: string;
  /** Ollama base URL for the cleanup model. */
  ollamaUrl: string;
  /** ASR language code (Parakeet TDT v3 supports cs, de, en, ...). */
  asrLang: string;
  /** Translate the transcript before cleanup. */
  translate: boolean;
  translateSrc: string;
  translateTgt: string;
  /** Run the Ollama cleanup pass. */
  cleanup: boolean;
  cleanupModel: string;
};

// Env vars (OPENCODE_VOICE_*) are only used to seed the FIRST run. After that,
// what you set via "Voice input settings…" in the TUI wins and persists.
const DEFAULT_SETTINGS: Settings = {
  asrUrl: (process.env.OPENCODE_VOICE_ASR_URL as string | undefined) ?? "http://192.168.1.65:8080",
  ollamaUrl: (process.env.OPENCODE_VOICE_OLLAMA_URL as string | undefined) ?? "http://192.168.1.65:11434",
  asrLang: process.env.OPENCODE_VOICE_ASR_LANG ?? "cs",
  translate: (process.env.OPENCODE_VOICE_TRANSLATE ?? "1") !== "0",
  translateSrc: process.env.OPENCODE_VOICE_TRANSLATE_SRC ?? "cs",
  translateTgt: process.env.OPENCODE_VOICE_TRANSLATE_TGT ?? "en",
  cleanup: (process.env.OPENCODE_VOICE_CLEANUP ?? "1") !== "0",
  cleanupModel: process.env.OPENCODE_VOICE_CLEANUP_MODEL ?? "qwen2.5:7b-instruct-q4_K_M",
};

const API_KEY = process.env.OPENCODE_VOICE_ASR_KEY ?? undefined;
const MAX_SECONDS = Math.max(10, Number(process.env.OPENCODE_VOICE_MAX_SECONDS ?? 120));
// Audio capture source. Defaults to your Jabra Link 370 ALSA device.
const AUDIO_BACKEND = (process.env.OPENCODE_VOICE_AUDIO_BACKEND ?? "alsa") as "alsa" | "pulse" | "auto";
const AUDIO_DEVICE = process.env.OPENCODE_VOICE_AUDIO_DEVICE ?? "front:CARD=J370,DEV=0";
const TRANSLATE_TIMEOUT_MS = Math.max(5000, Number(process.env.OPENCODE_VOICE_TRANSLATE_TIMEOUT_MS ?? 15000));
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

    // Durable settings, persisted in the OpenCode TUI storage ("voice.settings").
    // Seeded from env vars on first run; after that, whatever you set in the TUI wins.
    const [settings, setSettings] = pluginCtx.storage.store<Settings>("voice.settings", {
      initial: { ...DEFAULT_SETTINGS },
    });
    const patchSettings = (patch: Partial<Settings>) =>
      setSettings((draft) => {
        Object.assign(draft, patch);
      });
    const onOff = (v: boolean) => (v ? "ON" : "OFF");
    const toggleTranslation = async () => {
      const next = !settings.translate;
      patchSettings({ translate: next });
      await pluginCtx.ui.toast.show({ variant: "info", message: `Translation ${onOff(next)}` });
    };

    async function promptValue(title: string, value: string, placeholder?: string): Promise<string | undefined> {
      const v = await pluginCtx.ui.dialog.prompt({ title, placeholder: placeholder ?? value, value });
      const t = v?.trim();
      return t ? t : undefined;
    }

    async function openSettings(): Promise<void> {
      for (;;) {
        const choice = await pluginCtx.ui.dialog.select({
          title: "Voice input settings",
          placeholder: "Pick a setting to change (Esc to close)",
          options: [
            { title: `NeMo server URL: ${settings.asrUrl}`, value: "asr", description: "Where /v1/audio/transcriptions and /v1/translations live" },
            { title: `ASR language: ${settings.asrLang}`, value: "asrLang", description: "Language of your dictation (e.g. cs, en, de)" },
            { title: `Translate speech to English: ${onOff(settings.translate)}`, value: "translate", description: "Translate before the cleanup pass via the NeMo NMT model" },
            { title: `Translation languages: ${settings.translateSrc} → ${settings.translateTgt}`, value: "langs", description: "Source and target language codes for the NMT model" },
            { title: `Ollama server URL: ${settings.ollamaUrl}`, value: "ollama", description: "Where /api/chat lives for the cleanup model" },
            { title: `Cleanup model: ${settings.cleanupModel}`, value: "cleanupModel", description: "Ollama model used for the cleanup pass" },
            { title: `Cleanup pass: ${onOff(settings.cleanup)}`, value: "cleanup", description: "Fix spelling/grammar/punctuation of the (translated) transcript" },
            { title: "Reset everything to defaults", value: "reset", description: "Discard all changes and restore defaults" },
          ],
        });
        if (choice === undefined) return; // Esc closes
        switch (choice) {
          case "asr": {
            const v = await promptValue("NeMo-Speech.cpp base URL", settings.asrUrl, "http://host:8080");
            if (v) await patchSettings({ asrUrl: v.replace(/\/+$/, "") });
            break;
          }
          case "ollama": {
            const v = await promptValue("Ollama base URL", settings.ollamaUrl, "http://host:11434");
            if (v) await patchSettings({ ollamaUrl: v.replace(/\/+$/, "") });
            break;
          }
          case "asrLang": {
            const v = await promptValue("ASR language code", settings.asrLang, "cs");
            if (v) await patchSettings({ asrLang: v });
            break;
          }
          case "translate": {
            await toggleTranslation();
            break;
          }
          case "langs": {
            const src = await promptValue("Source language (what you speak)", settings.translateSrc, "cs");
            if (src === undefined) break; // cancelled
            const tgt = await promptValue("Target language (model output)", settings.translateTgt, "en");
            if (tgt === undefined) break;
            await patchSettings({ translateSrc: src, translateTgt: tgt });
            break;
          }
          case "cleanupModel": {
            const v = await promptValue("Ollama cleanup model", settings.cleanupModel, "qwen2.5:7b-instruct-q4_K_M");
            if (v) await patchSettings({ cleanupModel: v });
            break;
          }
          case "cleanup": {
            const next = !settings.cleanup;
            await patchSettings({ cleanup: next });
            await pluginCtx.ui.toast.show({ variant: "info", message: `Cleanup ${onOff(next)}` });
            break;
          }
          case "reset": {
            const ok = await pluginCtx.ui.dialog.confirm({
              title: "Reset voice settings",
              message: "Discard all settings and restore defaults?",
              label: { confirm: "Reset", cancel: "Keep" },
            });
            if (ok) {
              patchSettings({ ...DEFAULT_SETTINGS });
              await pluginCtx.ui.toast.show({ variant: "info", message: "Voice settings reset to defaults" });
            }
            break;
          }
        }
      }
    }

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
        {
          id: `${PLUGIN_ID}.settings`,
          title: "Voice input settings…",
          palette: true,
          slash: { name: "voice-settings" },
          run: async () => {
            await openSettings();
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
        form.append("language", settings.asrLang);
        const headers: Record<string, string> = {};
        if (API_KEY) headers["Authorization"] = `Bearer ${API_KEY}`;
        const res = await fetch(`${settings.asrUrl}/v1/audio/transcriptions`, {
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
      if (settings.translate && text) {
        text = await translateText(text, settings);
      }
      if (settings.cleanup && text) {
        text = await cleanupTranscript(text, settings);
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
