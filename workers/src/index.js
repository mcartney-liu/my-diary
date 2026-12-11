/**
 * MyDiary API — Cloudflare Worker
 * Routes:
 *   POST   /api/auth/register    注册
 *   POST   /api/auth/login       登录
 *   GET    /api/auth/me          当前用户信息
 *   GET    /api/diaries          拉全部日记（或 ?from=YYYY-MM-DD&to=YYYY-MM-DD）
 *   POST   /api/diaries          创建/更新一篇日记（upsert by user_id + date）
 *   DELETE /api/diaries/:id      删除一篇日记
 *   GET    /api/profile          个人资料
 *   PATCH  /api/profile          更新个人资料
 *   POST   /api/feedback         提交反馈（需登录）
 *   GET    /api/admin/feedbacks  查看所有反馈（管理员 key）
 *   POST   /api/templates        保存自定义模板
 *   GET    /api/templates        我的模板列表
 *   DELETE /api/templates        删除模板
 *   PATCH  /api/templates        更新模板
 *   POST   /api/milestones       保存纪念日
 *   GET    /api/milestones        我的纪念日列表
 *   DELETE /api/milestones        删除纪念日
 *   PATCH  /api/milestones        更新纪念日
 */
import { hashPassword, verifyPassword, genSalt, signJWT, verifyJWT, authUser } from "./auth.js";
import { xiaomaiSystem } from "./persona.js";
import { xiaomaiContext, forgetContext } from "./memory.js";
import { detectXiaomaiAction, ACTION_HINT_RE } from "./actions.js";
import {
  handleWikiListKbs, handleWikiAddKb, handleWikiUpdateKb, handleWikiDeleteKb,
  handleWikiListCategories, handleWikiAddCategory, handleWikiUpdateCategory, handleWikiDeleteCategory,
  handleWikiListSources, handleWikiAddSourceText, handleWikiUploadSourceFile, handleWikiDeleteSource, handleWikiBatchDeleteSources, handleWikiGlobalListSources, handleWikiGlobalAddSource, handleWikiGlobalDeleteSource, handleWikiUpdateSourceTags,
  saveDiaryToWikiSources, removeDiaryFromWiki, autoIngestLifeKbs,
  handleLifeOverview, handleLifePage, handleLifeRename, handleLifeMerge, handleLifeDelete,
  handleLifeByDiaries, handleLifeRecent, handleKbOverview, handleKbQuickCreate, handleKbCollect, handleLifeRepairLinks, handleKbCleanDescriptions,
  handleKbGrowth, handleKbMentionIndex, handleKbSuggestCreate,
  handleWikiListPages, handleWikiGetPage, handleWikiUpdatePage, handleWikiDeletePage, handleWikiGenerateEntity, handleWikiSearch, handleWikiGraph,
  handleWikiIngestAll,
  handleWikiReindexVectors, pageVectorText,
  handleWikiListTemplates, handleWikiAddTemplate, handleWikiDeleteTemplate, handleWikiBindTemplate,
  handleWikiListOfficialPresets, handleWikiSeedOfficialPreset,
  handleWikiDebugLog,
  handleWikiSuggestTitle, handleWikiCheckMatch,
  handleWikiAIDesignCategories, handleWikiOptimizeDescription,
  dblog, logActivity as logXiaomaiActivity, LIFE_KB_SLUG, refreshPageVector,
} from "./wiki.js";
import {
  refreshChannelsCron, handleChannels, handleChannelFeed, handleChannelItem, handleChannelCollect,
  handleChannelOfficial, handleChannelMine, handleAdminChannelRefresh, handleAdminChannelReview, handleChannelAsk, handleAdminChannelRedo, handleInspirationToday, handleChannelPromoted, handleAdminChannelPromote,
} from "./channels.js";

const ALLOWED_ORIGINS = [
  "https://mydiary-web.pages.dev",
  /\.mydiary-web\.pages\.dev$/,  // 允许所有 prod hash 快照域名
  "https://mydiary-web-dev.pages.dev",
  /\.mydiary-web-dev\.pages\.dev$/,  // 允许所有 dev hash 快照域名
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5180",
  "http://localhost:5181",
  "http://localhost:5182",
];

function buildCors(request) {
  const origin = request.headers.get("Origin") || "";
  const allowOrigin = ALLOWED_ORIGINS.some(o =>
    typeof o === "string" ? o === origin : o.test(origin)
  ) ? origin : "*";

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400",  // iOS Safari: 缓存 preflight 24h
    "Vary": "Origin",
  };
}

const DEMO_EMAIL = "demo@callmydiary.online";
const DEMO_PASSWORD = "demodemo123";
const DEMO_NICKNAME = "小麦🌾演示本";

// POST /api/demo/reset — 演示账号重置（需内部 header 校验）
async function handleDemoReset(request, env) {
  const expected = env.DEMO_RESET_SECRET;
  if (!expected) {
    return new Response(JSON.stringify({ ok: false, error: "demo reset not configured" }), { status: 503, headers: { "Content-Type": "application/json" } });
  }
  const got = request.headers.get("x-demo-reset");
  if (got !== expected) {
    return new Response(JSON.stringify({ ok: false, error: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
  }
  try {
    await resetDemoAccount(env);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: e.message }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
}

// JWT 密钥数组：双密钥过渡时 [新密钥, LEGACY旧密钥]，已轮换完成后只剩新密钥。
// 函数形式让模块级 handler 也能拿到数组（之前 const JWT_SECRETS 定义在 fetch 内，
// 模块级函数引用会 ReferenceError）。
function jwtSecrets(env) {
  return [env.JWT_SECRET, env.JWT_SECRET_LEGACY].filter(Boolean);
}

export default {
  async scheduled(controller, env, ctx) {
    // 两个定时任务（wrangler.toml [triggers] crons）：
    //   "0 4 * * *"  → 演示账号每日重置
    //   "17 * * * *" → 每小时把「我的生活」里待整理的日记自动汇入
    if (controller.cron === "0 4 * * *") {
      ctx.waitUntil(resetDemoAccount(env));
    } else {
      ctx.waitUntil(autoIngestLifeKbs(env).catch(e => console.error("[cron] auto ingest fail:", e.message)));
      // 今日看点内容池：超过 7 天的正文 / 图片链接清掉，只留目录
      ctx.waitUntil(purgeNewsPool(env));
      // 今日灵感：后台把各频道准备好（用户打开时直接读，不用等抓来源和 AI）
      ctx.waitUntil(refreshAllNewsChannels(env).catch(e => console.error('[cron] news refresh fail:', e.message)));
      // auth guard 过期数据清理（auth_rate_limits 超 1 天 / auth_send_stats 超 30 天）
      ctx.waitUntil(purgeAuthGuardTables(env));
      // 📡 频道 ↔ 官方知识库：每小时轮转刷新一个频道（抓源 → 小麦整理 → 进官方库）
      ctx.waitUntil(refreshChannelsCron(env, channelDeps()).catch(e => console.error('[cron] channels fail:', e.message)));
    }
  },
  async fetch(request, env, ctx) {
    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response("", { headers: buildCors(request) });
    }
    globalThis._curReq = request;  // 让 json() 能拿到 request

    const url = new URL(request.url);
    const path = url.pathname;
    // JWT 密钥：env.JWT_SECRET 从 Cloudflare Dashboard Secret 下发（旧 toml 明文已移除）
    // env.JWT_SECRET_LEGACY 可选——密钥轮换过渡期间存放旧密钥，用于验旧 token
    // signJWT 只用新密钥签发（JWT_SECRET），authUser 用新旧双密钥验（JWT_SECRETS）
    // 为什么要双密钥？避免轮换时现有 token 全部失效、用户被强制登出
    const JWT_SECRET = env.JWT_SECRET;

    // 路由表（method + path → handler）
    const routes = [
      ["POST",   "/api/auth/send-code",      handleSendCode],
      ["POST",   "/api/auth/register",       handleRegister],
      ["POST",   "/api/auth/login",          handleLogin],
      ["POST",   "/api/auth/change-password", handleChangePassword],
      ["GET",    "/api/auth/me",             handleMe],
      ["GET",    "/api/diaries",        handleListDiaries],
      ["POST",   "/api/diaries",        handleSaveDiary],
      ["DELETE", "/api/diaries",        handleDeleteDiary],
      ["PATCH",  "/api/diary-capsule",  handlePatchCapsule],
      ["GET",    "/api/profile",        handleGetProfile],
      ["PATCH",  "/api/profile",        handlePatchProfile],
      ["POST",   "/api/feedback",       handleSubmitFeedback],
      ["GET",    "/api/admin/feedbacks", handleListFeedbacks],
      ["POST",   "/api/admin/reindex-all", handleAdminReindexAll],
      ["POST",   "/api/templates",      handleSaveTemplate],
      ["GET",    "/api/templates",       handleListTemplates],
      ["DELETE", "/api/templates",       handleDeleteTemplate],
      ["PATCH",  "/api/templates",       handleUpdateTemplate],
      ["PATCH",  "/api/templates/share", handleShareTemplate],
      ["POST",   "/api/papers",          handleSavePaper],
      ["GET",    "/api/papers",          handleListPapers],
      ["DELETE", "/api/papers",          handleDeletePaper],
      ["PATCH",  "/api/papers/share",    handleSharePaper],
      ["POST",   "/api/milestones",      handleSaveMilestone],
      ["GET",    "/api/milestones",      handleListMilestones],
      ["DELETE", "/api/milestones",      handleDeleteMilestone],
      ["PATCH",  "/api/milestones",      handleUpdateMilestone],
      ["POST",   "/api/plans",           handleSavePlan],
      ["GET",    "/api/plans",           handleListPlans],
      ["DELETE", "/api/plans",           handleDeletePlan],
      ["PATCH",  "/api/plans",           handleUpdatePlan],
      ["POST",   "/api/summaries",       handleSaveSummary],
      ["GET",    "/api/summaries",       handleListSummaries],
      ["POST",   "/api/ai/ask",          handleAsk],
      ["POST",   "/api/ai/reindex",      handleReindex],
      ["POST",   "/api/ai/reply",        handleDiaryReply],
      ["POST",   "/api/ai/daily-note",   handleDailyNote],
      ["GET",    "/api/xiaomai/weekly",  handleWeeklyLetter],
      // 📡 频道 ↔ 官方知识库（一期）
      ["GET",    "/api/inspiration/today",        (r, e, _s, p, c) => handleInspirationToday(r, e, p, c, channelDeps())],
      ["GET",    "/api/channels",                 (r, e, _s, p, c) => handleChannels(r, e, p, c, channelDeps())],
      ["GET",    "/api/channels/item/:id",        (r, e, _s, p, c) => handleChannelItem(r, e, p, c, channelDeps())],
      ["POST",   "/api/channels/collect",         (r, e, _s, p, c) => handleChannelCollect(r, e, p, c, channelDeps())],
      ["GET",    "/api/channels/:ch",             (r, e, _s, p, c) => handleChannelFeed(r, e, p, c, channelDeps())],
      ["GET",    "/api/channels/:ch/official",    (r, e, _s, p, c) => handleChannelOfficial(r, e, p, c, channelDeps())],
      ["GET",    "/api/channels/:ch/mine",        (r, e, _s, p, c) => handleChannelMine(r, e, p, c, channelDeps())],
      ["POST",   "/api/channels/:ch/ask",         (r, e, _s, p, c) => handleChannelAsk(r, e, p, c, channelDeps())],
      ["POST",   "/api/admin/channels/refresh",   (r, e, _s, p, c) => handleAdminChannelRefresh(r, e, p, c, channelDeps())],
      ["POST",   "/api/channels/promoted",        (r, e, _s, p, c) => handleChannelPromoted(r, e, p, c, channelDeps())],
      ["POST",   "/api/admin/channels/promote",   (r, e, _s, p, c) => handleAdminChannelPromote(r, e, p, c, channelDeps())],
      ["POST",   "/api/admin/channels/redo",      (r, e, _s, p, c) => handleAdminChannelRedo(r, e, p, c, channelDeps())],
      ["GET",    "/api/admin/channels/review",    (r, e, _s, p, c) => handleAdminChannelReview(r, e, p, c, channelDeps())],
      ["POST",   "/api/admin/channels/review",    (r, e, _s, p, c) => handleAdminChannelReview(r, e, p, c, channelDeps())],
      ["GET",    "/api/news",            handleNews],
      ["GET",    "/api/xiaomai/activity", handleXiaomaiActivity],
      ["GET",    "/api/news/days",       handleNewsDays],
      ["POST",   "/api/news/detail",     handleNewsDetail],
      ["POST",   "/api/news/track",      handleNewsTrack],
      ["GET",    "/api/memory",          handleListMemory],
      ["POST",   "/api/memory",          handleAddMemory],
      ["PUT",    "/api/memory",          handleEditMemory],
      ["DELETE", "/api/memory",          handleDeleteMemory],

      // ====== Chat Sessions 云端持久化 ======
      ["GET",    "/api/chat/sessions",       handleChatListSessions],
      ["POST",   "/api/chat/sessions",       handleChatUpsertSessions],
      ["DELETE", "/api/chat/sessions/:id",   handleChatDeleteSession],

      // ====== AI 代理（key 永不离开 Worker）======
      ["POST",   "/api/ai/chat",             handleAiChat],

      // ====== Wiki 知识库 v4 ======
      ["GET",    "/api/wiki/kbs",                              handleWikiListKbs],
      ["POST",   "/api/wiki/kbs",                              handleWikiAddKb],
      ["PATCH",  "/api/wiki/kbs/:kb_id",                       handleWikiUpdateKb],
      ["DELETE", "/api/wiki/kbs/:kb_id",                       handleWikiDeleteKb],
      ["GET",    "/api/wiki/kbs/:kb_id/categories",            handleWikiListCategories],
      ["POST",   "/api/wiki/kbs/:kb_id/categories",            handleWikiAddCategory],
      ["PATCH",  "/api/wiki/kbs/:kb_id/categories",            handleWikiUpdateCategory],
      ["DELETE", "/api/wiki/kbs/:kb_id/categories",            handleWikiDeleteCategory],
      ["GET",    "/api/wiki/kbs/:kb_id/sources",               handleWikiListSources],
      ["POST",   "/api/wiki/kbs/:kb_id/reindex-vectors",       handleWikiReindexVectors],
      ["POST",   "/api/wiki/kbs/:kb_id/sources/text",          handleWikiAddSourceText],
      ["POST",   "/api/wiki/kbs/:kb_id/sources/file",          handleWikiUploadSourceFile],
      ["DELETE", "/api/wiki/kbs/:kb_id/sources/batch",         handleWikiBatchDeleteSources],
      ["DELETE", "/api/wiki/kbs/:kb_id/sources/:source_id",   handleWikiDeleteSource],
      // 全局资料（标签式绑定）
      ["GET",    "/api/wiki/sources",                          handleWikiGlobalListSources],
      ["POST",   "/api/wiki/sources",                          handleWikiGlobalAddSource],
      ["DELETE", "/api/wiki/sources/:source_id",               handleWikiGlobalDeleteSource],
      ["PATCH",  "/api/wiki/sources/:source_id/tags",          handleWikiUpdateSourceTags],
      ["GET",    "/api/wiki/kbs/:kb_id/pages",                 handleWikiListPages],
      ["GET",    "/api/wiki/kbs/:kb_id/pages/:page_id",        handleWikiGetPage],
      ["PATCH",  "/api/wiki/kbs/:kb_id/pages/:page_id",        handleWikiUpdatePage],
      ["DELETE", "/api/wiki/kbs/:kb_id/pages/:page_id",        handleWikiDeletePage],
      ["POST",   "/api/wiki/kbs/:kb_id/generate-entity",       handleWikiGenerateEntity],
      ["GET",    "/api/wiki/kbs/:kb_id/graph",                 handleWikiGraph],
      ["GET",    "/api/wiki/kbs/:kb_id/search",                handleWikiSearch],
      ["POST",   "/api/wiki/kbs/:kb_id/ingest",                handleWikiIngestAll],
      // 新的全局范本路由（v5，推荐用这个）
      ["GET",    "/api/wiki/templates",                         handleWikiListTemplates],
      ["POST",   "/api/wiki/templates",                         handleWikiAddTemplate],
      ["DELETE", "/api/wiki/templates",                         handleWikiDeleteTemplate],
      // 旧的按 KB 绑定的范本路由——handler 已全局化，仍兼容；bind 保留（需要 kb_id 定位 category）
      ["GET",    "/api/wiki/kbs/:kb_id/templates",             handleWikiListTemplates],
      ["POST",   "/api/wiki/kbs/:kb_id/templates",             handleWikiAddTemplate],
      ["DELETE", "/api/wiki/kbs/:kb_id/templates",             handleWikiDeleteTemplate],
      ["POST",   "/api/wiki/kbs/:kb_id/templates/bind",        handleWikiBindTemplate],
      // 官方知识库预设（硬编码 seed）
      ["GET",    "/api/wiki/official/presets",                  handleWikiListOfficialPresets],
      ["POST",   "/api/wiki/official/seed",                     handleWikiSeedOfficialPreset],
      ["GET",    "/api/wiki/debug-log",                          handleWikiDebugLog],
      ["POST",   "/api/wiki/suggest-title",                      handleWikiSuggestTitle],
      ["POST",   "/api/wiki/:kbId/check-match",                  handleWikiCheckMatch],
      ["GET",    "/api/wiki/kbs/:kb_id/suggest",                 handleWikiSuggestEntities],
      // 👤 人物页（「我的生活」知识库的用户侧接口）
      ["GET",    "/api/life/overview",                    handleLifeOverview],
      ["GET",    "/api/life/pages/:page_id",              handleLifePage],
      ["POST",   "/api/life/pages/:page_id/rename",       handleLifeRename],
      ["POST",   "/api/life/pages/:page_id/merge",        handleLifeMerge],
      ["DELETE", "/api/life/pages/:page_id",              handleLifeDelete],
      ["POST",   "/api/life/by-diaries",                  handleLifeByDiaries],
      ["GET",    "/api/life/recent",                      handleLifeRecent],
      ["POST",   "/api/life/repair-links",                handleLifeRepairLinks],
      // 🧭 知识：统一入口 + 一句话建库 + 收进知识库
      ["GET",    "/api/kb/overview",                      handleKbOverview],
      ["POST",   "/api/kb/quick-create",                  handleKbQuickCreate],
      ["POST",   "/api/kb/collect",                       handleKbCollect],
      ["POST",   "/api/kb/clean-descriptions",            handleKbCleanDescriptions],
      ["GET",    "/api/kb/growth",                        handleKbGrowth],
      ["GET",    "/api/kb/mention-index",                 handleKbMentionIndex],
      ["POST",   "/api/kb/suggest-create",                handleKbSuggestCreate],
      ["POST",   "/api/wiki/ai-design-categories",               handleWikiAIDesignCategories],
      ["POST",   "/api/wiki/optimize-description",              handleWikiOptimizeDescription],
      ["POST",   "/api/transcribe",                              handleTranscribe],
      ["POST",   "/api/demo/reset",                             handleDemoReset],
    ];

    // 路由器：支持 :id 参数
    function matchRoute(actualPath, pattern) {
      const a = actualPath.split('/');
      const b = pattern.split('/');
      if (a.length !== b.length) return null;
      const params = {};
      for (let i = 0; i < b.length; i++) {
        if (b[i].startsWith(':')) params[b[i].slice(1)] = a[i];
        else if (a[i] !== b[i]) return null;
      }
      return params;
    }

    for (const [method, p, handler] of routes) {
      if (request.method === method) {
        const params = matchRoute(path, p);
        if (params !== null) {
          // ====== 限流闸门（fetch 分发前，IP 维度） ======
          const ip = getClientIp(request);
          const RL = {
            "/api/auth/send-code":  { w: 3600_000, n: 5 },    // 5 次/时
            "/api/auth/login":      { w: 60_000,   n: 20 },   // 20 次/分
            "/api/transcribe":      { w: 60_000,   n: 10 },   // 10 次/分
          };
          const rl = RL[p];
          if (rl && !checkRateLimit(`rl:${p}:${ip}`, rl.w, rl.n)) {
            return json({ error: "rate_limit_exceeded", detail: `${p} 超过限流 ${rl.n}/${rl.w === 60000 ? '分' : '时'}` }, 429);
          }

          try {
            return await handler(request, env, JWT_SECRET, params, ctx);
          } catch (e) {
            console.error("[FATAL]", method, p, e);
            dblog(env, 'fatal', method + ' ' + p, { msg: e.message, stack: (e.stack || '').slice(0, 500) });
            return json({ error: e.message || "internal error", stack: e.stack || null }, 500);
          }
        }
      }
    }

    return json({ error: "not found" }, 404);
  },
};

// 📡 channels.js 需要的工具函数（传进去，避免循环引用）
function channelDeps() {
  return { authUser, jwtSecrets, json, callLLM, parseLLMJson, newsPlain, fetchNewsSource, xiaomaiSystem,
    refreshPageVector, cosineSimilarity, jsonToFloat32, dblog, embedText };
}

// ====== 内存限流（Worker isolate 内滑动窗口，重启即清空） ======
const _rlBuckets = new Map();
function checkRateLimit(bucket, windowMs, maxCount) {
  const now = Date.now();
  const cutoff = now - windowMs;
  const arr = (_rlBuckets.get(bucket) || []).filter(t => t > cutoff);
  if (arr.length >= maxCount) {
    _rlBuckets.set(bucket, arr);
    return false;
  }
  arr.push(now);
  _rlBuckets.set(bucket, arr);
  return true;
}
function getClientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
}

// ====== helpers ======
function json(obj, status = 200) {
  const cors = buildCors(globalThis._curReq || { headers: { get: () => null } });
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });
}
function uuid() {
  return crypto.randomUUID();
}

// ====== 活动日志（用于运营统计） ======
// action 类型：register, login, save_diary, delete_diary, wiki_ingest, wiki_ask, ask, save_template, delete_template, share_template, change_password
async function logActivity(env, userId, action, detail = null) {
  try {
    await env.DB.prepare(
      "INSERT INTO activity_logs (id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(uuid(), userId, action, detail ? JSON.stringify(detail).slice(0, 500) : null, Date.now()).run();
  } catch (e) {
    // activity_logs 表可能还没建（旧 Worker 跑新代码前），静默跳过
    if (e.message && !e.message.includes("no such table")) {
      console.error("[logActivity] failed:", e.message, action);
    }
  }
}

async function readBody(request) {
  try { return await request.json(); } catch { return {}; }
}

// ====== Auth ======

// 邮箱格式校验（宽松版，够挡明显假邮箱）
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// 取当前环境的 KV namespace（prod 叫 verify_codes，dev 叫 verify_codes_dev）
function getVerifyKV(env) {
  return env.verify_codes || env.verify_codes_dev;
}

// 验证码邮件 HTML 模板
function buildVerifyEmail(code, nickname = "朋友") {
  const safeName = nickname ? `，${nickname}` : "";
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#faf6f1;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;">
  <div style="max-width:440px;margin:40px auto;background:#fff;border-radius:16px;padding:36px 32px;box-shadow:0 4px 24px rgba(0,0,0,.06);">
    <div style="font-size:26px;font-weight:700;color:#1a1a1a;margin-bottom:6px;">📖 欢迎来到我的日记</div>
    <div style="font-size:14px;color:#9e9e9e;margin-bottom:24px;">每一天，都值得被记录</div>
    <div style="font-size:14px;color:#6b6b6b;line-height:1.7;margin-bottom:24px;">
      Hi${safeName} 👋，感谢你选择我们！<br/>
      用下面这 6 位验证码完成注册，开启你的日记之旅吧 ✨
    </div>
    <div style="font-size:14px;color:#9e9e9e;margin-bottom:8px;">你的注册验证码</div>
    <div style="font-size:38px;font-weight:700;letter-spacing:10px;color:#1a1a1a;padding:18px 24px;background:#faf6f1;border-radius:12px;text-align:center;margin-bottom:24px;border:1px solid #f0ece6;">${code}</div>
    <div style="font-size:12px;color:#9e9e9e;margin-bottom:28px;">⏱️ 5 分钟内有效 · 如果不是你发起的注册，请忽略此邮件</div>
    <div style="background:#faf6f1;border-radius:12px;padding:20px 24px;margin-bottom:24px;">
      <div style="font-size:13px;color:#1a1a1a;font-weight:600;margin-bottom:12px;">🌟 注册后你可以</div>
      <div style="font-size:12px;color:#6b6b6b;line-height:2;">
        ✍️ 随时随地写日记，云端永不丢失<br/>
        🎨 手绘信纸 · 手写字体 · 心情记录<br/>
        🎯 纪念日提醒 · 计划管理 · 时间胶囊<br/>
        🤖 AI 每日总结 · 模板库共享
      </div>
    </div>
    <div style="font-size:12px;color:#bfbfbf;margin-top:8px;border-top:1px solid #f0ece6;padding-top:16px;text-align:center;">
      来自 <b>我的日记</b> team<br/>
      每天写一篇，让生活有迹可循 📝
    </div>
  </div>
</body></html>`;
  const text = `【我的日记】Hi${safeName}，欢迎加入！你的注册验证码是：${code}（5 分钟内有效）。每天写一篇，让生活有迹可循。`;
  return { html, text };
}

// 用 Resend HTTP API 发邮件
async function sendEmail(env, to, subject, htmlBody, textBody) {
  const fromEmail = env.FROM_EMAIL || "noreply@callmydiary.online";
  const fromName = env.FROM_NAME || "我的日记";
  const apiKey = env.RESEND_API_KEY;

  if (!apiKey) {
    console.log(`[EMAIL MOCK] → ${to}  code=${htmlBody.match(/\d{6}/)?.[0] || "?"}`);
    return { mock: true };
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: `${fromName} <${fromEmail}>`,
      to: [to],
      subject,
      html: htmlBody,
      text: textBody,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Resend ${res.status}: ${err}`);
  }
  return { ok: true };
}

// ====== 验证码发送防护：Turnstile + D1 限流 + 全局熔断 ======

// Turnstile 校验（Cloudflare 人机验证）
// 环境变量 TURNSTILE_SECRET 来自 wrangler secret put（prod / dev 分开），
// 没配时跳过——但仅限本地 wrangler dev 或测试环境；
// 正式环境必须配，否则任何人/爬虫都能过。
async function verifyTurnstileToken(env, token, remoteIP) {
  if (!env.TURNSTILE_SECRET) {
    // 没配 secret → 跳过（dev 本地/测试用），但记录一条 warning
    console.warn("[send-code] TURNSTILE_SECRET not configured, skipping challenge");
    return { ok: true };
  }
  if (!token) return { ok: false, error: "CAPTCHA_REQUIRED" };
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: env.TURNSTILE_SECRET,
        response: token,
        remoteip: remoteIP,
      }),
    });
    const data = await res.json();
    if (data.success) return { ok: true };
    // Turnstile 的 error-codes 参考：https://developers.cloudflare.com/turnstile/reference/error-codes/
    const codes = (data["error-codes"] || []).join(",");
    return { ok: false, error: "CAPTCHA_FAILED", detail: codes };
  } catch (e) {
    console.error("[turnstile] fetch error:", e.message);
    return { ok: false, error: "CAPTCHA_ERROR" };
  }
}

// D1 限流：同 scope + window 内 count 是否超 limit
// windowSec 建议：IP 1 分钟=60，邮箱 10 分钟=600，IP 日窗口=86400
async function checkD1RateLimit(env, scope, key, limit, windowSec) {
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / windowSec) * windowSec;
  const row = await env.DB.prepare(
    "SELECT count FROM auth_rate_limits WHERE scope = ? AND window_start = ? AND key = ?"
  ).bind(scope, bucket, key).first();
  const cur = row ? row.count : 0;
  if (cur >= limit) return { ok: false, current: cur, limit, reset: bucket + windowSec };
  return { ok: true, current: cur };
}
async function bumpD1RateLimit(env, scope, key, windowSec) {
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / windowSec) * windowSec;
  await env.DB.prepare(
    `INSERT INTO auth_rate_limits (key, scope, window_start, count)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET count = count + 1`
  ).bind(key, scope, bucket).run();
}

