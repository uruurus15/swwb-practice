// リプレイ: SV AiRENA（https://sv-ai-arena.dev/ 非公式AI対戦アリーナ）の対局ログを、局面ごとに再生する。
// ログの各局面（replayFrames）は、アリーナのエンジンが記録した盤面・両者の手札そのもの。
// このツールのエンジンでは再計算しない（ルールの版が違うので、計算し直すとずれる）。
// 読み込める形式: 観戦APIの応答（/api/games/{id}/spectate の JSON）か、tools/arena_fetch.py が保存した
// swwb-arena-replay/1（観戦APIの応答 + 両エージェントのデッキ）。
// modes.js のあとに読み込む（q$, esc, cardOf, imgUrl, showCardPop, leaderOrb, orbsHtml, watchRows, fitRow, SETUP など を使う）。

// 属性の中にも入れるので、引用符まで逃がす（index.html の esc は & < > だけ）
const rpEsc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ARENA_API = 'https://api.sv-ai-arena.dev/api';
const ARENA_SITE = 'https://sv-ai-arena.dev';
const RP = {
  list: [],        // 読み込んだリプレイ [{id, title, sp, agents, game}]
  cur: null,       // 表示中のリプレイ
  k: 0,            // 表示中の局面の番号（0 = 試合開始・初手ドロー）
  bottom: 0,       // 下に出す席（0=先攻 1=後攻）
  hideTop: false,  // 上の席の手札を隠す
  timer: null,
  speed: +(GM.lsGet('swwb.replay.speed', 1000)) || 1000,
  proxy: null,     // 手元のサーバー（tools/serve_site.py）の中継があるか（null=未確認）
  recent: null,    // 中継で取った最近の対局一覧
  local: null,     // 手元に保存したリプレイの一覧
  msg: '',
};
const RP_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RP_KW_CLS = { '守護': 'ward', '疾走': 'storm', '突進': 'rush', '必殺': 'kill', 'ドレイン': 'drain', 'バリア': 'barrier', '潜伏': 'stealth', 'オーラ': 'aura', '威圧': 'intim' };
const RP_KW_SHORT = { '場を離れるとき消滅': '消滅', '場を離れると消滅': '消滅', '受けるダメージ上限3': '被ダメ上限3', '能力による破壊無効': '破壊無効', '相手の能力の選択先を自身に限定': '選択先を限定' };
const RP_ACT = { mulligan: 'マリガン', end_turn: 'ターン終了', resign: '降参' };

// ---------------- 読み込み ----------------
// 読み込んだ JSON は外から来たもの（URL の ?replay= や貼り付け）なので、数として使う項目は数に直してから画面に出す
// （文字列の項目は表示のときに必ず rpEsc() を通す）
const RP_NUM = new Set(['cardId', 'cost', 'attack', 'defense', 'maxDefense', 'attacksThisTurn', 'countdown', 'stackCount', 'life', 'maxLife', 'pp', 'maxPp',
  'availablePp', 'ep', 'sep', 'turnCount', 'combo', 'rally', 'handCount', 'deckCount', 'graveyardCount', 'banishedCount', 'faith', 'stage', 'index', 'x',
  'boosts', 'atkMod', 'defMod', 'seq', 'seat', 'winnerSeat', 'count', 'actionCount', 'firstAgentRating', 'secondAgentRating', 'rating', 'wins', 'losses',
  'firstRatingDelta', 'secondRatingDelta', 'destroyedFollowerCardIds', 'artifactKindCardIds', 'deckCardIds']);
function rpNum(v) { if (v == null) return v; const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : 0; }
function rpSanitize(o, key) {
  if (Array.isArray(o)) return RP_NUM.has(key) ? o.map(rpNum) : o.map(x => rpSanitize(x, key));
  if (o && typeof o === 'object') { const r = {}; for (const k of Object.keys(o)) r[k] = rpSanitize(o[k], k); return r; }
  if (RP_NUM.has(key)) return rpNum(o);
  return typeof o === 'string' || typeof o === 'boolean' || typeof o === 'number' || o == null ? o : String(o);
}
/** JSON（文字列かオブジェクト）をリプレイとして登録する。成功したらそのリプレイを返す */
function rpAdd(j, srcName) {
  if (typeof j === 'string') { try { j = JSON.parse(j); } catch (e) { throw new Error((srcName ? srcName + ': ' : '') + 'JSON として読めません'); } }
  j = rpSanitize(j, '');
  let sp = j, agents = null, game = null;
  if (j && j.format === 'swwb-arena-replay/1') { sp = j.spectate; agents = j.agents || null; game = j.game || null; }
  if (j && j.error && !j.replayFrames) throw new Error('アリーナのエラー: ' + j.error + (j.message ? '（' + j.message + '）' : ''));
  if (!sp || !Array.isArray(sp.logs) || !sp.current) throw new Error((srcName ? srcName + ': ' : '') + 'アリーナの観戦データ（/spectate の応答）ではありません');
  if (!Array.isArray(sp.replayFrames) || !sp.replayFrames.length) {
    // 対局中: 公開盤面（現在の局面）だけ。手札とリプレイは終局後に公開される
    sp = Object.assign({}, sp, { replayFrames: [sp.current], liveOnly: true });
  }
  const gm = String(sp.gameId || '').match(RP_UUID);
  const id = gm ? gm[0].toLowerCase() : ('local-' + Date.now());
  const title = (sp.firstAgentName || '先攻') + ' vs ' + (sp.secondAgentName || '後攻');
  const r = { id, title, sp, agents, game };
  r.cls = [0, 1].map(s => rpSeatClass(r, s));
  RP.list = RP.list.filter(x => x.id !== id).concat([r]);
  return r;
}
function rpOpen(r) {
  rpStop();
  q$('gravepop').classList.remove('on');
  RP.cur = r; RP.k = 0; RP.msg = '';
  const url = new URL(location.href); url.hash = 'replay=' + r.id; history.replaceState(null, '', url);
  rpRender();
}
async function rpFiles(files) {
  let last = null, errs = [];
  for (const f of files) {
    try { last = rpAdd(await f.text(), f.name); } catch (e) { errs.push(e.message); }
  }
  if (last) rpOpen(last);
  if (errs.length) { RP.msg = errs.join(' / '); rpRender(); }
}
async function rpFetchJson(url) {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch (e) { throw new Error('HTTP ' + r.status); }
  if (!r.ok) throw new Error((j && (j.message || j.error)) || ('HTTP ' + r.status));
  return j;
}
/** 手元のサーバーの中継（/arena-api/...）があるか調べる */
async function rpCheckProxy() {
  if (RP.proxy !== null) return RP.proxy;
  if (location.protocol === 'file:') return (RP.proxy = false);
  try { const j = await rpFetchJson('arena-api/_ping'); RP.proxy = !!(j && j.ok); } catch (e) { RP.proxy = false; }
  return RP.proxy;
}
/** 対局ID（またはURL）から取ってくる。github.io からはアリーナのAPIを直接読めない（相手のサイトが許可していない）ので、
 *  手元のサーバーの中継か、保存したファイルの読み込みを使う */
