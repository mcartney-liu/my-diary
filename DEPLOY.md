# MyDiary — 部署 & 运维手册

> 📍 **最高准则。所有部署操作必须照此执行。**

---

## ⚡ 3 秒速查

```
测试（先验证、无风险）：  https://mydiary-web-dev.pages.dev
生产（真实用户在用）：   https://app.callmydiary.online

改前端 → 本地测 → Pages 手动 deploy 到 mydiary-web-dev → 你说 OK → 手动 deploy 到 mydiary-web
改后端 → wrangler deploy --env dev → tunnel 测 → 你说 OK → wrangler deploy --env=""（prod）
改 D1  → dev D1 跑 SQL → 测 → prod D1 跑 SQL

⚠️ Pages 项目**未绑 Git**（Git Provider = No），push main **不会自动上线**。
   Web 前端必须手动 npm run build + wrangler pages functions build + wrangler pages deploy。
   详细步骤见下方「⚠️ Pages Functions 手动部署」章节。

每次改完必须：git add -A && git commit && git push
```

---

## 🗺️ 架构全景

```
用户浏览器
    │
    ├─ 访问 app.callmydiary.online (生产)
    │   ├── 静态资源 (HTML/CSS/JS/字体)
    │   └── Pages Functions (/api/*) ──► mydiary-api.mcartneyliu.workers.dev
    │                                    + D1: mydiary (真实用户数据)
    │
    ├─ 访问 mydiary-web-dev.pages.dev (测试)
    │   ├── 静态资源
    │   └── Pages Functions (/api/*) ──► mydiary-api-dev.mcartneyliu.workers.dev
    │                                    + D1: mydiary-db-dev (干净测试库)
    │
    └─ 本地 localhost:5173 (npm run dev)
        ├── 静态资源 (Vite HMR)
        └── Vite proxy (/api/*) ──► mydiary-api-dev.mcartneyliu.workers.dev
                                     + D1: mydiary-db-dev
```

### 🧠 Pages Functions 智能路由

`functions/api/[[path]].js` 里有一段根据 host 自动选后端的逻辑：

```js
const isDev = request.headers.get('host')?.includes('-dev.pages.dev');
const workerHost = isDev
  ? 'mydiary-api-dev.mcartneyliu.workers.dev'   // dev Pages → dev Worker
  : 'mydiary-api.mcartneyliu.workers.dev';      // prod Pages → prod Worker
```

**所以前端部署到哪个 Pages 项目，它自己就会连对应的 Worker。前端代码里写的是相对路径 `/api/*`，不用改！**

---

## 🌐 地址速查

| 类型 | 测试环境 | 生产环境 | 备注 |
|------|---------|---------|------|
| **官网（落地页）** | — | **https://callmydiary.online** | 独立 Pages 项目 mydiary-site |
| **前端 Pages** | **https://mydiary-web-dev.pages.dev** | **https://app.callmydiary.online** | 注册/登录/主应用（自定义域名，推荐给用户） |
| ↑ 同一个项目 | — | https://mydiary-web.pages.dev | Cloudflare 自动分配的 pages.dev 地址，和上面是同一个 mydiary-web 项目，两个都能访问 |
| **后端 Worker** | https://mydiary-api-dev.mcartneyliu.workers.dev | https://mydiary-api.mcartneyliu.workers.dev | 前端不直连，走 Pages Functions 同域代理 |
| **D1 数据库** | `mydiary-db-dev` | `mydiary-db` | 完全隔离 |
| GitHub | https://github.com/mcartney-liu/my-diary | 同左 | |
| Cloudflare Dashboard | https://dash.cloudflare.com | 同左 | |

---

## 📁 项目结构

```
mydiary-web/
│
├── src/                          # 前端源码 (React + Vite + TypeScript)
│   ├── main.tsx                  # 入口（字体恢复 + iOS Safari 重绘 hack）
│   ├── App.tsx
│   ├── api.ts                    # API 客户端（全部相对路径 /api/*）
│   ├── AuthContext.tsx
│   ├── index.css                 # ⭐ Tailwind + 全局字体 + iOS hack
│   ├── components/
│   │   ├── ProfilePage.tsx       # 设置、字体切换、反馈、模板库
│   │   ├── EditorPage.tsx        # 编辑器
│   │   ├── TextBlock.tsx        # 文本块
│   │   └── ...
│   └── ...
│
├── public/
│   ├── fonts/                    # MaShanZheng.ttf + Kalam.ttf（本地字体，不走 Google Fonts）
│   ├── papers/                   # 信纸背景图片
│   ├── _redirects                # SPA fallback: /* /index.html 200
│   ├── favicon.svg
│   └── icons.svg
│
├── functions/
│   └── api/
│       └── [[path]].js           # ⭐ Pages Functions: 按 host 智能代理到 dev/prod Worker
│
├── workers/                      # 后端 Worker (JavaScript) — ⭐ 当前在用的
│   ├── src/
│   │   ├── index.js              # Worker 主路由
│   │   └── auth.js               # PBKDF2 + JWT
│   ├── migrations/
│   │   └── 0001 ~ 0027_*.sql           # D1 迁移；0001~0009 真执行、0010~0026 标记、0027 起真执行（详见 4.2 节）
│   └── wrangler.toml             # ⭐ prod (默认) + [env.dev] 双环境
│
├── worker/                       # 后端 Worker (TypeScript + AI) — 开发中/并行
│   ├── src/index.ts
│   └── wrangler.jsonc
│
├── vite.config.ts                # Vite 配置（dev proxy → dev Worker）
├── tailwind.config.js            # Tailwind（含自定义 font-family）
├── package.json
└── DEPLOY.md                     # 你正在看的这个文件
```

---

## 🚀 部署场景

### 场景 1：只改了前端（90% 的情况）

