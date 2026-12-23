import { createRequire } from "node:module";
import headless, { type IBufferLine, type IMarker } from "@xterm/headless";
import type { IPty } from "node-pty";
import { PromptProbe } from "./prompt.js";
import { keyToSequence } from "./keys.js";
import { ensurePtyExecutable } from "./pty-permissions.js";
import { Recorder, defaultCastPath, type RecordingResult } from "./recording.js";
import type { BrowserOptions, BrowserSession } from "./browser.js";

// CommonJS; interop gives us the namespace on the default export.
const { Terminal } = headless;

const nodeRequire = createRequire(import.meta.url);

/**
 * node-pty loads its native binding as it is evaluated, and on Linux that binding is missing
 * whenever npm skipped install scripts. Loading it on first use turns that into an error the
 * agent can read and act on, rather than a server that never starts.
 */
function loadPty(): typeof import("node-pty") {
  try {
    return nodeRequire("node-pty");
  } catch (err) {
    throw new Error(
      "node-pty's native binding is missing, so no terminal can be started. On Linux it is compiled during " +
        "install, which npm skips with ignore-scripts=true. Build it once with `npm rebuild node-pty " +
        `--foreground-scripts\` (needs make, g++ and python3). Original error: ${(err as Error).message}`,
    );
  }
}

export interface SessionOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

export interface WaitResult {
  ok: boolean;
  /** `prompt` is certain — the shell is reading its next line. `idle` is inferred from silence. */
  reason: "prompt" | "idle" | "pattern" | "exited" | "timeout" | "no_output";
  match?: string;
  note?: string;
}

export interface IdleOptions {
  /** Return as soon as a shell is back at its prompt, without sitting out the quiet period. */
  prompt?: boolean;
  /** Give up sooner than the timeout when nothing at all comes back. */
  noOutputMs?: number;
  /** Count silence from this call, not from the last output: the caller already saw it go quiet. */
  fromNow?: boolean;
}

const REPLAY_LIMIT = 256 * 1024;
const SCROLLBACK = 5000;
/** Quiet needed before asking whether the shell is at its prompt. */
const PROMPT_QUIET_MS = 100;
/** Most output one step hands back; the rest stays in scrollback. */
const OUTPUT_LINES = 200;
const OUTPUT_CHARS = 12_000;

/**
 * A wait pattern as a JS RegExp. Agents write PCRE/Python habits like a leading `(?i)`, which
 * JS rejects as an invalid group; lift those inline flags into real ones instead of failing.
 */
