'use strict';

/* ============================================================
   Бот взаимной активности — v4.6.3
   Один файл, без зависимостей. Node 18+ (проверено на Node 20).
   Вместо VIP и донатов: вклад, ранги и награды за активность.
   ============================================================ */

const fs = require('fs');
const path = require('path');

/* ---------- чтение .env ---------- */
const ENV = (() => {
  const e = Object.assign({}, process.env);
  try {
    const p = path.join(__dirname, '.env');
    if (fs.existsSync(p)) {
      for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
        if (m && e[m[1]] === undefined) e[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
      }
    }
  } catch (_) { /* файла .env может не быть — не страшно */ }
  return e;
})();

const CFG = {
  token: ENV.VK_TOKEN || '',
  groupId: parseInt(ENV.GROUP_ID, 10) || 0,
  admins: String(ENV.ADMINS || '').split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => n > 0),
  dataDir: ENV.DATA_DIR || path.join(__dirname, 'data'),
  apiV: ENV.VK_API_V || '5.199',
  joinMin: 10,   /* окно присоединения к раунду, мин */
  introMin: 25,  /* этап «Знакомство», мин */
  postMin: 40,   /* этап «Посты и лайки», мин */
  pauseH: 48,    /* перерыв за неактивность, часов */
  refTiers: { 3: 24, 6: 48 }, /* приглашённых -> буст, ч */
  feedMax: 50,
};

function log() {
  console.log(new Date().toISOString(), ...Array.from(arguments));
}

/* ---------- хранилище ---------- */
const DB_FILE = path.join(CFG.dataDir, 'bot_data.json');
let DB = {
  users: {}, rounds: {}, feed: [], refCredit: {},
  lastWeekReward: '', week: {}, processed: {}, botPaused: false,
};

function ensureDir() {
  if (!fs.existsSync(CFG.dataDir)) fs.mkdirSync(CFG.dataDir, { recursive: true });
}

function getUser(id) {
  if (!DB.users[id]) {
    DB.users[id] = {
      id: id, joined: Date.now(), points: 0, weekPoints: 0, rounds: 0,
      linked: null, refBy: 0, invited: [], boosts: [],
      pauseUntil: 0, forcePause: false, state: null, cooldown: 0,
      rank: '🌱 Новичок',
    };
  }
  return DB.users[id];
}

