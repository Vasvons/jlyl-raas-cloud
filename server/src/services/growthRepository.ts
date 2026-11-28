/**
 * 聚量AI获客 · 浏览器闭环数据层（v1）
 *
 * 覆盖：评论监控任务 → 评论采集 → 规则评分 → 私信任务 → 桌面端浏览器发送
 * 说明：v1 只做「浏览器闭环」，不依赖抖音开放平台任何 API。
 */
import { query, pool } from '../db';
import { decrypt } from '../utils/crypto';
import crypto from 'crypto';

/* ---------------- 类型 ---------------- */

export interface GrowthCommentInput {
  comment_key?: string;
  author_name?: string;
  author_avatar?: string;
  author_profile_url?: string;
  content: string;
  like_count?: number;
  reply_count?: number;
  region?: string;
  comment_time?: string;
  video_url?: string;
  video_title?: string;
  source_keyword?: string;
}

export interface GrowthCommentScore {
  score: number;
  level: 'A' | 'B' | 'C';
  matched: string[];
  summary: string;
  opening: string;
}

/* ---------------- 规则评分（v1，后续可替换为 LLM） ---------------- */

const INTENT_RULES: Array<{ tag: string; words: string[]; weight: number }> = [
  { tag: '价格', words: ['多少钱', '价格', '报价', '费用', '怎么卖', '贵不贵'], weight: 30 },
  { tag: '购买', words: ['怎么买', '求链接', '购买', '下单', '在哪买', '哪里买'], weight: 30 },
  { tag: '联系方式', words: ['微信', '电话', '联系', '私信', '加你', '怎么联系'], weight: 20 },
  { tag: '上门', words: ['上门', '到店', '看现场', '勘测', '安装', '来厂'], weight: 20 },
  { tag: '企业场景', words: ['工厂', '厂区', '车间', '公司', '企业', '批量', '两套', '几套', '工程'], weight: 15 },
  { tag: '对比/售后', words: ['对比', '哪个好', '耐用', '售后', '质保', '维护', '滤芯', '更换'], weight: 10 },
];

export function scoreGrowthComment(content: string): GrowthCommentScore {
  const text = String(content || '');
  let score = 0;
  const matched: string[] = [];
  for (const rule of INTENT_RULES) {
    if (rule.words.some((w) => text.includes(w))) {
      score += rule.weight;
      matched.push(rule.tag);
    }
  }
  score = Math.min(100, score);
  const level: 'A' | 'B' | 'C' = score >= 80 ? 'A' : score >= 60 ? 'B' : 'C';
  const summary = matched.length
    ? `命中 ${matched.join(' / ')}；${level === 'A' ? '高意向，建议优先触达' : level === 'B' ? '有明确需求，可先建立信任' : '意向较弱，可低频养客'}`
    : '未命中明确需求词，建议人工复核';
  const opening = matched.length
    ? `看到你在评论区问「${matched[0]}」，我们工厂直供、支持实地验厂。方便说下使用场景和大概人数吗？我先给你算个方案。`
    : '看到你在评论区留言，我们这边有相关的产品资料和案例，需要的话我发你参考。';
  return { score, level, matched, summary, opening };
}

function makeCommentKey(input: GrowthCommentInput): string {
  if (input.comment_key) return String(input.comment_key).slice(0, 120);
  return crypto
    .createHash('sha1')
    .update(`${input.author_name || ''}|${input.content || ''}`)
    .digest('hex')
    .slice(0, 32);
}

/* ---------------- 账号 ---------------- */

export async function listGrowthAccounts(userId: number) {
  const result = await query(
    `SELECT id, platform, account_name, avatar_url, status, health_status,
            daily_limit, last_query_count, last_used_at, created_at
     FROM platform_auth
     WHERE platform = 'dy'
       AND platform_type = 'growth'
       AND user_id = $1::text
     ORDER BY created_at DESC`,
    [String(userId)],
  );
  return result.rows;
}

/** Growth 模块独立绑定抖音账号（platform_type='growth'，内容中枢不可见） */
export async function createGrowthAccount(
  userId: number,
  input: {
    platform?: string;
    account_name: string;
    storage_state: any;
    avatar_url?: string;
    expires_at?: string;
  },
) {
  const result = await query(
    `INSERT INTO platform_auth
       (user_id, platform, account_name, storage_state, avatar_url, expires_at, platform_type, status)
     VALUES ($1::text, $2, $3, $4, $5, $6, 'growth', 'active')
     RETURNING id, platform, account_name, avatar_url, status, health_status, created_at`,
    [
      String(userId),
      input.platform || 'dy',
      input.account_name || '抖音账号',
      typeof input.storage_state === 'string' ? input.storage_state : JSON.stringify(input.storage_state),
      input.avatar_url || '',
      input.expires_at || null,
    ],
  );
  return result.rows[0];
}