// 全局熔断：今日发送量是否超过 SEND_CODE_DAILY_MAX
async function checkCircuitBreaker(env) {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD UTC
  const row = await env.DB.prepare(
    "SELECT total FROM auth_send_stats WHERE stat_date = ?"
  ).bind(today).first();
  const total = row ? row.total : 0;
  const max = parseInt(env.SEND_CODE_DAILY_MAX || "300", 10);
  if (total >= max) return { open: true, total, max };
  return { open: false, total, max };
}
async function bumpCircuitBreaker(env) {
  const today = new Date().toISOString().slice(0, 10);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO auth_send_stats (stat_date, total, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(stat_date) DO UPDATE SET total = total + 1, updated_at = ?`
  ).bind(today, now, now).run();
}

// 确保 auth_rate_limits / auth_send_stats 存在（Worker 首次调用自动建，D1 free tier 零成本）
// 注：Cloudflare D1 的 DB.exec() 不保证支持多语句，分开执行
async function ensureAuthGuardTables(env) {
  const tryCreate = async (sql) => {
    try { await env.DB.exec(sql); } catch {}
  };
  await tryCreate(`CREATE TABLE IF NOT EXISTS auth_rate_limits (
    key TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK(scope IN ('ip','email')),
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0
  )`);
  await tryCreate(`CREATE TABLE IF NOT EXISTS auth_send_stats (
    stat_date TEXT PRIMARY KEY,
    total INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`);
  // window_start 索引（每小时 cron 清理过期桶用）
  await tryCreate(`CREATE INDEX IF NOT EXISTS idx_auth_rl_window ON auth_rate_limits(window_start)`);
}

// 每小时 cron 清理 auth guard 过期数据：
//   auth_rate_limits：window_start < now - 86400（超过一天的滑动窗口桶全清）
//   auth_send_stats：保留最近 30 天，之前全删（熔断只关心今日）
async function purgeAuthGuardTables(env) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const dayAgo = now - 86400;
    const date30d = new Date(now - 30 * 86400 * 1000).toISOString().slice(0, 10);
    await env.DB.prepare("DELETE FROM auth_rate_limits WHERE window_start < ?").bind(dayAgo).run();
    await env.DB.prepare("DELETE FROM auth_send_stats WHERE stat_date < ?").bind(date30d).run();
  } catch (e) {
    console.warn("[cron] purge auth guard fail:", e.message);
  }
}

// POST /api/auth/send-code — 生成验证码 + 发邮件（含完整防护）
// 顺序：Turnstile 校验 → IP/邮箱限流 → 全局熔断 → 已注册检查 → 生成码写 KV → 发邮件
async function handleSendCode(request, env) {
  // 确保 D1 防护表存在（Worker 首次调用时自启动，后续走索引很快）
  await ensureAuthGuardTables(env);

  const body = await readBody(request);
  const { email, turnstile_token } = body || {};

  // 0) 邮箱格式校验
  if (!email || !EMAIL_RE.test(email)) return json({ error: "邮箱格式不对" }, 400);

  // 1) Turnstile 人机验证（没配 secret 时跳过，dev 调试用）
  const remoteIP = request.headers.get("cf-connecting-ip") || "unknown";
  const tRes = await verifyTurnstileToken(env, turnstile_token, remoteIP);
  if (!tRes.ok) {
    if (tRes.error === "CAPTCHA_REQUIRED" || tRes.error === "CAPTCHA_FAILED") {
      return json({ error: "验证没通过，刷新页面再试" }, 403);
    }
    return json({ error: "服务暂时不可用，请稍后再试" }, 503);
  }

  // 2) D1 限流：同 IP 1 分钟 ≤ 3 次
  const ip1m = `ip:1m:${remoteIP}`;
  const r1 = await checkD1RateLimit(env, "ip", ip1m, 3, 60);
  if (!r1.ok) return json({ error: "发得太频繁了，过一会儿再试" }, 429);

  // 2b) D1 限流：同 IP 每天 ≤ 20 次
  const ipDay = `ip:day:${remoteIP}`;
  const r1d = await checkD1RateLimit(env, "ip", ipDay, 20, 86400);
  if (!r1d.ok) return json({ error: "今天尝试次数太多，明天再试吧" }, 429);

  // 2c) D1 限流：同邮箱 10 分钟 ≤ 3 次
  const emKey = `email:10m:${email}`;
  const r2 = await checkD1RateLimit(env, "email", emKey, 3, 600);
  if (!r2.ok) return json({ error: "这个邮箱验证码发送太频繁，请 10 分钟后再试" }, 429);

  // 3) 全局熔断：今日发送量超 SEND_CODE_DAILY_MAX
  const cb = await checkCircuitBreaker(env);
  if (cb.open) {
    try { await logActivity(env, null, "auth_SEND_CODE_CIRCUIT_OPEN", { total: cb.total, max: cb.max }); } catch {}
    return json({ error: "今天注册的人太多啦，请明天再来试试" }, 429);
  }

  // 4) 已注册检查
  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "这个邮箱已经注册过了" }, 409);

  // 5) 生成验证码 + KV.put
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const kv = getVerifyKV(env);
  if (!kv) return json({ error: "验证码服务未配置" }, 503);
  await kv.put(`code:${email}`, code, { expirationTtl: 300 }); // 5 分钟

  // 6) 发邮件（只有走到这一步才写限流计数和熔断计数）
  const { html, text } = buildVerifyEmail(code);
  const subject = "【我的日记】注册验证码";
  let sendOk = false;
  try {
    await sendEmail(env, email, subject, html, text);
    sendOk = true;
  } catch (e) {
    return json({ error: `邮件发送失败：${e.message || e}` }, 500);
  }

  // 7) 发送成功 → 递增限流计数 + 熔断计数
  //    全部包在 try/catch 里——D1 写失败不影响用户（验证码已经发出去了）
  if (sendOk) {
    try {
      await Promise.all([
        bumpD1RateLimit(env, "ip", ip1m, 60),
        bumpD1RateLimit(env, "ip", ipDay, 86400),
        bumpD1RateLimit(env, "email", emKey, 600),
        bumpCircuitBreaker(env),
      ]);
    } catch (e) {
      console.error("[send-code] bump counters failed (non-fatal):", e.message);
      try { await logActivity(env, null, "auth_SEND_CODE_BUMP_FAIL", { email, ip: remoteIP, error: e.message }); } catch {}
    }
  }

  return json({ ok: true, dev_code: env.RESEND_API_KEY ? null : code });
}

// 校验验证码 + 清理
async function consumeVerifyCode(env, email, code) {
  const kv = getVerifyKV(env);
  const key = `code:${email}`;
  const expected = await kv.get(key);
  if (!expected) return { ok: false, error: "验证码已过期或不存在" };
  if (expected !== code) return { ok: false, error: "验证码不对" };
  await kv.delete(key);
  return { ok: true };
}

async function handleRegister(request, env, JWT_SECRET) {
  const { email, password, nickname, code } = await readBody(request);
  if (!email || !password || password.length < 6) return json({ error: "email and password(≥6) required" }, 400);
  if (!EMAIL_RE.test(email)) return json({ error: "邮箱格式不对" }, 400);
  if (!code) return json({ error: "请先获取验证码" }, 400);

  const verify = await consumeVerifyCode(env, email, String(code));
  if (!verify.ok) return json({ error: verify.error }, 400);

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "email already registered" }, 409);

  const salt = genSalt();
  const pwHash = await hashPassword(password, salt);
  const now = Date.now();
  const id = uuid();

  // 随机分配一个默认头像 key（8 只里挑一只）
  const AVATAR_POOL = ["avatar-plush","avatar-bunny","avatar-cat","avatar-bear","avatar-fox","avatar-pink-round","avatar-blue-round","avatar-purple-round"];
  const defaultAvatar = AVATAR_POOL[Math.abs(hashCode(email + now)) % AVATAR_POOL.length];

  await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, nickname, avatar, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, email, `${salt}$${pwHash}`, nickname || "", defaultAvatar, now, now, now).run();

  await env.DB.prepare(
    "INSERT INTO profiles (user_id, updated_at) VALUES (?, ?)"
  ).bind(id, now).run();

  const token = await signJWT({ uid: id, email }, JWT_SECRET);
  // 记录注册活动
  try { await logActivity(env, id, "register", null); } catch {}
  return json({ token, user: { id, email, nickname: nickname || "", avatar: defaultAvatar } }, 201);
}

// 简单字符串 hash，用于随机选头像
function hashCode(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0; return h; }

async function handleLogin(request, env, JWT_SECRET) {
  const { email, password } = await readBody(request);
  if (!email || !password) return json({ error: "email and password required" }, 400);

  const row = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!row) return json({ error: "invalid credentials" }, 401);

  const [salt, storedHash] = row.password_hash.split("$");
  const ok = await verifyPassword(password, storedHash, salt);
  if (!ok) return json({ error: "invalid credentials" }, 401);

  const token = await signJWT({ uid: row.id, email: row.email }, JWT_SECRET);
  // 更新登录时间（用于 DAU 统计）
  try {
    await env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
  } catch (e) {
    console.error("[login] last_login_at update failed:", e);
    dblog(env, 'auth', 'LOGIN_TIME_FAIL', { msg: e.message });
  }
  // 记录登录活动
  try { await logActivity(env, row.id, "login", null); } catch {}
  return json({ token, user: { id: row.id, email: row.email, nickname: row.nickname } });
}

async function handleChangePassword(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const { old_password, new_password } = await readBody(request);
  if (!old_password || !new_password) return json({ error: "旧密码和新密码都需要" }, 400);
  if (new_password.length < 6) return json({ error: "新密码至少 6 位" }, 400);

  const row = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.uid).first();
  if (!row) return json({ error: "用户不存在" }, 404);

  // 验证旧密码
  const [salt, storedHash] = row.password_hash.split("$");
  const ok = await verifyPassword(old_password, storedHash, salt);
  if (!ok) return json({ error: "旧密码不对" }, 401);

  // 生成新 hash 并更新
  const newSalt = genSalt();
  const newHash = await hashPassword(new_password, newSalt);
  const now = Date.now();
  await env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
    .bind(`${newSalt}$${newHash}`, now, user.uid).run();

  try { await logActivity(env, user.uid, "change_password", null); } catch {}
  return json({ ok: true });
}

async function handleMe(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);
  const row = await env.DB.prepare("SELECT id, email, nickname, avatar, identity, interests, onboarding_done, created_at FROM users WHERE id = ?").bind(user.uid).first();
  return json({ user: row });
}

// ====== Diaries ======
async function handleListDiaries(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const from = q.get("from");   // YYYY-MM-DD
  const to = q.get("to");
  const limit = parseInt(q.get("limit") || "100");

  let sql = "SELECT * FROM diaries WHERE user_id = ?";
  const binds = [user.uid];
  if (from) { sql += " AND date >= ?"; binds.push(from); }
  if (to)   { sql += " AND date <= ?"; binds.push(to); }
  sql += " ORDER BY date DESC LIMIT ?";
  binds.push(Math.min(limit, 365));

  const rows = await env.DB.prepare(sql).bind(...binds).all();
  const safeParse = (s, fallback) => { try { return JSON.parse(s || fallback); } catch { return fallback; } };
  const out = rows.results.map(r => ({
    ...r,
    blocks: safeParse(r.blocks, []),
    tags: safeParse(r.tags, []),
  }));
  return json({ diaries: out });
}

async function handleSaveDiary(request, env, JWT_SECRET, _params, ctx) {
  try {
    const user = await authUser(request, jwtSecrets(env));
    if (!user) return json({ error: "unauthorized" }, 401);

    const body = await readBody(request);
    const { id, date, template_id, title, mood_id, tags, weather, blocks,
            milestone_info, plan_info, deleted_at, capsule_unlock_at, wallpaper, show_lines } = body;
    if (!date) return json({ error: "date required" }, 400);

    const now = Date.now();
    const blocksJson = JSON.stringify(blocks || []);
    const tagsJson = JSON.stringify(tags || []);
    let tplId = template_id || "diary";
    console.log("[handleSaveDiary] 📥 template_id:", tplId, "milestone_info:", milestone_info ? JSON.stringify(milestone_info) : "(无)");

    // Upsert 策略（防重复核心）：
    // 1. 优先按前端传的 id 查 → 编辑已有日记（永远 UPDATE，不新建）
    // 2. 没传 id（新建）→
    //    - finance/milestone/plan 模板 → 查同 date + 同 template_id + 同 title 合并
    //    - time_capsule → 查同 date + 同解锁日期 合并
    //    - 其它模板（diary 等）→ 直接 INSERT！一天可以写多篇
    // ⚠️ migration 0019 已经去掉了 UNIQUE(user_id, date)，不再有每天一篇的硬约束
    const isCapsule = tplId === "time_capsule";
    // 只有这些模板有"语义唯一键合并"需求（重复保存要合并而不是新建）
    // diary 模板 → 一天可多篇，新建 = INSERT
    const mergeByTitle = tplId === "milestone" || tplId === "plan" || tplId === "finance";

    let existing = null;

    // 分支 1：按 id 查（编辑已有日记）
    if (id) {
      existing = await env.DB.prepare("SELECT id, template_id FROM diaries WHERE id = ? AND user_id = ?").bind(id, user.uid).first();
      // 🔴 如果前端切了模板（template_id 变了）→ 不 UPDATE 原日记
      // 而是走 INSERT（新建一条），保护原模板日记的 blocks 不被覆盖
      if (existing && existing.template_id !== tplId) {
        console.log("[handleSaveDiary] 🔀 template changed:", existing.template_id, "→", tplId, "→ INSERT new, keep original");
        dblog(env, "diary", "TEMPLATE_SWITCH_SPLIT", { from: existing.template_id, to: tplId, original_id: existing.id });
        existing = null;
      }
    }

    // 分支 2：没找到 OR 没传 id → 语义唯一键合并（仅 capsule / milestone / plan / finance）
    if (!existing) {
      const normalizedTitle = (title || "").trim();
      if (isCapsule && capsule_unlock_at) {
        // time_capsule：同 user + 同 date + 同解锁日期 → UPDATE
        existing = await env.DB.prepare(
          "SELECT id FROM diaries WHERE user_id = ? AND date = ? AND template_id = ? AND capsule_unlock_at = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1"
        ).bind(user.uid, date, tplId, capsule_unlock_at).first();
      } else if (mergeByTitle && normalizedTitle) {
        // finance/milestone/plan：同日期 + 同模板 + 同标题 → UPDATE
        existing = await env.DB.prepare(
          "SELECT id FROM diaries WHERE user_id = ? AND date = ? AND template_id = ? AND title = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1"
        ).bind(user.uid, date, tplId, normalizedTitle).first();
      }
      // diary 模板 & 其它：不合并 → 保持 existing=null → 走 INSERT（一天多篇）
    }

    let diaryId = existing?.id;
    if (existing) {
      await env.DB.prepare(
        `UPDATE diaries SET date=?, template_id=?, title=?, mood_id=?, tags=?, weather=?, blocks=?,
          deleted_at=?, capsule_unlock_at=?, wallpaper=?, show_lines=?, updated_at=?
         WHERE id=? AND user_id=?`
      ).bind(date, tplId, title || "", mood_id || "calm", tagsJson,
             weather ? JSON.stringify(weather) : null, blocksJson,
             deleted_at ?? null, capsule_unlock_at ?? null, wallpaper ?? null, show_lines ?? 1,
             now, existing.id, user.uid).run();
      console.log("[handleSaveDiary] 📝 UPDATE diary:", diaryId);
    } else {
      diaryId = uuid();
      await env.DB.prepare(
        `INSERT INTO diaries (id, user_id, date, template_id, title, mood_id, tags, weather, blocks,
          deleted_at, capsule_unlock_at, wallpaper, show_lines, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(diaryId, user.uid, date, tplId, title || "", mood_id || "calm",
             tagsJson, weather ? JSON.stringify(weather) : null, blocksJson,
             deleted_at ?? null, capsule_unlock_at ?? null, wallpaper ?? null, show_lines ?? 1,
             now, now).run();
      console.log("[handleSaveDiary] ✨ INSERT diary:", diaryId);
    }

    // ⭐ milestone 自动双写到子表（降级处理：失败不阻塞日记保存）
    const needMilestoneDualWrite = milestone_info && milestone_info.type;
    if (needMilestoneDualWrite) {
      try {
        console.log("[handleSaveDiary] 🎯 milestone 双写开始, diaryId:", diaryId, "type:", milestone_info.type);
        // 确保 diary template_id 是 milestone
        if (tplId !== "milestone") {
          await env.DB.prepare("UPDATE diaries SET template_id = ? WHERE id = ? AND user_id = ?").bind("milestone", diaryId, user.uid).run();
          tplId = "milestone";
        }
        // 查已存在（同一 diary_id）
        const existingM = await env.DB.prepare("SELECT id FROM milestones WHERE diary_id = ?").bind(diaryId).first();
        const mIcon = milestone_info.icon || "🎯";
        const mTitle = milestone_info.title || title || "纪念日";
        const mDesc = milestone_info.description || "";

        if (existingM) {
          await env.DB.prepare(
            `UPDATE milestones SET target_mm=?, target_dd=?, start_date=?, target_date=?, icon=?, title=?, description=?, diary_id=?, updated_at=?
             WHERE id=? AND user_id=?`
          ).bind(
            milestone_info.target_mm || null, milestone_info.target_dd || null,
            milestone_info.start_date || null, milestone_info.target_date || null,
            mIcon, mTitle, mDesc, diaryId, now, existingM.id, user.uid
          ).run();
          console.log("[handleSaveDiary] ✏️ UPDATE milestone:", existingM.id, "→", mTitle);
        } else {
          const mId = uuid();
          await env.DB.prepare(
            `INSERT INTO milestones (id, user_id, type, target_mm, target_dd, start_date, target_date, icon, title, description, diary_id, auto_created, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          ).bind(
            mId, user.uid, milestone_info.type,
            milestone_info.target_mm || null, milestone_info.target_dd || null,
            milestone_info.start_date || null, milestone_info.target_date || null,
            mIcon, mTitle, mDesc, diaryId, now, now
          ).run();
          console.log("[handleSaveDiary] ✨ INSERT milestone:", mId, "→", mTitle);
        }
      } catch (me) {
        console.error("[handleSaveDiary] ⚠️ milestone 双写失败（不影响日记）:", me.message);
      }
    }

    // ⭐ plan 自动双写到子表（降级处理：失败不阻塞日记保存）
    const needPlanDualWrite = plan_info && (plan_info.target_date || plan_info.title);
    if (needPlanDualWrite) {
      try {
        console.log("[handleSaveDiary] 🎯 plan 双写开始, diaryId:", diaryId);
        if (tplId !== "plan") {
          await env.DB.prepare("UPDATE diaries SET template_id = ? WHERE id = ? AND user_id = ?").bind("plan", diaryId, user.uid).run();
          tplId = "plan";
        }
        const existingP = await env.DB.prepare("SELECT id FROM plans WHERE diary_id = ?").bind(diaryId).first();
        const pIcon = plan_info.icon || "🎯";
        const pTitle = plan_info.title || title || "计划";
        const pDesc = plan_info.description || "";
        const pStatus = plan_info.status || "pending";

        if (existingP) {
          await env.DB.prepare(
            `UPDATE plans SET target_date=?, status=?, icon=?, title=?, description=?, diary_id=?, updated_at=?
             WHERE id=? AND user_id=?`
          ).bind(
            plan_info.target_date || null, pStatus, pIcon, pTitle, pDesc, diaryId, now, existingP.id, user.uid
          ).run();
          console.log("[handleSaveDiary] ✏️ UPDATE plan:", existingP.id, "→", pTitle);
        } else {
          const pId = uuid();
          await env.DB.prepare(
            `INSERT INTO plans (id, user_id, target_date, status, icon, title, description, diary_id, auto_created, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          ).bind(
            pId, user.uid, plan_info.target_date || null, pStatus, pIcon, pTitle, pDesc, diaryId, now, now
          ).run();
          console.log("[handleSaveDiary] ✨ INSERT plan:", pId, "→", pTitle, "target_date:", plan_info.target_date);
        }
      } catch (pe) {
        console.error("[handleSaveDiary] ⚠️ plan 双写失败（不影响日记）:", pe.message);
      }
    }

    // 异步 embedding（不阻塞主流程，ctx.waitUntil 托住防 GC）
    ctx.waitUntil(embedDiaryInBackground(env, diaryId, user.uid));
  forgetContext(user.uid);   // 🧠 小麦记得的：下次问答 / 回应立刻读到新日记
    // 日记存入 wiki_sources（史料），等用户触发汇入
    ctx.waitUntil(saveDiaryToWikiSources(env, diaryId, user.uid).catch(e =>
      console.error('[wiki] diary source save fail', e.message)
    ));

    try { await logActivity(env, user.uid, "save_diary", { id: diaryId, template_id: tplId }); } catch {}
    return json({ id: diaryId, ok: true });
  } catch (e) {
    console.error("[handleSaveDiary] ❌ 主流程异常:", e.message, e.stack);
    dblog(env, 'diary', 'SAVE_FAIL', { msg: e.message, stack: (e.stack || '').slice(0, 300) });
    return json({ error: "save_failed", detail: e.message }, 500);
  }
}

async function handleDeleteDiary(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const id = q.get("id");
  const force = q.get("force") === "1";  // 前端确认"真的硬删"才传

  if (!id) return json({ error: "id required" }, 400);

  if (force) {
    // 硬删（回收站清空 / 永久删除）
    await env.DB.prepare("DELETE FROM diaries WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
    // 同步删向量：否则永久删除的日记仍会被小麦检索/引用（隐私）
    try { await env.DB.prepare("DELETE FROM diary_embeddings WHERE diary_id = ? AND user_id = ?").bind(id, user.uid).run(); }
    catch (e) { console.error("[delete] embedding 清理失败:", e.message); }
    // 同步清理知识库：资料 + 只由这篇日记生成的页面
    await removeDiaryFromWiki(env, id, user.uid);
  } else {
    // 默认软删（设 deleted_at，拉列表时前端自己过滤）
    await env.DB.prepare("UPDATE diaries SET deleted_at = ? WHERE id = ? AND user_id = ?").bind(Date.now(), id, user.uid).run();
  }
  try { await logActivity(env, user.uid, "delete_diary", { id, force }); } catch {}
  return json({ ok: true });
}

async function handlePatchCapsule(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) return json({ error: "id required" }, 400);
  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
  const { unlockAt } = body || {};
  if (unlockAt !== null && (typeof unlockAt !== "number" || unlockAt <= Date.now())) {
    return json({ error: "unlockAt must be null (cancel) or future timestamp" }, 400);
  }
  // 确认日记属于该用户
  const existing = await env.DB.prepare("SELECT id FROM diaries WHERE id = ? AND user_id = ?").bind(id, user.uid).first();
  if (!existing) return json({ error: "not found" }, 404);
  if (unlockAt === null) {
    await env.DB.prepare("UPDATE diaries SET capsule_unlock_at = NULL WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  } else {
    await env.DB.prepare("UPDATE diaries SET capsule_unlock_at = ? WHERE id = ? AND user_id = ?").bind(unlockAt, id, user.uid).run();
  }
  return json({ ok: true });
}

// ====== Profile ======
async function handleGetProfile(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const u = await env.DB.prepare("SELECT id, email, nickname, avatar, identity, interests, onboarding_done FROM users WHERE id = ?").bind(user.uid).first();
  const p = await env.DB.prepare("SELECT * FROM profiles WHERE user_id = ?").bind(user.uid).first();
  const countRow = await env.DB.prepare("SELECT COUNT(*) as c FROM diaries WHERE user_id = ? AND (deleted_at IS NULL OR deleted_at = '')").bind(user.uid).first();

  // 统计总字数（应用层，D1 不支持 json_length）
  const allBlocks = await env.DB.prepare("SELECT blocks FROM diaries WHERE user_id = ? AND (deleted_at IS NULL OR deleted_at = '')").bind(user.uid).all();
  let totalWords = 0;
  for (const row of allBlocks.results) {
    try {
      const blocks = JSON.parse(row.blocks || "[]");
      for (const b of blocks) {
        if (b.kind === "text" && b.content) totalWords += b.content.length;
      }
    } catch {}
  }

  return json({
    user: u,
    profile: p,
    stats: {
      total_diaries: countRow?.c || 0,
      streak_days: p?.streak_days || 0,
      total_words: totalWords,
    },
  });
}

async function handlePatchProfile(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const now = Date.now();

  // 更新 profiles 表
  const allowedProfile = ["bio", "theme", "default_mood", "daily_goal", "remind_enabled", "remind_time", "font"];
  const patches = allowedProfile.filter(k => body[k] !== undefined).map(k => `${k} = ?`);
  if (patches.length) {
    const values = allowedProfile.filter(k => body[k] !== undefined).map(k => body[k]);
    values.push(now, user.uid);
    await env.DB.prepare(`UPDATE profiles SET ${patches.join(", ")}, updated_at = ? WHERE user_id = ?`).bind(...values).run();
  }

  // 更新 users 表（nickname/avatar + onboarding 字段）
  const allowedUser = ["nickname", "avatar", "identity", "interests", "onboarding_done"];
  const uPatches = allowedUser.filter(k => body[k] !== undefined).map(k => `${k} = ?`);
  if (uPatches.length) {
    const uValues = allowedUser.filter(k => body[k] !== undefined).map(k => body[k]);
    uValues.push(now, user.uid);
    await env.DB.prepare(`UPDATE users SET ${uPatches.join(", ")}, updated_at = ? WHERE id = ?`).bind(...uValues).run();
  }

  return json({ ok: true });
}

// ====== Feedback ======
async function handleSubmitFeedback(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { type = "suggestion", title = "", content, app_version = "0.1.0", device = "" } = body;
  if (!content || !content.trim()) return json({ error: "content required" }, 400);
  if (content.length > 2000) return json({ error: "content too long (max 2000 chars)" }, 400);

  const now = Date.now();
  const id = uuid();

  await env.DB.prepare(
    `INSERT INTO feedbacks (id, user_id, type, title, content, app_version, device, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.uid, type, title, content.trim(), app_version, device, now).run();

  return json({ id, ok: true });
}

async function handleListFeedbacks(request, env) {
  const q = new URL(request.url).searchParams;
  const key = q.get("key") || request.headers.get("X-Admin-Key");
  if (!env.ADMIN_KEY) return json({ error: "admin_key_not_configured" }, 503);
  if (key !== env.ADMIN_KEY) return json({ error: "forbidden" }, 403);

  const limit = Math.min(parseInt(q.get("limit") || "50"), 200);
  const rows = await env.DB.prepare(
    `SELECT f.*, u.email, u.nickname FROM feedbacks f
     JOIN users u ON f.user_id = u.id
     ORDER BY f.created_at DESC LIMIT ?`
  ).bind(limit).all();

  return json({ feedbacks: rows.results });
}

// ====== Templates ======
async function handleSaveTemplate(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { name, icon = "📋", description = "", blocks = [], default_title = "", default_tags = [], wallpaper = "", show_lines = 1, default_mood_id = "", keywords = "" } = body;
  if (!name || !name.trim()) return json({ error: "name required" }, 400);
  if (!blocks.length) return json({ error: "blocks required" }, 400);

  const u = await env.DB.prepare("SELECT nickname FROM users WHERE id = ?").bind(user.uid).first();
  const now = Date.now();
  const id = uuid();

  await env.DB.prepare(
    `INSERT INTO templates (id, user_id, name, icon, description, keywords, blocks, default_title, default_tags, wallpaper, show_lines, default_mood_id, is_public, author_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).bind(id, user.uid, name.trim(), icon, description, keywords,
     JSON.stringify(blocks), default_title, JSON.stringify(default_tags),
     wallpaper, show_lines ? 1 : 0, default_mood_id,
     u?.nickname || user.uid.slice(0, 8), now, now).run();

  return json({ id, ok: true });
}

async function handleListTemplates(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const scope = q.get("scope") || "mine"; // mine | public | all

  let rows;
  if (scope === "mine") {
    rows = await env.DB.prepare(
      "SELECT * FROM templates WHERE user_id = ? ORDER BY updated_at DESC"
    ).bind(user.uid).all();
  } else if (scope === "public") {
    rows = await env.DB.prepare(
      "SELECT * FROM templates WHERE is_public = 1 ORDER BY updated_at DESC LIMIT 100"
    ).all();
  } else {
    rows = await env.DB.prepare(
      "SELECT * FROM templates WHERE user_id = ? OR is_public = 1 ORDER BY updated_at DESC LIMIT 100"
    ).bind(user.uid).all();
  }

  const out = rows.results.map(r => ({
    id: r.id,
    name: r.name,
    icon: r.icon,
    description: r.description,
    keywords: r.keywords || "",
    blocks: JSON.parse(r.blocks || "[]"),
    default_title: r.default_title,
    default_tags: JSON.parse(r.default_tags || "[]"),
    wallpaper: r.wallpaper,
    show_lines: r.show_lines === 1,
    default_mood_id: r.default_mood_id,
    is_public: r.is_public === 1,
    author_id: r.user_id,
    author_name: r.author_name || "",
    is_owner: r.user_id === user.uid,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  return json({ templates: out });
}

async function handleDeleteTemplate(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const id = q.get("id");
  if (!id) return json({ error: "id required" }, 400);

  await env.DB.prepare("DELETE FROM templates WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  return json({ ok: true });
}

async function handleUpdateTemplate(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { id } = body;
  if (!id) return json({ error: "id required" }, 400);

  const existing = await env.DB.prepare("SELECT id FROM templates WHERE id = ? AND user_id = ?").bind(id, user.uid).first();
  if (!existing) return json({ error: "not found" }, 404);

  const now = Date.now();
  const fields = [];
  const values = [];
  const allowed = ["name", "icon", "description", "keywords", "blocks", "default_title", "default_tags", "wallpaper", "show_lines", "default_mood_id"];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      fields.push(`${key} = ?`);
      if (key === "blocks" || key === "default_tags") {
        values.push(JSON.stringify(body[key]));
      } else if (key === "show_lines") {
        values.push(body[key] ? 1 : 0);
      } else {
        values.push(body[key]);
      }
    }
  }
  if (!fields.length) return json({ ok: true });

  fields.push("updated_at = ?");
  values.push(now, id, user.uid);

  await env.DB.prepare(`UPDATE templates SET ${fields.join(", ")} WHERE id = ? AND user_id = ?`).bind(...values).run();
  return json({ ok: true });
}

async function handleShareTemplate(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { id, is_public } = body;
  if (!id) return json({ error: "id required" }, 400);

  const u = await env.DB.prepare("SELECT nickname FROM users WHERE id = ?").bind(user.uid).first();
  const now = Date.now();

  await env.DB.prepare(
    "UPDATE templates SET is_public = ?, author_name = COALESCE(author_name, ?), updated_at = ? WHERE id = ? AND user_id = ?"
  ).bind(is_public ? 1 : 0, u?.nickname || "", now, id, user.uid).run();

  return json({ ok: true });
}

// ====== Papers (信纸库) ======
async function handleSavePaper(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { name, description = "", image_data, thumbnail = "", show_lines = 1 } = body;
  if (!name || !name.trim()) return json({ error: "name required" }, 400);
  if (!image_data) return json({ error: "image_data required" }, 400);

  const u = await env.DB.prepare("SELECT nickname FROM users WHERE id = ?").bind(user.uid).first();
  const now = Date.now();
  const id = uuid();

  await env.DB.prepare(
    `INSERT INTO papers (id, user_id, name, description, image_data, thumbnail, show_lines, is_public, author_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).bind(id, user.uid, name.trim(), description, image_data, thumbnail,
     show_lines ? 1 : 0, u?.nickname || user.uid.slice(0, 8), now, now).run();

  return json({ id, ok: true });
}

async function handleListPapers(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const scope = q.get("scope") || "mine";

  let rows;
  if (scope === "mine") {
    rows = await env.DB.prepare(
      "SELECT * FROM papers WHERE user_id = ? ORDER BY updated_at DESC"
    ).bind(user.uid).all();
  } else if (scope === "public") {
    rows = await env.DB.prepare(
      "SELECT * FROM papers WHERE is_public = 1 ORDER BY updated_at DESC LIMIT 100"
    ).all();
  } else {
    rows = await env.DB.prepare(
      "SELECT * FROM papers WHERE user_id = ? OR is_public = 1 ORDER BY updated_at DESC LIMIT 100"
    ).bind(user.uid).all();
  }

  const out = rows.results.map(r => ({
    id: r.id,
    name: r.name,
    description: r.description,
    image_data: r.image_data,
    thumbnail: r.thumbnail,
    show_lines: r.show_lines === 1,
    is_public: r.is_public === 1,
    author_id: r.user_id,
    author_name: r.author_name || "",
    is_owner: r.user_id === user.uid,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  return json({ papers: out });
}

async function handleDeletePaper(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const id = q.get("id");
  if (!id) return json({ error: "id required" }, 400);

  await env.DB.prepare("DELETE FROM papers WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  return json({ ok: true });
}

async function handleSharePaper(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { id, is_public } = body;
  if (!id) return json({ error: "id required" }, 400);

  const u = await env.DB.prepare("SELECT nickname FROM users WHERE id = ?").bind(user.uid).first();
  const now = Date.now();

  await env.DB.prepare(
    "UPDATE papers SET is_public = ?, author_name = COALESCE(author_name, ?), updated_at = ? WHERE id = ? AND user_id = ?"
  ).bind(is_public ? 1 : 0, u?.nickname || "", now, id, user.uid).run();

  return json({ ok: true });
}

// ====== Milestones (纪念日) ======
async function handleSaveMilestone(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { type, target_mm, target_dd, start_date, target_date, icon = "🎯", title, description = "", diary_id, auto_created = 0 } = body;
  if (!title || !title.trim()) return json({ error: "title required" }, 400);
  if (!["fixed", "start", "countdown"].includes(type)) return json({ error: "type must be fixed|start|countdown" }, 400);

  const now = Date.now();
  const id = uuid();

  await env.DB.prepare(
    `INSERT INTO milestones (id, user_id, type, target_mm, target_dd, start_date, target_date, icon, title, description, diary_id, auto_created, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.uid, type,
     target_mm ?? null, target_dd ?? null, start_date ?? null, target_date ?? null,
     icon, title.trim(), description, diary_id || null, auto_created ? 1 : 0, now, now).run();

  return json({ id, ok: true });
}

async function handleListMilestones(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const rows = await env.DB.prepare(
    "SELECT * FROM milestones WHERE user_id = ? ORDER BY updated_at DESC"
  ).bind(user.uid).all();

  const out = rows.results.map(r => ({
    id: r.id,
    type: r.type,
    target_mm: r.target_mm,
    target_dd: r.target_dd,
    start_date: r.start_date,
    target_date: r.target_date,
    icon: r.icon,
    title: r.title,
    description: r.description,
    diary_id: r.diary_id,
    auto_created: r.auto_created === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  return json({ milestones: out });
}

async function handleDeleteMilestone(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const id = q.get("id");
  if (!id) return json({ error: "id required" }, 400);

  await env.DB.prepare("DELETE FROM milestones WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  return json({ ok: true });
}

async function handleUpdateMilestone(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { id } = body;
  if (!id) return json({ error: "id required" }, 400);

  const existing = await env.DB.prepare("SELECT id FROM milestones WHERE id = ? AND user_id = ?").bind(id, user.uid).first();
  if (!existing) return json({ error: "not found" }, 404);

  const now = Date.now();
  const fields = [];
  const values = [];
  const allowed = ["type", "target_mm", "target_dd", "start_date", "target_date", "icon", "title", "description", "diary_id"];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      fields.push(`${key} = ?`);
      values.push(body[key]);
    }
  }
  if (!fields.length) return json({ ok: true });

  fields.push("updated_at = ?");
  values.push(now, id, user.uid);

  await env.DB.prepare(`UPDATE milestones SET ${fields.join(", ")} WHERE id = ? AND user_id = ?`).bind(...values).run();
  return json({ ok: true });
}



// ====== Plans (计划) ======
async function handleSavePlan(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { target_date, icon = "🎯", title, description = "", diary_id, auto_created = 0, status = "pending" } = body;
  if (!title || !title.trim()) return json({ error: "title required" }, 400);

  const now = Date.now();
  const id = uuid();

  await env.DB.prepare(
    `INSERT INTO plans (id, user_id, target_date, status, icon, title, description, diary_id, auto_created, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, user.uid, target_date || null, status, icon, title.trim(), description, diary_id || null, auto_created ? 1 : 0, now, now).run();

  return json({ id, ok: true });
}

async function handleListPlans(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const rows = await env.DB.prepare(
    "SELECT * FROM plans WHERE user_id = ? ORDER BY target_date ASC, updated_at DESC"
  ).bind(user.uid).all();

  const today = new Date().toISOString().slice(0, 10);
  const out = rows.results.map(r => ({
    id: r.id,
    target_date: r.target_date,
    status: r.status,
    icon: r.icon,
    title: r.title,
    description: r.description,
    diary_id: r.diary_id,
    auto_created: r.auto_created === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
    // 前端算状态时用
    days_until: r.target_date ? Math.ceil((new Date(r.target_date) - new Date(today)) / 86400000) : null,
  }));

  return json({ plans: out });
}

async function handleDeletePlan(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const q = new URL(request.url).searchParams;
  const id = q.get("id");
  if (!id) return json({ error: "id required" }, 400);

  await env.DB.prepare("DELETE FROM plans WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  return json({ ok: true });
}

async function handleUpdatePlan(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  const body = await readBody(request);
  const { id } = body;
  if (!id) return json({ error: "id required" }, 400);

  const existing = await env.DB.prepare("SELECT id FROM plans WHERE id = ? AND user_id = ?").bind(id, user.uid).first();
  if (!existing) return json({ error: "not found" }, 404);

  const now = Date.now();
  const fields = [];
  const values = [];
  const allowed = ["target_date", "status", "icon", "title", "description", "diary_id"];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      fields.push(`${key} = ?`);
      values.push(body[key]);
    }
  }
  if (!fields.length) return json({ ok: true });

  fields.push("updated_at = ?");
  values.push(now, id, user.uid);

  await env.DB.prepare(`UPDATE plans SET ${fields.join(", ")} WHERE id = ? AND user_id = ?`).bind(...values).run();
  return json({ ok: true });
}
// ====== Daily Summaries (每日 AI 总结) ======
async function handleSaveSummary(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);

  const body = await readBody(request);
  const { date, summary, diary_count = 0 } = body;
  if (!date || !summary) return json({ error: 'date and summary required' }, 400);

  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR REPLACE INTO daily_summaries (user_id, date, summary, diary_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(user.uid, date, summary, diary_count, now, now).run();

  return json({ ok: true });
}

async function handleListSummaries(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);

  const rows = await env.DB.prepare(
    'SELECT * FROM daily_summaries WHERE user_id = ? ORDER BY date DESC'
  ).bind(user.uid).all();

  return json({ summaries: rows.results });
}
// ======= AI 知识库问答模块 =======

function extractDiaryText(diary) {
  if (!diary) return '';
  const parts = [];
  if (diary.title) parts.push(diary.title);
  // body 和 blocks 都可能是 JSON 数组，prod 用 blocks，dev 用 body
  const raw = diary.blocks ?? diary.body;
  try {
    const blocks = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        // ⚠️ 日记块的真实字段是 kind / content（见 src/types.ts DiaryBlock）
        // 旧代码只认 type/text → 所有日记的向量都只有标题，正文从没进过检索
        const kind = b?.kind ?? b?.type;
        const t = String(b?.content ?? b?.text ?? '').trim();
        if (!t) continue;
        if (kind === 'text' || kind === 'paragraph' || kind === 'quote' || kind === 'heading') parts.push(t);
        else if (kind === 'checkbox') parts.push((b.checked ? '已完成：' : '待办：') + t);
        else if (kind === 'finance_item') parts.push(`${b.direction === 'income' ? '收入' : '花费'} ${t} ${b.value ?? ''}元`);
        else if (kind === 'book') parts.push(`读书：《${t}》`);
      }
    }
  } catch {}
  return parts.join('\n').trim();
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; normA += a[i] * a[i]; normB += b[i] * b[i]; }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ===== 混合检索辅助 =====
// 中文停用词（极简版，够用就行）
const STOPWORDS = new Set(['的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们',
  '这', '那', '有', '没', '不', '也', '就', '都', '还', '要', '会', '能', '去', '来', '看', '想', '说',
  '啊', '吗', '呢', '吧', '哦', '呀', '嗯', '唉', '哎', '啦',
  '什么', '怎么', '为什么', '哪里', '哪个', '多少', '几', '很', '特别', '比较', '稍微', '非常',
  '一下', '一会', '一些', '这个', '那个', '现在', '以后', '之前', '时候', '可能', '应该', '知道']);

// 从 query 提取关键词：n-gram (2~4 字) + 英文/数字 token
// 简单策略：多 gram 优先，尽量不过度过滤
function extractKeywords(query) {
  if (!query) return [];
  const tokens = new Set();
  // 中文 n-gram 只在纯中文部分切：英文/数字单独走整词，避免把 "VPN" 切成 "VP"、"PN" 这种噪声
  const cleaned = query.replace(/[，。！？、；：""''（）【】《》…\s]/g, '').replace(/[a-zA-Z0-9]+/g, ' ').replace(/\s+/g, '').trim();

  // 英文/数字：整词（单字母忽略）
  (query.match(/[a-zA-Z0-9]+/g) || []).forEach(t => {
    if (t.length > 1) tokens.add(t.toLowerCase());
  });

  // 中文：先出 2 字词（召回主力），再补 3 字词（精准），最后整句短语
  // 旧实现是 4→3→2 生成后 slice(0,12)，结果 12 个配额被"问题开头几个四字串"占满；
  // 四字串几乎不会在文档里原样出现，而真正能命中的两字词全被截掉 → 关键词通道等于失效。
  if (cleaned.length >= 2) {
    const bi = new Set();
    for (let i = 0; i <= cleaned.length - 2; i++) {
      const g = cleaned.slice(i, i + 2);
      if ([...g].every(ch => STOPWORDS.has(ch))) continue;
      bi.add(g);
    }
    [...bi].slice(0, 14).forEach(g => tokens.add(g));

    if (cleaned.length >= 3) {
      const tri = new Set();
      for (let i = 0; i <= cleaned.length - 3; i++) {
        const g = cleaned.slice(i, i + 3);
        if ([...g].every(ch => STOPWORDS.has(ch))) continue;
        tri.add(g);
      }
      [...tri].slice(0, 8).forEach(g => tokens.add(g));
    }
    // 短问句（≤12 字）整句也当一个词，命中标题时很准
    if (cleaned.length <= 12) tokens.add(cleaned);
  }
  return [...tokens].slice(0, 24);
}

// 算 content 里的关键词匹配分：频率 + 位置加权（前面出现权重高）
// 词长加权：2 字词噪声大、3 字以上更可信，命中时给更高分
function keywordScore(content, keywords) {
  if (!keywords.length || !content) return 0;
  // 统一小写后匹配：英文缩写常一边大写一边小写（VPN vs vpn），否则整条英文命中全丢
  const hay = content.toLowerCase();
  let score = 0;
  let weightSum = 0;
  for (const kw of keywords) {
    const w = kw.length >= 3 ? 1.5 : 1;
    weightSum += w;
    const k = kw.toLowerCase();
    const pos = hay.indexOf(k);
    if (pos === -1) continue;
    const count = hay.split(k).length - 1;
    const posBonus = Math.max(0, 1 - pos / Math.max(hay.length, 1));
    score += (count * 0.3 + posBonus * 0.5) * w;
  }
  return Math.min(1, score / Math.max(weightSum, 1));
}

// ===== 知识库问答：页面片段选取 =====
// 背景：知识库页面是结构化长页（多个 ## 小节）。旧实现每页只取前 250 字，
// 问到第 2 个小节之后的内容时，模型根本看不到 → 误判"知识库里没有"。
// 这里按小节切分，用已有的关键词打分挑出最相关的几节，再按原文顺序拼回。
// 注意：内容本身就短于预算时，直接整段返回 —— 与旧行为完全一致。
function selectRelevantSnippet(content, keywords, budget = 800) {
  const text = String(content || '').trim();
  if (!text) return '';
  if (text.length <= budget) return text;

  // 1) 切段：优先按 Markdown 标题，其次空行，最后按单换行
  let parts = text.split(/\n(?=#{1,6}\s)/).map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) parts = text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) parts = text.split('\n').map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return text.slice(0, budget);

  // 2) 打分：关键词命中 + 轻微位置加成（首节通常是定义/概述，不能丢）
  const scored = parts.map((p, i) => ({
    i,
    score: keywordScore(p, keywords || []) + 0.15 / (i + 3),
  }));

  // 3) 预算内贪心选取，首节保底
  const picked = new Set([0]);
  let used = Math.min(parts[0].length, budget);
  if (used >= budget) return parts[0].slice(0, budget);
  for (const s of scored.slice().sort((a, b) => b.score - a.score)) {
    if (picked.has(s.i)) continue;
    if (used + parts[s.i].length + 2 > budget) continue;
    picked.add(s.i);
    used += parts[s.i].length + 2;
  }

  // 4) 按原文顺序拼接
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (!picked.has(i)) continue;
    const piece = parts[i].length > budget ? parts[i].slice(0, budget) : parts[i];
    out = out ? `${out}\n${piece}` : piece;
    if (out.length >= budget) return out.slice(0, budget).trim();
  }
  return out.trim() || text.slice(0, budget);
}

// ===== 原始资料分块 =====
// 为什么需要：页面是 LLM 重写过的产物，命令、参数、数字这类细节会被压缩掉；
// 而且"资料汇入了但还没生成页面"时，原来完全检索不到，用户以为没导进去。
// 这里把资料原文按段落聚合成 chunk，直接参与关键词检索（与页面检索并列，互不替代）。
function chunkSourceText(text, size = 600, overlap = 80) {
  const t = String(text || '').replace(/\r/g, '').trim();
  if (!t) return [];
  if (t.length <= size) return [t];

  const paras = t.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const p of paras) {
    if (p.length > size) {
      if (buf) { chunks.push(buf); buf = ''; }
      const step = Math.max(1, size - overlap);
      for (let i = 0; i < p.length; i += step) {
        chunks.push(p.slice(i, i + size));
        if (i + size >= p.length) break;
      }
      continue;
    }
    if (buf && buf.length + p.length + 2 > size) { chunks.push(buf); buf = p; }
    else buf = buf ? `${buf}\n\n${p}` : p;
  }
  if (buf) chunks.push(buf);
  return chunks;
}

// ===== 长期记忆 =====
// MEMORY_ENABLED 开关不再用模块级常量——从 env.MEMORY_ENABLED 读取，在 handleAsk 内判断（默认开；显式设 'false' 才关）
const MAX_MEMORIES_IN_PROMPT = 15;     // 最多塞进 prompt 的记忆数
const MAX_EXTRACT_PER_TURN = 3;        // 每轮对话最多提取的候选记忆

// ===== 多源结构化事实加载：并行查 4 张表 → 格式化文本块 =====
// 设计原则：每张表独立 try-catch，一张挂了不影响其他；Promise.all 并行，总延迟 ≈ 单表查询
async function loadStructuredFacts(env, uid) {
  // 1. profiles：用户统计数据
  const profileF = env.DB.prepare(
    "SELECT total_diaries, total_words, streak_days, daily_goal FROM profiles WHERE user_id = ?"
  ).bind(uid).first().catch(() => null);

  // 2. plans：用户跑马灯里的正式计划
  const plansF = env.DB.prepare(
    "SELECT icon, title, target_date, status FROM plans WHERE user_id = ? AND status != 'done' ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'overdue' THEN 1 ELSE 2 END, target_date ASC NULLS LAST LIMIT 10"
  ).bind(uid).all().catch(() => ({ results: [] }));

  // 3. milestones：纪念日/倒计时
  const milestonesF = env.DB.prepare(
    "SELECT icon, title, type, target_date, target_mm, target_dd FROM milestones WHERE user_id = ? ORDER BY target_date ASC NULLS LAST, target_mm ASC NULLS LAST LIMIT 15"
  ).bind(uid).all().catch(() => ({ results: [] }));

  // 4. daily_summaries：AI 每日总结（最近 3 天）
  const summariesF = env.DB.prepare(
    "SELECT date, summary, diary_count FROM daily_summaries WHERE user_id = ? ORDER BY date DESC LIMIT 3"
  ).bind(uid).all().catch(() => ({ results: [] }));

  try {
    const [profileRow, plansResp, milestonesResp, summariesResp] = await Promise.all([
      profileF, plansF, milestonesF, summariesF,
    ]);

    const blocks = [];

    // ==== 用户统计 ====
    const profile = profileRow || {};
    const statLines = [];
    if (profile.total_diaries) statLines.push(`共写了 ${profile.total_diaries} 篇日记`);
    if (profile.total_words) statLines.push(`累计 ${profile.total_words} 字`);
    if (profile.streak_days) statLines.push(`连续写日记 ${profile.streak_days} 天`);
    if (profile.daily_goal) statLines.push(`每日目标 ${profile.daily_goal} 篇`);
    if (statLines.length) blocks.push(`【用户统计】\n${statLines.join('、')}`);

    // ==== 正式计划（跑马灯）====
    const plans = (plansResp?.results || []);
    if (plans.length) {
      const lines = plans.map((p, i) => {
        const date = p.target_date ? `（${p.target_date}）` : '';
        const st = p.status === 'overdue' ? ' ⚠️已过期' : '';
        return `[计划${i+1}] ${p.icon || '🎯'} ${p.title}${date}${st}`;
      });
      blocks.push(`【用户的正式计划（跑马灯）】\n${lines.join('\n')}\n（这些是用户明确设置的计划，比日记里的提及更权威）`);
    }

    // ==== 纪念日/倒计时 ====
    const milestones = (milestonesResp?.results || []);
    if (milestones.length) {
      const lines = milestones.map((m, i) => {
        let date;
        if (m.target_date) date = `（${m.target_date}）`;
        else if (m.target_mm && m.target_dd) date = `（每年 ${m.target_mm}月${m.target_dd}日）`;
        else date = '';
        return `[纪念${i+1}] ${m.icon || '🎯'} ${m.title}${date}`;
      });
      blocks.push(`【用户的纪念日/倒计时】\n${lines.join('\n')}`);
    }

    // ==== 每日总结 ====
    const summaries = (summariesResp?.results || []);
    if (summaries.length) {
      const lines = summaries.map(s => `[${s.date}] ${s.summary}（当日写了 ${s.diary_count || 0} 篇）`);
      blocks.push(`【最近几天的 AI 每日总结】\n${lines.join('\n')}`);
    }

    return blocks.join('\n\n');
  } catch (e) {
    console.warn('[loadStructuredFacts] 整体失败:', e.message);
    return '';
  }
}

// 加载用户 active 记忆 → 格式化为 system prompt 片段
async function loadMemories(env, uid) {
  try {
    const r = await env.DB.prepare(
      "SELECT type, content, confidence FROM user_memory WHERE user_id = ? AND status = 'active' ORDER BY confidence DESC, updated_at DESC LIMIT ?"
    ).bind(uid, MAX_MEMORIES_IN_PROMPT).all();
    const rows = r.results || [];
    if (!rows.length) return '';
    const typeLabel = { profile: '个人资料', preference: '偏好', fact: '事实', task: '待办', interest: '兴趣' };
    return rows.map(m => `- [${typeLabel[m.type] || m.type}] ${m.content}`).join('\n');
  } catch (e) {
    return '';
  }
}

// 用 LLM 从这轮对话里提取可能的记忆候选
// 只有用户说了"关于自己"的话才值得提取记忆（省掉大部分无意义的模型调用）
const MEMORY_HINT_RE = /我(是|叫|在|住|喜欢|爱|讨厌|不喜欢|不爱|怕|习惯|一般|经常|每天|每周|打算|计划|准备|想要|决定|开始|正在|最近在|家|的(孩子|宝宝|女儿|儿子|老婆|老公|妈|爸|生日|工作|职业))|记住|别忘了/;
const MEMORY_MIN_CONFIDENCE = 0.8;
function shouldExtractMemory(userMsg) {
  const t = String(userMsg || '').trim();
  if (t.length < 4) return false;
  // 纯提问（问自己的日记/数据）不含新事实
  if (/^(我)?(上|这|今|昨|前)?(周|个月|月|年|天)?.{0,6}(多少|几|哪|什么时候|有没有|吗|呢)[？?]?$/.test(t)) return false;
  return MEMORY_HINT_RE.test(t);
}

async function extractMemoryCandidates(env, userMsg, _aiReply) {
  // ⚠️ 只把用户原话交给提取器：带上 AI 回答会让 8B 模型把小麦说的话当成"用户事实"存下来，
  // 之后每轮都注入 prompt → 错误自我固化（和知识库链路注释里说的是同一个坑）
  if (!shouldExtractMemory(userMsg)) return [];
  const sys = `你是一个记忆提取器。从用户的消息中提取值得记住的用户画像/偏好/事实/待办/兴趣。
规则：
1. 只提取用户在这句话里**明确陈述**的关于自己的信息；提问、猜测、假设都不算
2. 置信度：profile(0.9) > preference(0.8) > fact(0.7) > task(0.7) > interest(0.6)
3. 内容简洁，完整句子
4. 完全不确定就返回空数组

严格输出 JSON：{"memories": [{"type": "preference", "content": "用户喜欢爵士音乐", "confidence": 0.8}]}`;
  const msgs = [
    { role: 'system', content: sys },
    { role: 'user', content: `用户说：${userMsg}` },
  ];
  try {
    // 用 Workers AI 免费模型（快速稳定，不依赖 Agnes）
    const res = await env.AI.run(LLM_MODEL, {
      messages: msgs,
      max_tokens: 300,
    });
    const raw = workersAIText(res) || res?.output || (typeof res === 'string' ? res : JSON.stringify(res));
    console.log('[extract] raw=', String(raw).slice(0, 200));
    // 用正则提取 JSON 块
    const m = String(raw).match(/\{[\s\S]*\}/);
    if (!m) { console.log('[extract] no json found'); return []; }
    const parsed = JSON.parse(m[0]);
    const mems = (parsed.memories || []).slice(0, MAX_EXTRACT_PER_TURN);
    console.log('[extract] mems=', JSON.stringify(mems));
    const VALID_TYPES = new Set(['profile', 'preference', 'fact', 'task', 'interest']);
    return mems
      .map(x => ({ ...x, confidence: Math.min(1, Math.max(0, Number(x.confidence) || 0)) }))
      .filter(x => VALID_TYPES.has(x.type) && x.content && x.content.length >= 4 && x.confidence >= MEMORY_MIN_CONFIDENCE);
  } catch (e) { console.log('[extract] error=', e.message); return []; }
}

// 把记忆候选 upsert 到 DB（同 user_id + content 唯一）
async function saveMemories(env, uid, candidates) {
  if (!candidates.length) return 0;
  const stmt = env.DB.prepare(
    `INSERT INTO user_memory (user_id, type, content, confidence, status)
     VALUES (?, ?, ?, ?, 'active')
     ON CONFLICT(user_id, content) DO UPDATE SET
       confidence = MAX(confidence, excluded.confidence),
       updated_at = datetime('now','localtime')`
  );
  const batch = candidates.map(c => stmt.bind(uid, c.type, c.content, c.confidence));
  try { await env.DB.batch(batch); } catch (e) { console.error('[memory] batch failed:', e.message); return 0; }
  return candidates.length;
}

// ===== Memory API handlers =====
async function handleListMemory(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const r = await env.DB.prepare(
    "SELECT id, type, content, confidence, status, created_at FROM user_memory WHERE user_id = ? AND status != 'archived' ORDER BY confidence DESC, updated_at DESC LIMIT 50"
  ).bind(user.uid).all();
  return json({ memories: r.results });
}

async function handleAddMemory(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const { type, content, confidence } = await request.json();
  if (!content || content.length < 2) return json({ error: 'content too short' }, 400);
  const VALID_TYPES = new Set(['profile', 'preference', 'fact', 'task', 'interest']);
  const t = VALID_TYPES.has(type) ? type : 'fact';
  const r = await env.DB.prepare(
    `INSERT INTO user_memory (user_id, type, content, confidence, status)
     VALUES (?, ?, ?, ?, 'active')
     ON CONFLICT(user_id, content) DO UPDATE SET updated_at = datetime('now','localtime')`
  ).bind(user.uid, t, content, confidence || 0.7).run();
  return json({ ok: true, id: r.lastRowId });
}

async function handleEditMemory(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) return json({ error: 'missing id' }, 400);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  const { content } = body || {};
  if (!content || typeof content !== 'string') return json({ error: 'content required' }, 400);
  await env.DB.prepare("UPDATE user_memory SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?").bind(content.trim(), id, user.uid).run();
  return json({ ok: true });
}

async function handleDeleteMemory(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  if (!id) return json({ error: 'missing id' }, 400);
  await env.DB.prepare("DELETE FROM user_memory WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  return json({ ok: true });
}

// ====== Chat Sessions 云端持久化 ======
async function handleChatListSessions(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);
  const rows = await env.DB.prepare(
    "SELECT id, title, source_type, kb_id, msgs, created_at, updated_at FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC"
  ).bind(user.uid).all();
  const list = rows.results.map(r => ({
    id: r.id, title: r.title, source_type: r.source_type,
    kb_id: r.kb_id || undefined, msgs: JSON.parse(r.msgs || "[]"),
    createdAt: r.created_at, updatedAt: r.updated_at,
  }));
  return json({ sessions: list });
}

async function handleChatUpsertSessions(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);
  const { sessions } = await readBody(request);
  if (!Array.isArray(sessions)) return json({ error: "sessions must be array" }, 400);

  const now = Date.now();
  const stmt = env.DB.prepare(`
    INSERT INTO chat_sessions (id, user_id, title, source_type, kb_id, msgs, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title=excluded.title, source_type=excluded.source_type, kb_id=excluded.kb_id,
      msgs=excluded.msgs, updated_at=excluded.updated_at
  `);

  let count = 0;
  await Promise.all(sessions.map(async (s) => {
    if (!s.id || !s.source_type) return;
    await stmt.bind(
      s.id, user.uid, s.title || "新对话", s.source_type,
      s.kb_id || null, JSON.stringify(s.msgs || []),
      s.createdAt || now, now
    ).run();
    count++;
  }));
  return json({ ok: true, count });
}

async function handleChatDeleteSession(request, env, JWT_SECRET, params) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);
  const id = params.id;
  const r = await env.DB.prepare("DELETE FROM chat_sessions WHERE id = ? AND user_id = ?").bind(id, user.uid).run();
  if (!r.meta.changes) return json({ error: "not found" }, 404);
  return json({ ok: true });
}

// AI 代理：前端传 messages，Worker 内部调用 Agnes（key 永不暴露）
async function handleAiChat(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "请重新登录" }, 401);

  let body;
  try { body = await request.json(); } catch { return json({ error: "invalid json" }, 400); }
  const { messages, maxTokens = 512 } = body || {};
  if (!Array.isArray(messages)) return json({ error: "messages required" }, 400);

  const content = await callLLM(env, messages, maxTokens);
  if (!content) return json({ ok: false, error: "AI 暂时不可用，请稍后再试" }, 503);
  return json({ ok: true, content });
}

function float32ToJson(arr) { return JSON.stringify(Array.from(arr)); }
function jsonToFloat32(text) { return new Float32Array(JSON.parse(text)); }

const EMBEDDING_MODEL = '@cf/baai/bge-m3';
// Workers AI 兜底模型：llama-3.1-8b 已于 2026-05-30 下线（报 5028）；qwen 太贵 → glm-4.7-flash（和 wiki.js 一致）
const LLM_MODEL = '@cf/zai-org/glm-4.7-flash';
const LLM_MODEL_NAME = 'agnes-3.0-flash';
// 小麦问答检索参数
const HISTORY_MSG_MAX_CHARS = 1200; // 每条历史消息最多带多少字（原 500，长回答被截断后小麦会"忘了"自己说过什么）
const RAG_SCAN_LIMIT = 200;       // 每次最多扫描最近多少篇日记的向量（受 Worker CPU 限制，长期建议迁 Vectorize）
const RERANK_MIN_SCORE = 0.05;    // reranker 相关度下限（初始值，需按实际数据校准）
const VECTOR_MIN_SCORE = 0.45;    // rerank 失败时的向量相似度下限（bge-m3，初始值）

// 统一 LLM 调用：优先走 agnes-3.0-flash，失败/fallback 用 Workers AI qwen
// ===== 流式输出工具 =====
// 解析 SSE 字节流：兼容 OpenAI 格式（choices[0].delta.content）和 Workers AI 格式（response）
async function readSSEText(stream, onText) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  let full = '';
  const handleLine = (raw) => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    const t = j?.choices?.[0]?.delta?.content ?? j?.response ?? '';
    if (t) { full += t; onText(t); }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) handleLine(buf);
  return full;
}

// 流式版 callLLM：边生成边 onDelta(片段)，最后返回完整文本
// ⚠️ 只能在"还没吐出任何内容"时降级到备用模型；吐到一半断了就抛错（否则会出现半句重复）
async function callLLMStreaming(env, messages, maxTokens, onDelta) {
  let emitted = false;
  const emit = (t) => { emitted = true; onDelta(t); };
  const endpoint = String(env.AGNES_ENDPOINT || '').replace(/^\uFEFF+/, '').trim();
  const apiKey = String(env.AGNES_API_KEY || '').replace(/^\uFEFF+/, '').trim();
  if (apiKey && endpoint) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);   // 限制"首包"等待时间
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: LLM_MODEL_NAME, messages, max_tokens: maxTokens,
          temperature: 0.3, stream: true,
          stop: ['以上就是关于', '— 结束 —', '以上就是整理内容', '***'],
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok && res.body) {
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('text/event-stream')) {
          // 接口不支持流式、直接回了 JSON → 一次性吐出
          const data = await res.json();
          const content = data?.choices?.[0]?.message?.content || '';
          if (content) { emit(content); return content; }
        } else {
          const full = await readSSEText(res.body, emit);
          if (full) return full;
        }
        console.warn('[callLLMStreaming] agnes 返回空内容，fallback');
      } else {
        const errText = await res.text().catch(() => '');
        console.warn(`[callLLMStreaming] agnes HTTP ${res.status}，fallback:`, errText.slice(0, 200));
      }
    } catch (e) {
      if (emitted) throw e;
      console.warn('[callLLMStreaming] agnes 失败，fallback:', e.message);
    }
  }
  // fallback: Workers AI（stream:true 返回 SSE 字节流）
  try {
    const stream = await env.AI.run(LLM_MODEL, { messages, max_tokens: maxTokens, stream: true, reasoning: { effort: 'low' }, temperature: 0.3 });
    return readSSEText(stream, emit);
  } catch (e) {
    console.error('[callLLMStreaming] Workers AI 也失败了:', e?.message || e);
    throw e;  // 流式吐不出来就只能抛，sseResponse 会 catch 并发 error 消息
  }
}

// 把一个异步任务包装成 SSE 响应：run(send) 里随时 send({...})，结束自动发 done
function sseResponse(ctx, run) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const send = (obj) => writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)).catch(() => {});
  const task = (async () => {
    try {
      await run(send);
      await send({ type: 'done' });
    } catch (e) {
      console.error('[ask-stream] 失败:', e?.message);
      await send({ type: 'error', message: '回答中断了，可以再问我一次～' });
    } finally {
      try { await writer.close(); } catch {}
    }
  })();
  if (ctx?.waitUntil) ctx.waitUntil(task);
  const cors = buildCors(globalThis._curReq || { headers: { get: () => null } });
  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      ...cors,
    },
  });
}

// 最近一次 callLLM 的失败原因（同一个请求里读，用来在接口返回里带上诊断信息；tail 连不上时也能看到）
let LAST_LLM_TRACE = [];
function workersAIText(r) {
  const t = typeof r === 'string' ? r : (r?.response ?? r?.choices?.[0]?.message?.content ?? r?.result?.response ?? '');
  return String(typeof t === 'string' ? t : JSON.stringify(t)).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}
async function callLLM(env, messages, maxTokens = 512, onDelta = null) {
  if (typeof onDelta === 'function') return callLLMStreaming(env, messages, maxTokens, onDelta);
  LAST_LLM_TRACE = [];
  // strip BOM + trim（PowerShell 管道设 secret 会带 BOM）
  const endpoint = String(env.AGNES_ENDPOINT || '').replace(/^\uFEFF+/, '').trim();
  const apiKey = String(env.AGNES_API_KEY || '').replace(/^\uFEFF+/, '').trim();
  if (apiKey && endpoint) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: LLM_MODEL_NAME, messages, max_tokens: maxTokens,
          temperature: 0.3,
          stop: ['以上就是关于', '— 结束 —', '以上就是整理内容', '***'],
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || '';
        if (content) { LAST_LLM_TRACE.push('agnes ok'); return content; }
        LAST_LLM_TRACE.push('agnes 空内容: ' + JSON.stringify(data?.choices?.[0] || data || {}).slice(0, 160));
        console.warn('[callLLM] agnes 返回空内容，fallback', JSON.stringify(data?.choices?.[0] || {}).slice(0, 200));
      } else {
        const errText = await res.text().catch(() => '');
        LAST_LLM_TRACE.push(`agnes HTTP ${res.status}: ` + errText.slice(0, 160));
        console.warn(`[callLLM] agnes HTTP ${res.status}，fallback:`, errText.slice(0, 200));
      }
    } catch (e) {
      LAST_LLM_TRACE.push('agnes 异常: ' + (e?.name === 'AbortError' ? '超时 20 秒' : e?.message));
      console.warn('[callLLM] agnes 失败，fallback:', e.message);
    }
  }
  else LAST_LLM_TRACE.push('agnes 未配置（缺 AGNES_ENDPOINT / AGNES_API_KEY）');
  // fallback: Workers AI llama
  try {
    const r = await env.AI.run(LLM_MODEL, { messages, max_tokens: maxTokens, reasoning: { effort: 'low' }, temperature: 0.3 });
    // qwen3 在 Workers AI 上可能返回 OpenAI 格式（choices），也可能带 <think> 思考内容：统一取正文
    const content = workersAIText(r);
    if (content) { LAST_LLM_TRACE.push('workers-ai ok'); return content; }
    LAST_LLM_TRACE.push('workers-ai 空 response: ' + JSON.stringify(r || {}).slice(0, 120));
    console.warn('[callLLM] Workers AI 返回空 response');
    return '';
  } catch (e) {
    LAST_LLM_TRACE.push('workers-ai 异常: ' + String(e?.message || e).slice(0, 160));
    console.error('[callLLM] Workers AI 也失败了:', e?.message || e);
    return '';
  }
}

async function embedText(env, text) {
  if (!text || !text.trim()) return null;
  const r = await env.AI.run(EMBEDDING_MODEL, { text });
  return r.data[0];
}

// ========== ASR：语音转文字（Workers AI Whisper） ==========
// 前端用 MediaRecorder 录音 → Blob → POST /api/transcribe（application/octet-stream）
async function handleTranscribe(request, env, _JWT_SECRET, _params, ctx) {
  // 必须登录才能用 Whisper 转写——防匿名滥用 Workers AI 额度
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: "unauthorized" }, 401);

  // 前端发的是 application/octet-stream 直接 body blob（不是 FormData）
  const buf = await request.arrayBuffer();
  if (!buf || buf.byteLength === 0) {
    return json({ error: "音频数据为空" }, 400);
  }
  // Workers AI Whisper 最大支持约 25MB / 30 分钟
  const MAX_BYTES = 25 * 1024 * 1024;
  if (buf.byteLength > MAX_BYTES) {
    return json({ error: `音频太大（${(buf.byteLength/1024/1024).toFixed(1)}MB），请控制在 25MB 以内` }, 400);
  }
  // 从 Content-Type 或 URL query 推断 MIME，默认为 webm
  const mime = request.headers.get('content-type')?.split(';')[0] || 'audio/webm';

  // Workers AI Whisper 需要 base64 编码的字符串，不是 Blob！
  // 见：https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);

  console.log(`[asr] 收到音频 ${(buf.byteLength/1024).toFixed(1)}KB, mime=${mime}`);
  const startTs = Date.now();

  try {
    const res = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: b64,
      task: 'transcribe',
    });

    const text = (res?.text || '').trim();
    const cost = Date.now() - startTs;
    console.log(`[asr] 转写完成 ${text.length}字, 耗时 ${cost}ms`);
    // 「小麦这几天帮你做了」：语音变文字（只记转写成功、有内容的）
    if (text) ctx?.waitUntil?.(logXiaomaiActivity(env, user.uid, 'voice', { chars: text.length }));

    return json({
      text,
      word_count: res?.word_count ?? text.length,
      took_ms: cost,
    });
  } catch (e) {
    const cost = Date.now() - startTs;
    console.error(`[asr] Whisper 失败 (${cost}ms):`, e?.message, e?.name);
    return json({ error: "语音转写失败：" + (e?.message || "未知错误") }, 500);
  }
}


async function upsertEmbedding(env, diaryId, userId, content) {
  if (!content || content.trim().length < 2) return;
  const vec = await embedText(env, content);
  if (!vec) return;
  const json = float32ToJson(vec);
  await env.DB.prepare(
    'INSERT INTO diary_embeddings (diary_id, user_id, content, vector) VALUES (?, ?, ?, ?) ON CONFLICT(diary_id) DO UPDATE SET content=excluded.content, vector=excluded.vector'
  ).bind(diaryId, userId, content, json).run();
}

async function embedDiaryInBackground(env, diaryId, userId) {
  try {
    const row = await env.DB.prepare('SELECT title, blocks FROM diaries WHERE id = ?').bind(diaryId).first();
    const content = extractDiaryText({ title: row?.title, blocks: row?.blocks });
    if (!content) return;
    await upsertEmbedding(env, diaryId, userId, content);
  } catch (e) { console.error('[embedDiaryInBackground] 失败:', e.message); }
}

// 问候/闲聊关键词（命中则不查日记，直接友好回复）
// 必须"整句就是寒暄"才算（旧版是包含匹配："谢谢你，再帮我看看上个月的"也会被当寒暄）
const GREETING_PATTERNS = [
  /^(你好|您好|哈喽|嗨|hi|hello|hey|早上好|下午好|晚上好|在吗|在不在|哦|嗯|ok|好的|好)(呀|啊|哇|鸭|小麦)*$/i,
  /^(你是谁|你叫什么(名字)?|你是什么|介绍(一下)?你?自己|自我介绍(一下)?)$/,
  /^(谢谢|感谢|谢啦|多谢|thx|thanks|thank you|再见|拜拜|bye|goodbye)(你|小麦|啦|了|呀)*$/i,
  /^(吃了吗|吃饭了吗|睡了吗)$/,
];
function isGreeting(q) {
  // 去掉标点/emoji/空白后再整句匹配
  const t = q.trim().toLowerCase().replace(/[\s，。！？!?,.~～、…😊🙏❤️]+/gu, '');
  return GREETING_PATTERNS.some((re) => re.test(t));
}
// 不带日记的友好回复（给问候/闲聊用）
async function callChatFriendly(env, question, onDelta = null) {
  const sys = xiaomaiSystem('chat', { extra: '用户在跟你打招呼或闲聊，回一两句就好。' });
  return callLLM(env, [{ role: 'system', content: sys }, { role: 'user', content: question }], 256, onDelta);
}

async function callWorkersAI_LLM(env, question, context, topK, totalIndexed, history, memoriesText = '', structuredFacts = '', web_search = false, onDelta = null) {
  // 事实 + 片段 + 结构化数据 放进 system，保持 messages 里只有一条最后的 user（当前问题）
  const facts = `【事实】
- 用户一共有 **${totalIndexed}** 篇已索引日记
- 语义检索到 ${topK} 条片段（日记片段用 [数字] 标记；用户知识库里的内容用 [知识N·库名·条目] 标记，同样可以引用；可能和当前问题无关，不相关就忽略）：
${context || '（没有检索到相关日记）'}
${structuredFacts ? '\n\n【用户的结构化数据（权威事实，优先使用）】\n' + structuredFacts : ''}`;
  const memoryBlock = memoriesText ? `\n${memoriesText}` : '';
  const webRule = web_search
    ? `- 开启联网补充：日记片段不够时，**可以用你自己的通用知识补充回答**（比如用户问"我去的希腊现在经济怎么样"，日记里只有"2024年去了希腊"，你可以结合外部知识说希腊经济现状），但要明确区分"来自用户日记"和"你的补充"\n  - 补充的知识如果和用户相关，自然接上，不要硬加"联网搜索到"\n  - 如果日记片段完全不相关，直接用通用知识回答就好`
    : `- 不开联网：**尽量只依据给你的日记片段和结构化数据回答**。如果这些不够回答，直说"我在你的日记里没找到足够的内容哦～"，不要瞎补\n  - 唯一例外：如果问题是常识（比如"地球绕太阳多久"），可以用你自己的知识回答，但先说一句"这个问题你的日记里没提到，我告诉你一下～"`;
  const sys = `${xiaomaiSystem('ask')}
${memoryBlock}

规则（重要性从上到下）：
 1. **结构化数据优先**：如果【用户的结构化数据（权威事实）】里有相关内容，优先依据它回答。结构化数据包括：用户统计（日记数/字数/连续天数）、正式计划（跑马灯）、纪念日/倒计时、每日 AI 总结。这些比日记片段更权威！
 2. 直接给答案，不要说你在判断什么
 3. ${webRule}
 4. 统计/计数类问题：优先用结构化数据里的用户统计；没有才说"我找到 N 篇相关的日记片段"
 5. 追问（"为什么"、"那之前呢"、"你自己知道吗"等）必须结合历史对话理解，不能脱离上下文瞎答
 6. 对数字/单位/算术要谨慎，不确定就说"我不太确定，建议查证一下"
 7. 如果用户说了关于自己的新信息（偏好/事实/计划/兴趣），结尾可以自然提一句"我会记住这点的～"（不要每次都说）

${facts}`;
  const msgs = [{ role: 'system', content: sys }];
  if (Array.isArray(history)) {
    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
        msgs.push({ role: h.role, content: String(h.content).slice(0, HISTORY_MSG_MAX_CHARS) });
      }
    }
  }
  msgs.push({ role: 'user', content: question });
  return callLLM(env, msgs, 600, onDelta);
}

// 判断是否是追问（用历史上下文来补充检索词）——只靠关键词匹配，不靠长度
const FOLLOWUP_PATTERNS = [/^为什么/, /^那/, /^然后/, /^后来/, /^你自己/, /^你知道/, /^你呢/, /^还有/, /^那你/, /^再/, /^为什么呢/, /^为啥/, /^你没搞错/, /^你确定/, /^是这样吗/, /^对吗/, /^那之前/, /^之前呢/];
function isFollowup(q) {
  const t = q.trim();
  // 必须命中追问关键词才算，避免把"中国面积多大"这种独立问题当成追问
  if (!FOLLOWUP_PATTERNS.some(re => re.test(t))) return false;
  // "那/再/还有"开头的长句通常是完整新问题（"那英国面积多大"），只有短句才当追问
  if (/^(那|再|还有)/.test(t) && !/^(那之前|那你)/.test(t) && t.length > 10) return false;
  return true;
}
// 从 history 里找最后一轮用户的原始问题（用于追问时的 RAG 检索）
function findLastUserQuestion(history) {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h?.role === 'user' && h.content && !isFollowup(h.content)) {
      return String(h.content).slice(0, 100);
    }
  }
  return null;
}

async function handleAsk(request, env, JWT_SECRET, _params, ctx) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const body = await request.json();
  const { question, history, source_type = "diary", kb_id, web_search = false } = body;
  if (!question || !question.trim()) return json({ error: 'question required' }, 400);

  // 知识库问答路由（新链路）
  if (source_type === "wiki") {
    return handleWikiAsk(env, user, question, history || [], kb_id, !!web_search, !!body.import_mode);
  }

  // 流式（SSE）：前端传 stream:true 才启用；不传则和原来一样返回 JSON（AiDrawer / MiniAiBubble 不受影响）
  if (body.stream === true) {
    return sseResponse(ctx, async (send) => {
      let streamed = false;
      const result = await askDiaryCore(env, user, body, ctx, {
        onSources: (sources) => send({ type: 'sources', sources }),
        onDelta: (text) => { streamed = true; send({ type: 'delta', text }); },
      });
      // 固定文案（寒暄兜底、友好报错等）没有经过模型流式 → 一次性补发
      if (!streamed && result?.answer) send({ type: 'delta', text: result.answer });
      const meta = {};
      if (result?.is_transform) meta.is_transform = true;
      if (result?.action) meta.action = result.action;
      if (result?._debug) { meta._debug = result._debug; meta.keywords = result.keywords; }
      if (Object.keys(meta).length) send({ type: 'meta', ...meta });
    });
  }
  return json(await askDiaryCore(env, user, body, ctx));
}

// ===== 日记问答核心：返回 { answer, sources, ... }
// io.onDelta / io.onSources 存在时（流式），边生成边回调；不存在时行为与原来完全一致
async function askDiaryCore(env, user, body, ctx, io = {}) {
  const MEMORY_ENABLED = env.MEMORY_ENABLED !== 'false'; // 默认开；显式设 'false' 才关
  const { question, history, web_search = false } = body;
  let deltaCount = 0;
  const od = typeof io.onDelta === 'function' ? (t) => { deltaCount++; io.onDelta(t); } : null;

  // 🛠️ 想让小麦动手（记一笔 / 提醒 / 纪念日 / 收进知识库）→ 返回确认卡，用户点了前端才执行
  if (ACTION_HINT_RE.test(String(question || ''))) {
    try {
      const action = await detectXiaomaiAction(env, callLLM, question);
      if (action) {
        const answer = `好～我帮你整理成这样，确认一下就记上：`;
        od?.(answer);
        return { answer, sources: [], action };
      }
    } catch (e) { console.warn('[action] detect fail:', e?.message); }
  }

  // 问候/闲聊 → 直接友好回复，不查日记
  if (isGreeting(question)) {
    try {
      const answer = await callChatFriendly(env, question, od);
      return ({ answer, sources: [] });
    } catch (e) {
      if (deltaCount) throw e;
      return ({ answer: '你好呀～我在呢 😊 你可以问我关于你日记的问题，或者随便聊聊天～' });
    }
  }
  // === 文本改造类请求（润色/改写/精简/扩写/优化）→ 直接输出结果，不要分析 ===
  // 只认"以改写动作开头"的指令（如"帮我润色下面这段…"），避免"饮食有什么要优化的"被误判成改写
  const TEXT_TRANSFORM_RE = /^\s*(请|麻烦)?\s*(帮我|帮忙|给我)?\s*(润色|改写|优化|精简|扩写|缩写|整理成)/;
  const isTextTransform = TEXT_TRANSFORM_RE.test(question);
  if (isTextTransform) {
    try {
      const sys = xiaomaiSystem('transform', { extra: `核心规则（最高优先级）：
- **直接输出改造后的文本本身**，绝对不要写任何前言、分析、评论、建议、总结
- 不要说"我帮你润色好了"、"这段文字..."、"以下是..."之类的引导语
- 不要加 markdown 代码块标记（不要用 \`\`\` 包裹）
- 不要加引号
- 保持原意，按用户要求的风格/长度改造
- 如果用户给了具体规则（如"保持原意但让它更生动"、"起3个标题"），严格遵守` });
      const msgs = [{ role: 'system', content: sys }];
      if (Array.isArray(history)) {
        for (const h of history) {
          if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
            msgs.push({ role: h.role, content: String(h.content).slice(0, HISTORY_MSG_MAX_CHARS) });
          }
        }
      }
      msgs.push({ role: 'user', content: question });
      const answer = await callLLM(env, msgs, 800, od);
      return ({ answer: (answer || '').trim(), sources: [], is_transform: true });
    } catch (e) {
      if (deltaCount) throw e;
      return ({ answer: '抱歉，暂时处理不了～', sources: [] });
    }
  }

  // 判断是否是"关于用户日记"的问题——没有任何个人关键词就是纯常识，跳过 RAG
  const DIARY_KW = ['我的', '我花', '我写', '我最', '我计划', '我要', '我想', '我今天', '我昨天', '我最近', '我花了', '我记了', '日记', '笔记', '写了', '昨天', '今天', '最近', '总共', '一共', '多少篇', '几篇', '花了', '赚了', '计划', '安排', '待办', '要做', '要干嘛', '想做', '有什么', '想干嘛'];
  const hasDiaryKw = (q) => DIARY_KW.some(kw => q.includes(kw));
  // ⚠️ 不再靠关键词决定"要不要查日记"（"上周去哪玩了"这类问题会漏判）。
  // 现在：一律先检索；检索不到相关片段、且问题不像在问自己的日记 → 才走下面的常识兜底。
  const looksPersonal = hasDiaryKw(question) || (isFollowup(question) && Array.isArray(history)
    && history.some(h => h?.role === 'user' && hasDiaryKw(String(h.content || ''))));
  const answerGeneral = async () => {
    try {
      // 并行加载结构化事实 + 记忆
      const [structuredFacts, memoriesText] = await Promise.all([
        loadStructuredFacts(env, user.uid),
        xiaomaiContext(env, user.uid, question).catch(() => ''),
      ]);
      const memBlock = memoriesText ? `\n\n${memoriesText}` : '';
      const factsBlock = structuredFacts ? `\n\n【用户的结构化数据（权威事实，优先使用）】\n${structuredFacts}\n（即使是常识分支，也可能包含用户自己的数据——如果问题涉及，优先依据这些回答）` : '';
      const webTag = web_search ? '尽可能详尽完整' : '简洁准确';
      const sys = xiaomaiSystem('chat', { extra: `准确回答问题，${webTag}，口语化，可加少量 emoji。如果是数字/单位/算术要特别小心，不确定就说"我不太确定，建议查证一下"。如果用户说了关于自己的新信息（偏好/事实/计划/兴趣），回答结尾自然提一句"我会记住这点的～"（不要每次都说，10次里2-3次就好）。${memBlock}${factsBlock}
- 常识类问题可以正常用你的知识回答` });
      const msgs = [{ role: 'system', content: sys }];
      if (Array.isArray(history)) {
        for (const h of history) {
          if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
            msgs.push({ role: h.role, content: String(h.content).slice(0, HISTORY_MSG_MAX_CHARS) });
          }
        }
      }
      msgs.push({ role: 'user', content: question });
      const answer = await callLLM(env, msgs, 500, od);
      // ⚡ fire-and-forget + ctx.waitUntil 托住防 GC
      if (MEMORY_ENABLED && answer) {
        ctx.waitUntil(Promise.race([
          extractMemoryCandidates(env, question, answer),
          new Promise(r => setTimeout(() => r([]), 5000)),
        ]).then(cands => {
          if (cands?.length) saveMemories(env, user.uid, cands).catch(e => console.error('[memory] save failed:', e.message));
        }).catch(e => console.error('[memory] extract failed:', e.message)));
      }
      return ({ answer: answer || '让我想想～', sources: [] });
    } catch (e) { if (deltaCount) throw e; return ({ answer: '抱歉，我暂时答不上来这个问题' }); }
  };
  try {
    // 追问时用"上一轮原始问题 + 当前问题"一起检索，避免语义跑偏
    const ragQuery = isFollowup(question)
      ? (findLastUserQuestion(history) ? `${findLastUserQuestion(history)} ${question}` : question)
      : question;
    // ⚡ 结构化事实 + 记忆 与检索并行加载（原来要等检索、精排全做完才开始读）
    const factsPromise = Promise.all([loadStructuredFacts(env, user.uid), xiaomaiContext(env, user.uid, ragQuery).catch(() => '')]);
    factsPromise.catch(() => {});
    const qVec = await embedText(env, ragQuery);
    // 🧠 一个输入框问全部（body.scope === 'all'）：同一个问题向量，再查人和事 + 全部知识库的页面
    const wikiPromise = (body.scope === 'all' && qVec) ? searchAllWikiPages(env, user.uid, qVec, extractKeywords(ragQuery)).catch(() => []) : Promise.resolve([]);
    if (!qVec) return ({ answer: '抱歉，小麦这会儿有点忙不过来，稍后再试试吧 🙏', sources: [] });
    // 旧 SQL 按 diary_id(随机 UUID) 倒序取 50 → 等于随机 50 篇，且包含回收站/已硬删日记
    const [rows, countRow] = await Promise.all([
      env.DB.prepare(
        `SELECT e.diary_id, e.content, e.vector, d.date FROM diary_embeddings e
         JOIN diaries d ON e.diary_id = d.id
         WHERE e.user_id = ? AND (d.deleted_at IS NULL OR d.deleted_at = '')
         ORDER BY d.date DESC, d.updated_at DESC LIMIT ?`
      ).bind(user.uid, RAG_SCAN_LIMIT).all(),
      env.DB.prepare(
        "SELECT COUNT(*) AS c FROM diaries WHERE user_id = ? AND (deleted_at IS NULL OR deleted_at = '')"
      ).bind(user.uid).first(),
    ]);

    // ===== 混合检索：向量 (0.7) + 关键词 (0.3) =====
    const keywords = extractKeywords(ragQuery);
    const USE_VECTOR_W = 0.7;
    const USE_KW_W = 0.3;

    // 先算纯 cosine，用于归一化 keyword score
    const vecScores = rows.results.map(r => cosineSimilarity(qVec, jsonToFloat32(r.vector)));
    const maxVec = Math.max(...vecScores, 0.001); // 避免除零

    const scored = rows.results.map((r, i) => {
      const vecRaw = vecScores[i];
      const kwRaw = keywordScore(r.content, keywords);
      // keyword 归一化到 0~maxVec 范围，避免被 0.3 权重压太小
      const kwNorm = kwRaw * maxVec;
      const score = USE_VECTOR_W * vecRaw + USE_KW_W * kwNorm;
      return { ...r, score, vecScore: Math.round(vecRaw * 1000) / 1000, kwScore: Math.round(kwRaw * 1000) / 1000 };
    }).sort((a, b) => b.score - a.score);

    const totalIndexed = countRow?.c ?? rows.results.length;   // 真实日记总数（不是扫描条数）
    if (!rows.results.length && !looksPersonal && body.scope !== 'all') return answerGeneral();
    // 先多捞几条候选，给 reranker 精排的空间
    const CANDIDATE_COUNT = Math.min(12, rows.results.length);
    let candidates = scored.slice(0, CANDIDATE_COUNT);

    // ===== P3 ReRank: bge-reranker-base 精排 =====
    const FINAL_TOP_K = Math.min(5, candidates.length);
    let rerankStatus = 'skipped';
    try {
      const contexts = candidates.map(c => ({ text: c.content.slice(0, 500) }));
      const rerankResp = await Promise.race([
        env.AI.run('@cf/baai/bge-reranker-base', { query: ragQuery, contexts, top_k: FINAL_TOP_K }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('rerank timeout')), 4000)),
      ]);
      // reranker 返回 [{id: 0, score: 0.59}, ...] 按 score 降序排列
      if (rerankResp?.response?.length) {
        const reranked = rerankResp.response
          .map(r => candidates[r.id] ? { ...candidates[r.id], rerankScore: r.score } : null)
          .filter(Boolean);
        if (reranked.length >= FINAL_TOP_K) { candidates = reranked; rerankStatus = 'ok'; }
        else { rerankStatus = `partial:${reranked.length}/${FINAL_TOP_K}`; }
      } else {
        rerankStatus = 'empty_response';
      }
    } catch (rerankErr) {
      rerankStatus = 'fallback:' + rerankErr.message;
      console.warn('[rerank] 失败，fallback 到混合检索排序:', rerankErr.message);
    }

    // 相关度过滤：rerank 成功用 reranker 分数，否则用原始向量分（旧逻辑比的是精排前混合分，阈值形同虚设）
    // ⚠️ 两个阈值是初始值，上线后请开 DEBUG_ASK 观察 _debug 里的分数再微调
    const isRelevant = (c) => rerankStatus === 'ok'
      ? (c.rerankScore ?? 0) >= RERANK_MIN_SCORE
      : (c.vecScore ?? 0) >= VECTOR_MIN_SCORE;
    const top = candidates.slice(0, FINAL_TOP_K).filter(isRelevant);
    const contextParts = top.map((s, i) => `[${i+1}] ${s.content.slice(0, 400)}`);
    const wikiTop = await wikiPromise;
    wikiTop.forEach((w, i) => contextParts.push(`[知识${i+1}·${w.kb_title}·${w.title}] ${(w.summary ? w.summary + '\n' : '') + (w.content || '').slice(0, 400)}`));
    // 没有相关日记、问题也不像在问自己 → 走常识兜底
    if (!contextParts.length && !looksPersonal) return answerGeneral();
    const context = contextParts.join('\n\n');

    const sources = top.map(s => ({ diary_id: s.diary_id, date: s.date || '', score: Math.round((s.rerankScore ?? s.score) * 1000) / 1000, content: (s.content || '').slice(0, 300) }));
    // 知识库来源：带 kb_id / page_id，前端用来显示「☕ 咖啡笔记 · 手冲比例」并点开
    for (const w of wikiTop) sources.push({ kind: 'wiki', kb_id: w.kb_id, kb_title: w.kb_title, page_id: w.id, title: w.title, summary: (w.summary || '').slice(0, 120), score: Math.round(w.score * 1000) / 1000 });
    if (sources.length) io.onSources?.(sources);   // 流式：检索完先把引用发给前端

    const [structuredFacts, memoriesText] = await factsPromise;

    let answer;
    try { answer = await callWorkersAI_LLM(env, question, context, contextParts.length, totalIndexed, history, memoriesText, structuredFacts, !!web_search, od); }
    catch (e) {
      if (deltaCount) throw e;   // 已经吐了一半 → 交给流式层发 error 事件
      console.error('[ask] LLM 失败:', e.message);
      dblog(env, 'ai', 'ASK_LLM_FAIL', { msg: e.message });
      answer = '小麦刚刚走神了，没想好怎么回答 😥 稍后再问我一次吧～';
    }
    // ⚡ 记忆提取 fire-and-forget + ctx.waitUntil 托住防 GC
    if (MEMORY_ENABLED && answer) {
      ctx.waitUntil(Promise.race([
        extractMemoryCandidates(env, question, answer),
        new Promise(r => setTimeout(() => r([]), 5000)),
      ]).then(cands => {
        if (cands?.length) saveMemories(env, user.uid, cands).catch(e => console.error('[memory] save failed:', e.message));
      }).catch(e => console.error('[memory] extract failed:', e.message)));
    }
    const resp = {
      answer,
      sources,
    };
    // 调试信息只在显式开启时返回（wrangler.toml [vars] DEBUG_ASK = "true"）
    if (env.DEBUG_ASK === 'true') {
      resp.keywords = keywords;
      resp._debug = { rerank: rerankStatus, candidates: CANDIDATE_COUNT, finalK: FINAL_TOP_K, scanned: rows.results.length, totalIndexed,
        scores: candidates.slice(0, FINAL_TOP_K).map(c => ({ vec: c.vecScore, rerank: c.rerankScore })) };
    }
    return resp;
  } catch (e) {
    if (deltaCount) throw e;
    dblog(env, 'ai', 'ASK_FAIL', { msg: e.message, stack: (e.stack || '').slice(0, 300) });
    console.error('[ask] 失败:', e.message);
    return ({ answer: '抱歉，小麦这会儿有点忙不过来，稍后再试试吧 🙏', sources: [] });
  }
}

// ===== 一个输入框问全部：跨所有知识库（含人和事）检索页面 =====
// 只用标题/摘要/已有向量粗排（不额外调 embedding，问题向量和日记检索共用），取前 3 条补正文
async function searchAllWikiPages(env, uid, qVec, keywords) {
  const rows = (await env.DB.prepare(
    `SELECT p.id, p.kb_id, p.title, p.summary, p.vector, k.title AS kb_title
       FROM wiki_pages p JOIN wiki_knowledge_bases k ON k.id = p.kb_id
      WHERE p.user_id=? AND p.is_system=0 ORDER BY p.updated_at DESC LIMIT 800`
  ).bind(uid).all()).results || [];
  const scored = rows.map((p) => {
    let v = 0;
    if (p.vector) { try { v = cosineSimilarity(qVec, jsonToFloat32(p.vector)); } catch {} }
    const kw = keywordScore((p.title || '') + ' ' + (p.summary || ''), keywords);
    return { ...p, vector: undefined, score: 0.7 * v + 0.3 * kw, vecScore: v, kw };
  }).filter((p) => p.vecScore >= VECTOR_MIN_SCORE + 0.05 || p.kw > 0.5)
    .sort((a, b) => b.score - a.score).slice(0, 3);
  if (!scored.length) return [];
  const body = (await env.DB.prepare(`SELECT id, content FROM wiki_pages WHERE id IN (${scored.map(() => '?').join(',')})`)
    .bind(...scored.map((p) => p.id)).all()).results || [];
  const byId = Object.fromEntries(body.map((b) => [b.id, b.content || '']));
  return scored.map((p) => ({ ...p, content: byId[p.id] || '' }));
}

// ===== buildWikiContractPrompt：输出契约 prompt =====
function buildWikiContractPrompt(kb, categories, preset, question) {
  // 把分类改成「内部参考」——给 AI 自己检查覆盖度用的，不是给用户看的结构模板
  const catSection = (categories && categories.results && categories.results.length > 0)
    ? categories.results.map(c => {
        // 从 page_format 里抽小标题（## 后面的），作为该分类的关键维度提示
        const dims = (c.page_format || '')
          .split('##')
          .slice(1)
          .map(s => s.split('\n')[0].trim())
          .filter(Boolean)
          .slice(0, 8);
        return `- ${c.name}${dims.length ? '：' + dims.join('、') : ''}`;
      }).join('\n')
    : '（暂无分类）';

  const specialRules = preset?.extra_rules
    ? `\n## 专属规范\n${preset.extra_rules}\n`
    : '';

  return `你就是小麦，我的 AI 助手。我在让你帮我收集资料，整理之后会汇入「${kb.title}」知识库。

## 用户让你收集
${question}

## 内部参考（这是我的知识库的分类维度，**只给你自己检查内容覆盖度用的——千万不要在回答里提这些分类名**）
${catSection}
${specialRules}
## 回答要求（核心！）
1. **开头要接用户的话——比如用户说"帮我收集雅典娜"，你就直接说"好的，关于雅典娜……"然后往下说**
2. 内容要自然地覆盖上面的分类维度，但**绝对不要显式提分类名、不要分标题、不要贴模板**——就像你在跟我聊天，把知道的东西一口气说出来
3. 可以用你自己的知识补充（联网模式），内容尽可能详尽完整
4. **绝对不要写 \`***\`、\`---\`、\`___\` 之类的装饰线**——只用纯文本、换行、加粗
5. 回答完内容后，另起一行写 <<<SUGGEST>>>，下面写3个用户可能接着收集或询问的后续问题（每行一个，不要编号）。`;
}

// ===== handleWikiAskImport：import_mode 特殊流程 =====
async function handleWikiAskImport(env, user, question, kb, web_search) {
  try {
    // 1. check-match 预检（主题 low → 降级回正常 RAG，不中断）
    //    但"帮我收集一些适合这个知识库的内容"是固定触发语，必然被判 LOW（它不是主题问题）→ 跳过
    const TRIGGER_PHRASES = ['帮我收集一些适合这个知识库的内容', '帮我收集', '收集'];
    const isFixedTrigger = TRIGGER_PHRASES.some(p => question.includes(p));
    let matchResult = { level: 'high', reason: '', suggested_category: null };
    if (!isFixedTrigger) {
      try {
        const matchResp = await env.AI.run(LLM_MODEL, {
          messages: [{
            role: 'user',
            content: `判断这个问题和知识库「${kb.title}」的主题相关性：
问题：${question}

只回答 HIGH / MEDIUM / LOW，然后一行理由。格式：HIGH
理由：xxx`
          }]
        });
        const text = workersAIText(matchResp);
        if (text.startsWith('LOW')) matchResult.level = 'low';
        else if (text.startsWith('MEDIUM')) matchResult.level = 'medium';
      } catch {}

      if (matchResult.level === 'low') {
        return null;  // 降级
      }
    }

    // 2. 强制 web_search=true
    const forceWeb = true;

    // 3. 拉 categories + 模板
    const cats = await env.DB.prepare(
      "SELECT name, page_format FROM wiki_categories WHERE kb_id=? ORDER BY sort_order"
    ).bind(kb.id).all();

    // 4. 拉 preset（如果是官方预设）
    let preset = null;
    try {
      const kbInfo = await env.DB.prepare(
        "SELECT slug FROM wiki_knowledge_bases WHERE id=?"
      ).bind(kb.id).first();
      // OFFICIAL_KB_PRESETS 在 wiki.js 里，这里可以动态 import 或硬编码查
      // 简化：直接从 wiki_categories 拿 page_format 就够了
      if (kbInfo?.slug) {
        // preset 查不到就算了，extra_rules 不重要
      }
    } catch {}

    // 5. buildWikiContractPrompt（输出契约 prompt）
    const contractPrompt = buildWikiContractPrompt(kb, cats, preset, question);

    // 6. callLLM（自然语言回答，不是 JSON）
    // import_mode 场景下 max_tokens 给 1500——AI 回答要更详尽，因为之后要当资料源汇入知识库
    let answer;
    try { answer = await callLLM(env, [{ role: 'system', content: contractPrompt }, { role: 'user', content: question }], 1500); }
    catch (e) { answer = '抱歉，我暂时答不上来：' + (e.message || ''); }

    // 7. 从 categories 里选第一个非空的给前端做 category_hint
    const categoryHint = cats.results?.[0]?.name || null;

    return json({
      answer,
      sources: [],
      kb_title: kb.title,
      can_save: true,
      category_hint: categoryHint,
    });
  } catch (e) {
    return json({ answer: '生成出错了：' + (e.message || 'unknown'), sources: [] });
  }
}

// ===== handleWikiSuggestEntities：气泡用的实体推荐 =====
async function handleWikiSuggestEntities(request, env, JWT_SECRET, params) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const kb_id = params?.kb_id;
  const count = parseInt(new URL(request.url).searchParams.get('count') || '2', 10);
  if (!kb_id) return json({ error: 'kb_id required' }, 400);

  try {
    // 1. 校验 KB
    const kb = await env.DB.prepare(
      "SELECT id, title FROM wiki_knowledge_bases WHERE id=? AND user_id=?"
    ).bind(kb_id, user.uid).first();
    if (!kb) return json({ error: 'kb not found' }, 404);

    // 2. 拉已有页面标题（用来避免推荐重复）
    const existing = await env.DB.prepare(
      "SELECT title FROM wiki_pages WHERE kb_id=? AND user_id=? AND is_system=0"
    ).bind(kb_id, user.uid).all();
    const existingTitles = existing.results.map(p => p.title).filter(Boolean);

    // 3. 拉分类
    const cats = await env.DB.prepare(
      "SELECT name FROM wiki_categories WHERE kb_id=? ORDER BY sort_order"
    ).bind(kb_id).all();
    const catNames = cats.results.map(c => c.name);

    // 4. 调小模型推荐实体（和已有页面不重复）
    let suggestions = [];
    try {
      const prompt = `知识库名称：${kb.title}
已有页面（不要推荐和这些重复的）：${existingTitles.length > 0 ? existingTitles.join('、') : '（暂无）'}
分类：${catNames.length > 0 ? catNames.join('、') : '（暂无）'}

请给我 ${Math.max(2, count)} 个适合收集进这个知识库的实体名。
每个分类给 1 个。
不要和已有页面重复。
每行一个，格式：分类名|实体名`;

      const resp = await env.AI.run(LLM_MODEL, {
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 200,
      });
      const text = workersAIText(resp);
      const lines = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('-') && !l.startsWith('*'));
      for (const line of lines) {
        const parts = line.split('|');
        if (parts.length >= 2) {
          suggestions.push({ category: parts[0].trim(), entity: parts[1].trim() });
        } else if (parts.length === 1) {
          suggestions.push({ category: catNames[0] || '默认', entity: parts[0].trim() });
        }
        if (suggestions.length >= count) break;
      }
    } catch {
      // AI 挂了就用 KB 名兜底推荐
      const fallback = catNames[0] || '相关';
      suggestions = [{ category: fallback, entity: '重要概念' }];
    }

    return json({ suggestions, kb_title: kb.title });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ===== 知识库问答（新链路）=====
async function handleWikiAsk(env, user, question, history, kb_id, web_search = false, import_mode = false) {
  try {
    // 1. 校验 KB 属于用户
    if (!kb_id) return json({ answer: '请先选择一个知识库', sources: [] });
    const kb = await env.DB.prepare(
      "SELECT id, title FROM wiki_knowledge_bases WHERE id=? AND user_id=?"
    ).bind(kb_id, user.uid).first();
    if (!kb) return json({ answer: '这个知识库不存在了，请换一个试试', sources: [] });

    // 2. 拉 wiki_pages（过滤掉 is_system 的模板页）
    // 改成两段式：先只取「标题/摘要/向量」做粗排（便宜、内存小），
    // 再给粗排前几名补正文。旧实现一次把 200 页正文全拉进内存，既慢又只能扫 200 页。
    const SCAN_MAX = Math.max(50, parseInt(env.WIKI_SCAN_MAX || '600', 10) || 600);
    const pages = await env.DB.prepare(
      `SELECT id, title, summary, vector
       FROM wiki_pages WHERE kb_id=? AND user_id=? AND is_system=0
       ORDER BY updated_at DESC LIMIT ?`
    ).bind(kb_id, user.uid, SCAN_MAX).all();

    const hasAnyPage = pages.results.length > 0;

    // 扫描上限兜底：页数超上限时只能扫到最近的 SCAN_MAX 页（D1 没有向量索引，
    // 真正无限量要上 Cloudflare Vectorize）。至少让这件事在日志里可见。
    if (hasAnyPage) {
      try {
        const cnt = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM wiki_pages WHERE kb_id=? AND user_id=? AND is_system=0"
        ).bind(kb_id, user.uid).first();
        const total = cnt?.n || 0;
        if (total > SCAN_MAX) {
          console.warn(`[wikiAsk] page overflow kb=${kb.title} total=${total} scanned=${SCAN_MAX}`);
        }
      } catch {}
    }

    // 2b. 原始资料也参与检索（不必等它被 LLM 改写成页面）
    //     - 资料汇入了但还没"生成页面" → 原来完全查不到，用户以为没导进去
    //     - 页面是重写产物，命令/参数/数字这类细节会被压缩掉 → 原文兜底
    const SOURCE_SCAN = Math.max(5, parseInt(env.WIKI_SOURCE_SCAN || '20', 10) || 20);
    let sourceRows = { results: [] };
    try {
      sourceRows = await env.DB.prepare(
        `SELECT id, title, kind, substr(raw_text, 1, 6000) AS raw_text
         FROM wiki_sources WHERE user_id=? AND (kb_id=? OR tags LIKE ?)
         ORDER BY created_at DESC LIMIT ?`
      ).bind(user.uid, kb_id, '%' + kb_id + '%', SOURCE_SCAN).all();
    } catch (e) { console.warn('[wikiAsk] source scan fail:', e?.message || e); }
    const hasAnySource = sourceRows.results.length > 0;

    // ===== 情况 1：import_mode=true → 尝试收集流程 =====
    // import_mode 不再要求 KB 必须空——用户可能想给已有 KB 收集更多内容
    // handleWikiAskImport 内部会做 check-match 预检，low 就返回 null 降级
    // 🆕 收紧触发：前端判定用的是「收集|查询|整理|帮我查」这类日常词，
    //    用户说"帮我整理一下 A 和 B 的关系"也会被当成"要生成新内容"，
    //    于是跳过检索直接长篇生成 → 行为不可预期。这里只认明确的收集/录入意图，
    //    知识库已有内容时，其余情况静默降级回正常 RAG（无损，不报错）。
    const COLLECT_INTENT = /(收集|帮我找|帮我搜|录入|添加资料|补充资料|新建页面|建个页面)/;
    if (import_mode && (hasAnyPage || hasAnySource) && !COLLECT_INTENT.test(question)) {
      import_mode = false;
    }
    if (import_mode) {
      const importResult = await handleWikiAskImport(env, user, question, kb, web_search);
      if (importResult) return importResult;
      // importResult 是 null → check-match low → 降级走正常 RAG
    }

    // ===== 情况 2：知识库能答 → 正常 RAG =====
    // 注意：只有"资料"没有"页面"的库也走这条路径（原来会掉进"空库"分支，导致资料白导）
    if (hasAnyPage || hasAnySource) {

    // 3. embed question + 关键词提取
    //    只有资料、没有页面的库不必花一次 embedding 调用（页面通道为空，算了也用不上）
    const qVec = hasAnyPage ? await embedText(env, question) : null;
    const keywords = extractKeywords(question);

    // 4. 混合检索粗排：向量 (0.7) + 关键词 (0.3)。此时候选只有标题/摘要
    const USE_VECTOR_W = 0.7, USE_KW_W = 0.3;

    const candidates = pages.results.map(p => {
      let vecRaw = 0;
      if (p.vector && qVec) {
        try { vecRaw = cosineSimilarity(qVec, jsonToFloat32(p.vector)); } catch {}
      }
      const headText = (p.summary || '') + ' ' + (p.title || '');
      const kwRaw = keywordScore(headText, keywords);
      const score = USE_VECTOR_W * vecRaw + USE_KW_W * kwRaw;
      return { ...p, content: '', score, vecScore: vecRaw };
    }).sort((a, b) => b.score - a.score);

    // 5. 精排候选 + 补正文
    const CANDIDATE_COUNT = Math.min(12, candidates.length);
    let finalTop = candidates.slice(0, Math.min(5, candidates.length));
    const topCandidates = candidates.slice(0, CANDIDATE_COUNT);

    // 粗排时看不到正文，会出现"正文强命中、标题不含关键词"的页面被排到后面。
    // 这里给前 12 名补上正文并重算关键词分，再排一次。
    if (topCandidates.length) {
      try {
        const ph = topCandidates.map(() => '?').join(',');
        const bodyR = await env.DB.prepare(
          `SELECT id, content FROM wiki_pages WHERE id IN (${ph})`
        ).bind(...topCandidates.map(c => c.id)).all();
        const bodyById = Object.fromEntries(bodyR.results.map(r => [r.id, r.content || '']));
        for (const c of topCandidates) {
          c.content = bodyById[c.id] || '';
          // 自愈：老页面/漏算的页面没有向量 → 就地补一条并写回，否则它永远无法被向量召回
          if (!c.vector && c.content && qVec) {
            try {
              const emb = await env.AI.run(EMBEDDING_MODEL, { text: pageVectorText(c.title, c.summary, c.content) });
              if (emb?.data?.[0]) {
                c.vector = JSON.stringify(emb.data[0]);
                c.vecScore = cosineSimilarity(qVec, emb.data[0]);
                await env.DB.prepare("UPDATE wiki_pages SET vector=? WHERE id=?").bind(c.vector, c.id).run();
                console.log('[wikiAsk] backfilled vector page=', c.id);
              }
            } catch (e) { console.warn('[wikiAsk] backfill vector fail:', c.id, e?.message || e); }
          }
          const kwFull = keywordScore((c.content || '') + ' ' + (c.summary || '') + ' ' + (c.title || ''), keywords);
          c.score = USE_VECTOR_W * (c.vecScore || 0) + USE_KW_W * kwFull;
        }
        topCandidates.sort((a, b) => b.score - a.score);
        finalTop = topCandidates.slice(0, Math.min(5, topCandidates.length));
      } catch (e) { console.warn('[wikiAsk] load body fail:', e?.message || e); }
    }

    // 6. reranker 精排 — 始终跑，候选只有 1 个也跑
    //    旧实现在 candidates < 3 时直接跳过 reranker，而闸门在"没有 reranker 分数"时默认放行，
    //    结果 1~2 页的小知识库等于完全没有相关性判断：任何问题都把这几页硬塞给模型。
    let rerankerTopScore = null;
    if (topCandidates.length >= 1) {
      try {
        const contexts = topCandidates.map(c => ({
          text: ((c.title || '') + ' ' + (c.summary || '') + ' ' + ((c.content || '').slice(0, 300))).trim(),
        }));
        const rerankResp = await Promise.race([
          env.AI.run('@cf/baai/bge-reranker-base', { query: question, contexts, top_k: Math.min(5, topCandidates.length) }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
        ]);
        if (rerankResp?.response?.length) {
          rerankerTopScore = rerankResp.response[0]?.score ?? null;
          const reranked = rerankResp.response.map(r => ({
            ...topCandidates[r.id],
            score: r.score ?? topCandidates[r.id].score,
          })).filter(Boolean);
          if (reranked.length >= 1) finalTop = reranked;
        }
      } catch (e) { console.warn('[wikiAsk] rerank fail:', e?.message || e); }
    }

    // 日志：收集分数分布，为阈值定标提供数据
    const mixedTopScore = topCandidates[0]?.score ?? candidates[0]?.score ?? 0;
    console.log(`[wikiAsk] scores kb=${kb.title} q="${question.slice(0,30)}" mixedTop=${mixedTopScore.toFixed(4)} rerankTop=${rerankerTopScore?.toFixed(4) ?? 'null'} candidates=${candidates.length}`);

    // 相关性闸门：reranker top1 分数是比混合检索分更可靠的信号。
    //    - 有 reranker 分数 → 用 WIKI_RERANK_MIN（默认 0.08，刻意取低，只拦"几乎完全不相关"）
    //    - reranker 超时/失败 → 用混合分兜底门槛 WIKI_MIXED_MIN（默认 0.05）
    //      旧行为是"没有 reranker 分数就放行"，等于把无关内容硬塞给模型让它编。
    //    - 任一阈值设为 0 即关闭该通道的拦截
    const CONTEXT_PER_PAGE = Math.max(300, parseInt(env.WIKI_CONTEXT_PER_PAGE || '800', 10) || 800);
    const RERANK_MIN = parseFloat(env.WIKI_RERANK_MIN || '0.08');
    const MIXED_MIN = parseFloat(env.WIKI_MIXED_MIN || '0.05');
    const rerankAvailable = typeof rerankerTopScore === 'number';
    const relevant = rerankAvailable
      ? (RERANK_MIN <= 0 || rerankerTopScore >= RERANK_MIN)
      : (MIXED_MIN <= 0 || (topCandidates[0]?.score ?? candidates[0]?.score ?? 0) >= MIXED_MIN);

    // 7. 原始资料分块打分（资料里有页面丢掉的细节：命令、参数、数字）
    const SOURCE_CHUNK = Math.max(300, parseInt(env.WIKI_SOURCE_CHUNK || '600', 10) || 600);
    const SOURCE_MIN = parseFloat(env.WIKI_SOURCE_MIN || '0.08');
    let sourceHits = [];
    if (hasAnySource) {
      const pool = [];
      for (const s of sourceRows.results) {
        const chunks = chunkSourceText(s.raw_text, SOURCE_CHUNK);
        chunks.forEach((text, idx) => {
          const sc = keywordScore(text, keywords);
          if (SOURCE_MIN <= 0 || sc >= SOURCE_MIN) {
            pool.push({
              source_id: s.id,
              title: (s.title && s.title.trim()) || (s.kind === 'diary' ? '日记资料' : '资料'),
              kind: s.kind || 'text',
              idx,
              text,
              score: sc,
            });
          }
        });
      }
      pool.sort((a, b) => b.score - a.score);
      sourceHits = pool.slice(0, 3);
    }

    const pageParts = relevant ? finalTop.map((s, i) => {
      const t = (s.title && s.title.trim()) || `页面${i+1}`;
      const c = selectRelevantSnippet(s.content, keywords, CONTEXT_PER_PAGE);
      return `[${i+1}] [[${t}]]\n${c}`;
    }) : [];
    const sourceParts = sourceHits.map((s, i) => `[资料${i + 1}] ${s.title}（原文第${s.idx + 1}段）\n${s.text}`);

    const contextParts = [...pageParts, ...sourceParts];
    const hasAnyContent = hasAnyPage || hasAnySource;
    const context = contextParts.length > 0 ? contextParts.join('\n\n') : '';
    const grounded = pageParts.length > 0 || sourceParts.length > 0;
    console.log(`[wikiAsk] gate kb=${kb.title} q="${question.slice(0,30)}" rerankTop=${rerankerTopScore?.toFixed(4) ?? 'null'} min=${RERANK_MIN} relevant=${relevant} pages=${pageParts.length} srcHits=${sourceParts.length} ctxChars=${context.length}`);

    // 8. 根据联网开关生成 System Prompt
    let sys;
    const contextBlock = !hasAnyContent
      ? '（知识库是空的，还没有任何实体或页面）'
      : (context || '（已检索知识库，但没有命中与这个问题相关的内容）');

    if (web_search) {
      // 联网开：允许 AI 用自身知识补充，但要区分来源
      sys = `你就是小麦，我的 AI 助手。我正在查我自己建设的「${kb.title}」知识库。

规则：
1. 说"我帮你查了一下「${kb.title}」知识库里的内容"，**不要说"自己的知识库"**
2. **绝对不许提及/查日记**、**绝对不许说"日记里没找到"**
3. 优先根据给你的知识页面回答；知识库里没有的，可以用你自己的知识补充
4. 回答里要区分：哪些来自知识库（页面用 [[页面名]] 引用，资料原文注明「资料N」），哪些是你的补充
5. \`[资料N]\` 是用户原始资料的原文，里面通常有具体的命令、参数、数字 —— 这类细节**优先用资料原文**，不要用概括改写
6. 简洁清晰，结构分明
7. ⚠️ 如果你认为给你的内容与问题**完全无关**，请直接说"「${kb.title}」知识库里暂时没有这个问题的答案"，然后再用你的知识补充。不要假装在知识库里找到了。
8. 排版：不要输出 --- / *** / ___ 这类装饰线；用简短小标题和加粗分块，段落之间空行分隔

知识内容（\`[数字]\` 是知识页面，\`[资料N]\` 是资料原文）：
${contextBlock}

回答完问题后，另起一行写 <<<SUGGEST>>>，然后下面写3个用户可能接着问的后续问题（每行一个，不要编号）。这3个问题要和当前知识库主题相关、和刚才的回答有延续性。`;
    } else {
      // 联网关（默认）：**严禁用自身知识**，只查知识库！
      sys = `你就是小麦，我的 AI 助手。我正在查我自己建设的「${kb.title}」知识库。

规则：
1. 说"我帮你查了一下「${kb.title}」知识库里的内容"，**不要说"自己的知识库"**
2. **绝对不许提及/查日记**、**绝对不许说"日记里没找到"**
3. ⛔ **严禁使用你自己的知识**，只能根据给你的知识内容回答！
4. \`[资料N]\` 是用户原始资料的原文，里面通常有具体的命令、参数、数字 —— 这类细节**优先用资料原文**，不要概括
5. ⚠️ **最重要的一条**：如果你认为提供的这些内容与问题**完全无关**，请直接说"「${kb.title}」知识库里暂时没有这个问题的答案，可以开启联网查询让我用自己的知识回答"。**不要试图编造答案，不要假装在知识库里找到了。**
6. 引用用 [[页面名]] 语法，资料原文注明「资料N」；简洁清晰
7. 排版：不要输出 --- / *** / ___ 这类装饰线；用简短小标题和加粗分块，段落之间空行分隔

知识内容（\`[数字]\` 是知识页面，\`[资料N]\` 是资料原文）：
${contextBlock}

回答完问题后，另起一行写 <<<SUGGEST>>>，然后下面写3个用户可能接着问的后续问题（每行一个，不要编号）。这3个问题要和当前知识库主题相关、和刚才的回答有延续性。`;
    }

    // 8. callLLM — 🆕 多轮上下文：旧实现 6 条 × 200 字，追问"那第二个呢"经常断片；
    //    现在保留最近 4 条（2 轮）但放宽到 600 字/条，token 预算相当、连贯性更好。
    const msgs = [{ role: 'system', content: sys }];
    if (Array.isArray(history) && history.length) {
      const recent = history.slice(-4);
      for (const h of recent) {
        if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
          msgs.push({ role: h.role, content: String(h.content).slice(0, 600) });
        }
      }
    }
    msgs.push({ role: 'user', content: question });

    // 8. callLLM
    let answer;
    try { answer = await callLLM(env, msgs, 800); }
    catch (e) { answer = '抱歉，我暂时答不上来这个问题：' + (e.message || ''); }

    // 9. 返回
    // can_save 收紧：只有"完全基于知识库回答"才允许一键汇入。
    // 旧实现对联网补充的回答也返回 can_save=true → 模型自己的推测被一键存成"我的资料"，
    // 之后再被当成事实检索出来，错误会自我固化。
    return json({
      answer,
      sources: relevant ? finalTop.map(s => ({
        page_id: s.id,
        title: (s.title && s.title.trim()) || '(未命名页面)',
        summary: s.summary || '',
        score: Math.round((s.score || 0) * 1000) / 1000,
      })) : [],
      source_hits: sourceHits.map(s => ({
        source_id: s.source_id,
        title: s.title,
        kind: s.kind,
        chunk: s.idx + 1,
        score: Math.round(s.score * 1000) / 1000,
      })),
      kb_title: kb.title,
      can_save: grounded && !web_search,
    });

    } else {
      // ===== 情况 3：KB 为空 + import_mode=false → 直接让 AI 回答（联网补）+ 给 can_save 让用户一键汇入 =====
      // 空知识库用户问了问题 → 用联网知识回答，但**不给一键汇入**
      // 原因：库是空的、回答完全来自模型自身知识，没有任何资料可以核验。
      // 旧实现返回 can_save=true，用户一键就把模型编的内容变成"我自己整理的资料"，
      // 之后每次问答都会被当成事实检索出来 —— 错误自我固化，且再也分不清真假。
      // 想把这些内容存进库，走"🧠 帮我收集新知识"（那条路径有生成+人工确认环节）。
      if (web_search) {
        // 联网开 → 让 AI 自由回答
        const sys = `你就是小麦，我的 AI 助手。我在「${kb.title}」知识库里问问题，但知识库还是空的。
请根据你自己的知识回答用户的问题，内容尽可能详尽完整。
回答完问题后，另起一行写 <<<SUGGEST>>>，然后下面写3个用户可能接着问的后续问题（每行一个，不要编号）。`;
        const msgs = [{ role: 'system', content: sys }];
        if (Array.isArray(history) && history.length) {
          const recent = history.slice(-6);
          for (const h of recent) {
            if (h && (h.role === 'user' || h.role === 'assistant') && h.content) {
              msgs.push({ role: h.role, content: String(h.content).slice(0, 200) });
            }
          }
        }
        msgs.push({ role: 'user', content: question });
        let answer;
        try { answer = await callLLM(env, msgs, 800); }
        catch (e) { answer = '抱歉，我暂时答不上来：' + (e.message || ''); }
        return json({ answer, sources: [], kb_title: kb.title, can_save: false, unsourced: true });
      } else {
        // 联网关 → 先引导用户开联网或用收集模式
        return json({ answer: `「${kb.title}」还是空的～要让我先帮你收集一些资料吗？\n\n📎 你可以点右下角的「🧠 帮我收集新知识」，或者开启联网查询让我用自己的知识回答 ✨`, sources: [] });
      }
    }
  } catch (e) {
    return json({ answer: '知识库问答出错了：' + (e.message || 'unknown'), sources: [] });
  }
}

// ===== POST /api/ai/reply — 写完日记，小麦回一句话 =====
// 不是总结、不是建议，是像朋友一样的回应；能联想到过去的日记时自然提一句
// 入参 { diary_id }，返回 { reply, ref: { diary_id, date } | null }
const REPLY_PAST_MIN_SCORE = 0.6;   // 联想过去日记的相似度下限（bge-m3，初始值，需校准）
async function handleDiaryReply(request, env, _JWT_SECRET, _params, ctx) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const { diary_id } = await readBody(request);
  if (!diary_id) return json({ error: 'diary_id required' }, 400);
  const diary = await env.DB.prepare(
    "SELECT id, date, title, blocks, mood_id, template_id FROM diaries WHERE id=? AND user_id=? AND (deleted_at IS NULL OR deleted_at = '')"
  ).bind(diary_id, user.uid).first();
  if (!diary) return json({ error: 'not found' }, 404);
  const text = extractDiaryText(diary).slice(0, 800);
  if (text.length < 4) return json({ reply: '', ref: null });

  try {
    // 并行：记忆 + 那年今日 + 语义相近的旧日记
    const [memoriesText, onThisDay, past] = await Promise.all([
      xiaomaiContext(env, user.uid, text).catch(() => ''),
      env.DB.prepare(
        "SELECT id, date, title, blocks FROM diaries WHERE user_id=? AND substr(date, 6) = substr(?, 6) AND date < ? AND (deleted_at IS NULL OR deleted_at = '') ORDER BY date DESC LIMIT 1"
      ).bind(user.uid, diary.date, diary.date).first().catch(() => null),
      (async () => {
        const qVec = await embedText(env, text);
        if (!qVec) return null;
        const rows = await env.DB.prepare(
          `SELECT e.diary_id, e.content, e.vector, d.date FROM diary_embeddings e
             JOIN diaries d ON e.diary_id = d.id
            WHERE e.user_id = ? AND d.id != ? AND d.date < ? AND (d.deleted_at IS NULL OR d.deleted_at = '')
            ORDER BY d.date DESC LIMIT ?`
        ).bind(user.uid, diary.id, diary.date, RAG_SCAN_LIMIT).all();
        let best = null;
        for (const r of rows.results || []) {
          const sc = cosineSimilarity(qVec, jsonToFloat32(r.vector));
          if (sc >= REPLY_PAST_MIN_SCORE && (!best || sc > best.score)) best = { ...r, score: sc };
        }
        return best;
      })().catch(() => null),
    ]);

    let ref = null;
    let pastBlock = '';
    if (onThisDay) {
      const t = extractDiaryText(onThisDay).slice(0, 120);
      if (t) { ref = { diary_id: onThisDay.id, date: onThisDay.date }; pastBlock = `【往年的今天 ${onThisDay.date}】${t}`; }
    } else if (past) {
      ref = { diary_id: past.diary_id, date: past.date };
      pastBlock = `【${past.date} 的一篇相关日记】${String(past.content || '').slice(0, 120)}`;
    }

    const sys = xiaomaiSystem('reply', { memories: memoriesText, extra: `要求：
- 只写 1～2 句，总共不超过 50 个字，口语、温暖，可以带 1 个 emoji
- 是"回应"，不是总结、不是点评、不是建议、不要说教
- 回应日记里最打动人的那个具体细节，不要泛泛而谈
- 如果下面给了【过去的日记】，并且确实相关，可以自然地提一句（比如"去年这时候你也……"），日期要和给的一致；不相关就别提
- 心情低落时，先接住情绪，不要急着鼓励
- 如果日记里有伤害自己或不想活下去的念头，温柔地表达关心，并建议 TA 找信任的人聊聊或寻求专业心理援助
- 绝对不要编造日记里没有的事
${pastBlock ? '\n【过去的日记】\n' + pastBlock : ''}` });
    const reply = String(await callLLM(env, [
      { role: 'system', content: sys },
      { role: 'user', content: `日期：${diary.date}${diary.mood_id ? '｜心情：' + diary.mood_id : ''}\n${text}` },
    ], 120) || '').trim().replace(/^["“'「]+|["”'」]+$/g, '').slice(0, 120);
    if (reply && ref?.diary_id) ctx?.waitUntil?.(logXiaomaiActivity(env, user.uid, 'recall', { diary_id: diary.id, ref_id: ref.diary_id, ref_date: ref.date }));
    return json({ reply, ref: reply ? ref : null });
  } catch (e) {
    console.error('[reply] 失败:', e.message);
    return json({ reply: '', ref: null });
  }
}

// ===== GET /api/xiaomai/weekly — 小麦每周的一封信（P2 主动）=====
// 上周一 ~ 上周日的日记：写了几篇、心情、见了谁、去了哪 → 小麦写一封 120 字以内的信
// 同一周只生成一次（存 xiaomai_letters 表），之后直接读；周一~周三在今天页显示
async function handleWeeklyLetter(request, env) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const uid = user.uid;
  const now = new Date(Date.now() + 8 * 3600 * 1000);            // 北京时间
  const dow = (now.getUTCDay() + 6) % 7;                          // 周一=0
  const thisMon = new Date(now); thisMon.setUTCDate(now.getUTCDate() - dow);
  const lastMon = new Date(thisMon); lastMon.setUTCDate(thisMon.getUTCDate() - 7);
  const lastSun = new Date(thisMon); lastSun.setUTCDate(thisMon.getUTCDate() - 1);
  const from = lastMon.toISOString().slice(0, 10), to = lastSun.toISOString().slice(0, 10);
  const week = from;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS xiaomai_letters (user_id TEXT NOT NULL, week TEXT NOT NULL, letter TEXT, stats TEXT, created_at INTEGER, PRIMARY KEY (user_id, week))`).run();
    const old = await env.DB.prepare("SELECT letter, stats FROM xiaomai_letters WHERE user_id=? AND week=?").bind(uid, week).first();
    if (old) return json({ week, from, to, letter: old.letter || '', stats: JSON.parse(old.stats || '{}') });

    const rows = (await env.DB.prepare(
      "SELECT date, title, blocks, mood_id FROM diaries WHERE user_id=? AND date >= ? AND date <= ? AND (deleted_at IS NULL OR deleted_at = '') ORDER BY date ASC"
    ).bind(uid, from, to).all()).results || [];
    if (rows.length === 0) return json({ week, from, to, letter: '', stats: { diaries: 0 } });

    const moods = {};
    for (const r of rows) if (r.mood_id) moods[r.mood_id] = (moods[r.mood_id] || 0) + 1;
    const text = rows.map((r) => `${r.date}${r.mood_id ? '（' + r.mood_id + '）' : ''}：${extractDiaryText(r).slice(0, 120)}`).join('\n');
    const ctxText = await xiaomaiContext(env, uid, text, { people: 8 }).catch(() => '');
    const stats = { diaries: rows.length, moods, words: rows.reduce((n, r) => n + extractDiaryText(r).length, 0) };
    const sys = xiaomaiSystem('letter', { memories: ctxText, extra: `现在是周一，你要给 TA 写一封「上周的信」。
要求：
- 120 字以内，像朋友写的便条，口语、温暖；开头不要写"亲爱的"
- 提到上周日记里 1～2 个具体的人或事，以及心情的变化
- 上周心情不好的话，先接住；不说教、不灌鸡汤
- 最后一句可以轻轻问一句这周的打算，或者提一个 TA 记下的计划 / 纪念日
- 只依据下面的日记，不要编造` });
    let letter = '';
    try {
      letter = String(await callLLM(env, [{ role: 'system', content: sys }, { role: 'user', content: `上周（${from} ~ ${to}）写了 ${rows.length} 篇：\n${text.slice(0, 2500)}` }], 260) || '').trim().slice(0, 300);
    } catch (e) { console.warn('[weekly] llm fail:', e?.message); }
    if (letter) {
      await env.DB.prepare("INSERT OR REPLACE INTO xiaomai_letters (user_id, week, letter, stats, created_at) VALUES (?,?,?,?,?)")
        .bind(uid, week, letter, JSON.stringify(stats), Date.now()).run();
    }
    return json({ week, from, to, letter, stats });
  } catch (e) {
    console.error('[weekly] fail:', e.message);
    return json({ week, from, to, letter: '', stats: {} });
  }
}

// ===== POST /api/ai/daily-note — 「今天」页顶部小麦的一句话 =====
// 结合天气、节气节日、用户最近 7 天的日记和记忆，像朋友一样打个招呼
// 入参 { date, weather?: { temp, description }, events?: string[] }
// 前端按天缓存，每个用户每天每台设备最多调一次
async function handleDailyNote(request, env) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const body = await readBody(request);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : new Date().toISOString().slice(0, 10);
  const w = body.weather && typeof body.weather === 'object' ? body.weather : null;
  const events = Array.isArray(body.events) ? body.events.slice(0, 3).map(x => String(x).slice(0, 20)) : [];
  try {
    const [memoriesText, recent] = await Promise.all([
      xiaomaiContext(env, user.uid, '', { people: 4 }).catch(() => ''),
      env.DB.prepare(
        "SELECT date, title, blocks FROM diaries WHERE user_id=? AND date < ? AND date >= date(?, '-7 days') AND (deleted_at IS NULL OR deleted_at = '') ORDER BY date DESC LIMIT 5"
      ).bind(user.uid, date, date).all(),
    ]);
    const recentText = (recent.results || [])
      .map(d => `${d.date}：${extractDiaryText(d).slice(0, 100)}`)
      .filter(t => t.length > 12)
      .join('\n');
    const ctxParts = [];
    if (w) ctxParts.push(`今天天气：${String(w.description || '').slice(0, 10)}，${Number(w.temp)}°`);
    if (events.length) ctxParts.push(`今天/近期：${events.join('、')}`);
    const sys = xiaomaiSystem('greet', { memories: memoriesText, extra: `要求：
- 只写一句话，不超过 40 个字，口语、温暖，可以带 1 个 emoji
- 优先把【最近的日记】里的一个具体细节和今天联系起来（比如上周说宝宝咳嗽、今天降温 → 问一句好些了吗）
- 没有合适的日记细节时，就结合天气或节气节日说一句
- 不要说教、不要总结、不要列清单，不要以"你好"开头
- 绝对不要编造日记里没有的事；日期要和给的一致
${recentText ? '\n【最近的日记】\n' + recentText : ''}` });
    const note = String(await callLLM(env, [
      { role: 'system', content: sys },
      { role: 'user', content: `今天是 ${date}。${ctxParts.join('；')}` },
    ], 100) || '').trim().replace(/^["“'「]+|["”'」]+$/g, '').slice(0, 80);
    return json({ note });
  } catch (e) {
    console.error('[daily-note] 失败:', e.message);
    return json({ note: '' });
  }
}

// 规则兜底：按关键词给新闻贴分类（AI 挑选失败时用）
const NEWS_TAGS = ['生活', '科技', '国际', '财经', '社会', '体育', '文娱', '健康'];
function guessNewsTag(title) {
  const t = String(title || '');
  if (/神舟|航天|火箭|卫星|芯片|AI|人工智能|机器人|科技|5G|手机|量子/.test(t)) return '科技';
  if (/油价|房价|物价|天气|降温|出行|高铁|假期|快递|社保|公积金|医保|学校|高考/.test(t)) return '生活';
  if (/央行|股|基金|GDP|经济|降息|汇率|MLF|逆回购|财政|关税/.test(t)) return '财经';
  if (/美国|俄罗斯|乌克兰|日本|欧盟|联合国|总统|外长|以色列|巴基斯坦|朝鲜|印度/.test(t)) return '国际';
  if (/足球|篮球|奥运|冠军|比赛|联赛|世界杯/.test(t)) return '体育';
  if (/电影|票房|演唱会|综艺|剧|明星/.test(t)) return '文娱';
  if (/医院|疫苗|健康|流感|病/.test(t)) return '健康';
  return '社会';
}

// 小麦从 15 条里挑 3 条和生活相关、轻松一点的，缩短标题、配一句话（结果随 /api/news 缓存 30 分钟，所有用户共用）
async function pickNewsWithXiaomai(env, items, channel = 'news') {
  // 挑一个「候选池」（最多 8 条）：前端再按每个人的兴趣 / 今天的心情 / 不感兴趣的分类从里面选 3 条，AI 不用按人调用
  if (!items?.length) return null;
  // 有摘要的来源（RSS）把摘要前 80 字也给小麦，帮它判断；60s 只有标题
  const list = items.slice(0, 20).map((n, i) => `${i}. ${n.srcTags?.length ? '[' + n.srcTags.join('/') + '] ' : ''}${n.title}${n.summary ? '｜' + newsPlain(n.summary).slice(0, 80) : ''}`).join('\n');
  const sys = channel !== 'news' ? newsChannelPrompt(channel) : ('你是日记 App 里的小伙伴"小麦"，语气温暖、口语化。从用户给的新闻里挑 12 条（不足 12 条就全挑），按推荐程度排序：优先和普通人生活相关、积极或有趣的；尽量覆盖不同分类；避开灾难、伤亡、犯罪、政治争议。'
    + '每条输出：i（原序号）、tag（只能是 ' + NEWS_TAGS.join('/') + ' 之一）、title（新闻标题，25~40 字，必须交代清楚“谁/什么事 + 时间或地点 + 关键数字或结果”，像正式新闻标题一样有信息量；原标题已经清楚就基本照用，只去掉多余修饰，不要缩成口号，不加引号）、say（小麦的一句话，30 字以内，可带 1 个 emoji，说这件事对普通人意味着什么或一个实用小建议，不要重复标题）。'
    + '另外给每条一个 light（true=轻松积极，false=偏严肃或沉重）。只输出 JSON：{"picks":[{"i":0,"tag":"生活","title":"...","say":"...","light":true}]}');
  const raw = await callLLM(env, [
    { role: 'system', content: sys },
    { role: 'user', content: list },
  ], 1000);
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j; try { j = JSON.parse(m[0]); } catch { return null; }
  const out = [];
  for (const p of (j?.picks || [])) {
    const src = items[Number(p?.i)];
    if (!src || out.some((o) => o.full === src.title)) continue;
    out.push({
      title: String(p.title || src.title).slice(0, 60),
      full: src.title,
      link: src.link,
      summary: src.summary || '',
      image: src.image || '',
      published: src.published || 0,
      source: src.source || '',
      tag: channel !== 'news' ? (CHANNEL_TAGS[channel]?.includes(p.tag) ? p.tag : CHANNEL_TAGS[channel]?.[0] || '') : NEWS_TAGS.includes(p.tag) ? p.tag : guessNewsTag(src.title),
      say: String(p.say || '').slice(0, 50),
      light: p.light !== false,
    });
    if (out.length >= 12) break;
  }
  return out.length ? out : null;
}

// ===== 每日新闻快照（news_daily 表，首次用到时自动建表，不需要单独跑迁移）=====
async function ensureNewsTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_daily (
    date TEXT PRIMARY KEY, items TEXT NOT NULL, tip TEXT, created_at INTEGER NOT NULL)`).run();
}
async function saveNewsSnapshot(env, date, items, tip) {
  await ensureNewsTable(env);
  // 同一天只存第一份（INSERT OR IGNORE），避免每 30 分钟覆盖一次
  await env.DB.prepare('INSERT OR IGNORE INTO news_daily (date, items, tip, created_at) VALUES (?, ?, ?, ?)')
    .bind(date, JSON.stringify(items.map((n) => ({ title: n.title, tag: n.tag || '', link: n.link || '', image: n.image || '' }))), tip || '', Date.now()).run();
}
// GET /api/news/days?dates=2025-11-25,2024-11-25 —— On This Day 用：那几天的新闻快照
async function handleNewsDays(request, env) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const dates = String(new URL(request.url).searchParams.get('dates') || '')
    .split(',').map((s) => s.trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s)).slice(0, 10);
  if (!dates.length) return json({ days: {} });
  try {
    await ensureNewsTable(env);
    const rows = await env.DB.prepare(`SELECT date, items, tip FROM news_daily WHERE date IN (${dates.map(() => '?').join(',')})`).bind(...dates).all();
    const days = {};
    for (const r of rows.results || []) {
      let items = []; try { items = JSON.parse(r.items) || []; } catch {}
      days[r.date] = { items, tip: r.tip || '' };
    }
    return json({ days });
  } catch (e) {
    console.error('[news/days] 失败:', e.message);
    return json({ days: {} });
  }
}

