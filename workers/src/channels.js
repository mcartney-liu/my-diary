// 📡 频道 ↔ 官方知识库（一期）—— 设计见 docs/channel-official-kb-design.md
// 每个频道背后有一个官方知识库（user_id='system'，所有人共享、只读）
// 流程：抓原生 RSS / Unsplash → 去重初筛 → 小麦整理一次（中文要点 + 分类 + 质量分）→ ≥0.7 进官方库（每频道每天最多 5 篇）
// 用户「收进我的《X》」= 复制官方条目到他自己的库 + 用向量找相关日记连上（不调大模型）
// 依赖由 index.js 传进来（deps），避免循环引用

const SYSTEM_UID = 'system';
const DAILY_OFFICIAL_CAP = 5;      // 每频道每天最多进官方库几篇
const PER_RUN_ORGANIZE = 3;        // 每次定时任务最多让小麦整理几篇（控制子请求和成本）
const QUALITY_AUTO = 0.7;          // ≥ 自动进官方库
const QUALITY_SHOW = 0.5;          // 0.5–0.7：频道里能看到，等人工抽查；< 0.5 不显示
const INPUT_MAX = 6000;            // 给小麦的原文摘要最多多少字
const POOL_DAYS = 7;               // 原文摘要 7 天后清除（只留我们自己写的要点）

export const CHANNELS = [
  { key: 'self', name: '思想与自我', icon: '🧠', desc: '停下来，问问自己', categories: ['认识自我', '关系', '时间与意义', '情绪'],
    sources: ['https://aeon.co/feed.rss', 'https://www.themarginalian.org/feed/'] },
  { key: 'longread', name: '好文章', icon: '📖', desc: '值得花 10 分钟读完的长文', categories: ['人物', '社会', '生活', '故事'],
    sources: ['https://longreads.com/feed/'] },
  { key: 'books', name: '文学与书', icon: '📚', desc: '好书、书评、作家', categories: ['想读', '书评', '写作', '作家'],
    sources: ['https://lithub.com/feed/'] },
  { key: 'space', name: '建筑与空间', icon: '🏛️', desc: '好设计怎样塑造生活', categories: ['住宅', '公共空间', '城市', '材料'],
    sources: ['https://www.archdaily.cn/cn/feed', 'https://www.archdaily.cn/rss', 'https://monocle.com/feed/'] },
  { key: 'science', name: '科学与世界', icon: '🔭', desc: '科学家在想什么', categories: ['宇宙', '生命', '心智', '数学'],
    sources: ['https://www.quantamagazine.org/feed/'] },
  { key: 'photo', name: '摄影 · 光与瞬间', icon: '📷', desc: '构图、光线、好照片背后的故事', categories: ['光线', '构图', '街头', '人物', '自然'],
    sources: ['https://aperture.org/feed/', 'https://www.magnumphotos.com/feed/'], unsplash: true },
  // 《心理》不单独抓源：各频道里小麦判断为心理 / 自我成长的好文章自动汇进来
  { key: 'psy', name: '心理', icon: '🌱', desc: '情绪、关系、自我成长 · 从各频道汇集', categories: ['情绪', '关系', '自我', '习惯'],
    sources: [], aggregate: true },
];
const CH = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));
const FETCH_CHANNELS = CHANNELS.filter((c) => !c.aggregate);
function psyCategory(o) {
  const t = `${o.title_zh} ${o.one_line} ${(o.points || []).join(' ')}`;
  if (/(关系|亲密|伴侣|恋爱|朋友|父母|孩子|家庭|婚姻|孤独)/.test(t)) return '关系';
  if (/(习惯|睡眠|拖延|专注|运动|作息|自律)/.test(t)) return '习惯';
  if (/(情绪|焦虑|抑郁|悲伤|愤怒|压力|恐惧|快乐|幸福)/.test(t)) return '情绪';
  return '自我';
}
const UNSPLASH_QUERIES = [['light', '光线'], ['street photography', '街头'], ['portrait', '人物'], ['landscape', '自然'], ['minimal composition', '构图']];
const BLACKLIST = /(八卦|明星|绯闻|促销|优惠|打折|折扣|秒杀|彩票|比分|股价|涨停|跌停|giveaway|sponsored|deal of the day|\bsale\b|coupon|horoscope)/i;

// ---------- 小工具 ----------
function bjDay(ts = Date.now(), offsetDays = 0) {
  return new Date(ts + 8 * 3600_000 - offsetDays * 86400_000).toISOString().slice(0, 10);
}
function hashId(prefix, s) {
  let h = 2166136261;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  let h2 = 5381;
  for (const c of String(s)) h2 = ((h2 * 33) ^ c.codePointAt(0)) >>> 0;
  return prefix + h.toString(36) + h2.toString(36);
}
function normLink(u) {
  try { const x = new URL(u); x.hash = ''; ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach((k) => x.searchParams.delete(k)); return x.toString().replace(/\/$/, ''); }
  catch { return String(u || ''); }
}
function isZh(s) { return /[\u4e00-\u9fa5]/.test(String(s || '')); }
function uuid() { return crypto.randomUUID(); }
async function readBody(request) { try { return await request.json(); } catch { return {}; } }
async function sha(url, init, ms = 5000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(t); }
}

