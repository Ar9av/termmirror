import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function textOf(res: any): string {
  return res.content.map((c: any) => c.text).join("\n");
}

test("exits when the client disconnects instead of orphaning sessions", async () => {
  const child = spawn(process.execPath, ["dist/src/index.js"], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, TERMINAL_UI_PORT: "0" },
  });

  // Open a session so the pty and the web server are both holding the loop open.
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "create_session", arguments: { command: "/bin/bash", args: ["--norc", "--noprofile"] } },
  };
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }) + "\n",
  );
  await new Promise((r) => child.stdout.once("data", r));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify(request) + "\n");
  await new Promise((r) => child.stdout.once("data", r));

  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  child.stdin.end();

  const outcome = await Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), 5000))]);
  assert.notEqual(outcome, "still running", "server must exit when stdin closes");
});

test("drives a session end to end over the MCP protocol", async () => {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/src/index.js"],
      env: { ...process.env, TERMINAL_UI_PORT: "0" } as Record<string, string>,
    }),
  );

  const listed = (await client.listTools()).tools;
  assert.doesNotMatch(JSON.stringify(listed), /\$ref/, "some clients reject a schema with references");
  const tools = listed.map((t) => t.name).sort();
  assert.deepEqual(tools, [
    "browser_act",
    "browser_navigate",
    "browser_open",
    "browser_snapshot",
    "browser_tabs",
    "browser_wait",
    "create_session",
    "kill_session",
    "list_sessions",
    "read_screen",
    "resize",
    "send_input",
    "send_keys",
    "start_recording",
    "stop_recording",
    "wait",
  ]);

  const call = async (name: string, args: Record<string, unknown>) => textOf(await client.callTool({ name, arguments: args }));

  const created = await call("create_session", { command: "/bin/bash", args: ["--norc", "--noprofile"] });
  assert.match(created, /^\[term-1: ready at the prompt\]\nwatch: http:\/\/127\.0\.0\.1:\d+\/\?session=term-1\n/);
  const session = "term-1";

  // One call is one step: type, wait, and get back what the command printed and nothing else.
  const started = Date.now();
  const first = await call("send_input", { session, text: "echo mcp-works", enter: true });
  assert.ok(Date.now() - started < 1500, `a finished command should not sit out the idle timer (${Date.now() - started}ms)`);
  assert.match(first, /^\[term-1: ready at the prompt\]\n.*echo mcp-works\nmcp-works\n/);
  const second = await call("send_input", { session, text: "echo again", enter: true });
  assert.doesNotMatch(second, /mcp-works/, "only this command's output comes back");
  assert.match(await call("read_screen", { session }), /mcp-works[^]*again/, "the screen still has both");

  // ctrl+c must reach the program: interrupt a sleep and get the prompt back.
  assert.equal(await call("send_input", { session, text: "sleep 30", enter: true, wait: false }), "[term-1: sent]");
  assert.match(await call("wait", { session, timeout: 700 }), /^\[term-1: not finished after 1s, sleep is running/);
  assert.match(await call("wait", { session, idle_ms: 300 }), /^\[term-1: quiet, but sleep has not finished/, "silence is not the end of a command");
  assert.match(await call("send_keys", { session, keys: ["ctrl+c"] }), /^\[term-1: ready at the prompt\]/);

  // Waiting out a silent command returns when it ends, not when the silence gets long.
  await call("send_input", { session, text: "sleep 2; echo slept", enter: true, wait: false });
  assert.match(await call("wait", { session, idle_ms: 9000 }), /^\[term-1: ready at the prompt\]\n.*\nslept\n/);
  // And a wait that comes long after the command finished still says so, with its output.
  await call("send_input", { session, text: "echo late", enter: true, wait: false });
  await new Promise((r) => setTimeout(r, 2300));
  assert.match(await call("wait", { session }), /^\[term-1: ready at the prompt\]\n.*echo late\nlate\n/);

  assert.match(await call("wait", { session, pattern: "nope", timeout: 200 }), /^\[term-1: no match for "nope"/);
  // wait is still there for a known marker, and a bad key names the good ones.
  assert.match(await call("wait", { session, pattern: "l.te", timeout: 2000 }), /^\[term-1: matched "late"\]/);
  assert.match(await call("send_keys", { session, keys: ["wat"] }), /Unknown key "wat"/);

  // Recording round trip: cast format needs no external renderer, so it works everywhere.
  const castPath = path.join(os.tmpdir(), `termmirror-mcp-${process.pid}.cast`);
  assert.equal(JSON.parse(await call("start_recording", { session, path: castPath })).castPath, castPath);
  await call("send_input", { session, text: "echo on-tape", enter: true });
  const stopped = JSON.parse(
    textOf(await client.callTool({ name: "stop_recording", arguments: { session, format: "cast" } })),
  );
  assert.equal(stopped.output, castPath);
  assert.match(readFileSync(castPath, "utf8"), /on-tape/);
  rmSync(castPath, { force: true });

  assert.match(await call("list_sessions", {}), /^\[term-1: \w+\] \/bin\/bash --norc --noprofile in .*\nwatch: http/);
  await call("kill_session", { session });
  assert.match(await call("list_sessions", {}), /^No sessions/);

  await client.close();
});
