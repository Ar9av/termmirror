import { execFile } from "node:child_process";
import path from "node:path";

/** Programs whose line editor puts the tty in raw mode to read a line, and takes it back out to run it. */
const SHELL = /^-?(?:bash|zsh|fish)$/;
const PYTHON = /^python[\d.]*$/i;
/** Python code can go raw for its own reasons, so there the prompt has to be on screen too. */
const PYTHON_PROMPT = /^(?:>>>|\.\.\.|\(Pdb\+*\)) /;
/** A shell run inside a wrapper's pty, as Kiro and Amazon Q do: "zsh (kiro-cli-term)". */
const WRAPPED_SHELL = /^-?(?:bash|zsh|fish) \(/;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 1000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
}

const rows = (out: string) => out.split("\n").map((l) => l.trim().split(/\s+/));

/**
 * Raw, and not echoing: a line editor draws what is typed itself. Raw with echo still on is a
 * prompt painted ahead of time — powerlevel10k's instant prompt — over a shell still loading.
 */
async function isReadingLine(tty: string) {
  const modes = await run("stty", [process.platform === "darwin" ? "-f" : "-F", tty, "-a"]);
  return /-icanon\b/.test(modes) && /-echo\b/.test(modes);
}

/** The program in the foreground of a tty, which is the leader of its foreground process group. */
async function foregroundOf(tty: string) {
  const leader = rows(await run("ps", ["-t", tty.replace("/dev/", ""), "-o", "pid=,tpgid=,comm="])).find(([pid, fg]) => pid && pid === fg);
  return path.basename(leader?.slice(2).join(" ") ?? "");
}

/**
 * Whether the program in front is sitting at its prompt, reading a line.
 *
 * Silence alone cannot say: `sleep 60` is as quiet as a finished command, so the only safe
 * answer is to wait a long time. But a shell switches its tty to raw mode while it reads a
 * line and back to cooked while a command runs, and the kernel will tell us which — that is
 * exact, and costs a few milliseconds instead of a couple of seconds. Everything else (vim, a
 * TUI, ssh) is raw all the time, so for those this says no and the caller falls back to silence.
 */
export class PromptProbe {
  /** The pty a wrapper runs the real shell on, once found. */
  private innerTty: string | null = null;

  constructor(
    private pid: number,
    private tty: string | undefined,
  ) {}

  async check(outerProcess: string, cursorLine: string): Promise<{ foreground: string; ready: boolean }> {
    let foreground = path.basename(outerProcess);
    if (!this.tty) return { foreground, ready: false };
    try {
      if (!this.innerTty && WRAPPED_SHELL.test(foreground)) {
        const child = rows(await run("ps", ["-axo", "ppid=,tty=,comm="])).find(([ppid]) => ppid === String(this.pid));
        if (child && !child[1].startsWith("?")) this.innerTty = `/dev/${child[1]}`;
      }
      if (this.innerTty) foreground = await foregroundOf(this.innerTty);
      const reads = SHELL.test(foreground) || (PYTHON.test(foreground) && PYTHON_PROMPT.test(cursorLine));
      return { foreground, ready: reads && (await isReadingLine(this.innerTty ?? this.tty)) };
    } catch {
      return { foreground, ready: false };
    }
  }
}
