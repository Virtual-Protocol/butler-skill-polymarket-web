import {
  KEY_FLAGS,
  SkillError,
  badArgs,
  floorCents,
  fromMicro,
  idempotencyKeyFrom,
  loadSigner,
  okEnvelope,
  parseArgs,
  parseUsdAmount,
  readCache,
  runScript,
  setWalletScope,
  toMicro,
} from "./lib/common.mjs";
import { USDC_E, acpToBaseCommand, depositWalletOf, netFrom, readBalances, withdrawToSelfCalls } from "./lib/pm.mjs";
import { batchStatus, publicBatch, runBatch } from "./lib/batch.mjs";
import { readItem, relayerReady } from "./lib/vault.mjs";

await runScript(async () => {
  const args = parseArgs(process.argv.slice(2), { ...KEY_FLAGS, amount: { type: "string" }, all: { type: "boolean" } });
  if ((args.amount === undefined) === !args.all) throw badArgs("pass --amount N or --all");
  const key = idempotencyKeyFrom(args, "withdraw");
  const signerMod = await loadSigner();
  const net = netFrom(signerMod);
  const probe = await signerMod.mainSigner({ idempotencyKey: `${key}:probe` });
  setWalletScope(probe.walletScope);
  const owner = probe.address;
  const wallet = depositWalletOf(owner);
  const { value } = await readItem(signerMod, owner);
  if (!relayerReady(value, owner)) {
    throw new SkillError("NEEDS_SETUP", "Polymarket sign-in is missing for this wallet.", { hint: "Run setup.mjs first.", status: "needs_setup" });
  }
  const batchKey = `${key}:withdraw`;
  const prior = readCache("batches", batchKey);
  let amountMicro;
  if (prior) {
    amountMicro = BigInt(prior.amountMicro);
  } else {
    const { pusdMicro } = await readBalances(net, { wallet });
    const cash = fromMicro(pusdMicro);
    const want = args.all ? floorCents(cash) : parseUsdAmount(args.amount, "amount", 2);
    if (!(want > 0)) throw new SkillError("NOTHING_TO_WITHDRAW", "Polymarket holds no cash to withdraw.", { hint: "Sell positions first (sell.mjs).", data: { cashUsd: cash } });
    if (want > cash + 1e-9) {
      throw new SkillError("INSUFFICIENT_CASH", `Polymarket holds $${cash} cash; $${want} was asked.`, { hint: "Withdraw at most the cash (--all takes it all).", data: { cashUsd: cash } });
    }
    amountMicro = toMicro(want);
  }
  const rec = await runBatch({
    signerMod,
    net,
    relayer: value.relayer,
    owner,
    wallet,
    kind: "withdrawToSelf",
    calls: withdrawToSelfCalls(amountMicro, owner, USDC_E),
    key: batchKey,
    metadata: "Withdraw to the owner wallet",
    approval: probe.walletScope === "main" ? "card" : "auto",
    extra: { amountMicro: amountMicro.toString() },
    purpose: `Move $${fromMicro(amountMicro)} from Polymarket back to this wallet on Polygon`,
  });
  const status = batchStatus(rec);
  const amountUsd = fromMicro(amountMicro);
  return okEnvelope(status, {
    amountUsd,
    asset: "USDC.e",
    to: owner,
    chain: "polygon",
    batch: publicBatch(rec),
    offer: status === "done" ? acpToBaseCommand(amountUsd) : null,
    next:
      status === "done"
        ? "The USDC.e is in this wallet on Polygon. Offer to move it to Base with the offer command (same wallet, no recipient)."
        : status === "pending_owner_signature"
          ? "Tell the owner to approve the card, then run this same command again."
          : "Run this same command again in a minute; it never signs twice.",
  });
});
