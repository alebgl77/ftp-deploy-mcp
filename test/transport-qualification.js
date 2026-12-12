// Real loopback transport qualification, not a general-purpose FTP server.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ssh2 from "ssh2";
import { connect as connectSftp } from "../src/adapters/sftp.js";
import { loadConfig, normalizeServer } from "../src/config.js";
import { startSftpServer } from "./sftp-server.js";
import { createOperation } from "../src/operations.js";
import { isAppError } from "../src/errors.js";
import { uploadVerified, downloadVerified } from "../src/transfers.js";

const certPath = fileURLToPath(new URL("./fixtures/transport/localhost-cert.pem", import.meta.url));
const tlsOptions = {
  cert: fs.readFileSync(certPath),
  key: fs.readFileSync(new URL("./fixtures/transport/localhost-key.pem", import.meta.url)),
};
const SOCKET_IDLE_TIMEOUT_MS = 10000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ftp-transport-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "remote"));
  return dir;
}

async function startFtpsServer(root, { disconnectOnRead = false } = {}) {
  const sockets = new Set();
  const listeners = new Set();
  const timeoutHandlers = new WeakMap();
  const stats = { commands: [], controlTLS: 0, dataTLS: 0, logins: 0, writes: 0, reads: 0, disconnects: 0 };
  const clearTimeoutPolicy = (socket) => {
    socket.setTimeout(0);
    const handler = timeoutHandlers.get(socket);
    if (handler) {
      socket.removeListener("timeout", handler);
      timeoutHandlers.delete(socket);
    }
  };
  const track = (socket) => {
    if (!sockets.has(socket)) {
      sockets.add(socket);
      socket.on("error", () => {}); // Expected for rejected certificates/disconnects.
      socket.once("close", () => {
        clearTimeoutPolicy(socket);
        sockets.delete(socket);
      });
    }
    clearTimeoutPolicy(socket);
    const handler = () => socket.destroy();
    timeoutHandlers.set(socket, handler);
    socket.setTimeout(SOCKET_IDLE_TIMEOUT_MS);
    socket.once("timeout", handler);
    return socket;
  };
  const listen = async (server) => {
    listeners.add(server);
    server.on("close", () => listeners.delete(server));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server.address().port;
  };
  const server = net.createServer((raw) => {
    let control = track(raw);
    let pending = "";
    let protectedData = false;
    let loggedIn = false;
    let renameFrom;
    let dataReady;
    const reply = (line) => control.write(`${line}\r\n`);
    const file = (name) => {
      // This fixture deliberately supports only flat, test-owned files.
      if (!/^\/[a-zA-Z0-9._-]+$/.test(name) || name === "/." || name === "/..") {
        throw new Error("Unsupported fixture path");
      }
      return path.join(root, name.slice(1));
    };
    const command = async (line) => {
      const [verb, ...rest] = line.split(" ");
      const arg = rest.join(" ");
      stats.commands.push(verb); // Never retain passwords.
      if (verb === "AUTH" && arg === "TLS" && control === raw) {
        raw.removeListener("data", onData);
        reply("234 Start TLS");
        clearTimeoutPolicy(raw);
        control = track(new tls.TLSSocket(raw, { isServer: true, secureContext: tls.createSecureContext(tlsOptions) }));
        stats.controlTimeoutTransfer = {
          rawTimeout: raw.timeout,
          rawTimeoutListeners: raw.listenerCount("timeout"),
          tlsTimeout: control.timeout,
          tlsTimeoutListeners: control.listenerCount("timeout"),
        };
        control.on("secure", () => { stats.controlTLS++; });
        control.on("data", onData);
        return;
      }
      if (!(control instanceof tls.TLSSocket) || !control.getCipher()) return reply("534 TLS required");
      if (verb === "USER") return reply(arg === "fixture" ? "331 Password required" : "530 Rejected");
      if (verb === "PASS") {
        loggedIn = arg === "test-only-password";
        if (loggedIn) stats.logins++;
        return reply(loggedIn ? "230 Logged in" : "530 Rejected");
      }
      if (verb === "OPTS") return reply("200 Options accepted");
      if (!loggedIn) return reply("530 Login required");
      if (verb === "FEAT") return reply("211 No extensions");
      if (verb === "TYPE" || verb === "STRU" || verb === "PBSZ") return reply("200 Accepted");
      if (verb === "PROT") {
        protectedData = arg === "P";
        return reply(protectedData ? "200 Private data" : "536 Private data required");
      }
      if (verb === "EPSV") {
        if (!protectedData) return reply("536 Private data required");
        let resolveData;
        let rawData;
        dataReady = new Promise((resolve) => { resolveData = resolve; });
        const passive = tls.createServer(tlsOptions, (socket) => {
          assert.ok(socket instanceof tls.TLSSocket && socket.encrypted && socket.getCipher());
          assert.ok(rawData);
          clearTimeoutPolicy(rawData);
          stats.dataTLS++;
          track(socket);
          stats.dataTimeoutTransfers ??= [];
          stats.dataTimeoutTransfers.push({
            rawTimeout: rawData.timeout,
            rawTimeoutListeners: rawData.listenerCount("timeout"),
            tlsTimeout: socket.timeout,
            tlsTimeoutListeners: socket.listenerCount("timeout"),
          });
          passive.close();
          resolveData(socket);
        });
        passive.on("connection", (socket) => { rawData = track(socket); });
        passive.on("tlsClientError", () => {});
        const port = await listen(passive);
        return reply(`229 Entering Extended Passive Mode (|||${port}|)`);
      }
      if (verb === "LIST") {
        if (!protectedData || !dataReady) return reply("425 No protected data connection");
        if (arg && arg !== "/") return reply("550 Flat fixture root only");
        reply("150 Opening protected data connection");
        const data = await dataReady;
        dataReady = undefined;
        const listing = fs.readdirSync(root, { withFileTypes: true }).map((entry) => {
          const stat = fs.statSync(path.join(root, entry.name));
          return `${entry.isDirectory() ? "d" : "-"}rw-r--r-- 1 fixture fixture ${stat.size} Jan 01 2020 ${entry.name}\r\n`;
        }).join("");
        data.end(listing, () => reply("226 Transfer complete"));
        return;
      }
      if (verb === "STOR" || verb === "RETR") {
        if (!protectedData || !dataReady) return reply("425 No protected data connection");
        const target = file(arg);
        reply("150 Opening protected data connection");
        const data = await dataReady;
        dataReady = undefined;
        if (verb === "STOR") {
          const chunks = [];
          for await (const chunk of data) chunks.push(chunk);
          fs.writeFileSync(target, Buffer.concat(chunks));
          stats.writes++;
          reply("226 Transfer complete");
        } else if (disconnectOnRead) {
          stats.disconnects++;
          data.destroy();
          control.destroy();
        } else {
          stats.reads++;
          data.end(fs.readFileSync(target), () => reply("226 Transfer complete"));
        }
        return;
      }
      if (verb === "RNFR") { renameFrom = file(arg); return reply("350 Rename destination required"); }
      if (verb === "RNTO") { fs.renameSync(renameFrom, file(arg)); return reply("250 Renamed"); }
      if (verb === "DELE") { fs.unlinkSync(file(arg)); return reply("250 Deleted"); }
      if (verb === "QUIT") { control.end("221 Goodbye\r\n"); return; }
      reply("502 Unsupported fixture command");
    };
    let chain = Promise.resolve();
    function onData(chunk) {
      pending += chunk.toString("utf8");
      let index;
      while ((index = pending.indexOf("\r\n")) !== -1) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 2);
        chain = chain.then(() => command(line)).catch(() => control.destroy());
      }
    }
    raw.on("data", onData);
    reply("220 Local TLS fixture");
  });
  const port = await listen(server);
  return {
    port,
    stats,
    async close() {
      const closed = [...listeners].map((listener) => new Promise((resolve) => listener.close(resolve)));
      for (const socket of sockets) socket.destroy();
      await Promise.all(closed);
    },
  };
}