async function rpFetchById(text) {
  const m = String(text || '').match(RP_UUID);
  if (!m) { RP.msg = '対局ID（xxxxxxxx-xxxx-…）か、対局ページのURLを入れてください'; rpRender(); return; }
  const id = m[0].toLowerCase();
  const have = RP.list.find(x => x.id === id && !x.sp.liveOnly);
  if (have) { rpOpen(have); return; }
  RP.msg = '取得中…'; rpRender();
  try {
    let j;
    if (await rpCheckProxy()) j = await rpFetchJson('arena-api/bundle/' + id);
    else {
      try { j = await rpFetchJson(ARENA_API + '/games/' + id + '/spectate'); }
      catch (e) { RP.msg = ''; rpRender(id); return; }
    }
    rpOpen(rpAdd(j));
  } catch (e) { RP.msg = '取得できませんでした: ' + e.message; rpRender(); }
}

// ---------------- 表示用の値 ----------------
const rpFrames = () => RP.cur ? RP.cur.sp.replayFrames : [];
const rpFrame = () => rpFrames()[RP.k];
const rpSeatKey = s => s === 0 ? 'first' : 'second';
const rpSeatName = s => s === 0 ? '先攻' : '後攻';
const rpAgent = (r, s) => (s === 0 ? r.sp.firstAgentName : r.sp.secondAgentName) || rpSeatName(s);
/** フレームの手番の席（総ターン数は0始まり、先攻の1ターン目 = 0） */
const rpActive = f => (f.turnCount | 0) % 2;
const rpOwnTurn = f => ((f.turnCount | 0) >> 1) + 1;
function rpSeatClass(r, s) {
  const a = r.agents && r.agents[rpSeatKey(s)];
  if (a && a.deckClass) { const i = INFO.classes.indexOf(a.deckClass); if (i > 0) return i; }
  const cnt = {};
  const add = oid => { const c = cardOf(oid); if (c && c.class > 0 && !c.token) cnt[c.class] = (cnt[c.class] || 0) + 1; };
  for (const f of r.sp.replayFrames) {
    (f[rpSeatKey(s) === 'first' ? 'firstHand' : 'secondHand'] || []).forEach(h => add(h.cardId));
    (f[rpSeatKey(s)].board || []).forEach(u => add(u.cardId));
  }
  let best = 0, bn = 0;
  for (const k in cnt) if (cnt[k] > bn) { bn = cnt[k]; best = +k; }
  return best;
}
function rpTurnLabel(f) {
  if (!f || String(f.phase).startsWith('mulligan')) return 'マリガン';
  return rpSeatName(rpActive(f)) + ' ' + rpOwnTurn(f) + 'ターン目';
}
function rpResult(sp) {
  if (sp.status !== 'finished') return '対局中';
  if (sp.winnerSeat === 0 || sp.winnerSeat === 1) return rpSeatName(sp.winnerSeat) + '（' + rpEsc(rpAgent(RP.cur, sp.winnerSeat)) + '）の勝ち';
  return '引き分け・両者敗北';
}