**改了 src/、public/、functions/ — 没碰 workers/src/**

```bash
# 1. 本地跑
npm run dev
# → 打开 localhost:5173 自己看 + iPhone 连 tunnel

# 2. 测 OK（你说 OK）→ 先推测试环境
npm run build
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web-dev && cd ..

# 3. 你在 dev 环境再确认一遍（iPhone 浏览器开 https://mydiary-web-dev.pages.dev）

# 4. 没问题 → 推生产
npm run build
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web && cd ..

# 5. commit + push
git add -A && git commit -m "feat: xxx" && git push
```

**生产前端推送后立刻生效，无需等待构建。**

> ⚠️ **Pages 未绑 Git，push main ≠ 上线**。必须手动执行上面的三步（build → functions build → pages deploy）。
> 详细踩坑记录见下方「⚠️ Pages Functions 手动部署」章节。

---

### 场景 2：只改了后端 Worker

**改了 workers/src/index.js 或 workers/src/auth.js**

```bash
cd workers

# 1. 先推 dev Worker（不影响生产！）
wrangler deploy --env dev

# 2. 前端 dev 环境（localhost 或 mydiary-web-dev.pages.dev）自动连 dev Worker
#    直接测就行

# 3. 测 OK → 推生产 Worker
wrangler deploy --env=""           # prod Worker（空 env = 顶层配置，消除 warning）

# 4. commit + push
cd ..
git add -A && git commit -m "feat(worker): xxx" && git push
```

---

### 场景 3：前后端都改了

```bash
# 1. 先推 dev Worker（让前端 dev 环境有新接口可以调）
cd workers && wrangler deploy --env dev && cd ..

# 2. 推 dev 前端 + 整体测
npm run build
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web-dev && cd ..
# → 你在 mydiary-web-dev.pages.dev 测

# 3. 测 OK → 生产 Worker + 生产前端
cd workers && wrangler deploy --env="" && cd ..
npm run build
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web && cd ..

# 4. commit + push
git add -A && git commit -m "feat: xxx (frontend + worker)" && git push
```

---

### 场景 4：改了 D1 表结构（SQL migration）

```bash
cd workers

# 0. 先备份 prod D1（⚠️ DDL 不可逆！）
wrangler d1 export mydiary-db --remote --output backup-$(Get-Date -Format 'yyyy-MM-dd').sql
#    → 备份只放本地临时目录，绝对不许 commit（.gitignore 已排除 workers/backup-*.sql）

# 1. 改 dev D1（随便玩，坏了就删）
wrangler d1 execute mydiary-db-dev --remote --file migrations/xxxx.sql

# 2. dev Worker 部署 + 测试
wrangler deploy --env dev

# 3. 测 OK → 改 prod D1（⚠️ 不可逆！先确认 SQL 正确！）
wrangler d1 execute mydiary-db --remote --file migrations/xxxx.sql

# 4. prod Worker 部署
wrangler deploy --env=""

# 5. commit + push（SQL 文件也要入库）
cd ..
git add -A && git commit -m "feat(d1): add xxx table" && git push
```

### 4.1 ⚠️ Prod / Dev D1 结构漂移排查（v0.5.2 新增，踩过 4 次坑）

**背景**：prod D1 跑的 migration 比 dev 少（历史原因：之前没严格走 migration 流程），导致 dev 正常、prod 各种 `no such column` / `NOT NULL constraint failed`。

**踩过的坑**：

| 现象 | 根因 | 怎么发现的 |
|---|---|---|
| 创建官方 KB → 500 `no such column: description` | prod wiki_knowledge_bases 缺 description 列 | 用户报告后查 PRAGMA |
| 添加资料 → 500 `NOT NULL: wiki_sources.kb_id` | prod wiki_sources.kb_id 是 NOT NULL，dev 已改可空（支持全局资料不打标签） | 用户报告后查 PRAGMA |
| 美食菜谱库只有 1 个分类 | prod wiki_templates 只有 12 个官方模板，dev 有 40 个；seed 时 recipe/ingredient 模板缺失被跳过 | 用户报告后对比 builtin_key 数量 |

**铁律：每次发布前先跑 prod/dev D1 schema 对比**

```powershell
# === 一键对比所有 wiki_ 表的列 ===
$tables = @("wiki_knowledge_bases","wiki_categories","wiki_pages","wiki_sources","wiki_links","wiki_templates","wiki_debug_log")
foreach ($t in $tables) {
  Write-Output "=== TABLE: $t ==="
  Write-Output "--- PROD ---"
  $p = npx wrangler d1 execute mydiary-db --remote --command "PRAGMA table_info($t);" 2>$null | Select-String '"name":' | ForEach-Object { ($_.Line -replace '.*"name": "', '') -replace '",.*', '' }
  Write-Output $p
  Write-Output "--- DEV ---"
  $d = npx wrangler d1 execute mydiary-db-dev --remote --command "PRAGMA table_info($t);" 2>$null | Select-String '"name":' | ForEach-Object { ($_.Line -replace '.*"name": "', '') -replace '",.*', '' }
  Write-Output $d
  # 也对比 notnull（prod 可能还是 NOT NULL 但 dev 已改可空）
  Write-Output "--- PROD notnull ---"
  $pnn = npx wrangler d1 execute mydiary-db --remote --command "PRAGMA table_info($t);" 2>$null | Select-String '"notnull":' | ForEach-Object { ($_.Line -replace '.*"notnull": ', '') -replace ',.*', '' }
  Write-Output $pnn
  Write-Output "--- DEV notnull ---"
  $dnn = npx wrangler d1 execute mydiary-db-dev --remote --command "PRAGMA table_info($t);" 2>$null | Select-String '"notnull":' | ForEach-Object { ($_.Line -replace '.*"notnull": ', '') -replace ',.*', '' }
  Write-Output $dnn
}

# === 对比官方模板数量 ===
Write-Output "=== 官方模板数量 ==="
$prodTpls = npx wrangler d1 execute mydiary-db --remote --command "SELECT builtin_key FROM wiki_templates WHERE user_id='system' AND kb_id IS NULL;" 2>$null | Select-String '"string"'
$devTpls = npx wrangler d1 execute mydiary-db-dev --remote --command "SELECT builtin_key FROM wiki_templates WHERE user_id='system' AND kb_id IS NULL;" 2>$null | Select-String '"string"'
Write-Output "prod: $($prodTpls.Count)  dev: $($devTpls.Count)"

# === 对比官方 KB 分类 ===
Write-Output "=== 各 KB 分类数量 ==="
foreach ($env in @("mydiary-db-dev","mydiary-db")) {
  Write-Output "--- $env ---"
  npx wrangler d1 execute $env --remote --command "SELECT k.title, COUNT(c.id) as cnt FROM wiki_knowledge_bases k LEFT JOIN wiki_categories c ON c.kb_id=k.id WHERE k.is_official=1 GROUP BY k.id ORDER BY k.title;" 2>$null | Select-String '"title"|"cnt"' | ForEach-Object { $_.Line.Trim() }
}
```

**发现差异后怎么修**

| 差异类型 | 修法 |
|---|---|
| prod 缺列 | `ALTER TABLE xxx ADD COLUMN yyy TEXT DEFAULT '';`（SQLite 只支持加列） |
| prod 列还是 NOT NULL，dev 已改可空 | SQLite 不能 ALTER NOT NULL → **重建表**：`CREATE TABLE xxx_new (...可空...); INSERT INTO xxx_new SELECT * FROM xxx; DROP TABLE xxx; ALTER TABLE xxx_new RENAME TO xxx;`（⚠️ 先 SELECT COUNT(*) 确认数据量小！） |
| prod 缺官方模板 | 从 dev 导出 → INSERT OR IGNORE 到 prod（用 Node 脚本转 JSON → SQL） |
| prod KB 分类少 | 先确认模板已补齐（上一步），再手动 INSERT 缺的 category（extract_hints + page_format 从 wiki_templates 子查询取） |

**已修复的漂移记录（供参考）**

| 日期 | 差异 | 修复 SQL |
|---|---|---|
| 2026-09-29 | prod wiki_knowledge_bases 缺 description 列 | `ALTER TABLE wiki_knowledge_bases ADD COLUMN description TEXT DEFAULT '';` |
| 2026-09-29 | prod wiki_templates 缺 category 列 | `ALTER TABLE wiki_templates ADD COLUMN category TEXT DEFAULT '通用';` |
| 2026-09-29 | prod wiki_sources.kb_id NOT NULL（dev 已改可空） | 重建 wiki_sources 表，kb_id 改为 TEXT 无约束；2 条数据无损保留 |
| 2026-09-29 | prod wiki_templates 只有 12 个官方模板（dev 40 个） | Node 脚本从 dev 导出 40 条 → INSERT OR IGNORE 到 prod |
| 2026-09-29 | prod 美食菜谱库缺菜谱+食材分类（模板之前缺失被跳过） | 手动 INSERT 2 条 wiki_categories，extract_hints/page_format 从 wiki_templates 子查询取 |

---

### 4.2 迁移链现状（2026-11-10 修订，第三轮整改后）

**迁移链分两段**：

| 段 | 编号 | 实际执行方式 | d1_migrations 记录 | 结构影响 |
|---|---|---|---|---|
| **真执行** | 0001 ~ 0009 | 首次建库时 migrations apply 真正跑了 SQL | ✅ 有 9 条 | 建了 users/diaries/templates/feedback 等核心表 |
| **标记** | 0010 ~ 0026 | 没跑 migrations apply——0011 会 DROP 六张 wiki 表（数据丢失风险），所以手动 INSERT 进 d1_migrations 表做标记 | ✅ 有 17 条（0010~0023 + 0026） | 结构是手工建的，来源不可考（代码里搜 CREATE TABLE / ALTER TABLE 全仓 0 命中，git 历史里也没有）。因此迁移链复现不出生产结构，今后一律走新编号迁移，不再手工改库 |
| **真执行（新）** | 0027 ~ | 用新编号，migrations apply 真跑 | ✅ 0027 已进 | user_memory 表正式纳入迁移链 |

**关键约束**：

1. **不要用 `d1_migrations` 判断结构是否存在**——0010~0026 只是标记，它们的 SQL 没真跑。**必须用 `PRAGMA table_info` / `sqlite_master` 直接查表/列**。
2. **之后所有结构变更一律走新编号迁移**——不再手工改库、不再手动标记。
3. **`0026_missing_schema.sql` 仅限空库**——已在文件顶部声明。存量库用 `workers/scripts/patch-columns.ps1` 补列（默认 dry-run，加 `-Execute` 才执行，`-Env dev` 切 dev）。

---

### 4.3 已知结构漂移（2026-11-10 第六轮整改）

迁移链是**设计稿**，prod/dev 是各自独立手工建的**运行时结构**。三者互不相同。
判断任何环境的真实结构，**只能查 PRAGMA**，不要相信 migration 文件。

#### 典型案例：user_memory 表

| 项目 | 迁移版（0027） | prod 实际 | dev 实际 |
|---|---|---|---|
| 外键 | `REFERENCES users(id) ON DELETE CASCADE` | ❌ 没有 | ❌ 没有 |
| confidence DEFAULT | **0.7** | **0.5** | **0.5** |
| created_at DEFAULT | `DEFAULT CURRENT_TIMESTAMP` | ❌ 没有 | `DEFAULT (datetime('now','localtime'))` |
| updated_at DEFAULT | `DEFAULT CURRENT_TIMESTAMP` | ❌ 没有 | `DEFAULT (datetime('now','localtime'))` |
| CHECK(type) | ❌ 没有 | ❌ 没有 | `CHECK(type IN (...))` |
| CHECK(status) | ❌ 没有 | ❌ 没有 | `CHECK(status IN (...))` |
| UNIQUE(user_id, content) | ✅ CREATE TABLE 内定义 | ❌ 没有（第六轮手工建唯一索引补上） | ✅ CREATE TABLE 内定义 |

**后果**：prod 缺 UNIQUE 约束 → 代码用的 `INSERT ... ON CONFLICT(user_id, content) DO UPDATE`（UPSERT）**静默失败**，每一次记忆写入都报错，但外层 `.catch(() => {})` 吞了。生产上所有用户的记忆提取和手动新增一直是死的，直到第六轮修复。

#### wiki_knowledge_bases 表漂移

| 项目 | 迁移版（0011） | prod/dev 实际 |
|---|---|---|
| 列数 | 5 列 | 8 列 |
| slug / is_official / description | ❌ 没有 | ✅ 手工 ALTER TABLE 加的 |

#### 判断真实结构的唯一方法

```bash
# 看某张表的列定义（含类型、DEFAULT、NOT NULL）
wrangler d1 execute <db> --remote --command "PRAGMA table_info(<table>)"

# 看某张表的完整 DDL（含 UNIQUE / CHECK / 外键）
wrangler d1 execute <db> --remote --command "SELECT sql FROM sqlite_master WHERE name='<table>'"

# 看唯一索引（SQLite UPSERT 认这个）
wrangler d1 execute <db> --remote --command "PRAGMA index_list(<table>)"
```

#### profiles.streak_start 死列

`profiles.streak_start` 现存但**代码零引用**（连续打卡无起始日逻辑），排查相关问题时勿据此推断。删除需走 DDL 迁移，当前迁移链已有三套漂移，暂不动。

### 4.4 无前端 UI 的运维接口

以下接口仅运维使用，Web / App 前端均不发起调用：

| 路由 | 用途 | 备注 |
|---|---|---|
| `GET  /api/admin/feedbacks` | 查看所有用户反馈 | **无 UI**，需 ADMIN_KEY |
| `POST /api/ai/reindex` | 触发知识库重新 Embedding | **无 UI**，需 ADMIN_KEY |
| `POST /api/demo/reset` | 重置演示账号数据 | **无 UI**，需 DEMO_RESET_SECRET |
| `GET  /api/wiki/debug-log` | 查看 Wiki 调试日志 | **无 UI**，需 ADMIN_KEY |
| `*    /api/wiki/kbs/:kb_id/templates` | 按 KB 操作模板 | 与 `/api/wiki/templates` **两套路由同一能力**，前端只走后者；本接口保留给 MCP / 外部调用方 |

> 不要删除这些路由——`kb-open-ecosystem-mcp.md` 里写的外部调用方会直接 404。

---

## 🔑 wrangler.toml 详解

文件：`workers/wrangler.toml`

```toml
name = "mydiary-api"                    # ← 生产 Worker 名（默认）
main = "src/index.js"

[[d1_databases]]
binding = "DB"
database_name = "mydiary-db"
database_id = "ed7e7954-5f55-439c-a76a-228f1124512b"

[env.dev]                               # ← 测试环境
name = "mydiary-api-dev"

[[env.dev.d1_databases]]
binding = "DB"
database_name = "mydiary-db-dev"
database_id = "fb45cce8-c051-4f20-a560-ea2dc3cadb26"
```

| 命令 | 用的配置 | 部署到 |
|------|---------|--------|
| `wrangler deploy` | 顶层（无 env） | `mydiary-api` + `mydiary-db` |
| `wrangler deploy --env dev` | `[env.dev]` 块 | `mydiary-api-dev` + `mydiary-db-dev` |

---

## 🛠️ 常用命令速查

```powershell
# === 前端（⚠️ Pages 未绑 Git，必须手动三步）===
# 生产前端（读 .env.production，VITE_TURNSTILE_SITE_KEY=0x4AAAAAAGqHQ4G8xWuxRIUL）
npm run build
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web && cd ..

# 测试前端（必须 --mode development，读 .env，VITE_TURNSTILE_SITE_KEY=1x00000000000000000000AA）
# 错误用 npm run build 会把 Prod 的 0x4AAAA sitekey 打进去，pages.dev 不在 Turnstile 白名单 → 验证框静默不渲染！
npm run build:dev
cd workers && npx wrangler pages functions build ../functions --outdir ../dist/_worker && cd ..
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force
cd workers && npx wrangler pages deploy ../dist --project-name mydiary-web-dev && cd ..

# === 后端 workers/ ===
cd workers
wrangler deploy --env dev                               # 推 dev Worker
wrangler deploy --env=""                                  # 推 prod Worker（空 env = 顶层配置）
cd ..

# === D1 ===
wrangler d1 list                                        # 看所有 D1 数据库
wrangler d1 execute mydiary-db-dev --remote --file=xxx.sql   # dev D1 跑 SQL
wrangler d1 execute mydiary-db --remote --file=xxx.sql      # prod D1 跑 SQL
wrangler d1 execute mydiary-db-dev --remote --command="SELECT * FROM users"  # 直接跑一行 SQL

# === Worker Secrets（prod）===
wrangler secret put JWT_SECRET          # 缺失：所有登录态失效，全站 401
wrangler secret put RESEND_API_KEY      # 缺失：注册验证码发不出
wrangler secret put DEMO_RESET_SECRET   # 缺失：demo reset 503
wrangler secret put ADMIN_KEY           # 缺失：debug-log 与后台反馈 503
wrangler secret put DEEPSEEK_API_KEY    # 缺失：AI 对话全线不可用
wrangler secret put AGNES_API_KEY       # 缺失：绘图/图片模型不可用
wrangler secret put FROM_EMAIL          # 缺失：回落默认 noreply@callmydiary.online（RESEND 未验证域名时发信失败）

# === Worker Secrets（dev）===
wrangler secret put JWT_SECRET --env dev
wrangler secret put RESEND_API_KEY --env dev
wrangler secret put DEMO_RESET_SECRET --env dev
wrangler secret put ADMIN_KEY --env dev
wrangler secret put DEEPSEEK_API_KEY --env dev
wrangler secret put AGNES_API_KEY --env dev
wrangler secret put FROM_EMAIL --env dev

# === Worker Secrets（可选，默认行为已够用）===
# MEMORY_ENABLED：默认「开」。只有想关掉记忆自动提取时才设 'false'：
#   wrangler secret put MEMORY_ENABLED --env=""      # 输入 false
#   wrangler secret put MEMORY_ENABLED --env dev    # 输入 false

# === Git ===
git status
git add -A && git commit -m "xxx"
git push origin main
git log --oneline -5

# === 本地开发 ===
npm run dev                                             # localhost:5173 (Vite)
```

---

## ⚠️ 红色警报：绝对不能做的事

| ❌ 禁止 | ✅ 正确做法 |
|---------|-----------|
| 改完 Worker 直接 `wrangler deploy` | 先 `wrangler deploy --env dev` 测 |
| 改完前端直接推生产 | 先推 dev Pages → 你在 dev 环境确认 |
| 手动操作 prod D1 改数据 | 要改先改 dev D1，SQL 验证正确再跑 prod |
| dev 数据和 prod 混用 | 两套 D1 完全隔离，数据不会串 |
| 忘记 commit + push | 每次改完都 `git add -A && git commit && git push` |
| 在 Cloudflare Dashboard 里手动改配置 | 所有改动走代码 + wrangler，保证可回滚 |
| **修改已发布的旧版本 changelog** | **旧版本内容永远不动，只在顶部新增当前版本** |
| **用 PowerShell `Set-Content` 写 JSON/TS 文件** | **会加 UTF-8 BOM，PostCSS/Node 读炸。用 `[System.IO.File]::WriteAllText($path, $c, (New-Object Text.UTF8Encoding $false))`** |
| **把 `wrangler d1 export` 产物放进仓库** | **备份含真实用户数据。只放本地临时目录（如 `workers/backup-*.sql` 已被 .gitignore 排除），绝对不许 commit** |

### 📝 Changelog 维护铁律（v0.2.1 踩过的坑）

**规则：已发布的版本记录 = 历史档案，永远只读。**

```
✅ 正确：每次发版只在最顶部新增一个版本块，旧版本原样保留
❌ 错误：把 v0.2.0 的详细内容压成灰字摘要、删掉条目、改写措辞

为什么？
- 用户点「关于 → 更新记录」是来看看历史版本都改了啥
- 已经对外展示过的旧版本突然变了 → 信息不可信
- 如果想精简旧版本视觉层级 → 用 CSS（字号、颜色），不是改内容
```

**两个地方要同步更新（必须一致）：**

| 位置 | 文件 | 说明 |
|------|------|------|
| App 内弹窗 | `src/components/ProfilePage.tsx` | 用户点「关于 → 版本」弹出的 changelog |
| Git 仓库 | `CHANGELOG.md` | 根目录的版本记录文件 |

**版本号三处对齐（必须一起改，漏了界面就显示旧号）：**

| 位置 | 文件 | 说明 |
|------|------|------|
| ① `vite.config.ts` | `__APP_VERSION__: JSON.stringify("0.2.1")` | 用户「我的 → 版本 v{__APP_VERSION__}」动态读这里 |
| ② `package.json` | `"version": "0.2.1"` | NPM 包版本 |
| ③ `android/app/build.gradle` | `versionName "0.2.1"` | 安卓 APK 版本号 |

⚠️ **只改 changelog 弹窗内容不改这三处 → 用户看到版本号还是旧的！** 踩过的坑：v0.5.14 → v0.5.15 时只改了 ProfilePage changelog 文本，忘了改这三处，结果「我的」页面顶部显示还是 0.5.14。

### ✍️ Changelog 写作风格规范（对齐 v0.2.0 / v0.2.1 风格）

**核心原则：写给用户看，不是写给开发者看。先看 v0.2.0 / v0.2.1 怎么写的，照它的段落分类、emoji、措辞风格来。**

#### 段落分类（按实际内容选，不用全有）

| 段落 | emoji | 放什么 |
|------|-------|--------|
| 🎉 新功能 | 第一次出现的用户能感知到的能力（新页面、新交互、新入口） |
| 🐛 Bug 修复 | 之前坏了现在好了的东西 |
| 🔧 交互改进 | 不是新功能也不是修 bug，但体验变好了的（空模板拦截这种） |
| 📚 运维文档 | 加了或改了哪些文档 |
| 🏗️ 架构 | 后端/数据库/部署层面的变化，用户感知不到但记录一下 |
| 🛡️ （独立段） | 解决了深层问题的（重复日记三道防线这种），段落名自己取，emoji 用 🛡️ |
| 📦 本次改动文件 | 表格列出所有改动的文件，"全新" 两个字标新文件 |

#### 标题格式（每条都这样，照抄 v0.2.1 的样子）

```
- **emoji 功能名** — 主描述（一句话说清是什么）
  - 子 bullet 补充细节（如果需要，用两个空格缩进）
```

#### 用词禁忌（绝对不能出现）

| ❌ 不要写（英文/技术词） | ✅ 要写（中文/用户视角） |
|---------|--------|
| hover | 鼠标悬停 |
| X 轴 | 日期轴 |
| TOP5 / top 3 | 前几名 |
| localStorage | 本地缓存 |
| uid / id | 唯一标识 |
| justify-start → justify-end | 柱子方向改了 |
| migration 0005 | 之前每次保存都生成新标识 |
| finance_item / summarizeDay / dedupeDiaries | 能识别收支流水了 / 修了重复日记 |
| Worker / D1 / SQL / JWT | 后端 / 数据库 |

#### 写作前必做四步（v0.3.1 定版的铁律）

1. **先跑 `git diff v0.X.0 HEAD --stat`** — 看清楚从上次发布到现在改了哪些文件，不漏任何一个
2. **逐个文件扫一遍 diff** — 确认哪些是新功能、哪些是 bug 修复、哪些是重构
3. **对照 v0.2.0 / v0.2.1 的写法** — 段落分类、emoji 使用、子 bullet 层级、标题格式完全一致
4. **草稿先给用户审** — 不要写进 CHANGELOG.md + ProfilePage.tsx + 推 dev，等用户说 OK 再动文件

#### 两个版本记录文件必须同步

- `CHANGELOG.md`（Git 仓库里的）
- `src/components/ProfilePage.tsx`（App 内弹窗里的）
- **内容必须一字不差（段落、措辞、bullet 顺序、emoji）**

---

## 🧾 发版 Checklist（每次 release 必须走完）

```
□ 1. CHANGELOG.md 最顶部新增当前版本块（旧版本不动）
□ 2. ProfilePage.tsx changelog 弹窗最顶部新增当前版本块（旧版本不动）
□ 3. vite.config.ts __APP_VERSION__ +1  ← 唯一真实来源
□ 4. npm run build → 无报错
□ 5. git add -A && git commit -m "release: vX.X.X — 描述"
□ 6. wrangler pages deploy dist --project-name mydiary-web-dev --commit-dirty=true --skip-caching → dev 测
□ 7. 用户在 dev 环境确认 OK
□ 8. wrangler pages deploy dist --project-name mydiary-web --commit-dirty=true --skip-caching → 推生产
□ 9. git push origin main
```

---

## 📋 Cloudflare Dashboard 速查

| 去哪看 | URL | 备注 |
|--------|-----|------|
| Pages 项目列表 | https://dash.cloudflare.com/?to=/:account/pages | mydiary-web + mydiary-web-dev |
| Worker 列表 | https://dash.cloudflare.com/?to=/:account/workers | mydiary-api + mydiary-api-dev |
| D1 数据库 | https://dash.cloudflare.com/?to=/:account/d1 | mydiary-db + mydiary-db-dev |
| JWT Secret（⚠️ 别乱改） | Worker → Settings → Variables | dev 和 prod 各有自己的 JWT_SECRET |

---

## 🔍 Wiki 知识库日志排查（v0.5.5 更新）

### 背景

Agent 本机无法连接 `*.workers.dev`（DNS 劫持 + 网络层深包检测），WebSocket 长连接（`wrangler tail`、miniflare remote）全部秒断。
**解决办法**：Worker 把关键日志写入 D1 表 `wiki_debug_log`，用 `wrangler d1 execute` 查——这是短 HTTP，始终能通。

### 日志通路

```
Worker 执行 wiki 汇入（或任何 handler 抛出 fatal）
  → dblog(env, 'ingest' | 'fatal' | 'diary' | 'ai', <MSG>, { ... })
  → INSERT INTO wiki_debug_log (id TEXT, ts INTEGER, tag TEXT, msg TEXT, data TEXT)
  → Agent 用 wrangler d1 execute --remote SELECT 查出来
```

### Tag 对照表

| tag | 覆盖范围 | 写入位置 |
|-----|---------|---------|
| `ingest` | 知识库汇入全链路 | workers/src/wiki.js（37 处） |
| `check_match` | 知识库匹配分类（AI） | workers/src/wiki.js（8 处） |
| `fatal` | **全局兜底** — 所有 handler 未 catch 的异常 | workers/src/index.js（全局 try/catch） |
| `diary` | 写日记保存失败 | workers/src/index.js |
| `ai` | AI 问答失败 / embedding reindex 失败 | workers/src/index.js |
| `auth` | 登录后 last_login_at 更新失败 | workers/src/index.js |

### msg 字段速查（wiki.js 写入）

| msg | 含义 | data 里有啥 |
|-----|------|------------|
| `START` | 汇入开始 | kb_id, kb_title |
| `LLM_ENV` | 检查 DeepSeek 配置 | hasEndpoint, hasKey, endpointPrefix, model |
| `LLM_DEEPSEEK_OK` | DeepSeek 调用成功 | contentLen |
| `LLM_DEEPSEEK_EMPTY` | content 为空（可能思考链没关） | respPreview |
| `LLM_DEEPSEEK_FALLBACK_REASONING` | content 空但 reasoning_content 有，兜底捞出来 | len |
| `LLM_DEEPSEEK_EXCEPTION` | DeepSeek 网络异常 | msg |
| `LLM_DEEPSEEK_HTTP_ERR` | DeepSeek 返回 4xx/5xx | status, err |
| `LLM_DEEPSEEK_RETRY` | 第 N 次重试 | attempt |
| `LLM_NO_SECRETS` | DEEPSEEK_API_KEY 没配 | — |
| `LLM_FALLBACK_WORKERS` | fallback 到 Workers AI llama | model |
| `AI_RAW` | AI 原始返回 | preview（前 500 字） |
| `AI_FAIL` | AI 调用超时/异常 | error |
| `PARSE_FAIL` | JSON 解析失败 | steps（每步错误原因）+ head + tail |
| `PARSED_OK` | 解析成功 | pages, links, page_cats |
| `VALIDATED` | slug 白名单校验通过 | validSlugs |
| `SLUG_INVALID` | AI 返回了白名单外的 slug | badSlug, validSlugs |
| `PAGE_INSERT` | 新建页面 | title, slug |
| `PAGE_UPDATE` | 更新页面 | title, slug |
| `SOURCE_SKIP` | 某条 source 被跳过（batch_fail） | id, reason |
| `ISOLATED` / `ISOLATED_FIXED` | 孤儿页面自动补链 | title, linkedTo |
| `DONE` | 全部完成 | ingested, totalPending, created, updated, links |

### msg 字段速查（index.js 写入）

| msg | 含义 | data 里有啥 |
|-----|------|------------|
| （全局 catch 无 msg） | 任意 handler 抛异常 | msg, stack（前 300 字） |
| `SAVE_FAIL` | 写日记主流程崩了 | msg, stack |
| `ASK_FAIL` | AI 问答崩了 | msg, stack |
| `REINDEX_FAIL` | embedding 重建崩了 | msg |
| `LOGIN_TIME_FAIL` | 登录后 last_login_at 更新失败 | msg |

### 查表必备命令

```bash
# === prod 环境 ===
cd workers
DB=mydiary-db

# 最新 20 条
wrangler d1 execute $DB --remote --command "SELECT ts, tag, msg, substr(data,1,300) as data FROM wiki_debug_log ORDER BY ts DESC LIMIT 20"

# 只看 fatal 错误（所有 handler 未 catch 的异常）
wrangler d1 execute $DB --remote --command "SELECT * FROM wiki_debug_log WHERE tag='fatal' ORDER BY ts DESC"

# 只看 ingest 链路
wrangler d1 execute $DB --remote --command "SELECT * FROM wiki_debug_log WHERE tag='ingest' ORDER BY ts DESC"

# 今天的所有日志（ts 是毫秒时间戳）
wrangler d1 execute $DB --remote --command "SELECT * FROM wiki_debug_log WHERE ts > 1727740800000 ORDER BY ts DESC"

# 按时间范围查
wrangler d1 execute $DB --remote --command "SELECT msg, data FROM wiki_debug_log WHERE ts >= 1790638314000 ORDER BY ts ASC"

# === dev 环境（pages.dev 测试时用这个！）===
DB=mydiary-db-dev
# 同上命令，换 DB 名
```

### 常见问题排查流程

**问题 1：页面没按分类显示**
```sql
-- 查页面实际 category
SELECT p.title, c.name as cat, c.slug FROM wiki_pages p
JOIN wiki_categories c ON p.category_id=c.id
WHERE p.kb_id='<kb_id>' ORDER BY c.name;

-- 查 AI 本轮返回的 page_cats
SELECT data FROM wiki_debug_log WHERE msg='PARSED_OK' ORDER BY ts DESC LIMIT 1;
```

**问题 2：三国内容混进美食 KB**
```sql
-- 查 source 的 kb_id
SELECT id, title, kb_id FROM wiki_sources WHERE kb_id IS NULL;
-- 根因：之前代码漏了 AND kb_id IS NOT NULL，NULL 的 source 被自动匹配进来了
```

**问题 3：AI 一直返回空 content**
```
dblog 里连续 LLM_DEEPSEEK_EMPTY（content 为 ""）
→ 根因：deepseek-v4-flash 默认开思考链，正式回复走 reasoning_content
→ 代码已加 thinking: { type: "disabled" } + reasoning_content 兜底
→ 如果还发生：查 DEEPSEEK_API_KEY 是否有权限，或换 deepseek-chat 模型
```

**问题 4：LLM_DEEPSEEK_OK 但 PARSE_FAIL**
```
→ 根因：AI 输出 JSON 里有 trailing comma、裸反斜杠、尾部截断
→ dblog 的 steps 数组会告诉你每一步 parse 卡在哪
→ repairAiJson 四层修复：原生 parse → 去 trailing comma → LaTeX 反斜杠 → 截断到最后 }
```

**问题 5：wiki_debug_log 全是空的（最坑的坑！）**
```sql
-- 先查表结构
PRAGMA table_info(wiki_debug_log);
-- dev：id TEXT PRIMARY KEY（正确）
-- prod：id INTEGER PRIMARY KEY（错误！uuid() 字符串插 INTEGER → SQLITE_MISMATCH → 被 catch {} 吞了）

-- 修复 prod：
ALTER TABLE wiki_debug_log RENAME TO wiki_debug_log_old;
CREATE TABLE wiki_debug_log (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, tag TEXT, msg TEXT, data TEXT);
DROP TABLE wiki_debug_log_old;
-- ✅ 2026-10-01 已修复
```

### AI 调用配置（v0.5.5 换了 DeepSeek）

| 项 | 旧值 | 新值 |
|----|------|------|
| 模型 | agnes-3.0-flash | **deepseek-v4-flash** |
| 环境变量 | AGNES_ENDPOINT / AGNES_API_KEY | **DEEPSEEK_API_KEY**（endpoint 硬编码在代码里） |
| 请求参数 | temperature: 0.1 | + **thinking: { type: "disabled" }**（必须关思考链） |
| Endpoint | 可变 | **https://api.deepseek.com/v1/chat/completions** |

请求体（workers/src/wiki.js line 58）：
```json
{ "model": "deepseek-v4-flash", "messages": [...], "max_tokens": 4096, "temperature": 0.1, "thinking": { "type": "disabled" } }
```

**必须关思考模式**：deepseek-v4-flash 默认开思考链，正式回复塞到 reasoning_content，content 是空字符串。代码双保险：请求时 thinking disabled + 响应时 content 为空 fallback reasoning_content。

### 关键环境变量

| Secret | 位置 | 用途 |
|--------|------|------|
| `DEEPSEEK_API_KEY` | Worker → Settings → Variables | DeepSeek API Key，dev 和 prod **各配一份** |

**DeepSeek 优先 Workers AI 兜底**，代码见 `workers/src/wiki.js` 的 `wikiCallLLM` 函数（重试 2 次后 fallback）。

---

### 已发现的 prod/dev schema 漂移（继续之前的记录）

| 日期 | 差异 | 修复 |
|---|---|---|
| 2026-10-01 | prod wiki_debug_log.id 是 INTEGER，dev 是 TEXT | 重建 prod 表，id 改为 TEXT PRIMARY KEY |

---

## 🧪 测试账号

| 环境 | 账号 | 密码 | 备注 |
|------|------|------|------|
| 演示（公共） | demo@callmydiary.online | demodemo123 | 公开给游客试用的演示账号，**正式用户请勿使用** |
| 测试 | （自行在 Dev 环境走完整注册流程） | | dev D1（mydiary-db-dev），干净测试库 |

> ⚠️ **明文测试账号已移除**。之前文档里的 `test@test.com / test123456` 是历史遗留，已清理。
> 正式环境演示账号请用 Cloudflare Turnstile 注册页正常注册。

---

## 🖋️ 字体系统说明

### 字体文件
- `public/fonts/MaShanZheng.ttf` — 中文钢笔手写（5.6MB）
- `public/fonts/Kalam.ttf` — 英文手写

两套字体**本地存放**，不走 Google Fonts（国内被墙）。

### 字体切换链路
```
用户在「我的 → 设置 → 字体样式」选一个
    → setFontSetting()
    → localStorage.setItem("mydiary_font", "hand")
    → document.documentElement.setAttribute("data-font", "hand")  ← html
    → document.body.setAttribute("data-font", "hand")           ← body
    → CSS 里 html[data-font="hand"] { font-family: Kalam, "Ma Shan Zheng", ... }
    → 全局所有元素自动继承 ✅
```

### iOS Safari 特殊处理
iOS WebKit 有个已知 bug：`font-display: swap` + 大字体下载完后，已渲染的文字**不自动重绘**。

修复方案（`main.tsx` + `index.css`）：
```js
// 等 @font-face 全部加载完
document.fonts.ready.then(() => {
  document.documentElement.classList.add("fonts-loaded");
});
```
```css
/* 强制 WebKit 重新布局所有文字 */
html.fonts-loaded * {
  -webkit-text-stroke: 0.001px transparent;
}
```

---

## 📊 用户行为追踪

### activity_logs 表（v0.5.2 新增，迁移 0018）

记录用户关键行为，用于运营统计。

| action 值 | 触发 API | detail 字段 |
|---|---|---|
| `register` | POST /api/auth/register | null |
| `login` | POST /api/auth/login | null |
| `save_diary` | POST /api/diaries | { id, template_id } |
| `delete_diary` | DELETE /api/diaries | { id, force } |
| `change_password` | POST /api/auth/change-password | null |

### 常用查询

```bash
# 今天注册了几个用户？（<今天0点毫秒时间戳> 替换成实际值，比如 2026-09-24 00:00 = 1790438400000）
wrangler d1 execute mydiary-db --remote --command="SELECT COUNT(*) FROM activity_logs WHERE action='register' AND created_at >= <今天0点毫秒时间戳>"

