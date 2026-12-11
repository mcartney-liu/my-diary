-- 0024: 修复 auth_rate_limits 的 UNIQUE(scope, window_start) 冲突
-- 不同 IP 在同一分钟桶 → 同 scope='ip' + 同 window_start → UNIQUE 拒绝
-- 正确：按 PRIMARY KEY(key) 去重即可（key = scope:window:IP/email），不需要额外 UNIQUE

DROP TABLE IF EXISTS auth_rate_limits;

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key          TEXT PRIMARY KEY,          -- 'ip:1m:<ip>' / 'ip:day:<ip>' / 'email:10m:<email>'
  scope        TEXT NOT NULL CHECK(scope IN ('ip','email')),
  window_start INTEGER NOT NULL,          -- unix 秒，按窗口大小向下对齐到桶边界
  count        INTEGER NOT NULL DEFAULT 0
);

-- 保留按 window_start 清理过期桶（每小时 cron 跑 window_start < now-86400）
CREATE INDEX IF NOT EXISTS idx_auth_rl_window ON auth_rate_limits(window_start);
