import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { OWNER, SECRETS, SESSION_KEY, TOKEN } from "./helpers/fake.mjs";
import { envelopeFromError, fromMicro, idempotencyKeyFrom, parseArgs, parsePrice, proxySkillError, toMicro, SkillError } from "../scripts/lib/common.mjs";
import * as pm from "../scripts/lib/pm.mjs";
import { computeNext, sessionHealth } from "../scripts/lib/vault.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SIGNER = fileURLToPath(new URL("./helpers/fake-signer.mjs", import.meta.url));
const session = privateKeyToAccount(SESSION_KEY);

function scenario(overrides = {}) {
  return {
    owner: OWNER,
    exitCountry: "MY",
    rpcWord: 50_000_000,
    vault: {
      [`polymarket.${OWNER.toLowerCase()}`]: {
        agent_key: { secret: SESSION_KEY, address: session.address },
        relayer: { apiKey: SECRETS.relayerKey, address: OWNER },
        clob: { apiKey: "clob-key-id", secret: SECRETS.clobSecret, passphrase: SECRETS.clobPassphrase, address: session.address },
        session: { address: session.address, validUntil: Math.floor(Date.now() / 1000) + 100 * 86400, scopes: ["CLOB"] },
      },
    },
    routes: [
      { kind: "proxy", path: "/api/geoblock", json: { blocked: false, country: "MY", region: "14" } },
      { kind: "direct", path: "/book", json: { bids: [{ price: "0.40", size: "100" }], asks: [{ price: "0.50", size: "100" }], tick_size: "0.01", neg_risk: false } },
      { kind: "proxy", path: "/order", json: { errorMsg: "", orderID: "0xabc", status: "matched", success: true, makingAmount: "2", takingAmount: "4", transactionsHashes: [] } },
    ],
    ...overrides,
  };
}

function run(script, args, state) {
  const dir = mkdtempSync(join(tmpdir(), "pm-script-"));
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(join(dir, "log.jsonl"), "");
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", script), ...args], {
    env: { PATH: process.env.PATH, HOME: dir, BEVO_SIGNER: SIGNER, PM_FAKE_STATE: join(dir, "state.json"), PM_FAKE_LOG: join(dir, "log.jsonl") },
    encoding: "utf8",
  });
  const lines = res.stdout.trim().split("\n");
  const calls = readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { out: JSON.parse(lines.at(-1)), stdout: res.stdout, lines, calls, code: res.status };
}

const noSecrets = (stdout) => {
  for (const s of [SESSION_KEY, SESSION_KEY.slice(2), SECRETS.clobSecret, SECRETS.clobPassphrase, SECRETS.relayerKey]) assert.ok(!stdout.includes(s), "a secret reached stdout");
};

test("bet.mjs places one FAK buy through the proxy and prints one envelope with no secret", () => {
  const r = run("bet.mjs", ["--token", TOKEN, "--usd", "2", "--idempotency-key", "e2e-bet-1"], scenario());
  assert.equal(r.lines.length, 1);
  assert.equal(r.out.ok, true, JSON.stringify(r.out));
  assert.equal(r.out.data.filledShares, 4);
  assert.equal(r.out.walletScope, "main");
  assert.equal(r.out.idempotencyKey, "e2e-bet-1");
  assert.ok(r.calls.some((c) => c.kind === "proxy" && c.path === "/order"));
  assert.ok(r.calls.every((c) => !(c.host === "clob.polymarket.com" && c.path === "/order" && c.kind === "direct")));
  noSecrets(r.stdout);
});

test("a geoblocked country refuses before any order and offers nothing else", () => {
  const state = scenario();
  state.routes[0] = { kind: "proxy", path: "/api/geoblock", json: { blocked: true, country: "US", region: "NY" } };
  state.exitCountry = "US";
  const r = run("bet.mjs", ["--token", TOKEN, "--usd", "2", "--idempotency-key", "e2e-bet-2"], state);
  assert.equal(r.out.ok, false);
  assert.equal(r.out.error.code, "GEOBLOCKED");
  assert.ok(!r.calls.some((c) => c.path === "/order" || c.path === "/book"));
  noSecrets(r.stdout);
});