# 某个用户最近做了什么？
wrangler d1 execute mydiary-db --remote --command="SELECT action, detail, datetime(created_at/1000,'unixepoch','+8') as time FROM activity_logs WHERE user_id='<用户ID>' ORDER BY created_at DESC"

# 今天谁在写日记？
wrangler d1 execute mydiary-db --remote --command="SELECT u.email, COUNT(*) as saves FROM activity_logs al JOIN users u ON u.id=al.user_id WHERE al.action='save_diary' AND al.created_at >= <今天0点毫秒时间戳> GROUP BY u.email"
```

### last_login_at 字段（v0.5.2 修复）

users.last_login_at 在**注册**和**登录**时都会更新（毫秒时间戳）。之前只在登录时更新，注册用户永远为 0。

```bash
# 查 DAU（今天登录过的唯一用户数）
wrangler d1 execute mydiary-db --remote --command="SELECT COUNT(*) FROM users WHERE last_login_at >= <今天0点毫秒时间戳>"
```

---

## 🎬 官网视频对应表（v0.5.2 新增）

官网 Hero 区 mockup 点击交互对应视频文件，视频源文件在本地：
`C:\Users\haizhi\WorkBuddy\2026-09-23-11-40-59\mydiary-fresh\output\`

### 视频文件清单

| 本地文件 | 对应 mockup 点击区域 | videoMap label | R2 上传状态 |
|---------|-------------------|----------------|------------|
| `MyDiaryIntro.mp4` | ✍️ 写日记按钮 | `写日记` | ❌ 待上传 |
| `CalendarIntro.mp4` | 📅 月历 tab | `年度回顾` | ❌ 待上传 |
| `YearlyIntro.mp4` | 📊 年度 tab | `年度回顾` | ❌ 待上传 |
| `XiaomaiIntro.mp4` | 💬 小麦 tab | `小麦：AI 聊天` | ❌ 待上传 |
| `WikiIntro.mp4` | 🌳 知识 tab | `知识库：LLM Wiki` | ❌ 待上传 |
| `DelightIntro.mp4` | 🎠 跑马灯 | `彩蛋：跑马灯与每日一句话` | ❌ 待上传 |
| `FamilyIntro.mp4` | ❓ 待定（可能是"我的"） | `我的` | ❌ 待上传 |
| — | 🎤 语音快记按钮 | `语音快记` | ❌ 无单独视频，可能含在 DelightIntro 里 |

**带音乐版本**（bgm/ 子目录）：`*__calm.mp4`、`MyDiaryIntro__piano.mp4`，可选后续替换。

### 当前状态

- 视频 URL 全部为空字符串 `""`，点 mockup 会弹出 Modal 但无视频内容
- 待上传 R2 后，填到官网 `index.html` 的 `videoMap` 对象里

### 官网源码位置

- 官网项目：`mydiary-web-site/`（独立于主 app 的静态站点）
- 官网地址：**`https://www.callmydiary.online`**（自定义域名，2026-10-05 绑定成功）
- videoMap 定义：`index.html` 内 `<script>` 块的 `const videoMap = {...}`
- 视频 Modal HTML：`index.html` 内 `<div id="video-modal">`