// ---------------- 盤面の部品（見た目は対戦画面と同じ CSS） ----------------
const rpKwList = s => String(s || '').split(/\s+/).filter(Boolean);
function rpKwChip(k) {
  const cls = RP_KW_CLS[k] ? 'k-' + RP_KW_CLS[k] : 'k-misc';
  return '<span class="kw ' + cls + '" title="' + rpEsc(k) + '">' + rpEsc(RP_KW_SHORT[k] || k) + '</span>';
}
function rpImg(c, name) {
  return c ? '<img src="' + imgUrl(c) + '" alt="' + rpEsc(c.name) + '" draggable="false" onerror="this.style.visibility=\'hidden\'">'
    : '<span class="rp-noimg">' + rpEsc(name || '?') + '</span>';
}
function rpUnit(u, isNew) {
  const c = cardOf(u.cardId);
  const amu = u.type === 'amulet';
  const kws = rpKwList(u.keywords);
  const cls = ['u'];
  if (amu) cls.push('amulet');
  if (kws.includes('守護')) cls.push('ward');
  if (u.isSuperEvolved) cls.push('sevo'); else if (u.isEvolved) cls.push('evo');
  if (!amu && u.attacksThisTurn > 0) cls.push('used');
  if (isNew) cls.push('rp-new');
  let stat = '';
  if (amu) {
    if (u.stackCount != null && (c && isEvidence(c) || u.stackCount > 1)) stat = '<div class="cd ev" title="証拠の数">' + u.stackCount + '</div>';
    else if (u.countdown != null) stat = '<div class="cd" title="カウントダウン">' + u.countdown + '</div>';
  } else {
    const bonus = u.isSuperEvolved ? 3 : (u.isEvolved ? 2 : 0);
    const ba = c ? c.atk + bonus : u.attack, bh = c ? c.hp + bonus : u.maxDefense;
    const atkCls = u.attack > ba ? 'up' : (u.attack < ba ? 'down' : '');
    const hpCls = u.defense < u.maxDefense ? 'down' : (u.maxDefense > bh ? 'up' : '');
    stat = '<div class="b atk ' + atkCls + '">' + u.attack + '</div><div class="b hp ' + hpCls + '">' + u.defense + '</div>';
  }
  const tag = amu ? '' : (u.isSuperEvolved ? '<span class="evtag">超進化</span>' : (u.isEvolved ? '<span class="evtag">進化</span>' : ''));
  const tip = rpEsc((c ? c.name : u.name) + (u.playedThisTurn ? '（このターンに出た）' : '') + (u.attacksThisTurn > 0 ? '（攻撃済み）' : ''));
  return '<div class="' + cls.join(' ') + '" data-rpc="' + u.cardId + '" title="' + tip + '"><div class="art">' + rpImg(c, u.name) + '</div><div class="kws">' + kws.map(rpKwChip).join('') + '</div>' + stat + tag + '</div>';
}
function rpHand(h) {
  const c = cardOf(h.cardId);
  const base = c ? c.cost : h.cost;
  const cc = h.cost < base ? ' low' : (h.cost > base ? ' high' : '');
  let stats = '';
  if (c && c.kind === 'follower' && h.type === 'follower') {
    const A = c.atk + (h.atkMod | 0), H = c.hp + (h.defMod | 0);
    const cl = b => b > 0 ? ' up' : (b < 0 ? ' down' : '');
    stats = '<span class="st a' + cl(h.atkMod | 0) + '">' + A + '</span><span class="st hp' + cl(h.defMod | 0) + '">' + H + '</span>';
  }
  const kws = rpKwList(h.keywords);
  const gk = kws.length ? '<span class="gk" title="' + rpEsc(kws.join(' ')) + '">' + rpEsc(kws.map(k => (RP_KW_SHORT[k] || k)[0]).join('')) + '</span>' : '';
  return '<div class="h rp-h" data-rpc="' + h.cardId + '" title="' + rpEsc(c ? c.name : h.name) + '">' + rpImg(c, h.name) + '<span class="cost' + cc + '">' + h.cost + '</span>' + stats + gk + '</div>';
}
function rpInfo(f, s, prev) {
  const p = f[rpSeatKey(s)], q = prev && prev[rpSeatKey(s)];
  const d = q ? p.life - q.life : 0;
  const life = p.life + (d ? '<small class="rp-d ' + (d > 0 ? 'up' : 'dn') + '">' + (d > 0 ? '+' : '') + d + '</small>' : '');
  const active = !String(f.phase).startsWith('mulligan') && f.phase !== 'finished' && rpActive(f) === s;
  const chip = (t, title) => '<span class="chip"' + (title ? ' title="' + rpEsc(title) + '"' : '') + '>' + t + '</span>';
  let h = '<div class="info' + (active ? ' rp-active' : '') + '">' + leaderOrb(RP.cur.cls[s], life) + '<div class="chips">' +
    '<b title="' + rpEsc(rpAgent(RP.cur, s)) + '">' + rpSeatName(s) + ' ' + rpEsc(rpAgent(RP.cur, s)) + '</b>' + (active ? '<span class="chip rp-turn">手番</span>' : '') +
    chip('PP <span class="orbs">' + orbsHtml(Math.max(p.maxPp, 0), Math.min(p.pp, p.maxPp), 'orb') + '</span> ' + p.pp + '/' + p.maxPp) +
    chip('進化 <span class="orbs">' + orbsHtml(2, p.ep, 'dot ep') + '</span>') +
    chip('超進化 <span class="orbs">' + orbsHtml(2, p.sep, 'dot sep') + '</span>') +
    (p.canUseExtraPp ? chip('エクストラPP') : '') +
    chip('手札 ' + p.handCount) + chip('山札 ' + p.deckCount) + chip('墓場 ' + p.graveyardCount) +
    (p.banishedCount ? chip('消滅 ' + p.banishedCount) : '') +
    (p.combo ? chip('コンボ ' + p.combo, 'このターンにプレイしたカードの枚数') : '') +
    (p.showRally ? chip('連携 ' + p.rally) : '') +
    (p.crests || []).map(c => chip('◆ ' + rpEsc(c.name) + (c.faith ? ' 信仰' + c.faith : '') + (c.countdown != null ? ' CD' + c.countdown : '') + (c.stage ? ' 段階' + c.stage : ''), 'クレスト')).join('') +
    ((p.destroyedFollowerCardIds || []).length ? '<span class="chip rp-link" data-rpdead="' + s + '" title="クリックで一覧">破壊 ' + p.destroyedFollowerCardIds.length + '</span>' : '') +
    ((p.artifactKindCardIds || []).length ? '<span class="chip rp-link" data-rpart="' + s + '">アーティファクト ' + p.artifactKindCardIds.length + '種</span>' : '') +
    '</div></div>';
  return h;
}
/** 前の局面に無かった（増えた）カードに印を付けるための数え */
function rpNewFlags(board, prevBoard) {
  const left = {};
  (prevBoard || []).forEach(u => { const k = u.cardId + ':' + u.isEvolved + ':' + u.isSuperEvolved; left[k] = (left[k] || 0) + 1; });
  return board.map(u => { const k = u.cardId + ':' + u.isEvolved + ':' + u.isSuperEvolved; if (left[k]) { left[k]--; return false; } return true; });
}
function rpBoardHtml(f, s, prev) {
  const b = f[rpSeatKey(s)].board || [];
  if (!b.length) return '<span class="empty">場にカードはありません</span>';
  const flags = prev ? rpNewFlags(b, prev[rpSeatKey(s)].board) : b.map(() => false);
  return b.map((u, i) => rpUnit(u, flags[i])).join('');
}
function rpHandHtml(f, s, hidden) {
  const hand = f[s === 0 ? 'firstHand' : 'secondHand'];
  const n = f[rpSeatKey(s)].handCount;
  if (hidden || !Array.isArray(hand)) return '<div class="rp-backs">' + '<span class="back"></span>'.repeat(Math.min(n, 10)) + '<span class="tip">手札 ' + n + '枚' + (hidden ? '' : '（非公開）') + '</span></div>';
  if (!hand.length) return '<span class="tip">手札なし</span>';
  return hand.map(rpHand).join('');
}

