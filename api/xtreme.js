// Xtreme (beta): a 2x long on BTC, SOL or ETH for 1, 2 or 3 months, closed by
// itself at the end. The rules and the why are in xtreme-core.js.
//
//   GET  ?q=info                 markets, prices and costs (anyone)
//   GET  ?q=mine                 the signed-in wallet's Xtreme trades and closing days
//   POST ?q=open {coin, sol}     the trade, built by Jupiter for this wallet (unsigned)
//   POST ?q=relay {signed, action}  a signed trade or close, handed to Jupiter's keeper
//   POST ?q=schedule {coin, months} the close made in advance, for the wallet to sign (not send)
//   POST ?q=arm {id, signed}     keeps that signed close until its day
//   POST ?q=close {coin}         closes a trade now (unsigned, for the wallet)
//   GET  ?q=sweep                (cron) sends closes that are due and tidies up
//
// The laundry takes no fee on Xtreme and gives no prize for it.

import crypto from 'crypto';
import { put, head, get } from '@vercel/blob';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram, VersionedTransaction, SendTransactionError, NONCE_ACCOUNT_LENGTH } from '@solana/web3.js';
import { X_LEVERAGE, X_CYCLES, X_MARKETS, PERPS, JLP_POOL, USDC_MINT, X_MIN_SOL, X_KEEP_SOL, X_SLIPPAGE_BPS, dueAt, yearly } from '../xtreme-core.js';

const AUTH_SECRET = process.env.AUTH_SECRET || '';
const CRON_SECRET = process.env.CRON_SECRET || '';
const NETWORK = process.env.SOLANA_NETWORK || 'devnet';
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const RPC = String(process.env.MAINNET_RPC_URL || '').trim() || PUBLIC_RPC;
const JAPI = 'https://perps-api.jup.ag/v1';
const KEY = 'laundry/xtreme.json';
const LAMPORTS = 1e9;
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const isAddr = (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(a || ''));
// Every kept close has a nonce account that holds a small deposit of the
// laundry's until that close is over. So one wallet may hold only a few at a
// time (a trade per coin, plus ones still being tidied up), and all wallets
// together only so many. Past either number a new close is refused.
export const NONCES_PER_WALLET = 6, NONCES_IN_ALL = 100;
// One call at a time makes a nonce account. Another call takes that over only
// when the first must be dead: a call lives a minute, and its transaction can
// land for a little longer.
const MAKE_MS = 3 * 60e3;
// The sweep starts no new work after this long, so it is never cut off (at 60
// seconds) with something it did and has not written down.
const SWEEP_MS = 45e3;

// ---------------- base58, and the laundry's wallet (the nonce accounts' owner) ----------------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(str) {
  const bytes = [0];
  for (const ch of String(str)) {
    const v = B58.indexOf(ch); if (v < 0) return null;
    let carry = v;
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8; }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  for (const ch of String(str)) { if (ch === '1') bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
}
const b58 = (bytes) => { const d = [0]; for (const b of bytes) { let c = b; for (let i = 0; i < d.length; i++) { c += d[i] << 8; d[i] = c % 58; c = (c / 58) | 0; } while (c) { d.push(c % 58); c = (c / 58) | 0; } } let o = ''; for (const b of bytes) { if (b === 0) o += '1'; else break; } return o + d.reverse().map((x) => B58[x]).join(''); };
let HOUSE_KP;
function house() {
  if (HOUSE_KP !== undefined) return HOUSE_KP;
  const s = String(process.env.LAUNDRY_SECRET || '').trim();
  try { HOUSE_KP = s ? Keypair.fromSecretKey(b58decode(s)) : null; } catch { HOUSE_KP = null; }
  return HOUSE_KP;
}

// ---------------- connections ----------------
// Reads move on to the public node when the paid one turns them away or fails;
// a send moves on only when it was turned away at the door.
async function steadyFetch(_url, init = {}) {
  const send = /"method"\s*:\s*"sendTransaction"/.test(typeof init.body === 'string' ? init.body : '');
  let last;
  for (const u of [...new Set([RPC, PUBLIC_RPC])]) {
    try {
      const r = await fetch(u, { ...init, signal: AbortSignal.timeout(15000) });
      if (send ? [401, 402, 403, 429].includes(r.status) : (r.status === 429 || r.status >= 500 || [401, 402, 403].includes(r.status))) { last = r; continue; }
      return r;
    } catch (e) { if (send) throw e; last = e; }
  }
  if (last && typeof last.status === 'number') return last;
  throw last || new Error('no node');
}
let CONN = null;
const conn = () => (CONN ??= new Connection(RPC, { commitment: 'confirmed', fetch: steadyFetch, disableRetryOnRateLimit: true }));
async function japi(path, body) {
  const r = await fetch(JAPI + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) } : { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.message || j.error || 'perps api ' + r.status), { status: r.status, body: j });
  return j;
}