### 🌐 官网双语支持（2026-11-02 新增 · 硬规则）

官网 `index.html` 和 `download/index.html` 已加 **单 HTML + 翻译表 + JS 切换** 的双语引擎。原理：HTML 保留中文原文，JS 启动时根据 localStorage 语言扫描所有文本节点替换。

**运维红线：改官网任何中文文案（包括新增），必须同步更新 I18N 对象的 zh + en 字段！**

| 文件 | I18N 对象位置 | 说明 |
|---|---|---|
| `mydiary-web-site/index.html` | `<script>` 块最开头的 `const I18N = {...}` | 主站 ~100+ key |
| `mydiary-web-site/download/index.html` | `<head>` 里的 `const I18N_DL = {...}` | 下载页简化版 |

**加新文案的 checklist：**
1. HTML 里正常写中文（不用动 data-i18n 属性）
2. 往 I18N 对象加一行：`'新中文文案': { zh:'新中文文案', en:'New English text' },`
3. 翻译地道英文（产品术语：小麦→Millie、知识库→Knowledge Base、双向链接→Backlinks）
4. 如果是 JS 动态生成的（如 VERSIONS、mockDiaryData），还要给数据加 en_ 前缀的双语字段
5. 部署：`cd mydiary-web-site && npx wrangler pages deploy . --project-name=mydiary-site`