export function compilePattern(pattern: string, ignoreCase = false): RegExp {
  let src = pattern;
  const flags = new Set(ignoreCase ? ["i"] : []);
  const inline = /^\(\?([imsx]+)\)/.exec(src);
  if (inline) {
    src = src.slice(inline[0].length);
    for (const f of inline[1]) if (f !== "x") flags.add(f);
  }
  try {
    return new RegExp(src, [...flags].join(""));
  } catch (err) {
    throw new Error(`Invalid pattern ${JSON.stringify(pattern)}: ${(err as Error).message}. Patterns are JavaScript regexes.`);
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * A buffer line as text. With `attrs`, runs of reverse-video cells are wrapped in
 * `[[inv]]…[[/inv]]`: most TUIs mark the selected or focused row with an attribute and no
 * glyph, so plain text renders every row identically and the selection is invisible.
 */
function renderLine(line: IBufferLine | undefined, attrs: boolean): string {
  if (!line) return "";
  if (!attrs) return line.translateToString(true);
  let out = "";
  let inv = false;
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    // Width 0 is the trailing half of a wide character; its glyph came with the first half.
    if (!cell || cell.getWidth() === 0) continue;
    const on = cell.isInverse() !== 0;
    if (on !== inv) {
      out += on ? "[[inv]]" : "[[/inv]]";
      inv = on;
    }
    out += cell.getChars() || " ";
  }
  if (inv) out += "[[/inv]]";
  // Trailing blanks only outside a highlight — a row painted inverse to the edge is real.
  return out.replace(/ +$/, "");
}

export class Session {
  readonly id: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly startedAt = new Date();

  private proc: IPty;
  private probe: PromptProbe;
  /** Where the cursor was when the agent last sent input: its output starts here. */
  private inputMark: IMarker | undefined;
  private inputLine = 0;
  /** The start of what it typed there, to find the line again if the prompt redraws itself. */
  private inputEcho = "";
  private term: InstanceType<typeof Terminal>;
  private listeners = new Set<(chunk: string) => void>();
  private replay: string[] = [];
  private replayBytes = 0;
  private recorder: Recorder | null = null;
  /**
   * The last finalized recording. A program that exits on its own ends its own recording
   * (see onExit), so by the time stop_recording is called there is no recorder left — but
   * the .cast on disk is complete and still worth rendering. A promise, because the file is
   * still being closed for a moment after that, and whoever asks then has to wait for it.
   */
  private lastRecording: Promise<RecordingResult> | null = null;
  /** Set when the emulator refuses or fails to apply output — see flush(). */
  private emulatorError: string | null = null;

  alive = true;
  exitCode: number | null = null;
  lastDataAt = Date.now();
  /** Bumped on every chunk from the process, so a waiter can tell new output from old. */
  outputCount = 0;
  /** What the program calls its window — for a shell or an agent CLI, usually what it is doing. */
  title = "";
  /** The program in front as of the last wait, e.g. `sleep` under a shell. */
  foreground = "";
  /** Someone typed in the web view and the agent has not been told yet. */
  humanTyped = false;
  /** Value of outputCount when input was last sent — the anchor for "has it responded yet?". */
  private outputsAtLastInput = 0;

  constructor(id: string, opts: SessionOptions) {
    this.id = id;
    // A bare shell is the default: the agent then drives it like a person would.
    this.command = opts.command ?? process.env.SHELL ?? "/bin/bash";
    this.args = opts.args ?? [];
    this.cwd = opts.cwd ?? process.cwd();

    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 40;

    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    ensurePtyExecutable();
    const pty = loadPty();
    try {
      this.proc = pty.spawn(this.command, this.args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd: this.cwd,
        env: { ...process.env, TERM: "xterm-256color", ...opts.env } as Record<string, string>,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // node-pty reports every spawn failure as this one opaque message, and by far the
      // most common cause is its helper binary losing its executable bit during install.
      if (reason.includes("posix_spawnp")) {
        throw new Error(
          `Could not start "${this.command}": ${reason}. Check that "${this.command}" is installed and ` +
            `on PATH, and that "${this.cwd}" is a readable directory. If node-pty's spawn-helper is not ` +
            `executable and this install is read-only, "chmod +x" on it in node_modules/node-pty ` +
            `restores it.`,
        );
      }
      throw err;
    }

    // ptsName is missing from node-pty's typings; without it there is just no fast path.
    this.probe = new PromptProbe(this.proc.pid, (this.proc as { ptsName?: string }).ptsName);
    this.term.onTitleChange((title) => (this.title = title));

    // A real terminal answers the queries programs send it (cursor position, device
    // attributes, keyboard protocol). Without this the emulator stays mute and TUIs
    // that query on startup swallow the first keystroke waiting for a reply.
    //
    // This fires synchronously from inside the emulator's parser, so a throw here does
    // not just lose one reply: it escapes xterm's write loop, and that loop only
    // reschedules itself when its queue is empty — which it no longer is. Every later
    // chunk then queues forever, leaving a frozen screen on a session that still reports
    // alive and still accepts input. Writing to a pty that has exited is exactly the
    // throw that triggers it, and `alive` lags the real exit by one event-loop turn.
    this.term.onData((reply) => {
      if (!this.alive) return;
      try {
        this.proc.write(reply);
      } catch {
        /* the process is going away; its replies no longer matter */
      }
    });

    this.proc.onData((chunk) => {
      this.lastDataAt = Date.now();
      this.outputCount++;
      // Same reasoning: never let the emulator take the rest of the pipeline down with
      // it. Viewers and the recorder get the chunk whether or not the screen accepted it.
      try {
        this.term.write(chunk);
      } catch (err) {
        this.emulatorError = err instanceof Error ? err.message : String(err);
      }
      this.pushReplay(chunk);
      for (const l of this.listeners) l(chunk);
    });

    this.proc.onExit(({ exitCode }) => {
      this.alive = false;
      this.exitCode = exitCode;
      this.lastDataAt = Date.now();
      for (const l of this.listeners) l(`\r\n[process exited with code ${exitCode}]\r\n`);
      // A recording must be finalized even if nobody calls stop_recording — otherwise the
      // file is left open and truncated when the server goes away.
      void this.stopRecording().catch(() => {});
    });
  }

  private pushReplay(chunk: string) {
    this.replay.push(chunk);
    this.replayBytes += chunk.length;
    while (this.replayBytes > REPLAY_LIMIT && this.replay.length > 1) {
      this.replayBytes -= this.replay.shift()!.length;
    }
  }

  get cols() {
    return this.term.cols;
  }

  get rows() {
    return this.term.rows;
  }

  get alternateScreen() {
    return this.term.buffer.active.type === "alternate";
  }

  write(data: string) {
    if (!this.alive) throw new Error(`Session ${this.id} has exited`);
    this.outputsAtLastInput = this.outputCount;
    this.proc.write(data);
  }

  /** The same, from a person in the web view. The agent hears about it on its next look. */
  writeAsHuman(data: string) {
    this.write(data);
    this.humanTyped = true;
  }

  private async markInput(typed = "") {
    await this.flush();
    this.inputEcho = typed.split(/\r?\n/)[0].trim().slice(0, 30);
    this.inputMark?.dispose();
    this.inputMark = this.alternateScreen ? undefined : this.term.registerMarker(0);
    this.inputLine = this.inputMark?.line ?? 0;
  }

  /** Wait until the process has been quiet for `quietMs`, giving up after `maxMs`. */
  async settle(quietMs: number, maxMs = 3000) {
    const deadline = Date.now() + maxMs;
    while (this.alive && Date.now() - this.lastDataAt < quietMs && Date.now() < deadline) {
      await sleep(25);
    }
  }

  /**
   * Type text, waiting for the screen to be still first. A program that is redrawing —
   * a TUI painting a frame, a shell that has not printed its first prompt yet — drops or
   * misroutes keystrokes that land mid-redraw, and the loss is silent: the caller sees a
   * successful write and an unchanged screen. This does not replace waiting for the
   * program to be *ready*; that is what wait/waitPattern are for.
   */
  async type(text: string, enter = false, quietMs = 200) {
    await this.settle(quietMs);
    await this.markInput(text);
    // What a terminal does with a paste: a program that asked for bracketed paste gets several
    // lines as one block, instead of having every newline taken as a submit.
    if (/\r?\n/.test(text)) {
      text = text.replace(/\r?\n/g, "\r");
      if (this.term.modes.bracketedPasteMode) text = `\x1b[200~${text}\x1b[201~`;
    }
    if (!enter || text === "") {
      this.write(enter ? "\r" : text);
      return;
    }
    // Text and Enter in one write arrive as one chunk, which TUIs like Claude Code read as a
    // paste and turn the Enter into a newline in the input box — the prompt sits there
    // unsubmitted. Let the echo land first, then press Enter on its own.
    this.write(text);
    const before = this.outputCount;
    const deadline = Date.now() + 1000;
    while (this.alive && this.outputCount === before && Date.now() < deadline) await sleep(20);
    await this.settle(80, 1000);
    this.write("\r");
  }

  /** Press keys in order, as a person would: not all in the same instant. */
  async press(keys: string[]) {
    const app = this.term.modes.applicationCursorKeysMode;
    // Resolve every name first, so a typo in the third key does not leave two already pressed.
    const sequences = keys.map((k) => keyToSequence(k, app));
    // An interrupt is for a program that will not stop printing; do not wait for it to.
    if (!/^[\x03\x04\x1a\x1c]/.test(sequences[0] ?? "")) await this.settle(100, 1000);
    await this.markInput();
    for (const [i, seq] of sequences.entries()) {
      if (i === 0) this.write(seq);
      // Only the first key anchors the wait: a last `down` at the end of a list draws nothing.
      else if (this.alive) this.proc.write(seq);
      // ESC then `[B` in one read is alt+down. Programs tell them apart by the pause.
      if (i < sequences.length - 1) await sleep(seq === "\x1b" ? 120 : 15);
    }
  }

  resize(cols: number, rows: number) {
    if (this.alive) this.proc.resize(cols, rows);
    this.term.resize(cols, rows);
    this.recorder?.recordResize(cols, rows);
  }

  get recording() {
    return this.recorder?.castPath ?? null;
  }

  /** Start capturing output to an asciicast file. */
  startRecording(castPath?: string): string {
    if (this.recorder) {
      throw new Error(
        `Session ${this.id} is already recording to ${this.recorder.castPath}. Call stop_recording first to finish ` +
          "that one, then start the next.",
      );
    }
    this.lastRecording = null;
    this.recorder = new Recorder(
      castPath ?? defaultCastPath(this.id),
      { cols: this.cols, rows: this.rows, command: [this.command, ...this.args].join(" ") },
      (listener) => this.onData(listener),
    );
    return this.recorder.castPath;
  }

  /**
   * Finalize the recording, or hand back the one that already finalized itself when the
   * process exited. Returns null only if this session never started a recording.
   */
  async stopRecording(): Promise<RecordingResult | null> {
    const recorder = this.recorder;
    if (!recorder) return this.lastRecording;
    this.recorder = null;
    return (this.lastRecording = recorder.stop());
  }

  onData(listener: (chunk: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onResize(listener: (size: { cols: number; rows: number }) => void) {
    const sub = this.term.onResize(listener);
    return () => sub.dispose();
  }

  /** Output history for a newly attached viewer. */
  replayBuffer() {
    return this.replay.join("");
  }

  /**
   * Wait for the emulator to finish applying queued writes before reading the screen.
   *
   * Bounded, because the queue can wedge: if anything throws inside xterm's parser its
   * write loop unwinds without rescheduling, and no later write restarts it. Waiting
   * forever would hang read_screen — an agent's only observation channel — so instead we
   * time out and say so. Returns false when output is stuck behind a dead queue, which
   * means the screen below it is stale.
   */
  private flush(timeoutMs = 2000): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.emulatorError =
          "the terminal emulator stopped applying output; the screen is frozen at the last " +
          "state it accepted. Kill this session and create a new one.";
        resolve(false);
      }, timeoutMs);
      this.term.write("", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * Why the screen cannot be trusted right now, or null when it can. Callers surface this
   * alongside the text rather than letting a frozen screen read as a real one.
   */
  get staleReason(): string | null {
    return this.emulatorError;
  }

  /** The visible screen as plain text, trailing blank lines trimmed. */
  async screen(tail?: number, attrs = false): Promise<string> {
    await this.flush();
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < this.term.rows; y++) {
      lines.push(renderLine(buf.getLine(buf.viewportY + y), attrs));
    }
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    return (tail ? lines.slice(-tail) : lines).join("\n");
  }

  /** The last `count` logical lines of scrollback + screen, unwrapping soft-wrapped rows. */
  async scrollback(count: number, attrs = false): Promise<string> {
    await this.flush();
    return this.logicalLines(0, attrs).slice(-count).join("\n");
  }

  private logicalLines(from: number, attrs = false): string[] {
    const buf = this.term.buffer.active;
    const logical: string[] = [];
    for (let y = from; y < buf.length; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const text = renderLine(line, attrs);
      if (line.isWrapped && logical.length) logical[logical.length - 1] += text;
      else logical.push(text);
    }
    while (logical.length && logical[logical.length - 1].trim() === "") logical.pop();
    return logical;
  }

  /**
   * Everything printed since the agent's last input, including what scrolled past the top of
   * the screen — or null when that cannot be told apart from the rest of the screen, because
   * the program moved the cursor back above it (`clear`, a redraw) or took the screen over.
   */
  async outputSinceInput(): Promise<string | null> {
    await this.flush();
    const buf = this.term.buffer.active;
    if (!this.inputMark || this.alternateScreen) return null;
    const cursor = buf.baseY + buf.cursorY;
    let from = this.inputMark.line;
    if (this.inputMark.isDisposed) {
      // Erasing a line drops its marker, and a prompt that redraws itself does that. The line
      // number still holds, until the scrollback is full and lines start falling off the top.
      if (buf.length >= SCROLLBACK + this.rows) return null;
      from = this.inputLine;
    }
    if (this.inputEcho) {
      // Some prompts shrink once the line is submitted, which moves it up a row or two.
      const top = Math.min(from, cursor);
      const found = [0, 1, 2, 3, 4].find((up) => buf.getLine(top - up)?.translateToString(true).includes(this.inputEcho));
      if (found === undefined) return null;
      from = top - found;
    }
    if (from > cursor) return null;
    while (from > 0 && buf.getLine(from)?.isWrapped) from--;
    const lines = this.logicalLines(from);
    let out = lines.slice(-OUTPUT_LINES).join("\n");
    if (out.length > OUTPUT_CHARS) out = out.slice(-OUTPUT_CHARS);
    if (lines.length <= OUTPUT_LINES && out.length < OUTPUT_CHARS) return out;
    return `[… ${lines.length} lines in all, showing the end — read_screen with scrollback: ${lines.length} for the rest]\n${out}`;
  }

  /** Ask the tty whether the shell is reading its next line, and note what is in front. */
  private async atPrompt() {
    if (this.alternateScreen) {
      this.foreground = this.proc.process;
      return false;
    }
    await this.flush();
    const buf = this.term.buffer.active;
    const line = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true, 0, buf.cursorX) ?? "";
    const { foreground, ready } = await this.probe.check(this.proc.process, line);
    this.foreground = foreground;
    return ready;
  }

  /**
   * Resolve once the process has responded and then gone quiet for `idleMs`.
   *
   * "Responded" is measured from the last input rather than from this call, which
   * matters because the two arrive as separate tool calls: a quick program often
   * answers before the wait even starts. Anchoring on the call would then block
   * for the full timeout, and anchoring on nothing at all would return a screen
   * still showing the state from before the keystroke.
   */
  async waitIdle(idleMs: number, timeoutMs: number, opts: IdleOptions = {}): Promise<WaitResult> {
    const start = Date.now();
    const deadline = start + timeoutMs;
    const silentDeadline = Math.min(deadline, start + (opts.noOutputMs ?? timeoutMs));
    let burst = -1;
    let asked = 0;
    this.foreground = "";
    while (true) {
      if (!this.alive) return { ok: true, reason: "exited" };
      const responded = this.outputCount > this.outputsAtLastInput;
      const quiet = Date.now() - this.lastDataAt;
      const idle = responded && (opts.fromNow ? Math.min(quiet, Date.now() - start) : quiet) >= idleMs;
      if (burst !== this.outputCount) {
        burst = this.outputCount;
        asked = 0;
      }
      // Ask at 100ms, 400ms and 1.6s of quiet rather than on every tick: the answer only
      // changes when a command ends, and a command ending prints a prompt. Ask once more before
      // settling for silence, so that the caller hears what is still running.
      if (opts.prompt && responded && (idle || (asked < 3 && quiet >= PROMPT_QUIET_MS << (2 * asked)))) {
        asked++;
        const ready = await this.atPrompt();
        if (burst !== this.outputCount) continue;
        if (ready) return { ok: true, reason: "prompt" };
      }
      if (idle) return { ok: true, reason: "idle" };
      if (Date.now() >= (responded ? deadline : silentDeadline)) {
        return responded
          ? { ok: false, reason: "timeout", note: "Still producing output — read the screen or wait again." }
          : {
              ok: false,
              reason: "no_output",
              note: "Nothing has come back since your last input. Either the program is busy and silent, or the input did not register.",
            };
      }
      await sleep(25);
    }
  }

  /** Resolve once `pattern` matches the visible screen. */
  async waitPattern(pattern: string, timeoutMs: number, ignoreCase = false): Promise<WaitResult> {
    const re = compilePattern(pattern, ignoreCase);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const m = re.exec(await this.screen());
      if (m) return { ok: true, reason: "pattern", match: m[0] };
      if (!this.alive) return { ok: false, reason: "exited" };
      if (Date.now() >= deadline) return { ok: false, reason: "timeout" };
      await sleep(100);
    }
  }

  async kill() {
    if (!this.alive) {
      await this.stopRecording();
      return;
    }
    this.proc.kill();
    for (let i = 0; i < 20 && this.alive; i++) await sleep(100);
    if (this.alive) this.proc.kill("SIGKILL");
    await this.stopRecording();
  }

  info() {
    return {
      id: this.id,
      kind: "terminal" as const,
      command: [this.command, ...this.args].join(" "),
      title: this.title,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      alive: this.alive,
      busy: this.alive && Date.now() - this.lastDataAt < 1500,
      exitCode: this.exitCode,
      screen: this.alternateScreen ? "alternate" : "normal",
      startedAt: this.startedAt.toISOString(),
      recording: this.recording,
      ...(this.emulatorError ? { stale: this.emulatorError } : {}),
    };
  }
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  private browsers = new Map<string, BrowserSession>();
  private counter = 0;
  private browserCounter = 0;

  create(opts: SessionOptions = {}): Session {
    const id = `term-${++this.counter}`;
    const session = new Session(id, opts);
    this.sessions.set(id, session);
    return session;
  }

  isBrowser(id: string) {
    return this.browsers.has(id);
  }

  async createBrowser(opts: BrowserOptions = {}): Promise<BrowserSession> {
    // Chrome's own error for a locked profile reads as a crash; say who holds it.
    const holder = opts.profile && [...this.browsers.values()].find((b) => b.alive && b.profile === opts.profile);
    if (holder) {
      throw new Error(`Profile "${opts.profile}" is already open in ${holder.id} — keep using that session, or kill_session it first.`);
    }
    const id = `web-${++this.browserCounter}`;
    const { BrowserSession } = await import("./browser.js");
    const session = await BrowserSession.launch(id, opts);
    this.browsers.set(id, session);
    return session;
  }

  private missing(id: string): Error {
    const known = [...this.sessions.keys(), ...this.browsers.keys()].join(", ") || "none";
    return new Error(`No session "${id}". Existing sessions: ${known}`);
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) {
      // A browser id here is a tool being pointed at the wrong kind of session, which is
      // worth saying out loud rather than reporting as a session that does not exist.
      if (this.browsers.has(id)) throw new Error(`"${id}" is a browser session — use the browser_* tools for it.`);
      throw this.missing(id);
    }
    return s;
  }

  getBrowser(id: string): BrowserSession {
    const s = this.browsers.get(id);
    if (!s) {
      if (this.sessions.has(id)) throw new Error(`"${id}" is a terminal session — the browser_* tools do not apply to it.`);
      throw this.missing(id);
    }
    return s;
  }

  /** Either kind, for the tools that treat them the same: recording, listing, killing. */
  any(id: string): Session | BrowserSession {
    const s = this.sessions.get(id) ?? this.browsers.get(id);
    if (!s) throw this.missing(id);
    return s;
  }

  list(): Array<Session | BrowserSession> {
    return [...this.sessions.values(), ...this.browsers.values()];
  }

  async remove(id: string) {
    const s = this.any(id);
    await s.kill();
    this.sessions.delete(id);
    this.browsers.delete(id);
  }

  async killAll() {
    await Promise.all(this.list().map((s) => s.kill()));
    this.sessions.clear();
    this.browsers.clear();
  }
}
