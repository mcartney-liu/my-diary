-- 0023: 验证码发送防护
-- 1) 限流表：同 IP / 同邮箱的滑动窗口
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  -- key = 'ip:' || clientIP || ':' || windowStart 或 'email:' || email || ':' || windowStart
  key         TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK(scope IN ('ip','email')),
  window_start INTEGER NOT NULL,  -- unix seconds (整除窗口大小)
  count       INTEGER NOT NULL DEFAULT 0,
  UNIQUE(scope, window_start)
);

-- 2) 每日发送计数（全局熔断）
CREATE TABLE IF NOT EXISTS auth_send_stats (
  stat_date  TEXT PRIMARY KEY,   -- YYYY-MM-DD
  total      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rl_scope ON auth_rate_limits(scope, window_start);