**用户切换方式：**
- 导航栏有 EN / 中文 按钮（自动加到 nav-actions 最左边）
- localStorage key: `md-lang`（值 `zh` 或 `en`）
- 首次访问自动检测浏览器语言（`navigator.language.startsWith('en')`）
- title 和 meta description 也会随语言切换

---

## 📦 官网 Android APK 下载（2026-10-06 更新）

### 问题背景

APK 最初放在 Cloudflare Pages 静态目录 `mydiary-web-site/download/`，国内下载速度**只有几百 KB/s**（Pages 走海外 CDN）。

### 解决方案

用 Cloudflare **R2 对象存储**托管 APK，绑定自定义域名 `download.callmydiary.online`，国内下载速度 **3-10 MB/s**。

### 架构

```
官网下载按钮 → https://download.callmydiary.online/apk/MyDiary-0.5.9.apk
                    ↓
          Cloudflare R2 Bucket: mydiary-assets
                    ↓
          /apk/MyDiary-0.5.9.apk（最新版）
          /apk/MyDiary-0.5.9-old.apk（历史版本）
```

### 现有资源速查

| 项 | 值 |
|---|---|
| **R2 Bucket** | `mydiary-assets` |
| **Bucket 创建时间** | 2026-09-24 |
| **Bucket Location** | WNAM（美国西部） |
| **Custom Domain** | `download.callmydiary.online`（已连接） |
| **APK 最新版** | `/apk/MyDiary-0.5.16.apk` |
| **APK 历史版** | `/apk/MyDiary-0.5.15.apk`, `/apk/MyDiary-0.5.13.apk`, `/apk/MyDiary-0.5.12.apk`, `/apk/MyDiary-0.5.11.apk`, `/apk/MyDiary-0.5.10.apk` |
| **官网 Pages 项目** | `mydiary-site`（独立于主 app） |
| **官网项目源码** | `mydiary-web-site/`（独立目录，不在 mydiary-web 里） |