// ---------------- session and limits ----------------
const mac = (s) => crypto.createHmac('sha256', AUTH_SECRET).update(s).digest('base64url');
function safeEq(a, b) { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && crypto.timingSafeEqual(A, B); }
function ownerFromSession(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const [payload, tag] = t.split('.');
  if (!payload || !tag || !AUTH_SECRET || !safeEq(tag, mac('s:' + payload))) return null;
  try { const d = JSON.parse(Buffer.from(payload, 'base64url').toString()); return (d.exp && d.exp > Date.now()) ? d.owner : null; } catch { return null; }
}
const HITS = new Map();
function slowDown(key, max = 20) {
  const now = Date.now(), list = (HITS.get(key) || []).filter((t) => now - t < 60e3);
  if (list.length >= max) return true;
  list.push(now); HITS.set(key, list);
  if (HITS.size > 20000) HITS.clear();
  return false;
}
const kept = new Map();
async function cached(key, ms, fn) {
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = await fn();
  kept.set(key, { at: Date.now(), v });
  return v;
}

// ---------------- the store: closes kept until their day ----------------
async function readStore() {
  const r = await get(KEY, { access: 'private', useCache: false, abortSignal: AbortSignal.timeout(8000) });
  if (!r) return null;
  const text = await new Response(r.stream).text();
  const tag = String((r.blob && r.blob.etag) || '').replace(/^W\//, '') || (await head(KEY)).etag;
  return { store: JSON.parse(text), tag };
}
async function loadStore() {
  let got = await readStore();
  if (!got) {
    try { await put(KEY, JSON.stringify({ items: {} }), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: false, cacheControlMaxAge: 0 }); } catch {}
    got = await readStore();
    if (!got) throw new Error('The Xtreme store could not be read.');
  }
  return { store: Object.assign({ items: {} }, got.store), tag: got.tag };
}
// fn changes the store and returns true to write it (false: nothing to write). null: it kept losing its race.
async function patchStore(fn) {
  for (let i = 0; i < 6; i++) {
    try {
      const { store, tag } = await loadStore();
      if (!fn(store)) return false;
      await put(KEY, JSON.stringify(store), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 0, ifMatch: tag });
      return true;
    } catch { await new Promise((w) => setTimeout(w, 80 + Math.random() * 250 * (i + 1))); }
  }
  return null;
}

// ---------------- Jupiter's accounts ----------------
const PERPS_ID = new PublicKey(PERPS);
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PERPS_ID)[0];
const PERPETUALS = pda([Buffer.from('perpetuals')]);
const EVENT_AUTHORITY = pda([Buffer.from('__event_authority')]);
// A wallet's long on a coin: one account per wallet, coin and side, so one Xtreme per coin at a time.
export const positionPda = (owner, custody) => pda([Buffer.from('position'), new PublicKey(owner).toBuffer(), new PublicKey(JLP_POOL).toBuffer(), new PublicKey(custody).toBuffer(), new PublicKey(custody).toBuffer(), Buffer.from([1])]).toBase58();
const ata = (mint, owner) => PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(TOKEN).toBuffer(), mint.toBuffer()], new PublicKey(ATA_PROGRAM))[0];
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const DISC_DECREASE = crypto.createHash('sha256').update('global:create_decrease_position_market_request').digest().subarray(0, 8);
// The close request: the whole position, at whatever the price is then (a long's
// lowest price bound is 0), paid out in USDC to the owner's own USDC account.
export function closeRequestIx(owner, custody, counter) {
  const me = new PublicKey(owner), cust = new PublicKey(custody), usdc = new PublicKey(USDC_MINT);
  const position = new PublicKey(positionPda(owner, custody));
  const request = pda([Buffer.from('position_request'), position.toBuffer(), u64(counter), Buffer.from([2])]);
  const data = Buffer.concat([DISC_DECREASE, u64(0), u64(0), u64(0), Buffer.from([0]), Buffer.from([1, 1]), u64(counter)]);
  const k = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  return new TransactionInstruction({ programId: PERPS_ID, data, keys: [
    k(me, true, true), k(ata(usdc, me), true), k(PERPETUALS), k(new PublicKey(JLP_POOL)), k(position), k(request, true), k(ata(usdc, request), true),
    k(cust), k(cust), k(usdc), k(PERPS_ID), k(new PublicKey(TOKEN)), k(new PublicKey(ATA_PROGRAM)), k(SystemProgram.programId), k(EVENT_AUTHORITY), k(PERPS_ID),
  ] });
}
// The owner's USDC account, made if it isn't there (the close pays out into it).
const usdcAccountIx = (owner) => {
  const me = new PublicKey(owner), usdc = new PublicKey(USDC_MINT);
  return new TransactionInstruction({ programId: new PublicKey(ATA_PROGRAM), data: Buffer.from([1]), keys: [
    { pubkey: me, isSigner: true, isWritable: true }, { pubkey: ata(usdc, me), isSigner: false, isWritable: true }, { pubkey: me, isSigner: false, isWritable: false },
    { pubkey: usdc, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: new PublicKey(TOKEN), isSigner: false, isWritable: false },
  ] });
};
// The closing transaction, tied to a nonce of the laundry's: it never runs out,
// the owner pays its small fee and deposit when it's sent, and the laundry's
// wallet signs only the nonce's part, on the day.
export function closeTx(owner, custody, nonceKey, nonceValue, houseKey) {
  const counter = BigInt('0x' + crypto.randomBytes(8).toString('hex')) & ((1n << 63n) - 1n);
  const tx = new Transaction({ feePayer: new PublicKey(owner), nonceInfo: { nonce: nonceValue, nonceInstruction: SystemProgram.nonceAdvance({ noncePubkey: new PublicKey(nonceKey), authorizedPubkey: new PublicKey(houseKey) }) } });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 200_000 }), usdcAccountIx(owner), closeRequestIx(owner, custody, counter));
  const message = tx.serializeMessage();
  return { b64: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'), hash: crypto.createHash('sha256').update(message).digest('hex') };
}

