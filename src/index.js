#!/usr/bin/env node
// ftp-deploy-mcp entry point.
//
// Default (no subcommand): start the MCP stdio server.
//   CRITICAL: in server mode, stdout carries ONLY JSON-RPC. Every diagnostic
//   goes to stderr (console.error).
// CLI subcommands use stdout only for their documented output.

import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createRedactor } from "./redact.js";
import { createI18n, extractLanguage } from "./i18n.js";
import { isAppError, renderError } from "./errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const VERSION = pkg.version;
let outputRedactor = createRedactor();
const E = (message) => console.error(outputRedactor.strictText(message));

// Minimal hand-rolled argv parsing.
function parseArgs(argv, t) {
  const opts = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" || a === "--file" || a === "--out") {
      if (a === "--config" && (argv[i + 1] === undefined || argv[i + 1].startsWith("-"))) {
        throw new Error(t("cli.configPath"));
      }
      opts.flags[a.slice(2)] = argv[++i];
    } else if (a === "--force") {
      opts.flags.force = true;
    } else if (a === "--help" || a === "-h") {
      opts.flags.help = true;
    } else if (a === "--version" || a === "-v") {
      opts.flags.version = true;
    } else {
      opts._.push(a);
    }
  }
  return opts;
}

async function startServer(configFlag, i18n) {
  const { t } = i18n;
  const { serveStdio, StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
  const { createRequestStateCodec, McpServer } = await import("@modelcontextprotocol/server");
  const { loadConfig, normalizeServer, insecureTransport, configRedactor } = await import("./config.js");
  const { registerTools } = await import("./tools.js");
  const { bindRequestLifecycle, createRequestLifecycleTransport } = await import("./tool-registry.js");

  const loaded = loadConfig(configFlag);
  outputRedactor = configRedactor(loaded);

  const configDesc = loaded.found
    ? loaded.error
      ? t("cli.configError", { path: loaded.path })
      : loaded.path
    : t("cli.noneFound");
  const serversDesc = loaded.serverNames.length ? loaded.serverNames.join(",") : "-";
  E(t("cli.started", { version: VERSION, config: configDesc, servers: serversDesc }));
  if (loaded.error) {
    E(t("cli.configProblem", { error: loaded.failure ? renderError(loaded.failure, i18n) : loaded.error }));
  }
  if (loaded.config) {
    for (const name of loaded.serverNames) {
      const s = normalizeServer(name, loaded.config.servers[name]);
      const reason = insecureTransport(s);
      if (!reason) continue;
      const risk = t(reason === "plain-ftp" ? "security.ftpRisk" : "security.tlsRisk", { name });
      if (s.allowInsecure) {
        E(t("cli.allowed", { risk }));
      } else {
        E(t("cli.refused", { risk }));
      }
    }
  }

  const requestLifecycle = createRequestLifecycleTransport(new StdioServerTransport());
  const handle = serveStdio(() => {
    // requestState is readable by the client, so future workflows store only
    // non-secret claims in it. Integrity, expiry, method and stdio-session
    // binding are owned by the official SDK codec.
    const sessionBinding = randomUUID();
    const requestState = createRequestStateCodec({
      key: randomBytes(32),
      bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.sessionId ?? sessionBinding}`,
    });
    const server = new McpServer({ name: "ftp-deploy-mcp", version: VERSION }, {
      requestState: { verify: requestState.verify },
    });
    bindRequestLifecycle(server, requestLifecycle);
    registerTools(server, loaded, { i18n, mintRequestState: (payload, ctx) => requestState.mint(payload, ctx) });
    return server;
  }, { transport: requestLifecycle, onerror: (error) => E(error?.stack || error) });

  let closing = false;
  const shutdown = async (code) => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
    process.exit(code);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  // When the client closes stdin, the session is over.
  process.stdin.on("close", () => shutdown(0));

}

async function run(argv, i18n) {
  const { t } = i18n;
  const opts = parseArgs(argv, t);

  if (opts.flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (opts.flags.help) {
    const help = { setup: "help.setup", doctor: "help.doctor", evidence: "help.evidence", "import-filezilla": "help.import" }[opts._[0]] ?? "help.main";
    process.stdout.write(t(help, { version: VERSION }));
    return;
  }

  const sub = opts._[0];
  if (sub === "evidence") {
    const { runEvidence } = await import("./evidence.js");
    process.exitCode = await runEvidence(opts, i18n);
    return;
  }
  if (sub === "import-filezilla") {
    const { runImport } = await import("./filezilla.js");
    const code = runImport({
      file: opts.flags.file,
      out: opts.flags.out,
      force: opts.flags.force,
    }, undefined, i18n);
    process.exitCode = code;
    return;
  }
  if (sub === "setup") {
    // Lazy-import so pure server startup never pulls in readline/adapters.
    const { runSetup } = await import("./setup.js");
    process.exitCode = await runSetup(argv, i18n);
    return;
  }
  if (sub === "doctor") {
    const { runDoctor } = await import("./setup.js");
    process.exitCode = await runDoctor(argv, i18n);
    return;
  }
  if (sub) {
    E(t("cli.unknown", { command: sub }));
    E(t("help.main", { version: VERSION }));
    process.exitCode = 1;
    return;
  }

  await startServer(opts.flags.config, i18n);
}

async function main() {
  let i18n = createI18n(process.env.FTP_MCP_LANG === "fr" ? "fr" : "en");
  try {
    const selected = extractLanguage(process.argv.slice(2));
    i18n = createI18n(selected.locale);
    await run(selected.argv, i18n);
  } catch (err) {
    E(i18n.t("cli.fatal", { error: isAppError(err) ? renderError(err, i18n) : err && err.stack ? err.stack : err }));
    process.exitCode = 1;
  }
}
void main();