function ftpMutationChild(server, dir, run) {
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: certPath };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.NODE_OPTIONS;
  const remote = path.join(dir, "remote");
  const config = { protocol: "ftps", host: "127.0.0.1", port: server.port, user: "fixture",
    password: "test-only-password", root: "/" };
  const code = `
    import fs from "node:fs";
    import path from "node:path";
    import { connect } from ${JSON.stringify(new URL("../src/adapters/ftp.js", import.meta.url).href)};
    import { promoteVerifiedStage } from ${JSON.stringify(new URL("../src/transfers.js", import.meta.url).href)};
    const remote = ${JSON.stringify(remote)};
    let adapter;
    try {
      adapter = await connect(${JSON.stringify(config)});
      const run = ${run.toString()};
      console.log(JSON.stringify(await run(adapter, remote, promoteVerifiedStage)));
    } finally { await adapter?.close(); }
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", code], { env, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}\n${stderr}`));
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
}

async function exercise(adapter, dir) {
  const payload = Buffer.from("TLS and SSH transport fixture\n".repeat(2048));
  const source = path.join(dir, "source.txt");
  const download = path.join(dir, "download.txt");
  fs.writeFileSync(source, payload);
  const operation = createOperation();
  await operation.run(async () => {
    for (const [suffix, bytes] of [["full", payload], ["empty", Buffer.alloc(0)]]) {
      fs.writeFileSync(source, bytes);
      const remote = "/" + suffix + ".txt";
      await uploadVerified({ adapter, source, target: remote, maxBytes: payload.length, operation });
      const read = await adapter.readFile(remote, payload.length + 1);
      assert.equal(read.truncated, false);
      assert.deepEqual(read.buffer, bytes);
      const target = download + suffix;
      const revalidate = () => ({ path: target, exists: fs.existsSync(target) });
      await downloadVerified({
        adapter, remote, destination: revalidate(), maxBytes: payload.length,
        overwrite: false, operation, revalidate,
      });
      assert.deepEqual(fs.readFileSync(target), bytes);
      await adapter.deleteFile(remote);
    }
  });
  assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith(".ftp-mcp-")));
  return payload.length;
}