### 上传 APK 流程（v0.5.9-FIX-token → v0.5.13-mic-fix 迭代验证）

**⚠️ 不要用 `wrangler r2 object put`！** wrangler 在国内网络下上传超过 10MB 文件会 `TypeError: terminated`。**用 curl.exe + Cloudflare REST API**。

**⚠️ 同版本修复不要覆盖旧 key！** Cloudflare R2 custom domain 对覆盖替换的 key 永远返回旧内容（详见下方踩坑记录）。**必须用新 key 名**。

```powershell
# 1. 先让 wrangler 刷新 OAuth token（过期自动续）
npx wrangler whoami

# 2. 从 wrangler 配置里读新 token
$token = (Get-Content "$env:APPDATA\xdg.config\.wrangler\config\default.toml" | `
  Select-String 'oauth_token = "(.+?)"').Matches.Groups[1].Value

# 3. curl 上传（⚠️ key 名必须是新的，不能覆盖！）
curl.exe -X PUT `
  -H "Authorization: Bearer $token" `
  -H "Content-Type: application/vnd.android.package-archive" `
  --data-binary "@C:\path\to\your.apk" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/r2/buckets/mydiary-assets/objects/apk/MyDiary-0.5.13-latest.apk"
#                                                                                              ^^^^^^^^^^^^^^ 新 key 名！
```

**上传后验证**（必做！防止 custom domain 返回旧内容）：
```powershell
# R2 API 直接下载（正确基准）
curl.exe -s -H "Authorization: Bearer $token" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/r2/buckets/mydiary-assets/objects/apk/MyDiary-0.5.13-latest.apk" `
  -o test-r2.apk; (Get-Item test-r2.apk).Length / 1MB

# Custom domain 下载（应该和上面一样大）
curl.exe -sL "https://download.callmydiary.online/apk/MyDiary-0.5.13-latest.apk" `
  -o test-custom.apk; (Get-Item test-custom.apk).Length / 1MB
```
两个大小一致才对！如果 custom domain 返回的比 R2 API 小 → 你又覆盖了旧 key → 换新 key 名重传。

成功返回：`{"success":true,"result":{"key":"apk/MyDiary-0.5.9.apk","size":"14597879","etag":"..."}}`

### R2 Custom Domain Dashboard 操作

API 调用 custom_domains 总是返回 `{"code":10040,"message":"JSON not well formed"}`（Cloudflare API bug），**必须手动走 Dashboard**：

1. https://dash.cloudflare.com → **R2** → **mydiary-assets**
2. **Settings** → **自定义域** → **+ 添加**
3. 输入完整域名（如 `download.callmydiary.online`）→ 继续
4. Cloudflare 自动加 DNS 记录，等 1-2 分钟状态变绿

### 官网下载链接更新

| 文件 | 原来 | 现在 |
|---|---|---|
| `mydiary-web-site/index.html` Hero 区按钮 | `/download/MyDiary-0.5.9.apk` | `https://download.callmydiary.online/apk/MyDiary-0.5.9.apk` |
| `mydiary-web-site/download/index.html` 历史版本页 | `/download/MyDiary-0.5.9-old.apk` | `https://download.callmydiary.online/apk/MyDiary-0.5.9-old.apk` |

**官网部署命令**：
```powershell
Set-Location mydiary-web-site
npx wrangler pages deploy . --project-name mydiary-site
```

### 以后每次更新 APK 流程（v0.6.0 示例）

```powershell
# Step 0: APP 团队把安装包放到本地，比如：
# C:\Users\haizhi\WorkBuddy\2026-xx-xx\outputs\MyDiary-0.6.0-debug.apk
# （注意：目前还没有签名 release 包，都是 debug 包，先顶着用）

# Step 1: 刷新 wrangler token + 读出来
npx wrangler whoami
$token = (Get-Content "$env:APPDATA\xdg.config\.wrangler\config\default.toml" | Select-String 'oauth_token = "(.+?)"').Matches.Groups[1].Value

# Step 2: 上传新 APK 到 R2
#   ✅ 新版本（0.6.0 首次发布）→ key 用完整版本号
#   ❌ 同版本修复（如 0.6.0-mic-fix）→ 不能覆盖旧 key！用 -latest / -fix 等后缀
curl.exe -X PUT -H "Authorization: Bearer $token" -H "Content-Type: application/vnd.android.package-archive" `
  --data-binary "@C:\Users\haizhi\WorkBuddy\2026-xx-xx\outputs\MyDiary-0.6.0-debug.apk" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/r2/buckets/mydiary-assets/objects/apk/MyDiary-0.6.0.apk"

# Step 3: 改官网 index.html 两处（mydiary-web-site/index.html）
#   - badge: v0.5.13 → v0.6.0，描述更新
#   - Hero 下载按钮 href: .../MyDiary-0.5.13-latest.apk → .../MyDiary-0.6.0.apk

# Step 4: 改历史版本页（mydiary-web-site/download/index.html）
#   - 顶部加新卡片：v0.6.0 最新
#   - 原来的 v0.5.13 卡片 badge 从 "最新" 改 "旧版"

# Step 5: 部署官网
cd mydiary-web-site
npx wrangler pages deploy . --project-name mydiary-site
# → 自定义域名 https://callmydiary.online 自动生效

# Step 6: 验证！必做！
#   curl.exe -sL "https://download.callmydiary.online/apk/MyDiary-0.6.0.apk" -o test.apk; (Get-Item test.apk).Length / 1MB
#   跟本地源文件大小对比，一致才对
```

### v0.5.10 实操记录（2026-10-10）

| 项 | 值 |
|---|---|
| APK 源文件 | `C:\Users\haizhi\WorkBuddy\2026-09-23-11-40-59\outputs\MyDiary-0.5.10-debug.apk` |
| R2 上传 key | `apk/MyDiary-0.5.10.apk` |
| R2 返回 size | 14602403 bytes（13.93 MB） |
| 上传耗时 | ~90s（国内网络走 Cloudflare API） |
| 官网 index.html 改动 | badge 描述 + Hero 下载链接 |
| download/index.html 改动 | 顶部新增 v0.5.10 卡片（最新），v0.5.9 降为旧版 |
| 官网部署 | ✅ 成功 |

### 安卓团队 APK 固定存放路径

安卓团队每次打完包，**所有 APK 统一放在**：

```
C:\Users\haizhi\WorkBuddy\2026-09-23-11-40-59\outputs\
```

文件名规律：`MyDiary-{版本号}-{标注}.apk`，比如：
- `MyDiary-0.5.13-whisper.apk` — Whisper 功能版
- `MyDiary-0.5.13-mic-fix.apk` — Manifest 权限修复版
- `MyDiary-0.5.12-debug.apk` — 旧版 debug 包

**⚠️ 注意**：路径里的 `2026-09-23-11-40-59` 是安卓团队 WorkBuddy 任务 ID，可能每次变，但最终 `outputs/` 目录里会有最新 APK。

### v0.5.13 实操记录（2026-10-15 ~ 2026-10-16）

**Phase 1 — Whisper 迁移版（2026-10-15）**

| 项 | 值 |
|---|---|
| APK 源文件 | `...outputs\MyDiary-0.5.13-whisper.apk` (13.94 MB) |
| R2 key | `apk/MyDiary-0.5.13.apk` |
| 官网改动 | index.html badge + Hero 下载按钮 + VERSIONS 数组 + download/index.html 新增 v0.5.13 卡片 |
| 官网部署 | ✅ 成功 |

**Phase 2 — Manifest 权限修复版（2026-10-16）⚠️ 覆盖替换场景**

安卓团队定位：Android WebView 麦克风权限组缺 `MODIFY_AUDIO_SETTINGS`，只有 `RECORD_AUDIO` → 用户点了"允许"但录音还是失败。修复：`android/app/src/main/AndroidManifest.xml` 加一行 `<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />`。

前端仓库也已同步修复（commit `7f76f5a`），安卓团队下次 `cap sync android` 自动带上。

| 项 | 值 |
|---|---|
| APK 源文件 | `...outputs\MyDiary-0.5.13-mic-fix.apk` (14.25 MB) |
| R2 key | `apk/MyDiary-0.5.13.apk` ← **同一个 key，直接覆盖** |
| 官网改动 | ❌ 不用改（同一个版本号，下载 URL 不变） |
| 下载链接 | `https://download.callmydiary.online/apk/MyDiary-0.5.13.apk` ← 自动拿到新包 |

