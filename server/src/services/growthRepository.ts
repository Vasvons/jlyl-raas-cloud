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

/** 单账号每日私信上限（含自动私信与线索回复） */
const DM_DAILY_CAP = 20;

const RISK_PATTERN = /频繁|验证码|安全验证|操作过于频繁|访问异常|请求异常|限制|风控/;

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
    `SELECT pa.id, pa.platform, pa.account_name, pa.avatar_url, pa.status, pa.health_status,
            pa.daily_limit, pa.last_query_count, pa.last_used_at, pa.created_at,
            pa.growth_agent_id, ga.name AS agent_name, pa.platform_type,
            pa.run_device_id, gd.device_name AS run_device_name,
            pa.lease_device_id, pa.lease_expires_at,
            w.enabled AS watch_enabled, w.interval_minutes AS watch_interval,
            w.last_check_at AS watch_last_check_at, w.status AS watch_status
     FROM platform_auth pa
     LEFT JOIN growth_watch_state w ON w.account_id = pa.id
     LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
     LEFT JOIN growth_device gd ON gd.machine_id = pa.run_device_id AND gd.user_id = $1::int
     WHERE pa.platform IN ('dy', 'xhs')
       AND pa.platform_type = 'growth'
       AND pa.user_id = $1
     ORDER BY pa.created_at DESC`,
    [String(userId)],
  );
  return result.rows;
}

/* ---------------- 运行设备（每台电脑的账号上限 / 独占租约） ---------------- */

/** 设备超过该时长无心跳即视为离线 */
export const DEVICE_ONLINE_MS = 2 * 60 * 1000;
/** 账号独占租约时长（分钟） */
export const ACCOUNT_LEASE_MINUTES = 3;

export const GROWTH_DEVICE_DEFAULTS = { dy_limit: 3, xhs_limit: 2, browser_limit: 3 };

/** 注册设备 / 刷新心跳（幂等） */
export async function ensureGrowthDevice(
  userId: number,
  machineId: string,
  deviceName?: string,
  machineInfo?: any,
) {
  const result = await query(
    `INSERT INTO growth_device (user_id, machine_id, device_name, machine_info, last_heartbeat_at, updated_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (user_id, machine_id)
     DO UPDATE SET
       last_heartbeat_at = NOW(),
       updated_at = NOW(),
       device_name = COALESCE(EXCLUDED.device_name, growth_device.device_name),
       machine_info = COALESCE(EXCLUDED.machine_info, growth_device.machine_info)
     RETURNING *`,
    [userId, machineId, deviceName || null, machineInfo ? JSON.stringify(machineInfo) : null],
  );
  return result.rows[0];
}

/** 设备列表：含负责业务员、在线状态与各平台已分配账号数 */
export async function listGrowthDevices(userId: number) {
  const devices = await query(
    `SELECT d.*, ga.name AS agent_name
     FROM growth_device d
     LEFT JOIN growth_agent ga ON ga.id = d.agent_id
     WHERE d.user_id = $1
     ORDER BY d.created_at ASC`,
    [userId],
  );
  const counts = await query(
    `SELECT run_device_id, platform, COUNT(*)::int AS count
     FROM platform_auth
     WHERE user_id = $1::text AND platform_type = 'growth' AND run_device_id IS NOT NULL
     GROUP BY run_device_id, platform`,
    [String(userId)],
  );
  return devices.rows.map((d: any) => {
    const dy = counts.rows.find((c: any) => c.run_device_id === d.machine_id && c.platform === 'dy');
    const xhs = counts.rows.find((c: any) => c.run_device_id === d.machine_id && c.platform === 'xhs');
    const last = d.last_heartbeat_at ? new Date(d.last_heartbeat_at).getTime() : 0;
    return {
      ...d,
      dy_count: dy?.count || 0,
      xhs_count: xhs?.count || 0,
      online: Boolean(last && Date.now() - last < DEVICE_ONLINE_MS),
    };
  });
}

/** 更新设备名称 / 各平台上限 / 启停 / 负责业务员（严格一对一） */
export async function updateGrowthDevice(
  userId: number,
  deviceId: number,
  input: {
    device_name?: string;
    dy_limit?: number;
    xhs_limit?: number;
    browser_limit?: number;
    status?: string;
    agent_id?: number | null;
  },
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const devRes = await client.query(
      `SELECT * FROM growth_device WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [deviceId, userId],
    );
    const device = devRes.rows[0];
    if (!device) {
      await client.query('ROLLBACK');
      return { error: '设备不存在' as const };
    }

    let nextAgentId: number | null | undefined = undefined;
    if (input.agent_id !== undefined) {
      nextAgentId = input.agent_id === null ? null : Number(input.agent_id);
      if (nextAgentId !== null) {
        const agentRes = await client.query(
          `SELECT id, name FROM growth_agent WHERE id = $1 AND user_id = $2`,
          [nextAgentId, userId],
        );
        if (!agentRes.rows[0]) {
          await client.query('ROLLBACK');
          return { error: '业务员不存在' as const };
        }
        const otherRes = await client.query(
          `SELECT device_name, machine_id FROM growth_device
           WHERE user_id = $1 AND agent_id = $2 AND id <> $3`,
          [userId, nextAgentId, deviceId],
        );
        if (otherRes.rows[0]) {
          const other = otherRes.rows[0];
          await client.query('ROLLBACK');
          return {
            error: `该业务员已负责设备「${other.device_name || String(other.machine_id).slice(0, 10)}」，一位业务员只能负责一台设备` as const,
          };
        }
      } else {
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS count FROM platform_auth
           WHERE user_id = $1::text AND platform_type = 'growth' AND run_device_id = $2`,
          [String(userId), device.machine_id],
        );
        const count = Number(countRes.rows[0]?.count || 0);
        if (count > 0) {
          await client.query('ROLLBACK');
          return {
            error: `该设备还有 ${count} 个账号，请先在「获客账号」把账号移到其他设备或解除绑定，再解除业务员` as const,
          };
        }
      }
    }

    const sets: string[] = ['updated_at = NOW()'];
    const params: any[] = [];
    const push = (sql: string, value: any) => {
      params.push(value);
      sets.push(`${sql} = $${params.length}`);
    };
    if (input.device_name !== undefined) push('device_name', String(input.device_name).slice(0, 64));
    if (input.dy_limit !== undefined) push('dy_limit', Math.max(0, Math.min(50, Number(input.dy_limit) || 0)));
    if (input.xhs_limit !== undefined) push('xhs_limit', Math.max(0, Math.min(50, Number(input.xhs_limit) || 0)));
    if (input.browser_limit !== undefined) {
      push('browser_limit', Math.max(1, Math.min(10, Number(input.browser_limit) || 1)));
    }
    if (input.status !== undefined) push('status', input.status === 'paused' ? 'paused' : 'active');
    if (nextAgentId !== undefined) push('agent_id', nextAgentId);
    params.push(deviceId, userId);
    const result = await client.query(
      `UPDATE growth_device SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND user_id = $${params.length}
       RETURNING *`,
      params,
    );

    // 设备换业务员时，设备上的账号同步归属新业务员；解除业务员时账号一并解绑
    if (nextAgentId !== undefined && nextAgentId !== device.agent_id) {
      await client.query(
        `UPDATE platform_auth
         SET growth_agent_id = $1, lease_device_id = NULL, lease_expires_at = NULL
         WHERE user_id = $2::text AND platform_type = 'growth' AND run_device_id = $3`,
        [nextAgentId, String(userId), device.machine_id],
      );
    }

    await client.query('COMMIT');
    return { device: result.rows[0] };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 手动指定账号的运行设备（null = 未分配，不执行任务）。
 * 账号归属业务员跟随设备：绑定设备即归属该设备的业务员。
 */