test("Polymarket seeing another country than the exit refuses (EXIT_MISMATCH)", () => {
  const state = scenario();
  state.exitCountry = "SG";
  const r = run("bet.mjs", ["--token", TOKEN, "--usd", "2", "--idempotency-key", "e2e-bet-3"], state);
  assert.equal(r.out.error.code, "EXIT_MISMATCH");
  assert.ok(!r.calls.some((c) => c.path === "/order"));
});

function blocked(state, country = "US") {
  state.routes[0] = { kind: "proxy", path: "/api/geoblock", json: { blocked: true, country, region: "" } };
  state.exitCountry = country;
  return state;
}

test("blocked country: a sell is still sent through the proxy and Polymarket decides", () => {
  const r = run("sell.mjs", ["--token", TOKEN, "--all", "--idempotency-key", "e2e-sell-blocked"], blocked(scenario()));
  assert.equal(r.out.ok, true, JSON.stringify(r.out));
  const orders = r.calls.filter((c) => c.path === "/order");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].kind, "proxy");
  noSecrets(r.stdout);
});

test("blocked country: Polymarket's region rejection of a sell is GEOBLOCKED, sent once", () => {
  const state = blocked(scenario());
  state.routes[2] = { kind: "proxy", path: "/order", status: 403, json: { error: "Trading restricted in your region, please refer to available regions" } };
  const r = run("sell.mjs", ["--token", TOKEN, "--all", "--idempotency-key", "e2e-sell-region"], state);
  assert.equal(r.out.ok, false);
  assert.equal(r.out.error.code, "GEOBLOCKED");
  assert.equal(r.out.data.sent, true);
  assert.equal(r.calls.filter((c) => c.path === "/order").length, 1);
});

test("a sell whose exit is not the owner's country is refused before any order", () => {
  const state = blocked(scenario(), "MY");
  state.exitCountry = "SG";
  const r = run("sell.mjs", ["--token", TOKEN, "--all", "--idempotency-key", "e2e-sell-exit"], state);
  assert.equal(r.out.error.code, "EXIT_MISMATCH");
  assert.ok(!r.calls.some((c) => c.path === "/order" || c.path === "/book"));
});

test("money scripts refuse to run without an idempotency key", () => {
  for (const [script, args] of [
    ["bet.mjs", ["--token", TOKEN, "--usd", "2"]],
    ["withdraw.mjs", ["--all"]],
    ["deposit.mjs", ["--amount", "5"]],
    ["setup.mjs", []],
  ]) {
    const r = run(script, args, scenario());
    assert.equal(r.out.error.code, "IDEMPOTENCY_KEY_REQUIRED", script);
    assert.equal(r.calls.length, 0, script);
  }
});

test("a bet bigger than the cash is refused before signing", () => {
  const r = run("bet.mjs", ["--token", TOKEN, "--usd", "80", "--idempotency-key", "e2e-bet-4"], scenario());
  assert.equal(r.out.error.code, "INSUFFICIENT_CASH");
  assert.ok(!r.calls.some((c) => c.path === "/order"));
});

test("no trading key means NEEDS_SETUP, never a key printed", () => {
  const state = scenario();
  delete state.vault[`polymarket.${OWNER.toLowerCase()}`].agent_key;
  const r = run("sell.mjs", ["--token", TOKEN, "--all", "--idempotency-key", "e2e-sell-1"], state);
  assert.equal(r.out.error.code, "NEEDS_SETUP");
  noSecrets(r.stdout);
});