function ftpChild(server, dir, trusted) {
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.NODE_OPTIONS;
  if (trusted) env.NODE_EXTRA_CA_CERTS = certPath;
  const config = { protocol: "ftps", host: "127.0.0.1", port: server.port, user: "fixture", password: "test-only-password", root: "/" };
  const code = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { connect } from ${JSON.stringify(new URL("../src/adapters/ftp.js", import.meta.url).href)};
    import { createOperation } from ${JSON.stringify(new URL("../src/operations.js", import.meta.url).href)};
    import { uploadVerified, downloadVerified } from ${JSON.stringify(new URL("../src/transfers.js", import.meta.url).href)};
    const exercise = ${exercise.toString()};
    let adapter;
    try {
      adapter = await connect(${JSON.stringify(config)});
      console.log(JSON.stringify({ ok: true, bytes: await exercise(adapter, ${JSON.stringify(dir)}) }));
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: err.message }));
    } finally { await adapter?.close(); }
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", code], { env, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}\n${stderr}`));
      try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
    });
  });
}

for (const mode of ["trusted", "untrusted", "disconnect"]) {
  test(`explicit FTPS local TLS fixture: ${mode}`, { timeout: 20000 }, async (t) => {
    const dir = scratch(t);
    const server = await startFtpsServer(path.join(dir, "remote"), { disconnectOnRead: mode === "disconnect" });
    try {
      const result = await ftpChild(server, dir, mode !== "untrusted");
      assert.deepEqual(server.stats.controlTimeoutTransfer, {
        rawTimeout: 0,
        rawTimeoutListeners: 0,
        tlsTimeout: SOCKET_IDLE_TIMEOUT_MS,
        tlsTimeoutListeners: 1,
      });
      if (mode === "trusted") {
        assert.deepEqual(result, { ok: true, bytes: 61440 });
        assert.equal(server.stats.controlTLS, 1);
        // Each of two payloads uses STOR, verification RETR, explicit read,
        // download-expectation RETR and download RETR, all protected by TLS.
        assert.equal(server.stats.dataTLS, 10);
        assert.equal(server.stats.dataTimeoutTransfers.length, 10);
        for (const timeoutTransfer of server.stats.dataTimeoutTransfers) {
          assert.deepEqual(timeoutTransfer, {
            rawTimeout: 0,
            rawTimeoutListeners: 0,
            tlsTimeout: SOCKET_IDLE_TIMEOUT_MS,
            tlsTimeoutListeners: 1,
          });
        }
        assert.equal(server.stats.writes, 2);
        assert.equal(server.stats.reads, 8);
        assert.deepEqual(fs.readdirSync(path.join(dir, "remote")), []);
        assert.ok(server.stats.commands.includes("AUTH") && server.stats.commands.includes("PROT"));
      } else {
        assert.equal(result.ok, false);
        assert.match(result.error, mode === "untrusted" ? /self.signed|certificate/i : /closed|disconnect|socket|FIN/i);
        assert.equal(server.stats.logins, mode === "untrusted" ? 0 : 1);
        assert.equal(server.stats.writes, mode === "untrusted" ? 0 : 1);
        assert.equal(server.stats.dataTLS, mode === "untrusted" ? 0 : 2);
        assert.equal(server.stats.disconnects, mode === "untrusted" ? 0 : 1);
      }
    } finally { await server.close(); }
  });
}