// ===== GET /api/news — 「今天」页的新闻标题（用户自己开启，默认关闭）=====
// 新闻源由部署者配置：Worker 环境变量 NEWS_RSS_URL（一个 RSS/Atom 地址）
// 没配置时返回 enabled:false，前端显示"暂未开放"；结果用 Cache API 缓存 30 分钟
// ===== 新闻来源适配器 =====
// 每种来源只负责「拉取 + 解析成统一格式」：{ title, link, summary, source }
// 后面的小麦挑选 / 打标签 / 缓存 / 每日快照对所有来源只写一份
// 配置（wrangler.toml [vars]）：
//   NEWS_SOURCES = "https://60s.xxx/v2/60s, https://rsshub.xxx/xinhua/..."   多个来源逗号分隔，合并去重
//   兼容旧变量：NEWS_60S_URL / NEWS_RSS_URL
// 类型自动识别：返回 JSON 且有 data.news → 60s；XML 有 <item>/<entry> → RSS/Atom
// 服务绑定：只有来源域名和 60s Worker 一致（含 "60s"）且配了 NEWS_60S 绑定时才走绑定（绕过同账号 workers.dev 1042 拦截）
// 频道：news 新闻 / article 好文 / science 科普 / psy 心理 / quote 一句话（quote 用本地句库，不依赖外部）
// 每个频道一组来源：NEWS_SOURCES（新闻）、NEWS_SOURCES_ARTICLE（好文）、NEWS_SOURCES_SCIENCE（科普）、NEWS_SOURCES_PSY（心理）
const NEWS_CHANNELS = ['news', 'article', 'science', 'nature', 'culture', 'psy', 'quote'];
function newsSourceList(env, channel = 'news') {
  const raw = channel === 'article' ? String(env.NEWS_SOURCES_ARTICLE || '')
    : channel === 'science' ? String(env.NEWS_SOURCES_SCIENCE || '')
    : channel === 'nature' ? String(env.NEWS_SOURCES_NATURE || '')
    : channel === 'culture' ? String(env.NEWS_SOURCES_CULTURE || '')
    : channel === 'psy' ? String(env.NEWS_SOURCES_PSY || '')
    : String(env.NEWS_SOURCES || [env.NEWS_60S_URL, env.NEWS_RSS_URL].filter(Boolean).join(','));
  return raw.split(/[,\n]/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s)).slice(0, 5);
}
// 哪些频道有内容（前端只显示这些标签）
// quote（本地句库 + 一言）和 psy（本地心理小练习兜底）没配来源也能用
function newsChannelsAvailable(env) {
  return NEWS_CHANNELS.filter((c) => c === 'quote' || c === 'psy' || newsSourceList(env, c).length > 0);
}
// 正文里第一张图（列表缩略图 / 详情大图用）
function newsFirstImage(text) {
  const m = String(text || '').match(/\[\[img:(https?:\/\/[^\]\s]+)\]\]/);
  return m ? m[1] : '';
}
// 给 AI 用的纯文字（去掉图片占位）
function newsPlain(text) {
  return String(text || '').replace(/\[\[img:[^\]]*\]\]/g, '').replace(/\n{2,}/g, '\n').trim();
}
function newsDecode(t) {
  return String(t || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    // 有的 RSS（如少数派）把 HTML 转义成 &lt;a href=...&gt; 放进 description：先还原成标签，下面再统一去掉
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;(?=[a-z#]+;)/g, '&')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    // 保留段落：</p> <br> </div> 换成换行，详情里能按段显示
    // 图片：保留成单独一行的 [[img:URL]] 占位，详情里按原位置显示（只要 http(s) 链接，过滤 1x1 统计像素 / 表情小图）
    .replace(/<img\b[^>]*?\s(?:data-src|data-original|src)\s*=\s*["']([^"']+)["'][^>]*>/gi, (all, u) =>
      /^https?:\/\//.test(u) && !/(1x1|pixel|spacer|emoji|icon|avatar|\.gif(\?|$))/i.test(u) && !/width=["']?[1-9]["'\s>]/i.test(all) ? `\n[[img:${u}]]\n` : ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/\s*(p|div|h\d|li|figure)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&ldquo;|&rdquo;/g, '"').replace(/&mdash;/g, '—').replace(/&hellip;/g, '…')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
}
const NEWS_ADAPTERS = {
  // 60s：{ data: { date, news: [{title, link}] | string[], tip, api_updated } }
  '60s'(raw) {
    let j = null; try { j = JSON.parse(raw); } catch { return null; }
    const d = j?.data ?? j ?? {};
    if (!Array.isArray(d.news)) return null;
    const items = d.news.map((n) => typeof n === 'string' ? { title: n, link: '' } : { title: n?.title || '', link: n?.link || '' })
      .map((n) => ({
        title: String(n.title).replace(/^\d+[、.．]\s*/, '').replace(/[；;。]$/, '').slice(0, 120),
        link: /^https?:\/\//.test(n.link) ? n.link : '',
        summary: '',
        source: '60s 读懂世界',
      }));
    return {
      items,
      tip: String(d.tip || ''),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')) ? d.date : '',
      updated: String(d.api_updated || d.updated || '').slice(0, 19),
    };
  },
  // JSON Feed（RSSHub 加 ?format=json 时返回这个）：{ title, items: [{ title, url, content_html, summary, date_published, tags }] }
  jsonfeed(raw) {
    let j = null; try { j = JSON.parse(raw); } catch { return null; }
    if (!Array.isArray(j?.items) || !/jsonfeed/i.test(String(j.version || '')) && !j.items.some((x) => x?.url || x?.content_html)) return null;
    const channel = String(j.title || '').slice(0, 30);
    let latest = 0;
    const items = j.items.slice(0, 30).map((n) => {
      const ts = Date.parse(n?.date_published || n?.date_modified || '');
      if (ts > latest) latest = ts;
      return {
        published: ts > 0 ? ts : 0,
        title: newsDecode(n?.title || '').slice(0, 120),
        link: /^https?:\/\//.test(n?.url || '') ? n.url : '',
        // 正文：优先 content_html（RSSHub 给的更完整），最多 1500 字，详情里完整显示 + 标明来源
        summary: newsDecode(n?.content_html || n?.content_text || n?.summary || '').slice(0, 2500),
        image: (/^https?:\/\//.test(n?.image || '') ? n.image : /^https?:\/\//.test(n?.banner_image || '') ? n.banner_image : '')
          || newsFirstImage(newsDecode(n?.content_html || '')),
        source: channel,
        // 来源自带分类（如澎湃的 tags），给小麦打标签时参考
        srcTags: Array.isArray(n?.tags) ? n.tags.slice(0, 3).map(String) : [],
      };
    }).filter((n) => n.title);
    const d = latest ? new Date(latest + 8 * 3600_000) : null;   // 按北京时间算日期
    return { items, tip: '', date: d ? d.toISOString().slice(0, 10) : '', updated: d ? d.toISOString().slice(0, 19).replace('T', ' ') : '' };
  },
  // RSS 2.0 / Atom（RSSHub、官方媒体 RSS 都是这个）
  rss(raw) {
    if (!/<(rss|feed|channel)[\s>]/i.test(raw)) return null;
    const channel = newsDecode((raw.match(/<channel[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i) || raw.match(/<feed[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]).slice(0, 30);
    const items = [];
    const re = /<(item|entry)[\s>][\s\S]*?<\/\1>/g;
    let m, latest = 0;
    while ((m = re.exec(raw)) && items.length < 30) {
      const b = m[0];
      const title = newsDecode((b.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1]);
      let link = newsDecode((b.match(/<link[^>]*>([\s\S]*?)<\/link>/) || [])[1]);
      if (!link) link = (b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '';
      // 摘要：description / summary / content:encoded / content，去掉 HTML 只留文字
      const desc = newsDecode((b.match(/<(description|summary|content:encoded|content)[^>]*>([\s\S]*?)<\/\1>/) || [])[2]);
      const ts = Date.parse(newsDecode((b.match(/<(pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\/\1>/) || [])[2]));
      if (ts > latest) latest = ts;
      // 配图：enclosure(image/*) / media:content / media:thumbnail，没有就用正文第一张
      const enc = (b.match(/<enclosure[^>]*url="([^"]+)"[^>]*type="image[^"]*"/i) || b.match(/<enclosure[^>]*type="image[^"]*"[^>]*url="([^"]+)"/i) || [])[1]
        || (b.match(/<media:(?:content|thumbnail)[^>]*url="([^"]+)"/i) || [])[1] || '';
      const image = (/^https?:\/\//.test(enc) ? enc : '') || newsFirstImage(desc);
      if (title) items.push({ published: ts > 0 ? ts : 0, title: newsPlain(title).replace(/\s+/g, ' ').slice(0, 120), link: /^https?:\/\//.test(link) ? link : '', summary: desc.slice(0, 2500), image, source: channel });
    }
    const d = latest ? new Date(latest + 8 * 3600_000) : null;   // 按北京时间算日期
    return { items, tip: '', date: d ? d.toISOString().slice(0, 10) : '', updated: d ? d.toISOString().slice(0, 19).replace('T', ' ') : '' };
  },
};
async function fetchNewsSource(env, url) {
  const init = { headers: { 'User-Agent': 'MyDiary/1.0', 'Accept': 'application/json, application/rss+xml, application/atom+xml, application/xml, text/xml, */*' }, cf: { cacheTtl: 1800 } };
  // 同账号下的 Worker（60s / 自建 RSSHub）要走服务绑定，否则 workers.dev 互相请求会被 1042 拦截
  const host = new URL(url).hostname;
  const binding = /60s/i.test(host) ? env.NEWS_60S : /rsshub/i.test(host) ? env.NEWS_RSSHUB : null;
  const res = binding?.fetch ? await binding.fetch(new Request(url, init)) : await fetch(url, init);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const raw = (await res.text()).slice(0, 500000);
  for (const [name, parse] of Object.entries(NEWS_ADAPTERS)) {
    const r = parse(raw);
    if (r?.items?.length) return { ...r, type: name };
  }
  throw new Error('格式不认识（既不是 60s JSON 也不是 RSS/Atom）');
}

// ===== POST /api/news/detail — 今日看点详情：小麦根据来源自带的摘要提炼要点（不抓原文网页，不编造）=====
// body: { title, summary, link, source }；要点按「标题+摘要」缓存 1 天，所有用户共用
// 「和你有什么关系」带上这个用户的兴趣，单独生成（短、便宜），不缓存
// 宽松解析模型输出：去掉 <think>、```json 代码块，找第一个 {...}；失败返回 null
function parseLLMJson(raw) {
  const txt = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/gi, '');
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch {}
  // 截断的 JSON：去掉最后一个不完整的字段再补 }
  try { return JSON.parse(m[0].replace(/,\s*"[^"]*"?\s*:?\s*"?[^"]*$/, '') + '}'); } catch { return null; }
}

async function handleNewsDetail(request, env, _JWT_SECRET, _params, ctx) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
  const title = String(body?.title || '').slice(0, 160);
  const summary = newsPlain(body?.summary || '').slice(0, 1200);
  if (!title) return json({ error: 'title required' }, 400);

  // 一次调用同时出「要点 + 和你有什么关系 + 写作小问题」（原来两次调用，第二次常因限流 / 并发失败）
  // 要点按内容缓存 1 天（所有人共用）；relate / question 按「用户 + 内容」缓存 1 天
  const cache = caches.default;
  const contentKey = encodeURIComponent((title + '|' + summary.slice(0, 200)).slice(0, 400));
  const pKey = new Request('https://cache.mydiary.internal/news-detail-v2?k=' + contentKey);
  const rKey = new Request('https://cache.mydiary.internal/news-relate-v1?u=' + encodeURIComponent(user.uid) + '&k=' + contentKey);
  const [pHit, rHit] = await Promise.all([cache.match(pKey), cache.match(rKey)]);
  let points = pHit ? ((await pHit.json().catch(() => ({})))?.points || []) : null;
  let rel = rHit ? await rHit.json().catch(() => null) : null;
  const needPoints = points === null && summary.length >= 40;
  if (points === null) points = [];
  if (!needPoints && rel) return json({ points, relate: rel.relate || '', question: rel.question || '' });

  let who = '';
  try {
    const u = await env.DB.prepare('SELECT identity, interests FROM users WHERE id = ?').bind(user.uid).first();
    who = [u?.identity, u?.interests].filter(Boolean).join('；').slice(0, 120);
  } catch {}

  const sys = '你是日记 App 里的小伙伴"小麦"，语气温暖、口语化。根据给你的标题和摘要输出 JSON：'
    + (needPoints ? 'points（3 条要点，每条 30 字以内，按重要程度排序；只写摘要里明确写了的事实，不推测、不补充摘要里没有的数字和细节；信息不够就少写），' : '')
    + 'relate（这件事和这个用户的日常生活可能有什么关系，或一个实用的小提醒，40 字以内，不说教；用户没填资料就按普通人的角度），'
    + 'question（一个能引出用户自己经历或想法的写日记小问题，25 字以内）。'
    + '只输出 JSON，不要其他文字：' + (needPoints ? '{"points":["...","..."],"relate":"...","question":"..."}' : '{"relate":"...","question":"..."}');
  const msgs = [
    { role: 'system', content: sys },
    { role: 'user', content: `用户：${who || '没有填写资料'}\n标题：${title}${summary ? '\n摘要：' + summary : ''}` },
  ];
  const trace = [];
  let raw1 = await callLLM(env, msgs, 900);
  trace.push(...LAST_LLM_TRACE, raw1 ? '输出前 80 字: ' + String(raw1).slice(0, 80) : '输出为空');
  let j = parseLLMJson(raw1);
  if (!j) {
    console.warn('[news/detail] 第一次输出解析失败，重试一次');
    const raw2 = await callLLM(env, msgs, 900);
    trace.push('重试: ' + LAST_LLM_TRACE.join(' / '), raw2 ? '重试输出前 80 字: ' + String(raw2).slice(0, 80) : '重试输出为空');
    j = parseLLMJson(raw2);
  }
  if (!j) console.warn('[news/detail] 两次都没拿到有效 JSON');

  if (needPoints) {
    points = (Array.isArray(j?.points) ? j.points : []).map((p) => String(p).slice(0, 60)).filter(Boolean).slice(0, 3);
    if (points.length) ctx?.waitUntil?.(cache.put(pKey, new Response(JSON.stringify({ points }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } })));
  }
  const relate = rel?.relate || String(j?.relate || '').slice(0, 80);
  const question = rel?.question || String(j?.question || '').slice(0, 50);
  if (!rel && (relate || question)) ctx?.waitUntil?.(cache.put(rKey, new Response(JSON.stringify({ relate, question }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } })));
  // 都没生成出来时，把诊断信息带回去（F12 里能看到原因）
  return json({ points, relate, question, ...(!points.length && !relate ? { _debug: trace } : {}) });
}

// 频道自己的分类（前端按这个显示小标签）
const CHANNEL_TAGS = {
  article: ['生活', '人物', '随笔', '读书', '旅行', '美食', '成长'],
  science: ['自然', '宇宙', '生命', '人体', '科技', '历史', '冷知识'],
  nature: ['风景', '动物', '人文', '海洋', '天空'],
  culture: ['新书', '电影', '动画', '展览'],
  psy: ['情绪', '关系', '自我', '睡眠', '压力', '亲子', '习惯'],
};
function newsChannelPrompt(channel) {
  const tags = (CHANNEL_TAGS[channel] || []).join('/');
  if (channel === 'psy') {
    return '你是日记 App 里的小伙伴"小麦"，语气温暖、不说教。从给你的心理学 / 自我成长内容里挑 12 条（不足就全挑），按对普通人有帮助的程度排序；'
      + '优先：情绪调节、亲密关系、自我接纳、压力和睡眠、好习惯；避开药物、诊断、自杀自伤等需要专业介入的话题，避开标题党和贩卖焦虑的内容。英文内容的 title 保留英文原文（不要翻译），say 用中文。'
      + '每条输出：i（原序号）、tag（只能是 ' + tags + ' 之一）、title（中文标题，15~35 字，说清楚讲的是什么，不要标题党）、say（小麦的一句话，30 字以内，给一个今天就能试的小方法，可带 1 个 emoji）、light（true=轻松，false=偏沉重）。'
      + '只输出 JSON：{"picks":[{"i":0,"tag":"情绪","title":"...","say":"...","light":true}]}';
  }
  if (channel === 'nature') {
    return '你是日记 App 里的小伙伴"小麦"，温柔、有画面感。下面是每日一图（风景 / 动物 / 人文摄影）。全部保留，按画面让人放松的程度排序（不足 12 条就全挑），避开灾难和伤亡。'
      + '每条输出：i（原序号）、tag（只能是 ' + tags + ' 之一）、title（英文标题保留英文原文，中文照用；15~40 字以内）、say（小麦的一句话，25 字以内，像看到这张照片时的感受，或一个“今天你看到了什么风景”的小问题，可带 1 个 emoji）、light（true/false）。'
      + '只输出 JSON：{"picks":[{"i":0,"tag":"风景","title":"...","say":"...","light":true}]}';
  }
  if (channel === 'culture') {
    return '你是日记 App 里的小伙伴"小麦"，像一个爱看书看电影的朋友。下面是新书、即将上映的电影、新番动画。挑 12 条（不足就全挑），优先口碑好、适合周末、能引出读后感 / 观后感的；尽量书、电影、动画都有。'
      + '每条输出：i（原序号）、tag（只能是 ' + tags + ' 之一）、title（作品名 + 一句话说明，比如“《XX》：讲……的故事”，20~40 字）、say（小麦的一句话，30 字以内，比如“适合一个人的周末午后”或一个想写的问题，可带 1 个 emoji）、light（true/false）。'
      + '只输出 JSON：{"picks":[{"i":0,"tag":"新书","title":"...","say":"...","light":true}]}';
  }
  if (channel === 'science') {
    return '你是日记 App 里的小伙伴"小麦"，好奇、口语化。从给你的科普内容里挑 12 篇（不足就全挑），按有趣又涨知识的程度排序；'
      + '优先：日常生活里能用上的科学、自然和宇宙的奇妙、人体小知识、冷知识；避开医疗建议、伪科学、灾难伤亡。英文内容的 title 保留英文原文（不要翻译），say 用中文。'
      + '每条输出：i（原序号）、tag（只能是 ' + tags + ' 之一）、title（中文标题，15~35 字，说清楚讲的是什么，不要标题党）、say（小麦的一句话，30 字以内，用“原来……”或一个好玩的问题点出最有意思的地方，可带 1 个 emoji）、light（true=轻松，false=偏沉重）。'
      + '只输出 JSON：{"picks":[{"i":0,"tag":"冷知识","title":"...","say":"...","light":true}]}';
  }
  return '你是日记 App 里的小伙伴"小麦"，语气温暖、口语化。从给你的文章里挑 12 篇（不足就全挑），按值得一读的程度排序；'
    + '优先：生活方式、人物故事、随笔、读书、旅行、美食、个人成长这类读完会让人想写点什么的；避开纯广告、产品测评、新闻快讯、技术教程。英文内容的 title 保留英文原文（不要翻译），say 用中文。'
    + '每条输出：i（原序号）、tag（只能是 ' + tags + ' 之一）、title（中文标题，15~35 字，保留原标题的味道）、say（小麦的一句话，30 字以内，说说这篇打动人的地方或读完可以想想的问题，可带 1 个 emoji）、light（true=轻松，false=偏沉重）。'
    + '只输出 JSON：{"picks":[{"i":0,"tag":"生活","title":"...","say":"...","light":true}]}';
}

// 🌙 一句话：本地句库（诗词 / 名言），按日期轮换，不依赖外部接口，永远可用
const DAILY_QUOTES = [
  { text: '人生如逆旅，我亦是行人。', from: '苏轼《临江仙·送钱穆父》' },
  { text: '行到水穷处，坐看云起时。', from: '王维《终南别业》' },
  { text: '竹杖芒鞋轻胜马，谁怕？一蓑烟雨任平生。', from: '苏轼《定风波》' },
  { text: '晚来天欲雪，能饮一杯无？', from: '白居易《问刘十九》' },
  { text: '此心安处是吾乡。', from: '苏轼《定风波·南海归赠王定国侍人寓娘》' },
  { text: '莫听穿林打叶声，何妨吟啸且徐行。', from: '苏轼《定风波》' },
  { text: '春有百花秋有月，夏有凉风冬有雪。若无闲事挂心头，便是人间好时节。', from: '无门慧开' },
  { text: '山中何事？松花酿酒，春水煎茶。', from: '张可久《人月圆·山中书事》' },
  { text: '长风破浪会有时，直挂云帆济沧海。', from: '李白《行路难》' },
  { text: '海内存知己，天涯若比邻。', from: '王勃《送杜少府之任蜀州》' },
  { text: '纸上得来终觉浅，绝知此事要躬行。', from: '陆游《冬夜读书示子聿》' },
  { text: '小楼一夜听春雨，深巷明朝卖杏花。', from: '陆游《临安春雨初霁》' },
  { text: '绿蚁新醅酒，红泥小火炉。', from: '白居易《问刘十九》' },
  { text: '人间有味是清欢。', from: '苏轼《浣溪沙》' },
  { text: '且将新火试新茶，诗酒趁年华。', from: '苏轼《望江南·超然台作》' },
  { text: '一生大笑能几回，斗酒相逢须醉倒。', from: '岑参《凉州馆中与诸判官夜集》' },
  { text: '醉后不知天在水，满船清梦压星河。', from: '唐珙《题龙阳县青草湖》' },
  { text: '不乱于心，不困于情，不畏将来，不念过往。', from: '丰子恺（常被引用）' },
  { text: '你要做一个不动声色的大人了。', from: '村上春树（常被引用）' },
  { text: '世界上只有一种英雄主义，就是看清生活的真相之后依然热爱生活。', from: '罗曼·罗兰（常被引用）' },
  { text: '慢慢来，比较快。', from: '俗语' },
  { text: '今天的你，已经比昨天多走了一步。', from: '小麦' },
  { text: '日子是过以后，不是过以前。', from: '电影《驴得水》' },
  { text: '生活不是我们活过的日子，而是我们记住的日子。', from: '加西亚·马尔克斯' },
];
// 🌙 一句话的背景：每日壁纸（60s 的 /v2/bing，取不到就返回空，前端用渐变背景）
async function dailyWallpaper(env, dateStr, ctx) {
  const base = newsSourceList(env, 'news').find((u) => /60s/i.test(new URL(u).hostname));
  if (!base) return '';
  const cache = caches.default;
  const key = new Request('https://cache.mydiary.internal/wallpaper-v1?d=' + dateStr);
  const hit = await cache.match(key);
  if (hit) return (await hit.json().catch(() => ({})))?.url || '';
  try {
    const u = new URL(base); u.pathname = '/v2/bing'; u.search = '';
    const init = { headers: { 'User-Agent': 'MyDiary/1.0', Accept: 'application/json' } };
    const res = env.NEWS_60S?.fetch ? await env.NEWS_60S.fetch(new Request(u.toString(), init)) : await fetch(u.toString(), init);
    const j = res.ok ? await res.json().catch(() => null) : null;
    const url = [j?.data?.cover, j?.data?.cover_4k, j?.data?.url, j?.cover].find((x) => /^https?:\/\//.test(String(x || ''))) || '';
    ctx?.waitUntil?.(cache.put(key, new Response(JSON.stringify({ url }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + (url ? 86400 : 3600) } })));
    return url;
  } catch { return ''; }
}

function dailyQuoteItems(dateStr) {
  return dailyQuoteLocal(dateStr);
}
// 一言（hitokoto.cn，c=i 诗词 / c=d 文学）：免费、无 token；每天缓存一份，失败就只用本地句库
async function dailyQuoteWithHitokoto(dateStr, ctx) {
  const local = dailyQuoteLocal(dateStr);
  const cache = caches.default;
  const key = new Request('https://cache.mydiary.internal/hitokoto-v1?d=' + dateStr);
  const hit = await cache.match(key);
  let remote = hit ? await hit.json().catch(() => null) : null;
  if (!Array.isArray(remote)) {
    const calls = Array.from({ length: 6 }, (_, k) => fetch('https://v1.hitokoto.cn/?c=i&c=d&encode=json&_=' + dateStr + k, { headers: { 'User-Agent': 'MyDiary/1.0' } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null));
    remote = (await Promise.all(calls)).filter((j) => j?.hitokoto).map((j) => ({
      title: String(j.hitokoto).slice(0, 120), full: String(j.hitokoto).slice(0, 200), link: '', summary: '',
      source: j.from_who ? `${j.from_who}${j.from ? '《' + j.from + '》' : ''}` : (j.from || '一言'),
      tag: '一句话', say: '', light: true,
    }));
    if (remote.length) ctx?.waitUntil?.(cache.put(key, new Response(JSON.stringify(remote), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } })));
  }
  // 一言和本地句库交错，去重
  const out = [], seen = new Set();
  for (let k = 0; k < 12 && out.length < 12; k++) for (const q of [remote[k], local[k]]) {
    if (q && !seen.has(q.title) && out.length < 12) { seen.add(q.title); out.push(q); }
  }
  return out;
}

// 🧠 心理小练习（本地内容，中文心理科普基本没有稳定 RSS）：按日期轮换；配了 NEWS_SOURCES_PSY 时排在来源内容后面
const PSY_CARDS = [
  { tag: '情绪', title: '给情绪起个名字：说出“我现在有点焦虑”，情绪就会松一点', say: '今晚试试用一个词描述今天最强烈的感受 💗', summary: '心理学里叫“情绪标记”。研究发现，把感受用语言说出来，比如“我现在很烦”“我有点失落”，往往能让情绪平静一些。不需要分析原因，也不需要立刻解决，只是承认它在那里。\n写日记本身就是一种情绪标记：把模糊的不舒服变成具体的词，往往就没那么重了。' },
  { tag: '习惯', title: '三件好事练习：每天睡前写下 3 件小小的好事', say: '今天就从“午饭很好吃”这种小事开始写 ✨', summary: '积极心理学里常用的练习：每晚写下当天 3 件顺利或让你开心的事，再简单写一句为什么会发生。坚持一段时间，很多人会发现自己更容易注意到生活里的好事。\n重点不是事情有多大，而是练习“看见”。一杯热咖啡、一句问候都算。' },
  { tag: '压力', title: '压力大的时候，先做几次慢呼吸：吸气 4 秒、呼气 6 秒', say: '现在就可以试一下，呼气比吸气长一点 🎈', summary: '把呼气拉长，常被用来帮助身体放松下来。做法很简单：用鼻子吸气数到 4，再慢慢呼气数到 6，重复 3～5 次。\n它不能解决让你有压力的事，但能让你在处理之前先稳住自己。' },
  { tag: '自我', title: '用对朋友说话的语气，对自己说一句话', say: '如果好朋友遇到你今天的事，你会怎么安慰 TA？🪞', summary: '心理学里把这叫“自我关怀”：不顺的时候，像对待好朋友那样对待自己，而不是一味批评。相关研究认为，自我关怀并不会让人懈怠，反而更容易从挫折里恢复。\n下次想骂自己“怎么这么笨”时，可以换成“这件事确实难，你已经尽力了”。' },
  { tag: '睡眠', title: '睡不着的时候，把脑子里转的事写下来', say: '睡前花 5 分钟，把明天要做的事列个清单 😴', summary: '有研究发现，睡前花几分钟写下第二天的待办，有助于更快入睡。一种解释是：写下来之后，大脑就不用一直提醒自己“别忘了”。\n躺下后思绪停不下来，可以起来把想到的事写在纸上，告诉自己“明天再处理”。' },
  { tag: '关系', title: '一段关系里很有用的一句话：“你刚才的意思是……对吗？”', say: '今天和家人聊天时，试着复述一次对方的话 🤝', summary: '很多争吵不是因为观点不同，而是觉得“对方没听懂我”。复述对方的意思，能让对方感到被理解，冲突也更容易缓和。\n这在心理咨询里叫“积极倾听”，在日常关系里同样好用。' },
  { tag: '情绪', title: '难过的时候，允许自己难过一会儿', say: '不用急着好起来，写下来陪自己一会儿 🌧️', summary: '刻意压抑情绪，往往会让它更持久。允许自己难过、给情绪一点时间，反而更容易走出来。\n如果低落持续很久、影响到睡眠和日常生活，记得找身边信任的人或专业的心理咨询师聊聊。' },
  { tag: '习惯', title: '想养成新习惯？把它挂在一个已有的习惯后面', say: '比如“刷完牙，就写一句日记” ⏰', summary: '行为科学里叫“习惯叠加”：用“做完 A 就做 B”的方式，把新习惯挂在刷牙、倒咖啡这类每天都会做的事后面。新习惯越小越好，小到不需要意志力也能开始。\n写日记也一样，一句话就算完成。' },
  { tag: '自我', title: '回顾一下：一年前的你，在担心什么？', say: '翻翻以前的日记，看看那些担心后来怎么样了 🌱', summary: '很多让我们焦虑的事，回头看并没有想象中那么糟。人们常常高估坏事的长期影响，低估自己的适应能力。\n这也是写日记的好处：它让你看到，过去的你是怎么一步步走过来的。' },
  { tag: '压力', title: '把“我必须”换成“我选择”，感受会不一样', say: '把今天的一件“必须”换个说法试试 🎈', summary: '“我必须加班”和“我选择今晚把这件事做完，因为……”说的是同一件事，后者会让人多一点掌控感，而掌控感常被认为能缓解压力。\n有些事确实是被迫的；即便如此，找到其中自己能决定的部分，也会好受一点。' },
  { tag: '亲子', title: '和孩子聊天，试试问“今天最好玩的事是什么？”', say: '比“今天过得怎么样”更容易打开话匣子 🧸', summary: '笼统的问题常常只能得到“还好”。具体又积极的问题，比如“今天最好玩的事是什么”“有没有谁让你笑了”，更容易让孩子愿意分享。\n对大人也一样。' },
  { tag: '关系', title: '感谢一个人时，说清楚“谢谢你做了什么”', say: '今天给一个人发一条具体的感谢吧 💌', summary: '具体的感谢，比如“谢谢你昨天帮我带饭，那天我真的太累了”，比一句“谢谢”更能让对方感到被看见。人们也常常低估自己的感谢对别人有多大意义。\n可以先在日记里写下想感谢的人和原因。' },
];
function psyLocalItems(dateStr) {
  let h = 0; for (const c of dateStr) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const n = PSY_CARDS.length, out = [];
  for (let k = 0; k < n; k++) {
    const c = PSY_CARDS[(h + k) % n];
    out.push({ title: c.title, full: c.title, link: '', summary: c.summary, source: '小麦的心理小练习', tag: c.tag, say: c.say, light: true });
  }
  return out;
}

function dailyQuoteLocal(dateStr) {
  let h = 0; for (const c of dateStr) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const out = [];
  for (let k = 0; k < 12; k++) {
    const q = DAILY_QUOTES[(h + k * 7) % DAILY_QUOTES.length];
    if (!out.some((o) => o.title === q.text)) out.push({ title: q.text, full: q.text, link: '', summary: '', source: q.from, tag: '一句话', say: '', light: true });
  }
  return out;
}

// ===== 今日看点内容池（news_items 表，首次用到自动建表）=====
// 每次刷新只把「没见过的」条目交给小麦，追加进池子，不覆盖；用户能翻到最近 7 天
// 长期保留「目录」：标题 / 链接 / 来源 / 分类 / 小麦点评 / 统计；正文和图片链接 7 天后清掉（版权考虑）
const NEWS_POOL_DAYS = 7;
let NEWS_POOL_READY = false;
async function ensureNewsPool(env) {
  if (NEWS_POOL_READY) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_items (
    id TEXT PRIMARY KEY, channel TEXT NOT NULL, day TEXT NOT NULL, first_seen INTEGER NOT NULL,
    title TEXT NOT NULL, full TEXT, link TEXT, source TEXT, tag TEXT, say TEXT, light INTEGER DEFAULT 1,
    image TEXT, summary TEXT,
    opens INTEGER DEFAULT 0, collects INTEGER DEFAULT 0, writes INTEGER DEFAULT 0)`).run();
  // 来源的发布时间（毫秒）：后加的列，旧表补上（已有就会报错，忽略）
  try { await env.DB.prepare('ALTER TABLE news_items ADD COLUMN pub_ts INTEGER').run(); } catch {}
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_news_items_ch_day ON news_items(channel, day, first_seen)').run();
  NEWS_POOL_READY = true;
}
function newsKey(channel, title) {
  const k = String(title || '').replace(/[\s\p{P}]/gu, '').slice(0, 20);
  let h = 2166136261;
  for (const c of k) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return channel + ':' + h.toString(36);
}
function bjDay(ts = Date.now(), offsetDays = 0) {
  return new Date(ts + 8 * 3600_000 - offsetDays * 86400_000).toISOString().slice(0, 10);
}
function poolRowToItem(r, since) {
  return {
    id: r.id, title: r.title, full: r.full || r.title, link: r.link || '', source: r.source || '',
    tag: r.tag || '', say: r.say || '', light: r.light !== 0, image: r.image || '', summary: r.summary || '',
    isNew: since ? r.first_seen >= since : false,
    // 时间：优先来源发布时间，没有就用我们第一次抓到的时间；day 是归到哪一天
    ts: r.pub_ts || r.first_seen, day: r.day,
  };
}
// 定时任务：正文 / 图片链接超过 7 天清掉，只留目录
async function purgeNewsPool(env) {
  try {
    await ensureNewsPool(env);
    const cut = bjDay(Date.now(), NEWS_POOL_DAYS);
    await env.DB.prepare("UPDATE news_items SET summary = NULL, image = NULL WHERE day < ? AND (summary IS NOT NULL OR image IS NOT NULL)").bind(cut).run();
  } catch (e) { console.warn('[news-pool] purge 失败:', e.message); }
}
// POST /api/news/track { id, action: open | collect | write } —— 只记次数，不记是谁
async function handleNewsTrack(request, env) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  let b; try { b = await request.json(); } catch { return json({ ok: false }, 400); }
  const col = { open: 'opens', collect: 'collects', write: 'writes' }[b?.action];
  if (!col || !b?.id) return json({ ok: false }, 400);
  try {
    await ensureNewsPool(env);
    await env.DB.prepare(`UPDATE news_items SET ${col} = ${col} + 1 WHERE id = ?`).bind(String(b.id).slice(0, 80)).run();
  } catch {}
  return json({ ok: true });
}

// ===== GET /api/xiaomai/activity —「小麦这几天帮你做了什么」=====
// 汇总最近 N 天（默认 7）小麦做过、用户能感知的事：每类一行，前端按 priority / at 排序，卡片只显示前 4 行
async function handleXiaomaiActivity(request, env) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const uid = user.uid;
  const days = Math.min(Math.max(parseInt(new URL(request.url).searchParams.get('days') || '7', 10) || 7, 1), 30);
  const since = Date.now() - days * 86400000;
  const sinceIso = new Date(since).toISOString().replace('T', ' ').slice(0, 19);
  const items = [];
  const q = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch { return []; } };
  const one = async (sql, ...b) => { try { return await env.DB.prepare(sql).bind(...b).first(); } catch { return null; } };
  const life = await one('SELECT id FROM wiki_knowledge_bases WHERE user_id=? AND slug=?', uid, LIFE_KB_SLUG);
  const KIND = { renwu: 'person', didian: 'place', shijian: 'event' };

  // 1. 🧑 新认识了（我的生活里新建的人物 / 地点 / 事件）
  if (life) {
    const rows = await q(`SELECT p.id, p.title, p.created_at, c.slug FROM wiki_pages p LEFT JOIN wiki_categories c ON c.id = p.category_id
      WHERE p.kb_id=? AND p.user_id=? AND (p.is_system=0 OR p.is_system IS NULL) AND p.created_at >= ? ORDER BY p.created_at DESC LIMIT 8`, life.id, uid, since);
    if (rows.length) items.push({ kind: 'met', priority: 2, at: rows[0].created_at,
      links: rows.map((r) => ({ id: r.id, title: r.title, kind: KIND[r.slug] || 'other' })) });
  }
  // 2. 🔗 发现了联系（我的生活里新建立的关系）
  if (life) {
    const rows = await q('SELECT from_title, to_title, relation, created_at FROM wiki_links WHERE kb_id=? AND user_id=? AND created_at >= ? ORDER BY created_at DESC LIMIT 5', life.id, uid, since);
    const n = (await one('SELECT COUNT(*) AS n FROM wiki_links WHERE kb_id=? AND user_id=? AND created_at >= ?', life.id, uid, since))?.n || 0;
    if (rows.length) items.push({ kind: 'linked', priority: 3, at: rows[0].created_at, count: n,
      pairs: rows.slice(0, 3).map((r) => ({ a: r.from_title, b: r.to_title, relation: r.relation || '' })) });
  }
  // 3. 📚 整理好了 / ⏳ 正在整理 / 📥 帮你收藏的（自建知识库里的资料）
  {
    const done = await q(`SELECT s.kb_id, k.title AS kb_title, COUNT(*) AS n, MAX(s.ingested_at) AS at FROM wiki_sources s JOIN wiki_knowledge_bases k ON k.id = s.kb_id
      WHERE s.user_id=? AND (k.slug IS NULL OR k.slug != ?) AND s.ingested=1 AND s.ingested_at >= ? GROUP BY s.kb_id ORDER BY at DESC LIMIT 3`, uid, LIFE_KB_SLUG, since);
    if (done.length) items.push({ kind: 'organized', priority: 2, at: done[0].at, count: done.reduce((a, r) => a + r.n, 0),
      kbs: done.map((r) => ({ id: r.kb_id, title: r.kb_title, count: r.n })) });
    const pend = await one(`SELECT COUNT(*) AS n, MIN(s.created_at) AS at FROM wiki_sources s JOIN wiki_knowledge_bases k ON k.id = s.kb_id
      WHERE s.user_id=? AND s.ingested=0 AND (k.slug IS NULL OR k.slug != ?)`, uid, LIFE_KB_SLUG);
    if (pend?.n) items.push({ kind: 'pending', priority: 4, at: pend.at, count: pend.n });
    const col = await q(`SELECT s.kb_id, k.title AS kb_title, COUNT(*) AS n, MAX(s.created_at) AS at FROM wiki_sources s JOIN wiki_knowledge_bases k ON k.id = s.kb_id
      WHERE s.user_id=? AND (k.slug IS NULL OR k.slug != ?) AND s.created_at >= ? GROUP BY s.kb_id ORDER BY n DESC LIMIT 3`, uid, LIFE_KB_SLUG, since);
    if (col.length) items.push({ kind: 'collected', priority: 5, at: Math.max(...col.map((r) => r.at)), count: col.reduce((a, r) => a + r.n, 0),
      kbs: col.map((r) => ({ id: r.kb_id, title: r.kb_title, count: r.n })) });
  }
  // 4. 🌱 知识库长大了（自建库这几天新增的页面）
  {
    const rows = await q(`SELECT p.kb_id, k.title AS kb_title, COUNT(*) AS n, MAX(p.created_at) AS at FROM wiki_pages p JOIN wiki_knowledge_bases k ON k.id = p.kb_id
      WHERE p.user_id=? AND (k.slug IS NULL OR k.slug != ?) AND (p.is_system=0 OR p.is_system IS NULL) AND p.created_at >= ? GROUP BY p.kb_id ORDER BY n DESC LIMIT 3`, uid, LIFE_KB_SLUG, since);
    if (rows.length) items.push({ kind: 'grew', priority: 4, at: Math.max(...rows.map((r) => r.at)), count: rows.reduce((a, r) => a + r.n, 0),
      kbs: rows.map((r) => ({ id: r.kb_id, title: r.kb_title, count: r.n })) });
  }
  // 5. 💡 记住了（小麦从对话里记下的偏好 / 事实，每条都能删）
  {
    const rows = await q("SELECT id, type, content, created_at FROM user_memory WHERE user_id=? AND status='active' AND created_at >= ? ORDER BY created_at DESC LIMIT 5", uid, sinceIso);
    if (rows.length) items.push({ kind: 'remembered', priority: 5, at: Date.parse(String(rows[0].created_at).replace(' ', 'T') + 'Z') || Date.now(),
      memories: rows.map((r) => ({ id: r.id, type: r.type, content: r.content })) });
  }
  // 6. 💬 帮你回忆了（这几天问了几次、翻了几篇日记）
  {
    const rows = await q('SELECT msgs, updated_at FROM chat_sessions WHERE user_id=? AND updated_at >= ?', uid, since);
    let asks = 0; const diaries = new Set(); let at = 0;
    for (const r of rows) {
      let msgs = []; try { msgs = JSON.parse(r.msgs || '[]'); } catch {}
      for (const m of msgs) {
        if (m?.role === 'user') asks++;
        for (const s of (m?.role === 'ai' && Array.isArray(m.sources) ? m.sources : [])) if (s?.diary_id) diaries.add(s.diary_id);
      }
      at = Math.max(at, r.updated_at || 0);
    }
    if (asks) items.push({ kind: 'recalled', priority: 4, at, count: asks, diaries: diaries.size });
  }
  // 7. ✍️ 读后写下的（带「看点」标签的日记）
  {
    const rows = await q(`SELECT id, title, date, updated_at FROM diaries WHERE user_id=? AND tags LIKE ? AND updated_at >= ? AND (deleted_at IS NULL OR deleted_at='') ORDER BY updated_at DESC LIMIT 5`, uid, '%"看点"%', since);
    if (rows.length) items.push({ kind: 'wrote', priority: 3, at: rows[0].updated_at, count: rows.length, diary: { id: rows[0].id, title: rows[0].title } });
  }
  // 8. 🏅 小小里程碑（篇数 / 天数到整数关口；只在关口这 7 天里出现）
  {
    const tot = await one("SELECT COUNT(*) AS n, COUNT(DISTINCT date) AS d, MIN(date) AS first FROM diaries WHERE user_id=? AND (deleted_at IS NULL OR deleted_at='')", uid);
    const recent = await one("SELECT COUNT(*) AS n, COUNT(DISTINCT date) AS d FROM diaries WHERE user_id=? AND created_at >= ? AND (deleted_at IS NULL OR deleted_at='')", uid, since);
    const marks = [10, 30, 50, 100, 200, 300, 365, 500, 1000];
    const hit = (total, gained) => marks.filter((m) => total >= m && total - (gained || 0) < m).pop();
    const nMark = tot ? hit(tot.n, recent?.n) : null;
    const dMark = tot ? hit(tot.d, recent?.d) : null;
    if (nMark) items.push({ kind: 'milestone', priority: 1, at: Date.now(), text: `你写满 ${nMark} 篇日记了` });
    else if (dMark) items.push({ kind: 'milestone', priority: 1, at: Date.now(), text: `这是你写日记的第 ${dMark} 天` });
  }
  // 9. 📰 帮你挑的（今日看点：今天各频道一共挑了多少条）
  {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const r = await one('SELECT COUNT(*) AS n FROM news_items WHERE day = ? AND light >= 0', today);
    const all = await one('SELECT COUNT(*) AS n FROM news_items WHERE day = ?', today);
    if (r?.n) items.push({ kind: 'picked', priority: 6, at: Date.now() - 3600_000, count: r.n, scanned: all?.n || r.n });
  }
  // 10. 🎙️ 语音变日记 / 🕰️ 连起了过去 / 🧹 帮你整理了（xiaomai_activity 里记下的）
  {
    const rows = await q('SELECT kind, data, created_at FROM xiaomai_activity WHERE user_id=? AND created_at >= ? ORDER BY created_at DESC LIMIT 60', uid, since);
    const by = {};
    for (const r of rows) { (by[r.kind] = by[r.kind] || []).push({ ...(() => { try { return JSON.parse(r.data || '{}'); } catch { return {}; } })(), at: r.created_at }); }
    if (by.voice) items.push({ kind: 'voice', priority: 3, at: by.voice[0].at, count: by.voice.length });
    if (by.recall) items.push({ kind: 'connected', priority: 3, at: by.recall[0].at, count: by.recall.length, ref: { diary_id: by.recall[0].ref_id, date: by.recall[0].ref_date } });
    const tidy = [...(by.merge || []), ...(by.repair || [])].sort((a, b) => b.at - a.at);
    if (tidy.length) items.push({ kind: 'tidied', priority: 5, at: tidy[0].at, merges: (by.merge || []).slice(0, 3).map((m) => ({ from: m.from, into: m.into, into_id: m.into_id })),
      fixed: (by.repair || []).reduce((a, r) => a + (r.fixed || 0) + (r.removed || 0), 0) });
  }

  items.sort((a, b) => a.priority - b.priority || (b.at || 0) - (a.at || 0));
  return json({ days, items });
}

// ===== 今日灵感：后台刷新 + 秒开（先返回池子里已有的，再在后台更新）=====
// 原则：用户打开时只读数据库；抓来源、调 AI 都在后台（定时任务 / waitUntil）做，失败也不影响用户看到内容
const NEWS_STALE_MS = 30 * 60_000;     // 超过 30 分钟算旧了，后台刷新一次
const NEWS_REFRESH_LOCK_MS = 3 * 60_000; // 同一频道 3 分钟内只刷新一次（防止很多人同时打开重复调 AI）
let NEWS_META_READY = false;
async function ensureNewsMeta(env) {
  if (NEWS_META_READY) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_meta (
    channel TEXT PRIMARY KEY, refreshed_at INTEGER, started_at INTEGER, tip TEXT, date TEXT, updated TEXT, sources TEXT, error TEXT)`).run();
  NEWS_META_READY = true;
}
async function getNewsMeta(env, channel) {
  try { await ensureNewsMeta(env); return await env.DB.prepare('SELECT * FROM news_meta WHERE channel = ?').bind(channel).first(); } catch { return null; }
}

// 抓来源 → 只让小麦处理没见过的 → 追加进今天的池子；结果记在 news_meta。失败只记错误，不抛
async function refreshNewsChannel(env, channel, ctx) {
  const sources = newsSourceList(env, channel);
  if (!sources.length) return { ok: false, error: 'no sources' };
  await ensureNewsPool(env); await ensureNewsMeta(env);
  // 抢锁：别人刚开始刷新就不再重复
  const now = Date.now();
  const lock = await env.DB.prepare(
    `INSERT INTO news_meta (channel, started_at) VALUES (?, ?)
     ON CONFLICT(channel) DO UPDATE SET started_at = excluded.started_at
     WHERE news_meta.started_at IS NULL OR news_meta.started_at < ?`
  ).bind(channel, now, now - NEWS_REFRESH_LOCK_MS).run().catch(() => null);
  if (lock && lock.meta && lock.meta.changes === 0) return { ok: false, skipped: true };

  const today2 = bjDay();
  try {
    const results = await Promise.allSettled(sources.map((u) => fetchNewsSource(env, u)));
    const ok = [], errors = [];
    results.forEach((r, i) => r.status === 'fulfilled' ? ok.push(r.value) : errors.push(`${new URL(sources[i]).hostname}: ${r.reason?.message || r.reason}`));
    if (errors.length) console.error('[news] 部分来源失败:', channel, errors.join(' | '));
    if (!ok.length) {
      await env.DB.prepare('UPDATE news_meta SET started_at = NULL, error = ? WHERE channel = ?').bind(errors.join(' | ').slice(0, 300), channel).run();
      return { ok: false, error: errors.join(' | ') };
    }
    // 60s 只有一句话标题、没正文：有带正文的来源拉成功时，60s 只提供「每日微语」和日期，不进列表
    const listSources = ok.some((r) => r.type !== '60s') ? ok.filter((r) => r.type !== '60s') : ok;
    const seen = new Set(), items = [];
    const maxLen = Math.max(...listSources.map((r) => r.items.length));
    for (let k = 0; k < maxLen && items.length < 40; k++) {
      for (const r of listSources) {
        const n = r.items[k];
        if (!n) continue;
        const key = n.title.replace(/\s/g, '').slice(0, 14);
        if (seen.has(key)) continue;
        seen.add(key); items.push(n);
      }
    }
    const tip = (ok.find((r) => r.tip)?.tip || '').slice(0, 120);
    const date = ok.map((r) => r.date).filter(Boolean).sort().pop() || '';
    const updated = ok.map((r) => r.updated).filter(Boolean).sort().pop() || '';
    const fetchStart = Date.now();

    const keyed = items.map((n) => ({ ...n, _id: newsKey(channel, n.title) }));
    const ids = keyed.map((n) => n._id);
    const existing = new Set();
    for (let k = 0; k < ids.length; k += 50) {
      const part = ids.slice(k, k + 50);
      const r = await env.DB.prepare(`SELECT id FROM news_items WHERE id IN (${part.map(() => '?').join(',')})`).bind(...part).all();
      for (const x of r.results || []) existing.add(x.id);
    }
    const fresh = keyed.filter((n) => !existing.has(n._id)).slice(0, 20);
    if (fresh.length) {
      const picked = await pickNewsWithXiaomai(env, fresh, channel).catch(() => null);
      // AI 挂了也照样入池（按关键词打分类、没有点评），保证有内容
      const chosen = picked
        ? picked.map((p) => ({ ...p, _id: newsKey(channel, p.full || p.title) }))
        : fresh.slice(0, 12).map((n) => ({ ...n, full: n.title, tag: channel === 'news' ? guessNewsTag(n.title) : (CHANNEL_TAGS[channel]?.[0] || ''), light: true }));
      const chosenIds = new Set(chosen.map((c) => c._id));
      const stmts = chosen.map((c, idx) => env.DB.prepare(
        `INSERT OR IGNORE INTO news_items (id, channel, day, first_seen, title, full, link, source, tag, say, light, image, summary, pub_ts)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(c._id, channel, today2, fetchStart + (chosen.length - idx), String(c.title || '').slice(0, 120), String(c.full || c.title || '').slice(0, 200),
        c.link || '', String(c.source || '').slice(0, 40), c.tag || '', String(c.say || '').slice(0, 80), c.light === false ? 0 : 1,
        c.image || '', String(c.summary || '').slice(0, 2500), Number(c.published) > 0 && Number(c.published) <= Date.now() + 3600_000 ? Number(c.published) : null));
      // 小麦没挑上的记个占位（light = -1），下次不再交给它
      if (picked) for (const n of fresh) if (!chosenIds.has(n._id)) stmts.push(env.DB.prepare(
        `INSERT OR IGNORE INTO news_items (id, channel, day, first_seen, title, light) VALUES (?,?,?,?,?,-1)`
      ).bind(n._id, channel, today2, fetchStart, String(n.title || '').slice(0, 120)));
      if (stmts.length) await env.DB.batch(stmts);
    }
    await env.DB.prepare('UPDATE news_meta SET refreshed_at = ?, started_at = NULL, tip = ?, date = ?, updated = ?, sources = ?, error = ? WHERE channel = ?')
      .bind(Date.now(), tip, date, updated, ok.map((r) => r.type).join(','), errors.join(' | ').slice(0, 300) || null, channel).run();
    // 记住「那天的新闻」（只存新闻频道）
    if (channel === 'news' && date) {
      const top = await env.DB.prepare('SELECT title, tag, link, image FROM news_items WHERE channel = ? AND day = ? AND light >= 0 ORDER BY COALESCE(pub_ts, first_seen) DESC LIMIT 5').bind(channel, today2).all().catch(() => null);
      if (top?.results?.length) await saveNewsSnapshot(env, date, top.results, tip).catch((e) => console.warn('[news] 快照保存失败:', e.message));
    }
    return { ok: true, added: fresh.length };
  } catch (e) {
    console.error('[news] 刷新失败:', channel, e.message);
    await env.DB.prepare('UPDATE news_meta SET started_at = NULL, error = ? WHERE channel = ?').bind(String(e.message).slice(0, 300), channel).run().catch(() => {});
    return { ok: false, error: e.message };
  }
}

// 定时任务：所有配了来源的频道都在后台准备好（用户打开时直接读）
async function refreshAllNewsChannels(env) {
  // 📡 频道（原 7 个）照常每小时刷新：它们既是用户随手翻的内容，也是专栏升格的来源（channels.js promoteFromChannels）
  // 设 NEWS_LEGACY_REFRESH=false 可停掉
  if (String(env.NEWS_LEGACY_REFRESH || '') === 'false') return;
  for (const ch of NEWS_CHANNELS) {
    if (ch === 'quote' || !newsSourceList(env, ch).length) continue;
    try { await refreshNewsChannel(env, ch); } catch (e) { console.warn('[cron] news refresh fail:', ch, e.message); }
  }
}

// 读池子：先拿今天的；不够就往前几天补（最多 7 天），保证有内容可看
async function readNewsPool(env, channel, day, since, fill = true) {
  await ensureNewsPool(env);
  const r = await env.DB.prepare('SELECT * FROM news_items WHERE channel = ? AND day = ? AND light >= 0 ORDER BY COALESCE(pub_ts, first_seen) DESC LIMIT 80').bind(channel, day).all();
  let rows = r.results || [];
  let filled = false;
  if (fill && rows.length < 6) {
    const minDay = bjDay(Date.now(), NEWS_POOL_DAYS - 1);
    const more = await env.DB.prepare('SELECT * FROM news_items WHERE channel = ? AND day < ? AND day >= ? AND light >= 0 ORDER BY day DESC, COALESCE(pub_ts, first_seen) DESC LIMIT ?')
      .bind(channel, day, minDay, 30 - rows.length).all();
    if (more.results?.length) { rows = rows.concat(more.results); filled = true; }
  }
  return { items: rows.map((x) => poolRowToItem(x, since)), filled };
}

// ===== GET /api/news — 「今天」页的今日灵感 =====
async function handleNews(request, env, _JWT_SECRET, _params, ctx) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  const q = new URL(request.url).searchParams;
  const channel = NEWS_CHANNELS.includes(q.get('channel')) ? q.get('channel') : 'news';
  const channels = newsChannelsAvailable(env);
  // 🌙 一句话：本地句库 + 一言（一天一份缓存），不调 AI
  if (channel === 'quote') {
    const d = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    return json({ enabled: true, channel, channels, items: await dailyQuoteWithHitokoto(d, ctx), tip: '', picked: false, date: d, updated: '', wallpaper: await dailyWallpaper(env, d, ctx) });
  }
  const sources = newsSourceList(env, channel);
  const today = bjDay();
  if (!sources.length && channel === 'psy') {
    return json({ enabled: true, channel, channels, items: psyLocalItems(today), tip: '', picked: false, date: today, updated: '' });
  }
  if (!sources.length) return json({ enabled: false, channel, channels, items: [] });

  // ?day=YYYY-MM-DD：看往期（最近 7 天）；不传就是今天
  const reqDay = /^\d{4}-\d{2}-\d{2}$/.test(q.get('day') || '') ? q.get('day') : today;
  const minDay = bjDay(Date.now(), NEWS_POOL_DAYS - 1);
  const days = Array.from({ length: NEWS_POOL_DAYS }, (_, k) => bjDay(Date.now(), k));
  if (reqDay < minDay || reqDay > today) return json({ enabled: true, channel, channels, items: [], days, day: reqDay, error: '只能看最近 7 天' });
  const dayCounts = async () => {
    try {
      const r = await env.DB.prepare('SELECT day, COUNT(*) AS n FROM news_items WHERE channel = ? AND day >= ? AND light >= 0 GROUP BY day').bind(channel, minDay).all();
      return Object.fromEntries((r.results || []).map((x) => [x.day, x.n]));
    } catch { return {}; }
  };

  try {
    const meta = await getNewsMeta(env, channel);
    const refreshedAt = Number(meta?.refreshed_at || 0);
    const stale = Date.now() - refreshedAt > NEWS_STALE_MS;
    // 「新」= 最近一次刷新进来的
    const since = refreshedAt ? refreshedAt - 5 * 60_000 : 0;

    // 往期：只读
    if (reqDay !== today) {
      const { items } = await readNewsPool(env, channel, reqDay, 0, false);
      return json({ enabled: true, channel, channels, items, picked: true, date: reqDay, day: reqDay, days, total: items.length, counts: await dayCounts() });
    }

    let { items, filled } = await readNewsPool(env, channel, today, since);
    let refreshing = false;
    if (!items.length) {
      // 池子是空的（新部署 / 第一次）：这一次只能现场刷一次（最多等一次），之后都走后台
      await refreshNewsChannel(env, channel, ctx);
      ({ items, filled } = await readNewsPool(env, channel, today, Date.now() - 10 * 60_000));
    } else if (stale) {
      // 先把已有的返回，后台再刷新（用户不用等抓来源和 AI）
      refreshing = true;
      ctx?.waitUntil?.(refreshNewsChannel(env, channel, ctx).catch(() => {}));
    }
    const m2 = items.length ? meta : await getNewsMeta(env, channel);
    if (channel === 'psy') items = [...items, ...psyLocalItems(today)].slice(0, 40);
    const todayCount = items.filter((x) => x.day === today).length;
    return json({
      enabled: true, channel, channels,
      items,
      tip: m2?.tip || '', picked: true,
      date: m2?.date || '', updated: m2?.updated || '',
      day: today, days, total: todayCount,
      newToday: items.filter((x) => x.isNew && x.day === today).length,
      // 今天不够、用前几天补上了：前端可以提示「先看看之前的」
      filled, refreshing,
      error: m2?.error && !items.length ? m2.error : undefined,
      sources: String(m2?.sources || '').split(',').filter(Boolean),
      fetched_at: Number(m2?.refreshed_at || 0) || undefined,
      counts: await dayCounts(),
    });
  } catch (e) {
    console.error('[news] 失败:', e.message);
    return json({ enabled: true, channel, channels, items: channel === 'psy' ? psyLocalItems(today) : [], error: e.message });
  }
}

// ===== 全量重建日记向量（修复 extractDiaryText 只取标题的历史问题后需要跑一次）=====
// POST /api/admin/reindex-all?cursor=<diary_id>&limit=40   Header: X-Admin-Key
// 按 diary_id 分页，每次处理 limit 篇，返回 next_cursor；循环调用直到 done=true
// 一次处理太多会触发 Worker CPU / 子请求上限，40 是保守值
async function handleAdminReindexAll(request, env) {
  const q = new URL(request.url).searchParams;
  const key = request.headers.get("X-Admin-Key") || q.get("key");
  if (!env.ADMIN_KEY) return json({ error: "admin_key_not_configured" }, 503);
  if (key !== env.ADMIN_KEY) return json({ error: "forbidden" }, 403);

  const cursor = q.get("cursor") || "";
  const limit = Math.min(Math.max(parseInt(q.get("limit") || "40"), 1), 80);
  const rows = await env.DB.prepare(
    "SELECT id, user_id, title, blocks FROM diaries WHERE id > ? AND (deleted_at IS NULL OR deleted_at = '') ORDER BY id LIMIT ?"
  ).bind(cursor, limit).all();
  const list = rows.results || [];
  let done = 0, skipped = 0, failed = 0;
  for (const d of list) {
    try {
      const content = extractDiaryText({ title: d.title, blocks: d.blocks });
      if (!content) { skipped++; continue; }
      await upsertEmbedding(env, d.id, d.user_id, content);
      done++;
    } catch (e) { failed++; console.error('[reindex-all] 失败:', d.id, e.message); }
  }
  // 顺带清掉已经没有对应日记的残留向量（只在第一页做一次）
  let orphans = 0;
  if (!cursor) {
    try {
      const r = await env.DB.prepare("DELETE FROM diary_embeddings WHERE diary_id NOT IN (SELECT id FROM diaries)").run();
      orphans = r?.meta?.changes ?? 0;
    } catch (e) { console.error('[reindex-all] 清理残留失败:', e.message); }
  }
  const next = list.length === limit ? list[list.length - 1].id : null;
  return json({ ok: true, processed: list.length, done, skipped, failed, orphans_removed: orphans, next_cursor: next, finished: !next });
}

async function handleReindex(request, env, JWT_SECRET) {
  const user = await authUser(request, jwtSecrets(env));
  if (!user) return json({ error: 'unauthorized' }, 401);
  try {
    const diaries = await env.DB.prepare(
      "SELECT id, title, blocks FROM diaries WHERE user_id = ? AND (deleted_at IS NULL OR deleted_at = '') ORDER BY created_at DESC"
    ).bind(user.uid).all();
    const total = diaries.results.length;
    let done = 0;
    for (const d of diaries.results) {
      try {
        const content = extractDiaryText({ title: d.title, blocks: d.blocks });
        if (content) { await upsertEmbedding(env, d.id, user.uid, content); done++; }
      } catch (e) { console.error('[reindex] 失败:', d.id, e.message); }
    }
    return json({ ok: true, total, done });
  } catch (e) { dblog(env, 'ai', 'REINDEX_FAIL', { msg: e.message }); return json({ error: e.message }, 500); }
}

// ====== 演示账号每日重置 ======
async function resetDemoAccount(env) {
  console.log("[demo] 开始重置演示账号");
  const now = Date.now();

  // 1. 确保 demo 用户存在
  let user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(DEMO_EMAIL).first();
  if (!user) {
    const salt = genSalt();
    const hash = await hashPassword(DEMO_PASSWORD, salt);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, nickname, avatar, created_at, updated_at, last_login_at, onboarding_done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)"
    ).bind(id, DEMO_EMAIL, `${salt}$${hash}`, DEMO_NICKNAME, null, now, now, now).run();
    user = { id };
    console.log("[demo] 创建了新演示用户", id);
  }
  const uid = user.id;

  // 2. 清空该用户所有业务表数据（保留 users 记录）
  const tables = ["diaries", "milestones", "plans", "daily_summaries", "diary_embeddings", "memory", "chat_sessions", "templates", "papers", "feedback"];
  for (const t of tables) {
    try { await env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(uid).run(); }
    catch { console.warn('[demo] 跳过清空表:', t, '(表不存在或无 user_id 列)'); }
  }
  // wiki 相关表也清
  const wikiTables = ["wiki_pages", "wiki_links", "wiki_sources", "wiki_embeddings"];
  for (const t of wikiTables) {
    try { await env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(uid).run(); }
    catch { console.warn('[demo] 跳过清空表:', t, '(表不存在或无 user_id 列)'); }
  }
  try { await env.DB.prepare(`DELETE FROM wiki_categories WHERE kb_id IN (SELECT id FROM wiki_kbs WHERE user_id = ?)`).bind(uid).run(); }
  catch { console.warn('[demo] 跳过清空 wiki_categories'); }
  try { await env.DB.prepare(`DELETE FROM wiki_kbs WHERE user_id = ?`).bind(uid).run(); }
  catch { console.warn('[demo] 跳过清空 wiki_kbs'); }
  console.log("[demo] 清空完成");

  // 3. 灌种子日记（今天 + 过去 5 天）
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const blocks = (kind, content, extra = {}) => ({ id: crypto.randomUUID(), kind, content, ...extra });
  // 种子分散到不同日期，日历看起来真实有人在用
  const daysAgo = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };

  const seeds = [
    // ① 倒计时里程碑（plan 模板）— 今天
    {
      date: todayStr, template_id: "plan", title: "五一回老家倒计时",
      mood_id: "calm", tags: ["旅行", "家人"],
      wallpaper: "/papers/mist-mountain.jpg", show_lines: false,
      blocks: [
        blocks("heading", "⏳ 还有 128 天", { level: 1 }),
        blocks("text", "每年五一都要回一趟老家，今年已经定好票了。准备带娃去看看爷爷奶奶，还有小时候常去的那个后山。小麦🌾帮我记得了，不用自己翻日历。"),
        blocks("heading", "出发前要做的事", { level: 2 }),
        blocks("checkbox", "订高铁票（已完成 ✅）", { checked: true }),
        blocks("checkbox", "给爷爷奶奶买保健品", { checked: false }),
        blocks("checkbox", "收拾娃的衣服和玩具", { checked: false }),
        blocks("checkbox", "请 3 天年假", { checked: true }),
      ],
    },
    // ② 记账（finance 模板）⚠️ category key 必须跟 categories.ts 对齐！— 昨天
    {
      date: daysAgo(1), template_id: "finance", title: "2026 年 10 月消费",
      mood_id: "calm", tags: ["记账", "月度"],
      wallpaper: "/papers/mist-mountain.jpg", show_lines: false,
      blocks: [
        blocks("heading", "本月支出 ¥2,386", { level: 1 }),
        blocks("finance_item", "早午餐",   { direction: "expense", category: "food",      value: 520 }),
        blocks("finance_item", "交通费",   { direction: "expense", category: "transport", value: 180 }),
        blocks("finance_item", "京东买书", { direction: "expense", category: "shopping",  value: 399 }),
        blocks("finance_item", "奶茶续命", { direction: "expense", category: "food",      value: 268 }),
        blocks("finance_item", "房租",     { direction: "expense", category: "home",      value: 1000 }),
        blocks("divider", ""),
        blocks("heading", "本月结余 ¥5,114", { level: 2 }),
        blocks("text", "小麦🌾帮我把这些自动整理好了，之前要自己一条条算。"),
      ],
    },
    // ③ 心情日记（普通 diary）— 前天
    {
      date: daysAgo(2), template_id: "diary", title: "今天阳光很好",
      mood_id: "happy", tags: ["日常", "心情"],
      wallpaper: "/papers/mist-mountain.jpg", show_lines: false,
      blocks: [
        blocks("text", "早上拉开窗帘就被晃了一下。北京的秋天真的是一年里最好的季节，不冷不热，阳光是金色的。"),
        blocks("text", "下午在工位旁边的小树林走了一圈，叶子开始黄了，风一吹就飘下来几片。"),
        blocks("text", "今天心情 ☀️ ☀️ ☀️"),
      ],
    },
    // ④ 读书笔记（reading 模板）— 4 天前
    {
      date: daysAgo(4), template_id: "reading", title: "《蛤蟆先生去看心理医生》",
      mood_id: "calm", tags: ["读书", "心理学"],
      wallpaper: "/papers/sage-journal.jpg", show_lines: false,
      blocks: [
        blocks("book", "蛤蟆先生去看心理医生", { author: "罗伯特·戴博德", totalPages: 208, currentPage: 142 }),
        blocks("heading", "今天读的部分", { level: 2 }),
        blocks("quote", "所谓活得真实，就是真诚地回应当下的需求。", { pageNumber: 128 }),
        blocks("text", "这本书用童话的方式讲心理学，一点都不晦涩。蛤蟆先生其实就是我们每个人——有时候觉得自己不够好，有时候把情绪压着不说。"),
        blocks("text", "最触动的是「你要不要为自己的人生负责」这个问题。"),
      ],
    },
    // ⑤ 感恩日记（gratitude 模板）— 6 天前
    {
      date: daysAgo(6), template_id: "gratitude", title: "感恩三件事",
      mood_id: "calm", tags: ["感恩", "每日"],
      wallpaper: "/papers/vintage-rose.jpg", show_lines: false,
      blocks: [
        blocks("heading", "1. 今天同事帮我挡了一个坑", { level: 2 }),
        blocks("text", "本来要上线的功能，他想起了之前踩过的一个坑，及时拦住了。这种有人提醒的感觉真好。"),
        blocks("heading", "2. 晚上吃到了妈妈做的红烧肉", { level: 2 }),
        blocks("text", "回家就闻到香味，肥而不腻入口即化。世界上最好吃的红烧肉永远是妈妈做的。"),
        blocks("heading", "3. 睡前看了 30 页书", { level: 2 }),
        blocks("text", "放下手机坐下来读了一会儿，脑子安静下来的感觉很好。以后要坚持。"),
      ],
    },
  ];

  // 全部灌进去
  for (const s of seeds) {
    const id = crypto.randomUUID();
    const blocksJson = JSON.stringify(s.blocks);
    try {
      await env.DB.prepare(
        `INSERT INTO diaries (id, user_id, date, template_id, title, mood_id, tags, weather, blocks, wallpaper, show_lines, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
      ).bind(id, uid, s.date, s.template_id, s.title, s.mood_id, JSON.stringify(s.tags), blocksJson, s.wallpaper || null, s.show_lines ? 1 : 0, now, now).run();
    } catch (e) {
      console.error("[demo] 种子日记插入失败:", s.title, e.message);
    }
  }
  console.log("[demo] 种子日记灌入完成，共", seeds.length, "条");

  // 4. 灌种子知识库
  await seedDemoWiki(env, uid, now);

  console.log("[demo] ✅ 重置完成");
}

// ====== 演示账号 Wiki 种子 ======
async function seedDemoWiki(env, uid, now) {
  try {
    const insertKb = async (title, slug, description, icon) => {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO wiki_kbs (id, user_id, title, slug, description, icon, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)"
      ).bind(id, uid, title, slug, description, icon, now, now).run();
      return id;
    };

    const insertCat = async (kbId, name, slug, sort, hints, fmt) => {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO wiki_categories (id, kb_id, user_id, name, slug, sort_order, extract_hints, page_format, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).bind(id, kbId, uid, name, slug, sort, hints, fmt, now, now).run();
      return id;
    };

    const insertPage = async (kbId, catId, title, content, summary) => {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO wiki_pages (id, kb_id, user_id, category_id, title, content, summary, is_system, created_at, updated_at) VALUES (?,?,?,?,?,?,?,0,?,?)"
      ).bind(id, kbId, uid, catId, title, content, summary, now, now).run();
      return { id, title };
    };

    const insertLink = async (kbId, fromId, toTitle) => {
      try {
        const rows = await env.DB.prepare("SELECT id FROM wiki_pages WHERE kb_id=? AND title=? AND user_id=?").bind(kbId, toTitle, uid).all();
        const toId = rows.results[0]?.id;
        if (!toId) return;
        const linkId = crypto.randomUUID();
        await env.DB.prepare(
          "INSERT OR IGNORE INTO wiki_links (id, kb_id, user_id, from_page_id, to_page_id, from_title, to_title, created_at) VALUES (?,?,?,?,?,?,?,?)"
        ).bind(linkId, kbId, uid, fromId, toId, '', toTitle, now).run();
      } catch {}
    };

    // ========== KB 1: 三国历史 ==========
    const kb1Id = await insertKb("📚 三国历史", "sanguo", "《三国演义》人物、事件、地点整理", "📚");
    const catPeople = await insertCat(kb1Id, "人物", "renwu", 0,
      "提取姓名、别名、字号、官职、势力、关键事件、性格特征、与其他人物关系",
      "# {{title}}\n\n## 基本信息\n- 姓名：\n- 字号：\n- 官职：\n- 势力：\n\n## 关键事件\n\n## 性格特征\n\n## 相关人物\n");
    const catEvent = await insertCat(kb1Id, "事件", "shijian", 1,
      "提取事件名称、时间、地点、参与人物、起因经过结果、历史意义",
      "# {{title}}\n\n## 时间 & 地点\n\n## 参与人物\n\n## 经过\n\n## 历史意义\n");
    const catPlace = await insertCat(kb1Id, "地点", "didian", 2,
      "提取地点名称、位置、发生过的事件、相关人物、战略意义",
      "# {{title}}\n\n## 位置\n\n## 相关事件\n\n## 相关人物\n\n## 战略意义\n");

    const pages1 = [];
    // 人物页
    pages1.push(await insertPage(kb1Id, catPeople, "刘备",
`# 刘备

## 基本信息
- 姓名：刘备
- 字号：玄德
- 官职：汉中王、昭烈帝
- 势力：蜀汉

## 关键事件
- 桃园结义
- 三顾茅庐
- 赤壁之战
- 夷陵之战

## 性格特征
仁义宽厚，知人善任，百折不挠。

## 相关人物
- [[关羽]] — 二弟
- [[张飞]] — 三弟
- [[诸葛亮]] — 军师`,
"蜀汉开国皇帝，仁义之君"));

    pages1.push(await insertPage(kb1Id, catPeople, "关羽",
`# 关羽

## 基本信息
- 姓名：关羽
- 字号：云长
- 官职：汉寿亭侯
- 势力：蜀汉

## 关键事件
- 桃园结义
- 温酒斩华雄
- 过五关斩六将
- 水淹七军
- 败走麦城

## 性格特征
傲上而不侮下，重义气，智勇双全。

## 相关人物
- [[刘备]] — 大哥
- [[张飞]] — 三弟
- [[曹操]] — 威震华夏后被孙权偷袭`,
"武圣，忠义千秋"));

    pages1.push(await insertPage(kb1Id, catPeople, "诸葛亮",
`# 诸葛亮

## 基本信息
- 姓名：诸葛亮
- 字号：孔明
- 官职：丞相、武乡侯
- 势力：蜀汉

## 关键事件
- 三顾茅庐
- 隆中对
- 赤壁之战
- 七擒孟获
- 六出祁山
- 秋风五丈原

## 性格特征
鞠躬尽瘁，死而后已，智谋超群。

## 相关人物
- [[刘备]] — 主公
- [[关羽]] — 五虎上将
- [[司马懿]] — 对手`,
"蜀汉丞相，智慧化身"));

    pages1.push(await insertPage(kb1Id, catPeople, "曹操",
`# 曹操

## 基本信息
- 姓名：曹操
- 字号：孟德
- 官职：魏王、丞相
- 势力：曹魏

## 关键事件
- 挟天子以令诸侯
- 官渡之战
- 赤壁之战
- 杀华佗

## 性格特征
雄才大略，多疑奸诈，诗人气质。

## 相关人物
- [[关羽]] — 曾俘获后义释
- [[诸葛亮]] — 主要对手`,
"魏武帝，一代枭雄"));

    // 事件页
    pages1.push(await insertPage(kb1Id, catEvent, "赤壁之战",
`# 赤壁之战

## 时间 & 地点
- 时间：公元 208 年
- 地点：赤壁（今湖北赤壁市）

## 参与人物
- 曹魏：曹操
- 孙刘联军：周瑜、鲁肃、诸葛亮、刘备、关羽

## 经过
曹操统一北方后南下，企图一举统一全国。孙权与刘备联合抗曹，周瑜用苦肉计、连环计，诸葛亮借东风，火烧赤壁，曹军大败。

## 历史意义
- 奠定三国鼎立格局
- 以少胜多的经典战役`,
"三国鼎立的关键战役"));

    pages1.push(await insertPage(kb1Id, catEvent, "三顾茅庐",
`# 三顾茅庐

## 时间 & 地点
- 时间：公元 207 年
- 地点：隆中（今湖北襄阳）

## 参与人物
- [[刘备]]、关羽、张飞
- [[诸葛亮]]

## 经过
刘备两次拜访诸葛亮未果，第三次终于相见。诸葛亮为刘备分析天下大势，提出"隆中对"战略。

## 历史意义
- 刘备从此有了战略规划
- 诸葛亮出山辅佐刘备`,
"刘备请诸葛亮出山的典故"));

    // 地点页
    pages1.push(await insertPage(kb1Id, catPlace, "隆中",
`# 隆中

## 位置
今湖北省襄阳市西

## 相关事件
- [[三顾茅庐]]

## 相关人物
- [[诸葛亮]] — 隐居地
- [[刘备]] — 三顾之地

## 战略意义
诸葛亮在此分析天下大势，提出"隆中对"，为蜀汉立国奠定战略基础。`,
"诸葛亮隐居地，三顾茅庐发生地"));

    // 双向链接
    for (const p of pages1) {
      const matches = (p.content.match(/\[\[(.+?)\]\]/g) || []).map(m => m.slice(2, -2));
      for (const t of matches) {
        await insertLink(kb1Id, p.id, t);
      }
    }

    // ========== KB 2: 我的书单 ==========
    const kb2Id = await insertKb("📖 我的书单", "booklist", "正在读、想读、读完的书 + 笔记", "📖");
    const catReading = await insertCat(kb2Id, "正在读", "reading", 0,
      "提取书名、作者、进度、金句、感悟",
      "# {{title}}\n\n## 书籍信息\n- 作者：\n- 进度：\n\n## 金句\n\n## 感悟\n");
    const catFinished = await insertCat(kb2Id, "读完", "finished", 1,
      "提取书名、作者、读完日期、总体评分、推荐语",
      "# {{title}}\n\n## 书籍信息\n- 作者：\n- 读完日期：\n- 评分：/5\n\n## 推荐语\n");
    const catWishlist = await insertCat(kb2Id, "想读", "wishlist", 2,
      "提取书名、作者、想读理由、来源",
      "# {{title}}\n\n## 书籍信息\n- 作者：\n\n## 想读理由\n\n## 来源\n");

    const pages2 = [];
    pages2.push(await insertPage(kb2Id, catReading, "蛤蟆先生去看心理医生",
`# 蛤蟆先生去看心理医生

## 书籍信息
- 作者：罗伯特·戴博德
- 进度：142 / 208

## 金句
> 所谓活得真实，就是真诚地回应当下的需求。

## 感悟
用童话讲心理学，一点都不晦涩。蛤蟆先生其实就是我们每个人——有时候觉得自己不够好，有时候把情绪压着不说。`,
"正在读 · 心理咨询入门"));

    pages2.push(await insertPage(kb2Id, catReading, "人类简史",
`# 人类简史

## 书籍信息
- 作者：尤瓦尔·赫拉利
- 进度：60%

## 金句
> 虚构的故事让大批互不相识的陌生人，能够为了共同的目标而合作。

## 感悟
从认知革命到科学革命，把人类历史重新讲了一遍。"虚构故事"这个概念特别有意思——国家、公司、货币都是人类共同想象的产物。`,
"正在读 · 宏大的人类故事"));

    pages2.push(await insertPage(kb2Id, catFinished, "活着",
`# 活着

## 书籍信息
- 作者：余华
- 读完日期：2026-09-15
- 评分：5/5

## 推荐语
一个人一生的苦难，写法却平静如水。福贵身边的人一个个走了，最后只剩他和一头老牛。读完沉默了很久。`,
"读完 · 余华代表作"));

    pages2.push(await insertPage(kb2Id, catFinished, "三体",
`# 三体

## 书籍信息
- 作者：刘慈欣
- 读完日期：2026-08-20
- 评分：5/5

## 推荐语
中国科幻的天花板。黑暗森林法则、降维打击、光速飞船——每一个概念都让人头皮发麻。读完立刻去搜了第二部。`,
"读完 · 中国科幻里程碑"));

    pages2.push(await insertPage(kb2Id, catWishlist, "置身事内",
`# 置身事内

## 书籍信息
- 作者：兰小欢

## 想读理由
讲中国经济运行的底层逻辑。朋友说读完对很多社会现象会有不一样的理解。

## 来源
推特上很多人推荐`,
"想读 · 中国经济"));

    console.log("[demo] 种子 Wiki 灌入完成，KBs=2, pages=", pages1.length + pages2.length);
  } catch (e) {
    console.error("[demo] Wiki 种子灌入失败:", e.message);
  }
}
