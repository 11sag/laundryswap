// CN mode's words (laundry-zh.js): sample text in, Chinese out, through the
// page's own translate step (an exact match, then a pattern), and what must
// stay as is: above all the pocket wallet's recovery words.
// Run: node tools-zh-test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXACT, PATTERNS } from './laundry-zh.js';
import WORDS from './pocket-words.js';

// The page's own code, lifted out of laundry.html, so what is tested here is
// what runs there and can't drift from it.
const page = readFileSync(new URL('./laundry.html', import.meta.url), 'utf8');
const lift = (re) => { const m = page.match(re); assert.ok(m, 'laundry.html no longer has ' + re); return m[0]; };
// tr(t), the translate step (ZH is the page's name for laundry-zh.js)
const tr = new Function('ZH', lift(/\nfunction tr\(t\) \{\n[\s\S]*?\n\}\n/) + 'return tr;')({ EXACT, PATTERNS });
let n = 0;
const is = (en, zh) => { assert.equal(tr(en), zh, en); n++; };
const same = (en) => { assert.equal(tr(en), en, 'should stay: ' + en); n++; };

is('Swap fee range', '兑换费用区间');
is('5.1% APY', '年化 5.1%');
is('6.2% A YEAR', '年利率 6.2%');
is('FOR 2 MONTHS', '2 个月');
is('1 month', '1 个月');
is('STAKE 1.5 SOL', '质押 1.5 SOL');
is('0 SOL in your wallet', '钱包里有 0 SOL');
is('Up to $47.28', '最多 $47.28');
is('Fee 0.25%: 0.025 SOL.', '手续费 0.25%：0.025 SOL。');
is('Fee 0.25%: about 0.01181 SOL ($1.25).', '手续费 0.25%：约 0.01181 SOL（$1.25）。');
is('Put in: 1 SOL, 0.5 ETH', '已存入：1 SOL, 0.5 ETH');
is('Owes $300.00. Part is sold if it falls below $95.00.', '欠款 $300.00。跌破 $95.00 会卖出一部分。');
is('Owes $12.00.', '欠款 $12.00。');
is('2x SOL: $11.70 now', '2 倍 SOL：现值 $11.70');
is('Down $0.20. Wiped out below $54.48. Closes by itself on 12月12日.', '亏损 $0.20。跌破 $54.48 会爆仓。将在 12月12日 自动平仓。');
is('Up $3.10. Wiped out below $41,983.00. Auto close is off.', '盈利 $3.10。跌破 $41,983.00 会爆仓。自动平仓未开启。');
is('Approve it in your wallet. It stakes 5 SOL. Fee: 0.005 SOL.', '请在钱包里确认。质押 5 SOL。手续费：0.005 SOL。');
is('The trade is open, but auto close is off. Busy. Try again.', '交易已开仓，但自动平仓没有开启。忙碌中。请再试一次。');
is('That didn’t go through. Nothing moved.', '没有成功，资金没有变动。');
is('No fees on swaps until Friday. Covers swaps up to 1 SOL, 3 left today.', '星期五 之前兑换免手续费。每次最多 1 SOL，今天还剩 3 次。');
is('200 bubbles + 2 socks', '200 个泡泡 + 2 只袜子');
is('For staking your SOL. 2 more prizes today.', '奖励你质押 SOL。今天还有 2 次奖品。');
is('5m ago', '5 分钟前');
is('least, 61.527 Fartcoin', '最少，61.527 Fartcoin');
is('takes 1% to 7.3%', '少给 1% 到 7.3%');
is('−7.7% to +7.4%', '−7.7% 到 +7.4%');
is('Approve it in your wallet. It sends 0.1 SOL to the laundry, 7xtQ…JNff. Your Fartcoin comes back in a second transaction.', '请在钱包里确认。它会把 0.1 SOL 发到洗衣店（7xtQ…JNff）。你的 Fartcoin 会在第二笔交易里回来。');
is('  Swap  ', '  兑换  ');
is('BETA. NFA / DYOR.', '测试版。非投资建议 / 请自行研究。');
// what stays as it is: names, numbers, symbols, links
same('1 SOL = 663.797 Fartcoin');
same('Fartcoin');
same('$10.84');
same('Laundry Swap');
same('C0de');
same('GitHub');
// no Latin letters left in a whole-sentence translation (coin names aside)
const english = (zh) => /[A-Za-z]{3,}/.test(zh.replace(/\b(SOL|USDC|BTC|ETH|cbBTC|JitoSOL|JupSOL|mSOL|BNB|NFT|g00b|Solana|Solscan|Tensor|Laundry Swap|Relay|Phantom|Solflare|Backpack|MetaMask|Coinbase|Wallet|Ethereum|Base|Robinhood|CN|GitHub|C0de)\b/g, ''));
for (const [en, zh] of Object.entries(EXACT)) {
  assert.ok(!english(zh), 'English left in: ' + en + ' -> ' + zh);
  n++;
}