test("args: flags, booleans, unknown and repeated options", () => {
  assert.deepEqual(parseArgs(["--usd", "2", "--all"], { usd: { type: "string" }, all: { type: "boolean" } }), { usd: "2", all: true });
  assert.throws(() => parseArgs(["--nope"], {}), (e) => e.code === "BAD_ARGS");
  assert.throws(() => parseArgs(["--usd", "1", "--usd", "2"], { usd: { type: "string" } }), (e) => e.code === "BAD_ARGS");
  assert.throws(() => parseArgs(["positional"], {}), (e) => e.code === "BAD_ARGS");
});

test("idempotency key is required for money and validated", () => {
  assert.throws(() => idempotencyKeyFrom({}, "bet"), (e) => e.code === "IDEMPOTENCY_KEY_REQUIRED");
  assert.throws(() => idempotencyKeyFrom({ "idempotency-key": "bad key" }, "bet"), (e) => e.code === "BAD_ARGS");
  assert.equal(idempotencyKeyFrom({ "idempotency-key": "pm-bet-1208-1030" }, "bet"), "pm-bet-1208-1030");
});

test("prices and micro amounts", () => {
  assert.equal(parsePrice("0.42", "max-price"), 0.42);
  assert.throws(() => parsePrice("1.2", "max-price"));
  assert.equal(toMicro(1.23), 1_230_000n);
  assert.equal(fromMicro(1_230_000n), 1.23);
});

test("signer and vault errors map to the plan's codes", () => {
  const e = (code) => Object.assign(new Error("x"), { code });
  assert.equal(envelopeFromError(e("approval_rejected")).error.code, "OWNER_DECLINED");
  assert.equal(envelopeFromError(e("IDEMPOTENCY_KEY_REUSED")).error.code, "KEY_REUSED");
  assert.equal(envelopeFromError(e("vault_conflict")).error.code, "VAULT_UNAVAILABLE");
  assert.equal(envelopeFromError(Object.assign(new Error("v"), { name: "VaultError", code: "unavailable" })).error.code, "VAULT_UNAVAILABLE");
  const pending = envelopeFromError(Object.assign(new Error("p"), { name: "PendingOwnerAction", resumable: true, key: "k:1", approvalId: "a1", resumeCommand: "node x" }));
  assert.equal(pending.ok, true);
  assert.equal(pending.status, "pending_owner_signature");
  assert.equal(pending.data.resume, "node x");
});

test("proxy errors keep whether anything was sent", () => {
  const p = (code, sent, httpStatus = null) => proxySkillError({ name: "ProxyError", code, sent, httpStatus, message: code });
  assert.equal(p("proxy_disabled", false).code, "PROXY_OFF");
  assert.equal(p("proxy_country_unknown", false).code, "COUNTRY_UNKNOWN");
  assert.equal(p("proxy_daily_cap", false).code, "RATE_LIMITED");
  assert.equal(p("proxy_upstream_timeout", "unknown").code, "VENUE_DOWN");
  assert.equal(p("proxy_upstream_timeout", "unknown").data.sent, "unknown");
  assert.equal(p("proxy_exit_unavailable", false).data.sent, false);
});

test("region: blocked, a different exit, or no country all refuse; open passes", () => {
  assert.equal(pm.regionVerdict({ blocked: false, country: "MY", exitCountry: "MY" }), null);
  assert.equal(pm.regionVerdict({ blocked: true, country: "US", exitCountry: "US" }).code, "GEOBLOCKED");
  assert.equal(pm.regionVerdict({ blocked: true, country: "SG", exitCountry: "SG" }).code, "GEOBLOCKED");
  assert.equal(pm.regionVerdict({ blocked: false, country: "MY", exitCountry: "SG" }).code, "EXIT_MISMATCH");
  assert.equal(pm.regionVerdict({ blocked: false, country: "MY", exitCountry: null }).code, "COUNTRY_UNKNOWN");
  assert.equal(pm.regionVerdict({ blocked: true, country: "US", exitCountry: "US" }, { allowBlocked: true }), null);
  assert.equal(pm.regionVerdict({ blocked: true, country: "US", exitCountry: "SG" }, { allowBlocked: true }).code, "EXIT_MISMATCH");
  assert.equal(pm.regionVerdict({ blocked: true, country: null, exitCountry: "US" }, { allowBlocked: true }).code, "COUNTRY_UNKNOWN");
});

