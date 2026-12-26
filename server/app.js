// 舞蹈教室報到系統 — 後端核心（Node + SQLite）
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/* ============================== 時間工具（一律台北時間） ============================== */
const TZ_MS = 8 * 3600e3;
const iso = d => new Date(d.getTime() + TZ_MS).toISOString();
export const now = () => iso(new Date()).slice(0, 19).replace('T', ' ');
export const today = () => iso(new Date()).slice(0, 10);
export const addDays = (date, n) => iso(new Date(new Date(date + 'T12:00:00+08:00').getTime() + n * 86400e3)).slice(0, 10);
const weekday = date => new Date(date + 'T12:00:00+08:00').getUTCDay(); // 0=日
const toDate = (date, time) => new Date(date + 'T' + (time || '00:00') + ':00+08:00');
const nd = s => { const m = String(s || '').trim().match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''; };
const nt = s => { const m = String(s || '').trim().match(/(\d{1,2}):(\d{2})/); return m ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
const uid = p => p + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

/* ============================== 資料表 ============================== */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT, note TEXT, kind TEXT, sort INTEGER);
CREATE TABLE IF NOT EXISTS admins(user_id TEXT PRIMARY KEY, name TEXT, role TEXT DEFAULT 'teacher', active INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS students(id TEXT PRIMARY KEY, name TEXT NOT NULL, birthday TEXT DEFAULT '', phone TEXT DEFAULT '', bind_code TEXT UNIQUE, status TEXT DEFAULT '在學', note TEXT DEFAULT '', created_at TEXT);
CREATE TABLE IF NOT EXISTS bindings(user_id TEXT, line_name TEXT, student_id TEXT, relation TEXT, created_at TEXT, PRIMARY KEY(user_id, student_id));
CREATE TABLE IF NOT EXISTS courses(id TEXT PRIMARY KEY, name TEXT NOT NULL, teacher TEXT DEFAULT '', weekdays TEXT DEFAULT '', start TEXT, end TEXT, room TEXT DEFAULT '', deduct INTEGER DEFAULT 1, capacity INTEGER DEFAULT 0, color TEXT DEFAULT '#D6336C', status TEXT DEFAULT '啟用');
CREATE TABLE IF NOT EXISTS enrollments(student_id TEXT, course_id TEXT, joined TEXT, PRIMARY KEY(student_id, course_id));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, course_id TEXT, date TEXT, start TEXT, end TEXT, teacher TEXT DEFAULT '', room TEXT DEFAULT '', status TEXT DEFAULT '正常', note TEXT DEFAULT '', manual INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_sessions_date ON sessions(date);
CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, name TEXT, lessons INTEGER, price INTEGER, valid_days INTEGER DEFAULT 0, active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY, plan_name TEXT, total INTEGER, remain INTEGER, bought TEXT, expire TEXT DEFAULT '', status TEXT DEFAULT '啟用');
CREATE TABLE IF NOT EXISTS card_students(card_id TEXT, student_id TEXT, PRIMARY KEY(card_id, student_id));
CREATE INDEX IF NOT EXISTS ix_cs_student ON card_students(student_id);
CREATE TABLE IF NOT EXISTS topups(id TEXT PRIMARY KEY, time TEXT, student_id TEXT, plan_name TEXT, lessons INTEGER, amount INTEGER, pay TEXT, operator TEXT, card_id TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS attendance(id TEXT PRIMARY KEY, session_id TEXT, student_id TEXT, status TEXT, method TEXT, time TEXT, deduct INTEGER DEFAULT 0, card_id TEXT DEFAULT '', operator TEXT, note TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS ix_att_session ON attendance(session_id);
CREATE INDEX IF NOT EXISTS ix_att_student ON attendance(student_id);
CREATE TABLE IF NOT EXISTS leaves(id TEXT PRIMARY KEY, student_id TEXT, session_id TEXT, reason TEXT, applied_at TEXT, by_name TEXT, by_user TEXT, status TEXT);
CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, title TEXT, course_id TEXT DEFAULT '', student_id TEXT DEFAULT '', date TEXT, url TEXT, status TEXT DEFAULT '啟用');
`;

// [預設值, 說明, 類型]  類型：text / num / bool
const SETTINGS = {
  '教室名稱': ['章魚老師舞蹈教室', '顯示在 LINE 與網頁上的名稱', 'text'],
  '報到開放分鐘前': ['30', '上課前幾分鐘開放家長線上報到', 'num'],
  '報到截止分鐘後': ['30', '上課後幾分鐘內仍可線上報到', 'num'],
  'QR更新秒數': ['60', '教室報到 QR Code 多久換一次（防止轉傳）', 'num'],
  '無堂數可線上報到': ['否', '沒有可用上課卡也能線上報到（不扣堂）', 'bool'],
  '僅限選課學生報到': ['否', '只有已排入該課程的學生可線上報到', 'bool'],
  '請假截止小時': ['2', '上課前幾小時內不可線上請假', 'num'],
  '請假扣堂': ['否', '請假也扣堂', 'bool'],
  '缺席扣堂': ['是', '未請假缺席（場次結算時）扣堂', 'bool'],
  '產生場次週數': ['8', '依課程自動排出未來幾週的課表', 'num'],
  '課表顯示天數': ['28', '家長端課表顯示未來幾天', 'num'],
  '低堂數門檻': ['2', '剩餘堂數小於等於此數字時提醒', 'num'],
  '儲值推播': ['是', '儲值後通知家長', 'bool'],
  '報到推播': ['是', '報到後通知家長', 'bool'],
  '低堂數推播': ['是', '堂數不足時通知家長', 'bool'],
  '請假推播': ['是', '家長線上請假後，回覆「已收到請假」', 'bool'],
  '請假通知管理員': ['是', '家長線上請假後通知管理員與老師', 'bool'],
  '諮詢通知管理員': ['是', '家長從課表按「諮詢」留言時，用 LINE 通知管理員', 'bool'],
  '排課時上課卡跟著適用': ['是', '學生加入新課程時，若手上的上課卡都限定別門課，自動把新課程加進他現有的上課卡；移出課程時，也從他的上課卡移除這門課（共用的家人還在上這門課、或那是卡片唯一的課程時不移除）', 'bool'],
  '報名推播': ['是', '線上報名：通知管理員有新申請、通知家長審核結果', 'bool'],
  '租借推播': ['是', '教室租借：通知管理員有新預約／取消、通知租借人確認結果', 'bool'],
  '開放線上報名': ['是', '家長可在 LINE 課表對還沒參加的課程按「報名」', 'bool'],
  '報名需審核': ['是', '是＝管理員同意後才加入名單；否＝家長按下就直接加入', 'bool'],
  '開放教室租借': ['是', '外部使用者可在 LINE 預約開放的教室時段', 'bool'],
  '租借需確認': ['是', '是＝管理員確認後預約才成立；否＝送出就直接成立', 'bool'],
  '租借提前小時': ['12', '最晚要在使用前幾小時預約', 'num'],
  '租借可預約天數': ['30', '可以預約未來幾天內的時段', 'num'],
  '租借須知': ['請準時進場，結束時間前請復原場地、帶走垃圾。', '顯示在租借頁面與預約確認通知', 'text'],
  '選單列文字': ['功能選單', '聊天室下方選單列顯示的文字（最多 14 字，重新發布選單後生效）', 'text']
};
const PLANS = [['P01', '單堂', 1, 500, 30], ['P02', '10堂卡', 10, 4500, 90], ['P03', '20堂卡', 20, 8000, 180]];
const COLORS = ['#D6336C', '#1971C2', '#2B8A3E', '#E67700', '#7048E8', '#0C8599', '#C2255C', '#5C940D'];

const OWNER_ONLY = new Set(['a.pushStats', 'a.studentRemove', 'a.studentRemoveInfo', 'a.pushQuota', 'a.studentSave', 'a.enroll', 'a.unbind', 'a.topup', 'a.cardSave', 'a.familyShare', 'a.cardShare', 'a.courseSave', 'a.sessionSave', 'a.sessionDelete', 'a.genSessions',
  'a.videoSave', 'a.videoDelete', 'a.planSave', 'a.settingSave', 'a.adminSave', 'a.export', 'a.student', 'a.videos', 'a.plans', 'a.settings', 'a.admins', 'a.cards', 'a.cardLog', 'a.ledger', 'a.topupSave', 'a.videoInfo', 'a.dayOff', 'a.familySave', 'a.courseDelete', 'a.courseStudents', 'a.signupSave', 'a.rent', 'a.roomSave', 'a.roomDelete', 'a.rentBlockSave', 'a.rentBlockDelete', 'a.rentTagSave', 'a.rentTagDelete', 'a.bookingSave', 'a.rentSlots', 'a.roomCal', 'a.roomHours', 'a.ruleSave', 'a.ruleDelete', 'a.upload', 'a.menu', 'a.menuPageSave', 'a.menuTheme', 'a.resetInfo', 'a.resetData', 'a.audit', 'a.pushCheck', 'a.teacherSave', 'a.teacherDelete', 'a.attCard', 'a.menuPageDelete', 'a.menuPageMove', 'a.replySave', 'a.replyDelete', 'a.menuPublish', 'a.menuUnpublish']);
const ASYNC = new Set(['a.studentRemove', 'a.syncAvatars', 'a.pushQuota', 'a.pushCheck', 'a.resetData', 'a.menuPublish', 'a.menuUnpublish', 'a.videoInfo']);
/** 從各種 YouTube 網址取出影片 ID（watch、youtu.be、shorts、live、embed） */
export const ytId = url => { const m = String(url || '').match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/|v\/))([\w-]{11})(?![\w-])/); return m ? m[1] : ''; };

export function createApp(opts = {}) {
  const env = opts.env || process.env;
  const dataDir = opts.dataDir || env.DATA_DIR || './data';
  if (dataDir !== ':memory:') fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dataDir === ':memory:' ? ':memory:' : path.join(dataDir, 'octopus.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF;');
  db.exec(SCHEMA);
  { // 舊資料庫補欄位：課程的開課期間
    const cols = db.prepare('PRAGMA table_info(courses)').all().map(c => c.name);
    if (!cols.includes('date_from')) db.exec("ALTER TABLE courses ADD COLUMN date_from TEXT DEFAULT ''");
    if (!cols.includes('date_to')) db.exec("ALTER TABLE courses ADD COLUMN date_to TEXT DEFAULT ''");
    if (!db.prepare('PRAGMA table_info(students)').all().some(c => c.name === 'family')) db.exec("ALTER TABLE students ADD COLUMN family TEXT DEFAULT ''");
    if (!cols.includes('intro')) db.exec("ALTER TABLE courses ADD COLUMN intro TEXT DEFAULT ''");
    db.exec("CREATE TABLE IF NOT EXISTS push_stats(id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, cat TEXT, recipients INTEGER, ok INTEGER, alt TEXT DEFAULT '')"); // 推播用量統計
    db.exec("CREATE TABLE IF NOT EXISTS profiles(user_id TEXT PRIMARY KEY, name TEXT DEFAULT '', picture TEXT DEFAULT '', updated TEXT DEFAULT '')"); // LINE 頭像
    // 方案與上課卡的適用課程：'' ＝全部課程通用；否則是逗號分隔的課程 ID
    for (const t of ['plans', 'cards']) if (!db.prepare('PRAGMA table_info(' + t + ')').all().some(c => c.name === 'courses')) db.exec('ALTER TABLE ' + t + " ADD COLUMN courses TEXT DEFAULT ''");
    db.exec("CREATE TABLE IF NOT EXISTS signups(id TEXT PRIMARY KEY, student_id TEXT, course_id TEXT, status TEXT, time TEXT, by_user TEXT, by_name TEXT, done_at TEXT DEFAULT '', done_by TEXT DEFAULT '')");
    db.exec(`CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, name TEXT NOT NULL, capacity INTEGER DEFAULT 0, price INTEGER DEFAULT 0, unit INTEGER DEFAULT 60, intro TEXT DEFAULT '', open TEXT DEFAULT '{}', status TEXT DEFAULT '開放', sort INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bookings(id TEXT PRIMARY KEY, room_id TEXT, date TEXT, start TEXT, end TEXT, user_id TEXT DEFAULT '', line_name TEXT DEFAULT '', name TEXT DEFAULT '', phone TEXT DEFAULT '', purpose TEXT DEFAULT '', people INTEGER DEFAULT 0, status TEXT, amount INTEGER DEFAULT 0, tags TEXT DEFAULT '', note TEXT DEFAULT '', created_at TEXT, by_admin TEXT DEFAULT '', decided_at TEXT DEFAULT '', decided_by TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS rent_blocks(id TEXT PRIMARY KEY, room_id TEXT DEFAULT '', date TEXT, start TEXT DEFAULT '', end TEXT DEFAULT '', note TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS room_rules(id TEXT PRIMARY KEY, room_id TEXT, date_from TEXT DEFAULT '', date_to TEXT DEFAULT '', weekdays TEXT DEFAULT '0123456', ranges TEXT DEFAULT '[]', created_at TEXT);
      CREATE TABLE IF NOT EXISTS room_dates(room_id TEXT, date TEXT, ranges TEXT DEFAULT '[]', PRIMARY KEY(room_id, date));
      CREATE TABLE IF NOT EXISTS rent_tags(id TEXT PRIMARY KEY, name TEXT, color TEXT, sort INTEGER DEFAULT 0);`);
    db.exec(`CREATE TABLE IF NOT EXISTS rm_pages(id TEXT PRIMARY KEY, name TEXT, sort INTEGER DEFAULT 0, cols INTEGER DEFAULT 3, rows INTEGER DEFAULT 2, image TEXT DEFAULT '', cells TEXT DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS replies(id TEXT PRIMARY KEY, name TEXT, keywords TEXT DEFAULT '', text TEXT DEFAULT '', images TEXT DEFAULT '[]', buttons TEXT DEFAULT '[]', sort INTEGER DEFAULT 0);`);
    db.exec('CREATE TABLE IF NOT EXISTS session_skips(id TEXT PRIMARY KEY)'); // 已刪除的固定場次，不再自動排回來
    // 朋友代扣：學員帶朋友來上課，堂數扣在學員自己的卡上。獨立於 attendance，學員本人的出席率不受影響
    db.exec("CREATE TABLE IF NOT EXISTS guests(id TEXT PRIMARY KEY, session_id TEXT, student_id TEXT, people INTEGER DEFAULT 1, deduct INTEGER DEFAULT 0, card_id TEXT DEFAULT '', note TEXT DEFAULT '', operator TEXT DEFAULT '', time TEXT, status TEXT DEFAULT '有效'); CREATE INDEX IF NOT EXISTS ix_guests_sess ON guests(session_id); CREATE INDEX IF NOT EXISTS ix_guests_stu ON guests(student_id);");
    db.exec("CREATE TABLE IF NOT EXISTS makeups(id TEXT PRIMARY KEY, student_id TEXT, session_id TEXT, from_session_id TEXT DEFAULT '', created_at TEXT, by_name TEXT)");
  }
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  /* 操作紀錄：誰在什麼時候做了什麼（只增不改，後台不能刪除） */
  db.exec("CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, user_id TEXT, name TEXT, role TEXT, action TEXT, cat TEXT, summary TEXT, detail TEXT DEFAULT ''); CREATE INDEX IF NOT EXISTS ix_audit_time ON audit(time);");
  /* 老師名單：課程與課表上的老師都從這份名單選，統一管理 */
  db.exec("CREATE TABLE IF NOT EXISTS teachers(id TEXT PRIMARY KEY, name TEXT UNIQUE, color TEXT, status TEXT DEFAULT '啟用', sort INTEGER DEFAULT 0)");
  { const tc = db.prepare('PRAGMA table_info(teachers)').all().map(c => c.name); // 老師的個人資料：照片、專長、介紹、作品
    for (const [k, def] of [['avatar', "''"], ['photo', "''"], ['title', "''"], ['intro', "''"], ['works', "'[]'"], ['images', "'[]'"]]) if (!tc.includes(k)) db.exec('ALTER TABLE teachers ADD COLUMN ' + k + ' TEXT DEFAULT ' + def); }
  const jarr = v => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
  const teacherOut = t => ({ id: t.id, name: t.name, color: t.color, status: t.status, photo: t.photo || '', avatar: t.avatar || t.photo || '', title: t.title || '', intro: t.intro || '', works: jarr(t.works), images: jarr(t.images) });
  const TEACHER_COLORS = ['#1971C2', '#E67700', '#2B8A3E', '#7048E8', '#C2255C', '#0C8599', '#5C940D', '#9C36B5', '#D9480F', '#495057'];
  const ensureTeacher = name => { name = String(name || '').trim().slice(0, 40); if (!name || get('SELECT 1 x FROM teachers WHERE name=?', name)) return;
    const n = get('SELECT COUNT(*) n FROM teachers').n; run('INSERT INTO teachers(id,name,color,sort) VALUES(?,?,?,?)', 'H' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), name, TEACHER_COLORS[n % TEACHER_COLORS.length], n); };
  all("SELECT DISTINCT teacher t FROM courses WHERE teacher<>'' UNION SELECT DISTINCT teacher FROM sessions WHERE teacher<>''").forEach(r => ensureTeacher(r.t)); // 既有課程用過的老師自動帶進名單

  // 初始資料
  Object.entries(SETTINGS).forEach(([k, v], i) => run('INSERT OR IGNORE INTO settings(key,value,note,kind,sort) VALUES(?,?,?,?,?)', k, v[0], v[1], v[2], i));
  if (!get('SELECT 1 x FROM plans')) PLANS.forEach((p, i) => run('INSERT INTO plans(id,name,lessons,price,valid_days,active,sort) VALUES(?,?,?,?,?,1,?)', ...p, i));
  const meta = k => { let r = get('SELECT value FROM meta WHERE key=?', k); if (!r) { r = { value: crypto.randomBytes(32).toString('hex') }; run('INSERT INTO meta VALUES(?,?)', k, r.value); } return r.value; };
  const SECRET = meta('session_secret'), QR_SECRET = meta('qr_secret');

  const cfg = (k, d = '') => { const r = get('SELECT value FROM settings WHERE key=?', k); return r && r.value !== '' ? r.value : d; };
  const cfgOn = k => cfg(k, '否') === '是';
  const cfgNum = (k, d) => { const n = Number(cfg(k, d)); return isNaN(n) ? d : n; };
  const liffUrl = (page, extra = '') => 'https://liff.line.me/' + (env.LIFF_ID || '') + '?page=' + page + extra;

  /* ---------- LINE ---------- */
  const lineFetch = opts.lineFetch || (async (url, init) => fetch(url, init));
  const authHdr = () => ({ Authorization: 'Bearer ' + (env.LINE_CHANNEL_ACCESS_TOKEN || '') });
  async function lineMsg(pathname, payload) {
    if (!env.LINE_CHANNEL_ACCESS_TOKEN) return;
    try {
      const r = await lineFetch('https://api.line.me/v2/bot/message/' + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHdr() }, body: JSON.stringify(payload) });
      let err = '';
      if (!r.ok) { err = (await r.text()).slice(0, 300); console.error('LINE', pathname, r.status, err); }
      const alt = ((payload.messages || [])[0] || {}).altText || ((payload.messages || [])[0] || {}).text || '', n = Array.isArray(payload.to) ? payload.to.length : 1;
      pushLog.unshift({ time: now(), kind: pathname, to: n, status: r.status || (r.ok ? 200 : 0), ok: !!r.ok, error: err, alt });
      try { run('INSERT INTO push_stats(time,cat,recipients,ok,alt) VALUES(?,?,?,?,?)', now(), catOf(alt), n * (payload.messages || [1]).length, r.ok ? 1 : 0, alt.slice(0, 80)); } catch { /* 統計失敗不影響發送 */ }
    } catch (e) { console.error('LINE', pathname, e.message); pushLog.unshift({ time: now(), kind: pathname, to: 0, status: 0, ok: false, error: '連不上 LINE：' + e.message, alt: '' }); }
    pushLog.length = Math.min(pushLog.length, 40);
  }
  /** 推播類別（依訊息標題判斷），用來統計每一類用掉多少則 */
  const PUSH_CATS = [[/已報到/, '報到通知', '報到推播'], [/^🔔/, '堂數不足提醒', '低堂數推播'], [/^📝 已收到/, '請假確認（家長）', '請假推播'], [/^📝 請假通知/, '請假通知（管理員）', '請假通知管理員'],
    [/^🎫/, '儲值通知', '儲值推播'], [/^💬 家長諮詢/, '家長諮詢（管理員）', '諮詢通知管理員'], [/^📝 線上報名/, '報名申請（管理員）', '報名推播'], [/報名成功|^報名結果/, '報名結果（家長）', '報名推播'],
    [/^🏠 (教室租借|租借取消)/, '租借通知（管理員）', '租借推播'], [/^🏠/, '租借通知（租借人）', '租借推播'], [/停課通知|調課通知|加課通知|恢復上課|老師的話/, '課程異動通知', ''], [/^📌/, '補課通知', ''], [/^🤝/, '朋友代扣通知', ''], [/^🎬/, '新影片通知', ''], [/推播測試/, '推播測試', '']];
  const catOf = alt => (PUSH_CATS.find(c => c[0].test(alt || '')) || [0, '其他'])[1];
  const pushLog = []; // 最近 40 次發送結果（重啟後清空），給「推播檢查」看
  let outbox = [];
  const pushMsg = (userIds, message) => { const to = [...new Set(userIds.filter(Boolean))]; for (let i = 0; i < to.length; i += 500) outbox.push({ to: to.slice(i, i + 500), messages: [message] }); };
  const flush = () => { const o = outbox; outbox = []; return Promise.all(o.map(m => lineMsg('multicast', m))); };

  const verifyIdToken = opts.verifyIdToken || (async idToken => {
    const r = await lineFetch('https://api.line.me/oauth2/v2.1/verify', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ id_token: idToken, client_id: env.LINE_LOGIN_CHANNEL_ID || '' }) });
    if (!r.ok) throw new Error('AUTH');
    const d = await r.json();
    return { userId: d.sub, name: d.name || '', picture: d.picture || '' };
  });
  const hmac = (s, key = SECRET) => crypto.createHmac('sha256', key).update(s).digest('base64url');
  /* 登入憑證綁定目前的 LINE Login channel：換了官方帳號（不同 Provider）之後，舊憑證裡的使用者 ID 是舊 Provider 的，
     推播會發不到，所以一律失效、要求重新登入拿新的 ID。 */
  const chanNow = () => String(env.LINE_LOGIN_CHANNEL_ID || '');
  const sign = o => { const p = Buffer.from(JSON.stringify({ ...o, c: chanNow() })).toString('base64url'); return p + '.' + hmac(p); };
  /** 只驗簽章與期限，不管是哪個 channel 發的（用來把舊 ID 的資料轉到新 ID） */
  const unsignAny = t => { const [p, s] = String(t || '').split('.');
    if (!p || !s || s.length !== hmac(p).length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(hmac(p)))) return null;
    try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? { userId: o.u, name: o.n, chan: String(o.c || '') } : null; } catch { return null; } };
  /** 同一個人在新舊 Provider 的 ID 不同：把舊 ID 名下的管理員身分、學生綁定、租借、報名轉到新 ID */
  function migrateUser(oldId, newId, name) {
    if (!oldId || !newId || oldId === newId) return false;
    const has = ['admins', 'bindings'].some(t => get('SELECT 1 x FROM ' + t + ' WHERE user_id=?', oldId)) || get('SELECT 1 x FROM bookings WHERE user_id=?', oldId);
    if (!has) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (get('SELECT 1 x FROM admins WHERE user_id=?', newId)) run('DELETE FROM admins WHERE user_id=?', oldId); else run('UPDATE admins SET user_id=? WHERE user_id=?', newId, oldId);
      run('UPDATE OR IGNORE bindings SET user_id=? WHERE user_id=?', newId, oldId); run('DELETE FROM bindings WHERE user_id=?', oldId);
      run('UPDATE bookings SET user_id=? WHERE user_id=?', newId, oldId); run('UPDATE signups SET by_user=? WHERE by_user=?', newId, oldId); run('UPDATE leaves SET by_user=? WHERE by_user=?', newId, oldId);
      run('INSERT INTO audit(time,user_id,name,role,action,cat,summary) VALUES(?,?,?,?,?,?,?)', now(), newId, name || '', '系統', 'login', '設定', '切換官方帳號後重新登入，系統自動把這個帳號的管理員身分與學生綁定轉到新的 LINE 使用者 ID');
      db.exec('COMMIT'); return true;
    } catch (e) { db.exec('ROLLBACK'); console.error('migrateUser', e.message); return false; }
  }
  const unsign = t => {
    const [p, s] = String(t || '').split('.');
    if (!p || !s || s.length !== hmac(p).length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(hmac(p)))) return null;
    try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() && String(o.c || '') === chanNow() ? { userId: o.u, name: o.n } : null; } catch { return null; }
  };

  /* ---------- Flex 卡片 ---------- */
  const C = { BRAND: '#D6336C', OK: '#2B8A3E', WARN: '#E67700', INFO: '#1971C2', INK: '#3B2430', SUB: '#A8798A' };
  function flexBubble(o) {
    const body = [];
    if (o.name) body.push({ type: 'text', text: String(o.name), weight: 'bold', size: 'xl', color: C.INK, wrap: true });
    (o.rows || []).forEach(r => {
      if (r[1] === '' || r[1] == null) return;
      body.push({ type: 'box', layout: 'baseline', spacing: 'md', contents: [
        { type: 'text', text: String(r[0]), size: 'sm', color: C.SUB, flex: 2 },
        { type: 'text', text: String(r[1]), size: 'sm', color: C.INK, flex: 5, wrap: true }] });
    });
    if (o.big) {
      body.push({ type: 'separator', margin: 'lg' });
      body.push({ type: 'box', layout: 'baseline', margin: 'lg', contents: [
        { type: 'text', text: String(o.big.label), size: 'sm', color: C.SUB, flex: 1 },
        { type: 'text', text: String(o.big.value), size: '3xl', weight: 'bold', color: o.big.color || o.color, flex: 0 },
        { type: 'text', text: String(o.big.unit || ' '), size: 'sm', color: C.SUB, flex: 0, margin: 'sm' }] });
    }
    if (o.note) body.push({ type: 'text', text: String(o.note), size: 'xs', color: o.noteColor || C.WARN, wrap: true, margin: 'md' });
    if (!body.length) body.push({ type: 'text', text: String(o.title), size: 'sm', color: C.SUB });
    const bubble = { type: 'bubble', size: 'kilo',
      header: { type: 'box', layout: 'vertical', backgroundColor: o.color, paddingAll: 'lg', contents: [
        { type: 'text', text: cfg('教室名稱', '舞蹈教室'), size: 'xs', color: '#FFFFFFCC' },
        { type: 'text', text: String(o.title), size: 'xl', weight: 'bold', color: '#FFFFFF', margin: 'sm' }] },
      body: { type: 'box', layout: 'vertical', spacing: 'md', paddingAll: 'lg', contents: body } };
    if (o.btn && env.LIFF_ID) bubble.footer = { type: 'box', layout: 'vertical', paddingAll: 'sm', contents: [
      { type: 'button', style: 'link', height: 'sm', color: o.color, action: { type: 'uri', label: o.btn[0], uri: liffUrl(o.btn[1]) } }] };
    return bubble;
  }
  const flexMsg = (alt, bubbles) => ({ type: 'flex', altText: String(alt).slice(0, 400), contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles.slice(0, 12) } });

  /** 影片卡片：YouTube 影片附縮圖，點圖或按鈕直接觀看 */
  function videoBubble(v) {
    const yt = ytId(v.url), act = { type: 'uri', label: '觀看影片', uri: v.url };
    const bubble = { type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: 'lg', action: act, contents: [
        { type: 'text', text: cfg('教室名稱', '舞蹈教室') + '｜影片', size: 'xs', color: C.SUB },
        { type: 'text', text: String(v.title || '影片'), weight: 'bold', size: 'md', color: C.INK, wrap: true, maxLines: 3 },
        { type: 'text', text: [v.date, v.who || v.course || '全部家長'].filter(Boolean).join('｜'), size: 'xs', color: C.SUB, wrap: true }] },
      footer: { type: 'box', layout: 'vertical', paddingAll: 'sm', contents: [{ type: 'button', style: 'primary', height: 'sm', color: C.BRAND, action: act }] } };
    if (yt) bubble.hero = { type: 'image', url: 'https://i.ytimg.com/vi/' + yt + '/hqdefault.jpg', size: 'full', aspectRatio: '16:9', aspectMode: 'cover', action: act };
    return bubble;
  }
  const videosFor = sid => all("SELECT v.id,v.title,v.date,v.url,v.course_id courseId,COALESCE(c.name,'') course,v.student_id personal FROM videos v LEFT JOIN courses c ON c.id=v.course_id WHERE v.status='啟用' AND v.url<>'' AND (v.student_id=? OR (v.student_id='' AND (v.course_id='' OR v.course_id IN (SELECT course_id FROM enrollments WHERE student_id=?)))) ORDER BY v.date DESC, v.id DESC", sid, sid).map(v => ({ ...v, yt: ytId(v.url) }));

  /* ---------- 共用查詢 ---------- */
  const adminOf = userId => get('SELECT * FROM admins WHERE user_id=? AND active=1', userId) || null;
  const kidsOf = userId => all("SELECT s.* FROM students s JOIN bindings b ON b.student_id=s.id WHERE b.user_id=? AND s.status<>'停用' ORDER BY s.id", userId);
  const assertOwns = (user, sid) => { if (!get("SELECT 1 x FROM bindings b JOIN students s ON s.id=b.student_id WHERE b.user_id=? AND b.student_id=? AND s.status<>'停用'", user.userId, sid)) throw new Error('您尚未綁定這位學生'); };
  const parentsOf = sid => all('SELECT user_id FROM bindings WHERE student_id=?', sid).map(r => r.user_id);
  const student = id => get('SELECT * FROM students WHERE id=?', id);
  /** 卡片能不能用在這門課（卡片沒設定適用課程＝全部通用） */
  const cardFits = (c, courseId) => !c.courses || !courseId || c.courses.split(',').includes(courseId);
  /** 可用的上課卡，先到期的排前面；給 courseId 時只留適用這門課的 */
  const validCards = (sid, courseId) => all("SELECT c.* FROM cards c JOIN card_students cs ON cs.card_id=c.id WHERE cs.student_id=? AND c.status='啟用' AND c.remain>0 AND (c.expire='' OR c.expire>=?) ORDER BY CASE WHEN c.courses<>'' THEN 0 ELSE 1 END, CASE WHEN (SELECT COUNT(*) FROM card_students x WHERE x.card_id=c.id)>1 THEN 1 ELSE 0 END, CASE WHEN c.expire='' THEN '9999' ELSE c.expire END, c.bought, c.id", sid, today()).filter(c => cardFits(c, courseId)); // 扣卡順序：限定課程的卡 → 自己專用的卡 → 家人共用的卡；同類先扣快到期的
  const totalRemain = (sid, courseId) => validCards(sid, courseId).reduce((n, c) => n + c.remain, 0);
  /** any＝管理員指定扣某張卡，不限這門課（例如臨時來上課、卡片沒有涵蓋這門課） */
  /** 排課後：學生沒有適用這門課的卡時，把這門課加進他現有（還能用、限定別門課）的上課卡；回傳加了幾張 */
  const cardsFollow = (sid, courseId) => {
    if (!cfgOn('排課時上課卡跟著適用') || !courseId || validCards(sid, courseId).length) return 0;
    const list = validCards(sid).filter(c => c.courses && !c.courses.split(',').includes(courseId));
    list.forEach(c => run('UPDATE cards SET courses=? WHERE id=?', c.courses + ',' + courseId, c.id));
    return list.length;
  };
  /** 移出課程後：從學生的限定課程卡拿掉這門課。共用這張卡的其他人還在上這門課、或這是卡片唯一的課程（拿掉會變成全部課程通用）時不動 */
  const cardsUnfollow = (sid, courseId) => {
    if (!cfgOn('排課時上課卡跟著適用') || !courseId) return { removed: 0, kept: 0 };
    let removed = 0, kept = 0;
    all("SELECT c.* FROM cards c JOIN card_students cs ON cs.card_id=c.id WHERE cs.student_id=? AND c.status<>'停用' AND c.courses<>''", sid).forEach(c => {
      const list = c.courses.split(','); if (!list.includes(courseId)) return;
      const others = get("SELECT COUNT(*) n FROM card_students cs JOIN enrollments e ON e.student_id=cs.student_id AND e.course_id=? WHERE cs.card_id=? AND cs.student_id<>?", courseId, c.id, sid).n;
      if (others || list.length === 1) { kept++; return; }
      run('UPDATE cards SET courses=? WHERE id=?', list.filter(x => x !== courseId).join(','), c.id); removed++;
    });
    return { removed, kept };
  };
  const pickCard = (sid, need, courseId, preferId, any) => { if (preferId && any) { const c = validCards(sid).find(k => k.id === preferId && k.remain >= need); if (c) return c; }
    const list = validCards(sid, courseId).filter(c => c.remain >= need); return (preferId && list.find(c => c.id === preferId)) || list[0] || null; };
  /** 最吃緊的堂數：有限定課程的卡時，看學生每門固定課各自還能上幾堂，回傳最少的那門 */
  const tightest = sid => { const vc = validCards(sid), total = vc.reduce((n, c) => n + c.remain, 0); let best = { remain: total, course: '' };
    if (vc.some(c => c.courses)) all("SELECT c.id,c.name FROM enrollments e JOIN courses c ON c.id=e.course_id WHERE e.student_id=? AND c.status='啟用'", sid).forEach(c => { const r = vc.filter(k => cardFits(k, c.id)).reduce((n, k) => n + k.remain, 0); if (r < best.remain) best = { remain: r, course: c.name }; });
    return best; };
  const cleanCourses = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(',')).map(x => String(x).trim()).filter(id => id && get('SELECT 1 x FROM courses WHERE id=?', id)))].join(',');
  /** 適用課程的文字：'' → 全部課程 */
  const scopeText = csv => !csv ? '全部課程' : csv.split(',').map(id => (get('SELECT name FROM courses WHERE id=?', id) || {}).name).filter(Boolean).join('、') || '（課程已刪除）';
  const cardLabel = c => c.plan_name + (c.courses ? '（' + scopeText(c.courses) + '）' : '') + (get('SELECT COUNT(*) n FROM card_students WHERE card_id=?', c.id).n > 1 ? '・共用' : '');
  const shouldDeduct = st => st === '出席' ? true : st === '請假' ? cfgOn('請假扣堂') : st === '缺席' ? cfgOn('缺席扣堂') : false;
  const sessRow = id => get('SELECT * FROM sessions WHERE id=?', id);
  function sessionInfo(s) {
    const c = get('SELECT * FROM courses WHERE id=?', s.course_id) || {};
    const tn = s.teacher || c.teacher || '', tr = tn ? get('SELECT avatar,photo FROM teachers WHERE name=?', tn) : null;
    return { sessionId: s.id, courseId: s.course_id, course: c.name || s.course_id, color: c.color || C.BRAND, teacher: tn, teacherAvatar: tr ? tr.avatar || tr.photo || '' : '', room: s.room || c.room || '',
      date: s.date, start: s.start, end: s.end, status: s.status || '正常', note: s.note || '', manual: !!s.manual, deduct: c.deduct || 1, capacity: c.capacity || 0, term: !!c.date_to, rawTeacher: s.teacher || '', rawRoom: s.room || '' };
  }
  const activeRecord = (sessionId, sid) => get("SELECT * FROM attendance WHERE session_id=? AND student_id=? AND status<>'取消' ORDER BY time DESC", sessionId, sid) || null;
  const qrToken = (sessionId, offset = 0) => crypto.createHmac('sha256', QR_SECRET).update(sessionId + '|' + (Math.floor(Date.now() / 1000 / cfgNum('QR更新秒數', 60)) + offset)).digest('hex').slice(0, 10);

  /* ---------- 出席與扣堂 ---------- */
  function recordAttendance(sess, sid, status, method, operator, notify = true, preferCard = '', anyCard = false) {
    const info = sessionInfo(sess);
    const old = activeRecord(sess.id, sid);
    if (old && old.status === status) return { dup: true, status, deduct: 0, remain: totalRemain(sid, info.courseId) };
    if (old && old.status === '請假' && status !== '請假') run("UPDATE leaves SET status='取消' WHERE student_id=? AND session_id=? AND status<>'取消'", sid, sess.id); // 請假被改掉：家長端的請假紀錄跟著更新
    if (old) {
      if (old.deduct > 0 && old.card_id) run("UPDATE cards SET remain=remain+?, status=CASE WHEN status='用完' THEN '啟用' ELSE status END WHERE id=?", old.deduct, old.card_id);
      run("UPDATE attendance SET status='取消', note=? WHERE id=?", (old.note ? old.note + '；' : '') + '原為' + old.status + '，' + now() + ' 由 ' + operator + ' 變更', old.id);
    }
    if (status === '取消') return { status, deduct: 0, remain: totalRemain(sid, info.courseId) };
    let deduct = 0, cardId = '', note = '';
    const need = shouldDeduct(status) ? info.deduct : 0;
    if (need > 0) {
      const card = pickCard(sid, need, info.courseId, preferCard, anyCard);
      if (card) { const left = card.remain - need; run('UPDATE cards SET remain=?, status=? WHERE id=?', left, left <= 0 ? '用完' : '啟用', card.id); deduct = need; cardId = card.id; }
      else note = totalRemain(sid, info.courseId) > 0 ? '單張上課卡剩餘堂數不足 ' + need + ' 堂，未扣堂' : totalRemain(sid) > 0 ? '沒有適用這門課的上課卡，未扣堂' : '無可用上課卡，未扣堂';
    }
    run('INSERT INTO attendance(id,session_id,student_id,status,method,time,deduct,card_id,operator,note) VALUES(?,?,?,?,?,?,?,?,?,?)', uid('A'), sess.id, sid, status, method, now(), deduct, cardId, operator, note);
    const remain = shownRemain(sid, info.courseId, cardId);
    // 應扣卻沒扣到（沒有適用的卡）：不發「剩 0 堂」的通知；之後管理員選卡補扣時才發
    if (notify && !(need > 0 && !deduct)) notifyAttendance(info, sid, status, deduct, remain, cardId);
    return { status, deduct, remain, note, cardId };
  }
  /** 停課／刪除場次：這堂已點的名全部取消，扣掉的堂數退回原卡 */
  const refundSession = (sess, why) => {
    all("SELECT student_id id FROM attendance WHERE session_id=? AND status<>'取消'", sess.id).forEach(r => recordAttendance(sess, r.id, '取消', '後台', why, false));
    all("SELECT * FROM guests WHERE session_id=? AND status='有效'", sess.id).forEach(g => guestCancel(g, why));
  };

  /* ---------- 朋友代扣 ---------- */
  const guestRefund = g => { if (g.deduct > 0 && g.card_id) run("UPDATE cards SET remain=remain+?, status=CASE WHEN status='用完' THEN '啟用' ELSE status END WHERE id=?", g.deduct, g.card_id); };
  /** 取消代扣：堂數退回原卡，紀錄留著（狀態改為取消） */
  function guestCancel(g, by) { guestRefund(g); run("UPDATE guests SET status='取消', operator=? WHERE id=?", (g.operator ? g.operator + '；' : '') + now() + ' 由 ' + by + ' 取消', g.id); }
  /** 從指定的卡（沒指定就依平常的扣卡順序）扣 need 堂；扣不到直接報錯，不留下沒扣堂的代扣 */
  function guestCharge(sid, need, courseId, cardId, any, owner, per = 1) {
    let card;
    if (cardId) {
      card = validCards(sid, any ? '' : courseId).find(c => c.id === cardId);
      if (!card) throw new Error('這張卡不適用這門課，或已經不能使用');
      if (card.remain < need) throw new Error('這張卡只剩 ' + card.remain + ' 堂，不夠扣 ' + need + ' 堂');
    } else {
      card = pickCard(sid, need, courseId);
      if (!card) {
        const max = Math.max(0, ...validCards(sid, courseId).map(c => c.remain));
        throw new Error(max > 0 ? '堂數不足：要扣 ' + need + ' 堂，單張卡最多只剩 ' + max + ' 堂。' + (max >= per ? '請減少人數、分次代扣，或先儲值' : '請先儲值')
          : totalRemain(sid) > 0 ? '沒有適用這門課的上課卡，' + (owner ? '請指定要扣哪一張卡' : '請管理員指定要扣哪一張卡') : '沒有可用的堂數，請先儲值');
      }
    }
    const left = card.remain - need;
    run('UPDATE cards SET remain=?, status=? WHERE id=?', left, left <= 0 ? '用完' : '啟用', card.id);
    return card.id;
  }
  /** 某位學生的代扣紀錄（家長端與後台學生明細共用） */
  const guestsOf = (sid, limit) => all("SELECT g.id,g.people,g.deduct,g.note,g.time,s.id sessionId,s.date,s.start,COALESCE(c.name,s.course_id) course,COALESCE(k.plan_name,'') card FROM guests g JOIN sessions s ON s.id=g.session_id LEFT JOIN courses c ON c.id=s.course_id LEFT JOIN cards k ON k.id=g.card_id WHERE g.student_id=? AND g.status='有效' ORDER BY s.date DESC, s.start DESC, g.time DESC LIMIT ?", sid, limit);
  /** 通知與畫面上顯示的剩餘堂數：扣的是不適用這門課的卡（管理員指定）時，顯示那張卡剩幾堂，不顯示「這門課 0 堂」 */
  function shownRemain(sid, courseId, cardId) {
    const card = cardId ? get('SELECT * FROM cards WHERE id=?', cardId) : null;
    return card && !cardFits(card, courseId) ? card.remain : totalRemain(sid, courseId);
  }
  function notifyAttendance(info, sid, status, deduct, remain, cardId) {
    const name = (student(sid) || {}).name || sid, card = cardId ? get('SELECT * FROM cards WHERE id=?', cardId) : null, other = !!(card && !cardFits(card, info.courseId)), scoped = !other && totalRemain(sid) !== remain;
    const label = other ? '這張卡剩餘堂數' : scoped ? '這門課可用堂數' : '剩餘堂數';
    const low = deduct > 0 && cfgOn('低堂數推播') && remain <= cfgNum('低堂數門檻', 2);
    let msg = null;
    if (status === '出席' && cfgOn('報到推播')) msg = flexMsg('✅ ' + name + ' 已報到｜剩餘 ' + remain + ' 堂', [flexBubble({
      color: C.BRAND, title: '報到成功', name, rows: [['課程', info.course], ['時間', info.date + ' ' + info.start], ['教室', info.room], ...(card ? [['扣堂', cardLabel(card) + ' 扣 ' + deduct + ' 堂']] : [])],
      big: { label, value: remain, unit: '堂', color: low ? C.WARN : C.BRAND }, note: low ? '堂數即將用完，請記得儲值' : '', btn: ['查看出席紀錄', 'attendance'] })]);
    else if (low) msg = flexMsg('🔔 ' + name + ' 剩餘 ' + remain + ' 堂，請記得儲值', [flexBubble({
      color: C.WARN, title: '堂數即將用完', name, rows: [...(scoped ? [['課程', info.course]] : []), ['提醒', '請記得到櫃檯儲值']], big: { label, value: remain, unit: '堂' }, btn: ['查看上課卡', 'card'] })]);
    if (msg) pushMsg(parentsOf(sid), msg);
  }
  const whenOf = s => s.date.slice(5).replace('-', '/') + '（' + '日一二三四五六'[weekday(s.date)] + '）' + s.start + '–' + s.end;
  /** 這堂課要通知的家長：排入該課程的學生＋安排到這堂補課的學生 */
  const sessionParents = s => [...new Set([...all("SELECT b.user_id FROM bindings b JOIN enrollments e ON e.student_id=b.student_id JOIN students st ON st.id=b.student_id WHERE e.course_id=? AND st.status<>'停用'", s.course_id),
    ...all('SELECT b.user_id FROM bindings b JOIN makeups m ON m.student_id=b.student_id WHERE m.session_id=?', s.id)].map(r => r.user_id))];
  /** 停課、調課、加課、復課、老師備註 → 通知家長。回傳通知人數 */
  function notifySession(kind, before, after) {
    const i = sessionInfo(after), to = sessionParents(after), o = before ? sessionInfo(before) : null;
    if (!to.length) return 0;
    const T = { 停課: ['停課通知', C.WARN, '⚠️'], 調課: ['調課通知', C.INFO, '🔄'], 加課: ['加課通知', C.OK, '➕'], 復課: ['恢復上課', C.OK, '✅'], 備註: ['老師的話', C.BRAND, '💬'] }[kind];
    const rows = kind === '調課' && o && (o.date !== i.date || o.start !== i.start || o.end !== i.end) ? [['原時間', whenOf(o)], ['新時間', whenOf(i)]] : [['時間', whenOf(i)]];
    if (kind !== '停課') { rows.push(['老師', i.teacher + (o && o.teacher !== i.teacher ? '（代課）' : '')]); rows.push(['教室', i.room]); }
    if (after.postponed) rows.push(['順延', '整期往後順延，最後一堂改到 ' + after.postponed.slice(5).replace('-', '/')]);
    pushMsg(to, flexMsg(T[2] + ' ' + T[0] + '｜' + i.course + ' ' + whenOf(kind === '調課' && o ? o : i), [flexBubble({ color: T[1], title: T[0], name: i.course, rows, note: i.note ? (kind === '停課' ? '原因：' : '老師備註：') + i.note : '', noteColor: C.INK, btn: ['查看課表', 'schedule'] })]));
    return to.length;
  }
  /** 同一時段、同教室或同老師的其他課 */
  function conflictsOf(s) {
    const me = sessionInfo(s);
    return all("SELECT * FROM sessions WHERE date=? AND id<>? AND status<>'停課' AND start<? AND end>?", s.date, s.id, s.end, s.start).map(o => {
      const i = sessionInfo(o), why = [me.room && me.room === i.room ? '同教室 ' + i.room : '', me.teacher && me.teacher === i.teacher ? '同老師 ' + i.teacher : ''].filter(Boolean).join('、');
      return why && o.course_id !== s.course_id ? { text: `${s.date.slice(5).replace('-', '/')}（${'日一二三四五六'[weekday(s.date)]}）${i.start}–${i.end}「${i.course}」${why}`, key: i.courseId + weekday(s.date) + why } : null;
    }).filter(Boolean).concat(rentHits(s, me));
  }
  /** 這堂課的教室在同一時間已被租借（待確認或已確認） */
  function rentHits(s, me) {
    const rooms = me.room ? all('SELECT * FROM rooms WHERE name=?', me.room) : all('SELECT * FROM rooms'); // 沒填教室的課：每一間的租借都要提醒
    return rooms.flatMap(room => all("SELECT * FROM bookings WHERE room_id=? AND date=? AND status IN ('待確認','已確認') AND start<? AND end>?", room.id, s.date, s.end, s.start)
      .map(b => ({ text: `${s.date.slice(5).replace('-', '/')}（${'日一二三四五六'[weekday(s.date)]}）${b.start}–${b.end} ${room.name} 已被租借：${b.name}（${b.status}）`, key: 'rent' + b.id })));
  }
  const conflictError = list => { const seen = new Set(), out = []; list.forEach(c => { if (!seen.has(c.key)) { seen.add(c.key); out.push(c.text); } }); return new Error('CONFLICT:' + out.slice(0, 5).join('\n') + (out.length > 5 ? '\n…還有 ' + (out.length - 5) + ' 個時段' : '')); };
  /** 停課順延：把課程的結束日期延到下一個上課日，整期堂數不變 */
  function extendTerm(courseId) {
    const c = get('SELECT * FROM courses WHERE id=?', courseId), days = c ? courseDays(c) : [];
    if (!c || !c.date_to || !days.length) return '';
    const last = (get('SELECT MAX(date) d FROM sessions WHERE course_id=? AND manual=0', courseId) || {}).d || '';
    let d = last > c.date_to ? last : c.date_to;
    for (let i = 0; i < 14; i++) { d = addDays(d, 1); if (days.includes(weekday(d))) break; }
    run('UPDATE courses SET date_to=? WHERE id=?', d, courseId);
    generateSessions();
    return d;
  }

  /** 官方帳號的 ID（@xxxx），用來讓家長從網頁一鍵回到聊天室諮詢 */
  async function loadBotInfo() {
    if (!env.LINE_CHANNEL_ACCESS_TOKEN) return;
    try { const r = await lineFetch('https://api.line.me/v2/bot/info', { headers: authHdr() }); const d = r.ok ? await r.json() : {};
      if (d.basicId) run("INSERT INTO meta VALUES('bot_basic_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", d.basicId);
      if (d.displayName) run("INSERT INTO meta VALUES('bot_name',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", d.displayName); } catch (e) { console.error('bot info', e.message); }
  }

  function notifyLeave(info, sid, reason, byName) {
    const name = (student(sid) || {}).name || sid;
    const rows = [['課程', info.course], ['時間', info.date + ' ' + info.start], ['原因', reason], ['申請人', byName]];
    const parents = parentsOf(sid);
    if (cfgOn('請假推播')) pushMsg(parents, flexMsg('📝 已收到 ' + name + ' 的請假｜' + info.date + ' ' + info.course, [flexBubble({
      color: C.INFO, title: '已收到請假', name, rows, note: cfgOn('請假扣堂') ? '本次請假會扣堂' : '本次請假不扣堂', noteColor: C.SUB, btn: ['查看請假紀錄', 'leave'] })]));
    if (cfgOn('請假通知管理員')) pushMsg(all('SELECT user_id FROM admins WHERE active=1').map(r => r.user_id).filter(u => !parents.includes(u)),
      flexMsg('📝 請假通知｜' + name + ' ' + info.date + ' ' + info.course, [flexBubble({ color: C.INK, title: '學生請假通知', name, rows })]));
  }

  /* ---------- 排課 ---------- */
  const courseDays = c => String(c.weekdays || '').split('').map(Number).filter(n => n >= 0 && n <= 6);
  /** 依課程的開課期間排課：有結束日就一次排到結束日；沒有結束日則滾動排出未來幾週 */
  const courseRange = c => { const t = today(); return { from: c.date_from || t, to: c.date_to || addDays(t, cfgNum('產生場次週數', 8) * 7 - 1) }; };
  function generateSessions() {
    let n = 0;
    const skipped = new Set(all('SELECT id FROM session_skips').map(r => r.id));
    all("SELECT * FROM courses WHERE status='啟用' AND weekdays<>''").forEach(c => {
      const days = courseDays(c), { from, to } = courseRange(c);
      for (let d = from, i = 0; d <= to && i < 1100; d = addDays(d, 1), i++) {
        if (!days.includes(weekday(d))) continue;
        const sid = c.id + '-' + d.replace(/-/g, '');
        if (skipped.has(sid)) continue;
        const r = run('INSERT OR IGNORE INTO sessions(id,course_id,date,start,end,teacher,room,status,manual) VALUES(?,?,?,?,?,?,?,?,0)', sid, c.id, d, c.start, c.end, '', '', '正常');
        n += Number(r.changes);
      }
    });
    return n;
  }
  /** 課程時間、星期或期間變動後：未來、未點名、非手動調整的場次跟著更新 */
  function syncCourseSessions(c) {
    const t = today(), days = courseDays(c);
    all("SELECT s.* FROM sessions s WHERE s.course_id=? AND s.manual=0 AND s.status='正常' AND NOT EXISTS(SELECT 1 FROM attendance a WHERE a.session_id=s.id AND a.status<>'取消') AND NOT EXISTS(SELECT 1 FROM leaves l WHERE l.session_id=s.id)", c.id).forEach(s => {
      const outside = (c.date_from && s.date < c.date_from) || (c.date_to && s.date > c.date_to);
      if (outside || (s.date >= t && (c.status !== '啟用' || !days.includes(weekday(s.date))))) { if (!get("SELECT 1 x FROM guests WHERE session_id=? AND status='有效'", s.id)) run('DELETE FROM sessions WHERE id=?', s.id); } // 有朋友代扣的場次不刪，時間照樣更新
      else if (s.date >= t) run('UPDATE sessions SET start=?, end=? WHERE id=?', c.start, c.end, s.id);
    });
  }
  function maintenance() {
    generateSessions();
    run("UPDATE cards SET status='過期' WHERE status='啟用' AND expire<>'' AND expire<?", today());
    if (dataDir !== ':memory:') {
      const dir = path.join(dataDir, 'backups'); fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, today() + '.db');
      if (!fs.existsSync(f)) { db.exec("VACUUM INTO '" + f.replace(/'/g, "''") + "'"); fs.readdirSync(dir).filter(x => /^\d{4}-\d{2}-\d{2}\.db$/.test(x)).sort().slice(0, -14).forEach(x => fs.unlinkSync(path.join(dir, x))); }
    }
  }

  const nextId = (table, prefix, width) => { const r = get(`SELECT MAX(CAST(SUBSTR(id,${prefix.length + 1}) AS INTEGER)) m FROM ${table} WHERE id LIKE ?`, prefix + '%'); return prefix + String((r.m || 0) + 1).padStart(width, '0'); };
  const newBindCode = () => { let c; do { c = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); } while (get('SELECT 1 x FROM students WHERE bind_code=?', c)); return c; };
  /* ---------- 教室租借 ---------- */
  const tm = t => +String(t).slice(0, 2) * 60 + +String(t).slice(3, 5), mt = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  const roomOpen = r => { try { const o = JSON.parse(r.open || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } };
  const cleanRanges = list => { const ok = (list || []).map(x => [nt(x[0]), x[1] === '24:00' ? '24:00' : nt(x[1])]).filter(x => x[0] && x[1] && x[1] > x[0]).sort(), out = [];
    ok.forEach(r => { const l = out[out.length - 1]; if (l && r[0] <= l[1]) { if (r[1] > l[1]) l[1] = r[1]; } else out.push([...r]); }); return out; };
  const parseRanges = t => { try { const o = JSON.parse(t || '[]'); return Array.isArray(o) ? o : []; } catch { return []; } };
  const roomRules = roomId => all('SELECT * FROM room_rules WHERE room_id=? ORDER BY (date_from<>\'\'), date_from, created_at', roomId).map(r => ({ id: r.id, from: r.date_from, to: r.date_to, weekdays: r.weekdays.split('').map(Number), ranges: parseRanges(r.ranges) }));
  const ruleHits = (rules, date) => rules.filter(r => (!r.from || r.from <= date) && (!r.to || r.to >= date) && r.weekdays.includes(weekday(date)));
  /** 某一天的開放時段：有單日設定就用單日的；否則把所有適用的開放規則加起來 */
  const dayRanges = (room, date, rules) => { const o = get('SELECT ranges FROM room_dates WHERE room_id=? AND date=?', room.id, date);
    return o ? parseRanges(o.ranges) : cleanRanges(ruleHits(rules || roomRules(room.id), date).flatMap(r => r.ranges)); };
  if (!get("SELECT 1 x FROM meta WHERE key='rules_migrated'")) { // 舊的「每週固定時段」改存成開放規則
    all('SELECT * FROM rooms').forEach(r => { const o = roomOpen(r), by = {};
      Object.keys(o).forEach(w => { const key = JSON.stringify(o[w]); (by[key] = by[key] || []).push(w); });
      Object.entries(by).forEach(([key, ws]) => run('INSERT INTO room_rules(id,room_id,weekdays,ranges,created_at) VALUES(?,?,?,?,?)', uid('U'), r.id, ws.sort().join(''), key, now())); });
    run("INSERT OR IGNORE INTO meta VALUES('rules_migrated','1')");
  }
  const rentTags = () => all('SELECT * FROM rent_tags ORDER BY sort,id');
  /** 這間教室當天被占用的時段：別人的預約、管理員關閉的時段、排在這間教室的課 */
  function roomBusy(room, date, exceptId = '') {
    const out = all("SELECT * FROM bookings WHERE room_id=? AND date=? AND status IN ('待確認','已確認') AND id<>?", room.id, date, exceptId).map(b => [tm(b.start), tm(b.end), b.status === '已確認' ? '已被預約' : '有人預約中', b.name]);
    all("SELECT * FROM rent_blocks WHERE date=? AND (room_id='' OR room_id=?)", date, room.id).forEach(k => out.push(k.start ? [tm(k.start), tm(k.end), k.note || '不開放', ''] : [0, 1440, k.note || '不開放', '']));
    // 課程的教室同名才算占用；課程沒填教室時無法判斷，保守起見視為會用到每一間
    all("SELECT * FROM sessions WHERE date=? AND status<>'停課'", date).forEach(x => { const i = sessionInfo(x); if (!i.room || i.room === room.name) out.push([tm(i.start), tm(i.end), '上課', i.course + (i.room ? '' : '・未指定教室')]); });
    return out;
  }
  /** 當天可預約的格子（依開放時段與最小單位切） */
  function roomSlots(room, date) {
    const unit = Math.max(15, room.unit || 60), busy = roomBusy(room, date), lim = Date.now() + cfgNum('租借提前小時', 12) * 3600e3;
    return dayRanges(room, date).flatMap(([a, z]) => { const out = [];
      for (let m = tm(a); m + unit <= tm(z) && m + unit <= 1440; m += unit) { const hit = busy.find(k => k[0] < m + unit && k[1] > m), late = toDate(date, mt(m)).getTime() < lim;
        out.push({ start: mt(m), end: mt(m + unit), free: !hit && !late, why: hit ? hit[2] : late ? '已截止' : '' }); }
      return out; });
  }
  const bookingView = b => { const r = get('SELECT * FROM rooms WHERE id=?', b.room_id) || {}; return { id: b.id, roomId: b.room_id, room: r.name || '（已刪除的教室）', date: b.date, start: b.start, end: b.end, status: b.status, amount: b.amount, name: b.name, phone: b.phone, purpose: b.purpose, people: b.people, createdAt: b.created_at }; };
  function notifyRenter(b, title, color, note) {
    if (!b.user_id) return 0;
    const v = bookingView(b);
    if (cfgOn('租借推播')) pushMsg([b.user_id], flexMsg('🏠 ' + title + '｜' + v.room + ' ' + whenOf(b), [flexBubble({ color, title, name: v.room, rows: [['時間', whenOf(b)], ['預約人', b.name], ['人數', b.people ? b.people + ' 人' : ''], ['費用', b.amount ? b.amount + ' 元' : '']], note, noteColor: C.INK, btn: ['查看我的預約', 'rent'] })]));
    return 1;
  }

  /* ---------- 家庭（家人）：共用上課卡、家長一次綁定 ---------- */
  const siblingsOf = sid => { const s = student(sid); return s && s.family ? all("SELECT * FROM students WHERE family=? AND id<>? AND status<>'停用' ORDER BY id", s.family, sid) : []; };
  /** 家人手上還能用、但這位學生沒有共用到的上課卡 */
  const famUnshared = sid => { const ids = siblingsOf(sid).map(x => x.id); if (!ids.length) return [];
    return all(`SELECT DISTINCT c.* FROM cards c JOIN card_students cs ON cs.card_id=c.id WHERE cs.student_id IN (${ids.map(() => '?').join(',')}) AND c.status='啟用' AND c.remain>0 AND (c.expire='' OR c.expire>=?) AND NOT EXISTS(SELECT 1 FROM card_students m WHERE m.card_id=c.id AND m.student_id=?)`, ...ids, today(), sid); };
  /** 全家人之中，還沒有讓每個人都共用到的卡數 */
  const famGap = sid => new Set([sid, ...siblingsOf(sid).map(x => x.id)].filter(id => totalRemain(id) <= 0).flatMap(id => famUnshared(id).map(c => c.id))).size;
  let quotaCache = null;
  const savePic = (id, name, pic) => { try { run("INSERT INTO profiles(user_id,name,picture,updated) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE name END, picture=excluded.picture, updated=excluded.updated", id, str(name, 60), /^https:\/\//.test(pic || '') ? pic : '', now()); } catch { /* 頭像只是加分，失敗不影響 */ } };
  const picOf = id => (get('SELECT picture FROM profiles WHERE user_id=?', id) || {}).picture || '';
  const bindFails = new Map(); // 綁定碼輸錯次數（防止猜碼）
  /** 把幾位學生併成同一個家庭（沿用已有的家庭編號） */
  function linkFamily(ids) {
    ids = [...new Set(ids)].filter(student);
    if (ids.length < 2) return '';
    const fams = [...new Set(ids.map(id => student(id).family).filter(Boolean))];
    const fam = fams[0] || uid('F');
    fams.slice(1).forEach(f => run('UPDATE students SET family=? WHERE family=?', fam, f));
    ids.forEach(id => run('UPDATE students SET family=? WHERE id=?', fam, id));
    return fam;
  }
  if (!get("SELECT 1 x FROM meta WHERE key='family_backfill'")) { // 舊資料：共用上課卡或同一位家長綁定的學生，視為同一家庭
    all('SELECT card_id k, GROUP_CONCAT(student_id) ids FROM card_students GROUP BY card_id HAVING COUNT(*)>1').forEach(r => linkFamily(r.ids.split(',')));
    all('SELECT user_id k, GROUP_CONCAT(student_id) ids FROM bindings GROUP BY user_id HAVING COUNT(*)>1').forEach(r => linkFamily(r.ids.split(',')));
    run("INSERT OR IGNORE INTO meta VALUES('family_backfill','1')");
  }
  /** 上課卡共用時，每位學生各用了幾堂 */
  const cardUsage = cardId => all("SELECT st.name, SUM(u.deduct) n FROM (SELECT student_id,deduct FROM attendance WHERE card_id=? AND status<>'取消' AND deduct>0 UNION ALL SELECT student_id,deduct FROM guests WHERE card_id=? AND status='有效' AND deduct>0) u JOIN students st ON st.id=u.student_id GROUP BY u.student_id ORDER BY st.id", cardId, cardId);
  const studentBrief = s => {
    const coming = all("SELECT s.* FROM sessions s WHERE s.date>=? AND s.status='正常' AND (s.course_id IN (SELECT course_id FROM enrollments WHERE student_id=?) OR s.id IN (SELECT session_id FROM makeups WHERE student_id=?)) ORDER BY s.date,s.start LIMIT 8", today(), s.id, s.id)
      .filter(x => toDate(x.date, x.end) > new Date() && !['請假'].includes((activeRecord(x.id, s.id) || {}).status)), next = coming[0];
    const ni = next ? sessionInfo(next) : null;
    const vc = validCards(s.id);
    return { id: s.id, name: s.name, remain: totalRemain(s.id), scoped: vc.some(c => c.courses), cardList: vc.map(c => ({ plan: c.plan_name, remain: c.remain, scope: scopeText(c.courses) })),
      sharedWith: all("SELECT DISTINCT st.name FROM card_students a JOIN card_students o ON o.card_id=a.card_id AND o.student_id<>a.student_id JOIN cards c ON c.id=a.card_id JOIN students st ON st.id=o.student_id WHERE a.student_id=? AND c.status='啟用' AND c.remain>0", s.id).map(r => r.name),
      next: ni ? { sessionId: ni.sessionId, date: ni.date, start: ni.start, end: ni.end, course: ni.course, teacher: ni.teacher, teacherAvatar: ni.teacherAvatar, room: ni.room, color: ni.color, note: ni.note } : null,
      later: coming.slice(1, 4).map(x => { const i = sessionInfo(x); return { date: i.date, start: i.start, end: i.end, course: i.course, teacher: i.teacher, teacherAvatar: i.teacherAvatar, color: i.color }; }) };
  };

  /* ---------- 上傳的檔案 ---------- */
  const uploadParts = new Map(), memFiles = new Map(), upDir = path.join(dataDir === ':memory:' ? '.' : dataDir, 'uploads');
  const saveFile = (name, buf) => { if (dataDir === ':memory:') return void memFiles.set(name, buf); fs.mkdirSync(upDir, { recursive: true }); fs.writeFileSync(path.join(upDir, name), buf); };
  const readFile = name => { if (!/^[\w-]+\.(jpg|png|pdf)$/.test(name)) return null; if (dataDir === ':memory:') return memFiles.get(name) || null; const f = path.join(upDir, name); return fs.existsSync(f) ? fs.readFileSync(f) : null; };

  /* ---------- 圖文選單 ---------- */
  // 多頁時：內容縮在上方中間（保持原圖比例），下方留一條換頁列
  const MENU_GEO = { W: 2500, H: 1686, navH: 202, side: 150 };
  const MENU_FNS = [['checkin', '線上報到'], ['card', '上課卡'], ['schedule', '預約上課'], ['leave', '請假'], ['attendance', '出席紀錄'], ['video', '影片'], ['rent', '教室租借'], ['bind', '綁定學生'], ['home', '系統首頁']];
  const menuPages = () => all('SELECT * FROM rm_pages ORDER BY sort,id').map(p => ({ id: p.id, name: p.name, cols: p.cols, rows: p.rows, image: p.image, cells: parseRanges(p.cells) }));
  const replyList = () => all('SELECT * FROM replies ORDER BY sort,id').map(r => ({ id: r.id, name: r.name, keywords: r.keywords, text: r.text, images: parseRanges(r.images), buttons: parseRanges(r.buttons) }));
  const menuRect = (total, hasImage = true) => total > 1 ? (hasImage ? { x: MENU_GEO.side, y: 0, w: MENU_GEO.W - MENU_GEO.side * 2, h: MENU_GEO.H - MENU_GEO.navH } : { x: 0, y: 0, w: MENU_GEO.W, h: MENU_GEO.H - MENU_GEO.navH }) : { x: 0, y: 0, w: MENU_GEO.W, h: MENU_GEO.H };
  /** 系統繪製選單時，每個功能預設的圖示與小字 */
  const MENU_LOOK = { checkin: ['qr', '掃教室 QR Code'], card: ['ticket', '剩餘堂數・儲值'], schedule: ['calendar', '課表・報名'], leave: ['file', '線上請假・紀錄'], attendance: ['check', '出席・請假・缺席'], video: ['play', '上課與成果影片'], rent: ['building', '查時段・線上預約'], bind: ['link', '輸入綁定碼'], home: ['home', ''] };
  const RESET_GROUPS = [
    { key: 'money', name: '帳務與上課卡', note: '儲值紀錄、上課卡與剩餘堂數（學生的堂數會歸零）', tables: ['topups', 'cards', 'card_students'] },
    { key: 'attend', name: '出席、請假、補課紀錄', note: '報到與點名紀錄、朋友代扣、請假單、補課安排', tables: ['attendance', 'guests', 'leaves', 'makeups'] },
    { key: 'signup', name: '線上報名申請', note: '家長送出的報名申請（已加入課程的名單不受影響）', tables: ['signups'] },
    { key: 'rent', name: '教室租借預約', note: '所有預約紀錄（教室、開放規則、標籤不受影響）', tables: ['bookings'] }];
  const MENU_THEMES = ['pink', 'warm', 'green', 'blue', 'dark'];
  const fnCell = f => ({ label: MENU_FNS.find(x => x[0] === f)[1], type: 'fn', value: f, icon: MENU_LOOK[f][0], sub: MENU_LOOK[f][1], hl: f === 'checkin' });
  function menuAreas(pg, n, total, alias) {
    const r = menuRect(total, !!pg.image), cw = r.w / pg.cols, ch = r.h / pg.rows, out = [];
    pg.cells.forEach((c, i) => {
      const bounds = { x: Math.round(r.x + (i % pg.cols) * cw), y: Math.round(r.y + Math.floor(i / pg.cols) * ch), width: Math.round(cw), height: Math.round(ch) }, label = (c.label || pg.name).slice(0, 20);
      const action = c.type === 'fn' ? { type: 'uri', label, uri: liffUrl(c.value) } : c.type === 'url' ? { type: 'uri', label, uri: c.value } : c.type === 'text' ? { type: 'message', label, text: c.value.slice(0, 300) }
        : c.type === 'reply' ? { type: 'postback', label, data: 'reply:' + c.value, displayText: (c.label || (replyList().find(x => x.id === c.value) || {}).name || '').slice(0, 300) || undefined } : null;
      if (action) out.push({ bounds, action });
    });
    if (total > 1) { const y = MENU_GEO.H - MENU_GEO.navH, w = Math.round(MENU_GEO.W / 3), sw = k => ({ type: 'richmenuswitch', richMenuAliasId: alias((k + total) % total), data: 'page:' + ((k + total) % total) });
      out.push({ bounds: { x: 0, y, width: w, height: MENU_GEO.navH }, action: sw(n - 1) }, { bounds: { x: MENU_GEO.W - w, y, width: w, height: MENU_GEO.navH }, action: sw(n + 1) }); }
    return out;
  }
  /** 回覆內容 → LINE 訊息（文字、最多三張圖、按鈕卡片） */
  function replyMessages(r) {
    const out = [];
    if (r.images.length > 3) out.push({ type: 'flex', altText: r.name.slice(0, 300), contents: { type: 'carousel', contents: r.images.slice(0, 10).map(u => ({ type: 'bubble', size: 'kilo', hero: { type: 'image', url: u, size: 'full', aspectRatio: '4:3', aspectMode: 'cover', action: { type: 'uri', uri: u } } })) } }); // 照片多時改成可左右滑的相簿，點一下看大圖
    else r.images.forEach(u => out.push({ type: 'image', originalContentUrl: u, previewImageUrl: u }));
    if (r.text && !r.buttons.length) out.push({ type: 'text', text: r.text });
    if (r.buttons.length) out.push({ type: 'flex', altText: (r.text || r.name).slice(0, 300), contents: { type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'md', paddingAll: 'lg', contents: [{ type: 'text', text: r.name, weight: 'bold', size: 'lg', color: C.INK, wrap: true }, ...(r.text ? [{ type: 'text', text: r.text, size: 'sm', color: C.INK, wrap: true }] : [])] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: 'md', contents: r.buttons.map((x, i) => ({ type: 'button', style: i ? 'secondary' : 'primary', color: i ? undefined : C.BRAND, height: 'sm', action: { type: 'uri', label: x.label, uri: x.url } })) } } });
    return out.slice(0, 5);
  }
  if (!get("SELECT 1 x FROM meta WHERE key='menu_seeded'")) { // 第一次：帶入原本官方帳號的六格選單＋教室功能頁，管理員可再調整
    const ins = (name, sort, cols, rows, image, cells) => run('INSERT INTO rm_pages(id,name,sort,cols,rows,image,cells) VALUES(?,?,?,?,?,?,?)', uid('P'), name, sort, cols, rows, image, JSON.stringify(cells));
    ins('空間資訊', 1, 3, 2, '', [{ label: '租借方式及須知', type: 'text', value: '租借方式及須知', icon: 'info', sub: '費用・規則' }, { label: '空間實拍展示', type: 'text', value: '空間實拍展示', icon: 'camera', sub: '看看教室環境' }, { label: 'FB 粉絲專頁', type: 'url', value: 'https://www.facebook.com/share/1CnLmQV26C/', icon: 'facebook', sub: 'Facebook' },
      { label: 'Instagram', type: 'url', value: 'https://www.instagram.com/leopard.299132?igsh=MW0zamk3ZnowNXRqNQ==', icon: 'instagram', sub: '追蹤最新動態' }, { label: '課程資訊', type: 'text', value: '課程資訊', icon: 'book', sub: '課程・師資' }, { label: '身體密碼', type: 'none', value: '', icon: '', sub: 'Bodycode Sharing Space', hl: true }]);
    ins('教室功能', 2, 4, 2, '', ['checkin', 'card', 'schedule', 'leave', 'attendance', 'video', 'rent', 'bind'].map(fnCell));
    run("INSERT OR IGNORE INTO meta VALUES('menu_seeded','1')");
    run("INSERT OR IGNORE INTO meta VALUES('menu_style2','1')");
  }
  if (!get("SELECT 1 x FROM meta WHERE key='menu_style2'")) { // 舊版預設頁面：改成系統統一繪製的風格（補上圖示與小字，拿掉舊的教室功能圖）
    const guess = [[/須知|規則|方式/, 'info', '費用・規則'], [/實拍|照片|環境/, 'camera', '看看教室環境'], [/FB|Facebook|臉書/i, 'facebook', 'Facebook'], [/Instagram|IG/i, 'instagram', '追蹤最新動態'], [/課程/, 'book', '課程・師資']];
    for (const p of all('SELECT * FROM rm_pages')) { if (p.image && p.image !== '/richmenu.jpg') continue;
      const cells = parseRanges(p.cells).map(c => { if (c.icon !== undefined) return c; if (c.type === 'fn' && MENU_LOOK[c.value]) return { ...c, icon: MENU_LOOK[c.value][0], sub: MENU_LOOK[c.value][1], hl: c.value === 'checkin' };
        const g = guess.find(x => x[0].test(c.label)); return g ? { ...c, icon: g[1], sub: g[2] } : c.label === '身體密碼' ? { ...c, icon: '', sub: 'Bodycode Sharing Space', hl: true } : { ...c, icon: '', sub: '' }; });
      run("UPDATE rm_pages SET image='',cells=? WHERE id=?", JSON.stringify(cells), p.id); }
    run("INSERT OR IGNORE INTO meta VALUES('menu_style2','1')");
  }
  if (!get("SELECT 1 x FROM meta WHERE key='menu_label_book'")) { // 選單上的「課表」改名為「預約上課」
    for (const p of all('SELECT * FROM rm_pages')) { let hit = false;
      const cells = parseRanges(p.cells).map(c => c.type === 'fn' && c.value === 'schedule' && c.label === '課表' ? (hit = true, { ...c, label: '預約上課', sub: c.sub === '課程・報名' ? '課表・報名' : c.sub }) : c);
      if (hit) run('UPDATE rm_pages SET cells=? WHERE id=?', JSON.stringify(cells), p.id); }
    run("INSERT OR IGNORE INTO meta VALUES('menu_label_book','1')");
  }

  /* ---------- 操作紀錄的文字 ----------
     每個會改動資料的動作：[分類, 說明]。說明在動作「執行前」先算好（這樣被刪掉的資料還查得到名字），
     回傳函式的話，會在執行成功後帶入結果再產生文字。沒列在這裡的動作（單純查詢）不記錄。 */
  const A_sn = id => (get('SELECT name FROM students WHERE id=?', id) || {}).name || id || '';
  const A_cn = id => (get('SELECT name FROM courses WHERE id=?', id) || {}).name || id || '';
  const A_sl = id => { const x = id && sessRow(id); return x ? x.date.slice(5).replace('-', '/') + ' ' + x.start + ' ' + A_cn(x.course_id) : (id || ''); };
  const A_card = id => { const c = id && get('SELECT * FROM cards WHERE id=?', id); return c ? cardLabel(c) : ''; };
  const A_names = ids => (ids || []).map(A_sn).join('、');
  const A_rm = id => (get('SELECT name FROM rooms WHERE id=?', id) || {}).name || '';
  const A_bk = id => { const k = id && get('SELECT * FROM bookings WHERE id=?', id); return k ? `${A_rm(k.room_id)} ${k.date.slice(5).replace('-', '/')} ${k.start}–${k.end}（${k.name}）` : ''; };
  const AUDIT = {
    // 出席與扣堂
    'a.mark': ['出席', b => r => `${A_sl(b.sessionId)}｜${A_sn(b.studentId)} → ${b.status === '取消' ? (b.remove ? '從這堂移除' : '取消點名') : b.status}${r.deduct ? `，扣 ${r.deduct} 堂（${A_card(r.cardId)}）` : ''}${r.note ? '，' + r.note : ''}${r.dup ? '（重複，未變更）' : ''}`],
    'a.markAll': ['出席', b => { let names = ''; try { names = API['a.roster']({ sessionId: b.sessionId }).list.filter(x => !x.status).map(x => x.name).join('、'); } catch { /* 找不到場次時由動作本身報錯 */ } return r => `${A_sl(b.sessionId)}｜全部出席，${r.marked} 人${names ? '：' + names : ''}`; }],
    'a.markMany': ['出席', b => r => `${A_sl(b.sessionId)}｜加入報到：${A_names(b.studentIds)}${r.noCard ? `（${r.noCard} 人沒有可扣的卡）` : ''}${r.added ? `，${r.added} 人加入固定名單` : ''}`],
    'a.attCard': ['出席', b => { const old = (activeRecord(b.sessionId, b.studentId) || {}).card_id; return () => old ? `${A_sl(b.sessionId)}｜${A_sn(b.studentId)} 改扣卡：${A_card(old)} → ${A_card(b.cardId)}` : `${A_sl(b.sessionId)}｜${A_sn(b.studentId)} 補扣堂：${A_card(b.cardId)}`; }],
    'a.close': ['出席', b => { const x = sessRow(b.sessionId), names = x ? all("SELECT s.id,s.name FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.course_id=? AND s.status='在學'", x.course_id).filter(k => !activeRecord(b.sessionId, k.id)).map(k => k.name).join('、') : ''; return r => `${A_sl(b.sessionId)}｜結算，${r.absent} 人記為缺席${names ? '：' + names : ''}${r.absent && cfgOn('缺席扣堂') ? '（依設定扣堂）' : ''}`; }],
    'a.guestSave': ['出席', b => { const o = b.id ? get('SELECT * FROM guests WHERE id=?', b.id) : null, old = o && `${o.people} 人扣 ${o.deduct} 堂${o.note ? '，備註：' + o.note : ''}`;
      return r => { const cur = `${r.people} 人扣 ${r.deduct} 堂（${A_card(r.cardId)}）${r.note ? '，備註：' + r.note : ''}`; return `${A_sl(o ? o.session_id : b.sessionId)}｜${o ? '修改朋友代扣' : '朋友代扣'}：${A_sn(o ? o.student_id : b.studentId)} ${o ? old + ' → ' : ''}${cur}`; }; }],
    'a.guestDelete': ['出席', b => { const g = get('SELECT * FROM guests WHERE id=?', b.id) || {}; return `${A_sl(g.session_id)}｜取消朋友代扣：${A_sn(g.student_id)} ${g.people || 0} 人，退回 ${g.deduct || 0} 堂（${A_card(g.card_id)}）${g.note ? '，備註：' + g.note : ''}`; }],
    checkin: ['出席', b => r => `${A_sl(b.sessionId)}｜${A_sn(b.studentId)} 線上報到${r.dup ? '（已報到過）' : r.deduct ? `，扣 ${r.deduct} 堂（${A_card(r.cardId)}）` : '，未扣堂'}`],
    leave: ['出席', b => `${A_sl(b.sessionId)}｜${A_sn(b.studentId)} 線上請假${b.reason ? '：' + str(b.reason, 60) : ''}`],
    'a.makeupSave': ['出席', b => `安排補課：${A_sn(b.studentId)} → ${A_sl(b.sessionId)}${b.fromSessionId ? '（原 ' + A_sl(b.fromSessionId) + '）' : ''}`],
    'a.makeupDelete': ['出席', b => `取消補課：${A_sn(b.studentId)}｜${A_sl(b.sessionId)}`],
    // 帳務
    'a.topup': ['帳務', b => { const p = get('SELECT * FROM plans WHERE id=?', b.planId) || {}; return r => `儲值：${A_sn(b.studentId)}｜${p.name || ''} ${Number(b.lessons) > 0 ? Math.floor(Number(b.lessons)) : p.lessons} 堂｜實收 ${b.price !== undefined && b.price !== '' ? Math.floor(Number(b.price)) || 0 : p.price} 元（${str(b.pay, 20) || '現金'}）${(b.shareIds || []).length ? '｜共用：' + A_names(b.shareIds) : ''}｜儲值後剩 ${r.remain} 堂`; }],
    'a.topupSave': ['帳務', b => { const t = get('SELECT * FROM topups WHERE id=?', b.id) || {}; const who = `${A_sn(t.student_id)}｜${t.plan_name || ''} ${t.lessons || ''} 堂｜${(t.time || '').slice(0, 16)}`;
      return b.void ? `作廢儲值：${who}｜原金額 ${t.amount} 元，上課卡已停用` : `更正儲值：${who}｜金額 ${t.amount} → ${Math.floor(Number(b.amount))} 元，付款 ${t.pay} → ${str(b.pay, 20) || t.pay}`; }],
    'a.cardSave': ['帳務', b => { const c = get('SELECT * FROM cards WHERE id=?', b.id) || {}, who = all('SELECT s.name FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=?', b.id).map(r => r.name).join('、');
      return () => { const n = get('SELECT * FROM cards WHERE id=?', b.id) || {}, ch = [c.remain !== n.remain && `堂數 ${c.remain} → ${n.remain}`, (c.expire || '') !== (n.expire || '') && `到期 ${c.expire || '無期限'} → ${n.expire || '無期限'}`, c.status !== n.status && `狀態 ${c.status} → ${n.status}`, (c.courses || '') !== (n.courses || '') && `適用 ${scopeText(c.courses)} → ${scopeText(n.courses)}`,
        Array.isArray(b.studentIds) && b.studentIds.length && `使用人 ${who} → ${A_names(b.studentIds)}`].filter(Boolean); return `調整上課卡：${who}｜${c.plan_name || ''}｜${ch.join('；') || '沒有變更'}`; }; }],
    'a.planSave': ['帳務', b => `${b.id ? '修改' : '新增'}方案：${str(b.name, 40)}｜${b.lessons} 堂 ${b.price} 元`],
    // 學生
    'a.studentRemove': ['學生', b => { const o = student(b.id) || {}, t = b.mergeInto ? student(b.mergeInto) || {} : null; return `${t ? '合併學生' : '刪除學生'}：${o.name || b.id}（${b.id}）${t ? ' → ' + (t.name || '') + '（' + b.mergeInto + '）' : ''}`; }],
    'a.studentSave': ['學生', b => { const o = b.id ? student(b.id) : null; return r => o ? `修改學生：${o.name}${o.name !== str(b.name, 40) && b.name ? ' → ' + str(b.name, 40) : ''}${b.status && b.status !== o.status ? `｜狀態 ${o.status} → ${b.status}` : ''}${b.regenCode ? '｜重新產生綁定碼' : ''}` : `新增學生：${str(b.name, 40)}（${(r && r.id) || ''}）`; }],
    'a.studentImport': ['學生', () => r => `批次匯入學生：${(r && (r.added ?? r.count ?? (r.list || []).length)) || ''} 位`],
    'a.enroll': ['學生', b => `設定學生的課程：${A_sn(b.studentId)}｜${(b.courseIds || []).map(A_cn).join('、') || '（全部移出）'}`],
    'a.cardShare': ['帳務', b => `上課卡${b.on ? '加入共用' : '取消共用'}：${(get('SELECT plan_name n FROM cards WHERE id=?', b.cardId) || {}).n || b.cardId}｜${A_sn(b.studentId)}`],
    'a.familyShare': ['帳務', b => `上課卡設為全家共用：${A_sn(b.studentId)}`],
    'a.familySave': ['學生', b => `設定家人：${A_sn(b.studentId)}｜${A_names(b.memberIds) || '（移出家庭）'}`],
    'a.unbind': ['學生', b => { const k = get('SELECT line_name n FROM bindings WHERE user_id=? AND student_id=?', b.userId, b.studentId) || {}; return `解除家長綁定：${A_sn(b.studentId)}｜${k.n || '家長'}`; }],
    bind: ['學生', b => r => `家長綁定學生：${[r.name, ...(r.also || []).map(x => x.name || x)].filter(Boolean).join('、')}${b.relation ? '（' + str(b.relation, 10) + '）' : ''}${r.already ? '（原本就綁定了）' : ''}`],
    signup: ['學生', b => r => `線上報名：${A_sn(b.studentId)} → ${A_cn(b.courseId)}（${(r && r.status) || ''}）`],
    'a.signupSave': ['學生', b => { const g = get('SELECT * FROM signups WHERE id=?', b.id) || {}; return `${b.approve ? '同意' : '婉拒'}報名：${A_sn(g.student_id)} → ${A_cn(g.course_id)}`; }],
    // 課程與課表
    'a.courseSave': ['課表', b => { const o = b.id ? get('SELECT * FROM courses WHERE id=?', b.id) : null; return `${o ? '修改' : '新增'}課程：${str(b.name, 60) || (o || {}).name}｜${nt(b.start)}–${nt(b.end)}｜${str(b.teacher, 40) || '未指定老師'}${o && b.status && b.status !== o.status ? `｜狀態 ${o.status} → ${b.status}` : ''}`; }],
    'a.courseDelete': ['課表', b => `刪除課程：${A_cn(b.id)}`],
    'a.courseStudents': ['課表', b => { if (!Array.isArray(b.studentIds)) return null; const old = all('SELECT student_id id FROM enrollments WHERE course_id=?', b.courseId).map(r => r.id), add = b.studentIds.filter(x => !old.includes(x)), del = old.filter(x => !b.studentIds.includes(x)); return `修改課程名單：${A_cn(b.courseId)}${add.length ? '｜加入 ' + A_names(add) : ''}${del.length ? '｜移出 ' + A_names(del) : ''}${!add.length && !del.length ? '｜沒有變更' : ''}`; }],
    'a.sessionSave': ['課表', b => { const o = b.id ? sessRow(b.id) : null, lbl = o ? A_sl(b.id) : `${nd(b.date).slice(5).replace('-', '/')} ${nt(b.start)} ${b.newCourse ? str(b.newCourse.name, 60) : A_cn(b.courseId)}`;
      return r => ({ 加課: '加課', 停課: '停課', 復課: '恢復上課', 調課: '調課／代課', 備註: '修改備註' }[r.kind] || '修改場次') + `：${lbl}` + (r.kind === '調課' && o ? `｜${o.date.slice(5).replace('-', '/')} ${o.start}–${o.end} → ${nd(b.date).slice(5).replace('-', '/')} ${nt(b.start)}–${nt(b.end)}${str(b.teacher, 40) ? '｜老師 ' + str(b.teacher, 40) : ''}${str(b.room, 40) ? '｜教室 ' + str(b.room, 40) : ''}` : '') + (r.kind === '停課' && b.note ? '｜原因：' + str(b.note, 60) : '') + (r.postponed ? '｜順延至 ' + r.postponed : '') + (r.notified ? `｜已通知 ${r.notified} 位家長` : ''); }],
    'a.sessionNote': ['課表', b => `老師備註：${A_sl(b.id)}｜${str(b.note, 80) || '（清除）'}`],
    'a.sessionDelete': ['課表', b => `刪除這堂課：${A_sl(b.id)}`],
    'a.dayOff': ['課表', b => r => `整天停課：${nd(b.date)}｜${(r && (r.stopped ?? r.count)) ?? ''} 堂${b.postpone ? '（順延）' : ''}${b.reason ? '｜' + str(b.reason, 60) : ''}`],
    'a.teacherSave': ['課表', b => { const o = b.id ? get('SELECT * FROM teachers WHERE id=?', b.id) : null; return `${o ? '修改' : '新增'}老師：${o && o.name !== str(b.name, 40) ? o.name + ' → ' : ''}${str(b.name, 40)}${o && b.status && b.status !== o.status ? `｜狀態 ${o.status} → ${b.status}` : ''}`; }],
    'a.teacherDelete': ['課表', b => `刪除老師：${(get('SELECT name FROM teachers WHERE id=?', b.id) || {}).name || ''}`],
    // 影片
    'a.videoSave': ['影片', b => `${b.id ? '修改' : '新增'}影片：${str(b.title, 80)}${b.status ? '｜' + b.status : ''}`],
    'a.videoDelete': ['影片', b => `刪除影片：${(get('SELECT title FROM videos WHERE id=?', b.id) || {}).title || ''}`],
    // 租借
    rentBook: ['租借', b => r => `線上預約教室：${A_rm(b.roomId)} ${nd(b.date).slice(5).replace('-', '/')} ${nt(b.start)}–${nt(b.end)}（${str(b.name, 40)}）｜${(r && r.status) || ''}`],
    rentCancel: ['租借', b => `預約人取消租借：${A_bk(b.id)}`],
    'a.bookingSave': ['租借', b => { const o = b.id ? get('SELECT * FROM bookings WHERE id=?', b.id) : null; return o ? `修改租借預約：${A_bk(b.id)}${b.status && b.status !== o.status ? `｜狀態 ${o.status} → ${b.status}` : ''}` : `手動預約教室：${A_rm(b.roomId)} ${nd(b.date).slice(5).replace('-', '/')} ${nt(b.start)}–${nt(b.end)}（${str(b.name, 40)}）`; }],
    'a.roomSave': ['租借', b => `${b.id ? '修改' : '新增'}教室：${str(b.name, 40)}`], 'a.roomDelete': ['租借', b => `刪除教室：${A_rm(b.id)}`],
    'a.ruleSave': ['租借', b => `${b.id ? '修改' : '新增'}開放規則：${A_rm(b.roomId)}`], 'a.ruleDelete': ['租借', () => '刪除開放規則'],
    'a.roomHours': ['租借', b => `調整單日開放時段：${A_rm(b.roomId)} ${nd(b.date) || ''}`],
    'a.rentBlockSave': ['租借', b => `保留時段：${nd(b.date) || ''} ${nt(b.start) || ''}–${nt(b.end) || ''}`], 'a.rentBlockDelete': ['租借', () => '刪除保留時段'],
    'a.rentTagSave': ['租借', b => `${b.id ? '修改' : '新增'}標籤：${str(b.name, 20)}`], 'a.rentTagDelete': ['租借', () => '刪除標籤'],
    // 設定
    'a.settingSave': ['設定', b => { const o = get('SELECT value FROM settings WHERE key=?', b.key) || {}; return `修改設定：${b.key}｜${o.value ?? ''} → ${b.value}`; }],
    'a.adminSave': ['設定', b => { const o = get('SELECT * FROM admins WHERE user_id=?', b.userId); return `${o ? '修改' : '新增'}後台人員：${str(b.name, 40) || (o || {}).name || ''}｜${b.role === 'owner' ? '管理員' : '老師'}｜${b.active === false || b.active === 0 ? '停用' : '啟用'}`; }],
    'a.claim': ['設定', () => '用安裝碼取得管理員'], 'a.apply': ['設定', () => '申請開通後台'],
    'a.export': ['設定', b => `匯出資料：${b.table}`],
    'a.resetData': ['設定', () => r => `清除測試資料：${(r.groups || []).join('、')}｜共 ${r.removed} 筆｜備份 ${r.backup || '（無）'}`],
    'a.menuTheme': ['選單', b => `選單配色：${b.theme}`], 'a.menuPageSave': ['選單', b => `${b.id ? '修改' : '新增'}選單頁：${str(b.name, 20)}`], 'a.menuPageDelete': ['選單', () => '刪除選單頁'], 'a.menuPageMove': ['選單', () => '調整選單頁順序'],
    'a.replySave': ['選單', b => `${b.id ? '修改' : '新增'}回覆內容：${str(b.name, 30)}`], 'a.replyDelete': ['選單', () => '刪除回覆內容'],
    'a.menuPublish': ['選單', () => r => `發布圖文選單到 LINE：${(r && r.pages) || ''} 頁`], 'a.menuUnpublish': ['選單', () => '停用系統圖文選單']
  };
  const auditPre = (b) => { const d = AUDIT[b.action]; if (!d) return null; try { return { cat: d[0], text: d[1](b) }; } catch (e) { return { cat: d[0], text: b.action }; } };
  const auditPost = (pre, b, user, data) => { if (!pre || pre.text === null) return; let t = pre.text; try { if (typeof t === 'function') t = t(data || {}); } catch (e) { t = b.action; }
    if (!t) return; const adm = user.admin || adminOf(user.userId);
    run('INSERT INTO audit(time,user_id,name,role,action,cat,summary) VALUES(?,?,?,?,?,?,?)', now(), user.userId, (adm && adm.name) || user.name || '', b.action.startsWith('a.') ? (adm && adm.role === 'owner' ? '管理員' : '老師') : '家長／客人', b.action, pre.cat, String(t).slice(0, 500)); };

  /* ============================== API ============================== */
  const API = {
    /* ---------- 家長端 ---------- */
    init(b, user) {
      return { studio: cfg('教室名稱', '舞蹈教室'), userId: user.userId, name: user.name, isAdmin: !!adminOf(user.userId), students: kidsOf(user.userId).map(studentBrief), lowAt: cfgNum('低堂數門檻', 2), botId: (get("SELECT value FROM meta WHERE key='bot_basic_id'") || {}).value || '' };
    },
    bind(b, user) {
      const code = str(b.code, 10);
      if (!code) throw new Error('請輸入綁定碼');
      const t = Date.now(), tries = (bindFails.get(user.userId) || []).filter(x => t - x < 10 * 60e3);
      if (tries.length >= 5) throw new Error('綁定碼輸入錯誤太多次，請 10 分鐘後再試，或向教室確認綁定碼');
      const stu = get("SELECT * FROM students WHERE bind_code=? AND status<>'停用'", code);
      if (!stu) { tries.push(t); bindFails.set(user.userId, tries); throw new Error('綁定碼不正確，請向教室確認' + (tries.length >= 3 ? `（再錯 ${5 - tries.length} 次將暫停 10 分鐘）` : '')); }
      bindFails.delete(user.userId);
      const add = x => Number(run('INSERT OR IGNORE INTO bindings(user_id,line_name,student_id,relation,created_at) VALUES(?,?,?,?,?)', user.userId, user.name, x.id, str(b.relation, 20), now()).changes);
      const fresh = add(stu), also = siblingsOf(stu.id).filter(add).map(x => x.name); // 同家庭的家人一起綁定
      linkFamily(kidsOf(user.userId).map(x => x.id)); // 同一位家長綁定的孩子，自動視為同一家庭
      return { id: stu.id, name: stu.name, already: !fresh && !also.length, also };
    },
    card(b, user) {
      assertOwns(user, b.studentId);
      const cards = all('SELECT c.* FROM cards c JOIN card_students cs ON cs.card_id=c.id WHERE cs.student_id=? ORDER BY c.bought DESC, c.id DESC', b.studentId).map(c => ({
        id: c.id, plan: c.plan_name, total: c.total, remain: c.remain, buy: c.bought, expire: c.expire, status: c.status, scope: scopeText(c.courses), scoped: !!c.courses,
        shared: all('SELECT s.name FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=? AND cs.student_id<>?', c.id, b.studentId).map(r => r.name), usage: cardUsage(c.id) }));
      const topups = all('SELECT time,plan_name plan,lessons,amount FROM topups WHERE student_id=? ORDER BY time DESC LIMIT 10', b.studentId);
      return { remain: totalRemain(b.studentId), cards, topups, guests: guestsOf(b.studentId, 20) };
    },
    attendance(b, user) {
      assertOwns(user, b.studentId);
      const list = all("SELECT a.status,a.deduct,a.method,a.time,s.date,s.start,COALESCE(c.name,s.course_id) course FROM attendance a JOIN sessions s ON s.id=a.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE a.student_id=? AND a.status<>'取消' ORDER BY s.date DESC, s.start DESC LIMIT 60", b.studentId);
      const count = { '出席': 0, '請假': 0, '缺席': 0 };
      list.forEach(r => { if (count[r.status] !== undefined) count[r.status]++; });
      return { list, count, guests: guestsOf(b.studentId, 60) };
    },
    schedule(b, user) {
      assertOwns(user, b.studentId);
      const mine = all('SELECT course_id FROM enrollments WHERE student_id=?', b.studentId).map(r => r.course_id);
      const mk = all('SELECT session_id id FROM makeups WHERE student_id=?', b.studentId).map(r => r.id);
      const pending = all("SELECT course_id FROM signups WHERE student_id=? AND status='待審核'", b.studentId).map(r => r.course_id);
      const t = today(), end = addDays(t, cfgNum('課表顯示天數', 28)), cutoff = cfgNum('請假截止小時', 2) * 3600e3, open = cfgOn('開放線上報名');
      const live = new Set(all("SELECT id FROM courses WHERE status='啟用'").map(r => r.id));
      const view = s => { // mine＝孩子有排入（或補課）；其他課只供瀏覽與報名
        const i = sessionInfo(s), rec = activeRecord(s.id, b.studentId);
        i.my = rec ? rec.status : '';
        i.makeup = mk.includes(s.id);
        i.mine = mine.includes(s.course_id) || i.makeup || !!rec;
        i.canLeave = i.mine && !i.my && i.status === '正常' && toDate(i.date, i.start).getTime() - Date.now() > cutoff;
        delete i.capacity; delete i.manual; delete i.rawTeacher; delete i.rawRoom; delete i.deduct;
        if (!i.mine) i.note = ''; // 老師備註只給這堂課的家長看
        return i;
      };
      const visible = s => mine.includes(s.course_id) || mk.includes(s.id) || live.has(s.course_id);
      const upcoming = all('SELECT * FROM sessions WHERE date>=? AND date<=? ORDER BY date,start', t, end).filter(visible).map(view);
      const wd = '日一二三四五六';
      const vids = {}; videosFor(b.studentId).forEach(v => { if (v.courseId) vids[v.courseId] = (vids[v.courseId] || 0) + 1; });
      const info = {}, addInfo = id => { if (info[id]) return info[id]; const c = get('SELECT * FROM courses WHERE id=?', id); if (!c) return null;
        const count = get("SELECT COUNT(*) n FROM enrollments e JOIN students st ON st.id=e.student_id WHERE e.course_id=? AND st.status='在學'", id).n;
        const next = get("SELECT date,start FROM sessions WHERE course_id=? AND status='正常' AND date>=? ORDER BY date,start", id, t);
        const tr = c.teacher ? get('SELECT avatar,photo FROM teachers WHERE name=?', c.teacher) : null;
        return (info[id] = { id, name: c.name, intro: c.intro || '', teacher: c.teacher, teacherAvatar: tr ? tr.avatar || tr.photo || '' : '', room: c.room, day: courseDays(c).map(d => wd[d]).join('、'), start: c.start, end: c.end, from: c.date_from || '', to: c.date_to || '', oneoff: c.weekdays === '', color: c.color, videos: vids[id] || 0,
          enrolled: mine.includes(id), pending: pending.includes(id), capacity: c.capacity || 0, count, full: c.capacity > 0 && count >= c.capacity, next: next ? next.date + ' ' + next.start : '',
          canSignup: open && c.status === '啟用' && !mine.includes(id) && !pending.includes(id) && !(c.capacity > 0 && count >= c.capacity) && !!next && !(c.date_to && c.date_to < t) }); };
      // 教室全部課程：固定課程（未結束）＋還沒上的單次課程
      const courses = all("SELECT * FROM courses WHERE status='啟用' ORDER BY weekdays='' , start").filter(c => !(c.date_to && c.date_to < t)).map(c => addInfo(c.id)).filter(Boolean);
      const out = { upcoming, courses, enrolledOnly: mine.length > 0, today: t, info, signupOpen: open, review: cfgOn('報名需審核'),
        teachers: Object.fromEntries(all("SELECT * FROM teachers WHERE status='啟用'").map(teacherOut).filter(x => x.photo || x.title || x.intro || x.works.length || x.images.length).map(x => [x.name, { name: x.name, avatar: x.avatar, photo: x.photo, title: x.title, intro: x.intro, works: x.works, images: x.images }])) };
      upcoming.forEach(u => addInfo(u.courseId));
      if (b.month !== undefined) { // 月曆：整個月（含過去）的課
        out.month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : t.slice(0, 7);
        out.monthSessions = all('SELECT * FROM sessions WHERE substr(date,1,7)=? ORDER BY date,start', out.month).filter(visible).map(view);
        out.monthSessions.forEach(u => addInfo(u.courseId));
      }
      return out;
    },
    /** 家長線上報名：需審核時先建立申請並通知管理員，否則直接加入名單 */
    signup(b, user) {
      assertOwns(user, b.studentId);
      if (!cfgOn('開放線上報名')) throw new Error('目前沒有開放線上報名，請直接聯絡教室');
      const c = get("SELECT * FROM courses WHERE id=? AND status='啟用'", b.courseId), stu = student(b.studentId);
      if (!c) throw new Error('找不到這門課');
      if (get('SELECT 1 x FROM enrollments WHERE student_id=? AND course_id=?', stu.id, c.id)) throw new Error(stu.name + ' 已經在這門課的名單上');
      if (get("SELECT 1 x FROM signups WHERE student_id=? AND course_id=? AND status='待審核'", stu.id, c.id)) throw new Error('已經送出報名，請等教室確認');
      const count = get("SELECT COUNT(*) n FROM enrollments e JOIN students st ON st.id=e.student_id WHERE e.course_id=? AND st.status='在學'", c.id).n;
      if (c.capacity > 0 && count >= c.capacity) throw new Error('這門課已額滿，請按「諮詢」聯絡教室');
      const review = cfgOn('報名需審核'), id = uid('G');
      run('INSERT INTO signups(id,student_id,course_id,status,time,by_user,by_name) VALUES(?,?,?,?,?,?,?)', id, stu.id, c.id, review ? '待審核' : '已加入', now(), user.userId, user.name);
      if (!review) { run('INSERT INTO enrollments VALUES(?,?,?)', stu.id, c.id, today()); cardsFollow(stu.id, c.id); }
      const when = c.weekdays === '' ? (c.date_from || '').slice(5).replace('-', '/') + ' ' + c.start : '每週' + courseDays(c).map(d => '日一二三四五六'[d]).join('、') + ' ' + c.start + '–' + c.end;
      if (cfgOn('報名推播')) pushMsg(all("SELECT user_id FROM admins WHERE active=1 AND role='owner'").map(r => r.user_id), flexMsg('📝 線上報名｜' + stu.name + ' → ' + c.name, [flexBubble({ color: C.INFO, title: review ? '報名申請' : '新報名', name: stu.name,
        rows: [['課程', c.name], ['時間', when], ['申請人', user.name], ['剩餘堂數', totalRemain(stu.id) + ' 堂']], note: review ? '請到後台「總覽 → 報名申請」同意或婉拒。' : '已自動加入這門課的學生名單。', noteColor: C.SUB })]));
      return { status: review ? '待審核' : '已加入' };
    },
    leave(b, user) {
      assertOwns(user, b.studentId);
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到這堂課');
      if (sess.status !== '正常') throw new Error('這堂課已' + sess.status + '，無法請假');
      if (toDate(sess.date, sess.start).getTime() - Date.now() <= cfgNum('請假截止小時', 2) * 3600e3) throw new Error('已超過線上請假時間（上課前 ' + cfgNum('請假截止小時', 2) + ' 小時），請直接聯絡教室');
      if (activeRecord(b.sessionId, b.studentId)) throw new Error('這堂課已有紀錄，無法重複請假');
      if (!get('SELECT 1 x FROM enrollments WHERE student_id=? AND course_id=?', b.studentId, sess.course_id) && !get('SELECT 1 x FROM makeups WHERE student_id=? AND session_id=?', b.studentId, sess.id)) throw new Error('這位學生沒有排這堂課');
      const reason = str(b.reason);
      run('INSERT INTO leaves(id,student_id,session_id,reason,applied_at,by_name,by_user,status) VALUES(?,?,?,?,?,?,?,?)', uid('L'), b.studentId, b.sessionId, reason, now(), user.name, user.userId, '已登記');
      recordAttendance(sess, b.studentId, '請假', '線上請假', user.name || '家長', false);
      notifyLeave(sessionInfo(sess), b.studentId, reason, user.name || '家長');
      return { status: '已登記' };
    },
    /* ----- 教室租借（不需要綁定學生，加好友登入即可） ----- */
    rentInfo(b, user) {
      const days = cfgNum('租借可預約天數', 30);
      return { open: cfgOn('開放教室租借'), review: cfgOn('租借需確認'), rules: cfg('租借須知', ''), today: today(), lastDay: addDays(today(), days), advance: cfgNum('租借提前小時', 12),
        rooms: all("SELECT * FROM rooms WHERE status='開放' ORDER BY sort,id").map(r => ({ id: r.id, name: r.name, capacity: r.capacity, price: r.price, unit: r.unit, intro: r.intro, days: [...new Set(roomRules(r.id).filter(x => !x.to || x.to >= today()).flatMap(x => x.weekdays))],
          dates: [...Array(days + 1)].map((_, i) => addDays(today(), i)).filter(x => dayRanges(r, x).length) })),
        mine: all("SELECT * FROM bookings WHERE user_id=? AND date>=? ORDER BY date,start", user.userId, addDays(today(), -30)).map(bookingView), lastName: (get("SELECT name,phone FROM bookings WHERE user_id=? ORDER BY created_at DESC", user.userId) || {}) };
    },
    rentSlots(b) {
      const room = get("SELECT * FROM rooms WHERE id=? AND status='開放'", b.roomId), date = nd(b.date);
      if (!room || !date) throw new Error('找不到教室');
      if (date < today() || date > addDays(today(), cfgNum('租借可預約天數', 30))) return { slots: [], out: true };
      return { slots: roomSlots(room, date), unit: room.unit, price: room.price };
    },
    rentBook(b, user) {
      if (!cfgOn('開放教室租借')) throw new Error('目前沒有開放線上租借，請直接聯絡教室');
      const room = get("SELECT * FROM rooms WHERE id=? AND status='開放'", b.roomId), date = nd(b.date), start = nt(b.start), end = nt(b.end);
      if (!room || !date || !start || !end || end <= start) throw new Error('請選擇教室、日期與時段');
      if (date < today() || date > addDays(today(), cfgNum('租借可預約天數', 30))) throw new Error('這一天不開放預約');
      const name = str(b.name, 40), phone = str(b.phone, 30);
      if (!name || !/^[0-9+\-() ]{6,}$/.test(phone)) throw new Error('請填寫姓名與聯絡電話');
      const want = roomSlots(room, date).filter(k => k.start >= start && k.end <= end);
      if (!want.length || want[0].start !== start || want[want.length - 1].end !== end || want.some((k, i) => i && k.start !== want[i - 1].end)) throw new Error('請選擇開放時段內的連續時間');
      if (want.some(k => !k.free)) throw new Error('這個時段剛剛被預約走了，請重新選擇');
      if (get("SELECT COUNT(*) n FROM bookings WHERE user_id=? AND status='待確認'", user.userId).n >= 5) throw new Error('您有太多待確認的預約，請等教室確認後再預約');
      const review = cfgOn('租借需確認'), id = uid('B'), amount = Math.round(room.price * (tm(end) - tm(start)) / 60);
      run('INSERT INTO bookings(id,room_id,date,start,end,user_id,line_name,name,phone,purpose,people,status,amount,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, room.id, date, start, end, user.userId, user.name, name, phone, str(b.purpose, 200), Math.max(0, Math.floor(Number(b.people)) || 0), review ? '待確認' : '已確認', amount, now());
      const bk = get('SELECT * FROM bookings WHERE id=?', id);
      if (cfgOn('租借推播')) pushMsg(all("SELECT user_id FROM admins WHERE active=1 AND role='owner'").map(r => r.user_id), flexMsg('🏠 教室租借' + (review ? '申請' : '') + '｜' + room.name + ' ' + whenOf(bk), [flexBubble({ color: C.INFO, title: review ? '教室租借申請' : '新的教室預約', name: room.name,
        rows: [['時間', whenOf(bk)], ['預約人', name + '（' + phone + '）'], ['人數', bk.people ? bk.people + ' 人' : ''], ['用途', bk.purpose], ['費用', amount ? amount + ' 元' : '']], note: review ? '請到後台「租借」確認或婉拒。' : '已自動成立。', noteColor: C.SUB })]));
      if (!review) notifyRenter(bk, '預約成功', C.OK, cfg('租借須知', ''));
      return { id, status: bk.status, amount };
    },
    rentCancel(b, user) {
      const bk = get("SELECT * FROM bookings WHERE id=? AND user_id=?", b.id, user.userId);
      if (!bk || !['待確認', '已確認'].includes(bk.status)) throw new Error('這筆預約無法取消');
      if (toDate(bk.date, bk.start).getTime() < Date.now()) throw new Error('已經過了使用時間');
      run("UPDATE bookings SET status='已取消', decided_at=?, decided_by=? WHERE id=?", now(), '預約人取消', bk.id);
      if (cfgOn('租借推播')) pushMsg(all("SELECT user_id FROM admins WHERE active=1 AND role='owner'").map(r => r.user_id), flexMsg('🏠 租借取消｜' + bookingView(bk).room + ' ' + whenOf(bk), [flexBubble({ color: C.SUB, title: '預約人取消租借', name: bookingView(bk).room, rows: [['時間', whenOf(bk)], ['預約人', bk.name + '（' + bk.phone + '）']] })]));
      return { ok: true };
    },
    leaves(b, user) {
      assertOwns(user, b.studentId);
      return all('SELECT l.reason,l.status,l.applied_at applied,s.date,s.start,COALESCE(c.name,s.course_id) course FROM leaves l JOIN sessions s ON s.id=l.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE l.student_id=? ORDER BY l.applied_at DESC LIMIT 30', b.studentId);
    },
    videos(b, user) {
      assertOwns(user, b.studentId);
      return videosFor(b.studentId);
    },
    checkinInfo(b) { const s = sessRow(b.sessionId); if (!s) throw new Error('找不到這堂課'); return sessionInfo(s); },
    checkin(b, user) {
      assertOwns(user, b.studentId);
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到這堂課');
      if (b.qr !== qrToken(b.sessionId, 0) && b.qr !== qrToken(b.sessionId, -1)) throw new Error('QR Code 已過期，請重新掃描教室的報到 QR Code');
      if (sess.status !== '正常') throw new Error('這堂課已' + sess.status);
      const start = toDate(sess.date, sess.start).getTime(), n = Date.now();
      if (n < start - cfgNum('報到開放分鐘前', 30) * 60000) throw new Error('尚未開放報到（上課前 ' + cfgNum('報到開放分鐘前', 30) + ' 分鐘開放）');
      if (n > start + cfgNum('報到截止分鐘後', 30) * 60000) throw new Error('已超過線上報到時間，請洽櫃檯');
      if (cfgOn('僅限選課學生報到') && !get('SELECT 1 x FROM enrollments WHERE student_id=? AND course_id=?', b.studentId, sess.course_id) && !get('SELECT 1 x FROM makeups WHERE student_id=? AND session_id=?', b.studentId, sess.id)) throw new Error('這位學生未報名此課程，請洽櫃檯');
      const info = sessionInfo(sess), old = activeRecord(b.sessionId, b.studentId);
      if (old && old.status === '出席') return { dup: true, remain: totalRemain(b.studentId, info.courseId), info };
      if (!cfgOn('無堂數可線上報到') && !pickCard(b.studentId, info.deduct, info.courseId)) throw new Error(totalRemain(b.studentId, info.courseId) > 0 ? '上課卡堂數不足（這堂課要扣 ' + info.deduct + ' 堂），請洽櫃檯' : totalRemain(b.studentId) > 0 ? '目前的上課卡不適用「' + info.course + '」，請洽櫃檯' : '上課卡堂數不足，請先至櫃檯儲值');
      return { ...recordAttendance(sess, b.studentId, '出席', 'LINE線上', user.name || '家長'), info };
    },

    /* ---------- 後台：共用 ---------- */
    'a.meta'(b, user) {
      return { studio: cfg('教室名稱', '舞蹈教室'), role: user.admin.role, name: user.admin.name || user.name, today: today(), liffId: env.LIFF_ID || '',
        plans: all('SELECT * FROM plans WHERE active=1 ORDER BY sort,id'), courses: all("SELECT * FROM courses ORDER BY status DESC, start, id"), colors: COLORS,
        rooms: all('SELECT name FROM rooms ORDER BY sort,id').map(r => r.name), teachers: all("SELECT t.*, (SELECT COUNT(*) FROM courses c WHERE c.teacher=t.name AND c.status='啟用') courses FROM teachers t ORDER BY (t.status='啟用') DESC, t.sort, t.name").map(t => ({ ...teacherOut(t), courses: t.courses })), teacherColors: TEACHER_COLORS };
    },
    'a.overview'(b, user) {
      const own = !user || !user.admin || user.admin.role === 'owner'; // 老師看不到帳務（收入、上課卡到期）
      const d = nd(b.date) || today(), low = cfgNum('低堂數門檻', 2);
      const stus = all("SELECT * FROM students WHERE status='在學'");
      const lowAll = stus.map(s => { const t = tightest(s.id); return { id: s.id, name: s.name, remain: t.remain, course: t.course }; }).filter(s => s.remain <= low).sort((a, c) => a.remain - c.remain), lowList = lowAll.slice(0, 12);
      const t0 = today(), m0 = t0.slice(0, 7) + '-01', pm = addDays(m0, -1).slice(0, 7) + '-01', wk = API['a.week']({ start: t0, days: 7 });
      const soon = addDays(today(), 14);
      return {
        date: d, sessions: API['a.week']({ start: d, days: 1 }).sessions,
        stats: { students: stus.length, weekSessions: get("SELECT COUNT(*) n FROM sessions WHERE date>=? AND date<=? AND status<>'停課'", today(), addDays(today(), 6)).n,
          unbound: get("SELECT COUNT(*) n FROM students s WHERE s.status='在學' AND NOT EXISTS(SELECT 1 FROM bindings b WHERE b.student_id=s.id)").n,
          monthIncome: own ? get('SELECT COALESCE(SUM(amount),0) n FROM topups WHERE time>=?', today().slice(0, 7) + '-01').n : null },
        signups: get("SELECT COUNT(*) n FROM signups WHERE status='待審核'").n, rentPending: get("SELECT COUNT(*) n FROM bookings WHERE status='待確認'").n,
        low: lowList, lowCount: lowAll.length,
        tomorrow: wk.sessions.filter(x => x.date === addDays(t0, 1)), weekDone: get("SELECT COUNT(*) n FROM sessions WHERE date>=? AND date<=? AND status='已結算'", addDays(t0, -6), t0).n,
        unmarked: API['a.week']({ start: addDays(t0, -14), days: 15 }).sessions.filter(x => x.unmarked).map(x => ({ sessionId: x.sessionId, date: x.date, start: x.start, course: x.course, teacher: x.teacher })),
        rentals: wk.rentals || [], pendingAdmins: get('SELECT COUNT(*) n FROM admins WHERE active=0').n,
        lastMonthIncome: own ? get('SELECT COALESCE(SUM(amount),0) n FROM topups WHERE time>=? AND time<?', pm, m0).n : null,
        monthAttend: get("SELECT COUNT(*) n FROM attendance a JOIN sessions s ON s.id=a.session_id WHERE a.status='出席' AND s.date>=?", m0).n,
        expiring: !own ? [] : all("SELECT c.id,c.plan_name plan,c.remain,c.expire,(SELECT GROUP_CONCAT(s.name,'、') FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=c.id) names FROM cards c WHERE c.status='啟用' AND c.remain>0 AND c.expire<>'' AND c.expire>=? AND c.expire<=? ORDER BY c.expire LIMIT 12", today(), soon),
        leaves: all('SELECT st.name student,l.reason,s.date,s.start,COALESCE(c.name,s.course_id) course FROM leaves l JOIN sessions s ON s.id=l.session_id JOIN students st ON st.id=l.student_id LEFT JOIN courses c ON c.id=s.course_id WHERE s.date>=? AND l.status<>? ORDER BY s.date,s.start LIMIT 12', today(), '取消')
      };
    },
    'a.week'(b) {
      const terms = {}, termOf = id => terms[id] ??= !!(get('SELECT date_to FROM courses WHERE id=?', id) || {}).date_to;
      const start = nd(b.start) || today(), end = addDays(start, Math.min(62, Math.max(1, Number(b.days) || 7)) - 1);
      const sessions = all('SELECT * FROM sessions WHERE date>=? AND date<=? ORDER BY date,start', start, end).map(s => {
        const i = sessionInfo(s);
        const cnt = Object.fromEntries(all("SELECT status, COUNT(*) n FROM attendance WHERE session_id=? AND status<>'取消' GROUP BY status", s.id).map(r => [r.status, r.n]));
        i.present = cnt['出席'] || 0; i.leave = cnt['請假'] || 0; i.absent = cnt['缺席'] || 0;
        i.enrolled = get("SELECT COUNT(*) n FROM enrollments e JOIN students st ON st.id=e.student_id WHERE e.course_id=? AND st.status='在學'", s.course_id).n;
        i.past = s.date < today() || (s.date === today() && s.end <= now().slice(11, 16));
        i.unmarked = i.past && i.status === '正常' && i.enrolled > 0 && !(i.present + i.leave + i.absent);
        if (termOf(s.course_id)) { // 有結束日期的課程：這是整期的第幾堂
          i.total = get("SELECT COUNT(*) n FROM sessions WHERE course_id=? AND status<>'停課'", s.course_id).n;
          i.seq = s.status === '停課' ? 0 : get("SELECT COUNT(*) n FROM sessions WHERE course_id=? AND status<>'停課' AND (date<? OR (date=? AND start<=?))", s.course_id, s.date, s.date, s.start).n;
        }
        return i;
      });
      const rentals = all("SELECT b.id,b.date,b.start,b.end,b.name,b.status,r.name room FROM bookings b JOIN rooms r ON r.id=b.room_id WHERE b.date>=? AND b.date<=? AND b.status IN ('待確認','已確認') ORDER BY b.date,b.start", start, end);
      return { start, end, sessions, rentals };
    },
    'a.roster'(b) {
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到場次');
      const ids = all("SELECT e.student_id id FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.course_id=? AND s.status<>'停用' ORDER BY s.name", sess.course_id).map(r => r.id);
      const fixedN = ids.length;
      const mk = all('SELECT student_id id FROM makeups WHERE session_id=?', b.sessionId).map(r => r.id);
      mk.forEach(id => { if (!ids.includes(id)) ids.push(id); });
      const lastRec = {}; all('SELECT student_id id,status,note FROM attendance WHERE session_id=? ORDER BY time, rowid', b.sessionId).forEach(r => { lastRec[r.id] = r; });
      // 點過名的人都留在名單上（取消點名只是退回堂數，不會讓人消失）；按「從這堂移除」的才拿掉
      Object.values(lastRec).forEach(r => { if ((r.status !== '取消' || !/移出這堂$/.test(r.note || '')) && !ids.includes(r.id)) ids.push(r.id); });
      const list = ids.map(id => { const s = student(id), r = activeRecord(b.sessionId, id), m = get('SELECT s.date,s.start FROM makeups m JOIN sessions s ON s.id=m.session_id WHERE m.student_id=? AND m.from_session_id=?', id, b.sessionId);
        const fit = validCards(id, sess.course_id), used = r && r.card_id ? get('SELECT * FROM cards WHERE id=?', r.card_id) : null;
        return s && { id, name: s.name, status: r ? r.status : '', method: r ? r.method : '', note: r ? r.note : '', remain: fit.reduce((n, c) => n + c.remain, 0), other: totalRemain(id) - fit.reduce((n, c) => n + c.remain, 0),
          deduct: r ? r.deduct : 0, cardId: r ? r.card_id : '', card: used ? cardLabel(used) : '', cards: fit.map(c => ({ id: c.id, label: cardLabel(c), remain: c.remain })), oc: validCards(id).filter(c => !fit.some(f => f.id === c.id)).map(c => ({ id: c.id, label: cardLabel(c), remain: c.remain })), makeup: mk.includes(id), fixed: fixedN > ids.indexOf(id), makeupAt: m ? m.date.slice(5).replace('-', '/') + ' ' + m.start : '' }; }).filter(Boolean);
      const inf = sessionInfo(sess);
      const guests = all("SELECT * FROM guests WHERE session_id=? AND status='有效' ORDER BY time, rowid", sess.id).map(g => ({ id: g.id, studentId: g.student_id, name: (student(g.student_id) || {}).name || g.student_id, people: g.people, deduct: g.deduct, cardId: g.card_id, card: A_card(g.card_id), note: g.note, operator: g.operator, time: g.time }));
      return { info: inf, list, guests, rules: { deduct: inf.deduct, leave: cfgOn('請假扣堂'), absent: cfgOn('缺席扣堂') } };
    },
    'a.mark'(b, user) {
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到場次');
      if (!student(b.studentId)) throw new Error('找不到學生');
      if (!['出席', '請假', '缺席', '取消'].includes(b.status)) throw new Error('狀態不正確');
      const r = recordAttendance(sess, b.studentId, b.status, '後台', user.admin.name || user.name, true, str(b.cardId, 40), !!b.anyCard && user.admin.role === 'owner');
      if (b.remove && b.status === '取消') { // 從這堂移除（臨時加入的學生）：留下註記，點名單就不再列出
        const last = get('SELECT id,note FROM attendance WHERE session_id=? AND student_id=? ORDER BY time DESC, rowid DESC LIMIT 1', sess.id, b.studentId);
        if (last) run('UPDATE attendance SET note=? WHERE id=?', (last.note ? last.note + '；' : '') + '移出這堂', last.id);
      }
      return r;
    },
    /** 朋友代扣：這位學生有哪些卡可以扣 */
    'a.guestInfo'(b, user) {
      const sess = sessRow(b.sessionId);
      if (!sess || !student(b.studentId)) throw new Error('找不到學生或場次');
      const out = c => ({ id: c.id, label: cardLabel(c), remain: c.remain }), fit = validCards(b.studentId, sess.course_id);
      return { cards: fit.map(out), other: user.admin.role === 'owner' ? validCards(b.studentId).filter(c => !fit.some(f => f.id === c.id)).map(out) : [], otherRemain: totalRemain(b.studentId) - fit.reduce((n, c) => n + c.remain, 0) };
    },
    /** 新增或修改朋友代扣：學員帶朋友來上課，扣學員自己的卡。備註家長看得到 */
    'a.guestSave'(b, user) {
      const by = user.admin.name || user.name, old = b.id ? get("SELECT * FROM guests WHERE id=? AND status='有效'", b.id) : null;
      if (b.id && !old) throw new Error('找不到這筆代扣，可能已經取消了');
      const sess = sessRow(old ? old.session_id : b.sessionId), stu = student(old ? old.student_id : b.studentId);
      if (!sess) throw new Error('找不到場次');
      if (!stu) throw new Error('請選擇要扣誰的堂數');
      if (sess.status === '停課') throw new Error('這堂課已停課');
      const people = Number(b.people ?? (old ? old.people : 1));
      if (!Number.isInteger(people) || people < 1 || people > 20) throw new Error('朋友人數請填 1 到 20');
      const info = sessionInfo(sess), note = str(b.note ?? (old ? old.note : ''), 200), any = !!b.anyCard && user.admin.role === 'owner', want = str(b.cardId, 40);
      if (!old && stu.status === '停用') throw new Error('這位學生已停用');
      let id = old ? old.id : uid('G'), deduct = old ? old.deduct : 0, cardId = old ? old.card_id : '';
      if (old && old.card_id && (!want || want === old.card_id)) { // 沒換卡：只在原本那張卡上補差額，卡片過期或用完也能減少人數，不會改扣到別張
        if (people !== old.people) {
          deduct = people * info.deduct;
          const diff = deduct - old.deduct;
          if (diff > 0) {
            const c = validCards(stu.id).find(k => k.id === old.card_id);
            if (!c || c.remain < diff) throw new Error(c ? '原本那張卡只剩 ' + c.remain + ' 堂，不夠再扣 ' + diff + ' 堂，請改選其他卡' : '原本那張卡已用完或不能使用，請改選其他卡');
            guestCharge(stu.id, diff, sess.course_id, old.card_id, true);
          } else guestRefund({ card_id: old.card_id, deduct: -diff });
        }
      } else if (!old || want || people !== old.people) { // 新增、換卡，或原本沒有扣到卡：退回舊的、重新扣
        if (old) guestRefund(old);
        deduct = people * info.deduct;
        cardId = guestCharge(stu.id, deduct, sess.course_id, want, any, user.admin.role === 'owner', info.deduct);
      }
      if (old) run('UPDATE guests SET people=?, deduct=?, card_id=?, note=? WHERE id=?', people, deduct, cardId, note, id);
      else run('INSERT INTO guests(id,session_id,student_id,people,deduct,card_id,note,operator,time) VALUES(?,?,?,?,?,?,?,?,?)', id, sess.id, stu.id, people, deduct, cardId, note, by, now());
      const remain = shownRemain(stu.id, info.courseId, cardId), card = get('SELECT * FROM cards WHERE id=?', cardId), to = b.notify ? parentsOf(stu.id) : [];
      if (to.length) pushMsg(to, flexMsg('🤝 朋友代扣｜' + stu.name + ' 扣 ' + deduct + ' 堂，剩餘 ' + remain + ' 堂', [flexBubble({ color: C.INFO, title: old ? '朋友代扣（已更新）' : '朋友代扣', name: stu.name,
        rows: [['課程', info.course], ['時間', whenOf(info)], ['朋友', people + ' 人'], ['扣堂', (card ? cardLabel(card) + ' ' : '') + '扣 ' + deduct + ' 堂']], big: { label: '剩餘堂數', value: remain, unit: '堂' }, note: note ? '備註：' + note : '', noteColor: C.INK, btn: ['查看上課卡', 'card'] })]));
      return { id, people, deduct, cardId, note, remain, notified: to.length };
    },
    'a.guestDelete'(b, user) {
      const g = get("SELECT * FROM guests WHERE id=? AND status='有效'", b.id);
      if (!g) throw new Error('找不到這筆代扣，可能已經取消了');
      guestCancel(g, user.admin.name || user.name);
      return { refunded: g.deduct };
    },
    /** 這筆出席改扣另一張卡（退回原本那張、改扣指定的那張） */
    'a.attCard'(b, user) {
      const sess = sessRow(b.sessionId), r = sess && activeRecord(sess.id, b.studentId);
      if (!r) throw new Error('找不到這筆出席紀錄');
      const info = sessionInfo(sess), need = shouldDeduct(r.status) ? info.deduct : 0;
      if (!need) throw new Error('這筆紀錄不需要扣堂');
      if (r.card_id === b.cardId) return { ok: true };
      const card = (b.anyCard ? validCards(b.studentId) : validCards(b.studentId, info.courseId)).find(c => c.id === b.cardId);
      if (!card) throw new Error(b.anyCard ? '這張卡已經不能使用' : '這張卡不適用這門課，或已經不能使用');
      if (card.remain < need) throw new Error('這張卡的堂數不夠');
      if (r.deduct > 0 && r.card_id) run("UPDATE cards SET remain=remain+?, status=CASE WHEN status='用完' THEN '啟用' ELSE status END WHERE id=?", r.deduct, r.card_id);
      const left = card.remain - need; run('UPDATE cards SET remain=?, status=? WHERE id=?', left, left <= 0 ? '用完' : '啟用', card.id);
      run('UPDATE attendance SET deduct=?, card_id=?, note=? WHERE id=?', need, card.id, (r.deduct > 0 ? '改扣 ' : '補扣 ') + cardLabel(card) + '（' + (user.admin.name || user.name) + '）', r.id);
      if (!(r.deduct > 0)) notifyAttendance(info, b.studentId, r.status, need, shownRemain(b.studentId, info.courseId, card.id), card.id); // 原本沒扣到、沒發通知：補扣後才通知家長
      return { ok: true, card: cardLabel(card) };
    },
    /** 全部出席：名單上還沒點名的學生（含補課）一次記為出席 */
    'a.markAll'(b, user) {
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到場次');
      if (sess.status === '停課') throw new Error('這堂課已停課');
      const ids = API['a.roster']({ sessionId: sess.id }).list.filter(x => !x.status).map(x => x.id);
      ids.forEach(id => recordAttendance(sess, id, '出席', '後台', user.admin.name || user.name));
      return { marked: ids.length };
    },
    /** 多選學生一次報到；管理員可順便把他們加入這門課的固定名單 */
    'a.markMany'(b, user) {
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到場次');
      if (sess.status === '停課') throw new Error('這堂課已停課');
      const ids = [...new Set((b.studentIds || []).filter(student))];
      if (!ids.length) throw new Error('請至少選一位學生');
      let noCard = 0, added = 0;
      if (b.addToRoster && user.admin.role === 'owner') ids.forEach(id => { if (!get('SELECT 1 x FROM enrollments WHERE student_id=? AND course_id=?', id, sess.course_id)) { run('INSERT INTO enrollments VALUES(?,?,?)', id, sess.course_id, today()); cardsFollow(id, sess.course_id); added++; } }); // 先加入名單（上課卡跟著適用），再記出席才扣得到
      ids.forEach(id => { const r = recordAttendance(sess, id, '出席', '後台', user.admin.name || user.name); if (!r.dup && !r.deduct) noCard++; });
      return { marked: ids.length, noCard, added };
    },
    /** 課程的固定學生名單（點名單、家長課表與請假都依這份名單） */
    'a.courseStudents'(b) {
      if (!get('SELECT 1 x FROM courses WHERE id=?', b.courseId)) throw new Error('找不到課程');
      if (!Array.isArray(b.studentIds)) return { ids: all("SELECT e.student_id id FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.course_id=? AND s.status<>'停用'", b.courseId).map(r => r.id) };
      const want = [...new Set(b.studentIds.filter(student))], old = all('SELECT student_id id FROM enrollments WHERE course_id=?', b.courseId).map(r => r.id);
      let unlinked = 0; old.filter(id => !want.includes(id)).forEach(id => { run('DELETE FROM enrollments WHERE course_id=? AND student_id=?', b.courseId, id); unlinked += cardsUnfollow(id, b.courseId).removed; });
      let linked = 0; want.filter(id => !old.includes(id)).forEach(id => { run('INSERT INTO enrollments VALUES(?,?,?)', id, b.courseId, today()); linked += cardsFollow(id, b.courseId); });
      return { ids: want, added: want.filter(id => !old.includes(id)).length, removed: old.filter(id => !want.includes(id)).length, cardsLinked: linked, cardsUnlinked: unlinked };
    },
    'a.rent'(b) {
      const from = nd(b.from) || addDays(today(), -30);
      return { today: today(), tags: rentTags(), rooms: all('SELECT * FROM rooms ORDER BY sort,id').map(r => { const win = cfgNum('租借可預約天數', 30);
          const rules = roomRules(r.id);
          return { ...r, rules, window: win, openDays: [...Array(win + 1)].filter((_, i) => dayRanges(r, addDays(today(), i), rules).length).length,
            custom: all('SELECT date,ranges FROM room_dates WHERE room_id=? AND date>=? ORDER BY date', r.id, today()).map(x => { let g = []; try { g = JSON.parse(x.ranges) || []; } catch { /* 壞資料當作不開放 */ } return { date: x.date, ranges: g }; }) }; }),
        blocks: all('SELECT * FROM rent_blocks WHERE date>=? ORDER BY date,start', today()),
        bookings: all('SELECT * FROM bookings WHERE date>=? ORDER BY date,start LIMIT 800', from).map(k => { const room = get('SELECT * FROM rooms WHERE id=?', k.room_id);
          const hit = room && k.date >= today() && ['待確認', '已確認'].includes(k.status) ? roomBusy(room, k.date, k.id).filter(x => x[0] < tm(k.end) && x[1] > tm(k.start)) : [];
          return { ...bookingView(k), lineName: k.line_name, online: !!k.user_id, tags: k.tags ? k.tags.split(',') : [], note: k.note, byAdmin: k.by_admin, decidedBy: k.decided_by,
            conflict: hit.map(x => `${mt(x[0])}–${mt(Math.min(x[1], 1439))} ${x[2]}${x[3] ? '（' + x[3] + '）' : ''}`).join('、') }; }),
        pending: get("SELECT COUNT(*) n FROM bookings WHERE status='待確認'").n };
    },
    'a.rentSlots'(b) {
      const room = get('SELECT * FROM rooms WHERE id=?', b.roomId), date = nd(b.date);
      if (!room || !date) throw new Error('找不到教室');
      return { slots: roomSlots(room, date), busy: roomBusy(room, date, str(b.exceptId, 40)).map(k => ({ start: mt(k[0]), end: mt(Math.min(k[1], 1439)), why: k[2], who: k[3] })).sort((x, y) => x.start < y.start ? -1 : 1) };
    },
    'a.roomSave'(b) {
      const name = str(b.name, 40);
      if (!name) throw new Error('請輸入教室名稱');
      const open = {};
      Object.entries(b.open || {}).forEach(([d, list]) => { const ok = cleanRanges(list); if (+d >= 0 && +d <= 6 && ok.length) open[+d] = ok; });
      const unit = [30, 60].includes(Number(b.unit)) ? Number(b.unit) : 60;
      const v = [name, Math.max(0, Math.floor(Number(b.capacity)) || 0), Math.max(0, Math.floor(Number(b.price)) || 0), unit, str(b.intro, 1000), '{}', b.status === '關閉' ? '關閉' : '開放'];
      const id = b.id || nextId('rooms', 'R', 2);
      if (b.id) { const old = get('SELECT * FROM rooms WHERE id=?', id); if (!old) throw new Error('找不到教室');
        if (old.name !== name && get('SELECT 1 x FROM rooms WHERE name=? AND id<>?', name, id)) throw new Error('已經有同名的教室');
        run('UPDATE rooms SET name=?,capacity=?,price=?,unit=?,intro=?,open=?,status=? WHERE id=?', ...v, id);
        if (old.name !== name) { run('UPDATE courses SET room=? WHERE room=?', name, old.name); run('UPDATE sessions SET room=? WHERE room=?', name, old.name); } } // 教室改名：課程與課表一起改，維持同步
      else run('INSERT INTO rooms(name,capacity,price,unit,intro,open,status,id,sort) VALUES(?,?,?,?,?,?,?,?,?)', ...v, id, get('SELECT COUNT(*) n FROM rooms').n);
      if (b.open !== undefined) { // 一次給定每週時段（匯入用）：取代沒有期間的規則
        run("DELETE FROM room_rules WHERE room_id=? AND date_from='' AND date_to=''", id);
        Object.entries(open).forEach(([w, list]) => run('INSERT INTO room_rules(id,room_id,weekdays,ranges,created_at) VALUES(?,?,?,?,?)', uid('U'), id, String(w), JSON.stringify(list), now()));
      }
      return { id };
    },
    /** 月曆：這間教室某個月每天的開放時段、適用的規則、預約數與課程數 */
    'a.roomCal'(b) {
      const room = get('SELECT * FROM rooms WHERE id=?', b.roomId);
      if (!room) throw new Error('找不到教室');
      const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : today().slice(0, 7), days = [], rules = roomRules(room.id);
      const ov = new Set(all('SELECT date FROM room_dates WHERE room_id=? AND substr(date,1,7)=?', room.id, month).map(r => r.date));
      for (let d = month + '-01'; d.slice(0, 7) === month; d = addDays(d, 1)) {
        const busy = roomBusy(room, d);
        days.push({ date: d, ranges: dayRanges(room, d, rules), custom: ov.has(d), rules: ruleHits(rules, d).map(r => r.id), booked: busy.filter(k => /預約/.test(k[2])).length, classes: busy.filter(k => k[2] === '上課').length, closed: busy.some(k => k[0] === 0 && k[1] === 1440),
          busy: busy.map(k => ({ start: mt(k[0]), end: k[1] >= 1440 ? '24:00' : mt(k[1]), why: k[2], who: k[3] })).sort((x, y) => x.start < y.start ? -1 : 1) });
      }
      return { month, today: today(), room: { id: room.id, name: room.name, unit: room.unit }, rules, days };
    },
    /** 開放規則：哪幾個星期、哪段期間（可不設期限）、開放哪些時間。多條規則的時段會加在一起 */
    'a.ruleSave'(b) {
      const room = get('SELECT * FROM rooms WHERE id=?', b.roomId);
      if (!room) throw new Error('找不到教室');
      const ranges = cleanRanges(b.ranges), wds = [...new Set((b.weekdays || []).map(Number).filter(n => n >= 0 && n <= 6))].sort().join(''), from = nd(b.from), to = nd(b.to);
      if (!ranges.length) throw new Error('請至少選一個開放的時間');
      if (!wds) throw new Error('請至少選一個星期');
      if (from && to && to < from) throw new Error('結束日期不能早於開始日期');
      if (b.id) { if (!get('SELECT 1 x FROM room_rules WHERE id=? AND room_id=?', b.id, room.id)) throw new Error('找不到這條規則'); run('UPDATE room_rules SET date_from=?,date_to=?,weekdays=?,ranges=? WHERE id=?', from, to, wds, JSON.stringify(ranges), b.id); }
      else run('INSERT INTO room_rules(id,room_id,date_from,date_to,weekdays,ranges,created_at) VALUES(?,?,?,?,?,?,?)', uid('U'), room.id, from, to, wds, JSON.stringify(ranges), now());
      // 規則涵蓋的時間裡，未來 60 天有哪些課（這些時段會自動保留給課程，不會開放租借）
      const t0 = today(), last = addDays(t0, 60), hits = [];
      all("SELECT * FROM sessions WHERE date>=? AND date<=? AND status<>'停課' ORDER BY date,start", from && from > t0 ? from : t0, to && to < last ? to : last).forEach(x => { const i = sessionInfo(x);
        if ((!i.room || i.room === room.name) && wds.includes(String(weekday(x.date))) && ranges.some(g => tm(g[0]) < tm(i.end) && tm(g[1]) > tm(i.start))) hits.push(`${x.date.slice(5).replace('-', '/')} ${i.start}–${i.end} ${i.course}`); });
      return { ok: true, classes: hits.length, sample: hits.slice(0, 5) };
    },
    'a.ruleDelete'(b) { run('DELETE FROM room_rules WHERE id=?', b.id); return { ok: true }; },
    /** 單日調整：scope=date 只改這一天（ranges 空＝這天不開放）；reset 取消單日調整、回到規則 */
    'a.roomHours'(b) {
      const room = get('SELECT * FROM rooms WHERE id=?', b.roomId), date = nd(b.date);
      if (!room || !date) throw new Error('找不到教室或日期');
      if (b.scope === 'reset') run('DELETE FROM room_dates WHERE room_id=? AND date=?', room.id, date);
      else run('INSERT INTO room_dates(room_id,date,ranges) VALUES(?,?,?) ON CONFLICT(room_id,date) DO UPDATE SET ranges=excluded.ranges', room.id, date, JSON.stringify(cleanRanges(b.ranges)));
      return { ranges: dayRanges(room, date) };
    },
    'a.roomDelete'(b) {
      if (get("SELECT 1 x FROM bookings WHERE room_id=? AND status IN ('待確認','已確認') AND date>=?", b.id, today())) throw new Error('這間教室還有未完成的預約，請先處理或改成「關閉」');
      run('DELETE FROM rooms WHERE id=?', b.id); run('DELETE FROM rent_blocks WHERE room_id=?', b.id); run('DELETE FROM room_dates WHERE room_id=?', b.id); run('DELETE FROM room_rules WHERE room_id=?', b.id);
      return { deleted: true };
    },
    'a.rentBlockSave'(b) {
      const date = nd(b.date), start = nt(b.start), end = nt(b.end);
      if (!date) throw new Error('請選擇日期');
      if ((start || end) && !(start && end && end > start)) throw new Error('時間不正確（整天不開放請兩格都留白）');
      const id = uid('K');
      run('INSERT INTO rent_blocks(id,room_id,date,start,end,note) VALUES(?,?,?,?,?,?)', id, str(b.roomId, 20), date, start, end, str(b.note, 60));
      return { id };
    },
    'a.rentBlockDelete'(b) { run('DELETE FROM rent_blocks WHERE id=?', b.id); return { ok: true }; },
    'a.rentTagSave'(b) {
      const name = str(b.name, 12);
      if (!name) throw new Error('請輸入標籤名稱');
      const color = COLORS.includes(b.color) ? b.color : COLORS[0];
      if (b.id) run('UPDATE rent_tags SET name=?, color=? WHERE id=?', name, color, b.id);
      else run('INSERT INTO rent_tags(id,name,color,sort) VALUES(?,?,?,?)', uid('T'), name, color, get('SELECT COUNT(*) n FROM rent_tags').n);
      return { ok: true };
    },
    'a.rentTagDelete'(b) {
      all("SELECT id,tags FROM bookings WHERE tags LIKE ?", '%' + b.id + '%').forEach(k => run('UPDATE bookings SET tags=? WHERE id=?', k.tags.split(',').filter(t => t !== b.id).join(','), k.id));
      run('DELETE FROM rent_tags WHERE id=?', b.id); return { ok: true };
    },
    /** 管理員新增／修改預約：可直接幫人保留、確認、婉拒、取消、貼標籤 */
    'a.bookingSave'(b, user) {
      const old = b.id ? get('SELECT * FROM bookings WHERE id=?', b.id) : null;
      if (b.id && !old) throw new Error('找不到這筆預約');
      const pick = (k, d) => b[k] !== undefined ? b[k] : d;
      const roomId = pick('roomId', old && old.room_id), date = nd(pick('date', old && old.date)), start = nt(pick('start', old && old.start)), end = nt(pick('end', old && old.end));
      const room = get('SELECT * FROM rooms WHERE id=?', roomId);
      if (!room || !date || !start || !end || end <= start) throw new Error('請選擇教室、日期與時間');
      const status = ['待確認', '已確認', '已婉拒', '已取消'].includes(b.status) ? b.status : old ? old.status : '已確認';
      const name = str(pick('name', old ? old.name : ''), 40);
      if (!name) throw new Error('請填寫預約人或用途名稱');
      if (['待確認', '已確認'].includes(status) && !b.force) { const hit = roomBusy(room, date, old ? old.id : '').filter(k => k[0] < tm(end) && k[1] > tm(start));
        if (hit.length) throw new Error('CONFLICT:' + hit.map(k => `${mt(k[0])}–${mt(Math.min(k[1], 1439))} ${k[2]}${k[3] ? '（' + k[3] + '）' : ''}`).join('\n')); }
      const valid = new Set(rentTags().map(t => t.id)), tags = Array.isArray(b.tags) ? b.tags.filter(t => valid.has(t)).join(',') : old ? old.tags : '';
      const amount = b.amount !== undefined && b.amount !== '' ? Math.max(0, Math.floor(Number(b.amount)) || 0) : old ? old.amount : Math.round(room.price * (tm(end) - tm(start)) / 60);
      const v = [room.id, date, start, end, name, str(pick('phone', old ? old.phone : ''), 30), str(pick('purpose', old ? old.purpose : ''), 200), Math.max(0, Math.floor(Number(pick('people', old ? old.people : 0))) || 0), status, amount, tags, str(pick('note', old ? old.note : ''), 300)];
      const id = old ? old.id : uid('B'), me = user.admin.name || user.name;
      if (old) run('UPDATE bookings SET room_id=?,date=?,start=?,end=?,name=?,phone=?,purpose=?,people=?,status=?,amount=?,tags=?,note=? WHERE id=?', ...v, id);
      else run('INSERT INTO bookings(room_id,date,start,end,name,phone,purpose,people,status,amount,tags,note,id,created_at,by_admin) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...v, id, now(), me);
      const cur = get('SELECT * FROM bookings WHERE id=?', id);
      let notified = 0;
      if (old && old.status !== status) { run('UPDATE bookings SET decided_at=?, decided_by=? WHERE id=?', now(), me, id);
        if (b.notify !== false) notified = status === '已確認' ? notifyRenter(cur, '預約已確認', C.OK, cfg('租借須知', '')) : status === '已婉拒' ? notifyRenter(cur, '預約未成立', C.SUB, str(b.reason) || '這個時段無法出借，歡迎改約其他時間。') : status === '已取消' ? notifyRenter(cur, '預約已取消', C.WARN, str(b.reason) || '如有疑問請直接留言給我們。') : 0; }
      else if (old && b.notify !== false && status === '已確認' && (old.date !== date || old.start !== start || old.end !== end || old.room_id !== room.id)) notified = notifyRenter(cur, '預約時間已更改', C.INFO, '原時間：' + whenOf(old));
      return { id, status, notified };
    },
    'a.signups'() {
      return all("SELECT g.id,g.time,g.by_name by,g.student_id sid,st.name student,g.course_id courseId,c.name course,c.capacity FROM signups g JOIN students st ON st.id=g.student_id JOIN courses c ON c.id=g.course_id WHERE g.status='待審核' ORDER BY g.time")
        .map(g => ({ ...g, remain: totalRemain(g.sid), count: get("SELECT COUNT(*) n FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.course_id=? AND s.status='在學'", g.courseId).n }));
    },
    'a.signupSave'(b, user) {
      const g = get("SELECT * FROM signups WHERE id=? AND status='待審核'", b.id);
      if (!g) throw new Error('這筆報名已經處理過了');
      const stu = student(g.student_id), c = get('SELECT * FROM courses WHERE id=?', g.course_id);
      run('UPDATE signups SET status=?, done_at=?, done_by=? WHERE id=?', b.approve ? '已加入' : '已婉拒', now(), user.admin.name || user.name, g.id);
      if (b.approve && stu && c) { run('INSERT OR IGNORE INTO enrollments VALUES(?,?,?)', stu.id, c.id, today()); cardsFollow(stu.id, c.id); }
      if (stu && c && cfgOn('報名推播')) pushMsg(parentsOf(stu.id), flexMsg((b.approve ? '✅ 報名成功｜' : '報名結果｜') + stu.name + ' ' + c.name, [flexBubble({ color: b.approve ? C.OK : C.SUB, title: b.approve ? '報名成功' : '報名未成功', name: stu.name,
        rows: [['課程', c.name], ['老師', c.teacher]], note: b.approve ? '已加入課程名單，可在課表查看上課時間與請假。' : (str(b.reason) || '這次沒有辦法安排，詳情請按課表上的「諮詢」聯絡我們。'), noteColor: C.INK, btn: ['查看課表', 'schedule'] })]));
      return { ok: true };
    },
    'a.close'(b, user) {
      const sess = sessRow(b.sessionId);
      if (!sess) throw new Error('找不到場次');
      let n = 0;
      all("SELECT e.student_id id FROM enrollments e JOIN students s ON s.id=e.student_id WHERE e.course_id=? AND s.status='在學' AND (e.joined IS NULL OR e.joined='' OR e.joined<=?)", sess.course_id, sess.date).forEach(r => { // 加入這門課之前的場次不記缺席
        if (activeRecord(b.sessionId, r.id)) return;
        recordAttendance(sess, r.id, '缺席', '結算', user.admin.name || user.name); n++;
      });
      run("UPDATE sessions SET status='已結算' WHERE id=?", sess.id);
      return { absent: n };
    },
    'a.qr'(b) {
      if (!sessRow(b.sessionId)) throw new Error('找不到場次');
      return { url: liffUrl('checkin', '&sid=' + encodeURIComponent(b.sessionId) + '&t=' + qrToken(b.sessionId)), refresh: Math.max(10, Math.floor(cfgNum('QR更新秒數', 60) / 2)) };
    },
    'a.students'(b, user) {
      const own = !user || !user.admin || user.admin.role === 'owner';
      return all('SELECT * FROM students ORDER BY status, id').map(s => ({ id: s.id, name: s.name, birthday: s.birthday, phone: s.phone, code: own ? s.bind_code : '', status: s.status, note: s.note, remain: totalRemain(s.id), least: tightest(s.id).remain,
        bound: get('SELECT COUNT(*) n FROM bindings WHERE student_id=?', s.id).n, courses: all('SELECT course_id FROM enrollments WHERE student_id=?', s.id).map(r => r.course_id),
        family: siblingsOf(s.id).map(r => r.id), parents: all('SELECT line_name n, relation r FROM bindings WHERE student_id=?', s.id).map(r => (r.n || '家長') + (r.r ? '（' + r.r + '）' : '')),
        pa: all('SELECT b.line_name n, b.relation r, COALESCE(p.picture,\'\') pic FROM bindings b LEFT JOIN profiles p ON p.user_id=b.user_id WHERE b.student_id=?', s.id),
        famUnshared: totalRemain(s.id) > 0 ? 0 : famUnshared(s.id).reduce((n, c) => n + c.remain, 0), // 自己有卡可用就不提示（例如小孩共用一張、媽媽自己一張）
        shared: !!get("SELECT 1 x FROM card_students a JOIN card_students o ON o.card_id=a.card_id AND o.student_id<>a.student_id JOIN cards c ON c.id=a.card_id WHERE a.student_id=? AND c.status='啟用' AND c.remain>0", s.id) }));
    },
    /** 出席總表：某月（可再依課程、學生篩選）的明細、統計與每位學生出席率 */
    'a.attendance'(b) {
      const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : today().slice(0, 7);
      const cond = ["a.status<>'取消'", 'substr(s.date,1,7)=?'], args = [month];
      if (b.courseId) { cond.push('s.course_id=?'); args.push(str(b.courseId, 20)); }
      if (b.studentId) { cond.push('a.student_id=?'); args.push(str(b.studentId, 20)); }
      const rows = all(`SELECT a.id,a.student_id sid,st.name student,a.status,a.deduct,a.method,a.operator,a.note,s.id sessionId,s.date,s.start,s.course_id courseId,COALESCE(c.name,s.course_id) course FROM attendance a JOIN sessions s ON s.id=a.session_id LEFT JOIN students st ON st.id=a.student_id LEFT JOIN courses c ON c.id=s.course_id WHERE ${cond.join(' AND ')} ORDER BY s.date DESC, s.start DESC, st.name`, ...args);
      const count = list => { const o = { 出席: 0, 請假: 0, 缺席: 0, deduct: 0 }; list.forEach(r => { if (r.status in o) o[r.status]++; o.deduct += r.deduct || 0; }); const n = o.出席 + o.請假 + o.缺席; return { ...o, total: n, rate: n ? Math.round(o.出席 / n * 100) : null }; };
      const by = new Map();
      rows.forEach(r => { if (!by.has(r.sid)) by.set(r.sid, []); by.get(r.sid).push(r); });
      const gq = cond.slice(1).map(x => x.replace('a.student_id', 'g.student_id')).join(' AND ');
      const guests = all(`SELECT g.id,g.student_id sid,st.name student,g.people,g.deduct,g.note,g.operator,s.id sessionId,s.date,s.start,COALESCE(c.name,s.course_id) course FROM guests g JOIN sessions s ON s.id=g.session_id LEFT JOIN students st ON st.id=g.student_id LEFT JOIN courses c ON c.id=s.course_id WHERE g.status='有效' AND ${gq} ORDER BY s.date DESC, s.start DESC, g.time DESC`, ...args);
      return { month, total: count(rows), guests, truncated: rows.length > 600, rows: rows.slice(0, 600),
        students: [...by].map(([id, list]) => ({ id, name: list[0].student || id, ...count(list) })).sort((x, y) => (x.rate ?? 101) - (y.rate ?? 101) || y.total - x.total),
        months: [...new Set([today().slice(0, 7), ...all("SELECT DISTINCT substr(s.date,1,7) m FROM attendance a JOIN sessions s ON s.id=a.session_id WHERE a.status<>'取消' UNION SELECT DISTINCT substr(s.date,1,7) m FROM guests g JOIN sessions s ON s.id=g.session_id WHERE g.status='有效' ORDER BY m DESC LIMIT 36").map(r => r.m)])].sort().reverse() };
    },
    'a.leaves'() { // 家長線上請假＋老師在點名單標的請假
      return all("SELECT a.id,a.student_id sid,a.session_id sessionId,(SELECT s2.date||' '||s2.start FROM makeups m JOIN sessions s2 ON s2.id=m.session_id WHERE m.student_id=a.student_id AND m.from_session_id=a.session_id) makeup,st.name student,COALESCE(l.reason,'') reason,'已登記' status,COALESCE(l.applied_at,a.time) applied,COALESCE(l.by_name,a.operator,'') by,s.date,s.start,COALESCE(c.name,s.course_id) course FROM attendance a JOIN sessions s ON s.id=a.session_id JOIN students st ON st.id=a.student_id LEFT JOIN leaves l ON l.student_id=a.student_id AND l.session_id=a.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE a.status='請假' AND s.date>=? GROUP BY a.id ORDER BY s.date,s.start LIMIT 300", addDays(today(), -30));
    },

    /* ---------- 後台：僅管理員 ---------- */
    'a.student'(b) {
      const s = student(b.id);
      if (!s) throw new Error('找不到學生');
      return { info: { id: s.id, name: s.name, birthday: s.birthday, phone: s.phone, code: s.bind_code, status: s.status, note: s.note }, remain: totalRemain(s.id),
        courses: all('SELECT course_id FROM enrollments WHERE student_id=?', s.id).map(r => r.course_id),
        parents: all('SELECT user_id userId,line_name name,relation,created_at at FROM bindings WHERE student_id=?', s.id).map(p => ({ ...p, pic: picOf(p.userId), kids: all('SELECT st.name FROM bindings b JOIN students st ON st.id=b.student_id WHERE b.user_id=? AND b.student_id<>?', p.userId, s.id).map(r => r.name) })),
        cards: all('SELECT c.* FROM cards c JOIN card_students cs ON cs.card_id=c.id WHERE cs.student_id=? ORDER BY c.bought DESC, c.id DESC', s.id).map(c => ({ ...c, scope: scopeText(c.courses), students: all('SELECT s.id,s.name FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=?', c.id), usage: cardUsage(c.id) })),
        famGap: famGap(s.id),
        family: siblingsOf(s.id).map(x => ({ id: x.id, name: x.name, remain: totalRemain(x.id), bound: get('SELECT COUNT(*) n FROM bindings WHERE student_id=?', x.id).n })),
        topups: all('SELECT * FROM topups WHERE student_id=? ORDER BY time DESC LIMIT 20', s.id), guests: guestsOf(s.id, 20),
        attendance: all("SELECT a.status,a.deduct,a.method,a.time,s.date,s.start,COALESCE(c.name,s.course_id) course FROM attendance a JOIN sessions s ON s.id=a.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE a.student_id=? AND a.status<>'取消' ORDER BY s.date DESC, s.start DESC LIMIT 30", s.id) };
    },
    'a.studentSave'(b) {
      const name = str(b.name, 40);
      if (!name) throw new Error('請輸入姓名');
      let id = b.id;
      if (id) {
        if (!student(id)) throw new Error('找不到學生');
        run('UPDATE students SET name=?, birthday=?, phone=?, status=?, note=? WHERE id=?', name, nd(b.birthday), str(b.phone, 30), ['在學', '停用'].includes(b.status) ? b.status : '在學', str(b.note), id);
        if (b.regenCode) run('UPDATE students SET bind_code=? WHERE id=?', newBindCode(), id);
      } else {
        id = nextId('students', 'S', 4);
        run('INSERT INTO students(id,name,birthday,phone,bind_code,status,note,created_at) VALUES(?,?,?,?,?,?,?,?)', id, name, nd(b.birthday), str(b.phone, 30), newBindCode(), '在學', str(b.note), now());
      }
      const en = Array.isArray(b.courses) ? API['a.enroll']({ studentId: id, courseIds: b.courses }) : {};
      if (b.familyWith && student(b.familyWith)) linkFamily([id, b.familyWith]);
      return { id, code: student(id).bind_code, cardsLinked: en.cardsLinked || 0, cardsUnlinked: en.cardsUnlinked || 0 };
    },
    /** 批次新增：b.rows = [{name, birthday, phone}] */
    'a.studentImport'(b) {
      const out = (b.rows || []).filter(r => str(r.name)).slice(0, 500).map(r => API['a.studentSave']({ name: r.name, birthday: r.birthday, phone: r.phone, courses: b.courseId ? [b.courseId] : undefined }));
      return { added: out.length };
    },
    'a.enroll'(b) {
      if (!student(b.studentId)) throw new Error('找不到學生');
      const ids = (b.courseIds || []).filter(id => get('SELECT 1 x FROM courses WHERE id=?', id));
      const old = all('SELECT course_id id FROM enrollments WHERE student_id=?', b.studentId).map(r => r.id);
      run('DELETE FROM enrollments WHERE student_id=? AND course_id NOT IN (' + (ids.map(() => '?').join(',') || "''") + ')', b.studentId, ...ids); // 保留原本的加入日期
      let unlinked = 0; old.filter(id => !ids.includes(id)).forEach(id => { unlinked += cardsUnfollow(b.studentId, id).removed; });
      let linked = 0; ids.filter(id => !old.includes(id)).forEach(id => { run('INSERT INTO enrollments VALUES(?,?,?)', b.studentId, id, today()); linked += cardsFollow(b.studentId, id); });
      return { courses: ids, cardsLinked: linked, cardsUnlinked: unlinked };
    },
    /** 單張卡：加入／移除一位共用的學生 */
    'a.cardShare'(b) {
      const c = get('SELECT * FROM cards WHERE id=?', b.cardId), st = student(b.studentId);
      if (!c || !st) throw new Error('找不到上課卡或學生');
      if (b.on) { run('INSERT OR IGNORE INTO card_students VALUES(?,?)', c.id, st.id); }
      else { if (get('SELECT COUNT(*) n FROM card_students WHERE card_id=?', c.id).n <= 1) throw new Error('至少要有一位學生使用這張卡'); run('DELETE FROM card_students WHERE card_id=? AND student_id=?', c.id, st.id); }
      return { students: all('SELECT s.id,s.name FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=?', c.id) };
    },
    /** 一鍵把全家人手上還能用的上課卡，設成每位家人都共用 */
    'a.familyShare'(b) {
      const me = student(b.studentId);
      if (!me) throw new Error('找不到學生');
      const ids = [me.id, ...siblingsOf(me.id).map(x => x.id)];
      if (ids.length < 2) throw new Error('還沒有設定家人');
      const cards = new Set(ids.flatMap(id => famUnshared(id).map(c => c.id)));
      cards.forEach(cid => ids.forEach(id => run('INSERT OR IGNORE INTO card_students VALUES(?,?)', cid, id)));
      return { cards: cards.size };
    },
    /** 設定家人：memberIds 為同一家庭的其他學生（空陣列＝移出家庭） */
    'a.familySave'(b) {
      const me = student(b.studentId);
      if (!me) throw new Error('找不到學生');
      const want = [...new Set((b.memberIds || []).filter(id => id !== me.id && student(id)))];
      const old = me.family ? all('SELECT id FROM students WHERE family=? AND id<>?', me.family, me.id).map(r => r.id) : [];
      if (!want.length) run("UPDATE students SET family='' WHERE id=?", me.id); // 只把自己移出，其他家人維持
      else { old.filter(id => !want.includes(id)).forEach(id => run("UPDATE students SET family='' WHERE id=?", id)); linkFamily([me.id, ...want]); }
      const left = me.family ? all('SELECT id FROM students WHERE family=?', me.family) : [];
      if (left.length === 1) run("UPDATE students SET family='' WHERE id=?", left[0].id);
      let bound = 0; // 已綁定其中一位的家長，其他家人一起補綁
      if (b.syncParents && want.length) { const ids = [me.id, ...want];
        all(`SELECT DISTINCT user_id,line_name,relation FROM bindings WHERE student_id IN (${ids.map(() => '?').join(',')})`, ...ids).forEach(p => ids.forEach(id => { bound += Number(run('INSERT OR IGNORE INTO bindings(user_id,line_name,student_id,relation,created_at) VALUES(?,?,?,?,?)', p.user_id, p.line_name, id, p.relation, now()).changes); })); }
      return { family: siblingsOf(me.id).map(x => x.id), bound };
    },
    'a.unbind'(b) { return { removed: Number(run('DELETE FROM bindings WHERE user_id=? AND student_id=?', b.userId, b.studentId).changes) }; },
    'a.topup'(b, user) {
      const stu = student(b.studentId);
      if (!stu) throw new Error('找不到學生');
      const plan = get('SELECT * FROM plans WHERE id=?', b.planId);
      if (!plan) throw new Error('找不到方案');
      const lessons = Number(b.lessons) > 0 ? Math.floor(Number(b.lessons)) : plan.lessons;
      const price = b.price !== undefined && b.price !== '' ? Math.floor(Number(b.price)) || 0 : plan.price;
      const owners = [b.studentId];
      (b.shareIds || []).forEach(id => { if (owners.includes(id)) return; if (!student(id)) throw new Error('找不到共用學生：' + id); owners.push(id); });
      const t = today(), expire = nd(b.expire) || (plan.valid_days > 0 ? addDays(t, plan.valid_days) : ''), cardId = uid('K');
      const courses = b.courses !== undefined ? cleanCourses(b.courses) : (plan.courses || '');
      run('INSERT INTO cards(id,plan_name,total,remain,bought,expire,status,courses) VALUES(?,?,?,?,?,?,?,?)', cardId, plan.name, lessons, lessons, t, expire, '啟用', courses);
      owners.forEach(id => run('INSERT INTO card_students VALUES(?,?)', cardId, id));
      run('INSERT INTO topups(id,time,student_id,plan_name,lessons,amount,pay,operator,card_id,note) VALUES(?,?,?,?,?,?,?,?,?,?)', uid('T'), now(), b.studentId, plan.name, lessons, price, str(b.pay, 20) || '現金', user.admin.name || user.name, cardId, str(b.note));
      const remain = totalRemain(b.studentId);
      if (cfgOn('儲值推播')) {
        const who = owners.map(id => student(id).name).join('、');
        pushMsg(owners.flatMap(parentsOf), flexMsg('🎫 儲值成功｜' + who + ' 目前剩餘 ' + remain + ' 堂', [flexBubble({
          color: C.OK, title: '儲值成功', name: who + (owners.length > 1 ? '（共用）' : ''), rows: [['方案', plan.name], ['堂數', lessons + ' 堂'], ...(courses ? [['適用課程', scopeText(courses)]] : []), ['金額', price + ' 元'], ['到期日', expire]],
          big: { label: '目前剩餘', value: remain, unit: '堂' }, btn: ['查看上課卡', 'card'] })]));
      }
      return { remain, expire, shared: owners.length - 1 };
    },
    'a.cardSave'(b) {
      const c = get('SELECT * FROM cards WHERE id=?', b.id);
      if (!c) throw new Error('找不到上課卡');
      const remain = Math.max(0, Math.floor(Number(b.remain)));
      if (isNaN(remain)) throw new Error('堂數不正確');
      const status = ['啟用', '停用'].includes(b.status) ? b.status : (remain <= 0 ? '用完' : '啟用');
      run('UPDATE cards SET remain=?, expire=?, status=? WHERE id=?', remain, nd(b.expire), status, b.id);
      if (b.courses !== undefined) run('UPDATE cards SET courses=? WHERE id=?', cleanCourses(b.courses), b.id);
      if (Array.isArray(b.studentIds) && b.studentIds.length) {
        const ids = b.studentIds.filter(student);
        if (!ids.length) throw new Error('至少要有一位學生');
        run('DELETE FROM card_students WHERE card_id=?', b.id);
        ids.forEach(id => run('INSERT OR IGNORE INTO card_students VALUES(?,?)', b.id, id));
      }
      return { ok: true };
    },
    'a.courseSave'(b) {
      ensureTeacher(b.teacher);
      const name = str(b.name, 60), start = nt(b.start), end = nt(b.end);
      if (!name) throw new Error('請輸入課程名稱');
      if (!start || !end || end <= start) throw new Error('上課時間不正確');
      const weekdays = [...new Set((b.weekdays || []).map(Number).filter(n => n >= 0 && n <= 6))].sort().join('');
      const oneoff = b.id && (get('SELECT weekdays w FROM courses WHERE id=?', b.id) || {}).w === '';
      if (!weekdays && !oneoff) throw new Error('請至少選一天上課日');
      const id = b.id || nextId('courses', 'C', 2);
      const vals = [name, str(b.teacher, 40), weekdays, start, end, str(b.room, 40), Math.max(1, Math.floor(Number(b.deduct)) || 1), Math.max(0, Math.floor(Number(b.capacity)) || 0), COLORS.includes(b.color) ? b.color : COLORS[0], b.status === '停用' ? '停用' : '啟用'];
      if (b.id) { if (!get('SELECT 1 x FROM courses WHERE id=?', id)) throw new Error('找不到課程'); run('UPDATE courses SET name=?,teacher=?,weekdays=?,start=?,end=?,room=?,deduct=?,capacity=?,color=?,status=? WHERE id=?', ...vals, id); }
      else run('INSERT INTO courses(name,teacher,weekdays,start,end,room,deduct,capacity,color,status,id) VALUES(?,?,?,?,?,?,?,?,?,?,?)', ...vals, id);
      if (b.dateFrom !== undefined || b.dateTo !== undefined) {
        const df = nd(b.dateFrom), dt = nd(b.dateTo);
        if (df && dt && dt < df) throw new Error('結束日期不能早於開始日期');
        if (dt && dt > addDays(df || today(), 731)) throw new Error('開課期間最長兩年');
        if (df && df < addDays(today(), -731)) throw new Error('開課日期最多往前兩年');
        run('UPDATE courses SET date_from=?, date_to=? WHERE id=?', df, dt, id);
      }
      if (b.intro !== undefined) run('UPDATE courses SET intro=? WHERE id=?', str(b.intro, 2000), id);
      const c = get('SELECT * FROM courses WHERE id=?', id);
      syncCourseSessions(c);
      const added = generateSessions();
      let copied = 0;
      if (!b.id && b.copyStudentsFrom) all("SELECT e.student_id sid FROM enrollments e JOIN students st ON st.id=e.student_id WHERE e.course_id=? AND st.status='在學'", str(b.copyStudentsFrom, 20)).forEach(r => { run('INSERT INTO enrollments VALUES(?,?,?)', r.sid, id, today()); cardsFollow(r.sid, id); copied++; });
      if (c.status === '啟用' && !b.force) { const cf = all("SELECT * FROM sessions WHERE course_id=? AND date>=? AND status<>'停課' ORDER BY date LIMIT 400", id, today()).flatMap(conflictsOf); if (cf.length) throw conflictError(cf); }
      return { id, added, copied, upcoming: get("SELECT COUNT(*) n FROM sessions WHERE course_id=? AND date>=? AND status<>'停課'", id, today()).n,
        past: get("SELECT COUNT(*) n FROM sessions WHERE course_id=? AND date<? AND status<>'停課'", id, today()).n };
    },
    /** 單一場次：新增加課（manual）、調整時間／代課老師／教室、停課或恢復 */
    /** 刪除課程：沒有任何出席紀錄才能刪（有紀錄請改「停開」） */
    'a.courseDelete'(b) {
      if (!get('SELECT 1 x FROM courses WHERE id=?', b.id)) throw new Error('找不到課程');
      if (get("SELECT 1 x FROM attendance a JOIN sessions s ON s.id=a.session_id WHERE s.course_id=? AND a.status IN ('出席','缺席')", b.id) || get("SELECT 1 x FROM guests g JOIN sessions s ON s.id=g.session_id WHERE s.course_id=? AND g.status='有效'", b.id)) throw new Error('這門課已有出席紀錄，不能刪除，請改成「停開」');
      all('SELECT * FROM sessions WHERE course_id=?', b.id).forEach(x => { refundSession(x, '系統（刪除課程退回）'); run('DELETE FROM attendance WHERE session_id=?', x.id); run('DELETE FROM guests WHERE session_id=?', x.id); run('DELETE FROM leaves WHERE session_id=?', x.id); run('DELETE FROM makeups WHERE session_id=? OR from_session_id=?', x.id, x.id); });
      const n = Number(run('DELETE FROM sessions WHERE course_id=?', b.id).changes);
      run('DELETE FROM enrollments WHERE course_id=?', b.id); run('DELETE FROM session_skips WHERE id LIKE ?', b.id + '-%'); run('DELETE FROM courses WHERE id=?', b.id);
      return { deleted: true, sessions: n };
    },
    'a.sessionSave'(b) {
      ensureTeacher(b.teacher); if (b.newCourse) ensureTeacher(b.newCourse.teacher);
      const date = nd(b.date), start = nt(b.start), end = nt(b.end);
      if (!date || !start || !end || end <= start) throw new Error('日期或時間不正確');
      const status = ['正常', '停課', '已結算'].includes(b.status) ? b.status : '正常';
      const old = b.id ? sessRow(b.id) : null;
      let id = b.id;
      if (b.id) {
        if (!old) throw new Error('找不到場次');
        run('UPDATE sessions SET date=?,start=?,end=?,teacher=?,room=?,status=?,note=?,manual=1 WHERE id=?', date, start, end, str(b.teacher, 40), str(b.room, 40), status, str(b.note), b.id);
      } else {
        if (b.newCourse) { // 單次課程：只在這一天上，不會每週重複
          const name = str(b.newCourse.name, 60);
          if (!name) throw new Error('請輸入課程名稱');
          b.courseId = nextId('courses', 'C', 2);
          run("INSERT INTO courses(id,name,teacher,weekdays,start,end,room,deduct,capacity,color,status,date_from,date_to) VALUES(?,?,?,'',?,?,?,?,0,?,'啟用',?,?)", b.courseId, name, str(b.newCourse.teacher, 40), start, end, str(b.newCourse.room, 40),
            Math.max(0, Math.floor(Number(b.newCourse.deduct ?? 1)) || 0) || 1, COLORS.includes(b.newCourse.color) ? b.newCourse.color : COLORS[0], date, date);
          (b.newCourse.studentIds || []).filter(student).forEach(sid => { run('INSERT INTO enrollments VALUES(?,?,?)', sid, b.courseId, today()); cardsFollow(sid, b.courseId); });
          b.teacher = ''; b.room = '';
        }
        if (!get('SELECT 1 x FROM courses WHERE id=?', b.courseId)) throw new Error('請選擇課程');
        id = uid('X');
        run('INSERT INTO sessions(id,course_id,date,start,end,teacher,room,status,note,manual) VALUES(?,?,?,?,?,?,?,?,?,1)', id, b.courseId, date, start, end, str(b.teacher, 40), str(b.room, 40), status, str(b.note));
      }
      const cur = sessRow(id);
      if (status !== '停課' && !b.force) { const cf = conflictsOf(cur); if (cf.length) throw conflictError(cf); }
      const stopped = status === '停課' && (!old || old.status !== '停課');
      if (stopped) refundSession(cur, '系統（停課退回）');
      const postponed = stopped && b.postpone ? extendTerm(cur.course_id) : '';
      const kind = !old ? '加課' : stopped ? '停課' : old.status === '停課' && status !== '停課' ? '復課'
        : old.date !== date || old.start !== start || old.end !== end || old.teacher !== cur.teacher || old.room !== cur.room ? '調課' : (old.note || '') !== cur.note && cur.note ? '備註' : '';
      const notified = b.notify && kind ? notifySession(kind, old, { ...cur, postponed }) : 0;
      return { id, kind, notified, postponed };
    },
    /** 老師備註（老師也能寫），可順便通知家長 */
    'a.sessionNote'(b) {
      const old = sessRow(b.id);
      if (!old) throw new Error('找不到場次');
      run('UPDATE sessions SET note=? WHERE id=?', str(b.note, 300), b.id);
      const cur = sessRow(b.id);
      return { ok: true, notified: b.notify && cur.note ? notifySession('備註', old, cur) : 0 };
    },
    /** 整天停課（颱風假、國定假日）：當天還沒點名的課全部停課 */
    'a.dayOff'(b) {
      const date = nd(b.date);
      if (!date) throw new Error('日期不正確');
      const list = all("SELECT s.* FROM sessions s WHERE s.date=? AND s.status='正常' AND NOT EXISTS(SELECT 1 FROM attendance a WHERE a.session_id=s.id AND a.status IN ('出席','缺席'))", date); // 只有預先代扣朋友、還沒點名的課也要停，代扣的堂數會自動退回
      let notified = 0; const postponed = [];
      list.forEach(x => { const r = API['a.sessionSave']({ id: x.id, date: x.date, start: x.start, end: x.end, teacher: x.teacher, room: x.room, status: '停課', note: str(b.reason) || x.note, postpone: !!b.postpone, notify: !!b.notify, force: true }); notified += r.notified; if (r.postponed) postponed.push(r.postponed); });
      return { stopped: list.length, notified, postponed: postponed.length };
    },
    /** 補課：可安排的場次 */
    'a.makeupOptions'(b) {
      if (!student(b.studentId)) throw new Error('找不到學生');
      const mine = all('SELECT course_id FROM enrollments WHERE student_id=?', b.studentId).map(r => r.course_id);
      return all("SELECT * FROM sessions WHERE date>=? AND date<=? AND status='正常' ORDER BY date,start LIMIT 300", today(), addDays(today(), 60))
        .filter(x => x.id !== b.fromSessionId && !activeRecord(x.id, b.studentId) && !get('SELECT 1 x FROM makeups WHERE student_id=? AND session_id=?', b.studentId, x.id))
        .map(x => { const i = sessionInfo(x); return { sessionId: x.id, date: x.date, start: x.start, end: x.end, course: i.course, teacher: i.teacher, own: mine.includes(x.course_id) }; });
    },
    'a.makeupSave'(b, user) {
      const stu = student(b.studentId), sess = sessRow(b.sessionId);
      if (!stu || !sess) throw new Error('找不到學生或場次');
      if (sess.status !== '正常') throw new Error('這堂課已' + sess.status);
      if (get('SELECT 1 x FROM makeups WHERE student_id=? AND session_id=?', stu.id, sess.id)) throw new Error('已經安排過這堂補課');
      if (b.fromSessionId) run('DELETE FROM makeups WHERE student_id=? AND from_session_id=?', stu.id, b.fromSessionId);
      run('INSERT INTO makeups(id,student_id,session_id,from_session_id,created_at,by_name) VALUES(?,?,?,?,?,?)', uid('M'), stu.id, sess.id, str(b.fromSessionId, 40), now(), user.admin.name || user.name);
      const i = sessionInfo(sess), from = b.fromSessionId ? sessRow(b.fromSessionId) : null, to = parentsOf(stu.id);
      if (b.notify) pushMsg(to, flexMsg('📌 補課通知｜' + stu.name + ' ' + whenOf(i) + ' ' + i.course, [flexBubble({ color: C.INFO, title: '補課通知', name: stu.name,
        rows: [['補課時間', whenOf(i)], ['課程', i.course], ['老師', i.teacher], ['教室', i.room], ['原請假', from ? whenOf(from) + ' ' + sessionInfo(from).course : '']], note: i.note ? '老師備註：' + i.note : '', noteColor: C.INK, btn: ['查看課表', 'schedule'] })]));
      return { ok: true, notified: b.notify ? to.length : 0 };
    },
    'a.makeupDelete'(b) { return { removed: Number(run('DELETE FROM makeups WHERE student_id=? AND session_id=?', b.studentId, b.sessionId).changes) }; },
    'a.sessionDelete'(b) {
      const x = sessRow(b.id);
      if (!x) throw new Error('找不到場次');
      if (get("SELECT 1 x FROM attendance WHERE session_id=? AND status<>'取消' AND status<>'請假'", b.id) || get("SELECT 1 x FROM guests WHERE session_id=? AND status='有效'", b.id)) throw new Error('這堂課已有出席紀錄，不能刪除。若是不上課請改用「停課」');
      const notified = b.notify && x.status !== '停課' ? notifySession('停課', x, { ...x, status: '停課', note: str(b.reason) || '這堂課已取消' }) : 0;
      refundSession(x, '系統（刪除場次退回）'); run('DELETE FROM guests WHERE session_id=?', b.id); run('DELETE FROM leaves WHERE session_id=?', b.id); run('DELETE FROM makeups WHERE session_id=? OR from_session_id=?', b.id, b.id);
      run('DELETE FROM sessions WHERE id=?', b.id);
      if (!String(x.id).startsWith('X')) run('INSERT OR IGNORE INTO session_skips VALUES(?)', x.id); // 固定排課的場次：記下來，避免自動排回來
      const c = get('SELECT * FROM courses WHERE id=?', x.course_id); // 單次課程刪掉最後一堂，課程一起移除
      if (c && c.weekdays === '' && !get('SELECT 1 x FROM sessions WHERE course_id=?', c.id)) { run('DELETE FROM courses WHERE id=?', c.id); run('DELETE FROM enrollments WHERE course_id=?', c.id); }
      return { deleted: true, notified };
    },
    'a.genSessions'() { return { added: generateSessions() }; },
    /** 帳務：某月的儲值明細與統計 */
    'a.ledger'(b) {
      const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : today().slice(0, 7);
      const rows = all("SELECT t.*, s.name student, c.remain card_remain, c.total card_total, c.status card_status, c.expire card_expire, (SELECT GROUP_CONCAT(s2.name,'、') FROM card_students cs JOIN students s2 ON s2.id=cs.student_id WHERE cs.card_id=t.card_id) names FROM topups t LEFT JOIN students s ON s.id=t.student_id LEFT JOIN cards c ON c.id=t.card_id WHERE substr(t.time,1,7)=? ORDER BY t.time DESC", month);
      const byPay = {};
      rows.forEach(r => { byPay[r.pay || '其他'] = (byPay[r.pay || '其他'] || 0) + r.amount; });
      return { month, rows, total: rows.reduce((n, r) => n + r.amount, 0), lessons: rows.reduce((n, r) => n + r.lessons, 0), byPay,
        months: [...new Set([today().slice(0, 7), ...all('SELECT DISTINCT substr(time,1,7) m FROM topups ORDER BY m DESC LIMIT 36').map(r => r.m)])].sort().reverse() };
    },
    /** 更正或作廢一筆儲值（作廢會同時停用那張上課卡） */
    'a.topupSave'(b) {
      const t = get('SELECT * FROM topups WHERE id=?', b.id);
      if (!t) throw new Error('找不到這筆儲值');
      if (b.void) {
        run("UPDATE cards SET status='停用' WHERE id=?", t.card_id);
        run('DELETE FROM topups WHERE id=?', b.id);
        return { voided: true };
      }
      const amount = Math.floor(Number(b.amount));
      if (!(amount >= 0)) throw new Error('金額不正確');
      run('UPDATE topups SET amount=?, pay=?, note=? WHERE id=?', amount, str(b.pay, 20) || t.pay, str(b.note), b.id);
      return { ok: true };
    },
    'a.cards'() {
      return all("SELECT c.*, (SELECT GROUP_CONCAT(s.name,'、') FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=c.id) names FROM cards c ORDER BY (c.status='啟用') DESC, c.bought DESC, c.id DESC LIMIT 500").map(c => ({ ...c, scope: scopeText(c.courses), students: all('SELECT s.id,s.name FROM card_students cs JOIN students s ON s.id=cs.student_id WHERE cs.card_id=?', c.id), usage: cardUsage(c.id),
        expired: !!(c.expire && c.expire < today()), soon: !!(c.expire && c.expire >= today() && c.expire <= addDays(today(), 14)) }));
    },
    /** 單張卡的使用明細：哪一堂、誰、扣幾堂，以及當初的儲值紀錄 */
    'a.cardLog'(b) {
      if (!get('SELECT 1 x FROM cards WHERE id=?', b.id)) throw new Error('找不到上課卡');
      return { uses: all("SELECT s.date,s.start,COALESCE(c.name,s.course_id) course,st.name,a.status,a.deduct,a.method FROM attendance a JOIN sessions s ON s.id=a.session_id LEFT JOIN courses c ON c.id=s.course_id JOIN students st ON st.id=a.student_id WHERE a.card_id=? AND a.status<>'取消' AND a.deduct>0 UNION ALL SELECT s.date,s.start,COALESCE(c.name,s.course_id),st.name,'帶朋友 '||g.people||' 人',g.deduct,'代扣' FROM guests g JOIN sessions s ON s.id=g.session_id LEFT JOIN courses c ON c.id=s.course_id JOIN students st ON st.id=g.student_id WHERE g.card_id=? AND g.status='有效' AND g.deduct>0 ORDER BY 1 DESC, 2 DESC LIMIT 100", b.id, b.id),
        topup: get('SELECT time,amount,pay,operator,note FROM topups WHERE card_id=?', b.id) || null };
    },
    'a.videos'() { return all('SELECT * FROM videos ORDER BY date DESC, id DESC').map(v => ({ ...v, yt: ytId(v.url) })); },
    /** 貼上連結時自動帶出 YouTube 標題（抓不到就回空字串） */
    async 'a.videoInfo'(b) {
      const url = str(b.url, 500), yt = ytId(url);
      if (!yt) return { yt: '', title: '' };
      let title = '';
      try { const r = await lineFetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + yt)); if (r.ok) title = str((await r.json()).title, 80); } catch { /* 私人影片或連不上 */ }
      return { yt, title };
    },
    'a.videoSave'(b) {
      let url = str(b.url, 500); const title = str(b.title, 80);
      if (url && !/^https?:\/\//i.test(url) && /^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(url)) url = 'https://' + url;
      if (!/^https?:\/\//.test(url)) throw new Error('請貼上正確的影片連結');
      if (!title) throw new Error('請輸入標題');
      const sid = str(b.studentId, 20), cid = sid ? '' : str(b.courseId, 20);
      if (sid && !student(sid)) throw new Error('找不到學生');
      if (cid && !get('SELECT 1 x FROM courses WHERE id=?', cid)) throw new Error('找不到課程');
      const v = [title, cid, sid, nd(b.date) || today(), url, b.status === '停用' ? '停用' : '啟用'];
      if (b.id) run('UPDATE videos SET title=?,course_id=?,student_id=?,date=?,url=?,status=? WHERE id=?', ...v, b.id);
      else run('INSERT INTO videos(title,course_id,student_id,date,url,status,id) VALUES(?,?,?,?,?,?,?)', ...v, uid('V'));
      let notified = 0;
      if (b.notify && v[5] === '啟用') {
        const to = [...new Set(sid ? parentsOf(sid) : cid ? all("SELECT b.user_id FROM bindings b JOIN enrollments e ON e.student_id=b.student_id JOIN students s ON s.id=b.student_id WHERE e.course_id=? AND s.status<>'停用'", cid).map(r => r.user_id) : all("SELECT b.user_id FROM bindings b JOIN students s ON s.id=b.student_id WHERE s.status<>'停用'").map(r => r.user_id))];
        notified = to.length;
        pushMsg(to, flexMsg('🎬 新影片｜' + title, [videoBubble({ title, url, date: v[3], who: sid ? student(sid).name : cid ? get('SELECT name FROM courses WHERE id=?', cid).name : '' })]));
      }
      return { ok: true, notified };
    },
    'a.videoDelete'(b) { run('DELETE FROM videos WHERE id=?', b.id); return { ok: true }; },
    'a.plans'() { return all('SELECT * FROM plans ORDER BY sort,id').map(p => ({ ...p, courses: p.courses || '', scope: scopeText(p.courses) })); },
    'a.planSave'(b) {
      const name = str(b.name, 40), lessons = Math.floor(Number(b.lessons));
      if (!name || !(lessons > 0)) throw new Error('請輸入方案名稱與堂數');
      const v = [name, lessons, Math.max(0, Math.floor(Number(b.price)) || 0), Math.max(0, Math.floor(Number(b.validDays)) || 0), b.active === false || b.active === 0 ? 0 : 1];
      const pid = b.id || nextId('plans', 'P', 2);
      if (b.id) run('UPDATE plans SET name=?,lessons=?,price=?,valid_days=?,active=? WHERE id=?', ...v, b.id);
      else run('INSERT INTO plans(name,lessons,price,valid_days,active,id,sort) VALUES(?,?,?,?,?,?,99)', ...v, pid);
      if (b.courses !== undefined) run('UPDATE plans SET courses=? WHERE id=?', cleanCourses(b.courses), pid);
      return { ok: true };
    },
    'a.settings'() { return all('SELECT key,value,note,kind FROM settings ORDER BY sort'); },
    'a.settingSave'(b) {
      const s = get('SELECT * FROM settings WHERE key=?', b.key);
      if (!s) throw new Error('沒有這個設定');
      let v = str(b.value, 100);
      if (s.kind === 'bool') v = v === '是' ? '是' : '否';
      if (s.kind === 'num') { if (!/^\d+$/.test(v)) throw new Error('請輸入數字'); }
      if (s.kind === 'text' && !v) throw new Error('不可空白');
      run('UPDATE settings SET value=? WHERE key=?', v, b.key);
      return { value: v };
    },
    'a.admins'() { return all('SELECT user_id userId,name,role,active,created_at at FROM admins ORDER BY active DESC, role, name'); },
    'a.adminSave'(b, user) {
      const id = str(b.userId, 40);
      if (!/^U[0-9a-f]{32}$/.test(id)) throw new Error('LINE user ID 格式不正確');
      const role = b.role === 'owner' ? 'owner' : 'teacher', active = b.active ? 1 : 0;
      if (id === user.userId && (role !== 'owner' || !active)) throw new Error('不能取消自己的管理員權限');
      if (b.remove) { if (id === user.userId) throw new Error('不能移除自己'); run('DELETE FROM admins WHERE user_id=?', id); return { ok: true }; }
      run('INSERT INTO admins(user_id,name,role,active,created_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, role=excluded.role, active=excluded.active', id, str(b.name, 40), role, active, now());
      return { ok: true };
    },
    'a.export'(b) {
      const T = { students: 'SELECT * FROM students', attendance: 'SELECT a.*,s.date,s.start,s.course_id FROM attendance a LEFT JOIN sessions s ON s.id=a.session_id', guests: 'SELECT g.*,st.name student,s.date,s.start,s.course_id FROM guests g LEFT JOIN students st ON st.id=g.student_id LEFT JOIN sessions s ON s.id=g.session_id', topups: 'SELECT * FROM topups', cards: "SELECT c.*,(SELECT GROUP_CONCAT(student_id) FROM card_students WHERE card_id=c.id) students FROM cards c", sessions: 'SELECT * FROM sessions', leaves: 'SELECT * FROM leaves', courses: 'SELECT * FROM courses', bindings: 'SELECT * FROM bindings' };
      if (!T[b.table]) throw new Error('沒有這個資料表');
      const rows = all(T[b.table]);
      const esc = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const cols = rows.length ? Object.keys(rows[0]) : [];
      return { name: b.table + '-' + today() + '.csv', csv: '﻿' + [cols.join(',')].concat(rows.map(r => cols.map(k => esc(r[k])).join(','))).join('\n') };
    },
    /* ---------- 圖文選單（多頁、可自訂每一格）與回覆內容 ---------- */
    /** 上傳圖片或檔案（base64），存到資料夾後由 /files/ 提供。只接受 JPG、PNG、PDF */
    'a.upload'(b, user) {
      let data = String(b.data || '');
      if (b.part) { // 分段上傳：主機的反向代理通常限制單次 1MB，大檔切成小段再組合
        const key = user.userId + ':' + str(b.part.id, 40), n = Math.min(40, Math.max(1, Number(b.part.n) || 1)), i = Number(b.part.i) || 0;
        const st = uploadParts.get(key) || { parts: [], at: Date.now() }; st.parts[i] = data; uploadParts.set(key, st);
        for (const [k, v] of uploadParts) if (Date.now() - v.at > 600e3) uploadParts.delete(k);
        if (st.parts.filter(x => x !== undefined).length < n) return { partial: true };
        data = st.parts.join(''); uploadParts.delete(key);
      }
      const buf = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64');
      if (!buf.length) throw new Error('沒有收到檔案');
      if (buf.length > 8 * 1024 * 1024) throw new Error('檔案太大（上限 8MB）');
      const ext = buf[0] === 0xFF && buf[1] === 0xD8 ? 'jpg' : buf.slice(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n' ? 'png' : buf.slice(0, 5).toString('latin1') === '%PDF-' ? 'pdf' : '';
      if (!ext) throw new Error('只能上傳 JPG、PNG 圖片或 PDF 檔');
      const name = uid('F') + crypto.randomBytes(4).toString('hex') + '.' + ext;
      saveFile(name, buf);
      return { path: '/files/' + name, size: buf.length, ext };
    },
    'a.menu'() {
      const pub = k => (get('SELECT value FROM meta WHERE key=?', k) || {}).value || '';
      return { pages: menuPages(), replies: replyList(), geo: MENU_GEO, fns: MENU_FNS, look: MENU_LOOK, theme: pub('menu_theme') || 'pink', bot: { name: pub('bot_name'), id: pub('bot_basic_id') }, publishedAt: pub('menu_published_at'), ready: !!(env.LINE_CHANNEL_ACCESS_TOKEN && env.LIFF_ID) };
    },
    /* ---------- 上線前清除測試資料（學生、課程、設定等基礎資料不動） ---------- */
    'a.resetInfo'() {
      const n = t => get('SELECT COUNT(*) n FROM ' + t).n;
      return { groups: RESET_GROUPS.map(g => ({ key: g.key, name: g.name, note: g.note, count: g.tables.reduce((a, t) => a + n(t), 0) })),
        keep: { students: n('students'), bindings: n('bindings'), courses: n('courses'), sessions: n('sessions') } };
    },
    /** 刪除或合併重複的學生：先看這筆學生有哪些資料、有哪些可能重複的人 */
    'a.studentRemoveInfo'(b) {
      const s = student(b.id); if (!s) throw new Error('找不到學生');
      const n = (sql, ...a) => get(sql, ...a).n;
      const data = { cards: n('SELECT COUNT(*) n FROM card_students WHERE student_id=?', s.id), topups: n('SELECT COUNT(*) n FROM topups WHERE student_id=?', s.id),
        attend: n("SELECT COUNT(*) n FROM attendance WHERE student_id=? AND status<>'取消'", s.id) + n("SELECT COUNT(*) n FROM guests WHERE student_id=? AND status='有效'", s.id), bindings: n('SELECT COUNT(*) n FROM bindings WHERE student_id=?', s.id),
        courses: n('SELECT COUNT(*) n FROM enrollments WHERE student_id=?', s.id), videos: n('SELECT COUNT(*) n FROM videos WHERE student_id=?', s.id) };
      const like = all("SELECT id,name,phone,status FROM students WHERE id<>? AND (name=? OR (phone<>'' AND phone=?)) ORDER BY status, id", s.id, s.name, s.phone || '#');
      return { id: s.id, name: s.name, data, empty: !data.cards && !data.topups && !data.attend && !data.videos, like };
    },
    /** 刪除（沒有任何帳務與出席資料時）或合併到另一位學生（上課卡、儲值、出席、家長綁定、課程全部搬過去）；合併前自動備份 */
    async 'a.studentRemove'(b) {
      const s = student(b.id); if (!s) throw new Error('找不到學生');
      const into = b.mergeInto ? student(b.mergeInto) : null;
      if (b.mergeInto && (!into || into.id === s.id)) throw new Error('請選擇要合併過去的學生');
      const info = API['a.studentRemoveInfo']({ id: s.id });
      if (!into && !info.empty) throw new Error('這位學生已有上課卡、儲值或出席紀錄，不能直接刪除。請選擇「合併到另一位學生」，或改成停用。');
      let backup = '';
      if (into && dataDir !== ':memory:') { const dir = path.join(dataDir, 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = 'before-merge-' + now().replace(/[^0-9]/g, '').slice(0, 14) + '.db'; db.exec("VACUUM INTO '" + path.join(dir, backup).replace(/'/g, "''") + "'"); }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (into) {
          // 同一堂兩人都有紀錄：保留合併目標的，這筆取消並退回堂數
          all("SELECT a.session_id sid FROM attendance a WHERE a.student_id=? AND a.status<>'取消' AND EXISTS(SELECT 1 FROM attendance t WHERE t.session_id=a.session_id AND t.student_id=? AND t.status<>'取消')", s.id, into.id)
            .forEach(r => recordAttendance(sessRow(r.sid), s.id, '取消', '後台', '系統（合併學生）', false));
          for (const t of ['bindings', 'enrollments', 'card_students']) { run(`UPDATE OR IGNORE ${t} SET student_id=? WHERE student_id=?`, into.id, s.id); run(`DELETE FROM ${t} WHERE student_id=?`, s.id); }
          for (const t of ['topups', 'attendance', 'guests', 'leaves', 'makeups', 'signups', 'videos']) run(`UPDATE ${t} SET student_id=? WHERE student_id=?`, into.id, s.id);
          if (s.family && !into.family) run('UPDATE students SET family=? WHERE id=?', s.family, into.id);
          if (!into.phone && s.phone) run('UPDATE students SET phone=? WHERE id=?', s.phone, into.id);
          if (!into.birthday && s.birthday) run('UPDATE students SET birthday=? WHERE id=?', s.birthday, into.id);
        } else for (const t of ['bindings', 'enrollments', 'card_students', 'leaves', 'makeups', 'signups', 'attendance', 'guests']) run(`DELETE FROM ${t} WHERE student_id=?`, s.id);
        run('DELETE FROM students WHERE id=?', s.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { removed: s.id, name: s.name, mergedInto: into ? into.id : '', intoName: into ? into.name : '', backup };
    },
    async 'a.resetData'(b, user) {
      if (b.confirm !== '清除') throw new Error('請輸入「清除」兩個字確認');
      const groups = RESET_GROUPS.filter(g => (b.groups || []).includes(g.key));
      if (!groups.length) throw new Error('請至少勾選一項');
      let backup = '';
      if (dataDir !== ':memory:') { const dir = path.join(dataDir, 'backups'); fs.mkdirSync(dir, { recursive: true }); backup = 'before-reset-' + now().replace(/[^0-9]/g, '').slice(0, 14) + '.db';
        db.exec("VACUUM INTO '" + path.join(dir, backup).replace(/'/g, "''") + "'"); }
      const keys = groups.map(g => g.key); let removed = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const g of groups) for (const t of g.tables) { removed += get('SELECT COUNT(*) n FROM ' + t).n; db.exec('DELETE FROM ' + t); }
        if (keys.includes('money') && !keys.includes('attend')) db.exec("UPDATE attendance SET deduct=0, card_id=''; UPDATE guests SET deduct=0, card_id=''"); // 上課卡清掉後，保留下來的出席紀錄不再指向不存在的卡
        run("INSERT INTO meta VALUES('last_reset',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", now() + '｜' + (user.admin.name || user.name || '') + '｜' + groups.map(g => g.name).join('、'));
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { removed, backup, groups: groups.map(g => g.name) };
    },
    /** 操作紀錄查詢（只有管理員）：可依日期、分類、操作人、關鍵字篩選 */
    /** 推播檢查：確認連到哪個官方帳號、額度、自己是不是好友、家長的 ID 是否有效，並實際發一則測試訊息給自己 */
    /** 推播用量：本月（或指定月份）每一類用了幾則，以及對應的開關 */
    'a.pushStats'(b) {
      const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : today().slice(0, 7);
      const rows = all('SELECT cat, SUM(CASE WHEN ok=1 THEN recipients ELSE 0 END) n, SUM(ok) sends, SUM(1-ok) failed FROM push_stats WHERE substr(time,1,7)=? GROUP BY cat ORDER BY n DESC', month);
      const cats = PUSH_CATS.filter((c, i, a) => a.findIndex(x => x[1] === c[1]) === i).map(c => c[1]).concat('其他');
      const keyOf = name => (PUSH_CATS.find(c => c[1] === name) || [])[2] || '';
      const list = cats.map(name => { const r = rows.find(x => x.cat === name) || {}; const key = keyOf(name); return { name, n: r.n || 0, sends: r.sends || 0, failed: r.failed || 0, key, on: key ? cfgOn(key) : null, desc: key ? (SETTINGS[key] || [])[1] : name === '其他' ? '' : '每次操作時自己勾選「通知家長」才會發' }; })
        .filter(x => x.n || x.failed || x.key || x.name !== '其他');
      const recent = all('SELECT time,cat,recipients,ok,alt FROM push_stats WHERE substr(time,1,7)=? ORDER BY id DESC LIMIT 30', month);
      const since = (get('SELECT MIN(time) t FROM push_stats') || {}).t || '';
      return { month, list, total: list.reduce((n, x) => n + x.n, 0), recent, since, months: all('SELECT DISTINCT substr(time,1,7) m FROM push_stats ORDER BY m DESC LIMIT 12').map(r => r.m) };
    },
    /** 補抓家長的 LINE 頭像（還沒有或超過 3 天沒更新的，一次最多 30 位；只有好友才抓得到） */
    async 'a.syncAvatars'() {
      if (!env.LINE_CHANNEL_ACCESS_TOKEN) return { updated: 0 };
      const ids = all("SELECT DISTINCT b.user_id id FROM bindings b LEFT JOIN profiles p ON p.user_id=b.user_id WHERE p.user_id IS NULL OR p.updated<? LIMIT 30", addDays(today(), -3)).map(r => r.id);
      let updated = 0;
      for (const id of ids) { try { const r = await lineFetch('https://api.line.me/v2/bot/profile/' + encodeURIComponent(id), { headers: authHdr() }); const j = r.ok ? await r.json() : {};
        const before = picOf(id); savePic(id, j.displayName || '', j.pictureUrl || ''); if (picOf(id) !== before) updated++; } catch { /* 略過 */ } }
      return { updated };
    },
    /** 本月 LINE 推播額度（快取 1 分鐘；按一下可立即重抓） */
    async 'a.pushQuota'(b) {
      if (!env.LINE_CHANNEL_ACCESS_TOKEN) return { ok: false, text: '尚未設定 LINE 金鑰' };
      if (quotaCache && Date.now() - quotaCache.at < 60e3 && !b.fresh) return quotaCache.v;
      const get1 = async url => { try { const r = await lineFetch(url, { headers: authHdr() }); return r.ok ? await r.json() : null; } catch { return null; } };
      const q = await get1('https://api.line.me/v2/bot/message/quota'), c = await get1('https://api.line.me/v2/bot/message/quota/consumption'), bot = await get1('https://api.line.me/v2/bot/info') || {}; // 都用伺服器上這個官方帳號的 Messaging API 金鑰查詢
      if (!q) return { ok: false, text: '無法取得推播額度' };
      const limit = q.type === 'limited' ? q.value : null, used = c ? c.totalUsage : null;
      const v = { ok: true, limit, used, left: limit != null && used != null ? Math.max(0, limit - used) : null, month: today().slice(0, 7), at: now().slice(11, 16), bot: bot.displayName || '', botId: bot.basicId || '' };
      quotaCache = { at: Date.now(), v }; return v;
    },
    async 'a.pushCheck'(b, user) {
      const out = { steps: [], recent: pushLog.slice(0, 15), userId: user.userId, liffId: env.LIFF_ID || '', loginChannel: env.LINE_LOGIN_CHANNEL_ID || '' };
      const add = (name, ok, text, hint = '') => out.steps.push({ name, ok, text, hint });
      if (!env.LINE_CHANNEL_ACCESS_TOKEN) { add('伺服器金鑰', false, '伺服器沒有設定 Channel access token', '請在主機執行 deploy/set-line.sh'); return out; }
      const call = async (url, init) => { try { const r = await lineFetch(url, { ...(init || {}), headers: { 'Content-Type': 'application/json', ...authHdr() } }); let j = {}; const t = await r.text(); try { j = JSON.parse(t || '{}'); } catch { /* 不是 JSON */ } return { ok: !!r.ok, status: r.status || (r.ok ? 200 : 0), j, t: (t || '').slice(0, 300) }; } catch (e) { return { ok: false, status: 0, j: {}, t: '連不上 LINE：' + e.message }; } };
      const info = await call('https://api.line.me/v2/bot/info');
      add('連接的官方帳號', info.ok, info.ok ? `${info.j.displayName || ''} ${info.j.basicId || ''}` : `金鑰無效（${info.status}）${info.t}`, info.ok ? '' : 'Channel access token 不正確或已被重新發行，請重新執行 deploy/set-line.sh');
      if (!info.ok) return out;
      const q = await call('https://api.line.me/v2/bot/message/quota'), c = await call('https://api.line.me/v2/bot/message/quota/consumption');
      if (q.ok) { const lim = q.j.type === 'limited' ? q.j.value : null, used = c.ok ? c.j.totalUsage : null, full = lim != null && used != null && used >= lim;
        add('本月推播額度', !full, lim == null ? '不限則數' : `已用 ${used ?? '?'}／${lim} 則`, full ? '這個月的免費推播則數用完了，LINE 會擋下所有主動推播（回覆訊息不受影響）。請到 LINE Official Account Manager 升級方案或等下個月。' : ''); }
      const me = await call('https://api.line.me/v2/bot/profile/' + encodeURIComponent(user.userId));
      add('您的 LINE 帳號', me.ok, me.ok ? `${me.j.displayName || ''}：是這個官方帳號的好友` : `這個官方帳號找不到您的帳號（${me.status}）`,
        me.ok ? '' : `系統記到的使用者 ID 不屬於這個官方帳號。請依序確認：① 已把這個官方帳號加為好友、沒有封鎖；② 伺服器目前使用的 LINE Login Channel ID 是 ${env.LINE_LOGIN_CHANNEL_ID || '（未設定）'}、LIFF ID 是 ${env.LIFF_ID || '（未設定）'}，要和 LINE Developers 裡與這個官方帳號同一個 Provider 的 LINE Login channel 一致，不一致請重新執行 deploy/set-line.sh；③ 如果都正確，請把這個網頁完全關掉再重新開啟（系統會要求重新登入並自動修正），然後再檢查一次。`);
      const wh = await call('https://api.line.me/v2/bot/channel/webhook/endpoint');
      if (wh.ok) add('Webhook', !!wh.j.active && /\/webhook$/.test(wh.j.endpoint || ''), `${wh.j.endpoint || '（未設定）'}｜${wh.j.active ? '已啟用' : '未啟用'}`, wh.j.active ? '' : '請到 LINE Developers 的 Messaging API 設定開啟 Use webhook');
      const ids = [...new Set(all('SELECT user_id FROM bindings').map(r => r.user_id))], sample = ids.slice(0, 20); let good = 0;
      for (const id of sample) if ((await call('https://api.line.me/v2/bot/profile/' + encodeURIComponent(id))).ok) good++;
      if (ids.length) add('已綁定的家長', good === sample.length, `抽查 ${sample.length} 位，${good} 位收得到（共 ${ids.length} 位綁定）`, good === sample.length ? '' : good === 0 ? '抽查的家長都收不到：很可能是切換官方帳號前綁定的舊資料，或 LIFF 不在同一個 Provider。請家長加入新的官方帳號後重新綁定。' : '收不到的家長可能已封鎖或刪除官方帳號好友，或是切換帳號前綁定的。');
      else add('已綁定的家長', true, '目前沒有任何家長綁定', '');
      if (b.send !== false) { const t = await call('https://api.line.me/v2/bot/message/push', { method: 'POST', body: JSON.stringify({ to: user.userId, messages: [{ type: 'text', text: '✅ 這是「' + cfg('教室名稱', '教室') + '」後台發出的推播測試（' + now().slice(5, 16) + '）。收到這則訊息代表推播功能正常。' }] }) });
        try { run('INSERT INTO push_stats(time,cat,recipients,ok,alt) VALUES(?,?,?,?,?)', now(), '推播測試', 1, t.ok ? 1 : 0, '推播測試'); } catch { /* 略過 */ }
        add('測試推播', t.ok, t.ok ? '已送出，請看 LINE 有沒有收到' : `LINE 拒絕發送（${t.status}）${t.j.message || t.t}`, t.ok ? '送出成功但沒收到時，請確認沒有封鎖這個官方帳號，且看的是正確的官方帳號聊天室。' : t.status === 429 ? '本月推播額度已用完。' : ''); }
      return out;
    },
    'a.audit'(b) {
      const from = nd(b.from) || addDays(today(), -6), to = nd(b.to) || today(), kw = str(b.kw, 40), cat = str(b.cat, 10), who = str(b.who, 60);
      const cond = ['time>=?', 'time<?'], args = [from, addDays(to, 1)];
      if (cat) { cond.push('cat=?'); args.push(cat); }
      if (who) { cond.push('user_id=?'); args.push(who); }
      if (kw) { cond.push('(summary LIKE ? OR name LIKE ?)'); args.push('%' + kw + '%', '%' + kw + '%'); }
      const rows = all('SELECT id,time,user_id userId,name,role,cat,summary FROM audit WHERE ' + cond.join(' AND ') + ' ORDER BY id DESC LIMIT 501', ...args);
      return { from, to, rows: rows.slice(0, 500), more: rows.length > 500, cats: ['出席', '帳務', '學生', '課表', '影片', '租借', '選單', '設定'],
        people: all('SELECT user_id userId, MAX(name) name, MAX(role) role, COUNT(*) n FROM audit WHERE time>=? GROUP BY user_id ORDER BY n DESC LIMIT 60', addDays(today(), -90)) };
    },
    'a.teacherSave'(b) {
      const name = str(b.name, 40);
      if (!name) throw new Error('請輸入老師的名字');
      const color = TEACHER_COLORS.includes(b.color) ? b.color : null, status = b.status === '停用' ? '停用' : '啟用';
      const okImg = u => /^\/files\/[\w-]+\.(jpg|png)$/.test(u || ''), okUrl = u => /^https:\/\/\S+$/.test(u || '') || /^\/files\/[\w-]+\.(jpg|png|pdf)$/.test(u || '');
      if ((b.works || []).some(w => w && (w.label || w.url) && !(str(w.label, 30) && okUrl(str(w.url, 500))))) throw new Error('每個作品都要有名稱和 https:// 開頭的連結');
      const saveProfile = id => { // 只更新有帶進來的欄位
        if (b.photo !== undefined) run('UPDATE teachers SET photo=?, avatar=? WHERE id=?', okImg(b.photo) ? b.photo : '', okImg(b.photo) && okImg(b.avatar) ? b.avatar : '', id);
        if (b.title !== undefined) run('UPDATE teachers SET title=? WHERE id=?', str(b.title, 60), id);
        if (b.intro !== undefined) run('UPDATE teachers SET intro=? WHERE id=?', str(b.intro, 2000), id);
        if (b.works !== undefined) run('UPDATE teachers SET works=? WHERE id=?', JSON.stringify((b.works || []).filter(w => w && w.label && w.url).map(w => ({ label: str(w.label, 30), url: str(w.url, 500) })).slice(0, 8)), id);
        if (b.images !== undefined) run('UPDATE teachers SET images=? WHERE id=?', JSON.stringify((b.images || []).filter(okImg).slice(0, 9)), id); };
      if (b.id) { const old = get('SELECT * FROM teachers WHERE id=?', b.id); if (!old) throw new Error('找不到這位老師');
        if (old.name !== name && get('SELECT 1 x FROM teachers WHERE name=?', name)) throw new Error('已經有同名的老師');
        run('UPDATE teachers SET name=?, color=?, status=? WHERE id=?', name, color || old.color, status, b.id);
        if (old.name !== name) { run('UPDATE courses SET teacher=? WHERE teacher=?', name, old.name); run('UPDATE sessions SET teacher=? WHERE teacher=?', name, old.name); } // 改名：課程與課表一起改
        saveProfile(b.id);
        return { id: b.id, name }; }
      if (get('SELECT 1 x FROM teachers WHERE name=?', name)) throw new Error('已經有同名的老師');
      ensureTeacher(name); const t = get('SELECT * FROM teachers WHERE name=?', name);
      if (color) run('UPDATE teachers SET color=? WHERE id=?', color, t.id);
      saveProfile(t.id);
      return { id: t.id, name };
    },
    'a.teacherDelete'(b) {
      const t = get('SELECT * FROM teachers WHERE id=?', b.id);
      if (!t) throw new Error('找不到這位老師');
      const n = get('SELECT COUNT(*) n FROM courses WHERE teacher=?', t.name).n + get('SELECT COUNT(*) n FROM sessions WHERE teacher=?', t.name).n;
      if (n) throw new Error('還有課程或課表在使用這位老師，請改成「停用」，就不會再出現在選單裡');
      run('DELETE FROM teachers WHERE id=?', t.id);
      return { ok: true };
    },
    'a.menuTheme'(b) {
      if (!MENU_THEMES.includes(b.theme)) throw new Error('沒有這個配色');
      run("INSERT INTO meta VALUES('menu_theme',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", b.theme);
      return { theme: b.theme };
    },
    'a.menuPageSave'(b) {
      const name = str(b.name, 20);
      if (!name) throw new Error('請輸入這一頁的名稱');
      const cols = Math.min(4, Math.max(1, Math.floor(Number(b.cols)) || 3)), rows = Math.min(3, Math.max(1, Math.floor(Number(b.rows)) || 2));
      const image = /^\/(files\/[\w.-]+|richmenu\.jpg)$/.test(b.image || '') ? b.image : '';
      const cells = [...Array(cols * rows)].map((_, i) => { const c = (b.cells || [])[i] || {}, type = ['fn', 'url', 'text', 'reply', 'none'].includes(c.type) ? c.type : 'none', value = str(c.value, 500);
        if (type === 'fn' && !MENU_FNS.some(f => f[0] === value)) throw new Error(`第 ${i + 1} 格請選擇系統功能`);
        if (type === 'url' && !/^https?:\/\/\S+$|^tel:[0-9+\-]+$|^line:\/\/\S+$/.test(value)) throw new Error(`第 ${i + 1} 格的連結要以 https:// 開頭`);
        if (type === 'text' && !value) throw new Error(`第 ${i + 1} 格請填要傳送的文字`);
        if (type === 'reply' && !get('SELECT 1 x FROM replies WHERE id=?', value)) throw new Error(`第 ${i + 1} 格請選擇回覆內容`);
        return { label: str(c.label, 20), type, value: type === 'none' ? '' : value, icon: /^[a-z]{1,12}$/.test(c.icon || '') ? c.icon : '', sub: str(c.sub, 24), hl: !!c.hl }; });
      const id = b.id || uid('P');
      if (b.id) { if (!get('SELECT 1 x FROM rm_pages WHERE id=?', id)) throw new Error('找不到這一頁'); run('UPDATE rm_pages SET name=?,cols=?,rows=?,image=?,cells=? WHERE id=?', name, cols, rows, image, JSON.stringify(cells), id); }
      else run('INSERT INTO rm_pages(id,name,sort,cols,rows,image,cells) VALUES(?,?,?,?,?,?,?)', id, name, (get('SELECT MAX(sort) m FROM rm_pages').m || 0) + 1, cols, rows, image, JSON.stringify(cells));
      return { id };
    },
    'a.menuPageDelete'(b) { run('DELETE FROM rm_pages WHERE id=?', b.id); return { ok: true }; },
    'a.menuPageMove'(b) {
      const list = menuPages(), i = list.findIndex(x => x.id === b.id), k = i + (Number(b.dir) < 0 ? -1 : 1);
      if (i < 0 || k < 0 || k >= list.length) return { ok: true };
      [list[i], list[k]] = [list[k], list[i]];
      list.forEach((x, n) => run('UPDATE rm_pages SET sort=? WHERE id=?', n + 1, x.id));
      return { ok: true };
    },
    /** 回覆內容：按選單或輸入關鍵字時，機器人回覆的文字、圖片、連結／檔案按鈕 */
    'a.replySave'(b) {
      const name = str(b.name, 30);
      if (!name) throw new Error('請輸入名稱');
      const okUrl = u => /^https:\/\/\S+$/.test(u || '');
      const text = str(b.text, 2000), images = (b.images || []).map(u => str(u, 500)).filter(okUrl).slice(0, 10);
      const buttons = (b.buttons || []).map(x => ({ label: str(x.label, 20), url: str(x.url, 500) })).filter(x => x.label && (okUrl(x.url) || /^tel:[0-9+\-]+$/.test(x.url))).slice(0, 4);
      if ((b.images || []).filter(Boolean).length > images.length || (b.buttons || []).filter(x => x && x.label && x.url).length > buttons.length) throw new Error('圖片和按鈕的連結必須是 https:// 開頭（LINE 的規定）');
      if (!text && !images.length && !buttons.length) throw new Error('請至少填一段文字、一張圖片或一個按鈕');
      const keywords = [...new Set(String(b.keywords || '').split(/[,，、\n]+/).map(k => k.trim()).filter(Boolean))].slice(0, 10).join(',');
      const id = b.id || uid('Y');
      if (b.id) run('UPDATE replies SET name=?,keywords=?,text=?,images=?,buttons=? WHERE id=?', name, keywords, text, JSON.stringify(images), JSON.stringify(buttons), id);
      else run('INSERT INTO replies(id,name,keywords,text,images,buttons,sort) VALUES(?,?,?,?,?,?,?)', id, name, keywords, text, JSON.stringify(images), JSON.stringify(buttons), get('SELECT COUNT(*) n FROM replies').n);
      return { id };
    },
    'a.replyDelete'(b) {
      if (menuPages().some(p => p.cells.some(c => c.type === 'reply' && c.value === b.id))) throw new Error('圖文選單還有格子在用這個回覆內容，請先改掉那一格');
      run('DELETE FROM replies WHERE id=?', b.id); return { ok: true };
    },
    /** 發布到 LINE：每一頁建立一張圖文選單，用別名互相切換（上一頁／下一頁），第一頁設為所有人的預設 */
    async 'a.menuPublish'(b) {
      if (!env.LINE_CHANNEL_ACCESS_TOKEN || !env.LIFF_ID) throw new Error('伺服器尚未設定 LINE token 或 LIFF ID');
      const pages = menuPages(), imgs = b.images || {};
      if (!pages.length) throw new Error('請先新增至少一頁');
      const ver = Date.now().toString(36), alias = n => `octo-${ver}-${n}`, made = [];
      const J = { 'Content-Type': 'application/json', ...authHdr() };
      const undo = async () => { for (const m of made) { await lineFetch('https://api.line.me/v2/bot/richmenu/alias/' + m.alias, { method: 'DELETE', headers: authHdr() }).catch(() => {}); await lineFetch('https://api.line.me/v2/bot/richmenu/' + m.id, { method: 'DELETE', headers: authHdr() }).catch(() => {}); } };
      try {
        for (let n = 0; n < pages.length; n++) {
          const pg = pages[n], buf = readFile(String(imgs[pg.id] || '').replace('/files/', '')) || Buffer.alloc(0);
          if (buf.length < 1000) throw new Error(`「${pg.name}」沒有圖片，請重新整理後再試`);
          if (buf.length > 1024 * 1024) throw new Error(`「${pg.name}」的圖片超過 1MB`);
          const r1 = await lineFetch('https://api.line.me/v2/bot/richmenu', { method: 'POST', headers: J, body: JSON.stringify({ size: { width: MENU_GEO.W, height: MENU_GEO.H }, selected: true, name: (cfg('教室名稱', '選單') + '｜' + pg.name).slice(0, 60), chatBarText: str(cfg('選單列文字', '功能選單'), 14) || '功能選單', areas: menuAreas(pg, n, pages.length, alias) }) });
          if (!r1.ok) throw new Error(`建立「${pg.name}」失敗：` + await r1.text());
          const id = (await r1.json()).richMenuId; made.push({ id, alias: alias(n) });
          const r2 = await lineFetch('https://api-data.line.me/v2/bot/richmenu/' + id + '/content', { method: 'POST', headers: { 'Content-Type': buf[0] === 0x89 ? 'image/png' : 'image/jpeg', ...authHdr() }, body: buf });
          if (!r2.ok) throw new Error(`上傳「${pg.name}」的圖片失敗：` + await r2.text());
          const r3 = await lineFetch('https://api.line.me/v2/bot/richmenu/alias', { method: 'POST', headers: J, body: JSON.stringify({ richMenuAliasId: alias(n), richMenuId: id }) });
          if (!r3.ok) throw new Error(`設定「${pg.name}」的換頁失敗：` + await r3.text());
        }
        const r4 = await lineFetch('https://api.line.me/v2/bot/user/all/richmenu/' + made[0].id, { method: 'POST', headers: authHdr() });
        if (!r4.ok) throw new Error('設為預設選單失敗：' + await r4.text());
      } catch (e) { await undo(); throw e; }
      // 新的生效後，才移除上一次發布的選單
      let old = []; try { old = JSON.parse((get("SELECT value FROM meta WHERE key='menu_live'") || {}).value || '[]'); } catch { /* 舊資料格式不對就略過 */ }
      const legacy = (get("SELECT value FROM meta WHERE key='richmenu_id'") || {}).value;
      if (legacy) old.push({ id: legacy });
      for (const m of old) { if (m.alias) await lineFetch('https://api.line.me/v2/bot/richmenu/alias/' + m.alias, { method: 'DELETE', headers: authHdr() }).catch(() => {}); await lineFetch('https://api.line.me/v2/bot/richmenu/' + m.id, { method: 'DELETE', headers: authHdr() }).catch(() => {}); }
      const setM = (k, v) => run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v);
      setM('menu_live', JSON.stringify(made)); setM('menu_published_at', now()); run("DELETE FROM meta WHERE key='richmenu_id'");
      return { pages: made.length };
    },
    /** 停用系統的圖文選單（官方帳號管理後台設定的選單會重新顯示） */
    async 'a.menuUnpublish'() {
      if (!env.LINE_CHANNEL_ACCESS_TOKEN) throw new Error('伺服器尚未設定 LINE token');
      await lineFetch('https://api.line.me/v2/bot/user/all/richmenu', { method: 'DELETE', headers: authHdr() });
      let old = []; try { old = JSON.parse((get("SELECT value FROM meta WHERE key='menu_live'") || {}).value || '[]'); } catch { /* 略過 */ }
      for (const m of old) { if (m.alias) await lineFetch('https://api.line.me/v2/bot/richmenu/alias/' + m.alias, { method: 'DELETE', headers: authHdr() }).catch(() => {}); await lineFetch('https://api.line.me/v2/bot/richmenu/' + m.id, { method: 'DELETE', headers: authHdr() }).catch(() => {}); }
      run("DELETE FROM meta WHERE key IN ('menu_live','menu_published_at','richmenu_id')");
      return { ok: true };
    }
  };

  /** 後台尚未開通時：第一位用安裝碼成為管理員；其他人送出申請，等管理員啟用 */
  function adminGate(b, user) {
    const hasOwner = !!get("SELECT 1 x FROM admins WHERE role='owner' AND active=1");
    if (b.action === 'a.claim') {
      if (hasOwner) throw new Error('已有管理員，請由管理員在後台為您開通');
      if (!env.SETUP_CODE || str(b.code, 64) !== env.SETUP_CODE) throw new Error('安裝碼不正確');
      run("INSERT INTO admins(user_id,name,role,active,created_at) VALUES(?,?,'owner',1,?) ON CONFLICT(user_id) DO UPDATE SET role='owner', active=1", user.userId, user.name, now());
      return { ok: true };
    }
    if (b.action === 'a.apply') {
      run("INSERT OR IGNORE INTO admins(user_id,name,role,active,created_at) VALUES(?,?,'teacher',0,?)", user.userId, user.name, now());
      return { ok: true };
    }
    if (b.action === 'a.status') {
      const me = get('SELECT * FROM admins WHERE user_id=?', user.userId);
      return { isAdmin: !!(me && me.active), applied: !!me, hasOwner, userId: user.userId, name: user.name, studio: cfg('教室名稱', '舞蹈教室') };
    }
    return undefined;
  }

  async function api(b) {
    b = b || {};
    try {
      if (b.action === 'login') { const u = await verifyIdToken(b.idToken), prev = b.prev ? unsignAny(b.prev) : null;
        const moved = prev && prev.chan !== chanNow() ? migrateUser(prev.userId, u.userId, u.name) : false; // 舊憑證是別的 channel 發的：把資料轉到新 ID
        if (u.picture !== undefined) savePic(u.userId, u.name, u.picture);
        return { ok: true, data: { token: sign({ u: u.userId, n: u.name, exp: Date.now() + 30 * 86400e3 }), moved } }; }
      if (b.action === 'devLogin' && env.DEV_LOGIN === '1') return { ok: true, data: { token: sign({ u: str(b.userId, 40), n: str(b.name, 40), exp: Date.now() + 86400e3 }) } };
      const user = unsign(b.token);
      if (!user) throw new Error('AUTH');
      const gate = ['a.claim', 'a.apply', 'a.status'].includes(b.action);
      const fn = API[b.action];
      if (!fn && !gate) throw new Error('未知的操作');
      if (!gate && String(b.action).startsWith('a.')) {
        user.admin = adminOf(user.userId);
        if (!user.admin) throw new Error('沒有後台權限');
        if (user.admin.role !== 'owner' && (OWNER_ONLY.has(b.action) || b.action === 'a.studentImport')) throw new Error('此功能僅限管理員');
      }
      if (ASYNC.has(b.action)) { const pre = auditPre(b), out = await fn(b, user); try { auditPost(pre, b, user, out); } catch { /* 紀錄失敗不影響操作 */ } return { ok: true, data: out }; }
      let data;
      db.exec('BEGIN IMMEDIATE');
      try { const pre = auditPre(b); data = gate ? adminGate(b, user) : fn(b, user); auditPost(pre, b, user, data); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); outbox = []; throw e; }
      flush();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  }

  /* ---------- LINE Webhook ---------- */
  function menuFlex(title) {
    const items = [['線上報到', 'checkin'], ['上課卡', 'card'], ['出席紀錄', 'attendance'], ['課表', 'schedule'], ['請假', 'leave'], ['影片', 'video'], ['教室租借', 'rent'], ['綁定學生', 'bind']];
    return { type: 'flex', altText: cfg('教室名稱', '舞蹈教室') + ' 功能選單', contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
      { type: 'text', text: cfg('教室名稱', '舞蹈教室'), weight: 'bold', size: 'lg' },
      { type: 'text', text: title || '請選擇功能', size: 'sm', color: '#888888', wrap: true },
      ...items.map(m => ({ type: 'button', style: m[1] === 'checkin' ? 'primary' : 'secondary', color: m[1] === 'checkin' ? C.BRAND : undefined, height: 'sm', action: { type: 'uri', label: m[0], uri: liffUrl(m[1]) } }))] } } };
  }
  const askSeen = new Map(); // 諮詢的「已收到」回覆：同一人 10 分鐘內只回一次
  async function webhook(rawBody, signature) {
    const secret = env.LINE_CHANNEL_SECRET || '';
    const expect = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
    if (!secret || !signature || signature.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expect))) return false;
    let events = [];
    try { events = JSON.parse(rawBody).events || []; } catch { return true; }
    for (const ev of events) {
      try {
        const reply = messages => lineMsg('reply', { replyToken: ev.replyToken, messages });
        if (ev.type === 'follow') { await reply([menuFlex('歡迎加入！請先點「綁定學生」，輸入教室提供的綁定碼。')]); continue; }
        if (ev.type === 'postback' && /^reply:/.test(ev.postback.data || '')) { const r = replyList().find(x => x.id === ev.postback.data.slice(6)); if (r) await reply(replyMessages(r)); continue; }
        if (ev.type !== 'message' || ev.message.type !== 'text') continue;
        { const txt = ev.message.text.trim(), hit = replyList().find(x => x.keywords.split(',').filter(Boolean).includes(txt));
          if (hit) { await reply(replyMessages(hit)); continue; } // 後台設定的關鍵字回覆優先
          if (menuPages().some(p => p.cells.some(c => c.type === 'text' && c.value === txt))) continue; } // 選單上「傳送文字」的格子：交給官方帳號原本的自動回應，系統不重複回
        const t = ev.message.text.trim(), kids = kidsOf(ev.source.userId);
        const isFn = /堂數|上課卡|剩|餘額|請假|課表|上課時間|出席|出缺|紀錄|影片|影音|video|youtube|報到|綁定/i.test(t), wantMenu = /^(選單|功能|功能選單|menu|help|\?|？)$/i.test(t);
        if (/^您好，我想詢問/.test(t)) { // 從課表按「諮詢」帶進來的訊息：回覆已收到，並通知管理員由真人回覆
          const last = askSeen.get(ev.source.userId) || 0; askSeen.set(ev.source.userId, Date.now());
          if (Date.now() - last > 10 * 60e3) await reply([{ type: 'text', text: '已收到您的訊息，老師看到後會盡快回覆您 🙏' }]);
          if (cfgOn('諮詢通知管理員')) { const who = (get('SELECT line_name n FROM bindings WHERE user_id=?', ev.source.userId) || {}).n || '', to = all("SELECT user_id FROM admins WHERE active=1 AND role='owner'").map(r => r.user_id).filter(u => u !== ev.source.userId);
            if (to.length) await lineMsg('multicast', { to, messages: [flexMsg('💬 家長諮詢｜' + t.slice(0, 60), [flexBubble({ color: C.INK, title: '家長諮詢', name: who || (kids.length ? kids.map(k => k.name).join('、') + ' 的家長' : '尚未綁定的訪客'), rows: [['學生', kids.map(k => k.name).join('、')], ['內容', t.slice(0, 300)]], note: '請到 LINE 官方帳號管理後台的聊天室回覆。', noteColor: C.SUB })])] }); }
          continue;
        }
        if (/租借|租教室|場地|借教室/.test(t)) { await reply([flexMsg('教室租借：點「我要租教室」選擇時段', [flexBubble({ color: C.INFO, title: '教室租借', note: cfgOn('開放教室租借') ? '可以線上查看開放時段並預約，送出後我們會盡快確認。' : '目前沒有開放線上租借，請直接留言給我們。', noteColor: C.INK, btn: ['我要租教室', 'rent'] })])]); continue; }
        if (!isFn && !wantMenu) continue; // 一般聊天：不自動回覆，留給真人回（下方已有圖文選單）
        if (!kids.length) { await reply([menuFlex('您尚未綁定學生，請點「綁定學生」並輸入教室提供的綁定碼。')]); continue; }
        if (/請假/.test(t)) {
          await reply([flexMsg('請假：請點「我要請假」選擇課程', kids.map(s => { const rs = all("SELECT s.date,s.start,COALESCE(c.name,s.course_id) course FROM leaves l JOIN sessions s ON s.id=l.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE l.student_id=? AND l.status<>'取消' AND s.date>=? ORDER BY s.date,s.start LIMIT 5", s.id, today());
            return flexBubble({ color: C.WARN, title: '請假', name: s.name, rows: rs.map(r => [r.date.slice(5), r.start + ' ' + r.course + '｜已請假']), note: rs.length ? '' : '目前沒有已登記的請假。要請假請點下方按鈕，選擇課程即可。', noteColor: C.SUB, btn: ['我要請假', 'leave'] }); }))]);
          continue;
        }
        if (/課表|上課時間|課程|幾點/.test(t)) {
          const end = addDays(today(), 14);
          await reply([flexMsg('近期課表', kids.map(s => { const mine = all('SELECT course_id FROM enrollments WHERE student_id=?', s.id).map(r => r.course_id);
            const rs = all("SELECT s.*,COALESCE(c.name,s.course_id) course FROM sessions s LEFT JOIN courses c ON c.id=s.course_id WHERE s.date>=? AND s.date<=? AND s.status<>'已結算' ORDER BY s.date,s.start", today(), end).filter(x => !mine.length || mine.includes(x.course_id)).slice(0, 8);
            return flexBubble({ color: C.INFO, title: '近期課表', name: s.name, rows: rs.map(r => [r.date.slice(5) + '（' + '日一二三四五六'[new Date(r.date + 'T00:00:00Z').getUTCDay()] + '）', r.start + ' ' + r.course + (r.status === '停課' ? '｜停課' : '')]), note: rs.length ? '' : '未來兩週沒有課程', noteColor: C.SUB, btn: ['查看完整課表', 'schedule'] }); }))]);
          continue;
        }
        if (/堂數|上課卡|剩|餘額/.test(t)) {
          await reply([flexMsg(kids.map(s => s.name + ' 剩餘 ' + totalRemain(s.id) + ' 堂').join('、'), kids.map(s => { const remain = totalRemain(s.id); return flexBubble({
            color: C.BRAND, title: '上課卡', name: s.name, rows: validCards(s.id).map(c => [cardLabel(c), c.remain + ' / ' + c.total + ' 堂' + (c.expire ? '｜到期 ' + c.expire : '')]),
            big: { label: '剩餘堂數', value: remain, unit: '堂', color: remain <= cfgNum('低堂數門檻', 2) ? C.WARN : C.BRAND }, note: remain <= 0 ? '目前沒有可用的上課卡' : '', btn: ['查看上課卡', 'card'] }); }))]);
          continue;
        }
        if (/出席|出缺|紀錄/.test(t)) {
          await reply([flexMsg('最近出席紀錄', kids.map(s => { const rs = all("SELECT a.status,s.date,COALESCE(c.name,s.course_id) course FROM attendance a JOIN sessions s ON s.id=a.session_id LEFT JOIN courses c ON c.id=s.course_id WHERE a.student_id=? AND a.status<>'取消' ORDER BY s.date DESC,s.start DESC LIMIT 5", s.id);
            return flexBubble({ color: C.BRAND, title: '最近出席紀錄', name: s.name, rows: rs.map(r => [r.date.slice(5), r.course + '｜' + r.status]), note: rs.length ? '' : '尚無紀錄', btn: ['查看完整紀錄', 'attendance'] }); }))]);
          continue;
        }
        if (/影片|影音|視頻|video|youtube/i.test(t)) {
          const seen = new Set(), list = [];
          kids.forEach(s => videosFor(s.id).forEach(v => { if (!seen.has(v.id)) { seen.add(v.id); list.push({ ...v, who: v.personal ? s.name : '' }); } }));
          list.sort((a, b) => a.date < b.date ? 1 : -1);
          await reply([list.length ? flexMsg('🎬 影片｜' + list.slice(0, 3).map(v => v.title).join('、'), list.slice(0, 10).map(videoBubble))
            : flexMsg('目前沒有影片', [flexBubble({ color: C.BRAND, title: '影片', note: '目前還沒有影片，老師上傳後會通知您。', noteColor: C.SUB })])]);
          continue;
        }
        await reply([menuFlex()]);
      } catch (e) { console.error('webhook', e.message); }
    }
    return true;
  }

  maintenance();
  loadBotInfo();
  return { api, webhook, db, maintenance, qrToken, flush: () => flush(), all, get, run };
}