// ---------- 表结构（运行时补齐，和现有 ensureNewsPool 同一个思路）----------
let SCHEMA_READY = false;
export async function ensureChannelSchema(env) {
  if (SCHEMA_READY) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS channel_items (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL, day TEXT NOT NULL, first_seen INTEGER NOT NULL, pub_ts INTEGER,
    title_orig TEXT, title_zh TEXT, link TEXT, source TEXT, lang TEXT,
    image TEXT, image_credit TEXT, image_credit_url TEXT,
    summary_raw TEXT, one_line TEXT, points TEXT, why TEXT, category TEXT, quality REAL,
    kind TEXT DEFAULT 'article', status TEXT NOT NULL DEFAULT 'new', official_page_id TEXT, psy INTEGER DEFAULT 0)`).run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_channel_items_ch ON channel_items(channel, status, first_seen)').run();
  // 已有表补列：列已存在会报错，忽略即可
  const alters = [
    'ALTER TABLE wiki_knowledge_bases ADD COLUMN channel TEXT',
    'ALTER TABLE channel_items ADD COLUMN digest TEXT',
    'ALTER TABLE channel_items ADD COLUMN legacy_id TEXT',
    'ALTER TABLE channel_items ADD COLUMN redo_tried INTEGER DEFAULT 0',
    'ALTER TABLE wiki_pages ADD COLUMN source_item_id TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN source_url TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN source_name TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN source_lang TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN cover_url TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN cover_credit TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN quality REAL',
    'ALTER TABLE wiki_pages ADD COLUMN review_status TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN origin_page_id TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN origin_kb_id TEXT',
    'ALTER TABLE wiki_pages ADD COLUMN diary_refs TEXT',
  ];
  for (const sql of alters) { try { await env.DB.prepare(sql).run(); } catch { /* 已有 */ } }
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_wiki_pages_origin ON wiki_pages(kb_id, origin_page_id)').run(); } catch {}
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_channel_items_legacy ON channel_items(legacy_id)').run(); } catch {}
  SCHEMA_READY = true;
}

// 官方库：每个频道一个，user_id='system'，分类按 CHANNELS 预设
async function ensureOfficialKb(env, ch) {
  const c = CH[ch];
  const slug = 'official-' + ch;
  const ex = await env.DB.prepare('SELECT id FROM wiki_knowledge_bases WHERE user_id=? AND slug=?').bind(SYSTEM_UID, slug).first();
  if (ex) return ex.id;
  const now = Date.now();
  const id = uuid();
  await env.DB.prepare('INSERT INTO wiki_knowledge_bases (id, user_id, slug, title, description, is_official, channel, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(id, SYSTEM_UID, slug, `${c.icon} ${c.name}`, `MyDiary 官方知识库 · 小麦每天从「${c.name}」频道挑选、整理`, 1, ch, now, now).run();
  await createCategories(env, id, SYSTEM_UID, c.categories, now);
  return id;
}
async function createCategories(env, kbId, uid, names, now) {
  let i = 0;
  for (const name of names) {
    await env.DB.prepare('INSERT OR IGNORE INTO wiki_categories (id, kb_id, user_id, name, slug, sort_order, extract_hints, page_format, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(uuid(), kbId, uid, name, 'c' + i, i * 10, '', '', now, now).run();
    i++;
  }
}
async function categoryMap(env, kbId) {
  const r = await env.DB.prepare('SELECT id, name FROM wiki_categories WHERE kb_id=? ORDER BY sort_order').bind(kbId).all();
  const byName = {}, byId = {};
  for (const x of r.results || []) { byName[x.name] = x.id; byId[x.id] = x.name; }
  return { byName, byId, list: (r.results || []).map((x) => x.name) };
}
// 用户自己的「我的《X》」：第一次收进时自动建，分类复制官方库
async function ensureMyKb(env, uid, ch) {
  const c = CH[ch];
  const ex = await env.DB.prepare('SELECT id, title FROM wiki_knowledge_bases WHERE user_id=? AND channel=?').bind(uid, ch).first();
  if (ex) return ex.id;
  const now = Date.now();
  const id = uuid();
  await env.DB.prepare('INSERT INTO wiki_knowledge_bases (id, user_id, slug, title, description, is_official, channel, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(id, uid, 'my-' + ch, `${c.icon} ${c.name}`, `从「${c.name}」频道收下的内容，连着你的日记`, 0, ch, now, now).run();
  await createCategories(env, id, uid, c.categories, now);
  return id;
}

// ---------- 抓源 ----------
// 旧「今日灵感」频道的中文来源并进新频道（少数派 / 知乎日报 / 果壳 / 国家地理 / 豆瓣…），统一走小麦整理
const LEGACY_ENV = { longread: ['NEWS_SOURCES_ARTICLE'], science: ['NEWS_SOURCES_SCIENCE', 'NEWS_SOURCES_NATURE'], books: ['NEWS_SOURCES_CULTURE'] };
const splitUrls = (v) => String(v || '').split(/[,\n]/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s));
function sourcesFor(env, ch) {
  const override = splitUrls(env['CHANNEL_SOURCES_' + ch.toUpperCase()]);
  if (override.length) return override;
  // 旧频道的中文源不再直接并进来：旧频道照常抓、照常显示，好文章由 promoteFromChannels() 升格进专栏
  return CH[ch].sources;
}
async function fetchRssItems(env, ch, deps) {
  const urls = sourcesFor(env, ch);
  const res = await Promise.allSettled(urls.map((u) => deps.fetchNewsSource(env, u)));
  const items = [], errors = [];
  res.forEach((r, i) => {
    if (r.status !== 'fulfilled') { errors.push(new URL(urls[i]).hostname + ': ' + (r.reason?.message || r.reason)); return; }
    for (const n of r.value.items || []) {
      if (!n.title || !n.link) continue;
      items.push({ ...n, source: n.source || new URL(urls[i]).hostname.replace(/^www\./, '') });
    }
  });
  return { items, errors };
}
async function fetchUnsplash(env) {
  if (!env.UNSPLASH_ACCESS_KEY) return [];
  const [q, cat] = UNSPLASH_QUERIES[new Date().getUTCHours() % UNSPLASH_QUERIES.length];
  const url = `https://api.unsplash.com/photos/random?count=2&orientation=landscape&content_filter=high&query=${encodeURIComponent(q)}`;
  const r = await sha(url, { headers: { Authorization: 'Client-ID ' + env.UNSPLASH_ACCESS_KEY, 'Accept-Version': 'v1' } });
  if (!r.ok) throw new Error('unsplash HTTP ' + r.status);
  const arr = await r.json();
  const utm = 'utm_source=mydiary&utm_medium=referral';
  return (Array.isArray(arr) ? arr : []).map((p) => ({
    id: 'u' + p.id,
    title: String(p.alt_description || p.description || 'Untitled').slice(0, 120),
    link: (p.links?.html || '') + (p.links?.html?.includes('?') ? '&' : '?') + utm,
    // Unsplash 支持 imgix 参数：限宽 1200、自动 webp、质量 75，比 regular 原图小很多、加载快
    image: p.urls?.raw ? `${p.urls.raw}&w=1200&q=75&auto=format&fit=max` : (p.urls?.regular || ''),
    credit: p.user?.name || '',
    creditUrl: (p.user?.links?.html || '') + '?' + utm,
    download: p.links?.download_location || '',
    category: cat,
  })).filter((p) => p.image);
}
// 没有配图的文章：读原文页开头找 og:image（只读前 80KB，失败就算了）
async function ogImage(url) {
  try {
    const r = await sha(url, { headers: { 'User-Agent': 'MyDiary/1.0 (+https://callmydiary.online)', Accept: 'text/html' } }, 4000);
    if (!r.ok) return '';
    const html = (await r.text()).slice(0, 80000);
    const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    return m && /^https?:\/\//.test(m[1]) ? m[1] : '';
  } catch { return ''; }
}

// RSS 摘要太短（很多源只给一两句）：读原文页，粗提正文文字给小麦看（只用来整理，不存原文）
async function articleText(url, diag) {
  try {
    const r = await sha(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' } }, 8000);
    if (diag) diag.fetch = 'HTTP ' + r.status;
    if (!r.ok) return '';
    let html = (await r.text()).slice(0, 400000);
    html = html.replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|figure)[\s\S]*?<\/\1>/gi, ' ');
    const art = html.match(/<article[\s\S]*?<\/article>/i)?.[0] || html.match(/<main[\s\S]*?<\/main>/i)?.[0] || html;
    const paras = [...art.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, "'").replace(/&#8220;|&#8221;|&ldquo;|&rdquo;|&quot;/g, '"').replace(/&#\d+;/g, '').replace(/\s+/g, ' ').trim())
      .filter((t) => t.length >= 40);
    const out = paras.join('\n').slice(0, 6000);
    if (diag) diag.fetch += ` · ${paras.length} 段 ${out.length} 字`;
    return out;
  } catch (e) { if (diag) diag.fetch = '失败：' + (e?.name === 'AbortError' ? '超时' : (e?.message || e)); return ''; }
}
// 正文拿全：RSS 自带够长就直接用；否则读原文页
async function ensureFullText(n, deps, diag) {
  const own = deps.newsPlain(n.summary || '');
  diag.rss = own.length;
  if (own.length >= 1500) { diag.fetch = 'RSS 自带全文'; return own; }
  const full = await articleText(n.link, diag);
  return full.length > own.length ? full : own;
}

