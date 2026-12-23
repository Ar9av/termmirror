import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod";
import { concatVideos, exportRecording, exportVideo } from "./recording.js";
import type { Session, SessionManager, WaitResult } from "./session.js";
import type { BrowserSession } from "./browser.js";
import { startWebUI, type WebUI } from "./web.js";

/** Quiet that means "done" after something was submitted: agent CLIs pause this long mid-thought. */
const DEFAULT_IDLE_MS = 2000;
/** The same after a keystroke that only edits or navigates, which a program answers at once. */
const EDIT_IDLE_MS = 400;
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Longest a single wait may block. MCP clients give up on a tool call after about two minutes
 * (Claude Code backgrounds it at 120s), and a wait that outlives the call returns into the
 * void. Better to come back just short of that and let the agent wait again.
 */
const MAX_WAIT_MS = 110_000;

const clampWait = (timeout: number | undefined) => Math.min(timeout ?? DEFAULT_TIMEOUT_MS, MAX_WAIT_MS);

// Read rather than duplicated, so the version a client sees cannot drift from the package.
const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

/** What a wait concluded, in words that say what to do next. */
function describe(s: Session, r: WaitResult, waitedMs: number): string {
  // Under a shell, whatever is in front when the prompt is not back has yet to finish. A program
  // started directly is always in front, so there it says nothing.
  const running = SHELL.test(path.basename(s.command)) && !s.foreground.includes(" (") ? s.foreground : "";
  switch (r.reason) {
    case "prompt":
      return "ready at the prompt";
    case "idle":
      if (!running) return "idle";
      if (s.alternateScreen) return `idle in ${running}`;
      return `quiet, but ${running} has not finished — it is working or waiting for input. To keep waiting, call wait`;
    case "pattern":
      return `matched ${JSON.stringify(r.match)}`;
    case "timeout":
      return `not finished after ${Math.round(waitedMs / 1000)}s${running && `, ${running} is running`} — call wait to keep waiting`;
    case "no_output":
      return "nothing came back — the program is busy and silent, or ignored that input";
    case "exited":
      return "";
  }
}

function screenHeader(s: Session, state = "") {
  const notes = [
    s.alive ? state : `exited with code ${s.exitCode}`,
    s.alive && s.alternateScreen && "full-screen app",
    s.recording && "recording",
  ].filter(Boolean);
  let header = `[${s.id}${notes.length ? `: ${notes.join("; ")}` : ""}]`;
  // A frozen screen otherwise reads as a real one: everything still says alive, and
  // the agent keeps acting on a snapshot that stopped updating. Say it out loud.
  if (s.staleReason) header += `\n[${s.id}: STALE — ${s.staleReason}]`;
  if (s.humanTyped) {
    s.humanTyped = false;
    header += `\n[${s.id}: a person typed in this session since you last looked]`;
  }
  return header;
}

/**
 * A finished wait as the agent sees it. Back at a shell prompt, the answer is what the command
 * printed, whole, however far it scrolled. Anywhere else the program may have redrawn any part
 * of the screen, so the answer is the screen.
 */
async function report(s: Session, r: WaitResult, state: string, tail?: number) {
  const output = r.reason === "prompt" && !tail ? await s.outputSinceInput() : null;
  const body = output ?? (await s.screen(tail));
  return text(`${screenHeader(s, state)}\n${body}`);
}

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

const SHELL = /^(?:ba|z|fi|da|k)?sh$/;
const READ_ONLY = { readOnlyHint: true };

