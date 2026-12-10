// 🛠️ 小麦的工具（P1）：听懂"帮我记一笔 / 提醒我 / 记个纪念日 / 收进知识库"，先给用户一张确认卡，用户点了才真的做
// 设计：
//   1. 规则先过滤（大部分问题不像要动手，直接跳过，0 成本）
//   2. 像要动手 → 一次小模型调用，抽成结构化 JSON（不做多轮工具调用，小模型多步不稳定）
//   3. 返回 action 给前端，前端显示确认卡；确认后前端调已有接口（/api/diaries、/api/plans、/api/milestones、/api/kb/collect）
//   不在这里直接写库：动手之前一定要用户点一下

export const ACTION_HINT_RE = /(记一笔|记个账|记账|花了|花掉|消费|收入|赚了|提醒我|别让我忘|记得提醒|到时候叫我|纪念日|生日是|周年|倒计时|收进|收藏到|存到.{0,6}(知识库|库)|帮我(记|存|收)下)/;

const TODAY = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);   // 按北京时间算今天

/**
 * @returns {Promise<null | { type: 'finance'|'plan'|'milestone'|'collect', summary: string, payload: object }>}
 */
export async function detectXiaomaiAction(env, callLLM, question) {
  const q = String(question || '').trim();
  if (q.length < 3 || !ACTION_HINT_RE.test(q)) return null;
  const today = TODAY();
  const sys = `你是一个意图解析器。判断用户这句话是不是要让日记助手"动手做一件事"，只返回 JSON，不要解释。
今天是 ${today}。
可选 type：
- "finance"：记一笔账。payload: {"direction":"expense|income","amount":数字,"category":"food|transport|shopping|entertainment|housing|medical|education|salary|other","note":"备注"}
- "plan"：提醒 / 计划。payload: {"title":"要做的事(简短)","target_date":"YYYY-MM-DD 或 null"}
- "milestone"：纪念日 / 生日 / 倒计时。payload: {"title":"名称","type":"fixed|countdown","target_mm":月,"target_dd":日,"target_date":"YYYY-MM-DD 或 null"}
- "collect"：把一段内容收进知识库。payload: {"text":"要收的内容"}
- "none"：只是在问问题或聊天，不需要动手
返回：{"type":"...","payload":{...}}
规则：日期按今天推算（"下周三"要算出具体日期）；金额必须是用户说了的数字，没说就返回 none；不确定就返回 none。`;
  let raw = '';
  try { raw = await callLLM(env, [{ role: 'system', content: sys }, { role: 'user', content: q }], 200); } catch { return null; }
  let j = null;
  try { j = JSON.parse(String(raw || '').replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, '$1')); } catch { return null; }
  if (!j || !j.type || j.type === 'none' || !j.payload) return null;
  const p = j.payload;
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

  if (j.type === 'finance') {
    const amount = Number(p.amount);
    if (!(amount > 0) || amount > 1e7) return null;
    const dir = p.direction === 'income' ? 'income' : 'expense';
    const note = String(p.note || '').slice(0, 40);
    return { type: 'finance', summary: `${dir === 'income' ? '收入' : '支出'} ¥${amount}${note ? ' · ' + note : ''}（记到今天的记账）`,
      payload: { direction: dir, amount, category: String(p.category || 'other'), note, date: today } };
  }
  if (j.type === 'plan') {
    const title = String(p.title || '').trim().slice(0, 40);
    if (!title) return null;
    const d = isDate(p.target_date) && p.target_date >= today ? p.target_date : null;
    return { type: 'plan', summary: `提醒：${title}${d ? '（' + d + '）' : ''}`, payload: { title, target_date: d } };
  }
  if (j.type === 'milestone') {
    const title = String(p.title || '').trim().slice(0, 40);
    if (!title) return null;
    const mm = Number(p.target_mm), dd = Number(p.target_dd);
    if (p.type === 'countdown' && isDate(p.target_date)) {
      return { type: 'milestone', summary: `倒计时：${title}（${p.target_date}）`, payload: { type: 'countdown', title, target_date: p.target_date } };
    }
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return { type: 'milestone', summary: `纪念日：${title}（每年 ${mm}月${dd}日）`, payload: { type: 'fixed', title, target_mm: mm, target_dd: dd } };
    }
    return null;
  }
  if (j.type === 'collect') {
    const text = String(p.text || '').trim();
    if (text.length < 4) return null;
    return { type: 'collect', summary: `收进知识库：「${text.slice(0, 30)}${text.length > 30 ? '…' : ''}」（小麦帮你选库）`, payload: { text: text.slice(0, 4000) } };
  }
  return null;
}