// ---------- 小麦整理：两次调用（① 判断 + 要点  ② 导读），避免一次写太长被截断 ----------
const MIN_BODY = 800;      // 正文少于这个字数：不写导读，只留在频道 / 栏目页，不进专栏首页
const MIN_DIGEST = 300;    // 导读少于这个字数：视为不合格
async function organize(env, ch, item, deps, diag = {}) {
  const c = CH[ch];
  const body = deps.newsPlain(item.body || item.summary || '').replace(/[ \t]+/g, ' ').slice(0, INPUT_MAX);
  diag.body = body.length;
  const sys1 = deps.xiaomaiSystem('news', { extra: `你在为「${c.name}」专栏整理一篇文章。只输出 JSON，不要其他文字：
{"title":"中文标题（英文就翻译，30 字以内）","one_line":"一句话说清这篇讲什么（40 字以内）","points":["要点，每条 40 字以内，3~5 条"],"why":"为什么值得读（40 字以内）","category":"只能从这些里选一个：${c.categories.join(' / ')}","quality":0到1之间的小数,"psy":true或false}
规则：
- 要点只写原文里明确有的内容，不推测、不补充数字和细节
- quality：耐读不过期、和生活/审美/自我有关、有信息量 → 0.7 以上；八卦、促销、突发新闻、产品发布、活动通知 → 0.3 以下；正文太少看不出好坏 → 0.5
- psy：文章主要在讲情绪、心理、亲密关系、自我成长时为 true
- 用中文写，语气平实` });
  const raw1 = await deps.callLLM(env, [
    { role: 'system', content: sys1 },
    { role: 'user', content: `标题：${item.title}\n来源：${item.source || ''}\n正文：${body.slice(0, 3500) || '（无）'}` },
  ], 1600);
  diag.ai1 = String(raw1 || '').length;
  const j = deps.parseLLMJson(raw1);
  if (!j || !j.title) { diag.fail = '第一步解析失败'; return null; }
  const cat = c.categories.includes(j.category) ? j.category : c.categories[0];
  const q = Math.max(0, Math.min(1, Number(j.quality)));
  const o = {
    title_zh: String(j.title).slice(0, 60),
    one_line: String(j.one_line || '').slice(0, 80),
    digest: '',
    points: (Array.isArray(j.points) ? j.points : []).map((p) => String(p).slice(0, 80)).filter(Boolean).slice(0, 5),
    why: String(j.why || '').slice(0, 80),
    category: cat,
    quality: Number.isFinite(q) ? q : 0.5,
    psy: j.psy === true,
  };
  // ② 导读：正文够长、质量过线才写（省额度）
  if (body.length >= MIN_BODY && o.quality >= QUALITY_SHOW) {
    const sys2 = deps.xiaomaiSystem('news', { extra: `给这篇文章写一段中文导读，400~600 字，分 3~4 段，段落之间空一行。
要求：用自己的话讲清作者在讲什么、关键的例子或故事、作者的结论；像一个认真读完的朋友在转述，不要逐句翻译，不要列表，不要小标题。
只写原文里有的内容，不编造人名、数字和细节。直接输出导读正文，不要任何前言。` });
    const raw2 = await deps.callLLM(env, [
      { role: 'system', content: sys2 },
      { role: 'user', content: `标题：${item.title}\n\n${body}` },
    ], 1600);
    const d = String(raw2 || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^\s*(导读[:：]?)\s*/, '').trim();
    diag.ai2 = d.length;
    o.digest = d.length >= MIN_DIGEST ? d.slice(0, 1400) : '';
    if (!o.digest) diag.fail = d ? `导读太短（${d.length} 字）` : '导读为空';
  } else {
    diag.fail = body.length < MIN_BODY ? `正文太短（${body.length} 字），没写导读` : `质量 ${o.quality} 不够，没写导读`;
  }
  diag.digest = o.digest.length;
  return o;
}
async function organizePhoto(env, item, deps) {
  // 照片：只翻译 / 改写图片说明，不编造拍摄参数
  const raw = await deps.callLLM(env, [
    { role: 'system', content: deps.xiaomaiSystem('news', { extra: '把这张照片的英文说明改写成一句中文标题（20 字以内），只根据说明，不编造地点和细节。只输出 JSON：{"title":"..."}' }) },
    { role: 'user', content: item.title },
  ], 120);
  const j = deps.parseLLMJson(raw);
  return String(j?.title || '').slice(0, 40) || '今日一图';
}

function pageContent(o, item) {
  const pts = (o.points || []).map((p) => '- ' + p).join('\n');
  return [
    o.one_line ? '> ' + o.one_line : '',
    o.digest ? '## 小麦导读\n' + o.digest : '',
    pts ? '## 要点\n' + pts : '',
    o.why ? '## 为什么值得读\n' + o.why : '',
    `来源：${item.source || ''}${item.link ? ` · [看原文](${item.link})` : ''}`,
  ].filter(Boolean).join('\n\n');
}

// 写一条官方库页面；同名已存在返回 null
async function writeOfficialPage(env, kbId, cats, o, n, review, deps) {
  const now = Date.now();
  const pageId = uuid();
  const ins = await env.DB.prepare(`INSERT OR IGNORE INTO wiki_pages (id, kb_id, user_id, category_id, title, content, summary, is_system, created_at, updated_at,
      source_item_id, source_url, source_name, source_lang, cover_url, quality, review_status) VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)`)
    .bind(pageId, kbId, SYSTEM_UID, cats.byName[o.category] || null, o.title_zh, pageContent(o, n), o.one_line, now, now,
      n._id, n.link, String(n.source || '').slice(0, 60), isZh(n.title) ? 'zh' : 'en', n.image || null, o.quality, review).run();
  if (!ins.meta?.changes) return null;
  try { await deps.refreshPageVector(env, pageId); } catch {}
  return pageId;
}