export function createServer(manager: SessionManager, opts: { port?: number; noWeb?: boolean } = {}) {
  const server = new McpServer(
    { name: "termmirror", version },
    {
      instructions:
        "Real interactive terminals and browsers that stay open between calls. Use them for anything that " +
        "prompts, redraws or keeps running: REPLs, ssh, installers, vim, dev servers, another agent's CLI. " +
        "Every call that acts also waits and returns the result, so one call is one step: create_session, then " +
        "send_input or send_keys, reading what each returns. If it says not finished, call wait. " +
        "Browsers work the same way: browser_open, then browser_act on the [ref=eN] in the page it returns. " +
        "A person can watch and type into any session at its watch URL; give it to them when they need to " +
        "enter a password or want to see. start_recording and stop_recording make a GIF or mp4 of a session.",
    },
  );

  // The viewer only exists once there is something to view.
  let web: WebUI | null = null;
  let webError: string | null = null;
  async function ensureWeb() {
    if (web || opts.noWeb) return web;
    try {
      web = await startWebUI(manager, opts.port);
    } catch (err) {
      webError = `web UI unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    return web;
  }

  const watchLine = (id: string) => (web ? `watch: ${web.sessionUrl(id)}` : (webError ?? "watch: disabled"));

  const timeoutArg = z.number().int().min(100).optional().describe(`Max ms to wait (default ${DEFAULT_TIMEOUT_MS}, cap ${MAX_WAIT_MS}).`);
  const waitArg = z.boolean().optional().describe("false returns at once, without the result.");

  server.registerTool(
    "create_session",
    {
      title: "Create terminal session",
      description:
        "Start a terminal that stays open and return its id, first screen and a URL where a person can watch. " +
        "Runs your login shell, or `command` directly.",
      inputSchema: {
        command: z.string().optional().describe('Program to run, e.g. "claude" or "python3". Default $SHELL.'),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
        cols: z.number().int().min(20).max(500).optional().describe("Default 120."),
        rows: z.number().int().min(5).max(200).optional().describe("Default 40."),
        wait: waitArg,
      },
    },
    async ({ command, args, cwd, cols, rows, wait }) => {
      const s = manager.create({ command, args, cwd, cols, rows });
      await ensureWeb();
      if (wait === false) return text(`[${s.id}]\n${watchLine(s.id)}`);
      const ms = 10_000;
      const r = await s.waitIdle(DEFAULT_IDLE_MS, ms, { prompt: true, noOutputMs: 3000 });
      const state = r.reason === "no_output" ? "started, nothing printed yet" : describe(s, r, ms);
      return text(`${screenHeader(s, state)}\n${watchLine(s.id)}\n${await s.screen()}`);
    },
  );

  server.registerTool(
    "send_input",
    {
      title: "Type into a session",
      description:
        "Type text, wait for the program to finish responding, and return the result: at a shell prompt, " +
        "everything the command printed; in any other program, the screen. Set `enter` to submit. " +
        "Several lines are pasted as one block where the program supports it.",
      inputSchema: {
        session: z.string(),
        text: z.string(),
        enter: z.boolean().optional().describe("Press Enter after the text (default false)."),
        timeout: timeoutArg,
        wait: waitArg,
      },
    },
    async ({ session, text: input, enter, timeout, wait }) => {
      const s = manager.get(session);
      await s.type(input, !!enter);
      if (wait === false) return text(`[${s.id}: sent]`);
      return respond(s, !!enter || /\n/.test(input), clampWait(timeout));
    },
  );

  /** The wait after input. Only a submit can start real work; an edit is answered at once or not at all. */
  async function respond(s: Session, submitted: boolean, ms: number) {
    const r = await s.waitIdle(submitted ? DEFAULT_IDLE_MS : EDIT_IDLE_MS, ms, {
      prompt: true,
      noOutputMs: submitted ? ms : 1000,
    });
    return report(s, r, describe(s, r, ms));
  }

  server.registerTool(
    "send_keys",
    {
      title: "Press keys",
      description:
        "Press keys in order, then wait and return the screen, as send_input does. Names: enter, tab, escape, " +
        "space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1-f12, shift+tab, " +
        "ctrl+X, alt+X, ctrl/alt/shift with an arrow, or any single character.",
      inputSchema: {
        session: z.string(),
        keys: z.array(z.string()).min(1).describe('e.g. ["down", "down", "enter"]'),
        timeout: timeoutArg,
        wait: waitArg,
      },
    },
    async ({ session, keys, timeout, wait }) => {
      const s = manager.get(session);
      await s.press(keys);
      if (wait === false) return text(`[${s.id}: sent]`);
      return respond(s, keys.some((k) => /^(enter|return)$/i.test(k.trim())), clampWait(timeout));
    },
  );

  server.registerTool(
    "read_screen",
    {
      title: "Read the screen",
      description: "Return what is on the screen now, without waiting. For a browser session, the page.",
      annotations: READ_ONLY,
      inputSchema: {
        session: z.string(),
        tail: z.number().int().min(1).optional().describe("Only the last N rows."),
        scrollback: z.number().int().min(1).optional().describe("Last N lines including what scrolled off."),
        attrs: z
          .boolean()
          .optional()
          .describe("Mark highlighted text as [[inv]]…[[/inv]]. Use it when a menu shows its selected row only by highlight."),
      },
    },
    async ({ session, tail, scrollback, attrs }) => {
      // Pointed at a browser, the equivalent of the screen is the page.
      if (manager.isBrowser(session)) return text(await manager.getBrowser(session).snapshot());
      const s = manager.get(session);
      const body = scrollback ? await s.scrollback(scrollback, attrs) : await s.screen(tail, attrs);
      return text(`${screenHeader(s)}\n${body}`);
    },
  );

  server.registerTool(
    "wait",
    {
      title: "Wait for the session",
      description:
        "Keep waiting, then return the result like send_input. Use it when a call came back not finished, or " +
        "with `pattern` to wait for known text, such as a dev server's \"listening on\". A pattern is matched " +
        "against the whole screen, your own typed text included, so match what the program prints.",
      annotations: READ_ONLY,
      inputSchema: {
        session: z.string(),
        pattern: z.string().optional().describe("JavaScript regex."),
        ignore_case: z.boolean().optional(),
        idle_ms: z.number().int().min(100).optional().describe(`Silence that counts as finished (default ${DEFAULT_IDLE_MS}). Raise it to sit out a silent command; a shell prompt still returns at once.`),
        timeout: timeoutArg,
        tail: z.number().int().min(1).optional().describe("Only the last N rows of the screen."),
      },
    },
    async ({ session, pattern, ignore_case, idle_ms, timeout, tail }) => {
      const s = manager.get(session);
      const ms = clampWait(timeout);
      if (pattern) {
        const r = await s.waitPattern(pattern, ms, ignore_case);
        const state = r.reason === "timeout" ? `no match for ${JSON.stringify(pattern)} after ${Math.round(ms / 1000)}s` : describe(s, r, ms);
        return report(s, r, state, tail);
      }
      const r = await s.waitIdle(idle_ms ?? DEFAULT_IDLE_MS, ms, { prompt: true, fromNow: true });
      return report(s, r, describe(s, r, ms), tail);
    },
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description: "Every open or exited session, with its watch URL.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    async () => {
      const all = manager.list().map((s) => s.info());
      if (!all.length) return text("No sessions. Start one with create_session or browser_open.");
      await ensureWeb();
      return text(
        all
          .map((i) => {
            const state = i.alive ? (i.busy ? "busy" : "idle") : i.kind === "terminal" ? `exited with code ${i.exitCode}` : "closed";
            const where = i.kind === "terminal" ? ` in ${i.cwd}` : "";
            return `[${i.id}: ${state}${i.recording ? "; recording" : ""}] ${i.command}${where}\n${watchLine(i.id)}`;
          })
          .join("\n"),
      );
    },
  );

  server.registerTool(
    "resize",
    {
      title: "Resize a session",
      description: "Change the terminal's size. Widen it when output wraps badly.",
      inputSchema: {
        session: z.string(),
        cols: z.number().int().min(20).max(500),
        rows: z.number().int().min(5).max(200),
      },
    },
    async ({ session, cols, rows }) => {
      manager.get(session).resize(cols, rows);
      return text(`[${session}: ${cols}x${rows}]`);
    },
  );

  server.registerTool(
    "start_recording",
    {
      title: "Start recording a session",
      description:
        "Capture a terminal or browser session in the background until stop_recording. Keep driving it as usual.",
      inputSchema: {
        session: z.string(),
        path: z
          .string()
          .optional()
          .describe("Raw recording: .cast for a terminal, .webm for a browser. Default ~/.termmirror/recordings/."),
      },
    },
    async ({ session, path: castPath }) => {
      const s = manager.any(session);
      // A browser's start is async and throws if the screencast could not open.
      const file = await s.startRecording(castPath);
      return text({ recording: true, [s.info().kind === "browser" ? "videoPath" : "castPath"]: file });
    },
  );

  server.registerTool(
    "stop_recording",
    {
      title: "Stop recording and export",
      description:
        "Finish a recording and render it. gif and mp4 need `agg` (terminals) and ffmpeg (mp4, browsers); if one " +
        "is missing you still get the raw file and how to install it.",
      inputSchema: {
        session: z.string(),
        format: z.enum(["gif", "mp4", "cast"]).optional().describe("Default gif. cast is the raw recording."),
        output: z.string().optional().describe("Rendered file. Default beside the raw one."),
        idle_time_limit: z
          .number()
          .positive()
          .nullable()
          .optional()
          .describe("Shorten pauses to this many seconds (default 2, null keeps them). Terminal only."),
        speed: z.number().positive().optional().describe("Playback speed, e.g. 1.5."),
        select: z
          .string()
          .optional()
          .describe('Seconds to keep: "40:", ":90" or "40:90". Cuts busy stretches idle_time_limit cannot. Terminal only.'),
      },
    },
    async ({ session, format, output, idle_time_limit, speed, select }) => {
      const s = manager.any(session);
      if (s.info().kind === "browser") {
        const done = await (s as BrowserSession).stopRecording();
        if (!done) throw new Error(`Session ${session} is not recording. Call start_recording first.`);
        const fmt = format ?? "gif";
        const skipped = [idle_time_limit !== undefined && "idle_time_limit", select && "select"].filter(Boolean);
        const note = skipped.length ? { note: `${skipped.join(" and ")} only applies to terminal recordings — ignored.` } : {};
        if (fmt === "cast") {
          return text({
            ...done,
            output: done.videoPath,
            note: "a browser records to video, not an asciicast — this is the raw .webm.",
          });
        }
        try {
          // Following the page across tabs splits the recording into one file per tab; they
          // have to be one video again before anything is rendered from them.
          const source = await concatVideos(done.segments);
          return text({ ...done, ...note, output: await exportVideo(source, fmt, output, { speed }) });
        } catch (err) {
          // The .webm plays on its own, so a missing ffmpeg is a note rather than a failure.
          return text({ ...done, output: done.videoPath, note: err instanceof Error ? err.message : String(err) });
        }
      }

      const result = await (s as Session).stopRecording();
      if (!result) throw new Error(`Session ${session} is not recording. Call start_recording first.`);

      const fmt = format ?? "gif";
      if (fmt === "cast") return text({ ...result, output: result.castPath });
      try {
        const rendered = await exportRecording(result.castPath, fmt, output, {
          idleTimeLimit: idle_time_limit,
          speed,
          select,
        });
        return text({ ...result, output: rendered });
      } catch (err) {
        // The cast is a complete recording on its own, so a missing renderer is a note, not a failure.
        return text({ ...result, note: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  server.registerTool(
    "browser_open",
    {
      title: "Open a browser session",
      description:
        "Open a Chrome window and return its id, the page and a URL where a person can watch and click along.",
      inputSchema: {
        url: z.string().optional(),
        headless: z.boolean().optional().describe("No visible window (default false)."),
        width: z.number().int().min(320).max(3840).optional().describe("Default 1280."),
        height: z.number().int().min(240).max(2160).optional().describe("Default 800."),
        profile: z.string().optional().describe("Named profile that keeps logins between sessions. One session at a time."),
      },
    },
    async ({ url, headless, width, height, profile }) => {
      const b = await manager.createBrowser({ url, headless, width, height, profile });
      await ensureWeb();
      return text(`${watchLine(b.id)}\n${url ? await b.snapshot() : `[${b.id}] blank page — browser_navigate loads one`}`);
    },
  );

  server.registerTool(
    "browser_navigate",
    {
      title: "Go to a URL",
      description: "Load a URL and return the page.",
      inputSchema: { session: z.string(), url: z.string() },
    },
    async ({ session, url }) => {
      const b = manager.getBrowser(session);
      await b.navigate(url);
      return text(await b.snapshot());
    },
  );

  server.registerTool(
    "browser_snapshot",
    {
      title: "Read the page",
      description:
        "Return the page as an accessibility tree, where [ref=eN] is what browser_act targets. Cut at about 4k " +
        "tokens unless `full`.",
      annotations: READ_ONLY,
      inputSchema: {
        session: z.string(),
        depth: z.number().int().min(1).optional().describe("Limit tree depth, to see all of a big page in less detail."),
        full: z.boolean().optional(),
        screenshot: z.boolean().optional().describe("Add a JPEG, for questions about layout."),
      },
    },
    async ({ session, depth, full, screenshot }) => {
      const b = manager.getBrowser(session);
      const tree = await b.snapshot(depth, full);
      if (!screenshot) return text(tree);
      return {
        content: [
          { type: "text" as const, text: tree },
          { type: "image" as const, data: await b.screenshot(), mimeType: "image/jpeg" },
        ],
      };
    },
  );

  // Built afresh each time: a schema object used twice is emitted as a $ref, which some clients reject.
  const actionArgs = () => ({
    kind: z.enum(["click", "type", "press", "hover", "select", "scroll", "upload"]),
    target: z.string().optional().describe('Ref like "e12" from the latest page, or a CSS selector.'),
    text: z.string().optional().describe("Text to type, or option to select."),
    key: z.string().optional().describe('For press: "Enter", "Escape", "Control+a".'),
    amount: z.number().optional().describe("Pixels to scroll; negative is up."),
    enter: z.boolean().optional().describe("Press Enter after typing."),
    files: z.array(z.string()).min(1).optional().describe("Local paths to upload."),
  });

  server.registerTool(
    "browser_act",
    {
      title: "Act on the page",
      description:
        "Do something to the page and return the page it produced. Fill a whole form in one call by listing the " +
        "remaining actions in `then`. Refs go stale when the page changes, so use the ones you were just given.",
      inputSchema: {
        session: z.string(),
        ...actionArgs(),
        then: z
          .array(z.object({ ...actionArgs(), target: z.string().optional(), text: z.string().optional() }))
          .optional()
          .describe("More actions, run in order. Stops at the first that fails."),
        dialog: z
          .enum(["accept", "dismiss"])
          .optional()
          .describe("How to answer an alert, confirm or prompt this raises. Must be set beforehand (default dismiss)."),
        dialog_text: z.string().optional().describe("Answer for a prompt()."),
        settle_ms: z.number().int().min(0).optional().describe("Pause before reading the page (default 250)."),
      },
    },
    async ({ session, then = [], dialog, dialog_text, settle_ms, ...first }) => {
      const b = manager.getBrowser(session);
      const actions = [first, ...then];
      for (const [i, a] of actions.entries()) {
        try {
          await b.act({ ...a, dialog, dialogText: dialog_text });
        } catch (err) {
          // Almost every failed action is answered by looking at the page as it is now, so hand
          // that back with the error instead of making the agent spend a call asking for it.
          const page = await b.snapshot().catch(() => "");
          const step = actions.length > 1 ? `action ${i + 1} of ${actions.length} (${a.kind}) failed, the ${i} before it ran: ` : "";
          return { isError: true, ...text(`${step}${err instanceof Error ? err.message : String(err)}\n\n${page}`) };
        }
      }
      // A click that starts a navigation or a transition leaves the tree mid-change; a short
      // pause makes the snapshot describe the page the action produced.
      await new Promise((r) => setTimeout(r, settle_ms ?? 250));
      return text(await b.snapshot());
    },
  );

  server.registerTool(
    "browser_tabs",
    {
      title: "List or switch tabs",
      description: "List, select, open or close tabs. A click that opens a tab already switches to it.",
      inputSchema: {
        session: z.string(),
        action: z.enum(["list", "select", "new", "close"]).optional().describe("Default list."),
        index: z.number().int().min(0).optional().describe("Tab to select or close."),
        url: z.string().optional().describe("For new."),
      },
    },
    async ({ session, action, index, url }) => {
      const b = manager.getBrowser(session);
      const which = action ?? "list";
      if (which === "list") return text({ tabs: await b.tabList() });

      if (which === "new") {
        await b.newTab(url);
        return text(await b.snapshot());
      }
      if (index === undefined) throw new Error(`action '${which}' requires \`index\` — call action 'list' to see them.`);
      if (which === "close") {
        await b.closeTab(index);
        return text({ closed: index, tabs: await b.tabList() });
      }
      await b.selectTab(index);
      return text(await b.snapshot());
    },
  );

  server.registerTool(
    "browser_wait",
    {
      title: "Wait for the page",
      description:
        "Wait for network activity to stop, or for `pattern` to appear in the page's text, and return the page. " +
        "Only needed when something is slow.",
      annotations: READ_ONLY,
      inputSchema: {
        session: z.string(),
        pattern: z.string().optional().describe("JavaScript regex."),
        ignore_case: z.boolean().optional(),
        timeout: timeoutArg,
      },
    },
    async ({ session, pattern, ignore_case, timeout }) => {
      const b = manager.getBrowser(session);
      const ms = clampWait(timeout);
      const r = pattern ? await b.waitPattern(pattern, ms, ignore_case) : await b.waitIdle(ms);
      const state =
        r.reason === "pattern" ? "matched" : r.reason === "idle" ? "loaded" : (r.note ?? `no match after ${Math.round(ms / 1000)}s`);
      return text(`[${session}: ${state}]\n${await b.snapshot()}`);
    },
  );

  server.registerTool(
    "kill_session",
    {
      title: "Kill a session",
      description: "End a session and its program. Do this when you are done with it.",
      inputSchema: { session: z.string() },
    },
    async ({ session }) => {
      await manager.remove(session);
      return text(`[${session}: closed]`);
    },
  );

  return {
    server,
    async close() {
      await manager.killAll();
      await web?.close();
    },
  };
}