**⚠️ 覆盖替换场景 vs 新版本场景**：
- **真新版本**（如 0.5.13 → 0.5.14）→ 新 R2 key，官网 index.html + download/index.html 都要改
- **同版本修复**（如 mic-fix）→ ⚠️ **不能直接覆盖同一个 R2 key！** Cloudflare R2 custom domain 对同一个 key 名的覆盖替换，GET 请求永远返回旧缓存内容（HEAD 可能返回新 metadata，但 GET 还是旧内容）。**必须用新 key 名上传**（如 `MyDiary-0.5.13-latest.apk`），同时改官网下载链接

### Cloudflare R2 Custom Domain 覆盖替换失效（踩坑记录 2026-10-16）

mic-fix APK 上传 `apk/MyDiary-0.5.13.apk`（覆盖 whisper 版）后：
- R2 API HEAD: `Content-Length: 14940086` ✅（mic-fix，正确）
- R2 API GET: 14.25 MB ✅（mic-fix，正确）
- download.callmydiary.online HEAD: `Content-Length: 14940086` ✅
- **download.callmydiary.online GET: 13.94 MB ❌（永远返回旧 whisper 包）**

`cf-cache-status: DYNAMIC`（说明不走 CDN 缓存），但实际 GET 还是旧内容。加 `Cache-Control: no-store` header 也没用。

**根因推测**：Cloudflare R2 custom domain 内部有一层不透明的对象缓存，对覆盖替换不感知。

**解法**：换全新 key 名 → 新 key 第一次访问 → 直接返回正确内容 ✅

```powershell
# ❌ 错误：覆盖旧 key
curl.exe ... PUT ... "MyDiary-0.5.13.apk"   # custom domain 永远返回旧内容

# ✅ 正确：新 key 名
curl.exe ... PUT ... "MyDiary-0.5.13-latest.apk"  # 新 key → 正确内容
```

**同时官网下载链接必须改到新 key**（index.html Hero 按钮 + download/index.html 历史版本页）。

### APK 覆盖替换操作模板（同版本修复）

```powershell
# 同版本修复：必须用新 key 名！
$apk = "C:\Users\haizhi\WorkBuddy\2026-09-23-11-40-59\outputs\MyDiary-0.5.13-mic-fix.apk"

# Step 1: 新 key 名上传
curl.exe -s -X PUT -H "Authorization: Bearer $token" -H "Content-Type: application/vnd.android.package-archive" `
  --data-binary "@$apk" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/r2/buckets/mydiary-assets/objects/apk/MyDiary-0.5.13-latest.apk"

# Step 2: 验证（R2 API 直接下载 vs custom domain）
# R2 API: curl -H "Authorization: Bearer $token" ... → 14.25 MB ✅
# Custom: curl -sL https://download.callmydiary.online/apk/MyDiary-0.5.13-latest.apk → 14.25 MB ✅

# Step 3: 改官网下载链接（index.html + download/index.html）指向新 key
# Step 4: 部署官网
cd mydiary-web-site; npx wrangler pages deploy . --project-name mydiary-site

# → 用户从官网下载，拿到的是修复版
```

---

## ⚠️ Pages Functions 手动部署（2026-12-11 修订，踩过 5 次坑）

### 背景

**Cloudflare Pages 项目 `mydiary-web` 和 `mydiary-web-dev` 均未绑 Git**（Git Provider = No）。
因此 `git push origin main` **不会自动触发 Pages 构建**。每次前端变更都必须手动执行以下三步。

### 正确步骤（三步缺一不可）

```powershell
# Step 1: Vite build（静态资源）
npm run build

# Step 2: Pages Functions build（代理代码）
#   wrangler 会扫描项目根目录的 functions/ 目录，编译成 Cloudflare Functions bundle
#   --outdir 指定输出到 dist/_worker
cd workers
npx wrangler pages functions build ../functions --outdir ../dist/_worker
cd ..

# Step 3: 把 _worker/index.js 复制成 dist/_worker.js
#   Cloudflare Pages Functions bundle 必须叫 _worker.js（不能是子目录）
Copy-Item "dist/_worker/index.js" "dist/_worker.js" -Force

