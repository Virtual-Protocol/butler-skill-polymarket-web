import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVenueArgs, precheck, withdraw } from "../scripts/lib/venue.mjs";
import { readPortfolio, toPortfolio } from "../scripts/lib/portfolio.mjs";
import { OWNER, TOKEN, fakeNet, jsonResponse, rpcResult, word } from "./helpers/fake.mjs";

process.env.HOME = mkdtempSync(join(tmpdir(), "pm-venue-"));

const POSITIONS = {
  data: [
    { token_id: TOKEN, condition_id: `0x${"cd".repeat(32)}`, slug: "btc-up", title: "BTC up today?", outcome: "Yes", current_size: "10", avg_price: "0.4", current_price: "0.5", current_value: "5", redeemable: false },
    { token_id: "123", condition_id: `0x${"ef".repeat(32)}`, slug: "old", title: "Old market", outcome: "No", current_size: "3", avg_price: "0.6", current_price: "0", current_value: "0", redeemable: true },
  ],
};

function venueNet({ cash = 7_250_000, code = "0x6001", positions = POSITIONS } = {}) {
  return fakeNet(async (call) => {
    if (call.host.includes("rpc")) return rpcResult(call, (c) => (c.method === "eth_getCode" ? code : word(cash)));
    if (call.path === "/v2/positions") return jsonResponse(positions);
    return jsonResponse({ error: "no route" }, 404);
  });
}

function parsePrecheckShape(out) {
  assert.equal(out.venue, "polymarket");
  assert.equal(out.readable, true);
  assert.equal(typeof out.freeUsd, "number");
  assert.equal(typeof out.inTransitUsd, "number");
  for (const p of out.positions) {
    assert.equal(typeof p.key, "string");
    assert.equal(typeof p.title, "string");
    assert.equal(typeof p.closable, "boolean");
  }
  assert.deepEqual(out.orders, []);
}

test("precheck: cash, open positions; a lost $0 position is information only", async () => {
  const out = await precheck({ address: OWNER, net: venueNet() });
  parsePrecheckShape(out);
  assert.equal(out.freeUsd, 7.25);
  assert.equal(out.positions.length, 1);
  assert.equal(out.positions[0].key, TOKEN);
  assert.equal(out.held.length, 1);
});