// ---------- 刷新一个频道 ----------
export async function refreshChannel(env, ch, deps) {
  await ensureChannelSchema(env);
  const c = CH[ch];
  if (!c) return { ok: false, error: 'unknown channel' };
  if (c.aggregate) { await ensureOfficialKb(env, ch); return { ok: true, channel: ch, note: '《心理》不单独抓源，由其他频道的心理类好文章汇入', fetched: 0, fresh: 0, organized: 0, official: 0, errors: [] }; }
  const kbId = await ensureOfficialKb(env, ch);
  const cats = await categoryMap(env, kbId);
  const today = bjDay();
  const now = Date.now();
  const log = { channel: ch, fetched: 0, fresh: 0, organized: 0, official: 0, errors: [] };

  // 1. 抓源
  const { items, errors } = await fetchRssItems(env, ch, deps);
  log.errors.push(...errors);
  log.fetched = items.length;

  // 2. 去重：按归一化链接
  const keyed = items.map((n) => ({ ...n, _id: hashId('c', ch + '|' + normLink(n.link)) }));
  const ids = [...new Set(keyed.map((k) => k._id))];
  const seen = new Set();
  for (let k = 0; k < ids.length; k += 50) {
    const part = ids.slice(k, k + 50);
    const r = await env.DB.prepare(`SELECT id FROM channel_items WHERE id IN (${part.map(() => '?').join(',')})`).bind(...part).all();
    for (const x of r.results || []) seen.add(x.id);
  }
  const uniq = [];
  const titleSeen = new Set();
  for (const n of keyed) {
    if (seen.has(n._id)) continue;
    const tk = n.title.replace(/\s/g, '').slice(0, 20).toLowerCase();
    if (titleSeen.has(tk)) continue;
    titleSeen.add(tk); seen.add(n._id); uniq.push(n);
  }
  // 3. 初筛（不调 AI）：黑名单 / 太旧（超过 60 天）/ 没标题
  const fresh = uniq.filter((n) => !BLACKLIST.test(n.title) && !(n.published && now - n.published > 60 * 86400_000));
  log.fresh = fresh.length;

  // 今天已经进了几篇官方库
  const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_items WHERE channel=? AND day=? AND status='official'").bind(ch, today).first();
  let officialToday = cnt?.n || 0;

  // 4. 小麦整理（每次最多 PER_RUN_ORGANIZE 篇，新的优先）
  fresh.sort((a, b) => (b.published || 0) - (a.published || 0));
  for (const n of fresh.slice(0, PER_RUN_ORGANIZE)) {
    let o = null;
    const diag = { title: String(n.title).slice(0, 40) };
    n.body = await ensureFullText(n, deps, diag);
    try { o = await organize(env, ch, n, deps, diag); } catch (e) { diag.fail = 'AI 出错：' + e.message; log.errors.push('organize: ' + e.message); }
    (log.items = log.items || []).push(diag);
    const base = [n._id, ch, today, now, Number(n.published) > 0 ? Number(n.published) : null,
      String(n.title).slice(0, 200), n.link, String(n.source || '').slice(0, 60), isZh(n.title) ? 'zh' : 'en'];
    if (!o) {
      await env.DB.prepare('INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, pub_ts, title_orig, link, source, lang, summary_raw, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .bind(...base, String(n.body || '').slice(0, 6000), 'error').run();
      continue;
    }
    log.organized++;
    let image = n.image || '';
    // 进专栏（官方库）：质量过线 + 有导读（正文 ≥800 字才写得出）
    const goOfficial = o.quality >= QUALITY_AUTO && !!o.digest && officialToday < DAILY_OFFICIAL_CAP;
    if (!image && o.quality >= QUALITY_SHOW) image = await ogImage(n.link);
    const status = goOfficial ? 'official' : o.quality >= QUALITY_SHOW ? 'review' : 'low';
    let pageId = null;
    if (goOfficial) {
      pageId = await writeOfficialPage(env, kbId, cats, o, { ...n, image }, 'auto', deps);
      if (pageId) {
        officialToday++; log.official++;
        if (o.psy && ch !== 'psy') {
          try {
            const psyKb = await ensureOfficialKb(env, 'psy');
            const psyCats = await categoryMap(env, psyKb);
            const pp = await writeOfficialPage(env, psyKb, psyCats, { ...o, category: psyCategory(o) }, { ...n, image }, 'auto', deps);
            if (pp) log.psy = (log.psy || 0) + 1;
          } catch (e) { log.errors.push('psy: ' + e.message); }
        }
      }
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, pub_ts, title_orig, link, source, lang,
        title_zh, one_line, points, why, category, quality, image, summary_raw, status, official_page_id, psy, digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(...base, o.title_zh, o.one_line, JSON.stringify(o.points), o.why, o.category, o.quality, image || null,
        String(n.body || '').slice(0, 6000), pageId ? 'official' : (status === 'official' ? 'review' : status), pageId, o.psy ? 1 : 0, o.digest || null).run();
  }

  // 5. 摄影：Unsplash 每日一图（频道里展示，带署名；不进官方库）
  if (c.unsplash) {
    try {
      const photos = await fetchUnsplash(env);
      for (const p of photos) {
        const id = 'u' + hashId('', p.id);
        const ex = await env.DB.prepare('SELECT id FROM channel_items WHERE id=?').bind(id).first();
        if (ex) continue;
        let title = '今日一图';
        try { title = await organizePhoto(env, p, deps); } catch {}
        await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, title_orig, title_zh, link, source, lang, image, image_credit, image_credit_url,
            category, quality, kind, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .bind(id, ch, today, now, p.title, title, p.link, 'Unsplash', 'en', p.image, p.credit, p.creditUrl, p.category, 0.8, 'photo', 'shown').run();
        // Unsplash API 规范：照片被使用时调用 download_location 统计
        if (p.download) sha(p.download, { headers: { Authorization: 'Client-ID ' + env.UNSPLASH_ACCESS_KEY } }, 4000).catch(() => {});
      }
    } catch (e) { log.errors.push('unsplash: ' + e.message); }
  }
  try { await deps.dblog(env, 'channel', 'REFRESH', log); } catch {}
  return { ok: true, ...log };
}

// 定时任务：每次只刷一个频道（按小时轮转，每个频道每 6 小时一次），避免一次调用子请求太多
export async function refreshChannelsCron(env, deps) {
  try {
    await ensureChannelSchema(env);
    // 每小时刷 2 个频道（每个频道约 3 小时一轮），保证「今天的流」每天有新内容
    // 每小时：刷 1 个专栏自己的源（约 6 小时一轮）+ 从频道里升格 2 篇好文章（中文、有原文，最主要的内容来源）
    const h = new Date().getUTCHours();
    const ch = FETCH_CHANNELS[h % FETCH_CHANNELS.length].key;
    const r = [await refreshChannel(env, ch, deps).catch((e) => ({ ok: false, channel: ch, error: e.message }))];
    r.push(await promoteFromChannels(env, deps, 2).catch((e) => ({ ok: false, error: e.message })));
    // 原文摘要 7 天后清除，只留我们自己写的要点
    await env.DB.prepare('UPDATE channel_items SET summary_raw=NULL WHERE day < ? AND summary_raw IS NOT NULL').bind(bjDay(Date.now(), POOL_DAYS)).run();
    return r;
  } catch (e) { console.error('[channels] cron fail:', e.message); return { ok: false, error: e.message }; }
}

// ---------- 接口 ----------
// 原文选读：中文源给原文（最多 2500 字，保留 [[img:]] 图片）；英文源只给前 3 段（节选）
function bodyExcerpt(r) {
  const raw = String(r.summary_raw || '');
  if (!raw) return '';
  if (r.kind === 'photo') return raw.replace(/\[\[img:[^\]]*\]\]/g, '').trim().slice(0, 1500);   // 照片：图片说明原文
  if (r.lang === 'zh') return raw.slice(0, 2500);
  const paras = raw.replace(/\[\[img:[^\]]*\]\]/g, '').split(/\n+/).map((t) => t.trim()).filter(Boolean);
  const out = [];
  for (const t of paras) { out.push(t); if (out.join('').length > 900 || out.length >= 5) break; }
  return out.join('\n');
}
function itemOut(r, collected) {
  let points = [];
  try { points = JSON.parse(r.points || '[]'); } catch {}
  return {
    id: r.id, channel: r.channel, kind: r.kind || 'article',
    title: r.title_zh || r.title_orig, title_orig: r.title_orig, one_line: r.one_line || '', digest: r.digest || '', points, why: r.why || '',
    body: bodyExcerpt(r),
    category: r.category || '', link: r.link || '', source: r.source || '', lang: r.lang || '',
    image: r.image || '', image_credit: r.image_credit || '', image_credit_url: r.image_credit_url || '',
    official_page_id: r.official_page_id || null, status: r.status, ts: r.pub_ts || r.first_seen, day: r.day,
    collected: !!collected,
    read_mins: Math.max(3, Math.round((String(r.digest || '').length * 6) / 400)), channel_name: CH[r.channel]?.name || '',
  };
}
async function myKbId(env, uid, ch) {
  const r = await env.DB.prepare('SELECT id FROM wiki_knowledge_bases WHERE user_id=? AND channel=?').bind(uid, ch).first();
  return r?.id || null;
}
async function collectedSet(env, uid, ch) {
  const kb = await myKbId(env, uid, ch);
  if (!kb) return new Set();
  const r = await env.DB.prepare('SELECT origin_page_id FROM wiki_pages WHERE kb_id=? AND origin_page_id IS NOT NULL').bind(kb).all();
  return new Set((r.results || []).map((x) => x.origin_page_id));
}

// GET /api/channels —— 频道广场：每个频道的官方条数、我的条数、封面
export async function handleChannels(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  await ensureChannelSchema(env);
  const off = await env.DB.prepare("SELECT k.channel, COUNT(p.id) AS n FROM wiki_knowledge_bases k LEFT JOIN wiki_pages p ON p.kb_id=k.id WHERE k.user_id=? AND k.channel IS NOT NULL GROUP BY k.channel").bind(SYSTEM_UID).all();
  const mine = await env.DB.prepare("SELECT k.channel, COUNT(p.id) AS n FROM wiki_knowledge_bases k LEFT JOIN wiki_pages p ON p.kb_id=k.id WHERE k.user_id=? AND k.channel IS NOT NULL GROUP BY k.channel").bind(user.uid).all();
  const covers = await env.DB.prepare("SELECT channel, image FROM channel_items WHERE image IS NOT NULL AND image != '' AND status IN ('official','shown','review') AND day >= ? ORDER BY first_seen DESC LIMIT 60").bind(bjDay(Date.now(), POOL_DAYS)).all();
  const offMap = Object.fromEntries((off.results || []).map((x) => [x.channel, x.n]));
  const mineMap = Object.fromEntries((mine.results || []).map((x) => [x.channel, x.n]));
  const coverMap = {};
  for (const x of covers.results || []) if (!coverMap[x.channel]) coverMap[x.channel] = x.image;
  return deps.json({
    channels: CHANNELS.map((c) => ({ key: c.key, name: c.name, icon: c.icon, desc: c.desc, categories: c.categories,
      official: offMap[c.key] || 0, mine: mineMap[c.key] || 0, cover: coverMap[c.key] || '' })),
  });
}

// GET /api/channels/:ch —— 频道页：最近 7 天的精选（官方 + 待审）+ 今日一图
export async function handleChannelFeed(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  const ch = params.ch;
  if (!CH[ch]) return deps.json({ error: 'unknown channel' }, 404);
  await ensureChannelSchema(env);
  const sel = "SELECT * FROM channel_items WHERE channel=? AND status IN ('official','review','shown') ORDER BY COALESCE(pub_ts, first_seen) DESC LIMIT 60";
  const selPsy = "SELECT * FROM channel_items WHERE psy=1 AND status='official' ORDER BY COALESCE(pub_ts, first_seen) DESC LIMIT 60";
  const r = CH[ch].aggregate ? await env.DB.prepare(selPsy).all() : await env.DB.prepare(sel).bind(ch).all();
  let rows = r.results || [];
  // 第一次打开、池子是空的：现场刷一次（之后都走定时任务）
  if (!rows.length && !CH[ch].aggregate) {
    try { await refreshChannel(env, ch, deps); } catch (e) { console.warn('[channels] first refresh fail:', e.message); }
    rows = (await env.DB.prepare("SELECT * FROM channel_items WHERE channel=? AND status IN ('official','review','shown') ORDER BY COALESCE(pub_ts, first_seen) DESC LIMIT 60").bind(ch).all()).results || [];
  }
  const got = await collectedSet(env, user.uid, ch);
  const c = CH[ch];
  return deps.json({ channel: { key: c.key, name: c.name, icon: c.icon, desc: c.desc, categories: c.categories }, items: rows.map((x) => itemOut(x, x.official_page_id && got.has(x.official_page_id))) });
}

