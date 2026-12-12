import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ssh2 from "ssh2";
import { connect } from "../src/adapters/sftp.js";
import { loadConfig, normalizeServer } from "../src/config.js";
import { createOperation } from "../src/operations.js";
import { uploadVerified } from "../src/transfers.js";
import { startSftpServer } from "./sftp-server.js";

const credentials = { user: "fixture", password: "fixture", host: "127.0.0.1" };
const threshold = 256 * 1024;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sftp-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("sftpPipelining requires an explicit SFTP boolean", (t) => {
  const config = path.join(scratch(t), "config.json");
  assert.equal(normalizeServer("a", { protocol: "sftp" }).sftpPipelining, false);
  for (const sftpPipelining of [true, false]) {
    const server = { protocol: "sftp", ...credentials, sftpPipelining };
    fs.writeFileSync(config, JSON.stringify({ servers: { a: server } }));
    assert.ok(loadConfig(config).config);
  }
  for (const [protocol, sftpPipelining] of [["ftp", true], ["ftps", false], ["sftp", "true"], ["sftp", 1], ["sftp", null]]) {
    const server = { protocol, ...credentials, sftpPipelining };
    fs.writeFileSync(config, JSON.stringify({ servers: { a: server } }));
    assert.match(loadConfig(config).error, /sftpPipelining/);
  }
});

// Observe the actual ssh2 requests, including when a callback is still pending
// at close. An injected error represents a rejected acknowledgement after WRITE.
function monitor(t, fault, controller) {
  const stats = { peak: 0, bytes: 0, active: 0, peakBytes: 0, writes: [], closes: [] };
  const openSftp = ssh2.Client.prototype.sftp;
  t.mock.method(ssh2.Client.prototype, "sftp", function (ready) {
    return openSftp.call(this, (error, channel) => {
      if (error) return ready(error);
      const { write, close } = channel;
      let held;
      let thirdSettled = false;
      channel.close = function (...args) {
        stats.closes.push(stats.active);
        return close.apply(this, args);
      };
      channel.write = function (handle, buf, off, len, position, callback) {
        // ssh2 may split a single large write internally.
        if (off !== 0) return write.apply(this, arguments);
        const index = stats.writes.push({ position, len });
        stats.bytes += buf.buffer.byteLength;
        stats.peakBytes = Math.max(stats.peakBytes, stats.bytes);
        stats.peak = Math.max(stats.peak, ++stats.active);
        return write.call(this, handle, buf, off, len, position, (err, count) => {
          const settle = () => {
            stats.active--;
            stats.bytes -= buf.buffer.byteLength;
            callback(err, count);
          };
          // Withhold the second acknowledgement until the third has failed.
          // This exercises out-of-order settlement without relying on timers.
          if (fault === "last" && position + len === threshold) {
            err = new Error("WRITE rejected");
          }
          const earlyFault = fault === "reject" || fault === "cancel";
          if (earlyFault && index === 2 && !thirdSettled) {
            held = settle;
            return;
          }
          if (index === 3 && earlyFault) {
            thirdSettled = true;
            if (fault === "reject") err = new Error("WRITE rejected");
            else controller.abort();
            settle();
            if (held) setImmediate(held);
            return;
          }
          settle();
        });
      };
      ready(null, channel);
    });
  });
  return stats;
}

for (const [label, enabled, size, peak, fault] of [
  ["default", undefined, threshold, 1],
  ["small file", true, threshold - 1, 1],
  ["threshold", true, threshold, 4],
  ["partial last block", true, threshold * 2 + 17, 4],
  ["rejected write", true, threshold, 2, "reject"],
  ["rejected final acknowledgement", true, threshold, 4, "last"],
  ["cancelled transfer", true, threshold, 2, "cancel"],
]) {
  test(`staged SFTP writes: ${label}`, { timeout: 20000 }, async (t) => {
    const dir = scratch(t);
    const root = path.join(dir, "remote");
    const source = path.join(dir, "data");
    const dest = path.join(root, "data");
    const payload = randomBytes(size);
    fs.mkdirSync(root);
    fs.writeFileSync(source, payload);
    if (fault) fs.writeFileSync(dest, "original");
    const controller = new AbortController();
    const stats = monitor(t, fault, controller);
    const server = await startSftpServer({ root, ...credentials });
    const operation = createOperation({ signal: controller.signal }, 15000);
    let adapter;
    try {
      const transfer = operation.run(async () => {
        adapter = await connect(normalizeServer("test", {
          ...credentials, protocol: "sftp", port: server.port,
          hostKeySha256: server.hostKeySha256, sftpPipelining: enabled,
        }), operation);
        return uploadVerified({ adapter, source, target: "/data", maxBytes: size, operation });
      });
      if (fault) {
        await assert.rejects(transfer, fault === "cancel" ? { code: "CANCELLED" } : /WRITE rejected/);
        await operation.settlement;
        assert.equal(fs.readFileSync(dest, "utf8"), "original");
        assert.equal(server.getStats().renames.length, 0);
        assert.equal(stats.writes.length, fault === "last" ? threshold / 16384 : 3);
      } else {
        assert.equal((await transfer).bytes, size);
        assert.deepEqual(fs.readFileSync(dest), payload);
        assert.equal(server.getStats().renames.length, 1);
        let next = 0;
        for (const { position, len } of stats.writes) {
          assert.equal(position, next);
          next += len;
        }
        assert.equal(next, size);
      }
      assert.equal(stats.active, 0);
      assert.equal(stats.peak, peak);
      if (peak > 1) assert.ok(stats.peakBytes <= 64 * 1024);
      assert.ok(stats.closes.every((active) => active === 0));
    } finally {
      await adapter?.close();
      await server.close();
    }
  });
}
