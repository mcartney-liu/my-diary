// 🧠 小麦记得的上下文（统一记忆）
// 回应 / 问答 / 每日一句 都从这里取，小麦才会"一直记得"，而不是有的场景记得、有的不记得
// 内容：关于 TA 的记忆（user_memory）+ 相关的人和事（人和事知识库里被提到最多的 / 和这段文字相关的）
//       + 最近的心情走势 + 近期计划 / 纪念日
// 全部是 D1 查询 + 本地匹配，不调 AI；结果按用户缓存 10 分钟（同一个 isolate 内）

const LIFE_SLUG = 'wode-shenghuo';
const KIND_BY_SLUG = { renwu: '人', didian: '地方', shijian: '事' };
const MOOD_NAME = { happy: '开心', calm: '平静', sad: '低落', angry: '烦躁', tired: '累', anxious: '焦虑', excited: '兴奋', neutral: '一般' };
const CACHE = new Map();   // uid → { at, base }
const TTL = 10 * 60 * 1000;

async function all(env, sql, ...args) {
  try { return (await env.DB.prepare(sql).bind(...args).all()).results || []; } catch { return []; }
}

async function loadBase(env, uid) {
  const hit = CACHE.get(uid);
  if (hit && Date.now() - hit.at < TTL) return hit.base;

  const today = new Date().toISOString().slice(0, 10);
  const [mem, people, moods, plans, miles] = await Promise.all([
    all(env, "SELECT type, content FROM user_memory WHERE user_id=? AND status='active' ORDER BY confidence DESC, updated_at DESC LIMIT 12", uid),
    all(env, `SELECT p.title, p.summary, p.source_ids, p.updated_at, c.slug FROM wiki_pages p
                JOIN wiki_knowledge_bases k ON k.id = p.kb_id
                LEFT JOIN wiki_categories c ON c.id = p.category_id
               WHERE p.user_id=? AND k.slug=? AND (p.is_system=0 OR p.is_system IS NULL)
               ORDER BY p.updated_at DESC LIMIT 300`, uid, LIFE_SLUG),
    all(env, "SELECT date, mood_id FROM diaries WHERE user_id=? AND date >= date(?, '-14 days') AND mood_id IS NOT NULL AND (deleted_at IS NULL OR deleted_at='') ORDER BY date DESC LIMIT 30", uid, today),
    all(env, "SELECT title, target_date FROM plans WHERE user_id=? AND status='pending' AND (target_date IS NULL OR target_date >= ?) ORDER BY target_date ASC LIMIT 5", uid, today),
    all(env, "SELECT title, type, target_mm, target_dd, target_date FROM milestones WHERE user_id=? ORDER BY updated_at DESC LIMIT 8", uid),
  ]);

  const count = (ids) => { try { const a = JSON.parse(ids || '[]'); return Array.isArray(a) ? a.length : 0; } catch { return 0; } };
  const life = people.map((p) => ({
    title: String(p.title || '').replace(/^\p{Extended_Pictographic}\s*/u, '').trim(),
    kind: KIND_BY_SLUG[p.slug] || '事',
    summary: String(p.summary || '').slice(0, 60),
    mentions: count(p.source_ids),
    updated_at: p.updated_at,
  })).filter((p) => p.title.length >= 2);

  const base = { mem, life, moods, plans, miles };
  CACHE.set(uid, { at: Date.now(), base });
  if (CACHE.size > 500) CACHE.delete(CACHE.keys().next().value);
  return base;
}

/** 写日记 / 记录后调用，下次立刻读到新的 */
export function forgetContext(uid) { CACHE.delete(uid); }

/**
 * 拼「小麦记得的」文字块，直接放进 system prompt
 * @param {string} text  当前这段文字（日记正文 / 用户的问题），用来挑相关的人和事；可以为空
 * @param {{ people?: number }} opts
 */
export async function xiaomaiContext(env, uid, text = '', opts = {}) {
  const b = await loadBase(env, uid);
  const parts = [];

  if (b.mem.length) {
    const label = { profile: '资料', preference: '偏好', fact: '事实', task: '待办', interest: '兴趣' };
    parts.push('关于 TA：\n' + b.mem.map((m) => `- [${label[m.type] || m.type}] ${m.content}`).join('\n'));
  }

  // 人和事：先放这段文字里提到的，再补最常出现的几个
  const max = opts.people ?? 6;
  const t = String(text || '');
  const hit = t ? b.life.filter((p) => t.includes(p.title)) : [];
  const top = [...b.life].sort((a, c) => c.mentions - a.mentions);
  const chosen = [...hit, ...top.filter((p) => !hit.includes(p))].slice(0, max);
  if (chosen.length) {
    const day = (ts) => { const d = Math.floor((Date.now() - (ts > 1e12 ? ts : ts * 1000)) / 86400000); return d <= 0 ? '今天' : `${d} 天前`; };
    parts.push('TA 生活里的人和事（括号里是在日记里出现的次数、最近一次）：\n' + chosen.map((p) =>
      `- ${p.kind}·${p.title}（${p.mentions} 次，${day(p.updated_at)}）${p.summary ? '：' + p.summary : ''}${hit.includes(p) ? ' ←这段里提到了' : ''}`).join('\n'));
  }

  if (b.moods.length >= 3) {
    const recent = b.moods.slice(0, 7).map((m) => MOOD_NAME[m.mood_id] || m.mood_id);
    const low = b.moods.slice(0, 7).filter((m) => ['sad', 'angry', 'tired', 'anxious'].includes(m.mood_id)).length;
    parts.push(`最近的心情（从近到远）：${recent.join('、')}${low >= 3 ? '（最近低落的日子有点多，说话温柔些）' : ''}`);
  }

  const soon = [];
  for (const p of b.plans) soon.push(`计划：${p.title}${p.target_date ? '（' + p.target_date + '）' : ''}`);
  for (const m of b.miles.slice(0, 4)) soon.push(`纪念日：${m.title}${m.target_date ? '（' + m.target_date + '）' : m.target_mm ? `（每年 ${m.target_mm}月${m.target_dd}日）` : ''}`);
  if (soon.length) parts.push('TA 记下的计划和纪念日：\n' + soon.map((s) => '- ' + s).join('\n'));

  if (!parts.length) return '';
  return '【小麦记得的】\n' + parts.join('\n\n') + '\n（这些是背景，相关时自然地用上，不相关就别提；不要说"根据我的记忆"）';
}