// 用条目向量找最相关的 1~2 篇日记（不调大模型）
async function relatedDiaries(env, uid, pageId, deps) {
  if (!pageId) return [];
  const p = await env.DB.prepare('SELECT vector FROM wiki_pages WHERE id=?').bind(pageId).first();
  if (!p?.vector) return [];
  const v = deps.jsonToFloat32(p.vector);
  const rows = (await env.DB.prepare(`SELECT e.diary_id, e.content, e.vector, d.date FROM diary_embeddings e JOIN diaries d ON d.id=e.diary_id
      WHERE e.user_id=? AND (d.deleted_at IS NULL OR d.deleted_at='') ORDER BY d.date DESC LIMIT 120`).bind(uid).all()).results || [];
  return rows.map((r) => { let s = 0; try { s = deps.cosineSimilarity(v, deps.jsonToFloat32(r.vector)); } catch {} return { diary_id: r.diary_id, date: r.date, snippet: String(r.content || '').slice(0, 70), score: s }; })
    .filter((x) => x.score >= 0.55).sort((a, b) => b.score - a.score).slice(0, 2)
    .map(({ score, ...x }) => x);
}

// GET /api/channels/item/:id —— 文章页：要点 + 已收录在官方库哪个分类 + 和你有关的日记 + 是否已收下
export async function handleChannelItem(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  await ensureChannelSchema(env);
  const r = await env.DB.prepare('SELECT * FROM channel_items WHERE id=?').bind(params.id).first();
  if (!r) return deps.json({ error: 'not found' }, 404);
  const got = await collectedSet(env, user.uid, r.channel);
  const related = r.official_page_id ? await relatedDiaries(env, user.uid, r.official_page_id, deps).catch(() => []) : [];
  const c = CH[r.channel];
  return deps.json({ item: itemOut(r, r.official_page_id && got.has(r.official_page_id)), related, official: r.official_page_id ? { name: `${c.icon} ${c.name}`, category: r.category } : null });
}

// POST /api/channels/collect { item_id } —— 收进我的《X》：复制官方条目 + 连上日记
export async function handleChannelCollect(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  await ensureChannelSchema(env);
  const { item_id, page_id } = await readBody(request);
  let pid = page_id || null, ch = null;
  if (item_id) {
    const it = await env.DB.prepare('SELECT channel, official_page_id FROM channel_items WHERE id=?').bind(item_id).first();
    if (!it) return deps.json({ error: 'not found' }, 404);
    if (!it.official_page_id) return deps.json({ error: '这篇还没收录进官方库，暂时不能收进' }, 409);
    pid = it.official_page_id; ch = it.channel;
  }
  const src = pid ? await env.DB.prepare('SELECT p.*, k.channel, c.name AS cat FROM wiki_pages p JOIN wiki_knowledge_bases k ON k.id=p.kb_id LEFT JOIN wiki_categories c ON c.id=p.category_id WHERE p.id=? AND p.user_id=?').bind(pid, SYSTEM_UID).first() : null;
  if (!src) return deps.json({ error: 'not found' }, 404);
  ch = ch || src.channel;
  const kbId = await ensureMyKb(env, user.uid, ch);
  const dup = await env.DB.prepare('SELECT id FROM wiki_pages WHERE kb_id=? AND origin_page_id=?').bind(kbId, pid).first();
  const c = CH[ch];
  if (dup) return deps.json({ ok: true, already: true, page_id: dup.id, kb: { id: kbId, title: `${c.icon} ${c.name}` } });
  const cats = await categoryMap(env, kbId);
  const related = await relatedDiaries(env, user.uid, pid, deps).catch(() => []);
  const now = Date.now();
  const id = uuid();
  // 同名（用户自己写过同标题的页）就加个后缀，避免 UNIQUE(kb_id, title)
  let title = src.title;
  const same = await env.DB.prepare('SELECT id FROM wiki_pages WHERE kb_id=? AND title=?').bind(kbId, title).first();
  if (same) title = title + '（收自官方）';
  await env.DB.prepare(`INSERT INTO wiki_pages (id, kb_id, user_id, category_id, title, content, summary, vector, is_system, created_at, updated_at,
      origin_page_id, origin_kb_id, source_url, source_name, source_lang, cover_url, diary_refs) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)`)
    .bind(id, kbId, user.uid, cats.byName[src.cat] || null, title, src.content, src.summary, src.vector, now, now,
      pid, src.kb_id, src.source_url, src.source_name, src.source_lang, src.cover_url, JSON.stringify(related)).run();
  await env.DB.prepare('UPDATE wiki_knowledge_bases SET updated_at=? WHERE id=?').bind(now, kbId).run();
  return deps.json({ ok: true, page_id: id, kb: { id: kbId, title: `${c.icon} ${c.name}` }, category: src.cat || '', title, summary: src.summary || '', content: src.content, related });
}

// GET /api/channels/:ch/official?category= —— 官方库（只读），带「已收下」标记
export async function handleChannelOfficial(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  const ch = params.ch;
  if (!CH[ch]) return deps.json({ error: 'unknown channel' }, 404);
  await ensureChannelSchema(env);
  const kbId = await ensureOfficialKb(env, ch);
  const cats = await categoryMap(env, kbId);
  const cat = new URL(request.url).searchParams.get('category');
  let sql = "SELECT id, category_id, title, summary, source_name, source_url, source_lang, cover_url, created_at FROM wiki_pages WHERE kb_id=? AND (review_status IS NULL OR review_status != 'rejected')";
  const binds = [kbId];
  if (cat && cats.byName[cat]) { sql += ' AND category_id=?'; binds.push(cats.byName[cat]); }
  sql += ' ORDER BY created_at DESC LIMIT 100';
  const rows = (await env.DB.prepare(sql).bind(...binds).all()).results || [];
  const counts = (await env.DB.prepare('SELECT category_id, COUNT(*) AS n FROM wiki_pages WHERE kb_id=? GROUP BY category_id').bind(kbId).all()).results || [];
  const total = counts.reduce((s, x) => s + x.n, 0);
  const week = (await env.DB.prepare('SELECT COUNT(*) AS n FROM wiki_pages WHERE kb_id=? AND created_at >= ?').bind(kbId, Date.now() - 7 * 86400_000).first())?.n || 0;
  const got = await collectedSet(env, user.uid, ch);
  const c = CH[ch];
  return deps.json({
    kb: { id: kbId, title: `${c.icon} ${c.name}`, total, week, categories: cats.list.map((n) => ({ name: n, count: counts.find((x) => cats.byId[x.category_id] === n)?.n || 0 })) },
    pages: rows.map((p) => ({ ...p, category: cats.byId[p.category_id] || '', collected: got.has(p.id) })),
  });
}

// GET /api/channels/:ch/mine —— 我的《X》：收下的条目（标来源）+ 一句不调 AI 的观察
export async function handleChannelMine(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  const ch = params.ch;
  if (!CH[ch]) return deps.json({ error: 'unknown channel' }, 404);
  await ensureChannelSchema(env);
  const kbId = await myKbId(env, user.uid, ch);
  const c = CH[ch];
  if (!kbId) return deps.json({ kb: null, pages: [], insight: '' });
  const cats = await categoryMap(env, kbId);
  const rows = (await env.DB.prepare('SELECT id, category_id, title, summary, origin_page_id, source_name, source_url, cover_url, diary_refs, created_at FROM wiki_pages WHERE kb_id=? AND (is_system=0 OR is_system IS NULL) ORDER BY created_at DESC LIMIT 200').bind(kbId).all()).results || [];
  const pages = rows.map((p) => { let refs = []; try { refs = JSON.parse(p.diary_refs || '[]'); } catch {} return { ...p, diary_refs: refs, category: cats.byId[p.category_id] || '', from_official: !!p.origin_page_id }; });
  const byCat = {};
  for (const p of pages) if (p.category) byCat[p.category] = (byCat[p.category] || 0) + 1;
  const top = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 2).map((x) => x[0]);
  const insight = pages.length >= 3 && top.length ? `你收的多半是「${top.join('」和「')}」，看来这是你最在意的部分。` : '';
  const week = pages.filter((p) => p.created_at >= Date.now() - 7 * 86400_000).length;
  const diaries = new Set(pages.flatMap((p) => p.diary_refs.map((d) => d.diary_id))).size;
  return deps.json({ kb: { id: kbId, title: `${c.icon} ${c.name}`, total: pages.length, week, diaries, categories: cats.list.map((n) => ({ name: n, count: byCat[n] || 0 })) }, pages, insight });
}