export async function bindAccountDevice(userId: number, accountId: number, machineId: string | null) {
  const accRes = await query(
    `SELECT id, platform, run_device_id, lease_device_id, lease_expires_at FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  const acc = accRes.rows[0];
  if (!acc) return { error: '账号不存在' as const };

  if (!machineId) {
    await query(
      `UPDATE platform_auth
       SET run_device_id = NULL, growth_agent_id = NULL,
           lease_device_id = NULL, lease_expires_at = NULL
       WHERE id = $1`,
      [accountId],
    );
    return { account: { id: acc.id, run_device_id: null, growth_agent_id: null } };
  }

  const devRes = await query(
    `SELECT * FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
    [userId, machineId],
  );
  const device = devRes.rows[0];
  if (!device) return { error: '设备不存在或已停用，请先在该电脑启动一次浏览器 Worker 完成注册' as const };
  if (!device.agent_id) return { error: '该设备还未绑定业务员，请先在「获客账号 → 运行设备」为设备指定业务员' as const };

  if (
    acc.lease_device_id &&
    acc.lease_device_id !== machineId &&
    acc.lease_expires_at &&
    new Date(acc.lease_expires_at).getTime() > Date.now()
  ) {
    return { error: '该账号正在其他设备执行任务，请等任务结束后再切换设备' as const };
  }

  if (acc.run_device_id !== machineId) {
    const countRes = await query(
      `SELECT COUNT(*)::int AS count FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND run_device_id = $2 AND platform = $3`,
      [String(userId), machineId, acc.platform],
    );
    const limit = acc.platform === 'xhs' ? Number(device.xhs_limit ?? 2) : Number(device.dy_limit ?? 3);
    if (Number(countRes.rows[0]?.count || 0) >= limit) {
      const label = acc.platform === 'xhs' ? '小红书' : '抖音';
      return { error: `该设备${label}账号已达上限（${limit} 个），请换一台设备或调整该设备上限` as const };
    }
  }

  const result = await query(
    `UPDATE platform_auth
     SET run_device_id = $2, growth_agent_id = $3,
         lease_device_id = NULL, lease_expires_at = NULL
     WHERE id = $1
     RETURNING id, run_device_id, growth_agent_id`,
    [accountId, machineId, device.agent_id],
  );
  return { account: result.rows[0] };
}

/**
 * 领取账号的独占租约。
 * 严格模式：账号必须已绑定本设备，且账号归属本设备的业务员。
 */
