#!/usr/bin/env node
// Checks the TLS certificate that each public LetAgents host serves on port 443,
// and exits 1 when a host has fewer than TLS_MIN_DAYS days left (default 21) or
// when the TLS handshake fails. It reads what the server sends, not the files on
// disk, so it also catches a renewal that nginx never loaded.
//
// Node verifies the chain and the host name with its bundled CA store, the same
// way the desktop app and the MCP package connect, so an expired or wrong
// certificate shows as a handshake failure here too.
//
// Usage: node scripts/check-tls-certificate-expiry.mjs [host ...]
// Env:   TLS_MIN_DAYS     alert threshold in whole days (default 21)
//        TLS_REPORT_FILE  optional path; the report is also written there

import { appendFileSync, writeFileSync } from "node:fs";
import tls from "node:tls";

const DEFAULT_HOSTS = ["letagents.chat", "www.letagents.chat", "x.letagents.chat"];
const DEFAULT_MIN_DAYS = 21;
const DAY_MS = 24 * 60 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

function readServedCertificate(host, port = 443) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true }, () => {
      const certificate = socket.getPeerCertificate();
      const validTo = new Date(certificate?.valid_to ?? "");
      if (Number.isNaN(validTo.getTime())) {
        finish({ host, error: "the server sent no readable certificate end date" });
        return;
      }
      finish({ host, validTo, issuer: certificate.issuer?.O ?? certificate.issuer?.CN ?? "unknown issuer" });
    });
    socket.setTimeout(HANDSHAKE_TIMEOUT_MS, () => {
      finish({ host, error: `no TLS handshake within ${HANDSHAKE_TIMEOUT_MS / 1000} s` });
    });
    socket.on("error", (error) => {
      finish({ host, error: `TLS handshake failed: ${error.code ?? error.message}` });
    });
  });
}

function describe(result, minDays, now) {
  if (result.error) {
    return { alert: true, line: `ALERT ${result.host}: ${result.error}` };
  }
  const daysLeft = Math.floor((result.validTo.getTime() - now) / DAY_MS);
  const expires = result.validTo.toISOString().replace(".000Z", "Z");
  const detail = `expires ${expires} (${daysLeft} days left, ${result.issuer})`;
  if (daysLeft < minDays) {
    return { alert: true, line: `ALERT ${result.host}: ${detail}; the minimum is ${minDays} days` };
  }
  return { alert: false, line: `OK    ${result.host}: ${detail}` };
}

async function main() {
  const minDaysText = process.env.TLS_MIN_DAYS?.trim() || String(DEFAULT_MIN_DAYS);
  const minDays = Number(minDaysText);
  if (!Number.isInteger(minDays) || minDays < 0) {
    console.error(`TLS_MIN_DAYS must be a whole number of days, not "${minDaysText}"`);
    process.exit(2);
  }
  const hosts = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_HOSTS;

  const now = Date.now();
  const results = await Promise.all(hosts.map((host) => readServedCertificate(host)));
  const described = results.map((result) => describe(result, minDays, now));
  const alerts = described.filter((entry) => entry.alert).length;

  const lines = described.map((entry) => entry.line);
  lines.push(
    alerts === 0
      ? `All ${hosts.length} certificates have at least ${minDays} days left.`
      : `${alerts} of ${hosts.length} hosts need attention. Check certbot renewals and that nginx serves the renewed certificate.`,
  );
  const report = `${lines.join("\n")}\n`;

  process.stdout.write(report);
  if (process.env.TLS_REPORT_FILE) {
    writeFileSync(process.env.TLS_REPORT_FILE, report);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### TLS certificate expiry\n\n\`\`\`\n${report}\`\`\`\n`);
  }
  process.exitCode = alerts === 0 ? 0 : 1;
}

await main();