// POST /api/admin/channels/refresh?ch=xxx  Header: X-Admin-Key —— 手动刷新（测试 / 补数据用）
export async function handleAdminChannelRefresh(request, env, params, ctx, deps) {
  const q = new URL(request.url).searchParams;
  const key = request.headers.get('X-Admin-Key') || q.get('key');
  if (!env.ADMIN_KEY) return deps.json({ error: 'admin_key_not_configured' }, 503);
  if (key !== env.ADMIN_KEY) return deps.json({ error: 'forbidden' }, 403);
  const ch = q.get('ch');
  if (!CH[ch]) return deps.json({ error: 'unknown channel', channels: CHANNELS.map((c) => c.key) }, 400);
  return deps.json(await refreshChannel(env, ch, deps));
}

// 抽查：GET 列出待审（0.5~0.7）和最近自动入库的；POST { id, action: approve | reject }
// approve：待审 → 进官方库；reject：已入库 → 从官方库撤下（已被用户收下的副本不动）/ 待审 → 不再显示
export async function handleAdminChannelReview(request, env, params, ctx, deps) {
  const q = new URL(request.url).searchParams;
  const key = request.headers.get('X-Admin-Key') || q.get('key');
  if (!env.ADMIN_KEY) return deps.json({ error: 'admin_key_not_configured' }, 503);
  if (key !== env.ADMIN_KEY) return deps.json({ error: 'forbidden' }, 403);
  await ensureChannelSchema(env);
  if (request.method === 'GET') {
    const ch = q.get('ch');
    const where = ch && CH[ch] ? 'AND channel=?' : '';
    const bind = ch && CH[ch] ? [ch] : [];
    const review = (await env.DB.prepare(`SELECT * FROM channel_items WHERE status='review' ${where} ORDER BY first_seen DESC LIMIT 60`).bind(...bind).all()).results || [];
    const auto = (await env.DB.prepare(`SELECT * FROM channel_items WHERE status='official' ${where} ORDER BY first_seen DESC LIMIT 40`).bind(...bind).all()).results || [];
    const stats = (await env.DB.prepare('SELECT channel, status, COUNT(*) AS n FROM channel_items GROUP BY channel, status').all()).results || [];
    return deps.json({ review: review.map((r) => itemOut(r, false)), auto: auto.map((r) => itemOut(r, false)), stats, channels: CHANNELS.map((c) => ({ key: c.key, name: c.name })) });
  }
  const { id, action } = await readBody(request);
  const r = await env.DB.prepare('SELECT * FROM channel_items WHERE id=?').bind(id || '').first();
  if (!r) return deps.json({ error: 'not found' }, 404);
  if (action === 'approve') {
    if (r.official_page_id) return deps.json({ ok: true, already: true });
    const kbId = await ensureOfficialKb(env, r.channel);
    const cats = await categoryMap(env, kbId);
    let points = []; try { points = JSON.parse(r.points || '[]'); } catch {}
    const o = { title_zh: r.title_zh || r.title_orig, one_line: r.one_line || '', points, why: r.why || '', category: r.category, quality: r.quality };
    const pid = await writeOfficialPage(env, kbId, cats, o, { _id: r.id, link: r.link, source: r.source, title: r.title_orig, image: r.image }, 'approved', deps);
    if (!pid) return deps.json({ error: '官方库里已有同名条目' }, 409);
    await env.DB.prepare("UPDATE channel_items SET status='official', official_page_id=? WHERE id=?").bind(pid, r.id).run();
    return deps.json({ ok: true, page_id: pid });
  }
  if (action === 'reject') {
    if (r.official_page_id) await env.DB.prepare("DELETE FROM wiki_pages WHERE id=? AND user_id=?").bind(r.official_page_id, SYSTEM_UID).run();
    await env.DB.prepare("UPDATE channel_items SET status='rejected', official_page_id=NULL WHERE id=?").bind(r.id).run();
    return deps.json({ ok: true });
  }
  return deps.json({ error: 'action 只能是 approve / reject' }, 400);
}