# Step 4: 部署（从 workers/ 目录执行，用 ../dist 指定静态目录）
cd workers
npx wrangler pages deploy ../dist --project-name mydiary-web-dev   # 测试
npx wrangler pages deploy ../dist --project-name mydiary-web      # 生产
cd ..
```

部署成功标志：日志里必须看到两行——
```
✨ Compiled Worker successfully
✨ Uploading Worker bundle
```
只看到 `Uploading...`（51 files）没看到 Worker bundle → Functions 没上去，`/api/*` 会返回 405。

### 踩坑记录（v0.6.0 发版踩的）

| # | 现象 | 错误做法 | 正确做法 |
|---|------|---------|---------|
| 1 | `wrangler pages deploy dist` 后 `/api/*` 全返回 405 | 只 deploy dist/ 静态目录，不传 _worker.js | Functions bundle 必须先 build → 放 dist/_worker.js |
| 2 | `wrangler pages functions build --outfile dist/_worker.js` 生成的文件 Pages 不认 | `--outfile` 输出 multipart bundle 格式 | 用 `--outdir dist/_worker` 输出目录 → 手动复制 index.js |
| 3 | `wrangler pages deploy .` 从项目根目录卡死（扫 node_modules 几百 MB） | 以为从根目录 deploy 会自动找 functions/ | 从 workers/ 目录 deploy，用 `../dist` 指定静态目录 |
| 4 | Pages Functions 代理到 Workder 失败（/api/* 405） | deploy 日志没显示 `Compiled Worker` 就以为成功 | 必须看到 `✨ Compiled Worker successfully` + `✨ Uploading Worker bundle` 两行才是 Functions 生效 |
| 5 | 手动 deploy 覆盖不了 Git 自动部署的 Production | 以为手动 deploy + Pages 会自动切 Production | Pages 未绑 Git → 每次手动 deploy 都是新的 Production 部署，自定义域名自动指向最新 |

### 验证 Functions 是否生效

```bash
# 1. 不带 turnstile token 直接调接口
curl -X POST https://app.callmydiary.online/api/auth/send-code -H "Content-Type: application/json" -d '{"email":"test@example.com"}'
# 期望：HTTP 403（Worker Turnstile 拦截）
# 如果返回 405 → Pages Functions 没生效（去上面的坑 #1）

# 2. 看部署日志
npx wrangler pages deployment list --project-name mydiary-web
# Source 是 commit SHA（如 8a22270）→ 正常（手动 deploy 也会附一个假的 commit SHA）
```

### 为什么 Pages Functions 必须跟静态资源一起部署

`functions/api/[[path]].js` 里的代理逻辑是 `/api/*` → Worker 的同域反向代理。
**没有它，前端 `fetch('/api/auth/send-code')` 会请求 Pages 静态目录里不存在的文件 → 404/405**。
这不是可选项，是整个前端后端连接的必需组件。

### OAuth Token 注意事项

- wrangler OAuth token **默认缺 R2 权限**（`k2.read`, `k2.write`）
- `wrangler whoami` 会自动刷新 token（用 refresh_token），但刷新后还是缺这两个 scope
- **不过 curl 用 Bearer token 调 R2 REST API 实际能用**（可能 R2 权限走 refresh_token 里的 scope）
- Token 每 **30 天**过期一次（expiration_time 字段），过期前 `wrangler whoami` 自动续

### APK 缓存问题

R2 走 Cloudflare CDN，用户手机可能有旧 APK 缓存。下载不生效时：
- PC 浏览器：Ctrl+Shift+R 强制刷新
- Android：清除浏览器缓存，或直接访问 `https://download.callmydiary.online/apk/MyDiary-0.5.13.apk` 重新下载
- **同版本覆盖替换时尤其要注意**：CDN 可能缓存 10-30 分钟，等一下再试或手动清缓存

---

## 🧠 前端 Onboarding / Profile 最近新增字段（2026-10-05）

### users 表新增 3 列

```sql
ALTER TABLE users ADD COLUMN identity TEXT DEFAULT 'other';     -- 身份: student / worker / creator / parent / freelancer / other
ALTER TABLE users ADD COLUMN interests TEXT DEFAULT '[]';          -- 兴趣: JSON 数组 ["reading", "travel"]
ALTER TABLE users ADD COLUMN onboarding_done INTEGER DEFAULT 0;   -- 1 = 已完成新用户引导
```

### 流程

```
新用户注册
  → getProfile() 返回 identity/interests/onboarding_done
  → onboarding_done === 0 → 弹 OnboardingWizard（3 步：身份 / 兴趣 / 欢迎）
  → 完成后 PATCH /api/profile { identity, interests, onboarding_done: 1 }
  → 以后 onboarding_done === 1，不再弹
```

### 前端代码位置

| 文件 | 说明 |
|---|---|
| `src/components/OnboardingWizard.tsx` | 全新 — 3 步问卷 |
| `src/components/FeatureTour.tsx` | 全新 — 遮罩式主界面引导（0.72 opacity, 16px 高亮半径, 8px hole padding, SVG 箭头） |
| `src/components/CalendarPage.tsx` | 入口 — bootLoading 转圈防主界面闪，拉 getProfile() 后决定弹 Wizard 还是 Tour |
| `src/components/ProfilePage.tsx` | 设置区加了"👤 我的身份" + "💡 我的兴趣" 两个编辑入口 |

### 后端 handleGetProfile 必须返回这三列

```sql
SELECT id, email, nickname, avatar, identity, interests, onboarding_done FROM users WHERE id = ?
```

**之前忘了加这三列，导致前端拿不到 → onboarding_done 永远是 undefined → 问卷永远不弹。**

### 后端 handlePatchProfile 放行这三列

```js
const ALLOWED_PATCH = ['nickname', 'avatar', 'identity', 'interests', 'onboarding_done', 'daily_reminder', 'font_family'];
```

### 🚨 prod/dev D1 schema 必须同步！

每次 users 表加列，**dev D1 跑了之后 prod D1 也要跑**：

```powershell
# dev
npx wrangler d1 execute mydiary-db-dev --remote --command "ALTER TABLE users ADD COLUMN identity TEXT DEFAULT 'other';"
# prod（别忘了！）
npx wrangler d1 execute mydiary-db --remote --command "ALTER TABLE users ADD COLUMN identity TEXT DEFAULT 'other';"
```

---

## 📊 用户删除命令（测试时常用）

```powershell
# 删除测试用户（级联删除关联日记、activity_logs）
$token = (Get-Content "$env:APPDATA\xdg.config\.wrangler\config\default.toml" | Select-String 'oauth_token = "(.+?)"').Matches.Groups[1].Value
curl.exe -X DELETE -H "Authorization: Bearer $token" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/workers/mydiary-api/requests?email=184272833@qq.com"  # 示例
# 或直接 D1 删除
npx wrangler d1 execute mydiary-db --remote --command "DELETE FROM users WHERE email='184272833@qq.com';"
```

---

## 📝 与 AI 协作时的关键词

| 你说 | 我做 |
|------|------|
| "改一下 xxx" | 改代码 → 本地 dev + tunnel 测 → 你说 OK → 推 dev Pages |
| "测一下" | 已推 dev Pages 了，等你在 dev 环境确认 |
| "部署生产" / "推生产" | dev 环境已确认 OK → 推 mydiary-web.pages.dev |
| "隧道地址" | 告诉你当前可用的 tunnel URL |
| "字体" | 字体系统相关改动走 src/index.css + main.tsx + ProfilePage.tsx |

---

## 🔄 回滚方案

### 前端回滚
Cloudflare Pages 每次部署都会保留快照：
1. Dashboard → Pages → mydiary-web → Deployment history
2. 找到上一个好的版本 → "Promote to production"
3. 或者本地 `npm run build` + `wrangler pages deploy dist --project-name mydiary-web` 重新推

### Worker 回滚
```bash
cd workers
npx wrangler deployments list                        # 看历史版本
npx wrangler deployments rollout <deployment_id>     # 回滚到指定版本
```

### D1 回滚
⚠️ D1 不支持自动回滚。**改 prod D1 之前必须先在 dev D1 验证 SQL 正确！**

---

**核心铁律：改后端先 dev 测，改前端先 dev Pages 推了再确认，每次 commit + push。**

---

## 🚀 完整发布 Checklist（v0.5.16 首次全链路验证）

2026-11-18 验证：从代码 merge → 版本 bump → Web deploy → Android 打包 → R2 上传 → 官网更新 → commit push，**一个人能完成全部**。

### Step 1: 版本号 bump（6 处必改）

| 文件 | 改什么 |
|------|--------|
| `package.json` | `"version": "0.5.16"` |
| `vite.config.ts` | `__APP_VERSION__: JSON.stringify("0.5.16")` |
| `android/app/build.gradle` | `versionCode 2` ← **必须 +1！** Android 用它判断是否更新；`versionName "0.5.16"` |
| `src/components/ProfilePage.tsx` | changelog 弹窗：旧高亮版本降为历史版本（去掉 accent color），最前面插新版本（高亮 + "最新" badge + 日期 + 一条优化描述） |
| `CHANGELOG.md` | 最前面加新版本一级标题 + 改动说明 |
| `mydiary-web-site/index.html`（官网） | Hero 区版本号 + 描述 + changelog 数组前插新版本 |
| `mydiary-web-site/download/index.html`（官网） | 顶部加新版本卡片（"最新" badge），旧最新降为"旧版"（badge + 下载按钮样式） |

### Step 2: 验证 + 构建

```powershell
cd mydiary-web
npx tsc -b --noEmit        # TypeScript 类型检查
npm run build              # Vite 构建，看 JS 哈希是否变化（变化 = 版本号进了构建）
```

### Step 3: Web Pages 部署（两端）

```powershell
# dev
npx wrangler pages deploy dist --project-name mydiary-web-dev --commit-dirty=true --skip-caching
# prod
npx wrangler pages deploy dist --project-name mydiary-web --commit-dirty=true --skip-caching
```

### Step 4: Android APK 打包（一条命令到底）

```powershell
cd mydiary-web
npm run cap:apk
# = npm run build:app → cap sync android → gradlew assembleDebug
# 产物: android/app/build/outputs/apk/debug/app-debug.apk
```

**前提环境**（一次性配好，以后一直生效）：
- 用户级 `JAVA_HOME` → `D:\Android\jdk-21.0.9+10`（**不能是 JDK 17**，Gradle 编译要求 source 21）
- `android/local.properties` 存在，内容 `sdk.dir=D\:\\Android\\Sdk`（每台机器 SDK 路径可能不同，不进 Git）
- 项目路径不能含中文（Gradle assetSyncStamp 有乱码坑）

**踩过的坑**：
- `assetSyncStamp` 报错：手动建 `android\app\build\tmp` 目录
- `JAVA_HOME` 系统级要管理员权限：改用户级就够，`SetEnvironmentVariable("JAVA_HOME", "D:\Android\jdk-21.0.9+10", "User")`
- `npm run cap:apk` 跑 `cap sync` 会重写 capacitor 生成的文件（CRLF/LF 变化）：跑完 `git checkout -- android/app/capacitor.build.gradle android/capacitor-cordova-android-plugins/` 还原

### Step 5: APK 上传 R2 + 官网

```powershell
# 上传
$apk = "android\app\build\outputs\apk\debug\app-debug.apk"
curl.exe -s -X PUT -H "Authorization: Bearer $token" -H "Content-Type: application/vnd.android.package-archive" `
  --data-binary "@$apk" `
  "https://api.cloudflare.com/client/v4/accounts/f6ca7e151a87ec9040e8a5777dd95b87/r2/buckets/mydiary-assets/objects/apk/MyDiary-0.5.16.apk"

# 改官网 3 处（见 Step 1 版本号 bump 表）

# 部署官网
cd mydiary-web-site
npx wrangler pages deploy . --project-name mydiary-site
```

### Step 6: 最终验证 + commit + push

```powershell
# 验证（必做）
curl.exe -sL "https://download.callmydiary.online/apk/MyDiary-0.5.16.apk" -o test.apk
# 比文件大小和本地源文件一致

# commit（只 commit 真正改的文件，别把 cap sync 副作用带进来）
git add -A
git commit -m "[TRAE] v0.5.16 bump: 版本号 + 改动内容简述"
git push origin main
```

---

## 📋 v0.5.16 实操记录（2026-11-18 · 首次完整全链路）

| 项 | 值 |
|---|---|
| 触发 | 同事 Doubao 提交 `perf/editor-block-memo` 分支（编辑器 memo 优化），merge 进 main |
| commit | `04d1a25`（merge） + `d8546bb`（版本 bump） |
| **版本号 6 处** | package.json、vite.config.ts、ProfilePage.tsx、build.gradle（versionCode 2）、CHANGELOG.md、官网 3 处 |
| **JAVA_HOME 用户级** | 改到 `D:\Android\jdk-21.0.9+10`（`SetEnvironmentVariable`，用户级，非系统级） |
| **cap:apk** | `npm run build:app`（2.44s）→ `cap sync android`（0.37s）→ `gradlew assembleDebug`（19s），全程零手动干预 ✅ |
| **APK** | `android\app\build\outputs\apk\debug\app-debug.apk`（18,011,115 bytes, ≈17.2 MB） |
| **R2 上传** | `apk/MyDiary-0.5.16.apk`，etag `f78ba720b88caf6270b46aaaba68120b` |
| **Pages dev** | ✅ 部署成功 |
| **Pages prod** | ✅ 部署成功（app.callmydiary.online） |
| **官网** | ✅ Hero 按钮 + 下载页 + changelog 数组，全改 v0.5.16 |
| **官网 deploy** | ✅ 成功 |
| **commit push** | ✅ `04d1a25..d8546bb main -> main`（GitHub 中途被墙 reset，重试一次成功） |
| **用户验证** | ✅ 同事确认官网 + 生产 + 测试环境都更新正常 |

### 回滚锚点

```bash
git revert -m 1 04d1a25   # memo 优化 merge commit，只影响 EditorPage.tsx
# 或 Pages Dashboard 选上一个好版本 Promote to production
```

### 这次的最大收获

**我能独立完成 Android 打包了**。之前一直等安卓团队来做，这次发现：
1. 一条 `npm run cap:apk` 到底
2. 环境坑都过了（JAVA_HOME 21、local.properties、assetSyncStamp 手动建目录）
3. 跑之前 commit 干净状态，跑完 `git checkout --` 还原 capacitor 副作用
4. 安卓团队不再需要参与打包环节，除非他们改了 Android 原生代码
