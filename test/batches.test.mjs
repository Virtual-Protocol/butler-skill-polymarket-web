import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import * as pm from "../scripts/lib/pm.mjs";
import { recoverBatchSigner } from "../scripts/lib/batch.mjs";
import { OWNER, OWNER_KEY, WALLET, jsonResponse, fakeNet, rpcResult, word } from "./helpers/fake.mjs";

const SESSION = "0x1111111111111111111111111111111111111111";
const DEADLINE = 1765000000;
const NOW = DEADLINE - 3300;
const VALID_UNTIL = NOW + 4315 * 3600;
const CONDITION = `0x${"ab".repeat(32)}`;
const FIXTURES = new URL("./fixtures/batches/", import.meta.url);
const SERVER_FIXTURES = "/Users/steven/bevo/bevo-server/.claude/worktrees/polymarket-skill/tests/fixtures/polymarket-skill-batches/";
const KINDS = ["approvals", "autoRedeem", "redeem", "sessionKey", "sessionKeyRevoke", "withdrawToSelf"];

const ours = {
  approvals: () => pm.approvalsCalls(),
  autoRedeem: () => pm.autoRedeemCalls(),
  redeem: () => pm.redeemCalls(CONDITION),
  sessionKey: () => pm.sessionKeyCalls(WALLET, SESSION, VALID_UNTIL),
  sessionKeyRevoke: () => pm.sessionKeyRevokeCalls(WALLET, SESSION),
  withdrawToSelf: () => pm.withdrawToSelfCalls(1000000n, OWNER),
};

const fixtureText = (kind) => readFileSync(new URL(`${kind}.json`, FIXTURES), "utf8");
const built = (kind) => pm.batchTypedData({ wallet: WALLET, nonce: "7", deadline: DEADLINE, calls: ours[kind]() });
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

for (const kind of KINDS) {
  test(`${kind}: builder output equals the golden fixture byte for byte`, () => {
    assert.equal(`${JSON.stringify(built(kind), null, 2)}\n`, fixtureText(kind));
  });

  test(`${kind}: fixture equals bevo-server's copy when that checkout is present`, (t) => {
    const path = `${SERVER_FIXTURES}${kind}.json`;
    if (!existsSync(path)) return t.skip("bevo-server worktree not on this machine");
    assert.equal(fixtureText(kind), readFileSync(path, "utf8"));
  });
}

test("deposit wallet derivation gives the Step 0 wallet (beacon), and the old UUPS address apart", () => {
  assert.equal(pm.depositWalletOf(OWNER).toLowerCase(), WALLET);
  assert.equal(pm.legacyDepositWalletOf(OWNER), "0xE56eD4F079e1a184DAA790509e31AAa22FBee2c6");
});

test("withdraw pays only USDC.e to the given address (the Offramp reverts on native USDC), approve is exactly n", () => {
  const [approve, unwrap] = ours.withdrawToSelf();
  assert.equal(approve.target, pm.PUSD);
  assert.match(approve.data, /0{58}f4240$/);
  assert.equal(unwrap.target, pm.COLLATERAL_OFFRAMP);
  assert.ok(unwrap.data.toLowerCase().includes(pm.USDC_E.slice(2).toLowerCase()));
  assert.ok(!unwrap.data.toLowerCase().includes(pm.USDC.slice(2).toLowerCase()));
  assert.ok(unwrap.data.toLowerCase().includes(OWNER.slice(2).toLowerCase()));
  assert.throws(() => pm.withdrawToSelfCalls(0n, OWNER));
});

test("auto-claim is the server's 3-call shape with the site operator first", () => {
  const calls = ours.autoRedeem();
  assert.equal(calls.length, 3);
  assert.ok(calls[0].data.toLowerCase().includes(pm.AUTO_REDEEM_OPERATOR.slice(2).toLowerCase()));
  assert.deepEqual(calls.map((c) => c.target), [pm.CONTRACTS.conditionalTokens, pm.CONTRACTS.conditionalTokens, pm.CONTRACTS.positionManager]);
});

test("a signed Batch recovers to its signer", async () => {
  const owner = privateKeyToAccount(OWNER_KEY);
  const td = pm.batchTypedData({ wallet: pm.depositWalletOf(owner.address), nonce: "1", deadline: DEADLINE, calls: ours.autoRedeem() });
  const { EIP712Domain: _d, ...types } = td.types;
  const sig = await owner.signTypedData({ ...td, types, message: { ...td.message, nonce: 1n, deadline: BigInt(DEADLINE), calls: td.message.calls.map((c) => ({ ...c, value: 0n })) } });
  assert.equal(await recoverBatchSigner(td, sig), owner.address);
});

async function sdk() {
  const client = await import("@polymarket/client");
  const actions = await import("@polymarket/client/actions");
  return { ...client, actions };
}