test("sign-in: only polymarket.com's own six-field message is signed", () => {
  const msg = [
    "polymarket.com wants you to sign in with your Ethereum account:",
    OWNER,
    "",
    "Welcome to Polymarket! Sign to connect.",
    "",
    "URI: https://polymarket.com",
    "Version: 1",
    "Chain ID: 137",
    "Nonce: abcDEF123456",
    "Issued At: 2026-12-08T07:00:00.000Z",
    "Expiration Time: 2026-12-08T07:15:00.000Z",
  ].join("\n");
  assert.equal(pm.checkSignIn(msg, OWNER), true);
  assert.equal(pm.checkSignIn(msg.replace("polymarket.com wants", "evil.com wants"), OWNER), false);
  assert.equal(pm.checkSignIn(msg.replace("Chain ID: 137", "Chain ID: 1"), OWNER), false);
  assert.equal(pm.checkSignIn(`${msg}\nResources:`, OWNER), false);
  assert.equal(pm.checkSignIn(msg, "0x0000000000000000000000000000000000000001"), false);
});

test("HMAC equals the SDK's buildHmacSignature", async () => {
  const { buildHmacSignature } = await import("@polymarket/client");
  const secret = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  for (const body of [undefined, '{"a":1}']) {
    assert.equal(pm.hmacSignature(secret, 1765000000, "POST", "/order", body), await buildHmacSignature(secret, 1765000000, "POST", "/order", body));
  }
});

test("session health: missing, expired, expiring and fine", () => {
  const agent = { address: "0xAbC0000000000000000000000000000000000001" };
  const now = 1_800_000_000_000;
  const at = (days) => ({ session: { address: agent.address.toLowerCase(), validUntil: Math.floor(now / 1000) + days * 86400 } });
  assert.equal(sessionHealth({}, agent, now).code, "NEEDS_SETUP");
  assert.equal(sessionHealth(at(-1), agent, now).code, "SESSION_EXPIRED");
  assert.equal(sessionHealth(at(10), agent, now).code, "SESSION_EXPIRING");
  assert.equal(sessionHealth(at(100), agent, now).code, "SESSION_OK");
  assert.equal(sessionHealth(at(100), null, now).ok, false);
});

test("status next step, in setup order", () => {
  const ok = { ok: true, code: "SESSION_OK", daysLeft: 100 };
  const base = { relayerKey: true, deployed: true, approvalsOk: true, session: ok, clob: true, autoClaim: true, cashUsd: 10, needUsd: 2 };
  assert.equal(computeNext({ ...base, relayerKey: false }).step, "relayer_key");
  assert.equal(computeNext({ ...base, deployed: false }).step, "account");
  assert.equal(computeNext({ ...base, approvalsOk: false }).step, "approvals");
  assert.equal(computeNext({ ...base, session: { ok: false, code: "SESSION_EXPIRED" } }).code, "SESSION_EXPIRED");
  assert.equal(computeNext({ ...base, clob: false }).step, "clob");
  const dep = computeNext({ ...base, cashUsd: 0.5, needUsd: 2 });
  assert.equal(dep.status, "needs_deposit");
  assert.equal(dep.suggestedDepositUsd, 3);
  assert.equal(computeNext({ ...base, session: { ok: true, code: "SESSION_EXPIRING", daysLeft: 5 } }).code, "SESSION_EXPIRING");
  assert.equal(computeNext(base).status, "ready");
});

test("an unknown error never leaks a stack", () => {
  const env = envelopeFromError(new TypeError("boom"));
  assert.equal(env.error.code, "UNEXPECTED");
  assert.ok(!JSON.stringify(env).includes("common.mjs"));
  assert.ok(new SkillError("X", "y") instanceof Error);
});