// Jupiter's own transactions (trade and close now): paid by this wallet, and only Jupiter's programs.
// Some markets (SOL, 2026-10-12) post a signed price in the same transaction: Jupiter's price
// program (Doves) and Solana's built-in signature check come along.
const INSTANT_PROGRAMS = new Set(['ComputeBudget111111111111111111111111111111', ATA_PROGRAM, '11111111111111111111111111111111', TOKEN, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', PERPS, 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  'DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e', 'Ed25519SigVerify111111111111111111111111111']);
export function checkInstant(b64, owner) {
  try {
    const m = VersionedTransaction.deserialize(Buffer.from(String(b64 || ''), 'base64')).message;
    if (m.staticAccountKeys[0].toBase58() !== owner) return 'That isn’t this wallet’s trade.';
    if (m.compiledInstructions.some((i) => !INSTANT_PROGRAMS.has(m.staticAccountKeys[i.programIdIndex].toBase58()))) return 'That trade didn’t look right. Nothing was sent.';
    return null;
  } catch { return 'That isn’t a transaction.'; }
}
const sigOf = (b64) => { const raw = Buffer.from(b64, 'base64'); return b58(raw.subarray(1, 65)); };
// Plain words for Jupiter's refusals.
const plain = (e) => {
  const m = String((e && (e.message || (e.body && e.body.message))) || e || '');
  if (/insufficient|not enough|balance/i.test(m)) return 'Not enough SOL for that.';
  if (/too small|minimum/i.test(m)) return 'That’s too small for a trade. Try a bit more.';
  if (/slippage|price/i.test(m)) return 'The price moved. Try again.';
  return 'Couldn’t do that right now. Try again in a minute.';
};
// A real refusal of a kept close: the node tried it and it failed (or its
// signatures did). A busy node, a sick one or a lost answer is not a refusal:
// the close may still be good, so those never count against it.
const refusedClose = (e) => e instanceof SendTransactionError
  && /simulation failed|signature verification/i.test(String((e.transactionError && e.transactionError.message) || e.transactionMessage || ''));

// ---------------- reads ----------------
async function info() {
  return cached('xinfo', 60e3, async () => {
    const markets = [];
    for (const m of X_MARKETS) {
      const [pool, stats] = await Promise.all([japi('/pool-info?mint=' + m.mint), japi('/market-stats?mint=' + m.mint)]);
      markets.push({ sym: m.sym, price: Number(stats.price) || null, borrowYear: yearly(pool.longBorrowRatePercent), openFeePct: Number(pool.openFeePercent) || 0 });
    }
    return { on: true, beta: true, leverage: X_LEVERAGE, cycles: X_CYCLES, markets, minSol: X_MIN_SOL, keepSol: X_KEEP_SOL, autoClose: Boolean(house()) };
  });
}
// The wallet's open longs on Jupiter (any opened here or not), in plain numbers.
async function positionsOf(owner) {
  const d = await japi('/positions?walletAddress=' + owner);
  // An answer with no list in it (an error page, an empty reply) could not be
  // read. It is never "no trades": a kept close is ended on that word.
  if (!d || !Array.isArray(d.dataList)) throw new Error('Jupiter sent no list of trades');
  return d.dataList.filter((p) => p.side === 'long').map((p) => {
    const m = X_MARKETS.find((x) => x.mint === p.marketMint);
    return { position: p.positionPubkey, sym: m ? m.sym : '?', sizeUsd: Number(p.size) || 0, value: Number(p.value) || 0, entry: Number(p.entryPrice) || 0,
      mark: Number(p.markPrice) || 0, wipeout: Number(p.liquidationPrice) || 0, pnl: Number(p.pnlAfterFeesUsd) || 0, leverage: Number(p.leverage) || 0, opened: (Number(p.createdTime) || 0) * 1000 };
  });
}

// ---------------- the trade ----------------
async function buildOpen(owner, b) {
  const m = X_MARKETS.find((x) => x.sym === b.coin);
  if (!m) return { error: 'Pick a coin.' };
  const sol = Number(b.sol);
  if (!(sol >= X_MIN_SOL)) return { error: `Put in at least ${X_MIN_SOL} SOL.` };
  const lamports = Math.round(sol * LAMPORTS);
  if ((await positionsOf(owner)).some((p) => p.sym === m.sym)) return { error: `You already have a trade on ${m.sym}. Close it first, or wait for its closing day.` };
  const bal = await conn().getBalance(new PublicKey(owner));
  if (bal < lamports + Math.round((X_KEEP_SOL + 0.01) * LAMPORTS)) return { error: `Not enough SOL. Keep about ${X_KEEP_SOL} SOL in your wallet for the close later.` };
  let j;
  // (Jupiter's v1 names: the market's and collateral's mints; for a long the coin is its own collateral)
  try { j = await japi('/positions/increase', { walletAddress: owner, marketMint: m.mint, collateralMint: m.mint, inputMint: 'So11111111111111111111111111111111111111112', collateralTokenDelta: String(lamports), leverage: String(X_LEVERAGE), maxSlippageBps: String(X_SLIPPAGE_BPS), side: 'long' }); }
  catch (e) { console.warn('xtreme: open refused', String(e.message).slice(0, 160)); return { error: plain(e) }; }
  if (!j.serializedTxBase64) return { error: 'Couldn’t build that trade right now. Try again.' };
  const bad = checkInstant(j.serializedTxBase64, owner);
  if (bad) return { error: bad };
  if (j.positionPubkey !== positionPda(owner, m.custody)) return { error: 'That trade didn’t look right. Nothing was sent.' };
  const q = j.quote || {};
  return { tx: j.serializedTxBase64, position: j.positionPubkey, until: j.txMetadata ? j.txMetadata.lastValidBlockHeight : null,
    quote: { entry: Number(q.entryPriceUsd) || null, wipeout: Number(q.liquidationPriceUsd) || null, sizeUsd: Number(q.positionSizeUsd) || null, inUsd: Number(q.positionCollateralSizeUsd) || null, feesUsd: (Number(q.openFeeUsd) || 0) + (Number(q.priceImpactFeeUsd) || 0) } };
}
async function buildCloseNow(owner, b) {
  const m = X_MARKETS.find((x) => x.sym === b.coin);
  if (!m) return { error: 'Pick a coin.' };
  const position = positionPda(owner, m.custody);
  if (!(await positionsOf(owner)).some((p) => p.position === position)) return { error: 'No open trade on that coin.' };
  let j;
  try { j = await japi('/positions/decrease', { positionPubkey: position, desiredMint: USDC_MINT, collateralUsdDelta: '0', sizeUsdDelta: '0', entirePosition: true, maxSlippageBps: String(X_SLIPPAGE_BPS) }); }
  catch (e) { console.warn('xtreme: close refused', String(e.message).slice(0, 160)); return { error: plain(e) }; }
  if (!j.serializedTxBase64) return { error: 'Couldn’t build the close right now. Try again.' };
  const bad = checkInstant(j.serializedTxBase64, owner);
  if (bad) return { error: bad };
  return { tx: j.serializedTxBase64, until: j.txMetadata ? j.txMetadata.lastValidBlockHeight : null };
}
// A signed trade or close goes to Jupiter, whose keeper adds its signature and sends it.
async function relay(owner, signed, action, coin) {
  if (!['increase-position', 'decrease-position'].includes(action)) return { status: 400, body: { error: 'Unknown' } };
  const bad = checkInstant(signed, owner);
  if (bad) return { status: 400, body: { error: bad } };
  const sig = sigOf(signed);
  let r, j = {};
  try {
    r = await fetch(JAPI + '/transaction/execute', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, serializedTxBase64: signed }), signal: AbortSignal.timeout(40000) });
    j = await r.json().catch(() => ({}));
  } catch (e) {
    // no answer: it may have gone out, so the page watches the signature
    console.warn('xtreme: execute unclear', String(e && e.message).slice(0, 120));
    return { status: 200, body: { signature: sig, unsure: true } };
  }
  if (r.ok && j.txid) {
    // closed now: a close kept for later must never fire on a new trade in the same spot
    const m = action === 'decrease-position' && X_MARKETS.find((x) => x.sym === coin);
    if (m) await endKept(owner, positionPda(owner, m.custody), 'closed early').catch(() => {});
    return { status: 200, body: { signature: j.txid } };
  }
  console.warn('xtreme: execute refused', r.status, JSON.stringify(j).slice(0, 200));
  if (r.status >= 500) return { status: 200, body: { signature: sig, unsure: true } };
  return { status: 409, body: { error: plain(j) + ' Nothing moved.' } };
}

