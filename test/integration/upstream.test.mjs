import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { workspace } from "../support/workspace.mjs";

// A private PATH prevents both network access and delegation to a real git client.
test("cancelling upstream alignment stops the active clone before removing its scratch tree", { skip: process.platform === "win32" }, async t => {
  const { directory, remove } = workspace("upstream");
  t.after(remove);
  const marker = path.join(directory, "active");
  fs.writeFileSync(path.join(directory, "git"), '#!/bin/sh\nexec "$NODE" "$TMPDIR/git.cjs" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(directory, "git.cjs"), `
    const fs = require("node:fs"), destination = process.argv.at(-1);
    fs.mkdirSync(destination);
    fs.writeFileSync(process.env.MARKER + ".tmp", JSON.stringify({ pid: process.pid, destination }));
    fs.renameSync(process.env.MARKER + ".tmp", process.env.MARKER);
    setTimeout(() => process.exit(1), 30000);
  `);
  const child = spawn(process.execPath, ["tools/upstream-sync.mjs"], { stdio: "ignore",
    env: { ...process.env, NODE: process.execPath, MARKER: marker, TMPDIR: directory, PATH: directory } });
  const closed = once(child, "close");
  let git;
  try {
    for (let i = 0; i < 500 && child.exitCode === null && !fs.existsSync(marker); i++) await delay(10);
    assert.ok(fs.existsSync(marker), "clone did not start");
    git = JSON.parse(fs.readFileSync(marker, "utf8"));
    assert.ok(fs.existsSync(git.destination));
    child.kill("SIGTERM");
    const result = await Promise.race([closed, delay(2000, null, { ref: false })]);
    assert.deepEqual(result, [130, null], "cancellation must not wait for a stalled download");
    assert.throws(() => process.kill(git.pid, 0), { code: "ESRCH" });
    const temp = path.dirname(git.destination);
    git = undefined;
    assert.equal(fs.existsSync(temp), false);
  } finally {
    if (git) try { process.kill(git.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});