test("our calls and Batch wrapper equal @polymarket/client's own output", async () => {
  const { actions, production, erc20ApprovalCall, erc1155ApprovalForAllCall, ctfRedeemPositionsCall, authorizeSessionSignerCall, revokeSessionSignerCall } =
    await sdk();
  const c = production.contracts;
  const MAX = 2n ** 256n - 1n;
  const sdkCalls = {
    approvals: [
      ...[c.standardExchange, c.negRiskExchange, c.collateralAdapter, c.negRiskCollateralAdapter, c.protocolV2Router, c.exchangeV3, c.perpsDepositContract].map((s) =>
        erc20ApprovalCall(c.collateralToken, s, MAX),
      ),
      ...[c.standardExchange, c.negRiskExchange, c.collateralAdapter, c.negRiskCollateralAdapter, c.autoRedeemOperator, c.binaryModule, c.negRiskModule].map((o) =>
        erc1155ApprovalForAllCall(c.conditionalTokens, o, true),
      ),
      ...[c.protocolV2Router, c.exchangeV3, c.autoRedeemOperator].map((o) => erc1155ApprovalForAllCall(c.positionManager, o, true)),
    ],
    redeem: [ctfRedeemPositionsCall(c.collateralAdapter, c.collateralToken, CONDITION)],
    sessionKey: [authorizeSessionSignerCall(WALLET, SESSION, BigInt(VALID_UNTIL))],
    sessionKeyRevoke: [revokeSessionSignerCall(WALLET, SESSION)],
  };
  for (const [name, a] of Object.entries(pm.CONTRACTS)) assert.equal(a, c[name], name);
  const realNow = Date.now;
  Date.now = () => (DEADLINE - 600) * 1000;
  try {
    for (const kind of KINDS) {
      const calls = sdkCalls[kind] ?? ours[kind]().map((x) => ({ to: x.target, data: x.data }));
      const fake = {
        account: { signer: OWNER, wallet: WALLET, signerType: "OWNER", walletType: 3 },
        environment: production,
        relayer: { get: async () => ({ address: OWNER, nonce: "7" }) },
      };
      const gen = actions.buildDepositWalletExecuteRequest(fake, calls);
      const first = await gen.next();
      assert.equal(first.value.kind, "signGaslessTypedData");
      assert.deepEqual(plain(first.value.payload), JSON.parse(fixtureText(kind)), kind);
    }
  } finally {
    Date.now = realNow;
  }
});

test("relayer bodies equal the SDK's: session-key grant and an approvals Batch", async () => {
  const { createSecureClient, relayerApiKey, production } = await sdk();
  const { privateKey } = await import("@polymarket/client/viem");
  const owner = privateKeyToAccount(OWNER_KEY);
  const wallet = pm.depositWalletOf(owner.address);
  const relayer = { apiKey: "relayer-key-1", address: owner.address };
  const creds = { key: "00000000-1111-2222-3333-444444444444", secret: Buffer.from("x".repeat(32)).toString("base64"), passphrase: "pp" };
  const T = 1765000000123;
  let validUntil = null;
  const seen = [];
  const fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.method === "GET" ? null : await req.text();
    seen.push({ method: req.method, path: url.pathname, headers: Object.fromEntries(req.headers), body });
    if (url.pathname === "/auth/api-keys") return jsonResponse({ apiKeys: [creds.key] });
    if (url.pathname === "/deployed") return jsonResponse({ deployed: true });
    if (url.pathname === "/v1/account/transactions/params") return jsonResponse({ address: owner.address, nonce: "7" });
    if (url.pathname === "/v1/session-signers/authorizations") {
      validUntil = Number(JSON.parse(body).validUntil);
      return jsonResponse({ status: "SUBMITTED", transactionId: "tx-1", transactionHash: null });
    }
    if (url.pathname === "/submit") return jsonResponse({ state: "STATE_NEW", transactionID: "tx-2", transactionHash: null });
    if (url.pathname.startsWith("/v1/account/transactions/")) {
      return jsonResponse({ transaction_id: url.pathname.split("/").pop(), state: "STATE_CONFIRMED", transaction_hash: `0x${"ef".repeat(32)}`, error_msg: null });
    }
    if (url.pathname === "/v1/user/session-signers") return jsonResponse({ wallet, signers: [{ address: "0x1111111111111111111111111111111111111111", scopes: ["CLOB"], validUntil }] });
    if (url.host.includes("rpc") || url.host.includes("drpc")) {
      return new Response(JSON.stringify(JSON.parse(body).map((x) => ({ jsonrpc: "2.0", id: x.id, result: word(0) }))), { headers: { "content-type": "application/json" } });
    }
    return jsonResponse({ error: `unhandled ${url.pathname}` }, 404);
  };
  const realNow = Date.now;
  Date.now = () => T;
  try {
    const client = await createSecureClient({ signer: privateKey(OWNER_KEY), wallet, credentials: creds, apiKey: relayerApiKey({ key: relayer.apiKey, address: owner.address }), fetch, environment: production });
    await client.authorizeSessionKey({ address: SESSION, scopes: ["CLOB"], idempotencyKey: "k-1" }).catch(() => null);
    await client.setupTradingApprovals().catch(() => null);
  } finally {
    Date.now = realNow;
  }
  const grant = seen.find((s) => s.path === "/v1/session-signers/authorizations");
  const submit = seen.find((s) => s.path === "/submit");
  assert.ok(grant && submit, "the SDK reached both relayer writes");
  const g = JSON.parse(grant.body);
  const tdGrant = pm.batchTypedData({ wallet, nonce: g.nonce, deadline: g.deadline, calls: pm.sessionKeyCalls(wallet, SESSION, g.validUntil) });
  assert.equal(await recoverBatchSigner(tdGrant, g.signature), owner.address);
  const net = fakeNet(async (call) => jsonResponse({ status: "SUBMITTED", transactionId: "tx-1" }));
  await pm.authorizeSession(net, relayer, { typedData: tdGrant, signature: g.signature, sessionSigner: SESSION, validUntil: g.validUntil, idempotencyKey: "k-1" });
  assert.deepEqual(JSON.parse(net.calls[0].body), g);
  assert.equal(net.calls[0].headers["Idempotency-Key"], grant.headers["idempotency-key"]);
  assert.equal(net.calls[0].headers.RELAYER_API_KEY, grant.headers.relayer_api_key);
  assert.equal(net.calls[0].headers.RELAYER_API_KEY_ADDRESS, grant.headers.relayer_api_key_address);
  const s = JSON.parse(submit.body);
  const tdApprovals = pm.batchTypedData({ wallet, nonce: s.nonce, deadline: s.depositWalletParams.deadline, calls: pm.approvalsCalls() });
  assert.equal(await recoverBatchSigner(tdApprovals, s.signature), owner.address);
  const net2 = fakeNet(async () => jsonResponse({ state: "STATE_NEW", transactionID: "tx-2" }));
  await pm.submitBatch(net2, relayer, { from: owner.address, typedData: tdApprovals, signature: s.signature, metadata: s.metadata });
  assert.deepEqual(JSON.parse(net2.calls[0].body), s);
});