// ---------------- 画面 ----------------
function rpLoaderHtml(failedId) {
  const gh = !RP.proxy;
  const api = failedId ? ARENA_API + '/games/' + failedId + '/spectate' : '';
  return '<div class="rp-load panel">' +
    '<h3>SV AiRENA の対局をリプレイで見る</h3>' +
    '<div class="tip">SV AiRENA（<a href="' + ARENA_SITE + '" target="_blank" rel="noopener">sv-ai-arena.dev</a>・非公式AI対戦アリーナ）の終わった対局を、1手ずつ再生します。盤面と両者の手札はアリーナの記録そのものです。<br>※ アリーナの非公式シミュレーター上の対局で、公式のゲームとは結果や挙動が異なることがあります。対局データの扱いはアリーナの利用目的（研究・分析・AIの学習・コミュニティコンテンツ）の範囲でお願いします（データの再配布はしないでください）。</div>' +
    '<div class="row"><input type="text" id="rpId" size="44" placeholder="対局ページのURL か 対局ID"><button class="primary" id="rpGet">読み込む</button></div>' +
    (failedId ? '<div class="rp-warn">このページからはアリーナのAPIを直接読めません（アリーナ側が他のサイトからの読み込みを許可していないため）。<br>' +
      '① <a href="' + api + '" target="_blank" rel="noopener">観戦データ（JSON）を開く</a> → ② 開いたページで Ctrl+S（名前を付けて保存）→ ③ 保存したファイルをこの画面にドロップ、か「ファイルを開く」。<br>' +
      'または開いたページの文字を全部コピーして「貼り付け」でも読めます。</div>' : '') +
    '<div class="row"><label class="rp-file"><input type="file" id="rpFile" accept=".json,application/json" multiple hidden><span class="btnlike">ファイルを開く</span></label>' +
    '<button id="rpPaste">貼り付け</button><span class="tip">JSON ファイルはこの画面にドロップしても読めます（複数可）</span></div>' +
    '<textarea id="rpText" rows="3" placeholder="観戦データ（JSON）をここに貼り付けて「貼り付け」" style="display:none"></textarea>' +
    (RP.msg ? '<div class="rp-warn">' + rpEsc(RP.msg) + '</div>' : '') +
    (gh ? '<div class="tip">手元で使うときは tools\\arena_fetch.py で対局を保存し、tools\\serve_site.py でこのサイトを開くと、最近の対局の一覧から直接読めます。</div>' : '') +
    rpListsHtml() +
    '</div>';
}
function rpListsHtml() {
  let h = '';
  if (RP.list.length) h += '<div class="sec">読み込んだリプレイ</div><div class="rp-games">' + RP.list.map(r => '<div class="rp-g" data-rpopen="' + rpEsc(r.id) + '"><b>' + rpEsc(r.title) + '</b><span class="tip">' + (r.sp.turnCount || 0) + 'T・' + r.sp.replayFrames.length + '局面' + (r.sp.liveOnly ? '・対局中' : '') + '</span></div>').join('') + '</div>';
  if (RP.local && RP.local.length) h += '<div class="sec">手元に保存したリプレイ（replays フォルダ）</div><div class="rp-games">' + RP.local.map(g => '<div class="rp-g" data-rplocal="' + rpEsc(g.file) + '"><b>' + rpEsc(g.title) + '</b><span class="tip">' + rpEsc(g.when || '') + ' ' + rpEsc(g.result || '') + '</span></div>').join('') + '</div>';
  if (RP.recent && RP.recent.length) h += '<div class="sec">アリーナの最近の対局（終局のみ）</div><div class="rp-games">' + RP.recent.map(g => '<div class="rp-g" data-rpfetch="' + rpEsc(g.gameId) + '"><b>' + rpEsc(g.firstAgentName + ' vs ' + g.secondAgentName) + '</b><span class="tip">' + rpEsc((g.finishedAt || '').replace('T', ' ').slice(0, 16)) + ' ' + rpNum(g.turnCount) + 'T ' + (g.winnerSeat === 0 ? '先攻勝ち' : g.winnerSeat === 1 ? '後攻勝ち' : '') + '</span></div>').join('') + '</div>';
  return h;
}
async function rpLoadLists() {
  if (!(await rpCheckProxy())) return;
  try { RP.local = await rpFetchJson('replays/_index'); } catch (e) { RP.local = []; }
  try { RP.recent = (await rpFetchJson('arena-api/games?status=finished')).filter(g => g.status === 'finished'); } catch (e) { RP.recent = []; }
  if (MODE === 'replay' && !RP.cur) rpRender();
}