test("precheck: an undeployed wallet with no cash is empty; a Solana wallet is empty", async () => {
  const out = await precheck({ address: OWNER, net: venueNet({ cash: 0, code: "0x", positions: { data: [] } }) });
  assert.deepEqual([out.freeUsd, out.positions.length], [0, 0]);
  const sol = await precheck({ address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", net: venueNet() });
  assert.equal(sol.readable, true);
});

test("precheck: a failed read is unreadable, never a guess", async () => {
  const net = fakeNet(async () => jsonResponse({}, 500));
  const out = await precheck({ address: OWNER, net });
  assert.equal(out.readable, false);
});

const noKeySigner = {
  venueCredentialName: (l, w) => `${l}.${w.toLowerCase()}`,
  getSecret: async () => ({ status: "not_found" }),
  agentKey: async () => null,
};

test("withdraw --cash keeps positions and refuses the cash without a sign-in; --all never trades without a key", async () => {
  const cash = await withdraw({ address: OWNER, everything: false, net: venueNet(), signerMod: noKeySigner });
  assert.equal(cash.venue, "polymarket");
  assert.equal(cash.mode, "cash");
  assert.equal(cash.kept.find((k) => k.key === TOKEN).reason, "position_kept");
  assert.equal(cash.kept.find((k) => k.key === "cash").reason, "refused");
  const all = await withdraw({ address: OWNER, everything: true, net: venueNet(), signerMod: noKeySigner });
  assert.equal(all.mode, "all");
  assert.equal(all.kept.find((k) => k.key === TOKEN).reason, "close_failed");
  assert.deepEqual(all.moved, []);
});

test("withdraw runs only for the pinned wallet", () => {
  delete process.env.BEVO_SIGNER_ADDRESS;
  assert.throws(() => parseVenueArgs(["withdraw", "--address", OWNER, "--all"]));
  process.env.BEVO_SIGNER_ADDRESS = OWNER;
  assert.equal(parseVenueArgs(["withdraw", "--walletid", "w1", "--address", OWNER, "--all"]).everything, true);
  assert.throws(() => parseVenueArgs(["withdraw", "--address", OWNER]));
  assert.equal(parseVenueArgs(["precheck", "--address", OWNER, "--json"]).cmd, "precheck");
});

test("portfolio/v1: cash is available, value is positions plus cash, lost rows left out", async () => {
  const p = toPortfolio({
    wallet: OWNER,
    asOf: "2026-12-08T00:00:00.000Z",
    cashUsd: 2,
    positions: [
      { tokenId: TOKEN, slug: "btc-up", title: "BTC up today?", outcome: "Yes", shares: 10, avgPrice: 0.4, price: 0.5, valueUsd: 5, redeemable: false },
      { tokenId: "9", slug: "x", title: "X", outcome: "No", shares: 1, avgPrice: 0.5, price: 0, valueUsd: 0, redeemable: true },
    ],
  });
  assert.deepEqual(Object.keys(p).sort(), ["asOf", "availableUsd", "currency", "orders", "positions", "valueUsd", "wallet"]);
  assert.equal(p.valueUsd, 7);
  assert.equal(p.availableUsd, 2);
  assert.equal(p.positions.length, 1);
  assert.equal(p.positions[0].pnlUsd, 1);
  assert.equal(p.positions[0].unit, "shares");
  const allowed = ["id", "market", "outcome", "side", "size", "unit", "entryPrice", "markPrice", "valueUsd", "pnlUsd", "details"];
  for (const k of Object.keys(p.positions[0])) assert.ok(allowed.includes(k), k);
});

test("portfolio: a wallet that never used Polymarket is not_used", async () => {
  const r = await readPortfolio(OWNER, venueNet({ cash: 0, code: "0x", positions: { data: [] } }));
  assert.equal(r.status, "not_used");
  const d = await readPortfolio(OWNER, venueNet());
  assert.equal(d.status, "done");
  assert.equal(d.data.wallet, OWNER);
});

test("Data API calls never carry the user agent node", async () => {
  const net = venueNet();
  await readPortfolio(OWNER, net);
  const data = net.calls.find((c) => c.host === "data-api.polymarket.com");
  assert.ok(data);
  assert.notEqual(String(data.headers["user-agent"]).toLowerCase(), "node");
  assert.equal(data.kind, "direct");
});

test("teardown in a blocked country still tries to sell; a region refusal keeps the position not_closable", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const { SESSION_KEY } = await import("./helpers/fake.mjs");
  const session = privateKeyToAccount(SESSION_KEY);
  let posts = 0;
  const net = fakeNet(
    async (call) => {
      if (call.host.includes("rpc")) return rpcResult(call, (c) => (c.method === "eth_getCode" ? "0x6001" : word(10_000_000)));
      if (call.path === "/v2/positions") return jsonResponse({ data: [POSITIONS.data[0]] });
      if (call.path === "/api/geoblock") return jsonResponse({ blocked: true, country: "US", region: "NY" });
      if (call.path === "/book") return jsonResponse({ bids: [{ price: "0.40", size: "100" }], asks: [{ price: "0.5", size: "100" }], tick_size: "0.01", neg_risk: false });
      if (call.path === "/order") return (posts++, jsonResponse({ error: "Trading restricted in your region" }, 403));
      if (call.path === "/v1/account/transactions/params") return jsonResponse({ address: OWNER, nonce: "3" });
      return jsonResponse({ error: "no route" }, 404);
    },
    { country: "US" },
  );
  const vault = {
    relayer: { apiKey: "rk", address: OWNER },
    clob: { apiKey: "ck", secret: Buffer.from("x".repeat(32)).toString("base64"), passphrase: "pp", address: session.address },
  };
  const signerMod = {
    venueCredentialName: (l, w) => `${l}.${w.toLowerCase()}`,
    getSecret: async () => ({ status: "ok", value: JSON.stringify(vault), etag: "e" }),
    agentKey: async () => ({ address: session.address, signerWallet: OWNER, signTypedData: (td) => session.signTypedData(td) }),
  };
  const PATH = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const out = await withdraw({ address: OWNER, everything: true, net, signerMod });
    assert.equal(posts, 1);
    assert.equal(out.kept.find((k) => k.key === TOKEN).reason, "not_closable");
    assert.ok(out.kept.find((k) => k.key === "cash"));
  } finally {
    process.env.PATH = PATH;
  }
});