test("FTPS durable mutations revalidate hashed identity immediately before RNFR or DELE", { timeout: 20000 }, async (t) => {
  const dir = scratch(t);
  const server = await startFtpsServer(path.join(dir, "remote"));
  try {
    const result = await ftpMutationChild(server, dir, async (adapter, remote) => {
      const stage = "/stage.tmp";
      const target = "/target.txt";
      fs.writeFileSync(path.join(remote, "stage.tmp"), "original");
      fs.writeFileSync(path.join(remote, "target.txt"), "preserve");
      const renameIdentity = await adapter.inspectFile(stage, { maxBytes: 8 });
      fs.writeFileSync(path.join(remote, "stage.tmp"), "intruder");
      const renameError = await adapter.rename(stage, target, { staged: true, createParents: false,
        identity: renameIdentity.identity }).then(() => null, (error) => error);
      fs.writeFileSync(path.join(remote, "stage.tmp"), "original");
      const deleteIdentity = await adapter.inspectFile(stage, { maxBytes: 8 });
      fs.writeFileSync(path.join(remote, "stage.tmp"), "intruder");
      const deleteError = await adapter.deleteFile(stage, { identity: deleteIdentity.identity })
        .then(() => null, (error) => error);
      return { renameCode: renameError?.code, deleteCode: deleteError?.code,
        target: fs.readFileSync(path.join(remote, "target.txt"), "utf8"),
        stage: fs.readFileSync(path.join(remote, "stage.tmp"), "utf8") };
    });
    assert.deepEqual(result, { renameCode: "TARGET_CHANGED", deleteCode: "TARGET_CHANGED",
      target: "preserve", stage: "intruder" });
    assert.equal(server.stats.commands.filter((command) => command === "RNFR").length, 0);
    assert.equal(server.stats.commands.filter((command) => command === "DELE").length, 0);
  } finally { await server.close(); }
});

test("FTPS reconciles a lost rename reply on one control connection without claiming ownership", { timeout: 20000 }, async (t) => {
  const dir = scratch(t);
  const server = await startFtpsServer(path.join(dir, "remote"));
  try {
    const result = await ftpMutationChild(server, dir, async (adapter, remote, promoteVerifiedStage) => {
      const temporary = "/.ftp-mcp-" + "a".repeat(32) + ".tmp";
      const target = "/target.txt";
      const lost = new Error("rename reply lost");
      const uncertain = {
        inspectFile: adapter.inspectFile,
        async rename(...args) {
          await adapter.rename(...args);
          throw lost;
        },
      };
      fs.writeFileSync(path.join(remote, temporary), "verified");
      const { identity } = await adapter.inspectFile(temporary, { maxBytes: 8 });
      const outcome = await promoteVerifiedStage({ adapter: uncertain, temporary, target, identity });
      const offsetError = await adapter.readFile(target, 1, 3).catch((error) => error.code);
      return { outcome, offsetError, final: fs.readFileSync(path.join(remote, target), "utf8") };
    });
    assert.deepEqual(result, { outcome: { bytes: 8, proof: "observed" }, offsetError: "INVALID_ARGUMENT", final: "verified" });
    assert.equal(server.stats.logins, 1);
    assert.equal(server.stats.commands.filter((verb) => verb === "RNTO").length, 1);
  } finally { await server.close(); }
});

function clientKey(dir, name) {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const parsed = ssh2.utils.parseKey(privateKey);
  const privateKeyPath = path.join(dir, `${name}.pem`);
  fs.writeFileSync(privateKeyPath, privateKey, { mode: 0o600 });
  return { privateKeyPath, publicKey: `${parsed.type} ${parsed.getPublicSSH().toString("base64")}` };
}

async function sftpFixture(t, options = {}, operation) {
  const root = path.join(scratch(t), "remote");
  const credentials = { user: "fixture", password: "fixture" };
  const server = await startSftpServer({ root, ...credentials, ...options });
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); } finally { await server.close(); }
  });
  adapter = await connectSftp({
    protocol: "sftp", host: "127.0.0.1", port: server.port, ...credentials,
    hostKeySha256: server.hostKeySha256, root: "/",
  }, operation);
  return { root, adapter, stats: server.getStats };
}