// The kept closes for a trade that's gone: marked done, so they are never sent;
// the sweep gives their nonce deposits back.
const endKept = (owner, position, note) => patchStore((s) => {
  let n = 0;
  for (const it of Object.values(s.items)) if (it.owner === owner && it.position === position && ['creating', 'pending', 'armed'].includes(it.state)) { Object.assign(it, { state: 'done', note, signed: null }); n++; }
  return n > 0;
});

// ---------------- the laundry's own small transactions ----------------
// Confirmed by asking, never by a websocket: the paid node turns busy websockets
// away (429) and web3.js then calls a landed transaction expired (2026-10-13:
// a nonce account was made, the close was never kept).
async function landed(sig, lastValid, polls = 45) {
  for (let i = 0; i < polls; i++) {
    const { value } = await conn().getSignatureStatuses([sig], { searchTransactionHistory: false }).catch(() => ({ value: [null] }));
    const st = value && value[0];
    if (st && st.err) throw new Error('refused ' + JSON.stringify(st.err));
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return true;
    if (i % 5 === 4 && lastValid && (await conn().getBlockHeight('confirmed').catch(() => 0)) > lastValid) {
      const last = await conn().getSignatureStatuses([sig], { searchTransactionHistory: true }).catch(() => ({ value: [null] }));
      if (last.value && last.value[0] && !last.value[0].err) return true;
      throw new Error('expired');
    }
    await new Promise((w) => setTimeout(w, 1000));
  }
  throw new Error('not confirmed yet');
}
// Paid and signed by the laundry's wallet, with a small priority fee so a busy network takes it.
// polls: how many seconds to wait for it to land (the sweep waits less, to stay inside its minute).
async function houseSend(hk, ixs, polls) {
  const { blockhash, lastValidBlockHeight } = await conn().getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: hk.publicKey, recentBlockhash: blockhash })
    .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 30_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }), ...ixs);
  tx.sign(hk);
  const sig = await conn().sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 5 });
  await landed(sig, lastValidBlockHeight, polls);
  return sig;
}
// Nonce accounts made before a close was kept (2026-10-13), to give back on the next sweep.
const STRAYS = ['BDHxWZNaWizUH8YqKJemckT5EqJQnB4jaCWuUANv3syi'];