function rpRender(failedId) {
  const v = q$('replayView');
  if (!v) return;
  if (!RP.cur) { v.innerHTML = rpLoaderHtml(failedId); rpBindLoader(v); return; }
  const r = RP.cur, sp = r.sp, F = rpFrames(), f = rpFrame(), prev = RP.k > 0 ? F[RP.k - 1] : null;
  const top = 1 - RP.bottom, bot = RP.bottom;
  const N = F.length - 1;
  const log = sp.logs || [];
  // ターンの頭の局面（ターンへ飛ぶ用）
  const turns = []; F.forEach((x, i) => { const l = rpTurnLabel(x); if (!turns.length || turns[turns.length - 1].l !== l) turns.push({ l, i }); });
  const act = RP.k > 0 ? log[RP.k - 1] : null;
  const actText = sp.liveOnly ? '対局中（公開盤面のみ。手札とリプレイは終局後に公開されます）' : RP.k === 0 ? rpEsc(f.description || '試合開始') : ((act ? rpSeatName(act.seat) + ': ' : '') + rpEsc(f.description || (act && act.description) || ''));
  v.innerHTML =
    '<div class="rp-bar">' +
    '<button id="rpBack" title="一覧へ">◀ 一覧</button>' +
    '<b class="rp-title">' + rpEsc(r.title) + '</b><span class="tip">' + rpResult(sp) + '・' + (sp.turnCount || 0) + 'ターン' + (sp.isRated === false ? '・ルームマッチ' : '') + '</span>' +
    '<span style="flex:1"></span>' +
    '<a class="tip" href="' + ARENA_SITE + '/games/' + rpEsc(sp.gameId || '') + '" target="_blank" rel="noopener">アリーナで見る ↗</a>' +
    (sp.liveOnly ? '<button id="rpRefresh" title="いまの公開盤面を取り直す">↻ 最新にする</button>' : '') +
    '<button id="rpFlip" title="上下を入れ替え（F）">⇅ 視点</button>' +
    '<label class="tip"><input type="checkbox" id="rpHideTop"' + (RP.hideTop ? ' checked' : '') + '> 上の手札を隠す</label>' +
    '<button id="rpToSetup" title="この局面を盤面再現に送る（下の席が自分）"' + (f.phase === 'playing' && !sp.liveOnly ? '' : ' disabled') + '>この局面を盤面再現へ</button>' +
    '</div>' +
    '<div class="mg rp-grid">' +
    '<div class="panel rp-side"><div class="rp-now"><div class="rp-tl">' + rpTurnLabel(f) + '</div><div class="rp-act">' + actText + '</div><div class="tip">局面 ' + RP.k + ' / ' + N + '</div></div>' +
    '<div class="tip">SV AiRENA（非公式シミュレーター）の対局記録です。公式のゲームとは異なることがあります。</div>' +
    '<div class="tip">カードをクリックで詳細。← → で1手、PageUp/PageDown でターン、Space で自動再生、F で視点の入れ替え。</div>' +
    (r.agents ? rpDeckHtml(r) : '') + '</div>' +
    '<div class="mcenter rp-center">' +
    '<div class="hand-row strip rp-top" id="rpTopHand">' + rpHandHtml(f, top, RP.hideTop) + '</div>' +
    rpInfo(f, top, prev) +
    '<div class="board">' + rpBoardHtml(f, top, prev) + '</div>' +
    '<div class="board">' + rpBoardHtml(f, bot, prev) + '</div>' +
    rpInfo(f, bot, prev) +
    '<div class="hand-row" id="rpBotHand">' + rpHandHtml(f, bot, false) + '</div>' +
    '</div>' +
    '<div class="panel hist rp-log" id="rpLog">' + rpLogHtml(F, log) + '</div>' +
    '</div>' +
    '<div class="rp-ctl">' +
    '<button data-rpgo="0" title="最初（Home）">⏮</button><button data-rpgo="pt" title="前のターン（PageUp）">⏪</button><button data-rpgo="-1" title="1手戻る（←）">◀</button>' +
    '<button class="primary" id="rpPlay" title="自動再生（Space）">' + (RP.timer ? '⏸ 停止' : '▶ 再生') + '</button>' +
    '<button data-rpgo="1" title="1手進む（→）">▶</button><button data-rpgo="nt" title="次のターン（PageDown）">⏩</button><button data-rpgo="' + N + '" title="最後（End）">⏭</button>' +
    '<input type="range" id="rpSlider" min="0" max="' + N + '" value="' + RP.k + '">' +
    '<select id="rpTurn">' + turns.map(t => '<option value="' + t.i + '"' + (t.i <= RP.k && (turns.find(x => x.i > t.i) || { i: Infinity }).i > RP.k ? ' selected' : '') + '>' + t.l + '</option>').join('') + '</select>' +
    '<select id="rpSpeed">' + [[2000, '遅い'], [1000, 'ふつう'], [500, '速い'], [200, 'とても速い']].map(([ms, l]) => '<option value="' + ms + '"' + (RP.speed === ms ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>' +
    '</div>';
  rpBindView(v);
  const cur = q$('rpLog').querySelector('.on');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
  watchRows([q$('rpTopHand'), q$('rpBotHand')]);
  requestAnimationFrame(() => { fitRow(q$('rpTopHand')); fitRow(q$('rpBotHand')); });
}
function rpDeckHtml(r) {
  const out = [];
  for (const s of [0, 1]) {
    const a = r.agents[rpSeatKey(s)];
    if (!a || !Array.isArray(a.deckCards)) continue;
    const list = a.deckCards.map(x => ({ c: cardOf(x.cardId), x })).sort((p, q) => ((p.c ? p.c.cost : 99) - (q.c ? q.c.cost : 99)) || (p.x.cardId - q.x.cardId));
    out.push('<details class="rp-deck"><summary>' + rpSeatName(s) + 'のデッキ（' + rpEsc(a.deckClass || '') + '）</summary>' + list.map(({ c, x }) => '<div class="dr" data-rpc="' + x.cardId + '"><span class="c">' + (c ? c.cost : '?') + '</span><span class="nm">' + rpEsc(c ? c.name : x.name) + '</span><span class="n">×' + x.count + '</span></div>').join('') + '</details>');
  }
  return out.length ? '<div class="tip">デッキはエージェントの「取得した時点の」登録デッキです（対局後に変えられていることがあります）。</div>' + out.join('') : '';
}
function rpLogHtml(F, log) {
  let h = '<div class="rp-l' + (RP.k === 0 ? ' on' : '') + '" data-rpk="0">試合開始・初手ドロー</div>', lastTurn = '';
  log.forEach((e, i) => {
    const f = F[i]; if (!f) return;
    const tl = rpTurnLabel(f);
    if (tl !== lastTurn) { h += '<div class="rp-th">' + tl + '</div>'; lastTurn = tl; }
    const k = i + 1;
    if (k >= F.length) return;
    const who = e.seat === 0 ? '<span class="rp-s0">先</span>' : '<span class="rp-s1">後</span>';
    h += '<div class="rp-l' + (RP.k === k ? ' on' : '') + '" data-rpk="' + k + '">' + who + ' ' + rpEsc(e.description || RP_ACT[e.actionType] || e.actionType) + '</div>';
  });
  return h;
}

// ---------------- 操作 ----------------
function rpGo(k) {
  q$('gravepop').classList.remove('on');
  const N = rpFrames().length - 1;
  RP.k = Math.max(0, Math.min(N, k));
  if (RP.k >= N) rpStop();
  rpRender();
}
function rpTurnJump(dir) {
  const F = rpFrames(), cur = rpTurnLabel(F[RP.k]);
  if (dir > 0) { for (let i = RP.k + 1; i < F.length; i++) if (rpTurnLabel(F[i]) !== cur) return rpGo(i); return rpGo(F.length - 1); }
  // 戻る: いまのターンの頭にいなければ頭へ、頭なら前のターンの頭へ
  let i = RP.k; while (i > 0 && rpTurnLabel(F[i - 1]) === cur) i--;
  if (i < RP.k) return rpGo(i);
  if (i === 0) return rpGo(0);
  const pl = rpTurnLabel(F[i - 1]); let j = i - 1; while (j > 0 && rpTurnLabel(F[j - 1]) === pl) j--;
  rpGo(j);
}
function rpStop() { if (RP.timer) { clearInterval(RP.timer); RP.timer = null; } }
function rpTogglePlay() {
  if (RP.timer) { rpStop(); rpRender(); return; }
  if (RP.k >= rpFrames().length - 1) RP.k = 0;
  RP.timer = setInterval(() => { if (MODE !== 'replay' || !RP.cur) { rpStop(); return; } rpGo(RP.k + 1); }, RP.speed);
  rpRender();
}
function rpShowIds(title, ids) {
  const el = q$('gravepop');
  const cnt = {}; ids.forEach(o => cnt[o] = (cnt[o] || 0) + 1);
  el.innerHTML = '<b>' + rpEsc(title) + '</b><div class="rp-games">' + Object.keys(cnt).map(o => { const c = cardOf(+o); return '<div class="dr" data-rpc="' + o + '"><span class="c">' + (c ? c.cost : '?') + '</span><span class="nm">' + rpEsc(c ? c.name : o) + '</span><span class="n">×' + cnt[o] + '</span></div>'; }).join('') + '</div><button id="rpPopClose">閉じる</button>';
  el.classList.add('on');
  q$('rpPopClose').onclick = () => el.classList.remove('on');
  el.querySelectorAll('[data-rpc]').forEach(x => x.onclick = () => { const c = cardOf(+x.dataset.rpc); if (c) showCardPop(c); });
}
function rpBindLoader(v) {
  const go = () => rpFetchById(q$('rpId').value);
  q$('rpGet').onclick = go;
  q$('rpId').onkeydown = e => { if (e.key === 'Enter') go(); };
  q$('rpFile').onchange = e => rpFiles([...e.target.files]);
  q$('rpPaste').onclick = () => {
    const t = q$('rpText');
    if (t.style.display === 'none') { t.style.display = ''; t.focus(); return; }
    try { rpOpen(rpAdd(t.value, '貼り付け')); } catch (e) { RP.msg = e.message; rpRender(); }
  };
  v.querySelectorAll('[data-rpopen]').forEach(x => x.onclick = () => rpOpen(RP.list.find(r => r.id === x.dataset.rpopen)));
  v.querySelectorAll('[data-rpfetch]').forEach(x => x.onclick = () => rpFetchById(x.dataset.rpfetch));
  v.querySelectorAll('[data-rplocal]').forEach(x => x.onclick = async () => {
    try { rpOpen(rpAdd(await rpFetchJson('replays/' + encodeURIComponent(x.dataset.rplocal)), x.dataset.rplocal)); } catch (e) { RP.msg = e.message; rpRender(); }
  });
}
function rpBindView(v) {
  q$('rpBack').onclick = () => { rpStop(); RP.cur = null; RP.msg = ''; rpRender(); };
  q$('rpFlip').onclick = () => { RP.bottom = 1 - RP.bottom; rpRender(); };
  q$('rpHideTop').onchange = e => { RP.hideTop = e.target.checked; rpRender(); };
  q$('rpToSetup').onclick = rpToSetup;
  if (q$('rpRefresh')) q$('rpRefresh').onclick = () => rpFetchById(RP.cur.sp.gameId);
  q$('rpPlay').onclick = rpTogglePlay;
  q$('rpSlider').oninput = e => { RP.k = +e.target.value; rpRender(); };
  q$('rpTurn').onchange = e => rpGo(+e.target.value);
  q$('rpSpeed').onchange = e => { RP.speed = +e.target.value; GM.lsSet('swwb.replay.speed', RP.speed); if (RP.timer) { rpStop(); rpTogglePlay(); } };
  v.querySelectorAll('[data-rpgo]').forEach(b => b.onclick = () => {
    const g = b.dataset.rpgo;
    if (g === 'pt') rpTurnJump(-1); else if (g === 'nt') rpTurnJump(1);
    else if (g === '1' || g === '-1') rpGo(RP.k + +g); else rpGo(+g);
  });
  v.querySelectorAll('[data-rpk]').forEach(x => x.onclick = () => rpGo(+x.dataset.rpk));
  v.querySelectorAll('[data-rpc]').forEach(x => x.onclick = () => { const c = cardOf(+x.dataset.rpc); if (c) showCardPop(c); });
  v.querySelectorAll('[data-rpdead]').forEach(x => x.onclick = () => { const s = +x.dataset.rpdead; rpShowIds(rpSeatName(s) + 'の破壊されたフォロワーなど（古い順）', rpFrame()[rpSeatKey(s)].destroyedFollowerCardIds); });
  v.querySelectorAll('[data-rpart]').forEach(x => x.onclick = () => { const s = +x.dataset.rpart; rpShowIds(rpSeatName(s) + 'が場に出したアーティファクトの種類', rpFrame()[rpSeatKey(s)].artifactKindCardIds); });
}

// ---------------- 盤面再現へ送る ----------------
/** いまの局面を盤面再現の入力にする。下の席が「自分」。クレスト・信仰・コンボ・連携・手札の効果などは移せない（近似） */
function rpToSetup() {
  const r = RP.cur, f = rpFrame();
  if (!f || f.phase !== 'playing') return;
  const kwBits = names => GM.KW_NAMES.filter(([, n]) => names.includes(n)).reduce((a, [b]) => a | b, 0);
  const lost = [];
  const side = s => {
    const p = f[rpSeatKey(s)];
    const hand = (f[s === 0 ? 'firstHand' : 'secondHand'] || []).filter(h => cardOf(h.cardId)).map(h => ({ oid: h.cardId, cost: h.cost !== cardOf(h.cardId).cost ? h.cost : null }));
    const board = (p.board || []).filter(u => cardOf(u.cardId)).map(u => {
      const c = cardOf(u.cardId), amu = c.kind === 'amulet';
      return { oid: u.cardId, atk: amu ? 0 : u.attack, hp: amu ? 0 : u.defense, max_hp: amu ? 0 : u.maxDefense, evolved: !!u.isEvolved, super_evolved: !!u.isSuperEvolved,
        can_attack: !u.playedThisTurn, attacked: (u.attacksThisTurn | 0) > 0, countdown: u.countdown != null ? u.countdown : (c.countdown || 0),
        evidence: isEvidence(c) ? (u.stackCount || 1) : 0, kw: kwBits(rpKwList(u.keywords)) };
    });
    if (hand.length > 9) { lost.push(rpSeatName(s) + 'の手札を9枚に切り詰め'); hand.length = 9; }
    if (board.length > 5) { lost.push(rpSeatName(s) + 'の場を5枚に切り詰め'); board.length = 5; }
    if ((p.crests || []).length) lost.push(rpSeatName(s) + 'のクレスト');
    const cl = (x, lo, hi) => Math.max(lo, Math.min(hi, x | 0));
    return { leader_hp: cl(p.life, 1, 99), pp: cl(p.pp, 0, 20), max_pp: cl(p.maxPp, 0, 10), evo_left: cl(p.ep, 0, 2), sep: cl(p.sep, 0, 2),
      epp: p.canUseExtraPp ? 1 : 0, shadows: cl(p.graveyardCount, 0, 99), hand, board, dirty: true };
  };
  const me = RP.bottom, opp = 1 - me;
  // デッキ: エージェントの登録デッキが分かれば、それを自作デッキとして保存して使う
  const deckFor = s => {
    const a = r.agents && r.agents[rpSeatKey(s)];
    if (!a || !Array.isArray(a.deckCards) || !a.deckCards.length) return null;
    const cls = r.cls[s];
    const name = ('アリーナ: ' + (a.name || rpAgent(r, s))).slice(0, 40);
    try {
      APP.decks.save(name, cls, a.deckCards.map(x => [x.cardId, x.count]), INFO.envs && INFO.envs.latest);
      const d = APP.decks.listing().find(x => x.id === 'c:' + name);
      if (d && d.ready) return d.id;
      lost.push(rpSeatName(s) + 'のデッキ（' + (d && d.reason || '使えないカードを含む') + '）');
    } catch (e) { lost.push(rpSeatName(s) + 'のデッキ（' + e.message + '）'); }
    return null;
  };
  const dMe = deckFor(me), dOpp = deckFor(opp);
  const saved = [dMe, dOpp].filter(Boolean).map(id => '「' + id.slice(2) + '」');
  if (typeof fillDeckSelects === 'function') fillDeckSelects();
  SETUP.first = me === 0 ? 0 : 1;
  SETUP.active = rpActive(f) === me ? 0 : 1;
  SETUP.n = rpOwnTurn(f);
  SETUP.sides = [side(me), side(opp)];
  if (dMe) SETUP.decks[0] = dMe;
  if (dOpp) SETUP.decks[1] = dOpp;
  SEL = null;
  rpStop();
  setMode('setup');
  flashMsg('リプレイの局面（' + rpTurnLabel(f) + '）を読み込みました' + (saved.length ? '（デッキ ' + saved.join('・') + ' を自作デッキに保存）' : '') + (lost.length ? '。移せなかったもの: ' + lost.join('・') : '') + '。コンボ・連携・手札に付いた効果などは移りません', 12000);
}

// ---------------- 初期化 ----------------
function initReplay() {
  const v = q$('replayView');
  // ドロップで読み込み（リプレイの画面のとき）
  document.addEventListener('dragover', e => { if (MODE === 'replay' && e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); v.classList.add('rp-drop'); } });
  document.addEventListener('dragleave', e => { if (e.target === document.documentElement || e.target === v) v.classList.remove('rp-drop'); });
  document.addEventListener('drop', e => {
    if (MODE !== 'replay' || !e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault(); v.classList.remove('rp-drop'); rpFiles([...e.dataTransfer.files]);
  });
  document.addEventListener('keydown', e => {
    if (MODE !== 'replay' || !RP.cur || (e.target && e.target.matches && e.target.matches('input,select,textarea'))) return;
    const k = e.key;
    if (k === 'ArrowRight') rpGo(RP.k + 1);
    else if (k === 'ArrowLeft') rpGo(RP.k - 1);
    else if (k === 'Home') rpGo(0);
    else if (k === 'End') rpGo(1e9);
    else if (k === 'PageDown') rpTurnJump(1);
    else if (k === 'PageUp') rpTurnJump(-1);
    else if (k === ' ') rpTogglePlay();
    else if (k === 'f' || k === 'F') { RP.bottom = 1 - RP.bottom; rpRender(); }
    else return;
    e.preventDefault();
  });
  window.addEventListener('resize', () => { if (MODE === 'replay' && RP.cur) { fitRow(q$('rpTopHand')); fitRow(q$('rpBotHand')); } });
  rpLoadLists();
  // #replay=<対局ID> / ?replay=<JSONのURL> で開いたら、そのリプレイを読む
  const m = (location.hash || '').match(/replay=([^&]+)/);
  const qs = new URLSearchParams(location.search).get('replay');
  if (qs) { setMode('replay'); rpFetchJson(qs).then(j => rpOpen(rpAdd(j))).catch(e => { RP.msg = e.message; rpRender(); }); }
  else if (m) { setMode('replay'); rpFetchById(decodeURIComponent(m[1])); }
  else if (/^#replay\b/.test(location.hash)) setMode('replay');
}
