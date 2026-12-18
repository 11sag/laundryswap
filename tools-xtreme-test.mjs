// Xtreme (beta) checks that need no network: its rules (xtreme-core.js), the
// accounts and the close request the server builds (api/xtreme.js), and the
// kept closes and the sweep, run on an in-memory store against a stand-in
// Solana node and a stand-in Jupiter (nothing leaves this machine).
// Run: node --import ./tools-dev-register.mjs tools-xtreme-test.mjs
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { Keypair, PublicKey, Transaction, VersionedTransaction, TransactionMessage, SystemProgram } from '@solana/web3.js';
import * as blob from './tools-dev-blob-stub.mjs';
import { X_LEVERAGE, X_CYCLES, X_MARKETS, PERPS, dueAt, roughWipeout, yearly } from './xtreme-core.js';
await import('./tools-dev-guard.mjs');            // stops unless the store is the in-memory one

// the server's settings for this test: a laundry key made here, a node address that goes nowhere
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (bytes) => { const d = [0]; for (const b of bytes) { let c = b; for (let i = 0; i < d.length; i++) { c += d[i] << 8; d[i] = c % 58; c = (c / 58) | 0; } while (c) { d.push(c % 58); c = (c / 58) | 0; } } let o = ''; for (const b of bytes) { if (b === 0) o += '1'; else break; } return o + d.reverse().map((x) => B58[x]).join(''); };
const laundry = Keypair.generate(), NODE = 'http://node.test.invalid';
Object.assign(process.env, { AUTH_SECRET: 'test-secret', CRON_SECRET: 'cron-test', SOLANA_NETWORK: 'devnet', DRYER_ANY_NETWORK: '1', MAINNET_RPC_URL: NODE, LAUNDRY_SECRET: b58(laundry.secretKey) });
const { default: handler, positionPda, closeRequestIx, closeTx, checkInstant, NONCES_PER_WALLET, NONCES_IN_ALL } = await import('./api/xtreme.js');
let n = 0;
const ok = (c, what) => { assert.ok(c, what); n++; };

// ---- the rules ----
ok(X_LEVERAGE === 2 && X_CYCLES.join() === '1,2,3', '2x, for 1, 2 or 3 months');
ok(X_MARKETS.map((m) => m.sym).join() === 'BTC,SOL,ETH', 'BTC, SOL and ETH');
ok(dueAt(Date.UTC(2026, 9, 12, 15), 1) === Date.UTC(2026, 10, 12, 15), 'Oct 12 plus a month is Nov 12');
ok(dueAt(Date.UTC(2026, 0, 31), 1) === Date.UTC(2026, 1, 28), 'Jan 31 plus a month stops at the end of February');
ok(dueAt(Date.UTC(2026, 10, 30), 3) === Date.UTC(2027, 1, 28), 'into the next year');
ok(roughWipeout(80000) === 40000, 'a 2x long is wiped out near half its price');
ok(Math.abs(yearly(0.0013) - 11.388) < 1e-9, 'an hourly borrow rate as a yearly one');

// ---- accounts ----
// Jupiter's own answer for this wallet's BTC long (perps API, 2026-10-12)
ok(positionPda('FcSZqtqGAJQ7SfSeqYvFofPD8jNMupkZ8viXuiceAna5', X_MARKETS[0].custody) === '86NzGrwgyu5rjtxhUDaRE9B7AW23LFuVXXtEGuYdnDC6', 'the BTC long account matches Jupiter’s');
ok(positionPda('316USxRZV6C1LtDmT3DrTBF7UavYwWrtDP2zhsSAb9M6', X_MARKETS[1].custody) === '9PRpMzdoLgVTLchztYyEsmU5j91rJXTTsmycaHc5jWR4', 'a SOL long account matches one open on chain');