test("setup state reads which approvals are missing from one RPC batch", async () => {
  const net = fakeNet(async (call) =>
    rpcResult(call, (c, i) => {
      if (c.method === "eth_getCode") return "0x6001";
      if (i === 1) return word(0);
      return i <= 7 ? word(2n ** 256n - 1n) : word(1);
    }),
  );
  const st = await pm.readSetupState(net, WALLET);
  assert.equal(st.deployed, true);
  assert.equal(st.missing.erc20.length, 1);
  assert.equal(st.missing.erc1155.length, 0);
  assert.equal(st.autoClaim, true);
  assert.deepEqual(pm.approvalsCalls(st.missing).length, 1);
});

test("a Batch is signed once per key: a retry after a lost submit resends the same signature, never a new one", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runBatch } = await import("../scripts/lib/batch.mjs");
  process.env.HOME = mkdtempSync(join(tmpdir(), "pm-batch-"));
  const owner = privateKeyToAccount(OWNER_KEY);
  const wallet = pm.depositWalletOf(owner.address);
  let signs = 0;
  let submits = 0;
  let nonce = "4";
  const sign = async (td) => {
    signs++;
    const { EIP712Domain: _d, ...types } = td.types;
    const signature = await owner.signTypedData({ ...td, types, message: { ...td.message, nonce: BigInt(td.message.nonce), deadline: BigInt(td.message.deadline), calls: td.message.calls.map((c) => ({ ...c, value: 0n })) } });
    return { signature };
  };
  const bodies = [];
  const net = fakeNet(async (call) => {
    if (call.path === "/v1/account/transactions/params") return jsonResponse({ address: owner.address, nonce });
    if (call.path === "/submit") {
      submits++;
      bodies.push(call.body);
      if (submits === 1) return Object.assign(new Error("lost"), { name: "ProxyError", code: "proxy_upstream_timeout", sent: "unknown" });
      return jsonResponse({ state: "STATE_NEW", transactionID: "tx-9" });
    }
    if (call.path === "/v1/account/transactions/tx-9") return jsonResponse({ transaction_id: "tx-9", state: "STATE_CONFIRMED", transaction_hash: `0x${"aa".repeat(32)}` });
    return jsonResponse({}, 404);
  });
  const args = { signerMod: null, net, relayer: { apiKey: "k", address: owner.address }, owner: owner.address, wallet, kind: "autoRedeem", calls: pm.autoRedeemCalls(), key: "rb-1", metadata: "m", sign };
  await assert.rejects(runBatch(args), (e) => e.code === "VENUE_DOWN");
  const done = await runBatch(args);
  assert.equal(done.state, "confirmed");
  assert.equal(signs, 1);
  assert.equal(submits, 2);
  assert.equal(bodies[0], bodies[1]);
  const again = await runBatch(args);
  assert.equal(again.state, "confirmed");
  assert.equal(submits, 2);

  submits = 0;
  signs = 0;
  const args2 = { ...args, key: "rb-2" };
  await assert.rejects(runBatch(args2));
  nonce = "5";
  const consumed = await runBatch(args2);
  assert.equal(consumed.state, "consumed");
  assert.equal(signs, 1);
  assert.equal(submits, 1);
});