function loadDb() {
  try {
    ensureDir();
    if (fs.existsSync(DB_FILE)) DB = Object.assign(DB, JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (e) { log('[db] загрузка не удалась:', e.message); }
}

function saveDb() {
  try {
    ensureDir();
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.bak');
    fs.renameSync(tmp, DB_FILE);
  } catch (e) { log('[db] сохранение не удалось:', e.message); }
}

/* ---------- VK API ---------- */
let sendCounter = 1;

function vk(method, params) {
  const body = new URLSearchParams(Object.assign({}, params || {}, {
    access_token: CFG.token, v: CFG.apiV,
  }));
  return fetch('https://api.vk.com/method/' + method, { method: 'POST', body: body, signal: AbortSignal.timeout(20000) })
    .then((r) => r.json())
    .then((j) => {
      if (j.error) {
        const err = new Error('vk ' + method + ': ' + j.error.error_code + ' ' + j.error.error_msg);
        err.code = j.error.error_code;
        throw err;
      }
      return j.response;
    });
}

function send(peerId, text, keyboard) {
  sendCounter = (sendCounter + 1) % 2147483000;
  const params = { peer_id: peerId, message: String(text).slice(0, 3900), random_id: sendCounter };
  if (keyboard) params.keyboard = JSON.stringify(keyboard);
  return vk('messages.send', params)
    .then(() => true)
    .catch((e) => { log('[send]', peerId, e.message); return false; });
}

/* ---------- клавиатуры ---------- */
function BTN(label, c, color) {
  return { action: { type: 'text', label: label, payload: JSON.stringify({ c: c }) }, color: color || 'default' };
}
function mainKb() {
  return { one_time: false, inline: false, buttons: [
    [BTN('⚡ Активность', 'round', 'positive'), BTN('📊 Статус', 'status')],
    [BTN('🔗 Привязка', 'link'), BTN('👥 Рефералка', 'ref')],
    [BTN('📰 Лента', 'feed'), BTN('ℹ️ Помощь', 'help', 'primary')],
  ] };
}

/* ---------- вклад и ранги ---------- */
function rankOf(p) {
  if (p >= 500) return { t: '👑 Легенда', prio: 3 };
  if (p >= 200) return { t: '⭐ Профи', prio: 2 };
  if (p >= 50) return { t: '🔥 Участник', prio: 1 };
  return { t: '🌱 Новичок', prio: 0 };
}

function addPoints(id, n, why) {
  const u = getUser(id);
  u.points += n;
  u.weekPoints = (u.weekPoints || 0) + n;
  const r = rankOf(u.points);
  if (r.t !== u.rank) {
    u.rank = r.t;
    send(id, '🎉 Новый ранг: ' + r.t + '! Так держать.');
  }
  return u.points;
}

function nameOf(id) {
  return 'https://vk.ru/id' + id;
}

function fmtLeft(ms) {
  const min = Math.ceil(ms / 60000);
  if (min >= 60) return Math.round(min / 60) + ' ч';
  return min + ' мин';
}

/* ---------- раунды ---------- */
function roundStart(uid) {
  const u = getUser(uid);
  if (DB.botPaused) return send(uid, '🛠 Идёт техпауза, раунды приостановлены. Загляните позже.');
  if (u.forcePause) return send(uid, '🤫 У вас активен форс-мажор. Напишите «вернулся», когда будете готовы.');
  if (u.pauseUntil > Date.now()) {
    return send(uid, '⏸ Перерыв ещё ' + fmtLeft(u.pauseUntil - Date.now()) + '. Никто не торопится 🙂');
  }
  const r = DB.rounds.current;
  if (r) {
    if (r.parts[uid]) return send(uid, 'Вы уже в раунде. Текущий этап: ' + (r.stage === 1 ? '«Знакомство»' : '«Посты и лайки»'));
    if (Date.now() < r.joinUntil) {
      r.parts[uid] = { intro: false, post: false, liked: false };
      return send(uid, '✅ Вы в раунде!\n\nЭтап 1 «Знакомство»: напишите пару строк о себе и о том, о чём ведёте блог. Как все представятся, начнём этап 2.');
    }
    return send(uid, 'Раунд уже собран, окно присоединения закрыто. Напишите «актив», когда начнётся следующий.');
  }
  DB.rounds.current = {
    id: Date.now(), stage: 1, startedAt: Date.now(),
    joinUntil: Date.now() + CFG.joinMin * 60000,
    postEnds: 0, parts: {},
  };
  DB.rounds.current.parts[uid] = { intro: false, post: false, liked: false };
  saveDb();
  send(uid, '🏁 Раунд создан!\n\nЭтап 1 «Знакомство»: напишите пару строк о себе и о блоге. В окно ' + CFG.joinMin + ' мин могут присоединиться другие — пусть напишут «актив».');
  /* пригласим тех, кто состоял в прошлых раундах и не на перерыве */
  const now = Date.now();
  const pool = Object.values(DB.users).filter((x) => x.id !== uid && !x.forcePause && x.pauseUntil <= now && (x.points > 0));
  pool.sort((a, b) => rankOf(b.points).prio - rankOf(a.points).prio);
  const invited = pool.slice(0, 15);
  invited.forEach((x) => send(x.id, '🔔 ' + nameOf(uid) + ' открыл раунд! В течение ' + CFG.joinMin + ' мин можно присоединиться: напишите «актив».', mainKb()));
}

function roundTick() {
  const r = DB.rounds.current;
  if (!r) return;
  const now = Date.now();
  if (r.stage === 1) {
    const ids = Object.keys(r.parts).map(Number);
    const allIntro = ids.length > 0 && ids.every((k) => r.parts[k].intro);
    if (allIntro && now < r.joinUntil) return; /* ждём конца окна присоединения */
    if (allIntro || now > r.startedAt + CFG.joinMin * 60000 + CFG.introMin * 60000) {
      r.stage = 2;
      r.postEnds = now + CFG.postMin * 60000;
      ids.forEach((id) => {
        const others = ids.filter((x) => x !== id);
        const list = others.map((x) => '• ' + (DB.users[x] && DB.users[x].linked ? DB.users[x].linked.url : nameOf(x))).join('\n');
        const msg = '🔁 Этап 2 «Посты и лайки».\n\n1) Отправьте боту «пост ссылка» — ссылку на свой пост.\n2) Поставьте лайк постам участников:\n' + (list || '— вы один в этом раунде, просто отправьте пост.') + '\n3) После лайков напишите «лайк done».\n\nВремя на всё: ' + CFG.postMin + ' мин.';
        send(id, msg);
      });
      saveDb();
    }
    return;
  }
  if (r.stage === 2 && now > r.postEnds) finalizeRound();
}

function finalizeRound() {
  const r = DB.rounds.current;
  if (!r) return;
  DB.rounds.current = null;
  const ids = Object.keys(r.parts).map(Number);
  ids.forEach((id) => {
    const p = r.parts[id];
    const u = getUser(id);
    if (p.intro && p.post && p.liked) {
      u.rounds++;
      const total = addPoints(id, 10, 'round');
      send(id, '✅ Раунд завершён: +10 вклада. Всего: ' + total + ' (' + rankOf(total).t + ')');
    } else if (u.forcePause) {
      send(id, 'Раунд завершён. Ваши шаги не учитывались из-за форс-мажора.');
    } else {
      u.pauseUntil = Date.now() + CFG.pauseH * 3600000;
      send(id, '⏸ Этапы этого раунда не завершены — перерыв ' + CFG.pauseH + ' ч.\nЕсли обстоятельства против вас, напишите «форс-мажор», а вернуться — «вернулся».');
    }
  });
  CFG.admins.forEach((a) => send(a, '🏁 Раунд завершён. Участников: ' + ids.length + '.'));
  saveDb();
}

/* ---------- лента ---------- */
function gidInUrl(url, gid) {
  return ['club' + gid, 'public' + gid, 'event' + gid, 'album-' + gid, '-' + gid + '_'].some((s) => url.indexOf(s) >= 0);
}

function handlePost(uid, text) {
  const u = getUser(uid);
  const url = text.slice(5).trim().split(/\s+/)[0];
  if (!/^https?:\/\//i.test(url) || url.indexOf('vk.') < 0) {
    return send(uid, 'Пришлите ссылку так: «пост https://vk.ru/club…_12345» — именно на пост ВКонтакте.');
  }
  if (!u.linked || !gidInUrl(url, u.linked.gid)) {
    return send(uid, 'Публиковать в ленту можно посты только из привязанного сообщества.\nСначала: «привязка» → пришлите ссылку на своё сообщество. Требование манифеста 🙂');
  }
  let boostMsg = '';
  let boostUntil = 0;
  if (u.boosts.length) {
    const b = u.boosts.shift();
    boostUntil = Date.now() + b.h * 3600000;
    boostMsg = '\n🚀 Буст топа ленты на ' + b.h + ' ч применён к этому посту (из запаса).';
  }
  DB.feed.unshift({ uid: uid, url: url, ts: Date.now(), likes: 0, boostUntil: boostUntil });
  if (DB.feed.length > CFG.feedMax) DB.feed.length = CFG.feedMax;
  const total = addPoints(uid, 5, 'post');
  const r = DB.rounds.current;
  if (r && r.parts[uid] && r.stage === 2 && !r.parts[uid].post) {
    r.parts[uid].post = true;
  }
  send(uid, '📰 Пост добавлен в ленту (+5 вклада, всего ' + total + ').' + boostMsg);
  saveDb();
}

function cmdFeed(uid) {
  const now = Date.now();
  const items = DB.feed.slice().sort((a, b) => {
    const ab = a.boostUntil > now ? 1 : 0;
    const bb = b.boostUntil > now ? 1 : 0;
    if (ab !== bb) return bb - ab;
    if (a.likes !== b.likes) return b.likes - a.likes;
    return b.ts - a.ts;
  }).slice(0, 10);
  if (!items.length) return send(uid, '📰 Лента пока пуста. Первым её наполните: «пост ссылка».', mainKb());
  const lines = items.map((p, i) => {
    const flag = p.boostUntil > now ? ' 🚀' : '';
    return (i + 1) + '. ' + nameOf(p.uid) + flag + '\n' + p.url;
  });
  send(uid, '📰 Топ ленты:\n\n' + lines.join('\n\n') + '\n\nЛайки ставьте честно — их видно участникам раунда.', mainKb());
}

/* ---------- рефералка ---------- */
function cmdRefInfo(uid) {
  const u = getUser(uid);
  const n = (u.invited || []).length;
  const tiers = Object.keys(CFG.refTiers).sort((a, b) => a - b).map((k) => {
    const done = n >= Number(k);
    return (done ? '✅' : '▫️') + ' ' + k + ' приглашённых — 🚀 буст ' + CFG.refTiers[k] + ' ч';
  }).join('\n');
  send(uid, '👥 Рефералка\n\nПригласите друга: пусть он напишет боту\n«реф ' + uid + '»\n\nПрогресс: ' + n + ' приглашённых.\n' + tiers + '\n\nБуст попадает в запас и крепится к вашему следующему посту в ленте.', mainKb());
}

function handleRef(uid, refId) {
  const u = getUser(uid);
  if (u.refBy) return send(uid, 'Наставник у вас уже есть.');
  if (refId === uid) return send(uid, 'Пригласить самого себя — смело, но засчитывать такие трюки мы не будем 🙂');
  if (!DB.users[refId]) return send(uid, 'Такой код не найден. Наставник должен сначала пообщаться с ботом.');
  u.refBy = refId;
  const r = getUser(refId);
  if (!(r.invited || []).includes(uid)) {
    r.invited = r.invited || [];
    r.invited.push(uid);
    addPoints(refId, 15, 'ref');
  }
  send(uid, '🤝 Наставник найден! Участвуйте в активности — вклад и раунды ждут.');
  checkRefTiers(refId);
  saveDb();
}

function checkRefTiers(refId) {
  const r = DB.users[refId];
  if (!r) return;
  const n = (r.invited || []).length;
  Object.keys(CFG.refTiers).forEach((k) => {
    const key = refId + ':' + k;
    if (n >= Number(k) && !DB.refCredit[key]) {
      DB.refCredit[key] = Date.now();
      r.boosts = r.boosts || [];
      r.boosts.push({ h: CFG.refTiers[k], got: Date.now() });
      send(refId, '🎁 Награда за ' + k + ' приглашённых: 🚀 буст топа ленты на ' + CFG.refTiers[k] + ' ч. Он в запасе и крепится к следующему посту.');
    }
  });
}

/* ---------- привязка сообщества ---------- */
function cmdLink(uid) {
  const u = getUser(uid);
  u.state = 'link';
  if (u.linked) send(uid, 'Сейчас привязано: ' + u.linked.url + '\nПришлите новую ссылку, чтобы заменить.');
  else send(uid, '🔗 Пришлите ссылку на своё сообщество одной строкой (например https://vk.ru/club123456).');
}

function handleLinkUrl(uid, text) {
  const url = text.trim().split(/\s+/)[0];
  const m = url.match(/(club|public|event)(\d{3,})/);
  if (!/(vk\.ru|vk\.com)/i.test(url) || !m) {
    return send(uid, 'Это не похоже на ссылку сообщества ВКонтакте. Пример: https://vk.ru/club123456');
  }
  const u = getUser(uid);
  u.linked = { gid: parseInt(m[2], 10), url: url };
  u.state = null;
  const total = addPoints(uid, 3, 'link');
  send(uid, '✅ Привязано: ' + url + ' (+3 вклада, всего ' + total + ').\nТеперь можно публиковать посты: «пост ссылка».', mainKb());
  saveDb();
}

/* ---------- форс-мажор ---------- */
function handleForce(uid) {
  const u = getUser(uid);
  u.forcePause = true;
  send(uid, '🤫 Форс-мажор принят: вас не включают в раунды, перерывы не начисляются.\nВернуться: «вернулся».', mainKb());
  saveDb();
}
function handleBack(uid) {
  const u = getUser(uid);
  u.forcePause = false;
  send(uid, '🎉 С возвращением! Когда будете готовы — «актив».', mainKb());
  saveDb();
}

/* ---------- статус ---------- */
function cmdStatus(uid) {
  const u = getUser(uid);
  const now = Date.now();
  const lines = [
    '📊 Ваш статус',
    'Вклад: ' + u.points + ' (' + u.rank + ')',
    'Раундов завершено: ' + u.rounds,
    'Сообщество: ' + (u.linked ? u.linked.url : 'не привязано (команда «привязка»)'),
  ];
  if (u.refBy) lines.push('Наставник: ' + nameOf(u.refBy));
  lines.push('Приглашено друзей: ' + (u.invited || []).length);
  lines.push('Бусты в запасе: ' + u.boosts.length);
  if (u.boosts.length) lines.push('Первый буст: ' + u.boosts[0].h + ' ч, крепится к следующему посту');
  if (u.pauseUntil > now) lines.push('Перерыв: ещё ' + fmtLeft(u.pauseUntil - now));
  if (u.forcePause) lines.push('Форс-мажор активен («вернулся», чтобы снять)');
  send(uid, lines.join('\n'), mainKb());
}

/* ---------- справка и старт ---------- */
function cmdStart(uid) {
  const isNew = !DB.users[uid] || DB.users[uid].points === 0;
  const hi = isNew
    ? 'Привет! Это бот взаимной активности: раунды знакомств, лайки и лента постов из сообществ участников.\n\n'
    : 'С возвращением!\n\n';
  send(uid,
    hi + 'Как это работает:\n' +
    '⚡ «актив» — открыть или присоединиться к раунду.\n' +
    'Этап 1: короткое знакомство.\n' +
    'Этап 2: пост из привязанного сообщества + лайки постам участников.\n' +
    'За раунд: +10 вклада, за лайки +7, за пост +5, за привязку +3, за друга +15.\n' +
    '👑 Ранги: Новичок → Участник → Профи → Легенда. Профи и Легенду собирают в тройки первыми.\n' +
    '🏆 Каждый понедельник в 10:00 МСК — «Вклад недели»: топ-3 получают 🚀 буст ленты на 48 ч.\n\n' +
    'Не хочется участвовать? Напишите «форс-мажор» — вас временно не тронут.',
    mainKb());
  if (isNew) addPoints(uid, 1, 'start');
  saveDb();
}

function cmdHelp(uid) {
  send(uid,
    'ℹ️ Команды:\n' +
    'актив — раунд (открыть или присоединиться)\n' +
    'статус — вклад, ранг, бусты\n' +
    'привязка — привязать своё сообщество\n' +
    'пост <ссылка> — добавить пост в ленту\n' +
    'лайк done — отметить лайки участникам (этап 2)\n' +
    'лента — топ постов с бустами 🚀\n' +
    'рефералка — как пригласить друга\n' +
    'реф <ID друга> — указать наставника\n' +
    'форс-мажор / вернулся — пауза без перерыва\n\n' +
    'Кнопки внизу работают всегда.',
    mainKb());
}

/* ---------- админ ---------- */
function adminCmd(uid, cmd) {
  if (cmd === 'админ') {
    const users = Object.values(DB.users);
    send(uid,
      '🧭 Панель админа\n' +
      'Участников: ' + users.length + '\n' +
      'Раунд активен: ' + (DB.rounds.current ? 'да, этап ' + DB.rounds.current.stage : 'нет') + '\n' +
      'Постов в ленте: ' + DB.feed.length + '\n' +
      'Техпауза: ' + (DB.botPaused ? 'вкл («стоп» — переключить)' : 'выкл'));
    return;
  }
  if (cmd === 'стоп') {
    DB.botPaused = !DB.botPaused;
    send(uid, DB.botPaused ? '🛠 Техпауза включена: новые раунды не стартуют.' : '✅ Техпауза снята.');
    saveDb();
    return;
  }
  const m = cmd.match(/^снять\s+(\d+)/);
  if (m) {
    const target = DB.users[parseInt(m[1], 10)];
    if (target) { target.pauseUntil = 0; send(uid, 'Перерыв снят: ' + nameOf(target.id)); send(target.id, '🌤 Ваш перерыв снят админом. «актив» — когда будете готовы.'); }
    else send(uid, 'Такого участника нет.');
    return;
  }
  const m2 = cmd.match(/^перерыв\s+(\d+)/);
  if (m2) {
    const target = getUser(parseInt(m2[1], 10));
    target.pauseUntil = Date.now() + CFG.pauseH * 3600000;
    send(uid, 'Перерыв выдан: ' + nameOf(target.id) + ' на ' + CFG.pauseH + ' ч.');
    return;
  }
}

/* ---------- приём сообщений ---------- */
function isDup(m) {
  const key = m.from + ':' + (m.id || 0) + ':' + (m.date || 0);
  if (DB.processed[key]) return true;
  DB.processed[key] = Date.now();
  const keys = Object.keys(DB.processed);
  if (keys.length > 5000) {
    keys.forEach((k) => { if (Date.now() - DB.processed[k] > 3600000) delete DB.processed[k]; });
  }
  return false;
}

function processMessage(m) {
  if (isDup(m)) return;
  const uid = m.from;
  const text = String(m.text || '').trim();
  if (!text) return;
  const u = getUser(uid);
  const now = Date.now();
  if (now - (u.cooldown || 0) < 1200) return;
  u.cooldown = now;
  if (m.payload) {
    try {
      const p = JSON.parse(m.payload);
      if (p && p.c) return routeCmd(uid, p.c);
    } catch (_) { /* payload не разобрался — работаем по тексту */ }
  }
  const cmd = text.toLowerCase().replace(/ё/g, 'е');
  const r = DB.rounds.current;
  const isAdmin = CFG.admins.indexOf(uid) >= 0;

  if (isAdmin && (cmd === 'админ' || cmd === 'стоп' || cmd.indexOf('снять ') === 0 || cmd.indexOf('перерыв ') === 0)) return adminCmd(uid, cmd);
  if (cmd === 'старт' || cmd === 'начать') return cmdStart(uid);
  if (cmd === 'актив' || cmd === 'активность' || cmd === 'участвую') return roundStart(uid);
  if (cmd === 'статус') return cmdStatus(uid);
  if (cmd === 'привязка' || cmd === 'ссылка') return cmdLink(uid);
  if (cmd === 'рефералка' || cmd === 'друзья') return cmdRefInfo(uid);
  if (cmd === 'лента' || cmd === 'топ') return cmdFeed(uid);
  if (cmd === 'лайк done' || cmd === 'лайкdone' || cmd === 'лайк done!') {
    if (r && r.parts[uid] && r.stage === 2 && !r.parts[uid].liked) {
      r.parts[uid].liked = true;
      const total = addPoints(uid, 7, 'likes');
      return send(uid, '❤️ Лайки учтены: +7 вклада (всего ' + total + '). Если все отправили посты, раунд скоро закроется.');
    }
    return send(uid, 'Лайки учитываются на этапе 2 активного раунда. «актив» — чтобы участвовать.');
  }
  if (cmd === 'форс-мажор' || cmd === 'форс мажор') return handleForce(uid);
  if (cmd === 'вернулся') return handleBack(uid);
  if (cmd === 'помощь' || cmd === '?') return cmdHelp(uid);
  if (cmd.indexOf('реф ') === 0) {
    const refId = parseInt(cmd.slice(4).trim(), 10);
    if (!refId) return send(uid, 'Укажите код наставника: «реф 12345».');
    return handleRef(uid, refId);
  }
  if (cmd.indexOf('пост ') === 0) return handlePost(uid, text);
  if (u.state === 'link' && /^https?:\/\//i.test(text)) return handleLinkUrl(uid, text);
  if (r && r.parts[uid] && r.stage === 1 && !r.parts[uid].intro) {
    r.parts[uid].intro = true;
    return send(uid, '✍️ Знакомство принято! Ждём остальных — как наберёмся, объявим этап 2.');
  }
  if (/^https?:\/\//i.test(text)) return send(uid, 'Ссылку можно добавить так: «пост ' + text.split(/\s+/)[0] + '» (пост должен быть из привязанного сообщества).');
  return send(uid, 'Не понял команду 🙂 Посмотрите «помощь» или пользуйтесь кнопками.', mainKb());
}

function routeCmd(uid, c) {
  if (c === 'round') return roundStart(uid);
  if (c === 'status') return cmdStatus(uid);
  if (c === 'link') return cmdLink(uid);
  if (c === 'ref') return cmdRefInfo(uid);
  if (c === 'feed') return cmdFeed(uid);
  if (c === 'help') return cmdHelp(uid);
}

/* ---------- разбор событий ---------- */
function handleUpdate(ev) {
  try {
    /* Новый формат (mode содержит бит 64): {type, object} */
    if (ev && !Array.isArray(ev)) {
      if (ev.type !== 'message_new') return;
      const obj = ev.object || {};
      const m = obj.message || obj;
      if (!m) return;
      const from = parseInt(m.from_id, 10) || 0;
      const peer = parseInt(m.peer_id, 10) || 0;
      if (!from || !peer) return;
      if (m.out) return;          /* исходящие — игнорируем (анти-круг) */
      if (from < 0) return;       /* сообщения сообществ — игнорируем */
      processMessage({ id: parseInt(m.id, 10) || 0, date: parseInt(m.date, 10) || 0, from: from, peer: peer, text: m.text || '', payload: m.payload });
      return;
    }
    /* Старый формат (массивы): [4, id, flags, peer, ts, text, object|extra, random_id] */
    if (!Array.isArray(ev) || ev[0] !== 4) return;
    const id = parseInt(ev[1], 10) || 0;
    const peer = parseInt(ev[3], 10) || 0;
    let m = null;
    if (ev[6] && typeof ev[6] === 'object' && ev[6].message && ev[6].message.from_id !== undefined) m = ev[6].message;
    else if (ev[7] && typeof ev[7] === 'object' && ev[7].from_id !== undefined) m = ev[7];
    else if (peer > 0 && peer < 2e9) m = { id: id, from_id: peer, peer_id: peer, date: parseInt(ev[4], 10) || 0, text: (typeof ev[6] === 'string' ? ev[6] : '') };
    if (!m) return;
    const from = parseInt(m.from_id, 10) || 0;
    if (!from || m.out || from < 0) return;
    processMessage({ id: parseInt(m.id, 10) || id, date: parseInt(m.date, 10) || parseInt(ev[4], 10) || 0, from: from, peer: parseInt(m.peer_id, 10) || peer, text: m.text || '', payload: m.payload });
  } catch (e) { log('[update] ошибка:', e && e.message); }
}

/* ---------- «вклад недели» (пн 10:00 МСК) ---------- */
function mskMondayKey() {
  const d = new Date(Date.now() + 3 * 3600000);
  const day = d.getUTCDay();
  const diff = day === 0 ? 6 : day - 1;
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().slice(0, 10);
}

function weeklyCheck() {
  const d = new Date(Date.now() + 3 * 3600000);
  if (d.getUTCDay() !== 1) return;
  if (d.getUTCHours() !== 10 || d.getUTCMinutes() >= 5) return;
  const key = mskMondayKey();
  if (DB.lastWeekReward === key) return;
  DB.lastWeekReward = key;
  const top = Object.values(DB.users)
    .filter((x) => (x.weekPoints || 0) > 0)
    .sort((a, b) => (b.weekPoints || 0) - (a.weekPoints || 0))
    .slice(0, 3);
  top.forEach((x) => {
    const u = getUser(x.id);
    u.boosts = u.boosts || [];
    u.boosts.push({ h: 48, got: Date.now() });
    send(u.id, '🏆 Вы в топ-3 «Вклада недели»! Награда: 🚀 буст топа ленты на 48 ч (крепится к следующему посту).');
  });
  const line = top.map((x, i) => (i + 1) + '. ' + nameOf(x.id) + ' — ' + x.weekPoints).join('\n');
  CFG.admins.forEach((a) => send(a, '🏆 Вклад недели:\n' + (line || '— пока пусто') + '\n\nТоп-3 получили 🚀 буст на 48 ч.'));
  Object.values(DB.users).forEach((x) => { x.weekPoints = 0; });
  saveDb();
}

/* ---------- Long Poll ---------- */
const LP = { server: '', key: '', ts: 0 };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function lpInit() {
  const r = await vk('groups.getLongPollServer', { group_id: CFG.groupId });
  LP.server = r.server; LP.key = r.key; LP.ts = parseInt(r.ts, 10) || 0;
  log('[lp] подключено:', LP.server);
}

async function lpLoop() {
  for (;;) {
    try {
      if (!LP.server) { await lpInit(); await sleep(500); continue; }
      const url = LP.server + '?act=a_check&key=' + encodeURIComponent(LP.key) + '&ts=' + LP.ts + '&wait=25&mode=234';
      const res = await fetch(url, { signal: AbortSignal.timeout(35000) });
      const j = await res.json();
      if (j.failed) {
        if (j.failed === 1 && j.ts) { LP.ts = parseInt(j.ts, 10); }
        else { LP.server = ''; LP.key = ''; }
        await sleep(1000);
        continue;
      }
      if (j.ts) LP.ts = parseInt(j.ts, 10);
      (j.updates || []).forEach(handleUpdate);
    } catch (e) {
      log('[lp] сбой:', e && e.message);
      LP.server = '';
      await sleep(5000);
    }
  }
}

/* ---------- запуск ---------- */
process.on('uncaughtException', (e) => log('[ошибка]', e && (e.stack || e.message)));
process.on('unhandledRejection', (e) => log('[ошибка async]', e && (e.message || e)));

(async () => {
  loadDb();
  if (!CFG.token || !CFG.groupId) {
    log('ОШИБКА: не заданы VK_TOKEN и GROUP_ID. Заполните .env или переменные окружения в панели.');
    process.exit(1);
  }
  setInterval(roundTick, 20000);
  setInterval(weeklyCheck, 60000);
  setInterval(saveDb, 60000);
  log('✅ Бот запущен (v4.6.3), группа ' + CFG.groupId + ', админов: ' + CFG.admins.length);
  await lpLoop();
})();