// ---- the close request ----
const owner = Keypair.generate(), houseKp = Keypair.generate();
const ix = closeRequestIx(owner.publicKey.toBase58(), X_MARKETS[0].custody, 12345n);
const disc = crypto.createHash('sha256').update('global:create_decrease_position_market_request').digest().subarray(0, 8);
ok(ix.programId.toBase58() === PERPS && ix.keys.length === 16, 'Jupiter’s program, 16 accounts');
ok(Buffer.from(ix.data).subarray(0, 8).equals(disc), 'the create decrease request discriminator');
ok(ix.data.length === 8 + 24 + 1 + 2 + 8, 'fields: three zero amounts, no swap floor, entire position, counter');
ok(ix.data.readBigUInt64LE(24) === 0n, 'a long’s lowest price bound is 0: it closes at whatever the price is');
ok(ix.data[32] === 0 && ix.data[33] === 1 && ix.data[34] === 1, 'no swap floor; the whole position');
ok(ix.keys[0].pubkey.equals(owner.publicKey) && ix.keys[0].isSigner && ix.keys[5].isWritable, 'the owner signs; the request account is written');
ok(ix.keys[4].pubkey.toBase58() === positionPda(owner.publicKey.toBase58(), X_MARKETS[0].custody), 'it closes this owner’s own position');

// ---- the closing transaction, tied to a nonce ----
const nonceKey = Keypair.generate().publicKey.toBase58(), nonceValue = Keypair.generate().publicKey.toBase58();
const built = closeTx(owner.publicKey.toBase58(), X_MARKETS[0].custody, nonceKey, nonceValue, houseKp.publicKey.toBase58());
const tx = Transaction.from(Buffer.from(built.b64, 'base64'));
ok(tx.recentBlockhash === nonceValue, 'its blockhash is the nonce (it never runs out)');
ok(tx.instructions[0].programId.equals(SystemProgram.programId) && tx.instructions[0].data.readUInt32LE(0) === 4, 'the first instruction advances the nonce');
ok(tx.feePayer.equals(owner.publicKey), 'the owner pays its fee');
ok(tx.instructions.at(-1).programId.toBase58() === PERPS, 'the last is the close request');
ok(tx.signatures.length === 2 && tx.signatures.some((s) => s.publicKey.equals(houseKp.publicKey)), 'the laundry signs only as the nonce’s owner');
// the owner signs; the laundry adds its signature on the day, and the owner's still holds
tx.partialSign(owner);
const kept = Transaction.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
ok(crypto.createHash('sha256').update(kept.serializeMessage()).digest('hex') === built.hash, 'the message is the one made (its hash is kept)');
kept.partialSign(houseKp);
ok(kept.verifySignatures(), 'both signatures hold on the day');

// ---- Jupiter's own transactions ----
const payer = Keypair.generate();
const v0 = (keyProgram) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: nonceValue, instructions: [{ programId: new PublicKey(keyProgram), keys: [], data: Buffer.alloc(0) }] }).compileToV0Message()).serialize()).toString('base64');
ok(checkInstant(v0(PERPS), payer.publicKey.toBase58()) === null, 'a trade paid by this wallet, Jupiter’s program only: fine');
ok(checkInstant(v0(PERPS), Keypair.generate().publicKey.toBase58()) !== null, 'paid by another wallet: refused');
ok(checkInstant(v0('DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e'), payer.publicKey.toBase58()) === null && checkInstant(v0('Ed25519SigVerify111111111111111111111111111'), payer.publicKey.toBase58()) === null, 'Jupiter’s price update (SOL trades) is fine');
ok(checkInstant(v0(Keypair.generate().publicKey.toBase58()), payer.publicKey.toBase58()) !== null, 'another program: refused');