test("SFTP reads only the requested range and one lookahead byte across short reads", { timeout: 20000 }, async (t) => {
  const { root, adapter, stats } = await sftpFixture(t, { maxReadLength: 3001 });
  const payload = crypto.randomBytes(1024 * 1024);
  fs.writeFileSync(path.join(root, "large"), payload);
  fs.writeFileSync(path.join(root, "empty"), "");
  for (const [offset, limit] of [
    [0, 32], [101, 8192], [32767, 65536], [0, payload.length], [payload.length - 8192, 8192],
    [payload.length - 8191, 8192], [payload.length, 1], [payload.length + 1, 1],
  ]) {
    const before = stats();
    const result = await adapter.readFile("/large", limit, offset);
    const expected = payload.subarray(offset, offset + limit);
    const truncated = offset + limit < payload.length;
    assert.deepEqual(result, { buffer: expected, truncated });
    assert.equal(stats().bytesRead - before.bytesRead, expected.length + Number(truncated));
    assert.equal(stats().closes - before.closes, 1);
    // Two root checks around REALPATH, then "/" and the file exactly once.
    assert.equal(stats().lstats - before.lstats, 4);
  }
  assert.deepEqual(await adapter.readFile("/empty", 1), { buffer: Buffer.alloc(0), truncated: false });
  const before = stats();
  for (const [offset, limit] of [[-1, 1], [1.5, 1], [Number.MAX_SAFE_INTEGER, 1], [0, 1048577]]) {
    await assert.rejects(adapter.readFile("/large", limit, offset), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(stats(), before);
});

test("SFTP read failures close the handle and never return a partial success", { timeout: 20000 }, async (t) => {
  const { root, adapter, stats } = await sftpFixture(t, {
    maxReadLength: 5,
    onRead({ offset }) { if (offset > 0) throw new Error("fixture failure"); },
  });
  fs.writeFileSync(path.join(root, "file"), "first second");
  await assert.rejects(adapter.readFile("/file", 10), { code: "TRANSPORT_ERROR" });
  assert.equal(stats().closes, 1);
  assert.equal(stats().bytesRead, 5);
  assert.deepEqual(await adapter.readFile("/file", 3), { buffer: Buffer.from("fir"), truncated: true });
});

test("an interrupted SFTP read settles its worker without fetching a second block", { timeout: 20000 }, async (t) => {
  const cancel = new AbortController();
  const operation = createOperation({ signal: cancel.signal });
  let reads = 0;
  await assert.rejects(operation.run(async () => {
    const { root, adapter } = await sftpFixture(t, { onRead() { reads++; cancel.abort(); } }, operation);
    fs.writeFileSync(path.join(root, "file"), Buffer.alloc(65536));
    await adapter.readFile("/file", 65536);
  }), { code: "CANCELLED" });
  await operation.settlement;
  assert.equal(reads, 1);
});

test("SFTP reads and directory pages reject canonical root drift between operations", { timeout: 20000 }, async (t) => {
  let moved = false;
  const { root, adapter, stats } = await sftpFixture(t, { realPath: (p) => moved ? "/moved" : p });
  fs.writeFileSync(path.join(root, "file"), "first");
  await adapter.readFile("/file", 2);
  moved = true;
  await assert.rejects(adapter.readFile("/file", 2, 2), { code: "TARGET_CHANGED" });
  await assert.rejects(adapter.listPage("/", { offset: 0, limit: 1, compare: () => 0 }), { code: "TARGET_CHANGED" });
  assert.equal(stats().bytesRead, 3);
  assert.equal(stats().closes, 1);
});

test("SFTP pages preserve full directory order, total and metadata across READDIR batches", { timeout: 20000 }, async (t) => {
  const { root, adapter, stats } = await sftpFixture(t);
  const compare = (a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name);
  const page = (offset, limit) => adapter.listPage("/", { offset, limit, compare });
  assert.deepEqual(await page(0, 50), { entries: [], total: 0 });
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(root, "entry" + i), String(i));
  fs.mkdirSync(path.join(root, "zz-last"));
  const full = (await adapter.list("/")).sort(compare);
  assert.equal(full[0].name, "zz-last");
  for (const [offset, limit] of [[0, 1], [10, 50], [125, 150], [299, 2], [401, 20]]) {
    const before = stats().closes;
    assert.deepEqual(await page(offset, limit), { total: full.length, entries: full.slice(offset, offset + limit) });
    assert.equal(stats().closes, before + 1);
  }
});

test("sftpCompression accepts only booleans on SFTP servers", (t) => {
  const file = path.join(scratch(t), "config.json");
  for (const [protocol, sftpCompression] of [["ftp", true], ["ftps", false], ["sftp", "true"], ["sftp", 1]]) {
    const server = { protocol, host: "localhost", user: "fixture", password: "fixture", sftpCompression };
    fs.writeFileSync(file, JSON.stringify({ servers: { test: server } }));
    assert.match(loadConfig(file).error, /sftpCompression/);
  }
});

for (const [mode, enabled, compress, expected] of [
  ["default", undefined, ["none", "zlib@openssh.com"], "none"],
  ["enabled", true, ["none", "zlib@openssh.com"], "zlib@openssh.com"],
  ["fallback", true, ["none"], "none"],
]) {
  test(`SFTP compression: ${mode}`, { timeout: 20000 }, async (t) => {
    const dir = scratch(t);
    const credentials = { user: "fixture", password: "fixture" };
    const negotiated = [];
    const server = await startSftpServer({
      root: path.join(dir, "remote"), ...credentials, algorithms: { compress },
      onHandshake: ({ cs, sc }) => negotiated.push([cs.compress, sc.compress]),
    });
    let adapter;
    try {
      adapter = await connectSftp(normalizeServer("fixture", {
        protocol: "sftp", host: "127.0.0.1", port: server.port, ...credentials,
        hostKeySha256: server.hostKeySha256, sftpCompression: enabled,
      }));
      assert.deepEqual(negotiated, [[expected, expected]]);
      const payload = Buffer.from("compressible SFTP fixture\n".repeat(4096));
      const source = path.join(dir, "source.txt");
      fs.writeFileSync(source, payload);
      const operation = createOperation();
      await operation.run(() => uploadVerified({
        adapter, source, target: "/file.txt", maxBytes: payload.length, operation,
      }));
      assert.deepEqual(fs.readFileSync(path.join(dir, "remote", "file.txt")), payload);
      const read = await adapter.readFile("/file.txt", payload.length + 1);
      assert.equal(read.truncated, false);
      assert.deepEqual(read.buffer, payload);
      assert.equal((await adapter.readFile("/file.txt", 32)).truncated, true);
    } finally {
      await adapter?.close();
      await server.close();
    }
  });
}

for (const mode of ["valid key", "wrong key", "wrong host pin"]) {
  test(`SFTP public-key authentication: ${mode}`, { timeout: 20000 }, async (t) => {
    const dir = scratch(t);
    const key = clientKey(dir, "client");
    const server = await startSftpServer({ root: path.join(dir, "remote"), user: "fixture", publicKey: key.publicKey });
    const config = {
      protocol: "sftp", host: "127.0.0.1", port: server.port, user: "fixture", root: "/",
      privateKeyPath: mode === "wrong key" ? clientKey(dir, "wrong").privateKeyPath : key.privateKeyPath,
      hostKeySha256: mode === "wrong host pin" ? `SHA256:${Buffer.alloc(32).toString("base64").replace(/=+$/, "")}` : server.hostKeySha256,
    };
    let adapter;
    const noDelay = t.mock.method(ssh2.Client.prototype, "setNoDelay");
    try {
      if (mode === "valid key") {
        adapter = await connectSftp(config);
        assert.deepEqual(noDelay.mock.calls.map((call) => call.arguments), [[true]]);
        assert.equal(await exercise(adapter, dir), 61440);
        assert.equal(server.getStats().publicKeyAuthentications, 1);
        assert.equal(server.getStats().sftpSessions, 1);
        assert.deepEqual(fs.readdirSync(path.join(dir, "remote")), []);
      } else {
        await assert.rejects(connectSftp(config), (error) => {
          assert.ok(isAppError(error));
          assert.equal(error.code, mode === "wrong key" ? "TRANSPORT_ERROR" : "HOST_KEY_REJECTED");
          assert.match(error.message, mode === "wrong key" ? /all configured authentication methods failed/i : /host key verification failed/i);
          return true;
        });
        assert.equal(server.getStats().publicKeyAuthentications, 0);
        assert.equal(server.getStats().sftpSessions, 0);
        if (mode === "wrong host pin") assert.equal(server.getStats().authenticationAttempts, 0);
        else assert.ok(server.getStats().authenticationAttempts > 0);
        assert.deepEqual(fs.readdirSync(path.join(dir, "remote")), []);
      }
    } finally {
      await adapter?.close();
      await server.close();
    }
  });
}
