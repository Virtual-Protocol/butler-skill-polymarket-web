import { appendFileSync, readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";

const state = JSON.parse(readFileSync(process.env.PM_FAKE_STATE, "utf8"));
const log = (entry) => appendFileSync(process.env.PM_FAKE_LOG, `${JSON.stringify(entry)}\n`);

export const AGENT_KEY_STORE = "vault";
export const SESSION_WALLET_DEFAULT = true;

const reply = (r) => new Response(JSON.stringify(r.json ?? null), { status: r.status ?? 200, headers: { "content-type": "application/json" } });

function route(kind, url, init) {
  const u = new URL(url);
  log({ kind, method: init?.method ?? "GET", host: u.host, path: u.pathname });
  if (u.host.includes("rpc")) {
    const batch = JSON.parse(init.body);
    return new Response(
      JSON.stringify(batch.map((c) => ({ jsonrpc: "2.0", id: c.id, result: c.method === "eth_getCode" ? "0x6001" : `0x${BigInt(state.rpcWord ?? 0).toString(16).padStart(64, "0")}` }))),
      { headers: { "content-type": "application/json" } },
    );
  }
  const hit = (state.routes ?? []).find((r) => r.kind === kind && u.pathname.startsWith(r.path));
  return reply(hit ?? { status: 404, json: { error: "no route" } });
}

globalThis.fetch = async (url, init) => route("direct", String(url), init);

export async function proxyFetch(url, init = {}) {
  const res = route("proxy", url, init);
  res.proxy = { attempts: 1, bytes: 1, country: state.exitCountry ?? "MY", usage: null };
  return res;
}

export class ProxyError extends Error {}
export class VaultError extends Error {}

export function venueCredentialName(label, wallet) {
  return `${label}.${String(wallet).toLowerCase()}`;
}

export async function getSecret(name) {
  const value = state.vault?.[name];
  return value ? { status: "ok", value: JSON.stringify(value), etag: "e1" } : { status: "not_found" };
}

export async function updateSecret() {
  log({ kind: "vault-write" });
  return { status: "saved" };
}

export async function mainSigner() {
  return { address: state.owner, walletScope: "main", approval: "card", signTypedData: async () => "0x", sendTransaction: async () => ({ hash: null }) };
}

export async function agentKey({ label }) {
  const item = state.vault?.[venueCredentialName(label, state.owner)];
  if (!item?.agent_key) return null;
  const account = privateKeyToAccount(item.agent_key.secret);
  return {
    address: account.address,
    signerWallet: state.owner,
    walletScope: "main",
    signTypedData: (td) => account.signTypedData({ domain: td.domain, types: Object.fromEntries(Object.entries(td.types).filter(([k]) => k !== "EIP712Domain")), primaryType: td.primaryType, message: td.message }),
  };
}