// ================= the kept closes and the sweep =================
// A stand-in node: nonce accounts, what was sent, and which signatures landed.
// Like a real one it forgets a landed close after a few minutes unless its
// history is asked (`old`), and it refuses a close whose nonce has been used.
const RENT = 535600, KEY = 'laundry/xtreme.json', DAY = 864e5, MIN = 60e3;
const chain = {
  accounts: new Map(),          // nonce account -> { lamports, nonce }
  sigs: new Map(),              // a signature that landed -> { err, old }
  sent: [],                     // { kind: 'make' | 'take' | 'close', sig, account }
  asked: [],                    // what the node was asked
  closes: 'land',               // a close that is sent: 'land', 'drop' (taken, never lands), 'busy' (429), 'sick' (node unhealthy), 'refuse' (tried, fails), 'fail' (lands, fails on chain)
  holdMakes: null,              // a promise the node waits on before it takes a new nonce account
};
const fresh = () => Keypair.generate().publicKey.toBase58();
const nonceData = (value) => { const b = Buffer.alloc(80); b.writeUInt32LE(1, 0); b.writeUInt32LE(1, 4); laundry.publicKey.toBuffer().copy(b, 8); new PublicKey(value).toBuffer().copy(b, 40); b.writeBigUInt64LE(5000n, 72); return b; };
const refusal = (message, code = -32002) => ({ __error: { code, message } });
async function node(method, params) {
  const deep = Boolean(params[1] && params[1].searchTransactionHistory);
  chain.asked.push(method + (deep ? ':history' : ''));
  const at = (value) => ({ context: { slot: 100 }, value });
  if (method === 'getLatestBlockhash') return at({ blockhash: fresh(), lastValidBlockHeight: 1000 });
  if (method === 'getMinimumBalanceForRentExemption') return RENT;
  if (method === 'getBlockHeight') return 10;
  if (method === 'getBalance') return at(chain.accounts.has(params[0]) ? chain.accounts.get(params[0]).lamports : 0);
  if (method === 'getAccountInfo') {
    const a = chain.accounts.get(params[0]);
    return at(a ? { data: [nonceData(a.nonce).toString('base64'), 'base64'], executable: false, lamports: a.lamports, owner: SystemProgram.programId.toBase58(), rentEpoch: 0, space: 80 } : null);
  }
  if (method === 'getSignatureStatuses') return at(params[0].map((s) => { const x = chain.sigs.get(s); return x && (deep || !x.old) ? { slot: 100, confirmations: null, err: x.err, confirmationStatus: 'finalized' } : null; }));
  if (method === 'sendTransaction') {
    const t = Transaction.from(Buffer.from(params[0], 'base64')), sig = b58(t.signatures[0].signature);
    const sys = t.instructions.filter((i) => i.programId.equals(SystemProgram.programId)).map((i) => ({ kind: i.data.readUInt32LE(0), keys: i.keys.map((k) => k.pubkey.toBase58()) }));
    if (t.instructions.some((i) => i.programId.toBase58() === PERPS)) {                          // a kept close
      const account = sys.find((s) => s.kind === 4).keys[0], a = chain.accounts.get(account);
      if (chain.closes === 'busy') return { __http: 429 };
      if (chain.closes === 'sick') return refusal('Node is unhealthy', -32005);
      if (chain.closes === 'refuse') return refusal('Transaction simulation failed: Error processing Instruction 4: custom program error: 0x1');
      if (!a || a.nonce !== t.recentBlockhash) return refusal('Transaction simulation failed: Blockhash not found');
      chain.sent.push({ kind: 'close', sig, account });
      if (chain.closes === 'drop') return sig;
      a.nonce = fresh();                                                                         // it ran: the nonce moves on, even when the close itself fails
      chain.sigs.set(sig, { err: chain.closes === 'fail' ? { InstructionError: [4, { Custom: 1 }] } : null, old: true });
      return sig;
    }
    const make = sys.find((s) => s.kind === 3), take = sys.find((s) => s.kind === 5);
    if (make) {
      if (chain.holdMakes) await chain.holdMakes;
      if (chain.accounts.has(make.keys[1])) return refusal('Transaction simulation failed: account already in use');
      chain.accounts.set(make.keys[1], { lamports: RENT, nonce: fresh() }); chain.sent.push({ kind: 'make', sig, account: make.keys[1] });
    }
    if (take) { chain.accounts.delete(take.keys[0]); chain.sent.push({ kind: 'take', sig, account: take.keys[0] }); }
    chain.sigs.set(sig, { err: null, old: false });
    return sig;
  }
  throw new Error('stand-in node: ' + method);
}
// A stand-in Jupiter: what it says of each wallet's trades. 'open:SOL', 'none'
// (an empty list), 'html' (a page with no list in it), 'hang' (never answers).
// jupTakes: how long an answer "takes" (this test's clock jumps by that much).
const jup = new Map(), jupTakes = new Map(), opens = new Map(), realNow = Date.now;
let skew = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith(NODE) || u.startsWith('https://api.mainnet-beta.solana.com')) {
    const m = JSON.parse(init.body), out = await node(m.method, m.params || []);
    if (out && out.__http) return new Response('busy', { status: out.__http });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(out && out.__error ? { error: out.__error } : { result: out }) }), { status: 200 });
  }
  if (u.startsWith('https://perps-api.jup.ag/v1/positions?walletAddress=')) {
    const who = u.split('walletAddress=')[1], mode = jup.get(who) || 'none';
    skew += jupTakes.get(who) || 0;
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'html') return new Response('<html>back soon</html>', { status: 200 });
    const dataList = (mode.startsWith('open:') ? mode.slice(5).split(',') : []).map((c) => { const mk = X_MARKETS.find((x) => x.sym === c); return { side: 'long', marketMint: mk.mint, positionPubkey: positionPda(who, mk.custody), size: '40', value: '20', createdTime: String(opens.get(who) || 1765000000) }; });
    return new Response(JSON.stringify({ dataList, count: dataList.length }), { status: 200 });
  }
  throw new Error('this test goes nowhere: ' + u);
};
const session = (who) => { const p = Buffer.from(JSON.stringify({ owner: who, exp: realNow() + 36e5 })).toString('base64url'); return p + '.' + crypto.createHmac('sha256', 'test-secret').update('s:' + p).digest('base64url'); };
const call = (q, { owner: who, body, method = 'POST', cron = false } = {}) => new Promise((done) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, setHeader() {}, json(d) { done({ code: this.code, ...d }); return this; } };
  handler({ method, query: { q }, body: body || {}, headers: who ? { authorization: 'Bearer ' + session(who) } : cron ? { authorization: 'Bearer cron-test' } : {} }, res);
});
const sweepNow = () => call('sweep', { method: 'GET', cron: true });
const sol = X_MARKETS.find((x) => x.sym === 'SOL'), ask = { coin: 'SOL', months: 1 };
const all = () => Object.values(blob.read(KEY).items), one = (id) => blob.read(KEY).items[id];
const put = (list) => blob.seed(KEY, { items: Object.fromEntries(list.map((i) => [i.id, i])) });
const edit = (id, patch) => { const s = blob.read(KEY); Object.assign(s.items[id], patch); blob.seed(KEY, s); };
const count = (kind, account) => chain.sent.filter((x) => x.kind === kind && (!account || x.account === account)).length;
const sign = (b64, kp) => { const t = Transaction.from(Buffer.from(b64, 'base64')); t.partialSign(kp); return t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'); };
const trader = (mode = 'open:SOL') => { const kp = Keypair.generate(), who = kp.publicKey.toBase58(); jup.set(who, mode); return { kp, who }; };
const due = () => realNow() - MIN;                                    // a closing day that has come
const hourOn = (id) => edit(id, { sentAt: realNow() - 61 * MIN });    // the next sweep, an hour after a close went out
// A close as schedule leaves it (waiting to be signed), its nonce account on the stand-in chain;
// and the same, signed and kept, as arm leaves it.
function waitingClose(kp, more = {}) {
  const who = kp.publicKey.toBase58(), nonce = fresh(), value = fresh();
  chain.accounts.set(nonce, { lamports: RENT, nonce: value });
  const made = closeTx(who, sol.custody, nonce, value, laundry.publicKey.toBase58());
  return { signed: sign(made.b64, kp), item: { id: crypto.randomBytes(9).toString('base64url'), owner: who, position: positionPda(who, sol.custody), coin: 'SOL', nonce, seed: 'x', state: 'pending', at: realNow() - DAY, months: 1, dueAt: realNow() + 30 * DAY, hash: made.hash, ...more } };
}
const armedClose = (kp, more = {}) => { const w = waitingClose(kp); return { ...w.item, state: 'armed', armedAt: realNow() - DAY, signed: w.signed, ...more }; };

// ---- one waiting close per trade, however the calls arrive ----
{
  put([]);
  const { kp, who } = trader();
  const rs = await Promise.all(Array.from({ length: 8 }, () => call('schedule', { owner: who, body: ask })));
  const got = rs.filter((r) => r.tx);
  ok(got.length >= 1 && new Set(got.map((r) => r.id)).size === 1 && rs.every((r) => r.tx || r.error === 'Busy. Try again.'), 'eight calls at once for one trade get one and the same close');
  ok(count('make') === 1 && all().length === 1, 'the laundry pays for one nonce account, not eight');
  const again = await call('schedule', { owner: who, body: ask });
  ok(again.id === got[0].id && count('make') === 1, 'asking again uses the close that is waiting');
  const kept1 = await call('arm', { owner: who, body: { id: again.id, signed: sign(again.tx, kp) } });
  ok(kept1.code === 200 && one(again.id).state === 'armed', 'signed, it is kept');
  const more = await call('schedule', { owner: who, body: ask });
  ok(more.code === 400 && /already on/.test(more.error) && count('make') === 1, 'with a close kept, another is refused and nothing is spent');
}
// ---- one call at a time makes a nonce account ----
{
  put([]);
  const { who } = trader();
  let go; chain.holdMakes = new Promise((f) => { go = f; });          // the node is slow to take the new account
  const first = call('schedule', { owner: who, body: ask });
  for (let i = 0; i < 400 && !all().length; i++) await new Promise((w) => setTimeout(w, 5));
  const before = count('make'), second = await call('schedule', { owner: who, body: ask });
  ok(second.code === 400 && second.error === 'Busy. Try again.' && count('make') === before, 'while one call is making the account, another waits and pays nothing');
  chain.holdMakes = null; go();
  ok((await first).tx && count('make') === before + 1 && all().length === 1, 'the first call finishes the one account');
}
{
  // a call that died before its account was made: taken over once it must be dead, and by one call only
  const { who } = trader();
  const seed = 'xdead', nonce = (await PublicKey.createWithSeed(laundry.publicKey, seed, SystemProgram.programId)).toBase58();
  const half = (mins) => ({ id: 'half' + mins, owner: who, position: positionPda(who, sol.custody), coin: 'SOL', nonce, seed, state: 'creating', at: realNow() - mins * MIN });
  put([half(1)]);
  const r = await call('schedule', { owner: who, body: ask });
  ok(r.error === 'Busy. Try again.' && count('make', nonce) === 0, 'one left half made a minute ago is not touched yet');
  put([half(4)]);
  const two = await Promise.all([call('schedule', { owner: who, body: ask }), call('schedule', { owner: who, body: ask })]);
  ok(count('make', nonce) === 1 && two.some((x) => x.tx) && one('half4').state === 'pending', 'after a few minutes it is taken over, and two calls still make one account');
}
// ---- only so many nonce accounts: for one wallet, and in all ----
{
  const { who } = trader(), late = trader().who;
  const over = (o, i, more = {}) => ({ id: 'o' + i, owner: o, position: fresh(), coin: 'BTC', nonce: fresh(), seed: 'x', state: 'done', at: realNow() - DAY, ...more });
  put(Array.from({ length: NONCES_PER_WALLET }, (_, i) => over(who, i)));
  let spent = chain.sent.length, r = await call('schedule', { owner: who, body: ask });
  ok(r.code === 400 && /too many auto closes/.test(r.error) && chain.sent.length === spent && all().length === NONCES_PER_WALLET, 'a wallet at its limit is refused in plain words, and nothing is spent');
  put(Array.from({ length: NONCES_PER_WALLET }, (_, i) => over(who, i, { reclaimed: true })));
  r = await call('schedule', { owner: who, body: ask });
  ok(Boolean(r.tx), 'closes whose deposit is back do not count against it');
  put(Array.from({ length: NONCES_IN_ALL }, (_, i) => over(fresh(), i)));
  spent = chain.sent.length; r = await call('schedule', { owner: late, body: ask });
  ok(r.code === 400 && /full right now/.test(r.error) && chain.sent.length === spent, 'with every place taken a new close is refused, and nothing is spent');
  put([]); blob.knobs.failPuts = 50;
  r = await call('schedule', { owner: late, body: ask }); blob.knobs.failPuts = 0;
  ok(r.error === 'Busy. Try again.' && chain.sent.length === spent, 'when the store can’t be written, nothing is spent');
}
// ---- one kept close per trade, even if two were left waiting ----
{
  const kp = Keypair.generate(), who = kp.publicKey.toBase58(), a = waitingClose(kp), b = waitingClose(kp);
  put([a.item, b.item]);
  const r1 = await call('arm', { owner: who, body: { id: a.item.id, signed: a.signed } }), r2 = await call('arm', { owner: who, body: { id: b.item.id, signed: b.signed } });
  ok(r1.code === 200 && r2.code === 400 && /already on/.test(r2.error) && all().filter((i) => i.state === 'armed').length === 1, 'two closes left waiting for one trade: only one can be kept');
}
// ---- "no trades" has to be a real answer, before the day and on it ----
{
  const { kp, who } = trader('html'), it = armedClose(kp, { dueAt: due() }), closes = count('close');
  put([it]); await sweepNow();
  ok(one(it.id).state === 'armed' && !one(it.id).goneAt && chain.accounts.has(it.nonce), 'on its day, an answer from Jupiter with no list in it changes nothing');
  jup.set(who, 'none'); await sweepNow();
  ok(one(it.id).state === 'armed' && one(it.id).goneAt && chain.accounts.has(it.nonce), 'one "no trades" on its day does not end the close or touch its nonce');
  await sweepNow();
  ok(one(it.id).state === 'armed' && chain.accounts.has(it.nonce) && count('close') === closes, 'nor does a second one minutes later');
  jup.set(who, 'open:SOL'); chain.closes = 'land'; await sweepNow();
  ok(one(it.id).state === 'sent' && !one(it.id).goneAt && count('close') === closes + 1, 'the trade shows again: the close goes out');
}
{
  const { kp } = trader('none'), it = armedClose(kp, { dueAt: due(), goneAt: realNow() - 51 * MIN });
  put([it]); await sweepNow();
  ok(one(it.id).state === 'done' && one(it.id).reclaimed && !chain.accounts.has(it.nonce), 'two misses 50 minutes apart end it, and only then does its deposit come back');
}
{
  const { kp, who } = trader(), it = armedClose(kp), closes = count('close');
  put([it]); await sweepNow();
  ok(one(it.id).state === 'armed' && count('close') === closes && chain.accounts.has(it.nonce), 'before its day, with the trade open, a sweep changes nothing');
  jup.set(who, 'none'); await sweepNow(); await sweepNow();
  ok(one(it.id).state === 'armed' && one(it.id).goneAt && chain.accounts.has(it.nonce), 'before its day too, one miss (or two minutes apart) is not enough');
  edit(it.id, { goneAt: realNow() - 51 * MIN }); await sweepNow();
  ok(one(it.id).state === 'done' && one(it.id).note === 'gone before its day' && !chain.accounts.has(it.nonce), 'two misses 50 minutes apart end it there as well');
}
// ---- the close is for one trade: one opened again on the same coin is not it ----
{
  put([]); const { who } = trader(); opens.set(who, 1765001234);
  const r = await call('schedule', { owner: who, body: ask });
  ok(r.tx && one(r.id).opened === 1765001234 * 1000, 'a kept close notes when its trade was opened');
  opens.delete(who);
}
{
  const { kp, who } = trader(), it = armedClose(kp, { dueAt: due(), opened: 1765000000 * 1000 }), closes = count('close');
  opens.set(who, 1765000000 + 3600);           // closed elsewhere and opened again: same address, a new open time
  put([it]); await sweepNow();
  ok(one(it.id).state === 'armed' && one(it.id).goneAt && count('close') === closes, 'on its day, a trade opened again on the coin is not the kept one: no close goes out');
  edit(it.id, { goneAt: realNow() - 51 * MIN }); await sweepNow();
  ok(one(it.id).state === 'done' && count('close') === closes && !chain.accounts.has(it.nonce), 'two misses 50 minutes apart end that close without ever touching the new trade');
  opens.delete(who);
}
{
  const { kp } = trader(), it = armedClose(kp, { dueAt: due(), opened: 1765000000 * 1000 }), closes = count('close');
  chain.closes = 'land'; put([it]); await sweepNow();
  ok(one(it.id).state === 'sent' && count('close') === closes + 1, 'the very trade it was kept for, open on its day: the close goes out');
}
// ---- a close that was sent but did not land goes out again ----
{
  const { kp, who } = trader(), it = armedClose(kp, { dueAt: due() });
  put([it]); chain.closes = 'drop'; chain.asked.length = 0;
  await sweepNow();
  const sig = one(it.id).sig;
  ok(one(it.id).state === 'sent' && Boolean(sig) && count('close', it.nonce) === 1, 'a due close goes out, its signature written down');
  hourOn(it.id); await sweepNow();
  ok(one(it.id).state === 'armed' && !one(it.id).tries && chain.accounts.has(it.nonce) && chain.asked.includes('getSignatureStatuses:history'), 'an hour on it is not on chain (asked with history) and its nonce is unchanged: it waits again, nonce kept');
  chain.closes = 'land'; await sweepNow();
  ok(one(it.id).state === 'sent' && one(it.id).sig === sig && count('close', it.nonce) === 2, 'the next sweep sends the very same close again');
  hourOn(it.id); jup.set(who, 'none'); await sweepNow();
  ok(one(it.id).state === 'done' && one(it.id).reclaimed && !chain.accounts.has(it.nonce), 'landed and the trade is gone: done, and the deposit comes back');
}
{
  const a = armedClose(trader().kp, { dueAt: due() }), b = armedClose(trader().kp, { dueAt: due() });
  put([a]); chain.closes = 'land'; await sweepNow(); hourOn(a.id); await sweepNow();
  ok(one(a.id).state === 'failed' && /still open/.test(one(a.id).lastError), 'landed, yet the trade is still open an hour on: it is marked as not gone through');
  put([b]); chain.closes = 'fail'; await sweepNow(); hourOn(b.id); await sweepNow();
  ok(one(b.id).state === 'failed' && /refused on chain/.test(one(b.id).lastError), 'landed and failed on chain: over');
}
// ---- only real refusals count as tries ----
{
  const it = armedClose(trader().kp, { dueAt: due() });
  put([it]); chain.closes = 'busy';
  for (let i = 0; i < 3; i++) { await sweepNow(); hourOn(it.id); await sweepNow(); }   // turned away at the door; an hour on it never ran, so it waits again
  ok(one(it.id).state === 'armed' && !one(it.id).tries && chain.accounts.has(it.nonce), 'three sweeps of busy nodes are not tries: the close and its nonce are kept');
  chain.closes = 'sick'; await sweepNow();
  ok(one(it.id).state === 'sent' && !one(it.id).tries && chain.accounts.has(it.nonce), 'a sick node’s answer is not a refusal either');
  edit(it.id, { state: 'armed' }); chain.closes = 'refuse';
  await sweepNow(); const first = { ...one(it.id) };
  await sweepNow(); const second = { ...one(it.id) };
  await sweepNow();
  ok(first.state === 'armed' && first.tries === 1 && second.tries === 2 && one(it.id).state === 'failed' && one(it.id).tries === 3, 'a close the node tries and refuses three times is given up');
  ok(one(it.id).reclaimed && !chain.accounts.has(it.nonce), 'given up, its nonce is withdrawn, so that old signed close can never run');
  chain.closes = 'land';
}
// ---- tidying up: closes nobody signed, and deposits back ----
{
  const a = waitingClose(trader().kp, { at: realNow() - 121 * MIN }).item, b = waitingClose(trader().kp, { at: realNow() - 30 * MIN }).item;
  const c = armedClose(trader().kp, { state: 'done', at: realNow() - MIN });           // over, but made only a minute ago
  put([a, b, c]); await sweepNow();
  ok(one(a.id).state === 'dropped' && one(a.id).reclaimed && !chain.accounts.has(a.nonce), 'a close nobody signed in two hours is dropped, and its deposit comes back');
  ok(one(b.id).state === 'pending' && chain.accounts.has(b.nonce), 'one made half an hour ago still waits');
  ok(!one(c.id).reclaimed && chain.accounts.has(c.nonce), 'one made in the last few minutes is not tidied up yet, in case its account is still landing');
}
// ---- two sweeps at once, a store that can't be written, a sweep that runs long, a sweep that is cut off ----
{
  const it = armedClose(trader().kp, { dueAt: due() });
  put([it]);
  await Promise.all([sweepNow(), sweepNow()]);
  ok(count('close', it.nonce) === 1 && one(it.id).state === 'sent', 'two sweeps at once send a due close once');
}
{
  const it = armedClose(trader().kp, { dueAt: due() });
  blob.seed(KEY, { items: { [it.id]: it }, strays: { BDHxWZNaWizUH8YqKJemckT5EqJQnB4jaCWuUANv3syi: 1 } });
  blob.knobs.failPuts = 50; const r = await sweepNow(); blob.knobs.failPuts = 0;
  ok(count('close', it.nonce) === 0 && one(it.id).state === 'armed' && r.log.includes('not saved ' + it.id), 'a close is written down before it goes out: with the store unwritable, nothing is sent');
}
{
  const a = trader(), b = trader(), ia = armedClose(a.kp, { dueAt: due() }), ib = armedClose(b.kp, { dueAt: due() });
  put([ia, ib]); jupTakes.set(a.who, 50e3);                           // Jupiter's answer for the first one takes 50 seconds
  Date.now = () => realNow() + skew;
  const r = await sweepNow();
  Date.now = realNow; skew = 0; jupTakes.clear();
  ok(one(ia.id).state === 'sent' && one(ib.id).state === 'armed' && count('close', ib.nonce) === 0 && r.log.includes('out of time'), 'past 45 seconds a sweep starts nothing new: the first close is sent and saved, the second waits for the next sweep');
}
{
  const a = trader(), b = trader('hang'), ia = armedClose(a.kp, { dueAt: due() }), ib = armedClose(b.kp, { dueAt: due() });
  put([ia, ib]);
  await Promise.race([sweepNow(), new Promise((w) => setTimeout(w, 400))]);   // this sweep never comes back
  ok(one(ia.id).state === 'sent' && Boolean(one(ia.id).sig) && count('close', ia.nonce) === 1, 'a sweep cut off part way has already written down the close it sent');
}
// ---- what the page is told ----
{
  const { kp, who } = trader();
  const old = armedClose(kp, { state: 'failed', reclaimed: true, signed: null, at: realNow() - 40 * DAY, dueAt: realNow() - 30 * DAY }), live = armedClose(kp);
  put([old, live]);
  let m = await call('mine', { owner: who, method: 'GET' });
  ok(m.closes.length === 1 && m.closes[0].id === live.id && m.closes[0].state === 'armed', 'the page hears of the live close, not an old failed one from before it');
  jup.set(who, 'html'); m = await call('mine', { owner: who, method: 'GET' });
  ok(m.positions === null && m.unread === true, 'an answer with no list of trades is "couldn’t read", never "no trades"');
}

console.log(`xtreme: ${n} checks passed`);
process.exit(0);
