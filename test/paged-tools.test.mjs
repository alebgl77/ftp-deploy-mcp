import assert from "node:assert/strict";
import test from "node:test";
import { registerTools } from "../src/tools.js";
import { createI18n } from "../src/i18n.js";

function registry(adapter, { protocol = "sftp", locale = "en", password = "example-secret" } = {}) {
  const server = {
    host: "fixture.invalid", protocol, user: "fixture", password,
    hostKeySha256: "SHA256:" + Buffer.alloc(32).toString("base64").slice(0, -1), root: "/",
  };
  return registerTools(null, {
    found: true, serverNames: ["test"], defaultServer: "test", config: { servers: { test: server } },
  }, {
    i18n: createI18n(locale),
    openAdapter: async () => ({ close() {}, ...adapter }),
  });
}

function reader(bytes, options) {
  return registry({
    async readFile(_path, maxBytes, offset) {
      return { buffer: bytes.subarray(offset, offset + maxBytes), truncated: offset + maxBytes < bytes.length };
    },
  }, options);
}

for (const locale of ["fr", "en"]) {
  test("SFTP ranges preserve UTF-8 boundaries and expose a source byte cursor in " + locale, async () => {
    const source = "alpha🙂çé fin\n";
    const tools = reader(Buffer.from(source), { locale });
    let text = "", offset = 0;
    for (let index = 0; index < 8; index++) {
      const result = await tools.call("ftp_read", { path: "log", offset_bytes: offset, max_bytes: 6 });
      assert.ok(!result.isError);
      const body = result.content[0].text;
      const next = /next_offset_bytes=(null|\d+)/.exec(body)[1];
      text += body.slice(body.indexOf("\n\n") + 2);
      if (next === "null") break;
      assert.equal(Number(next), Buffer.byteLength(text));
      assert.ok(Number(next) > offset);
      offset = Number(next);
    }
    assert.equal(text, source);
    const eof = await tools.call("ftp_read", { path: "log", offset_bytes: 9999 });
    assert.match(eof.content[0].text, /next_offset_bytes=null/);
  });
}

test("range reads never advance after undecodable input or response budget overflow", async () => {
  const tools = reader(Buffer.from("🙂"));
  for (const [offset_bytes, max_bytes] of [[1, 4], [0, 3], [-1, 10], [Number.MAX_SAFE_INTEGER, 8]]) {
    const result = await tools.call("ftp_read", { path: "log", offset_bytes, max_bytes });
    assert.equal(result.structuredContent.error.code, "INVALID_ARGUMENT");
  }
  const escaped = reader(Buffer.alloc(10000, 1));
  const oversized = await escaped.call("ftp_read", { path: "log", offset_bytes: 0 });
  assert.equal(oversized.structuredContent.error.code, "OUTPUT_LIMIT");
  const smaller = await escaped.call("ftp_read", { path: "log", offset_bytes: 0, max_bytes: 2048 });
  assert.match(smaller.content[0].text, /next_offset_bytes=2048/);
  const masked = await reader(Buffer.from("example-secret!")).call("ftp_read",
    { path: "file", offset_bytes: 0, max_bytes: 14 });
  assert.match(masked.content[0].text, /next_offset_bytes=14/);
  assert.ok(!JSON.stringify(masked).includes("example-secret"));
});

test("FTPS rejects SFTP ranges before opening a connection and legacy reads still work", async () => {
  let opened = 0;
  const tools = registry({ get readFile() {
    opened++;
    return async () => ({ buffer: Buffer.from("ok"), truncated: false });
  } }, { protocol: "ftps" });
  const result = await tools.call("ftp_read", { path: "file", offset_bytes: 0 });
  assert.equal(result.structuredContent.error.code, "INVALID_ARGUMENT");
  assert.equal(opened, 0);
  const legacy = await tools.call("ftp_read", { path: "file" });
  assert.equal(opened, 1);
  assert.match(legacy.content[0].text, /\n\nok$/);
});

test("compact listing uses the same structured entries and pagination for both adapter paths", async () => {
  const entries = ["zeta", "beta", "alpha"].map((name, i) => ({ name, type: i === 0 ? "dir" : "file", size: i }));
  const classic = registry({ list: async () => [...entries] });
  const paged = registry({
    async listPage(dir, { offset, limit, compare }) {
      assert.equal(dir, "/");
      return { total: entries.length, entries: [...entries].sort(compare).slice(offset, offset + limit) };
    },
  });
  const normal = await classic.call("ftp_list", { limit: 2 });
  const compact = await paged.call("ftp_list", { limit: 2, compact: true });
  assert.deepEqual(compact.structuredContent, normal.structuredContent);
  assert.deepEqual(compact.structuredContent.entries.map((entry) => entry.name), ["zeta", "alpha"]);
  assert.equal(compact.structuredContent.next_offset, 2);
  assert.doesNotMatch(compact.content[0].text, /zeta|alpha/);
  assert.match(normal.content[0].text, /zeta/);
});

test("trusted numeric cursors survive redaction while remote text is masked", async () => {
  const result = await reader(Buffer.from("2 A"), { password: "2" }).call("ftp_read",
    { path: "log", offset_bytes: 0, max_bytes: 2 });
  assert.match(result.content[0].text, /next_offset_bytes=2\n\n\[REDACTED\]/);
});

test("ftp_test counts the full directory using the paged adapter", async () => {
  const tools = registry({ async listPage(dir, { offset, limit }) {
    assert.equal(dir, "/");
    assert.equal(offset, 0);
    assert.equal(limit, 1);
    return { entries: [{ name: "example" }], total: 1024 };
  } });
  assert.equal((await tools.call("ftp_test", {})).structuredContent.entries_visible, 1024);
});