// ---- what CN mode must never touch ----
// A recovery word. The pocket wallet shows its 12 words as text, and one word
// swapped on screen is a backup that opens nothing. Every word in the list goes
// through the translate step, so no key or pattern can ever match one.
assert.equal(WORDS.length, 2048, 'the whole word list');
for (const w of WORDS) same(w);
// Where the wallet shows the words, its key and its address they are fenced off
// as well (data-nozh, which the page's swap skips), and so are a token's own
// name and symbol, and a name a wallet gave itself.
const wallet = readFileSync(new URL('./laundry-wallet.js', import.meta.url), 'utf8');
const fenced = (src, mark) => { assert.ok(src.includes(mark), 'not fenced off from CN mode any more: ' + mark); n++; };
fenced(page, "p.closest('script,style,[data-nozh]')");
for (const mark of ['<ol class="lwords" data-nozh>', '<code class="lkey" data-nozh>', '<code class="laddr" data-nozh>', "if (theirs) n.dataset.nozh = ''"]) fenced(wallet, mark);
for (const mark of ['id="insym" data-nozh', 'id="outsym" data-nozh', 'id="paybaln" data-nozh', 'id="rate" data-nozh', 'id="rmin" data-nozh', 'id="rmax" data-nozh',
  "s.dataset.nozh = n.dataset.nozh = ''", "s.className = 'letter'; s.dataset.nozh = ''", "if (w.info.rdns !== 'injected') s.dataset.nozh = ''"]) fenced(page, mark);
// an address, a key's letters and a plain amount have nothing in them to swap
same('7xtQiKG7DoSm7nxFyckdSX5LpEPopRk2KeJ6ohwgJNff');
same('7xtQ…JNff');
same('0x1234…abcd');
same('1,234.5');

// ---- what a transaction does: the note that asks, and the pocket wallet's own card ----
// The washer, Send everything and Xtreme say theirs like this:
is('It sends 0.1 SOL to the laundry, 7xtQ…JNff. Your Fartcoin comes back in a second transaction.', '它会把 0.1 SOL 发到洗衣店（7xtQ…JNff）。你的 Fartcoin 会在第二笔交易里回来。');
is('It sends 5,000 BONK, swapped to SOL, to the laundry. Your SOL comes back in a second transaction.', '它会把 5,000 BONK（换成 SOL） 发到洗衣店。你的 SOL 会在第二笔交易里回来。');
is('Approve it. It sends 4 of your 9 coins to 7xtQ…JNff. The SOL goes last.', '请确认：把你 9 个币中的 4 个发到 7xtQ…JNff。SOL 最后发。');
is('It sends your coins to 7xtQ…JNff. The SOL goes last.', '把你的币发到 7xtQ…JNff。SOL 最后发。');
is('Approve it. It sends all your SOL, about 1.2, to 7xtQ…JNff.', '请确认：把你全部的 SOL（约 1.2）发到 7xtQ…JNff。');
is('It sends all your SOL, about 1.2, to 7xtQ…JNff.', '把你全部的 SOL（约 1.2）发到 7xtQ…JNff。');
is('It opens a 2x BTC trade with 0.5 SOL.', '用 0.5 SOL 开一笔 2 倍 BTC 交易。');
is('It turns on auto close. It only closes this trade, on its day.', '开启自动平仓。它只会在到期那天平掉这笔交易。');
is('It closes your ETH trade. You get USDC back.', '平掉你的 ETH 交易。你会收到 USDC。');
is('One time only: set up your loan account.', '只需一次：设置你的贷款账户。');
is('This sends a transaction from your pocket wallet.', '这会从你的口袋钱包发出一笔交易。');
// The dryer builds its line in dryWhat. Every line the page's own dryWhat can
// build must come out in Chinese with nothing left over, alone (the card) and
// behind "Approve it in your wallet." (the note).
const dryWhat = new Function('DMINE', 'DRY', 'LAMPORTS', 'EVERY_WORD', 'coinShort', 'repeatName',
  lift(/\nfunction amount\(n\) \{\n[\s\S]*?\n\}\n/) + lift(/\nconst repeatLine = [^\n]*\n/) + lift(/\nconst exact = [^\n]*\n/) + lift(/\nfunction dryWhat\(op, b\) \{\n[\s\S]*?\n\}\n/) + 'return dryWhat;')(
  { stakes: [{ address: 'S1', lamports: 5002282880 }] }, { leverage: 1.5 }, 1e9, { day: 'day', week: 'week', month: 'month' }, (sym) => sym, (sym) => (sym === 'JupSOL' ? 'Staked SOL' : sym));