export async function updateGrowthAccount(
  userId: number,
  accountId: number,
  input: {
    account_name?: string;
    storage_state?: any;
    avatar_url?: string;
    expires_at?: string;
    status?: string;
    health_status?: string;
  },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.account_name !== undefined) push('account_name', input.account_name);
  if (input.storage_state !== undefined) {
    push('storage_state', typeof input.storage_state === 'string' ? input.storage_state : JSON.stringify(input.storage_state));
  }
  if (input.avatar_url !== undefined) push('avatar_url', input.avatar_url);
  if (input.expires_at !== undefined) push('expires_at', input.expires_at || null);
  if (input.status !== undefined) push('status', input.status);
  if (input.health_status !== undefined) push('health_status', input.health_status);
  params.push(accountId, String(userId));
  const result = await query(
    `UPDATE platform_auth SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}::text AND platform_type = 'growth'
     RETURNING id, platform, account_name, avatar_url, status, health_status, created_at`,
    params,
  );
  return result.rows[0] || null;
}

export async function deleteGrowthAccount(userId: number, accountId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 任务保留，但解除账号引用，避免外键阻塞解绑
    await client.query(
      `UPDATE growth_comment_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(
      `UPDATE growth_dm_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    const result = await client.query(
      `DELETE FROM platform_auth
       WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'
       RETURNING id`,
      [accountId, String(userId)],
    );
    await client.query('COMMIT');
    return Boolean(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 评论监控任务 ---------------- */

export async function createCommentTask(
  userId: number,
  input: {
    name: string;
    target_type?: string;
    target_url?: string;
    keyword?: string;
    keywords?: string[];
    benchmarks?: string[];
    scope_industry?: string;
    scope_region?: string;
    needs?: string;
    search_mode?: string;
    video_limit?: number;
    comments_per_video?: number;
    ai_profile?: any;
    account_id?: number;
    max_comments?: number;
  },
) {
  // 未指定账号时自动取第一个 Growth 抖音账号，避免任务下发后无登录态可用
  let accountId = input.account_id;
  if (!accountId) {
    const accounts = await listGrowthAccounts(userId);
    accountId = accounts[0]?.id;
  }
  const result = await query(
    `INSERT INTO growth_comment_task
       (user_id, name, target_type, target_url, keyword, keywords, benchmarks,
        scope_industry, scope_region, needs, search_mode, video_limit, comments_per_video,
        ai_profile, account_id, max_comments, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'draft')
     RETURNING *`,
    [
      userId,
      input.name,
      input.target_type || 'search',
      input.target_url || null,
      input.keyword || null,
      JSON.stringify(input.keywords || []),
      JSON.stringify(input.benchmarks || []),
      input.scope_industry || null,
      input.scope_region || null,
      input.needs || null,
      input.search_mode || 'keyword',
      Math.max(1, Math.min(50, Number(input.video_limit) || 10)),
      Math.max(10, Math.min(200, Number(input.comments_per_video) || 50)),
      input.ai_profile ? JSON.stringify(input.ai_profile) : null,
      accountId || null,
      Math.max(1, Math.min(2000, Number(input.max_comments) || 300)),
    ],
  );
  return result.rows[0];
}

export async function listCommentTasks(userId: number) {
  const result = await query(
    `SELECT t.*,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id) AS comment_count,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id AND c.intent_level = 'A') AS a_count
     FROM growth_comment_task t
     WHERE t.user_id = $1
     ORDER BY t.created_at DESC
     LIMIT 100`,
    [userId],
  );
  return result.rows;
}

export async function runCommentTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'pending', error_msg = NULL, updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('draft', 'done', 'failed')
     RETURNING *`,
    [taskId, userId],
  );
  return result.rows[0] || null;
}

export async function cancelCommentTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'running')
     RETURNING *`,
    [taskId, userId],
  );
  return result.rows[0] || null;
}

/** 桌面端领取采集任务（含账号登录态与代理） */
export async function dequeueCommentTask(userId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 回收超时任务（Worker 崩溃/断网）
    await client.query(
      `UPDATE growth_comment_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '20 minutes'`,
    );
    const result = await client.query(
      `WITH picked AS (
         UPDATE growth_comment_task
         SET status = 'running', last_run_at = NOW(), updated_at = NOW(), error_msg = NULL
         WHERE id = (
           SELECT id FROM growth_comment_task
           WHERE status = 'pending' AND user_id = $1
           ORDER BY created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *
       )
       SELECT p.*,
              pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM picked p
       LEFT JOIN platform_auth pa ON pa.id = p.account_id
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id`,
      [userId],
    );
    await client.query('COMMIT');
    const row = result.rows[0];
    if (!row) return null;
    let proxy = null;
    if (row.proxy_endpoint) {
      let password = row.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
    }
    delete row.proxy_password;
    return { ...row, account_proxy: proxy };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Worker 回写采集结果 + 评论入库（含规则评分、去重） */
export async function completeCommentTask(
  userId: number,
  taskId: number,
  payload: { status: 'done' | 'failed'; error_msg?: string; comments?: GrowthCommentInput[] },
) {
  const client = await pool.connect();
  let inserted = 0;
  let updated = 0;
  try {
    await client.query('BEGIN');
    const taskRow = await client.query(
      `SELECT * FROM growth_comment_task WHERE id = $1 AND user_id = $2`,
      [taskId, userId],
    );
    if (!taskRow.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    const task = taskRow.rows[0];

    if (payload.status === 'done' && Array.isArray(payload.comments)) {
      for (const item of payload.comments) {
        const content = String(item.content || '').trim();
        if (!content) continue;
        const key = makeCommentKey(item);
        const scored = scoreGrowthComment(content);
        const result = await client.query(
          `INSERT INTO growth_comment
             (user_id, task_id, platform, video_url, video_title, source_keyword, comment_key,
              author_name, author_avatar, author_profile_url, content, like_count, reply_count,
              region, comment_time, intent_score, intent_level, matched_keywords, demand_summary)
           VALUES ($1,$2,'dy',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           ON CONFLICT (user_id, platform, comment_key)
           DO UPDATE SET
             task_id = EXCLUDED.task_id,
             video_url = EXCLUDED.video_url,
             video_title = EXCLUDED.video_title,
             source_keyword = EXCLUDED.source_keyword,
             like_count = EXCLUDED.like_count,
             reply_count = EXCLUDED.reply_count,
             content = EXCLUDED.content,
             intent_score = EXCLUDED.intent_score,
             intent_level = EXCLUDED.intent_level,
             matched_keywords = EXCLUDED.matched_keywords,
             demand_summary = EXCLUDED.demand_summary
           RETURNING (xmax = 0) AS inserted`,
          [
            userId,
            taskId,
            item.video_url || task.target_url || null,
            item.video_title || '',
            item.source_keyword || '',
            key,
            item.author_name || '抖音用户',
            item.author_avatar || '',
            item.author_profile_url || '',
            content,
            Number(item.like_count) || 0,
            Number(item.reply_count) || 0,
            item.region || '',
            item.comment_time || '',
            scored.score,
            scored.level,
            JSON.stringify(scored.matched),
            scored.summary,
          ],
        );
        if (result.rows[0]?.inserted) inserted += 1;
        else updated += 1;
      }
    }

    await client.query(
      `UPDATE growth_comment_task
       SET status = $3, error_msg = $4, updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [taskId, userId, payload.status, payload.error_msg || null],
    );
    await client.query('COMMIT');
    return { inserted, updated };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 评论列表 ---------------- */

export async function listComments(
  userId: number,
  filters: { taskId?: number; level?: string; status?: string; limit?: number },
) {
  const params: any[] = [userId];
  const where: string[] = ['user_id = $1'];
  if (filters.taskId) {
    params.push(filters.taskId);
    where.push(`task_id = $${params.length}`);
  }
  if (filters.level && ['A', 'B', 'C'].includes(filters.level)) {
    params.push(filters.level);
    where.push(`intent_level = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(500, Number(filters.limit) || 200)));
  const result = await query(
    `SELECT * FROM growth_comment
     WHERE ${where.join(' AND ')}
     ORDER BY intent_score DESC, created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

/* ---------------- 私信任务 ---------------- */

export async function createDmTask(
  userId: number,
  commentId: number,
  input: { content?: string; account_id?: number },
) {
  const commentResult = await query(
    `SELECT c.*, t.account_id AS task_account_id
     FROM growth_comment c
     LEFT JOIN growth_comment_task t ON t.id = c.task_id
     WHERE c.id = $1 AND c.user_id = $2`,
    [commentId, userId],
  );
  const comment = commentResult.rows[0];
  if (!comment) return { error: '评论不存在' as const };

  const existing = await query(
    `SELECT * FROM growth_dm_task
     WHERE user_id = $1 AND comment_id = $2 AND status IN ('pending_approval','approved','sending','sent')
     ORDER BY created_at DESC LIMIT 1`,
    [userId, commentId],
  );
  if (existing.rows[0]) return { task: existing.rows[0], existed: true };

  const scored = scoreGrowthComment(comment.content);
  const content = String(input.content || scored.opening).trim();
  const accountId = input.account_id || comment.task_account_id || null;
  const result = await query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_name, lead_profile_url, platform, account_id, content, status)
     VALUES ($1,$2,$3,$4,'dy',$5,$6,'pending_approval')
     RETURNING *`,
    [userId, commentId, comment.author_name || '抖音用户', comment.author_profile_url || '', accountId, content],
  );
  await query(
    `UPDATE growth_comment SET status = 'queued' WHERE id = $1 AND user_id = $2`,
    [commentId, userId],
  );
  return { task: result.rows[0], existed: false };
}

export async function listDmTasks(userId: number) {
  const result = await query(
    `SELECT d.*, c.content AS comment_content, c.intent_level, c.intent_score
     FROM growth_dm_task d
     LEFT JOIN growth_comment c ON c.id = d.comment_id
     WHERE d.user_id = $1
     ORDER BY d.created_at DESC
     LIMIT 200`,
    [userId],
  );
  return result.rows;
}

const DM_DAILY_CAP = 20;

export async function approveDmTask(userId: number, taskId: number) {
  const taskResult = await query(
    `SELECT * FROM growth_dm_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  const task = taskResult.rows[0];
  if (!task) return { error: '任务不存在' as const };
  if (task.status !== 'pending_approval') return { error: `当前状态不可确认：${task.status}` as const };
  if (!task.account_id) return { error: '未绑定发送账号' as const };

  const capResult = await query(
    `SELECT COUNT(*)::int AS sent FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2 AND status = 'sent'
       AND sent_at::date = CURRENT_DATE`,
    [userId, task.account_id],
  );
  if ((capResult.rows[0]?.sent || 0) >= DM_DAILY_CAP) {
    return { error: `该账号今日私信已达上限（${DM_DAILY_CAP} 条），请明日再试或更换账号` as const };
  }

  const result = await query(
    `UPDATE growth_dm_task SET status = 'approved', updated_at = NOW(), error_msg = NULL
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [taskId, userId],
  );
  return { task: result.rows[0] };
}

export async function cancelDmTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_dm_task SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'pending_approval'
     RETURNING *`,
    [taskId, userId],
  );
  return result.rows[0] || null;
}

/** 桌面端领取私信任务（含账号登录态与代理） */
export async function dequeueDmTask(userId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE growth_dm_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'sending' AND updated_at < NOW() - INTERVAL '10 minutes'`,
    );
    const result = await client.query(
      `WITH picked AS (
         UPDATE growth_dm_task
         SET status = 'sending', updated_at = NOW(), error_msg = NULL
         WHERE id = (
           SELECT id FROM growth_dm_task
           WHERE status = 'approved' AND user_id = $1
           ORDER BY created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *
       )
       SELECT p.*,
              pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM picked p
       LEFT JOIN platform_auth pa ON pa.id = p.account_id
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id`,
      [userId],
    );
    await client.query('COMMIT');
    const row = result.rows[0];
    if (!row) return null;
    let proxy = null;
    if (row.proxy_endpoint) {
      let password = row.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
    }
    delete row.proxy_password;
    return { ...row, account_proxy: proxy };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function completeDmTask(
  userId: number,
  taskId: number,
  payload: { status: 'sent' | 'failed'; error_msg?: string },
) {
  const result = await query(
    `UPDATE growth_dm_task
     SET status = $3, error_msg = $4, sent_at = CASE WHEN $3 = 'sent' THEN NOW() ELSE sent_at END, updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId, payload.status, payload.error_msg || null],
  );
  if (result.rows[0] && payload.status === 'sent') {
    const task = result.rows[0];
    await query(
      `UPDATE growth_comment SET status = 'dm_sent' WHERE id = $1 AND user_id = $2`,
      [task.comment_id, userId],
    );
  }
  return result.rows[0] || null;
}

export async function getDmStats(userId: number) {
  const result = await query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending,
       COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
       COUNT(*) FILTER (WHERE status = 'sending')::int AS sending,
       COUNT(*) FILTER (WHERE status = 'sent' AND sent_at::date = CURRENT_DATE)::int AS sent_today,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
     FROM growth_dm_task WHERE user_id = $1`,
    [userId],
  );
  return result.rows[0];
}