// POST /api/channels/:ch/ask { question } —— 「只问官方库」：只在这个官方库里找答案，不碰用户日记
export async function handleChannelAsk(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  const ch = params.ch;
  if (!CH[ch]) return deps.json({ error: 'unknown channel' }, 404);
  await ensureChannelSchema(env);
  const { question } = await readBody(request);
  const q = String(question || '').trim().slice(0, 300);
  if (!q) return deps.json({ error: 'question required' }, 400);
  const kbId = await ensureOfficialKb(env, ch);
  const c = CH[ch];
  let qVec = null;
  try { qVec = await deps.embedText(env, q); } catch {}
  const rows = (await env.DB.prepare("SELECT id, title, summary, content, vector, source_name, source_url FROM wiki_pages WHERE kb_id=? AND user_id=? AND (review_status IS NULL OR review_status != 'rejected') ORDER BY created_at DESC LIMIT 400").bind(kbId, SYSTEM_UID).all()).results || [];
  const words = q.replace(/[？?。，,！!]/g, ' ').split(/\s+/).filter((w) => w.length >= 2);
  const scored = rows.map((p) => {
    let v = 0;
    if (qVec && p.vector) { try { v = deps.cosineSimilarity(qVec, deps.jsonToFloat32(p.vector)); } catch {} }
    const text = `${p.title} ${p.summary || ''}`;
    const kw = words.length ? words.filter((w) => text.includes(w)).length / words.length : 0;
    return { ...p, score: 0.75 * v + 0.25 * kw, v, kw };
  }).filter((p) => p.v >= 0.45 || p.kw >= 0.5).sort((a, b) => b.score - a.score).slice(0, 4);
  const sources = scored.map((p) => ({ kind: 'official', page_id: p.id, title: p.title, summary: (p.summary || '').slice(0, 120), source_name: p.source_name || '', source_url: p.source_url || '' }));
  if (!scored.length) return deps.json({ answer: `官方《${c.name}》里暂时还没有和这个相关的内容，换个问法试试，或者过几天小麦整理了更多再来问～`, sources: [] });
  const context = scored.map((p, i) => `[${i + 1}] ${p.title}\n${String(p.content || '').slice(0, 600)}`).join('\n\n');
  const sys = deps.xiaomaiSystem('wiki', { extra: `用户在问官方知识库《${c.name}》。只根据下面这几条资料回答，资料里没有的就说不知道，不编造；回答 150 字以内，结尾用 [1][2] 标出用到的资料。不要提到用户的日记。\n\n${context}` });
  let answer = '';
  try { answer = String(await deps.callLLM(env, [{ role: 'system', content: sys }, { role: 'user', content: q }], 500) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(); } catch {}
  if (!answer) answer = '小麦这会儿有点忙，先看看下面这几条相关的吧：';
  return deps.json({ answer, sources });
}

// 重新整理一条（补导读）：用于上线前已经整理过、只有标题 + 一两句的条目
async function redoItem(env, r, deps) {
  const diag = { title: String(r.title_zh || r.title_orig || '').slice(0, 40) };
  if (r.kind === 'photo') return diag;
  const n = { title: r.title_orig, link: r.link, source: r.source, summary: r.summary_raw || '' };
  n.body = await ensureFullText(n, deps, diag);
  const o = await organize(env, r.channel, n, deps, diag);
  if (!o) return diag;
  await env.DB.prepare('UPDATE channel_items SET title_zh=?, one_line=?, digest=?, points=?, why=?, category=?, quality=?, summary_raw=? WHERE id=?')
    .bind(o.title_zh, o.one_line, o.digest || null, JSON.stringify(o.points), o.why, o.category, o.quality, String(n.body || '').slice(0, 6000) || null, r.id).run();
  if (r.official_page_id) {
    const kbId = await ensureOfficialKb(env, r.channel);
    const cats = await categoryMap(env, kbId);
    await env.DB.prepare('UPDATE wiki_pages SET content=?, summary=?, category_id=COALESCE(?, category_id), updated_at=? WHERE id=?')
      .bind(pageContent(o, n), o.one_line, cats.byName[o.category] || null, Date.now(), r.official_page_id).run();
    try { await deps.refreshPageVector(env, r.official_page_id); } catch {}
  }
  diag.ok = !!o.digest;
  return diag;
}
// POST /api/admin/channels/redo?ch=&limit=3  Header: X-Admin-Key —— 给没有导读的条目补上（每次几篇，多点几次）
export async function handleAdminChannelRedo(request, env, params, ctx, deps) {
  const q = new URL(request.url).searchParams;
  const key = request.headers.get('X-Admin-Key') || q.get('key');
  if (!env.ADMIN_KEY) return deps.json({ error: 'admin_key_not_configured' }, 503);
  if (key !== env.ADMIN_KEY) return deps.json({ error: 'forbidden' }, 403);
  await ensureChannelSchema(env);
  const ch = q.get('ch');
  const limit = Math.min(Math.max(parseInt(q.get('limit') || '3'), 1), 5);
  const where = ch && CH[ch] ? 'AND channel=?' : '';
  const rows = (await env.DB.prepare(`SELECT * FROM channel_items WHERE (digest IS NULL OR digest='') AND kind != 'photo' AND status IN ('official','review') AND COALESCE(redo_tried,0)=0 ${where} ORDER BY first_seen DESC LIMIT ?`)
    .bind(...(where ? [ch] : []), limit).all()).results || [];
  let done = 0;
  const items = [];
  for (const r of rows) {
    try { const d = await redoItem(env, r, deps); items.push(d); if (d.ok) done++; }
    catch (e) { items.push({ title: r.title_zh || r.title_orig, fail: '出错：' + e.message }); }
    finally { await env.DB.prepare('UPDATE channel_items SET redo_tried=1 WHERE id=?').bind(r.id).run().catch(() => {}); }
  }
  const left = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM channel_items WHERE (digest IS NULL OR digest='') AND kind != 'photo' AND status IN ('official','review') AND COALESCE(redo_tried,0)=0 ${where}`).bind(...(where ? [ch] : [])).first())?.n || 0;
  return deps.json({ ok: true, done, left, items });
}

// ===================== ✨ 今日灵感 · 每天一期（杂志版）=====================
// GET /api/inspiration/today?subs=self,longread,...
// 一期 = 封面主文（导读 ≥250 字、质量 ≥0.7、有大图）+ 今日一图 + 一个小知识 + 每日微语（前端另取）
// 选稿规则：不同来源 / 不同栏目；太专（数学、物理…）往后排，除非用户日记或兴趣写过
const NICHE_RE = /(数学|物理|量子|拓扑|算法|方程|定理|粒子|宇宙学|统计力学|证明|猜想)/;
const LIFE_RE = /(生活|情绪|焦虑|关系|孤独|睡|家|朋友|父母|孩子|爱|工作|时间|习惯|自我|记忆|写作|阅读|城市|旅行|食物|审美|光)/;
const CN_WPM = 400;
function readMins(it) { return Math.max(3, Math.round(((it.digest || '').length * 6) / CN_WPM)); }
function dayHash(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }

export async function handleInspirationToday(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  await ensureChannelSchema(env);
  const q = new URL(request.url).searchParams;
  const subs = String(q.get('subs') || '').split(',').filter((k) => CH[k]);
  const want = subs.length ? subs : CHANNELS.map((c) => c.key);
  const since = bjDay(Date.now(), 6);
  const rows = (await env.DB.prepare(
    "SELECT * FROM channel_items WHERE day >= ? AND status IN ('official','shown','review') ORDER BY first_seen DESC LIMIT 300"
  ).bind(since).all()).results || [];
  const inSubs = (r) => want.includes(r.channel) || (want.includes('psy') && r.psy === 1);

  // 用户关心什么：资料兴趣 + 最近 30 篇日记的文字（只在内存里做关键词匹配，不调 AI）
  let mine = '';
  try {
    const u = await env.DB.prepare('SELECT interests, identity FROM users WHERE id=?').bind(user.uid).first();
    mine = [u?.interests, u?.identity].filter(Boolean).join(' ');
    const ds = (await env.DB.prepare("SELECT title, blocks FROM diaries WHERE user_id=? AND (deleted_at IS NULL OR deleted_at='') ORDER BY date DESC LIMIT 30").bind(user.uid).all()).results || [];
    mine += ' ' + ds.map((d) => (d.title || '') + ' ' + String(d.blocks || '').replace(/"[a-z_]+":/g, '')).join(' ').slice(0, 20000);
  } catch {}

  // 已读过（收过的）就不再当封面
  const got = new Set();
  try {
    const r = (await env.DB.prepare("SELECT origin_page_id FROM wiki_pages WHERE user_id=? AND origin_page_id IS NOT NULL").bind(user.uid).all()).results || [];
    for (const x of r) got.add(x.origin_page_id);
  } catch {}

  const today = bjDay();
  const score = (r) => {
    const text = `${r.title_zh || ''} ${r.one_line || ''} ${r.digest || ''}`;
    let s = Number(r.quality || 0.5) * 2;
    if (LIFE_RE.test(text)) s += 0.8;
    if (NICHE_RE.test(text)) {
      const hit = (text.match(NICHE_RE) || [])[0];
      s += hit && mine.includes(hit) ? 0.2 : -1.2;
    }
    // 和你的日记有共同关键词（2 字以上）
    const words = (r.title_zh || '').replace(/[，。：？！、「」《》“”\s]/g, ' ').split(' ').filter((w) => w.length >= 2);
    if (words.some((w) => mine.includes(w))) s += 0.6;
    if (r.day === today) s += 0.4;
    if (r.official_page_id && got.has(r.official_page_id)) s -= 3;
    // 同一天同一个用户的排序稳定（今天看到的这一期，刷新也不变）
    s += (dayHash(today + user.uid + r.id) % 100) / 1000;
    return s;
  };

  const cands = rows.filter(inSubs);
  const coverOk = (r) => r.kind !== 'photo' && r.image && String(r.digest || '').length >= 250 && Number(r.quality || 0) >= 0.7;
  let pool = cands.filter(coverOk);
  let degraded = false;
  if (!pool.length) { pool = cands.filter((r) => r.kind !== 'photo' && r.image && String(r.digest || '').length >= 120); degraded = true; }
  const cover = pool.sort((a, b) => score(b) - score(a))[0] || null;

  const usedSrc = new Set(cover ? [cover.source] : []);
  const usedCh = new Set(cover ? [cover.channel] : []);
  // 今日一图：摄影栏目（Unsplash / 摄影类）优先
  const photos = rows.filter((r) => (r.kind === 'photo' || r.channel === 'photo') && r.image && !usedSrc.has(r.source));
  const photo = photos.sort((a, b) => (dayHash(today + a.id) % 97) - (dayHash(today + b.id) % 97))[0] || null;
  if (photo) { usedSrc.add(photo.source); usedCh.add(photo.channel); }
  // 一个小知识：科学 / 心理里有导读的短内容，取一句话；不能和封面同栏目同来源
  const facts = rows.filter((r) => r.kind !== 'photo' && r.one_line && !usedSrc.has(r.source) && !usedCh.has(r.channel) && r.id !== cover?.id
    && (r.channel === 'science' || r.channel === 'psy' || r.psy === 1 || r.channel === 'books'));
  const fact = facts.sort((a, b) => score(b) - score(a))[0] || null;

  // 小麦说一句为什么给你这篇（不调 AI：找封面和你日记的共同词）
  let why = '';
  if (cover) {
    const words = `${cover.title_zh || ''} ${cover.one_line || ''}`.replace(/[，。：？！、「」《》“”\s]/g, ' ').split(' ').filter((w) => w.length >= 2 && w.length <= 6);
    const hit = words.find((w) => mine.includes(w));
    why = hit ? `你最近写到过「${hit}」，这篇也许能帮你多想一步。` : (cover.why ? cover.why : '');
  }
  // 第几期：从 2026-12-01 算起
  const no = Math.max(1, Math.floor((Date.parse(today) - Date.parse('2026-12-01')) / 86400000) + 1);
  const got2 = await collectedSet(env, user.uid, cover?.channel || '').catch(() => new Set());
  const out = (r) => r ? { ...itemOut(r, r.official_page_id && got2.has(r.official_page_id)), read_mins: readMins(r), channel_name: CH[r.channel]?.name || '' } : null;
  return deps.json({ no, day: today, degraded, cover: out(cover), photo: out(photo), fact: out(fact), why });
}

// ===================== 频道 → 专栏 升格 =====================
// 旧「今日灵感」频道（news_items）里有原文的好文章，小麦写导读后升进对应专栏 + 官方库
// 好文→好文章 · 科普→科学与世界 · 书影→文学与书 · 心理→心理 · 每日一图→摄影（照片不调 AI）
const PROMOTE_MAP = { article: 'longread', science: 'science', culture: 'books', psy: 'psy', nature: 'photo' };
export async function promoteFromChannels(env, deps, limit = 2, opts = {}) {
  await ensureChannelSchema(env);
  const log = { promoted: 0, photos: 0, skipped: 0, items: [], errors: [] };
  const since = bjDay(Date.now(), opts.days || 7);
  const chans = Object.keys(PROMOTE_MAP);
  let rows = [];
  try {
    rows = (await env.DB.prepare(
      `SELECT n.* FROM news_items n LEFT JOIN channel_items c ON c.legacy_id = n.id
        WHERE n.channel IN (${chans.map(() => '?').join(',')}) AND n.day >= ? AND n.light >= 0 AND c.id IS NULL
        ORDER BY COALESCE(n.pub_ts, n.first_seen) DESC LIMIT 60`
    ).bind(...chans, since).all()).results || [];
  } catch (e) { log.errors.push('读频道失败：' + e.message); return log; }
  const today = bjDay();
  const now = Date.now();
  let aiDone = 0;
  for (const r of rows) {
    const ch = PROMOTE_MAP[r.channel];
    const link = r.link || '';
    const id = hashId('c', ch + '|' + (link ? normLink(link) : r.id));
    const exists = await env.DB.prepare('SELECT id FROM channel_items WHERE id=?').bind(id).first();
    if (exists) {
      await env.DB.prepare("UPDATE channel_items SET legacy_id=COALESCE(legacy_id, ?), summary_raw=COALESCE(NULLIF(summary_raw,''), ?) WHERE id=?").bind(r.id, String(r.summary || '').slice(0, 6000) || null, id).run();
      continue;
    }
    // 每日一图：只要有图就直接进摄影栏目（不调 AI）
    if (ch === 'photo') {
      if (!r.image) continue;
      const cap = String(r.summary || '');
      const en = !isZh(r.title);
      let zh = r.title, line = '';
      if (en && deps.newsPlain(cap).length > 40) {
        try {
          const raw = await deps.callLLM(env, [
            { role: 'system', content: deps.xiaomaiSystem('news', { extra: '这是一张摄影作品的英文说明。只输出 JSON：{"title":"中文标题，15 字以内","one_line":"用中文讲清这张照片拍的是什么，60 字以内"}。只根据说明，不编造。' }) },
            { role: 'user', content: `标题：${r.title}\n说明：${deps.newsPlain(cap).slice(0, 1200)}` },
          ], 400);
          const j = deps.parseLLMJson(raw);
          if (j?.title) zh = String(j.title).slice(0, 40);
          if (j?.one_line) line = String(j.one_line).slice(0, 120);
        } catch {}
      }
      await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, pub_ts, title_orig, title_zh, one_line, link, source, lang, image, category, quality, kind, status, legacy_id, summary_raw)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, ch, today, now, r.pub_ts || null, r.full || r.title, zh, line || null, link, r.source || '', en ? 'en' : 'zh', r.image, '自然', 0.75, 'photo', 'shown', r.id, cap.slice(0, 6000) || null).run();
      log.photos++;
      continue;
    }
    if (aiDone >= limit) continue;
    const plain = deps.newsPlain(r.summary || '');
    // 正文太短（如只有标题的条目）：先读原文；还是不够就跳过（不占 AI 额度）
    const n = { title: r.full || r.title, link, source: r.source || '', image: r.image || '', summary: r.summary || '', published: r.pub_ts };
    const diag = { title: String(n.title).slice(0, 40), from: r.channel };
    n.body = plain.length >= 1500 ? r.summary : await ensureFullText(n, deps, diag);
    if (plain.length >= 1500) { diag.rss = plain.length; diag.fetch = '频道自带原文'; }
    if (deps.newsPlain(n.body).length < MIN_BODY) {
      diag.fail = `正文太短（${deps.newsPlain(n.body).length} 字），留在频道`;
      log.skipped++; log.items.push(diag);
      await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, title_orig, link, source, lang, status, legacy_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, ch, today, now, String(n.title).slice(0, 200), link, n.source, isZh(n.title) ? 'zh' : 'en', 'low', r.id).run();
      continue;
    }
    aiDone++;
    let o = null;
    try { o = await organize(env, ch, n, deps, diag); } catch (e) { diag.fail = 'AI 出错：' + e.message; }
    log.items.push(diag);
    if (!o) {
      await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, title_orig, link, source, lang, summary_raw, status, legacy_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(id, ch, today, now, String(n.title).slice(0, 200), link, n.source, isZh(n.title) ? 'zh' : 'en', String(n.body).slice(0, 6000), 'error', r.id).run();
      continue;
    }
    const kbId = await ensureOfficialKb(env, ch);
    const cats = await categoryMap(env, kbId);
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_items WHERE channel=? AND day=? AND status='official'").bind(ch, today).first();
    const go = o.quality >= QUALITY_AUTO && !!o.digest && (cnt?.n || 0) < DAILY_OFFICIAL_CAP;
    let image = n.image || '';
    if (!image && go) image = await ogImage(link);
    let pageId = null;
    if (go) pageId = await writeOfficialPage(env, kbId, cats, o, { ...n, _id: id, image }, 'auto', deps);
    if (pageId) log.promoted++;
    const status = pageId ? 'official' : o.quality >= QUALITY_SHOW ? 'review' : 'low';
    await env.DB.prepare(`INSERT OR IGNORE INTO channel_items (id, channel, day, first_seen, pub_ts, title_orig, link, source, lang,
        title_zh, one_line, points, why, category, quality, image, summary_raw, status, official_page_id, psy, digest, legacy_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, ch, today, now, Number(r.pub_ts) > 0 ? Number(r.pub_ts) : null, String(n.title).slice(0, 200), link, String(n.source).slice(0, 60), isZh(n.title) ? 'zh' : 'en',
        o.title_zh, o.one_line, JSON.stringify(o.points), o.why, o.category, o.quality, image || null, String(n.body).slice(0, 6000), status, pageId, o.psy ? 1 : 0, o.digest || null, r.id).run();
  }
  try { await deps.dblog(env, 'channel', 'PROMOTE', { promoted: log.promoted, photos: log.photos, skipped: log.skipped }); } catch {}
  return { ok: true, ...log };
}