const said = [['stake', { sol: '5' }], ['unstake', { stake: 'S1' }], ['unstake', { stake: 'gone' }], ['withdrawStake', { stake: 'S1' }], ['withdrawStake', { stake: 'gone' }],
  ['soak', { usdc: '100' }], ['unsoak', {}], ['repeat', { coin: 'JupSOL', each: '50', every: 'week', times: 4 }], ['repeat', { coin: 'cbBTC', each: '75', every: 'month', times: 12 }], ['unrepeat', { order: 'x' }],
  ['borrow', { coin: 'SOL', amount: '2', usdc: '100' }], ['borrow', { coin: 'cbBTC', amount: '1', usdc: '0' }], ['borrow', { coin: 'SOL', amount: '0', usdc: '99' }],
  ['repay', { usdc: '50', coin: 'SOL', amount: '0' }], ['repay', { usdc: 'max', coin: 'SOL', amount: 'max' }], ['repay', { usdc: '0', coin: 'cbBTC', amount: '1' }],
  ['repay', { usdc: '50', coin: 'USDC', amount: '5' }], ['repay', { usdc: 'max', coin: 'JitoSOL', amount: '3' }], ['repay', { usdc: '0', coin: 'ETH', amount: 'max' }],
  ['boost', { coin: 'SOL', amount: '1' }], ['unboost', { coin: 'cbBTC' }]];
for (const [op, b] of said) {
  const line = dryWhat(op, b);
  assert.ok(line, 'the dryer has a line for ' + op);
  for (const en of [line, 'Approve it in your wallet. ' + line]) { assert.ok(!english(tr(en)), 'still English: ' + en + ' -> ' + tr(en)); n++; }
}
assert.equal(dryWhat('stake', { sol: '5' }), 'It stakes 5 SOL.'); n++;
assert.equal(dryWhat('repay', { usdc: 'max', coin: 'SOL', amount: 'max' }), 'It pays back all you owe and takes out all your SOL.'); n++;
// and word for word, with what can follow a line: a price tick, then the fee
is('It stakes 5 SOL.', '质押 5 SOL。');
is('It unstakes 5.00228288 SOL.', '解除质押 5.00228288 SOL。');
is('It withdraws 5.00228288 SOL to your wallet.', '提取 5.00228288 SOL 到你的钱包。');
is('It soaks 100 USDC.', '浸泡 100 USDC。');
is('It puts in 2 SOL and borrows 100 USDC.', '存入 2 SOL，并借 100 USDC。');
is('It puts in 0.01 cbBTC.', '存入 0.01 cbBTC。');
is('It borrows 99.5 USDC.', '借 99.5 USDC。');
is('It pays back 50 USDC.', '还款 50 USDC。');
is('It pays back all you owe and takes out all your SOL.', '还清全部欠款，并取出你全部的 SOL。');
is('It pays back 50 USDC and takes out 5 USDC.', '还款 50 USDC，并取出 5 USDC。');
is('It takes out 0.5 cbBTC.', '取出 0.5 cbBTC。');
is('It takes out all your ETH.', '取出你全部的 ETH。');
is('It boosts 1 SOL to 1.5x.', '把 1 SOL 放大到 1.5 倍。');
is('It unboosts your cbBTC.', '取消你的 cbBTC 放大。');
is('It stakes 5 SOL. Fee: 0.0125 SOL.', '质押 5 SOL。手续费：0.0125 SOL。');
is('It borrows 99.5 USDC. Prices moved a little.', '借 99.5 USDC。价格稍有变动。');
is('It puts in 2 SOL and borrows 99.5 USDC. Prices moved a little. Fee: 0.001 SOL.', '存入 2 SOL，并借 99.5 USDC。价格稍有变动。手续费：0.001 SOL。');
is('Approve it in your wallet. It boosts 1 SOL to 1.5x. Fee: 0.0025 SOL.', '请在钱包里确认。把 1 SOL 放大到 1.5 倍。手续费：0.0025 SOL。');
is('Approve it in your wallet. Puts in 200 USDC now. Buys 50 USDC of Staked SOL every week, 4 times. First buy right away.', '请在钱包里确认。现在存入 200 USDC。每周买 50 USDC 的 质押 SOL，共 4 次。马上第一次买入。');
// a drawn wash's payout that waits or goes out again
is('The laundry is low on SOL right now. Your wash goes out once it is topped up.', '洗衣店的 SOL 暂时不够。补足后，你的洗涤就会发出。');
is('Your SOL did not go out the first time. It will go out shortly.', '你的 SOL 第一次没有发出去。它很快就会发出。');
is('The swap could not go through, so your wash is paid in SOL. It is on its way.', '兑换没能完成，所以这次洗涤用 SOL 支付。它在路上了。');
is('The payment came in short. Your refund is on its way.', '付款金额不够。你的退款在路上了。');
same('A reason nobody wrote Chinese for. It is on its way.');
console.log(`zh: ${n} checks passed`);