// ---------------- the close, made in advance ----------------
// The nonce account is written down first ("creating"), then made: a send that
// looked lost but landed is picked up on the next try, and the sweep gives back
// any that were never used.
async function makeNonce(hk, item) {
  const key = new PublicKey(item.nonce);
  if (await conn().getNonce(key, 'confirmed').catch(() => null)) return;          // made already
  const rent = await conn().getMinimumBalanceForRentExemption(NONCE_ACCOUNT_LENGTH);
  await houseSend(hk, SystemProgram.createNonceAccount({ fromPubkey: hk.publicKey, noncePubkey: key, basePubkey: hk.publicKey, seed: item.seed, authorizedPubkey: hk.publicKey, lamports: rent }).instructions);
}
async function schedule(owner, b) {
  const hk = house();
  if (!hk) return { error: 'Auto close isn’t set up here.' };
  const m = X_MARKETS.find((x) => x.sym === b.coin);
  const months = Number(b.months);
  if (!m || !X_CYCLES.includes(months)) return { error: 'Pick a coin and how long.' };
  const position = positionPda(owner, m.custody);
  const trade = (await positionsOf(owner)).find((p) => p.position === position);
  if (!trade) return { error: 'The trade isn’t showing yet. Give it a moment and try again.' };
  // All of this is decided in one step on a fresh copy of the store, so calls
  // that overlap can't each start a close: is one already on, is one already
  // waiting (that one is used again), and is there room for another. Nothing
  // of the laundry's is spent until that step has been written.
  const seed = 'x' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const nonce = (await PublicKey.createWithSeed(hk.publicKey, seed, SystemProgram.programId)).toBase58();
  const made = { id: crypto.randomBytes(9).toString('base64url'), owner, position, coin: m.sym, nonce, seed, state: 'creating', at: Date.now() };
  let item = null, mine = false, no = null;
  const wrote = await patchStore((s) => {
    item = null; mine = false; no = null;
    const all = Object.values(s.items);
    if (all.some((x) => x.position === position && (x.state === 'armed' || x.state === 'sent'))) { no = 'Auto close is already on for this trade.'; return false; }
    const waiting = all.find((x) => x.position === position && x.owner === owner && (x.state === 'pending' || x.state === 'creating'));
    if (waiting) { item = { ...waiting }; return false; }
    const held = all.filter((x) => !x.reclaimed);                  // each still holds a deposit of the laundry's
    if (held.filter((x) => x.owner === owner).length >= NONCES_PER_WALLET) { no = 'This wallet has too many auto closes waiting. Try again in an hour.'; return false; }
    if (held.length >= NONCES_IN_ALL) { no = 'Auto close is full right now. Try again later.'; return false; }
    s.items[made.id] = made; item = { ...made }; mine = true;
    return true;
  });
  if (wrote === null) return { error: 'Busy. Try again.' };
  if (no) return { error: no };
  if (item.state === 'creating') {
    // Only the call that wrote the close down makes its nonce account. A call
    // that finds one half made goes on if the account is there, and takes the
    // making over only when the first call must be dead, so two calls never
    // pay for the same account.
    const there = mine ? null : await conn().getNonce(new PublicKey(item.nonce), 'confirmed').catch(() => null);
    if (!mine && !there) {
      const took = await patchStore((s) => {
        const it = s.items[item.id];
        if (!it || it.state !== 'creating' || Date.now() - (it.makingAt || it.at) < MAKE_MS) return false;
        it.makingAt = Date.now();
        return true;
      });
      if (took !== true) return { error: 'Busy. Try again.' };
    }
    if (!there) await makeNonce(hk, item);
  }
  const nv = await conn().getNonce(new PublicKey(item.nonce), 'confirmed');
  if (!nv) return { error: 'Couldn’t set up the auto close. Try again.' };
  const built = closeTx(owner, m.custody, item.nonce, nv.nonce, hk.publicKey.toBase58());
  const due = dueAt(Date.now(), months);
  // kept only while it is still waiting: a close armed or dropped in the meantime is never written over
  const ok = await patchStore((s) => {
    const it = s.items[item.id];
    if (!it || (it.state !== 'creating' && it.state !== 'pending')) return false;
    Object.assign(it, { state: 'pending', months, dueAt: due, hash: built.hash, opened: trade.opened || null });
    return true;
  });
  if (ok !== true) return { error: 'Busy. Try again.' };
  return { id: item.id, tx: built.b64, dueAt: due };
}
// The wallet's own signature on exactly the closing transaction made above.
function signedBy(tx, owner) {
  const s = tx.signatures.find((x) => x.publicKey.toBase58() === owner);
  if (!s || !s.signature) return false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(new PublicKey(owner).toBytes()).toString('base64url') }, format: 'jwk' });
    return crypto.verify(null, tx.serializeMessage(), key, s.signature);
  } catch { return false; }
}
async function arm(owner, id, signed) {
  let tx;
  try { tx = Transaction.from(Buffer.from(String(signed || ''), 'base64')); } catch { return { status: 400, body: { error: 'That isn’t a transaction.' } }; }
  const hash = crypto.createHash('sha256').update(tx.serializeMessage()).digest('hex');
  let out = null;
  const ok = await patchStore((s) => {
    const it = s.items[id];
    if (!it || it.owner !== owner || it.state !== 'pending') { out = { status: 400, body: { error: 'That close isn’t waiting to be signed. Try again.' } }; return false; }
    // one close per trade, looked at on this fresh copy, so two calls can't both be kept for it
    if (Object.values(s.items).some((x) => x !== it && x.position === it.position && (x.state === 'armed' || x.state === 'sent'))) { out = { status: 400, body: { error: 'Auto close is already on for this trade.' } }; return false; }
    if (it.hash !== hash) { out = { status: 400, body: { error: 'Your wallet changed the closing transaction, so it can’t be kept. Try again.' } }; return false; }
    if (!signedBy(tx, owner)) { out = { status: 400, body: { error: 'That isn’t signed by this wallet.' } }; return false; }
    Object.assign(it, { signed: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'), state: 'armed', armedAt: Date.now() });
    out = { status: 200, body: { ok: true, dueAt: it.dueAt } };
    return true;
  });
  if (ok === null) return { status: 503, body: { error: 'Busy. Try again.' } };
  return out;
}

// ---------------- the sweep: closes that are due, and tidying up ----------------
async function reclaim(hk, it, polls) {
  // the nonce's deposit back to the laundry; it also makes the old signed close useless
  const key = new PublicKey(it.nonce);
  const bal = await conn().getBalance(key);
  if (bal > 0) await houseSend(hk, [SystemProgram.nonceWithdraw({ noncePubkey: key, authorizedPubkey: hk.publicKey, toPubkey: hk.publicKey, lamports: bal })], polls);
  return true;
}
async function sweep() {
  const hk = house();
  if (!hk) return { skipped: 'no house key' };
  const began = Date.now(), room = () => Date.now() - began < SWEEP_MS;
  const { store } = await loadStore();
  const now = Date.now(), log = [];
  let changed = 0;
  const openOf = new Map();
  // The very trade the close was kept for, not just one on its coin: a trade
  // closed elsewhere and opened again gets the same position address, so the
  // time Jupiter says it was opened tells the two apart. A new trade is a miss.
  const isOpen = async (it) => {
    if (!openOf.has(it.owner)) openOf.set(it.owner, await positionsOf(it.owner).catch(() => null));
    const list = openOf.get(it.owner);
    if (list === null) return null;
    const p = list.find((x) => x.position === it.position);
    if (!p || !it.opened) return Boolean(p);                // kept before open times were noted: the address alone
    return p.opened ? p.opened === it.opened : null;        // no open time to tell by: no guess
  };
  // Every change is saved the moment it is made, on a fresh copy of the store
  // and only if the close is still as this sweep read it. So a sweep that is
  // cut short loses nothing, two sweeps at once can't both act on one close,
  // and a close someone armed or ended in the meantime is left alone.
  const save = async (it, patch) => {
    const was = it.state;
    const ok = await patchStore((s) => {
      const cur = s.items[it.id];
      if (!cur || cur.state !== was) return false;
      Object.assign(cur, patch);
      return true;
    });
    if (ok === true) { Object.assign(it, patch); changed++; } else log.push((ok === null ? 'not saved ' : 'changed meanwhile ') + it.id);
    return ok === true;
  };
  const each = async (list, fn) => {
    for (const it of list) {
      if (!room()) { if (!log.includes('out of time')) log.push('out of time'); return; }
      try { await fn(it); } catch (e) { log.push('error ' + it.id + ' ' + String(e && e.message).slice(0, 80)); }
    }
  };
  // A kept close whose trade looks gone (closed elsewhere, or wiped out) is
  // ended, so it can never fire on a new trade on the same coin. Before its
  // day or after it, that takes two misses 50 minutes or more apart: one empty
  // answer from Jupiter can't cancel a close.
  const armed = async (it) => {
    const open = await isOpen(it);
    if (open === null) return;                                          // couldn't read: no guess
    if (open === false) {
      if (!it.goneAt) await save(it, { goneAt: now });
      else if (now - it.goneAt > 50 * 60e3) await save(it, { state: 'done', note: now < it.dueAt ? 'gone before its day' : 'closed before its day', signed: null });
      return;
    }
    if (now < it.dueAt) { if (it.goneAt) await save(it, { goneAt: null }); return; }
    // Its day. The laundry signs the nonce's part, and the signature is written
    // down (as "sent") BEFORE the close goes out: a sweep cut off right here
    // still knows what to look for, and a second sweep finds it taken.
    const tx = Transaction.from(Buffer.from(it.signed, 'base64'));
    tx.partialSign(hk);
    const raw = tx.serialize(), sig = b58(tx.signature);
    if (!(await save(it, { state: 'sent', sig, sentAt: now, ...(it.goneAt ? { goneAt: null } : {}) }))) return;
    try {
      await conn().sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'confirmed' });
      log.push('sent ' + it.id);
    } catch (e) {
      const lastError = String(e && e.message).slice(0, 160);
      log.push('send failed ' + it.id);
      // Refused for real: it never went out, so it waits again, and the third
      // refusal gives it up. Anything else (a busy node, no answer) may have
      // gone out and is no try: it stays "sent" and the next sweep asks the chain.
      if (refusedClose(e)) { const tries = (it.tries || 0) + 1; await save(it, { state: tries >= 3 ? 'failed' : 'armed', tries, lastError }); }
      else await save(it, { lastError });
    }
  };
  // A close that was sent: did it land? The chain is asked, with history, so
  // one sent an hour ago is still found. Refused on chain: over. Not on chain
  // and its nonce unchanged: it never ran, so the same close waits again and
  // goes out on the next sweep. Landed (or the nonce has moved on): the trade
  // should be gone; still open half an hour on, Jupiter didn't carry it out.
  const sent = async (it) => {
    if (now - it.sentAt <= 3 * 60e3) return;
    const st = it.sig ? (await conn().getSignatureStatuses([it.sig], { searchTransactionHistory: true })).value[0] : null;
    if (st && st.err) return void (await save(it, { state: 'failed', lastError: 'the close was refused on chain' }));
    if (st && st.confirmationStatus !== 'confirmed' && st.confirmationStatus !== 'finalized') return;   // only just seen: next sweep
    if (!st) {
      const nv = await conn().getNonce(new PublicKey(it.nonce), 'confirmed');
      if (!nv || !it.signed) return void (await save(it, { state: 'failed', lastError: 'the close can no longer be sent' }));
      if (nv.nonce === Transaction.from(Buffer.from(it.signed, 'base64')).recentBlockhash) return void (await save(it, { state: 'armed', lastError: 'sent, but it never landed' }));
    }
    const open = await isOpen(it);
    if (open === false) await save(it, { state: 'done' });
    else if (open && now - it.sentAt > 30 * 60e3) await save(it, { state: 'failed', lastError: 'still open after the close was sent' });
  };
  const items = Object.values(store.items);
  // First the promise itself: closes on or past their day, and ones already sent.
  await each(items.filter((it) => it.state === 'sent' || (it.state === 'armed' && now >= it.dueAt)), (it) => (it.state === 'sent' ? sent(it) : armed(it)));
  // Then closes still waiting for their day (is the trade gone?), and ones nobody signed.
  await each(items.filter((it) => it.state === 'armed' && now < it.dueAt), armed);
  await each(items.filter((it) => (it.state === 'pending' && now - it.at > 2 * 3600e3) || (it.state === 'creating' && now - (it.makingAt || it.at) > 15 * 60e3)), (it) => save(it, { state: 'dropped' }));
  // Last, the deposits back from closes that are over (done, failed, dropped).
  // Withdrawing its nonce is what makes an old signed close useless for good,
  // so the store is read again and only what it says is over is touched. One
  // made in the last few minutes waits, in case its account is still landing.
  if (room()) {
    const over = Object.values((await loadStore()).store.items).filter((it) => ['done', 'failed', 'dropped'].includes(it.state) && !it.reclaimed && !(now - (it.makingAt || it.at) < MAKE_MS));
    await each(over, async (it) => { await reclaim(hk, it, 10); await save(it, { reclaimed: true, signed: null }); });
  }
  // nonce accounts made before a close was kept: given back once
  const strays = [];
  for (const a of STRAYS) {
    if ((store.strays || {})[a] || !room()) continue;
    try { await reclaim(hk, { nonce: a }, 10); strays.push(a); log.push('stray back ' + a.slice(0, 6)); } catch (e) { log.push('stray error ' + String(e && e.message).slice(0, 60)); }
  }
  if (strays.length) await patchStore((s) => { s.strays = s.strays || {}; for (const a of strays) s.strays[a] = Date.now(); return true; });
  return { changed, log };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const q = String(req.query.q || '');
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (NETWORK !== 'mainnet' && !process.env.DRYER_ANY_NETWORK) return res.status(200).json({ on: false });
    if (q === 'info') return res.status(200).json(await info());
    if (q === 'sweep') {
      if (!CRON_SECRET || !safeEq(String(req.headers.authorization || ''), 'Bearer ' + CRON_SECRET)) return res.status(401).json({ error: 'Not allowed' });
      return res.status(200).json(await sweep());
    }
    const owner = ownerFromSession(req);
    if (!owner) return res.status(401).json({ error: 'Connect your wallet first.' });
    if (q === 'mine') {
      if (slowDown('mine:' + owner, 30)) return res.status(429).json({ error: 'Slow down a moment.' });
      const [positions, st] = await Promise.all([positionsOf(owner).catch(() => null), loadStore().catch(() => null)]);
      // One close per trade for the page: the live one if there is one, else the
      // newest. An old failed one must not hide a close that was turned on again.
      const live = (x) => (x.state === 'armed' || x.state === 'sent' ? 1 : 0), one = new Map();
      for (const x of st ? Object.values(st.store.items) : []) {
        if (x.owner !== owner || !['pending', 'armed', 'sent', 'failed'].includes(x.state)) continue;
        const had = one.get(x.position);
        if (!had || live(x) > live(had) || (live(x) === live(had) && (x.at || 0) >= (had.at || 0))) one.set(x.position, x);
      }
      const closes = st ? [...one.values()].map((x) => ({ id: x.id, position: x.position, coin: x.coin, state: x.state, dueAt: x.dueAt, months: x.months })) : null;
      return res.status(200).json({ positions, closes, unread: positions === null });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'POST' });
    if (slowDown('x:' + owner)) return res.status(429).json({ error: 'Slow down a moment, then try again.' });
    if (q === 'open') { const r = await buildOpen(owner, body); return res.status(r.tx ? 200 : 400).json(r); }
    if (q === 'close') { const r = await buildCloseNow(owner, body); return res.status(r.tx ? 200 : 400).json(r); }
    if (q === 'relay') { const r = await relay(owner, body.signed, String(body.action || ''), String(body.coin || '')); return res.status(r.status).json(r.body); }
    if (q === 'schedule') { const r = await schedule(owner, body); return res.status(r.tx ? 200 : 400).json(r); }
    if (q === 'arm') { const r = await arm(owner, String(body.id || ''), body.signed); return res.status(r.status).json(r.body); }
    return res.status(404).json({ error: 'Unknown' });
  } catch (e) {
    const msg = String((e && e.stack) || e);
    console.error('xtreme:', q, msg.slice(0, 400));
    if (/\b429\b|Too Many Requests|timed? ?out|aborted/i.test(msg)) return res.status(503).json({ error: 'The network is busy. Try again in a minute.' });
    return res.status(500).json({ error: 'Something went wrong. Try again.' });
  }
}