// POST /api/channels/promoted { ids: [频道条目 id] } → { map: { 频道 id: 专栏条目 id } }（只返回已进专栏的）
export async function handleChannelPromoted(request, env, params, ctx, deps) {
  const user = await deps.authUser(request, deps.jwtSecrets(env));
  if (!user) return deps.json({ error: 'unauthorized' }, 401);
  await ensureChannelSchema(env);
  const { ids } = await readBody(request);
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).slice(0, 80);
  if (!list.length) return deps.json({ map: {} });
  const r = (await env.DB.prepare(`SELECT id, legacy_id FROM channel_items WHERE legacy_id IN (${list.map(() => '?').join(',')}) AND status='official'`).bind(...list).all()).results || [];
  return deps.json({ map: Object.fromEntries(r.map((x) => [x.legacy_id, x.id])) });
}

// POST /api/admin/channels/promote?limit=3&days=7  Header: X-Admin-Key —— 手动从频道升格（冷启动 / 测试）
export async function handleAdminChannelPromote(request, env, params, ctx, deps) {
  const q = new URL(request.url).searchParams;
  const key = request.headers.get('X-Admin-Key') || q.get('key');
  if (!env.ADMIN_KEY) return deps.json({ error: 'admin_key_not_configured' }, 503);
  if (key !== env.ADMIN_KEY) return deps.json({ error: 'forbidden' }, 403);
  const limit = Math.min(Math.max(parseInt(q.get('limit') || '3'), 1), 4);
  const days = Math.min(Math.max(parseInt(q.get('days') || '7'), 1), 7);
  return deps.json(await promoteFromChannels(env, deps, limit, { days }));
}