async function claimAccountForDevice(
  client: any,
  userId: number,
  accountId: number,
  machineId: string,
): Promise<boolean> {
  if (!machineId) return true; // 旧版桌面端未上报设备标识，保持兼容
  const devRes = await client.query(
    `SELECT agent_id FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
    [userId, machineId],
  );
  const device = devRes.rows[0];
  if (!device?.agent_id) return false;

  const accRes = await client.query(
    `SELECT id, run_device_id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  const acc = accRes.rows[0];
  if (!acc) return false;
  if (acc.run_device_id !== machineId) return false;
  if (Number(acc.growth_agent_id) !== Number(device.agent_id)) return false;

  const claim = await client.query(
    `UPDATE platform_auth
     SET lease_device_id = $3,
         lease_expires_at = NOW() + ($4 || ' minutes')::interval
     WHERE id = $1 AND user_id = $2::text
       AND run_device_id = $3 AND growth_agent_id = $5
       AND (lease_device_id IS NULL OR lease_device_id = $3 OR lease_expires_at < NOW())
     RETURNING id`,
    [accountId, String(userId), machineId, ACCOUNT_LEASE_MINUTES, device.agent_id],
  );
  return claim.rowCount > 0;
}

/* ---------------- 业务员智能体 ---------------- */

export async function listGrowthAgents(userId: number) {
  const agents = await query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth') AS account_count,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth' AND pa.platform = 'dy') AS dy_count,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth' AND pa.platform = 'xhs') AS xhs_count,
            (SELECT COUNT(*)::int FROM growth_lead l WHERE l.agent_id = a.id AND l.user_id = a.user_id) AS lead_count,
            d.id AS device_id, d.machine_id AS device_machine_id, d.device_name,
            d.dy_limit, d.xhs_limit, d.last_heartbeat_at, d.status AS device_status
     FROM growth_agent a
     LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
     WHERE a.user_id = $1
     ORDER BY a.created_at ASC`,
    [userId],
  );
  const accounts = await query(
    `SELECT id, account_name, avatar_url, health_status, growth_agent_id, platform, run_device_id
     FROM platform_auth
     WHERE platform IN ('dy', 'xhs') AND platform_type = 'growth' AND user_id = $1::text
     ORDER BY created_at DESC`,
    [String(userId)],
  );
  const now = Date.now();
  return agents.rows.map((agent: any) => {
    const last = agent.last_heartbeat_at ? new Date(agent.last_heartbeat_at).getTime() : 0;
    return {
      ...agent,
      device: agent.device_id
        ? {
            id: agent.device_id,
            machine_id: agent.device_machine_id,
            device_name: agent.device_name,
            dy_limit: Number(agent.dy_limit ?? 3),
            xhs_limit: Number(agent.xhs_limit ?? 2),
            status: agent.device_status,
            last_heartbeat_at: agent.last_heartbeat_at,
            online: Boolean(last && now - last < DEVICE_ONLINE_MS),
          }
        : null,
      accounts: accounts.rows.filter((a: any) => a.growth_agent_id === agent.id),
    };
  });
}

export async function createGrowthAgent(
  userId: number,
  input: {
    name: string;
    role?: string;
    style?: string[];
    intro?: string;
    limits?: string;
    daily_limit?: number;
    channels?: string[];
    bind_knowledge?: boolean;
    bind_product?: boolean;
    status?: string;
  },
) {
  const result = await query(
    `INSERT INTO growth_agent
       (user_id, name, role, style, intro, limits, daily_limit, channels,
        bind_knowledge, bind_product, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *`,
    [
      userId,
      String(input.name || '新业务员').slice(0, 64),
      input.role || '',
      JSON.stringify(input.style || []),
      input.intro || '',
      input.limits || '',
      Math.max(1, Math.min(1000, Number(input.daily_limit) || 50)),
      JSON.stringify(input.channels || ['抖音私信']),
      input.bind_knowledge !== false,
      input.bind_product === true,
      input.status === 'paused' ? 'paused' : 'active',
    ],
  );
  return result.rows[0];
}

export async function updateGrowthAgent(
  userId: number,
  agentId: number,
  input: {
    name?: string;
    role?: string;
    style?: string[];
    intro?: string;
    limits?: string;
    daily_limit?: number;
    channels?: string[];
    bind_knowledge?: boolean;
    bind_product?: boolean;
    status?: string;
  },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.name !== undefined) push('name', String(input.name).slice(0, 64));
  if (input.role !== undefined) push('role', String(input.role).slice(0, 128));
  if (input.style !== undefined) push('style', JSON.stringify(input.style));
  if (input.intro !== undefined) push('intro', String(input.intro));
  if (input.limits !== undefined) push('limits', String(input.limits));
  if (input.daily_limit !== undefined) {
    push('daily_limit', Math.max(1, Math.min(1000, Number(input.daily_limit) || 50)));
  }
  if (input.channels !== undefined) push('channels', JSON.stringify(input.channels));
  if (input.bind_knowledge !== undefined) push('bind_knowledge', Boolean(input.bind_knowledge));
  if (input.bind_product !== undefined) push('bind_product', Boolean(input.bind_product));
  if (input.status !== undefined) push('status', input.status === 'paused' ? 'paused' : 'active');
  params.push(agentId, userId);
  const result = await query(
    `UPDATE growth_agent SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

export async function deleteGrowthAgent(userId: number, agentId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE platform_auth SET growth_agent_id = NULL
       WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
      [agentId, String(userId)],
    );
    const result = await client.query(
      `DELETE FROM growth_agent WHERE id = $1 AND user_id = $2 RETURNING id`,
      [agentId, userId],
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

/**
 * 保存业务员分管账号（全量覆盖该业务员下的账号）。
 * 严格设备模式：账号必须绑定到该业务员负责的设备，账号上限即设备上限。
 * 取消勾选的账号会同时解除业务员与设备绑定（不再执行任务）。
 */
export async function bindAgentAccounts(userId: number, agentId: number, accountIds: number[]) {
  const agent = await query(`SELECT id FROM growth_agent WHERE id = $1 AND user_id = $2`, [agentId, userId]);
  if (!agent.rows[0]) return { error: '业务员不存在' as const };

  const deviceRes = await query(
    `SELECT * FROM growth_device WHERE user_id = $1 AND agent_id = $2`,
    [userId, agentId],
  );
  const device = deviceRes.rows[0];
  if (!device) {
    return { error: '该业务员还没有负责设备，请先在「获客账号 → 运行设备」为设备指定业务员' as const };
  }

  const ids = Array.from(new Set((Array.isArray(accountIds) ? accountIds : []).map(Number).filter(Boolean)));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (ids.length > 0) {
      const selectedRes = await client.query(
        `SELECT id, account_name, platform, run_device_id FROM platform_auth
         WHERE id = ANY($1::int[]) AND user_id = $2::text
           AND platform IN ('dy', 'xhs') AND platform_type = 'growth'
         FOR UPDATE`,
        [ids, String(userId)],
      );
      if (selectedRes.rows.length !== ids.length) {
        await client.query('ROLLBACK');
        return { error: '部分账号不存在或不属于获客账号' as const };
      }
      const conflict = selectedRes.rows.filter(
        (a: any) => a.run_device_id && a.run_device_id !== device.machine_id,
      );
      if (conflict.length > 0) {
        await client.query('ROLLBACK');
        return {
          error: `账号「${conflict.map((a: any) => a.account_name).join('、')}」正在其他设备上运行，请先在「获客账号」调整设备` as const,
        };
      }
      const dyCount = selectedRes.rows.filter((a: any) => a.platform === 'dy').length;
      const xhsCount = selectedRes.rows.filter((a: any) => a.platform === 'xhs').length;
      if (dyCount > Number(device.dy_limit ?? 3)) {
        await client.query('ROLLBACK');
        return { error: `该设备抖音账号上限为 ${device.dy_limit ?? 3} 个，当前选择 ${dyCount} 个` as const };
      }
      if (xhsCount > Number(device.xhs_limit ?? 2)) {
        await client.query('ROLLBACK');
        return { error: `该设备小红书账号上限为 ${device.xhs_limit ?? 2} 个，当前选择 ${xhsCount} 个` as const };
      }
    }

    // 取消勾选的账号：解除业务员与设备（不再执行任务）
    await client.query(
      `UPDATE platform_auth
       SET growth_agent_id = NULL, run_device_id = NULL,
           lease_device_id = NULL, lease_expires_at = NULL
       WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'
         AND NOT (id = ANY($3::int[]))`,
      [agentId, String(userId), ids],
    );
    if (ids.length > 0) {
      await client.query(
        `UPDATE platform_auth
         SET growth_agent_id = $1, run_device_id = $2,
             lease_device_id = NULL, lease_expires_at = NULL
         WHERE id = ANY($3::int[]) AND user_id = $4::text
           AND platform IN ('dy', 'xhs') AND platform_type = 'growth'`,
        [agentId, device.machine_id, ids, String(userId)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const accounts = await query(
    `SELECT id, account_name, avatar_url, health_status FROM platform_auth
     WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'
     ORDER BY created_at DESC`,
    [agentId, String(userId)],
  );
  return { accounts: accounts.rows };
}

/** 取账号归属的业务员（用于 AI 回复风格与开场白） */
export async function getGrowthAgentForAccount(userId: number, accountId: number) {
  const result = await query(
    `SELECT ga.* FROM growth_agent ga
     JOIN platform_auth pa ON pa.growth_agent_id = ga.id
     WHERE pa.id = $1 AND pa.user_id = $2::text AND pa.platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  return result.rows[0] || null;
}

/**
 * Growth 模块独立绑定平台账号（platform_type='growth'，其他模块不可见、不可接入）。
 * 严格设备模式：必须上报本机 machine_id，账号直接归属该设备的业务员，并受设备账号上限约束。
 */
export async function createGrowthAccount(
  userId: number,
  input: {
    platform?: string;
    account_name: string;
    storage_state: any;
    avatar_url?: string;
    expires_at?: string;
    machine_id?: string;
  },
) {
  let runDeviceId: string | null = null;
  let agentId: number | null = null;
  const platformKey = input.platform === 'xhs' ? 'xhs' : 'dy';
  const machineId = String(input.machine_id || '').slice(0, 128);

  if (machineId) {
    const devRes = await query(
      `SELECT * FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
      [userId, machineId],
    );
    const device = devRes.rows[0];
    if (!device) return { error: '本机尚未注册设备，请先启动浏览器闭环 Worker 再绑定账号' as const };
    if (!device.agent_id) {
      return { error: '本机设备还未绑定业务员，请先到「获客账号 → 运行设备」为该设备指定业务员' as const };
    }
    const countRes = await query(
      `SELECT COUNT(*)::int AS count FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND run_device_id = $2 AND platform = $3`,
      [String(userId), machineId, platformKey],
    );
    const limit = platformKey === 'xhs' ? Number(device.xhs_limit ?? 2) : Number(device.dy_limit ?? 3);
    if (Number(countRes.rows[0]?.count || 0) >= limit) {
      const label = platformKey === 'xhs' ? '小红书' : '抖音';
      return { error: `本机${label}账号已达上限（${limit} 个），请调整设备上限或换一台电脑` as const };
    }
    runDeviceId = machineId;
    agentId = Number(device.agent_id);
  }

  const result = await query(
    `INSERT INTO platform_auth
       (user_id, platform, account_name, storage_state, avatar_url, expires_at, platform_type, status,
        run_device_id, growth_agent_id)
     VALUES ($1::text, $2, $3, $4, $5, $6, 'growth', 'active', $7, $8)
     RETURNING id, platform, platform_type, account_name, avatar_url, status, health_status,
               run_device_id, growth_agent_id, created_at`,
    [
      String(userId),
      platformKey,
      input.account_name || (platformKey === 'xhs' ? '小红书账号' : '抖音账号'),
      typeof input.storage_state === 'string' ? input.storage_state : JSON.stringify(input.storage_state),
      input.avatar_url || '',
      input.expires_at || null,
      runDeviceId,
      agentId,
    ],
  );
  const account = result.rows[0];
  if (account && account.platform === 'dy') {
    await query(
      `INSERT INTO growth_watch_state (account_id, user_id, enabled, interval_minutes)
       VALUES ($1, $2, true, 10)
       ON CONFLICT (account_id) DO NOTHING`,
      [account.id, userId],
    );
  }
  return { account };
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
     RETURNING id, platform, platform_type, account_name, avatar_url, status, health_status, created_at`,
    params,
  );
  return result.rows[0] || null;
}

/**
 * 解绑获客账号（仅限本模块 platform_type='growth' 的账号）。
 * 模块之间完全独立，不会删除或影响其他模块的账号。
 */
export async function deleteGrowthAccount(userId: number, accountId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const accRes = await client.query(
      `SELECT id FROM platform_auth
       WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'
       FOR UPDATE`,
      [accountId, String(userId)],
    );
    if (!accRes.rows[0]) {
      await client.query('ROLLBACK');
      return { found: false, downgraded: false };
    }
    // 任务保留，但解除账号引用，避免外键阻塞解绑
    await client.query(
      `UPDATE growth_comment_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(
      `UPDATE growth_dm_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(
      `UPDATE growth_comment SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(`DELETE FROM growth_watch_state WHERE account_id = $1`, [accountId]);
    await client.query(`DELETE FROM platform_auth WHERE id = $1`, [accountId]);
    await client.query('COMMIT');
    return { found: true, downgraded: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 评论监控任务 ---------------- */

/**
 * 创建评论监控任务。
 * - 不传 agent_id / account_id：进入任务池（status='pool'），等待派单
 * - 指定 agent_id：该业务员名下所有抖音账号各建一条任务，共享 batch_id（兼容旧接口）
 * - 指定 account_id：单账号草稿任务
 */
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
    agent_id?: number;
    max_comments?: number;
    auto_dm?: boolean;
  },
) {
  let accountIds: number[] = [];
  let agentId: number | null = null;
  let poolMode = false;

  if (input.agent_id) {
    agentId = Number(input.agent_id);
    const agent = await query(`SELECT id FROM growth_agent WHERE id = $1 AND user_id = $2`, [agentId, userId]);
    if (!agent.rows[0]) return { error: '业务员不存在' as const };
    const accounts = await query(
      `SELECT id FROM platform_auth
       WHERE growth_agent_id = $1 AND user_id = $2::text
         AND platform = 'dy' AND platform_type = 'growth'
       ORDER BY created_at ASC`,
      [agentId, String(userId)],
    );
    accountIds = accounts.rows.map((r: any) => Number(r.id));
    if (accountIds.length === 0) return { error: '该业务员名下还没有账号，请先在「业务员智能体」配置分管账号' as const };
  } else if (input.account_id) {
    accountIds = [Number(input.account_id)];
  } else {
    poolMode = true;
  }

  const batchId = poolMode ? null : crypto.randomUUID();
  const tasks: any[] = [];
  const insertTask = async (accountId: number | null) => {
    const result = await query(
      `INSERT INTO growth_comment_task
         (user_id, name, target_type, target_url, keyword, keywords, benchmarks,
          scope_industry, scope_region, needs, search_mode, video_limit, comments_per_video,
          ai_profile, account_id, agent_id, batch_id, max_comments, auto_dm, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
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
        accountId,
        agentId,
        batchId,
        Math.max(1, Math.min(2000, Number(input.max_comments) || 300)),
        input.auto_dm !== false,
        poolMode ? 'pool' : 'draft',
      ],
    );
    tasks.push(result.rows[0]);
  };

  if (poolMode) {
    await insertTask(null);
  } else {
    for (const accountId of accountIds) await insertTask(accountId);
  }
  return { batch_id: batchId, tasks };
}

export async function listCommentTasks(userId: number) {
  const result = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id) AS comment_count,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id AND c.intent_level = 'A') AS a_count
     FROM growth_comment_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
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

/** 业务员批量任务：整体启动 */
export async function runCommentTaskBatch(userId: number, batchId: string) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'pending', error_msg = NULL, updated_at = NOW()
     WHERE user_id = $1 AND batch_id = $2 AND status IN ('draft', 'done', 'failed')
     RETURNING *`,
    [userId, batchId],
  );
  return result.rows;
}

/** 业务员批量任务：整体取消 */
export async function cancelCommentTaskBatch(userId: number, batchId: string) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'cancelled', updated_at = NOW()
     WHERE user_id = $1 AND batch_id = $2 AND status IN ('pending', 'running')
     RETURNING *`,
    [userId, batchId],
  );
  return result.rows;
}

/**
 * 任务池派单：把池中任务派给业务员并立即开始运行。
 * - 业务员必须已绑定负责设备
 * - 默认使用该业务员名下全部抖音账号；accountIds 可指定子集（默认全选可取消）
 * - 池任务转为第一条账号任务，其余账号复制同样配置，共享新的 batch_id，状态直接置为 pending
 */
export async function claimCommentTask(
  userId: number,
  taskId: number,
  agentId: number,
  accountIds?: number[],
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const taskRes = await client.query(
      `SELECT * FROM growth_comment_task
       WHERE id = $1 AND user_id = $2 AND status = 'pool'
       FOR UPDATE`,
      [taskId, userId],
    );
    const task = taskRes.rows[0];
    if (!task) {
      await client.query('ROLLBACK');
      return { error: '任务不存在或已派单' as const };
    }

    const agentRes = await client.query(
      `SELECT id, name FROM growth_agent WHERE id = $1 AND user_id = $2`,
      [agentId, userId],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      await client.query('ROLLBACK');
      return { error: '业务员不存在' as const };
    }

    const devRes = await client.query(
      `SELECT * FROM growth_device WHERE user_id = $1 AND agent_id = $2 AND status = 'active'`,
      [userId, agentId],
    );
    const device = devRes.rows[0];
    if (!device) {
      await client.query('ROLLBACK');
      return { error: '该业务员还没有负责设备，请先在「获客账号 → 运行设备」绑定设备' as const };
    }

    const accountsRes = await client.query(
      `SELECT id FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND platform = 'dy' AND growth_agent_id = $2 AND run_device_id = $3
       ORDER BY created_at ASC`,
      [String(userId), agentId, device.machine_id],
    );
    let ids = accountsRes.rows.map((r: any) => Number(r.id));
    if (Array.isArray(accountIds) && accountIds.length > 0) {
      const wanted = new Set(accountIds.map(Number).filter(Boolean));
      ids = ids.filter((id) => wanted.has(id));
    }
    if (ids.length === 0) {
      await client.query('ROLLBACK');
      return { error: '该业务员名下没有可执行的抖音账号（需归属该设备）' as const };
    }

    const batchId = crypto.randomUUID();
    const [firstAccountId, ...rest] = ids;
    const updated = await client.query(
      `UPDATE growth_comment_task
       SET account_id = $2, agent_id = $3, batch_id = $4,
           status = 'pending', claimed_at = NOW(), updated_at = NOW(), error_msg = NULL
       WHERE id = $1
       RETURNING *`,
      [taskId, firstAccountId, agentId, batchId],
    );
    const tasks: any[] = [updated.rows[0]];
    for (const accountId of rest) {
      const inserted = await client.query(
        `INSERT INTO growth_comment_task
           (user_id, name, target_type, target_url, keyword, keywords, benchmarks,
            scope_industry, scope_region, needs, search_mode, video_limit, comments_per_video,
            ai_profile, account_id, agent_id, batch_id, max_comments, auto_dm, status, claimed_at)
         SELECT user_id, name, target_type, target_url, keyword, keywords, benchmarks,
                scope_industry, scope_region, needs, search_mode, video_limit, comments_per_video,
                ai_profile, $2, $3, $4, max_comments, auto_dm, 'pending', NOW()
         FROM growth_comment_task WHERE id = $1
         RETURNING *`,
        [taskId, accountId, agentId, batchId],
      );
      tasks.push(inserted.rows[0]);
    }
    await client.query('COMMIT');
    return { batch_id: batchId, tasks };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** 删除任务池中尚未派单的任务 */
export async function deletePoolCommentTask(userId: number, taskId: number) {
  const result = await query(
    `DELETE FROM growth_comment_task WHERE id = $1 AND user_id = $2 AND status = 'pool'`,
    [taskId, userId],
  );
  return (result.rowCount || 0) > 0;
}

/* ---------------- 运行看板 ---------------- */

/** 所有业务员的设备、账号、任务与今日产出汇总（所有设备看到同一份数据） */
export async function getGrowthOverview(userId: number) {
  const [agentRows, accountRows, taskRows, doneRows, poolRes, commentRows, leadRows, dmRows] =
    await Promise.all([
      query(
        `SELECT a.id, a.name, a.role, a.status,
                d.id AS device_id, d.machine_id, d.device_name,
                d.dy_limit, d.xhs_limit, d.last_heartbeat_at, d.status AS device_status
         FROM growth_agent a
         LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
         WHERE a.user_id = $1
         ORDER BY a.created_at ASC`,
        [userId],
      ),
      query(
        `SELECT growth_agent_id AS agent_id, platform, COUNT(*)::int AS count
         FROM platform_auth
         WHERE user_id = $1::text AND platform_type = 'growth' AND growth_agent_id IS NOT NULL
         GROUP BY growth_agent_id, platform`,
        [String(userId)],
      ),
      query(
        `SELECT agent_id, status, COUNT(*)::int AS count
         FROM growth_comment_task
         WHERE user_id = $1 AND agent_id IS NOT NULL AND status IN ('pending', 'running')
         GROUP BY agent_id, status`,
        [userId],
      ),
      query(
        `SELECT agent_id, COUNT(*)::int AS count
         FROM growth_comment_task
         WHERE user_id = $1 AND agent_id IS NOT NULL AND status = 'done' AND updated_at::date = CURRENT_DATE
         GROUP BY agent_id`,
        [userId],
      ),
      query(
        `SELECT COUNT(*)::int AS count FROM growth_comment_task WHERE user_id = $1 AND status = 'pool'`,
        [userId],
      ),
      query(
        `SELECT pa.growth_agent_id AS agent_id, COUNT(*)::int AS count
         FROM growth_comment c
         JOIN platform_auth pa ON pa.id = c.account_id
         WHERE c.user_id = $1 AND c.created_at::date = CURRENT_DATE
         GROUP BY pa.growth_agent_id`,
        [userId],
      ),
      query(
        `SELECT COALESCE(l.agent_id, pa.growth_agent_id) AS agent_id, COUNT(*)::int AS count
         FROM growth_lead l
         LEFT JOIN platform_auth pa ON pa.id = l.account_id
         WHERE l.user_id = $1 AND l.created_at::date = CURRENT_DATE
         GROUP BY COALESCE(l.agent_id, pa.growth_agent_id)`,
        [userId],
      ),
      query(
        `SELECT agent_id, COUNT(*)::int AS count
         FROM growth_dm_task
         WHERE user_id = $1 AND status = 'sent' AND sent_at::date = CURRENT_DATE AND agent_id IS NOT NULL
         GROUP BY agent_id`,
        [userId],
      ),
    ]);

  const pickCount = (rows: any[], agentId: number, key = 'count') =>
    Number(rows.find((r: any) => Number(r.agent_id) === Number(agentId))?.[key] || 0);

  const now = Date.now();
  const agents = agentRows.rows.map((a: any) => {
    const last = a.last_heartbeat_at ? new Date(a.last_heartbeat_at).getTime() : 0;
    return {
      id: a.id,
      name: a.name,
      role: a.role,
      status: a.status,
      device: a.device_id
        ? {
            id: a.device_id,
            machine_id: a.machine_id,
            device_name: a.device_name,
            dy_limit: Number(a.dy_limit ?? 3),
            xhs_limit: Number(a.xhs_limit ?? 2),
            status: a.device_status,
            last_heartbeat_at: a.last_heartbeat_at,
            online: Boolean(last && now - last < DEVICE_ONLINE_MS),
          }
        : null,
      dy_count: pickCount(
        accountRows.rows.filter((r: any) => r.platform === 'dy'),
        a.id,
      ),
      xhs_count: pickCount(
        accountRows.rows.filter((r: any) => r.platform === 'xhs'),
        a.id,
      ),
      pending_tasks: pickCount(
        taskRows.rows.filter((r: any) => r.status === 'pending'),
        a.id,
      ),
      running_tasks: pickCount(
        taskRows.rows.filter((r: any) => r.status === 'running'),
        a.id,
      ),
      done_today: pickCount(doneRows.rows, a.id),
      comments_today: pickCount(commentRows.rows, a.id),
      leads_today: pickCount(leadRows.rows, a.id),
      dm_sent_today: pickCount(dmRows.rows, a.id),
    };
  });

  const sum = (key: string) => agents.reduce((acc, a: any) => acc + Number(a[key] || 0), 0);
  return {
    pool_count: Number(poolRes.rows[0]?.count || 0),
    agents,
    totals: {
      agents: agents.length,
      devices_online: agents.filter((a: any) => a.device?.online).length,
      devices: agents.filter((a: any) => a.device).length,
      dy_accounts: sum('dy_count'),
      xhs_accounts: sum('xhs_count'),
      pending_tasks: sum('pending_tasks'),
      running_tasks: sum('running_tasks'),
      done_today: sum('done_today'),
      comments_today: sum('comments_today'),
      leads_today: sum('leads_today'),
      dm_sent_today: sum('dm_sent_today'),
    },
  };
}

/** 桌面端领取采集任务（含账号登录态与代理） */
export async function dequeueCommentTask(userId: number, machineId = '') {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 回收超时任务（Worker 崩溃/断网）
    await client.query(
      `UPDATE growth_comment_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '20 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        // 设备未绑定业务员：不领取任何任务
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT t.id, t.account_id, pa.platform
       FROM growth_comment_task t
       JOIN platform_auth pa ON pa.id = t.account_id
       WHERE t.status = 'pending' AND t.user_id = $1
         AND pa.platform_type = 'growth'
         AND ($2 = '' OR (
           pa.run_device_id = $2
           AND pa.growth_agent_id = $3
           AND (t.agent_id = $3 OR t.agent_id IS NULL)
         ))
         AND ($2 = '' OR pa.lease_device_id IS NULL OR pa.lease_device_id = $2 OR pa.lease_expires_at < NOW())
       ORDER BY t.created_at ASC
       LIMIT 1
       FOR UPDATE OF t SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      cand.account_id &&
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_comment_task
       SET status = 'running', last_run_at = NOW(), updated_at = NOW(), error_msg = NULL
       WHERE id = $1
       RETURNING *`,
      [cand.id],
    );
    const accountInfo = await client.query(
      `SELECT pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    await client.query('COMMIT');
    const row = { ...picked.rows[0], ...(accountInfo.rows[0] || {}) };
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

/**
 * 采集即私信：命中 A/B 级且任务开启 auto_dm 时，直接生成 approved 私信任务。
 * 去重维度：同一评论、同一用户主页（避免同一人在多条视频下被重复打扰）。
 */
async function maybeAutoQueueDm(
  client: any,
  userId: number,
  task: any,
  comment: any,
  scored: GrowthCommentScore,
  agentIntro: string,
): Promise<void> {
  if (task.auto_dm === false) return;
  if (!task.account_id) return;
  if (comment.intent_level !== 'A' && comment.intent_level !== 'B') return;
  if (!comment.author_profile_url) return;
  if (comment.status && comment.status !== 'new') return;

  const existedSameComment = await client.query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND comment_id = $2
       AND status IN ('pending_approval','approved','sending','sent')
     LIMIT 1`,
    [userId, comment.id],
  );
  if (existedSameComment.rows[0]) return;

  const existedSameUser = await client.query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND lead_profile_url = $2
       AND status IN ('pending_approval','approved','sending','sent')
     LIMIT 1`,
    [userId, comment.author_profile_url],
  );
  if (existedSameUser.rows[0]) return;

  // 待发 + 今日已发 合计不超过日上限，避免一次采集堆积上百条
  const cap = await client.query(
    `SELECT COUNT(*)::int AS pending FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2
       AND (status IN ('approved', 'sending')
            OR (status = 'sent' AND sent_at::date = CURRENT_DATE))`,
    [userId, task.account_id],
  );
  if ((cap.rows[0]?.pending || 0) >= DM_DAILY_CAP) return;

  // 开场白优先用业务员的自我介绍，体现该业务员的风格与话术
  const content = String(agentIntro || '').trim() || scored.opening;
  await client.query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_name, lead_profile_url, platform, account_id, content, status, source, agent_id)
     VALUES ($1,$2,$3,$4,'dy',$5,$6,'approved','auto',$7)`,
    [userId, comment.id, comment.author_name || '抖音用户', comment.author_profile_url, task.account_id, content, task.agent_id || null],
  );
  await client.query(
    `UPDATE growth_comment SET status = 'queued' WHERE id = $1 AND user_id = $2`,
    [comment.id, userId],
  );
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

    // 账号归属业务员时，自动私信开场白使用该业务员的自我介绍
    let agentIntro = '';
    if (task.auto_dm !== false && task.account_id) {
      const agentRow = await client.query(
        `SELECT ga.intro FROM growth_agent ga
         JOIN platform_auth pa ON pa.growth_agent_id = ga.id
         WHERE pa.id = $1`,
        [task.account_id],
      );
      agentIntro = agentRow.rows[0]?.intro || '';
    }

    if (payload.status === 'done' && Array.isArray(payload.comments)) {
      for (const item of payload.comments) {
        const content = String(item.content || '').trim();
        if (!content) continue;
        const key = makeCommentKey(item);
        const scored = scoreGrowthComment(content);
        const result = await client.query(
          `INSERT INTO growth_comment
             (user_id, task_id, account_id, platform, video_url, video_title, source_keyword, comment_key,
              author_name, author_avatar, author_profile_url, content, like_count, reply_count,
              region, comment_time, intent_score, intent_level, matched_keywords, demand_summary)
           VALUES ($1,$2,$3,'dy',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           ON CONFLICT (user_id, platform, comment_key)
           DO UPDATE SET
             task_id = EXCLUDED.task_id,
             account_id = COALESCE(growth_comment.account_id, EXCLUDED.account_id),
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
           RETURNING id, (xmax = 0) AS inserted, intent_level, author_name, author_profile_url, status`,
          [
            userId,
            taskId,
            task.account_id || null,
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
        const row = result.rows[0];
        if (!row) continue;
        if (row.inserted) inserted += 1;
        else updated += 1;

        // 采集即私信：A/B 级 + 任务开启自动私信 + 有账号归属时，直接建 approved 私信任务
        await maybeAutoQueueDm(client, userId, task, row, scored, agentIntro);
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
  filters: { taskId?: number; accountId?: number; agentId?: number; level?: string; status?: string; limit?: number },
) {
  const params: any[] = [userId];
  const where: string[] = ['c.user_id = $1'];
  if (filters.taskId) {
    params.push(filters.taskId);
    where.push(`c.task_id = $${params.length}`);
  }
  if (filters.accountId) {
    params.push(filters.accountId);
    where.push(`c.account_id = $${params.length}`);
  }
  if (filters.agentId) {
    params.push(filters.agentId);
    where.push(`pa.growth_agent_id = $${params.length}`);
  }
  if (filters.level && ['A', 'B', 'C'].includes(filters.level)) {
    params.push(filters.level);
    where.push(`c.intent_level = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    where.push(`c.status = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(500, Number(filters.limit) || 200)));
  const result = await query(
    `SELECT c.*, pa.account_name, ga.id AS agent_id, ga.name AS agent_name
     FROM growth_comment c
     LEFT JOIN platform_auth pa ON pa.id = c.account_id
     LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.intent_score DESC, c.created_at DESC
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
    `SELECT c.*, COALESCE(c.account_id, t.account_id) AS task_account_id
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
    `SELECT d.*, c.content AS comment_content, c.intent_level, c.intent_score, pa.account_name
     FROM growth_dm_task d
     LEFT JOIN growth_comment c ON c.id = d.comment_id
     LEFT JOIN platform_auth pa ON pa.id = d.account_id
     WHERE d.user_id = $1
     ORDER BY d.created_at DESC
     LIMIT 200`,
    [userId],
  );
  return result.rows;
}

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
export async function dequeueDmTask(userId: number, machineId = '') {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE growth_dm_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'sending' AND updated_at < NOW() - INTERVAL '10 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT d.id, d.account_id, a.platform
       FROM growth_dm_task d
       JOIN platform_auth a ON a.id = d.account_id
       WHERE d.status = 'approved' AND d.user_id = $1
         AND d.account_id IS NOT NULL
         AND a.platform_type = 'growth'
         AND COALESCE(a.health_status, 'normal') = 'normal'
         AND (
           SELECT COUNT(*) FROM growth_dm_task s
           WHERE s.user_id = $1 AND s.account_id = d.account_id
             AND s.status = 'sent' AND s.sent_at::date = CURRENT_DATE
         ) < ${DM_DAILY_CAP}
         AND ($2 = '' OR (
           a.run_device_id = $2
           AND a.growth_agent_id = $3
           AND (d.agent_id = $3 OR d.agent_id IS NULL)
         ))
         AND ($2 = '' OR a.lease_device_id IS NULL OR a.lease_device_id = $2 OR a.lease_expires_at < NOW())
       ORDER BY d.created_at ASC
       LIMIT 1
       FOR UPDATE OF d SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_dm_task
       SET status = 'sending', updated_at = NOW(), error_msg = NULL
       WHERE id = $1
       RETURNING *`,
      [cand.id],
    );
    const accountInfo = await client.query(
      `SELECT pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    await client.query('COMMIT');
    const row = { ...picked.rows[0], ...(accountInfo.rows[0] || {}) };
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
  const task = result.rows[0];
  if (!task) return null;

  if (payload.status === 'sent') {
    if (task.comment_id) {
      await query(
        `UPDATE growth_comment SET status = 'dm_sent' WHERE id = $1 AND user_id = $2`,
        [task.comment_id, userId],
      );
    }
    if (task.lead_id) {
      const outKey = `out-${crypto.createHash('sha1').update(String(task.content)).digest('hex').slice(0, 32)}`;
      await query(
        `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key)
         VALUES ($1,$2,$3,'out',$4,$5)
         ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING`,
        [userId, task.lead_id, task.account_id || null, task.content, outKey],
      );
      await query(
        `UPDATE growth_lead
         SET last_message = $3, last_message_at = NOW(), unread_count = 0,
             stage = CASE WHEN stage IN ('new', 'chatting') THEN 'chatting' ELSE stage END,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [task.lead_id, userId, task.content],
      );
    }
  } else if (payload.error_msg && RISK_PATTERN.test(payload.error_msg) && task.account_id) {
    // 验证码/频繁/安全验证 → 熔断该账号，停止继续私信与值守
    await query(
      `UPDATE platform_auth SET health_status = 'limited', updated_at = NOW() WHERE id = $1`,
      [task.account_id],
    );
    await query(
      `UPDATE growth_watch_state
       SET enabled = false, status = 'paused', error_msg = $2, updated_at = NOW()
       WHERE account_id = $1`,
      [task.account_id, `风控熔断：${payload.error_msg}`.slice(0, 500)],
    );
  }
  return task;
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

/* ---------------- 值守：线索 / 聊天记录 / 账号值守状态 ---------------- */

export async function listGrowthLeads(
  userId: number,
  filters: { accountId?: number; agentId?: number; stage?: string; limit?: number },
) {
  const params: any[] = [userId];
  const where: string[] = ['l.user_id = $1'];
  if (filters.accountId) {
    params.push(filters.accountId);
    where.push(`l.account_id = $${params.length}`);
  }
  if (filters.agentId) {
    params.push(filters.agentId);
    where.push(`l.agent_id = $${params.length}`);
  }
  if (filters.stage) {
    params.push(filters.stage);
    where.push(`l.stage = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(300, Number(filters.limit) || 200)));
  const result = await query(
    `SELECT l.*, pa.account_name, ga.name AS agent_name,
            c.content AS comment_content, c.video_url AS comment_video_url,
            (SELECT COUNT(*)::int FROM growth_message m WHERE m.lead_id = l.id) AS message_count
     FROM growth_lead l
     LEFT JOIN platform_auth pa ON pa.id = l.account_id
     LEFT JOIN growth_agent ga ON ga.id = l.agent_id
     LEFT JOIN growth_comment c ON c.id = l.comment_id
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(l.last_message_at, l.created_at) DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

export async function getLeadMessages(userId: number, leadId: number) {
  const lead = await query(
    `SELECT l.*, pa.account_name, ga.name AS agent_name FROM growth_lead l
     LEFT JOIN platform_auth pa ON pa.id = l.account_id
     LEFT JOIN growth_agent ga ON ga.id = l.agent_id
     WHERE l.id = $1 AND l.user_id = $2`,
    [leadId, userId],
  );
  if (!lead.rows[0]) return null;
  const messages = await query(
    `SELECT id, direction, content, sent_at, account_id
     FROM growth_message WHERE lead_id = $1 AND user_id = $2
     ORDER BY sent_at ASC, id ASC LIMIT 500`,
    [leadId, userId],
  );
  if (lead.rows[0].unread_count > 0) {
    await query(
      `UPDATE growth_lead SET unread_count = 0, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
      [leadId, userId],
    );
    lead.rows[0].unread_count = 0;
  }
  return { lead: lead.rows[0], messages: messages.rows };
}

export async function updateGrowthLead(
  userId: number,
  leadId: number,
  input: { auto_reply?: boolean; stage?: string },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.auto_reply !== undefined) push('auto_reply', input.auto_reply);
  if (input.stage !== undefined) push('stage', input.stage);
  if (params.length === 0) return null;
  params.push(leadId, userId);
  const result = await query(
    `UPDATE growth_lead SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

/** 人工在「私信与线索」里回复：生成 approved 私信任务，由 Worker 发送 */
export async function createLeadReplyTask(userId: number, leadId: number, content: string) {
  const text = String(content || '').trim();
  if (!text) return { error: '回复内容不能为空' as const };
  const leadResult = await query(
    `SELECT * FROM growth_lead WHERE id = $1 AND user_id = $2`,
    [leadId, userId],
  );
  const lead = leadResult.rows[0];
  if (!lead) return { error: '线索不存在' as const };
  if (!lead.account_id) return { error: '该线索未归属账号，无法回复' as const };
  if (!lead.profile_url) return { error: '缺少对方主页链接，无法发起私信' as const };

  // 已有排队中的回复则复用，避免值守多轮扫描重复建任务
  const existing = await query(
    `SELECT * FROM growth_dm_task
     WHERE user_id = $1 AND lead_id = $2 AND status IN ('pending_approval', 'approved', 'sending')
     ORDER BY created_at DESC LIMIT 1`,
    [userId, leadId],
  );
  if (existing.rows[0]) return { task: existing.rows[0], existed: true };

  const capResult = await query(
    `SELECT COUNT(*)::int AS sent FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2 AND status = 'sent' AND sent_at::date = CURRENT_DATE`,
    [userId, lead.account_id],
  );
  if ((capResult.rows[0]?.sent || 0) >= DM_DAILY_CAP) {
    return { error: `该账号今日私信已达上限（${DM_DAILY_CAP} 条）` as const };
  }

  const result = await query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_id, lead_name, lead_profile_url, platform, account_id, content, status, source, agent_id)
     VALUES ($1,$2,$3,$4,$5,'dy',$6,$7,'approved','reply',$8)
     RETURNING *`,
    [userId, lead.comment_id || null, lead.id, lead.user_name || '抖音用户', lead.profile_url, lead.account_id, text, lead.agent_id || null],
  );
  return { task: result.rows[0] };
}

/** 列出账号值守状态（缺失的行自动补齐） */
export async function listWatchStates(userId: number) {
  await query(
    `INSERT INTO growth_watch_state (account_id, user_id)
     SELECT pa.id, $1 FROM platform_auth pa
     WHERE pa.platform = 'dy' AND pa.platform_type = 'growth' AND pa.user_id = $2::text
     ON CONFLICT (account_id) DO NOTHING`,
    [userId, String(userId)],
  );
  const result = await query(
    `SELECT w.*, pa.account_name, pa.avatar_url, pa.health_status
     FROM growth_watch_state w
     JOIN platform_auth pa ON pa.id = w.account_id
     WHERE w.user_id = $1
     ORDER BY pa.created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function updateWatchState(
  userId: number,
  accountId: number,
  input: { enabled?: boolean; interval_minutes?: number },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.enabled !== undefined) {
    push('enabled', input.enabled);
    if (input.enabled) sets.push(`status = 'idle'`, `error_msg = NULL`);
  }
  if (input.interval_minutes !== undefined) {
    push('interval_minutes', Math.max(3, Math.min(180, Number(input.interval_minutes) || 10)));
  }
  params.push(accountId, userId);
  const result = await query(
    `UPDATE growth_watch_state SET ${sets.join(', ')}
     WHERE account_id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

/** Worker 领取到期值守账号（含登录态与代理） */
export async function dequeueWatchAccount(userId: number, machineId = '') {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  // 兼容旧账号：补齐值守配置行
  await query(
    `INSERT INTO growth_watch_state (account_id, user_id)
     SELECT pa.id, $1 FROM platform_auth pa
     WHERE pa.platform = 'dy' AND pa.platform_type = 'growth' AND pa.user_id = $2::text
     ON CONFLICT (account_id) DO NOTHING`,
    [userId, String(userId)],
  );
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 回收异常中断的值守
    await client.query(
      `UPDATE growth_watch_state
       SET status = 'idle', updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '15 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT w.account_id, pa.platform
       FROM growth_watch_state w
       JOIN platform_auth pa ON pa.id = w.account_id
       WHERE w.user_id = $1
         AND w.enabled = true
         AND pa.platform_type = 'growth'
         AND pa.storage_state IS NOT NULL
         AND COALESCE(pa.health_status, 'normal') = 'normal'
         AND (w.last_check_at IS NULL OR w.last_check_at < NOW() - (w.interval_minutes || ' minutes')::interval)
         AND (w.status <> 'running' OR w.updated_at < NOW() - INTERVAL '15 minutes')
         AND EXISTS (
           SELECT 1 FROM growth_dm_task d
           WHERE d.account_id = w.account_id AND d.status = 'sent'
         )
         AND ($2 = '' OR (pa.run_device_id = $2 AND pa.growth_agent_id = $3))
         AND ($2 = '' OR pa.lease_device_id IS NULL OR pa.lease_device_id = $2 OR pa.lease_expires_at < NOW())
       ORDER BY w.last_check_at NULLS FIRST
       LIMIT 1
       FOR UPDATE OF w SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_watch_state
       SET status = 'running', last_check_at = NOW(), updated_at = NOW(), error_msg = NULL
       WHERE account_id = $1
       RETURNING account_id, interval_minutes`,
      [cand.account_id],
    );
    const detail = await client.query(
      `SELECT pa.id AS account_id, pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    await client.query('COMMIT');
    const row = picked.rows[0];
    if (!row) return null;
    const account = detail.rows[0];
    if (!account) return null;
    let proxy = null;
    if (account.proxy_endpoint) {
      let password = account.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: account.proxy_endpoint, username: account.proxy_username || '', password };
    }
    delete account.proxy_password;
    return { ...account, account_proxy: proxy, interval_minutes: row.interval_minutes };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface WatchConversationInput {
  user_key?: string;
  user_name?: string;
  user_avatar?: string;
  profile_url?: string;
  messages?: Array<{ direction?: string; content: string; msg_key?: string }>;
}

/**
 * 上报值守扫描到的会话与消息。
 * - 线索按「账号 + 用户」归属，回信才会出现在「私信与线索」
 * - 自动关联该账号此前发出的私信任务，回填开场白与评论意向
 * - 返回 newInbound > 0 的线索，供上层做 AI 判断是否自动回复
 */
export async function reportWatchInbound(
  userId: number,
  accountId: number,
  conversations: WatchConversationInput[],
) {
  const accountCheck = await query(
    `SELECT id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  if (!accountCheck.rows[0]) return { error: '账号不存在' as const };
  const agentId = accountCheck.rows[0].growth_agent_id || null;

  const results: Array<{
    lead: any;
    newInbound: number;
    needsReply: boolean;
    recentMessages: Array<{ direction: string; content: string }>;
  }> = [];
  for (const conv of Array.isArray(conversations) ? conversations : []) {
    const messages = (Array.isArray(conv.messages) ? conv.messages : [])
      .map((m) => String(m?.content || '').trim())
      .filter(Boolean)
      .slice(-30);
    if (messages.length === 0) continue;

    const userKey = String(conv.user_key || conv.profile_url || conv.user_name || '').trim().slice(0, 160);
    if (!userKey) continue;
    const userName = String(conv.user_name || '抖音用户').slice(0, 128);
    const profileUrl = String(conv.profile_url || '').slice(0, 1000);
    const lastMessage = messages[messages.length - 1];

    // 1) upsert 线索（回信才创建）
    let leadResult = await query(
      `INSERT INTO growth_lead
         (user_id, account_id, agent_id, platform, platform_user_key, user_name, user_avatar, profile_url,
          last_message, last_message_at, unread_count)
       VALUES ($1,$2,$3,'dy',$4,$5,$6,$7,$8,NOW(),0)
       ON CONFLICT (user_id, account_id, platform, platform_user_key)
       DO UPDATE SET
         user_name = CASE WHEN EXCLUDED.user_name <> '抖音用户' THEN EXCLUDED.user_name ELSE growth_lead.user_name END,
         user_avatar = COALESCE(NULLIF(EXCLUDED.user_avatar, ''), growth_lead.user_avatar),
         profile_url = COALESCE(NULLIF(EXCLUDED.profile_url, ''), growth_lead.profile_url),
         agent_id = COALESCE(growth_lead.agent_id, EXCLUDED.agent_id),
         updated_at = NOW()
       RETURNING *`,
      [userId, accountId, agentId, userKey, userName, conv.user_avatar || '', profileUrl, lastMessage],
    );
    let lead = leadResult.rows[0];
    if (!lead) continue;

    // 2) 关联此前私信任务，回填评论意向与开场白
    if (!lead.comment_id) {
      const dmResult = await query(
        `SELECT d.id, d.comment_id, d.content, d.sent_at
         FROM growth_dm_task d
         WHERE d.user_id = $1 AND d.account_id = $2 AND d.status = 'sent'
           AND (d.lead_profile_url = $3 OR d.lead_name = $4)
         ORDER BY d.sent_at DESC
         LIMIT 1`,
        [userId, accountId, profileUrl, userName],
      );
      if (dmResult.rows[0]) {
        const dm = dmResult.rows[0];
        const comment = dm.comment_id
          ? (await query(
              `SELECT intent_level, intent_score, matched_keywords, demand_summary, content
               FROM growth_comment WHERE id = $1`,
              [dm.comment_id],
            )).rows[0]
          : null;
        leadResult = await query(
          `UPDATE growth_lead
           SET comment_id = COALESCE($3, comment_id),
               dm_task_id = $4,
               intent_level = COALESCE($5, intent_level),
               intent_score = COALESCE($6, intent_score),
               matched_keywords = COALESCE($7, matched_keywords),
               demand_summary = COALESCE($8, demand_summary),
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2
           RETURNING *`,
          [
            lead.id, userId, dm.comment_id || null, dm.id,
            comment?.intent_level || null, comment?.intent_score || null,
            comment?.matched_keywords ? JSON.stringify(comment.matched_keywords) : null,
            comment?.demand_summary || null,
          ],
        );
        lead = leadResult.rows[0] || lead;
        if (comment?.content) lead.comment_content = comment.content;
        // 回填我方的开场私信，聊天记录从第一条开始完整呈现
        const outKey = `out-${crypto.createHash('sha1').update(String(dm.content)).digest('hex').slice(0, 32)}`;
        await query(
          `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key, sent_at)
           VALUES ($1,$2,$3,'out',$4,$5,COALESCE($6, NOW()))
           ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING`,
          [userId, lead.id, accountId, dm.content, outKey, dm.sent_at],
        );
      }
    }

    // 3) 消息入库（按 msg_key 去重）
    let newInbound = 0;
    for (const item of conv.messages || []) {
      const content = String(item?.content || '').trim();
      if (!content) continue;
      const direction = item?.direction === 'out' ? 'out' : 'in';
      const msgKey = String(item?.msg_key || '').trim()
        || `${direction}-${crypto.createHash('sha1').update(content).digest('hex').slice(0, 32)}`;
      const inserted = await query(
        `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [userId, lead.id, accountId, direction, content, msgKey],
      );
      if (inserted.rows[0] && direction === 'in') newInbound += 1;
    }

    if (newInbound > 0) {
      const updated = await query(
        `UPDATE growth_lead
         SET last_message = $3, last_message_at = NOW(),
             unread_count = unread_count + $4,
             stage = CASE WHEN stage = 'new' THEN 'chatting' ELSE stage END,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *`,
        [lead.id, userId, lastMessage, newInbound],
      );
      lead = updated.rows[0] || lead;
    }

    // 最近对话 + 是否需要我方回复（最后一条是对方消息才回）
    const recent = await query(
      `SELECT direction, content FROM growth_message
       WHERE lead_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 12`,
      [lead.id],
    );
    const recentMessages = recent.rows.reverse();
    const gate = await query(
      `SELECT
         (SELECT MAX(sent_at) FROM growth_message WHERE lead_id = $1 AND direction = 'in') AS last_in,
         (SELECT MAX(sent_at) FROM growth_message WHERE lead_id = $1 AND direction = 'out') AS last_out`,
      [lead.id],
    );
    const lastIn = gate.rows[0]?.last_in ? new Date(gate.rows[0].last_in).getTime() : 0;
    const lastOut = gate.rows[0]?.last_out ? new Date(gate.rows[0].last_out).getTime() : 0;
    const needsReply = newInbound > 0 && lastIn > 0 && (!lastOut || lastIn >= lastOut);

    // AI 判定需要原始评论作为上下文
    if (!lead.comment_content && lead.comment_id) {
      const c = await query(`SELECT content FROM growth_comment WHERE id = $1`, [lead.comment_id]);
      if (c.rows[0]?.content) lead.comment_content = c.rows[0].content;
    }

    results.push({ lead, newInbound, needsReply, recentMessages });
  }
  return { leads: results };
}

export async function completeWatch(
  userId: number,
  accountId: number,
  payload: { status: 'done' | 'failed'; error_msg?: string },
) {
  const result = await query(
    `UPDATE growth_watch_state
     SET status = $3, error_msg = $4, updated_at = NOW()
     WHERE account_id = $1 AND user_id = $2
     RETURNING *`,
    [accountId, userId, payload.status === 'done' ? 'idle' : 'error', payload.error_msg || null],
  );
  return result.rows[0] || null;
}
