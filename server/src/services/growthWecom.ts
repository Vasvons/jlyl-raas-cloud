/**
 * 聚量AI获客 · 企业微信官方接入层（v1.11）
 *
 * 只使用企业微信官方 HTTP API：
 *  - 通讯录 / 客户联系：gettoken、externalcontact/list、batch/get
 *  - 欢迎语：change_external_contact 回调 + send_welcome_msg
 *  - 企业群发：add_msg_template（需成员在企业微信中确认发送）
 *  - 客户朋友圈：add_moment_task + get_moment_task_result（需成员确认发表）
 *  - 自动打标：mark_tag
 *
 * 不包含：外部联系人聊天记录读取、任意 1v1 主动私聊。
 * 企微官方未开放这两项能力（会话存档需单独申请且走 SDK）。
 */
import crypto from 'crypto';
import axios from 'axios';
import { query } from '../db';
import { encrypt, decrypt } from '../utils/crypto';

const API_BASE = 'https://qyapi.weixin.qq.com';

/* ---------------- 类型 ---------------- */

export interface WecomConfigInput {
  corp_id?: string;
  agent_id?: string;
  secret?: string;
  token?: string;
  aes_key?: string;
  enabled?: boolean;
  welcome_enabled?: boolean;
  auto_tag?: boolean;
}

export interface WecomCustomerRow {
  id: number;
  external_userid: string;
  name?: string;
  avatar?: string;
  type?: number;
  gender?: number;
  corp_name?: string;
  follow_userid?: string;
  tags?: string[];
  tag_ids?: string[];
  add_way?: number;
  state?: string;
  last_msg_at?: string;
  created_at?: string;
  updated_at?: string;
}

interface WecomRawConfig {
  id: number;
  user_id: number;
  corp_id: string | null;
  agent_id: string | null;
  secret_encrypted: string | null;
  token: string | null;
  aes_key_encrypted: string | null;
  enabled: boolean;
  welcome_enabled: boolean;
  auto_tag: boolean;
  last_sync_at?: string | null;
}

/* ---------------- 配置 ---------------- */

export async function getWecomConfigRow(userId: number): Promise<WecomRawConfig | null> {
  const res = await query(`SELECT * FROM growth_wecom_config WHERE user_id = $1`, [userId]);
  return (res.rows[0] as WecomRawConfig) || null;
}

function safeDecrypt(value?: string | null): string {
  if (!value) return '';
  try {
    return decrypt(value);
  } catch {
    return '';
  }
}

function mask(value: string, keep = 4): string {
  if (!value) return '';
  if (value.length <= keep * 2) return '****';
  return `${value.slice(0, keep)}****${value.slice(-keep)}`;
}

export async function getWecomConfigPublic(userId: number) {
  const cfg = await getWecomConfigRow(userId);
  if (!cfg) {
    return {
      configured: false,
      enabled: false,
      welcome_enabled: true,
      auto_tag: true,
      corp_id: '',
      agent_id: '',
      has_secret: false,
      has_token: false,
      has_aes_key: false,
      secret_masked: '',
      token_masked: '',
      last_sync_at: null,
    };
  }
  const secret = safeDecrypt(cfg.secret_encrypted);
  return {
    configured: Boolean(cfg.corp_id && cfg.secret_encrypted),
    enabled: Boolean(cfg.enabled),
    welcome_enabled: Boolean(cfg.welcome_enabled),
    auto_tag: Boolean(cfg.auto_tag),
    corp_id: cfg.corp_id || '',
    agent_id: cfg.agent_id || '',
    has_secret: Boolean(cfg.secret_encrypted),
    has_token: Boolean(cfg.token),
    has_aes_key: Boolean(cfg.aes_key_encrypted),
    secret_masked: secret ? mask(secret) : '',
    token_masked: cfg.token ? mask(cfg.token) : '',
    last_sync_at: cfg.last_sync_at || null,
  };
}

export async function saveWecomConfig(userId: number, input: WecomConfigInput) {
  const corpId = String(input.corp_id || '').trim().slice(0, 64);
  const agentId = String(input.agent_id || '').trim().slice(0, 32);
  const secret = String(input.secret || '').trim();
  const token = String(input.token || '').trim().slice(0, 64);
  const aesKey = String(input.aes_key || '').trim();
  if (aesKey && aesKey.length !== 43) {
    return { error: 'EncodingAESKey 必须是 43 位字符（企微后台随机生成）' as const };
  }
  await query(
    `INSERT INTO growth_wecom_config
       (user_id, corp_id, agent_id, secret_encrypted, token, aes_key_encrypted, enabled, welcome_enabled, auto_tag, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       corp_id = EXCLUDED.corp_id,
       agent_id = EXCLUDED.agent_id,
       secret_encrypted = COALESCE(NULLIF(EXCLUDED.secret_encrypted, ''), growth_wecom_config.secret_encrypted),
       token = COALESCE(NULLIF(EXCLUDED.token, ''), growth_wecom_config.token),
       aes_key_encrypted = COALESCE(NULLIF(EXCLUDED.aes_key_encrypted, ''), growth_wecom_config.aes_key_encrypted),
       enabled = EXCLUDED.enabled,
       welcome_enabled = EXCLUDED.welcome_enabled,
       auto_tag = EXCLUDED.auto_tag,
       updated_at = NOW()`,
    [
      userId,
      corpId || null,
      agentId || null,
      secret ? encrypt(secret) : '',
      token,
      aesKey ? encrypt(aesKey) : '',
      input.enabled === undefined ? false : Boolean(input.enabled),
      input.welcome_enabled === undefined ? true : Boolean(input.welcome_enabled),
      input.auto_tag === undefined ? true : Boolean(input.auto_tag),
    ],
  );
  return { config: await getWecomConfigPublic(userId) };
}

/* ---------------- access_token ---------------- */

const tokenCache = new Map<string, { token: string; expireAt: number }>();

async function fetchAccessToken(corpId: string, secret: string): Promise<string> {
  const key = `${corpId}:${secret.slice(0, 12)}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expireAt > Date.now() + 60_000) return hit.token;
  const resp = await axios.get(`${API_BASE}/cgi-bin/gettoken`, {
    params: { corpid: corpId, corpsecret: secret },
    timeout: 15000,
  });
  const data: any = resp.data || {};
  if (data.errcode) {
    throw new Error(`企微 gettoken 失败：${data.errmsg || data.errcode}（检查 CorpID / Secret 是否正确）`);
  }
  if (!data.access_token) throw new Error('企微 gettoken 未返回 access_token');
  const ttl = Math.max(120, Number(data.expires_in) || 7200);
  tokenCache.set(key, { token: data.access_token, expireAt: Date.now() + ttl * 1000 });
  return data.access_token;
}

async function getToken(userId: number): Promise<{ token: string; cfg: WecomRawConfig }> {
  const cfg = await getWecomConfigRow(userId);
  if (!cfg?.corp_id || !cfg.secret_encrypted) {
    throw new Error('尚未配置企业微信：请先填写 CorpID 与应用 Secret');
  }
  const secret = safeDecrypt(cfg.secret_encrypted);
  if (!secret) throw new Error('企微 Secret 解密失败，请重新保存应用 Secret');
  const token = await fetchAccessToken(cfg.corp_id, secret);
  return { token, cfg };
}

async function wecomGet<T = any>(
  accessToken: string,
  path: string,
  params?: Record<string, any>,
): Promise<T> {
  const resp = await axios.get(`${API_BASE}${path}`, {
    params: { access_token: accessToken, ...(params || {}) },
    timeout: 20000,
  });
  const data: any = resp.data || {};
  if (data.errcode) throw new Error(`企微接口错误 ${data.errcode}：${data.errmsg || ''}`);
  return data as T;
}

async function wecomPost<T = any>(accessToken: string, path: string, body?: any): Promise<T> {
  const resp = await axios.post(`${API_BASE}${path}?access_token=${encodeURIComponent(accessToken)}`, body || {}, {
    timeout: 20000,
  });
  const data: any = resp.data || {};
  if (data.errcode) throw new Error(`企微接口错误 ${data.errcode}：${data.errmsg || ''}`);
  return data as T;
}

/* ---------------- 连接测试 ---------------- */

export async function testWecomConnection(
  userId: number,
  override?: WecomConfigInput,
): Promise<{ ok: boolean; agent_name?: string; follow_users: number; message: string }> {
  let corpId = String(override?.corp_id || '').trim();
  let secret = String(override?.secret || '').trim();
  let agentId = String(override?.agent_id || '').trim();
  if (!corpId || !secret) {
    const cfg = await getWecomConfigRow(userId);
    corpId = corpId || cfg?.corp_id || '';
    secret = secret || safeDecrypt(cfg?.secret_encrypted);
    agentId = agentId || cfg?.agent_id || '';
  }
  if (!corpId || !secret) throw new Error('请先填写 CorpID 与应用 Secret');
  const token = await fetchAccessToken(corpId, secret);

  let agentName = '';
  if (agentId) {
    try {
      const agent = await wecomGet<any>(token, '/cgi-bin/agent/get', { agentid: agentId });
      agentName = agent?.name || '';
    } catch {
      // AgentID 可能填的是客户联系 Secret，不影响后续调用
    }
  }
  let followUsers = 0;
  try {
    const res = await wecomGet<any>(token, '/cgi-bin/externalcontact/get_follow_user_list');
    followUsers = Array.isArray(res.follow_user) ? res.follow_user.length : 0;
  } catch (err: any) {
    throw new Error(
      `应用可获取 access_token，但客户联系接口不可用：${err.message}。请确认应用已开通「客户联系」权限并配置了可调用成员。`,
    );
  }
  return {
    ok: true,
    agent_name: agentName || undefined,
    follow_users: followUsers,
    message: agentName
      ? `连接成功：应用「${agentName}」，客户联系可用成员 ${followUsers} 人`
      : `连接成功：客户联系可用成员 ${followUsers} 人`,
  };
}

/* ---------------- 标签 ---------------- */

async function loadTagMap(token: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const res = await wecomPost<any>(token, '/cgi-bin/externalcontact/get_corp_tag_list', {});
    for (const group of res.tag_group || []) {
      for (const tag of group.tag || []) {
        if (tag?.id && tag?.name) map.set(tag.name, tag.id);
      }
    }
  } catch {
    // 无标签权限时忽略
  }
  return map;
}

export async function listWecomTags(userId: number) {
  const { token } = await getToken(userId);
  const res = await wecomPost<any>(token, '/cgi-bin/externalcontact/get_corp_tag_list', {});
  const tags: Array<{ id: string; name: string; group_name?: string }> = [];
  for (const group of res.tag_group || []) {
    for (const tag of group.tag || []) {
      if (tag?.id && tag?.name) tags.push({ id: tag.id, name: tag.name, group_name: group.group_name });
    }
  }
  return tags;
}

/* ---------------- 客户同步 ---------------- */

function pickFollowUser(external: any): { state?: string; add_way?: number; tags: string[]; tagIds: string[]; followUserid?: string } {
  const info = external?.follow_info || {};
  const tags: string[] = [];
  const tagIds: string[] = [];
  for (const t of info.tags || []) {
    if (t?.tag_name) tags.push(String(t.tag_name));
    const id = t?.tag_id || t?.id;
    if (id) tagIds.push(String(id));
  }
  return {
    state: info.state ? String(info.state) : undefined,
    add_way: info.add_way === undefined ? undefined : Number(info.add_way),
    tags,
    tagIds,
    followUserid: info.userid ? String(info.userid) : undefined,
  };
}

export async function syncWecomCustomers(userId: number) {
  const { token, cfg } = await getToken(userId);
  const followRes = await wecomGet<any>(token, '/cgi-bin/externalcontact/get_follow_user_list');
  const followUsers: string[] = Array.isArray(followRes.follow_user) ? followRes.follow_user : [];
  if (followUsers.length === 0) {
    return {
      follow_users: 0,
      customers: 0,
      message: '该企业暂无「客户联系」可用成员，请先在企微后台配置使用范围',
    };
  }

  const tagMap = await loadTagMap(token);
  const seen = new Set<string>();
  let upserted = 0;
  let scannedPages = 0;
  let firstError = '';

  for (const userid of followUsers.slice(0, 50)) {
    let cursor = '';
    for (let page = 0; page < 5; page += 1) {
      let res: any;
      try {
        res = await wecomPost<any>(token, '/cgi-bin/externalcontact/batch/get', {
          userid_list: [userid],
          cursor,
          limit: 100,
        });
      } catch (err: any) {
        // 单个成员失败不影响整体同步，但保留首个错误用于提示
        if (!firstError) firstError = err.message;
        break;
      }
      scannedPages += 1;
      for (const item of res.external_contact_list || []) {
        const ext = item?.external_contact || {};
        const externalUserid = String(ext.external_userid || '');
        if (!externalUserid) continue;
        const info = pickFollowUser(item);
        const name = String(item?.follow_info?.remark || ext.name || '').slice(0, 128);
        const tagIds = info.tagIds.length
          ? info.tagIds
          : info.tags.map((n) => tagMap.get(n)).filter(Boolean) as string[];
        await query(
          `INSERT INTO growth_wecom_customer
             (user_id, external_userid, name, avatar, type, gender, corp_name, follow_userid, tags, tag_ids, add_way, state, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
           ON CONFLICT (user_id, external_userid) DO UPDATE SET
             name = COALESCE(NULLIF(EXCLUDED.name, ''), growth_wecom_customer.name),
             avatar = COALESCE(NULLIF(EXCLUDED.avatar, ''), growth_wecom_customer.avatar),
             type = EXCLUDED.type,
             gender = EXCLUDED.gender,
             corp_name = COALESCE(NULLIF(EXCLUDED.corp_name, ''), growth_wecom_customer.corp_name),
             follow_userid = COALESCE(EXCLUDED.follow_userid, growth_wecom_customer.follow_userid),
             tags = EXCLUDED.tags,
             tag_ids = EXCLUDED.tag_ids,
             add_way = COALESCE(EXCLUDED.add_way, growth_wecom_customer.add_way),
             state = COALESCE(EXCLUDED.state, growth_wecom_customer.state),
             updated_at = NOW()`,
          [
            userId,
            externalUserid,
            name,
            ext.avatar || null,
            ext.type === undefined ? 1 : Number(ext.type),
            ext.gender === undefined ? 0 : Number(ext.gender),
            ext.corp_name || null,
            info.followUserid || userid,
            JSON.stringify(info.tags),
            JSON.stringify(tagIds),
            info.add_way ?? null,
            info.state || null,
          ],
        );
        seen.add(externalUserid);
        upserted += 1;
        if (upserted >= 3000) break;
      }
      cursor = res.next_cursor || '';
      if (!cursor) break;
      if (upserted >= 3000) break;
    }
    if (upserted >= 3000) break;
  }

  // 本轮未出现的客户：正常不代表已流失（可能只是不在可用成员名下），不删除，仅记录同步时间
  await query(`UPDATE growth_wecom_config SET last_sync_at = NOW(), updated_at = NOW() WHERE user_id = $1`, [userId]);
  return {
    follow_users: followUsers.length,
    customers: seen.size,
    pages: scannedPages,
    last_sync_at: new Date().toISOString(),
    message:
      seen.size === 0 && firstError
        ? `同步失败：${firstError}（请确认 Secret 为「客户联系」Secret，且应用有客户联系权限）`
        : `同步完成：可用成员 ${followUsers.length} 人，客户 ${seen.size} 人`,
  };
}

export async function listWecomCustomers(
  userId: number,
  filters: { keyword?: string; limit?: number } = {},
): Promise<WecomCustomerRow[]> {
  const params: any[] = [userId];
  const where = ["user_id = $1", "COALESCE(state, '') <> 'deleted'"];
  const keyword = String(filters.keyword || '').trim();
  if (keyword) {
    params.push(`%${keyword}%`);
    const nameIdx = params.length;
    params.push(keyword);
    const idIdx = params.length;
    where.push(`(name ILIKE $${nameIdx} OR external_userid = $${idIdx})`);
  }
  params.push(Math.min(500, Math.max(1, Number(filters.limit) || 200)));
  const res = await query(
    `SELECT * FROM growth_wecom_customer WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(last_msg_at, updated_at, created_at) DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getWecomCustomerDetail(userId: number, externalUserid: string) {
  const cust = await query(
    `SELECT * FROM growth_wecom_customer WHERE user_id = $1 AND external_userid = $2`,
    [userId, externalUserid],
  );
  if (!cust.rows[0]) return null;
  const messages = await query(
    `SELECT id, direction, msg_type, content, msg_id, created_at
     FROM growth_wecom_message
     WHERE user_id = $1 AND external_userid = $2
     ORDER BY created_at DESC LIMIT 100`,
    [userId, externalUserid],
  );
  return { customer: cust.rows[0], messages: messages.rows };
}

/* ---------------- 欢迎语规则 ---------------- */

export async function listWelcomeRules(userId: number) {
  const res = await query(
    `SELECT * FROM growth_wecom_welcome_rule WHERE user_id = $1 ORDER BY enabled DESC, id ASC`,
    [userId],
  );
  return res.rows;
}

export async function saveWelcomeRule(
  userId: number,
  input: {
    id?: number;
    name?: string;
    enabled?: boolean;
    match_type?: string;
    match_value?: string;
    content?: string;
    tag_ids?: string[];
  },
) {
  const name = String(input.name || '').trim().slice(0, 128);
  const content = String(input.content || '').trim().slice(0, 2000);
  if (!name) return { error: '请填写规则名称' as const };
  if (!content) return { error: '请填写欢迎语内容' as const };
  const matchType = ['all', 'state', 'tag'].includes(String(input.match_type)) ? String(input.match_type) : 'all';
  const matchValue = matchType === 'all' ? null : String(input.match_value || '').trim().slice(0, 128) || null;
  if (matchType !== 'all' && !matchValue) return { error: '请填写匹配值' as const };
  const tagIds = Array.isArray(input.tag_ids) ? input.tag_ids.slice(0, 20).map(String) : [];
  if (input.id) {
    const res = await query(
      `UPDATE growth_wecom_welcome_rule
       SET name=$3, enabled=$4, match_type=$5, match_value=$6, content=$7, tag_ids=$8
       WHERE id=$1 AND user_id=$2 RETURNING *`,
      [Number(input.id), userId, name, input.enabled !== false, matchType, matchValue, content, JSON.stringify(tagIds)],
    );
    if (!res.rows[0]) return { error: '欢迎语规则不存在' as const };
    return { rule: res.rows[0] };
  }
  const res = await query(
    `INSERT INTO growth_wecom_welcome_rule (user_id, name, enabled, match_type, match_value, content, tag_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [userId, name, input.enabled !== false, matchType, matchValue, content, JSON.stringify(tagIds)],
  );
  return { rule: res.rows[0] };
}

export async function deleteWelcomeRule(userId: number, id: number) {
  const res = await query(`DELETE FROM growth_wecom_welcome_rule WHERE id=$1 AND user_id=$2 RETURNING id`, [
    id,
    userId,
  ]);
  return Boolean(res.rows[0]);
}

async function matchWelcomeRule(userId: number, state?: string) {
  const rules = await listWelcomeRules(userId);
  const enabled = rules.filter((r: any) => r.enabled);
  if (enabled.length === 0) return null;
  if (state) {
    const byState = enabled.find((r: any) => r.match_type === 'state' && r.match_value === state);
    if (byState) return byState;
  }
  const byAll = enabled.find((r: any) => r.match_type === 'all');
  if (byAll) return byAll;
  const byTag = enabled.find((r: any) => r.match_type === 'tag' && state && r.match_value === state);
  return byTag || enabled[0] || null;
}

/* ---------------- 群发 ---------------- */

export async function listGroupTasks(userId: number) {
  const res = await query(
    `SELECT * FROM growth_wecom_group_task WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`,
    [userId],
  );
  return res.rows;
}

export async function createGroupTask(
  userId: number,
  input: { name?: string; content?: string; tag_filter?: string[]; send_now?: boolean },
) {
  const name = String(input.name || '').trim().slice(0, 128);
  const content = String(input.content || '').trim().slice(0, 2000);
  if (!name) return { error: '请填写任务名称' as const };
  if (!content) return { error: '请填写群发内容' as const };
  const tagFilter = Array.isArray(input.tag_filter) ? input.tag_filter.slice(0, 20).map(String) : [];
  const res = await query(
    `INSERT INTO growth_wecom_group_task (user_id, name, content, tag_filter, status)
     VALUES ($1,$2,$3,$4,'pending') RETURNING *`,
    [userId, name, content, JSON.stringify(tagFilter)],
  );
  const task = res.rows[0];
  if (input.send_now) {
    return sendGroupTask(userId, task.id);
  }
  return { task };
}

export async function sendGroupTask(userId: number, taskId: number) {
  const { token } = await getToken(userId);
  const taskRes = await query(
    `SELECT * FROM growth_wecom_group_task WHERE id=$1 AND user_id=$2`,
    [taskId, userId],
  );
  const task = taskRes.rows[0];
  if (!task) return { error: '群发任务不存在' as const };
  if (task.status === 'sent') return { error: '该任务已提交，不要重复群发' as const };

  const tagFilter: string[] = Array.isArray(task.tag_filter) ? task.tag_filter : [];
  const customers = await listWecomCustomers(userId, { limit: 500 });
  const target = customers.filter((c) => {
    if (tagFilter.length === 0) return true;
    const tags = Array.isArray(c.tags) ? c.tags : [];
    return tags.some((t) => tagFilter.includes(t));
  });
  if (target.length === 0) {
    await query(
      `UPDATE growth_wecom_group_task SET status='failed', error_msg=$3, updated_at=NOW() WHERE id=$1 AND user_id=$2`,
      [taskId, userId, '没有匹配的客户（请先同步客户，或调整标签筛选）'],
    );
    return { error: '没有匹配的客户，请先同步企微客户或调整标签筛选' as const };
  }

  // 官方限制：同一客户每自然月最多 4 条企业群发、每天最多 1 条
  const usageRes = await query(
    `SELECT external_userid,
            COUNT(*) FILTER (WHERE sent_date >= date_trunc('month', CURRENT_DATE)) AS month_count,
            COUNT(*) FILTER (WHERE sent_date = CURRENT_DATE) AS today_count
     FROM growth_wecom_send_log
     WHERE user_id=$1 AND kind='group'
     GROUP BY external_userid`,
    [userId],
  );
  const usage = new Map<string, { month: number; today: number }>();
  for (const row of usageRes.rows) {
    usage.set(String(row.external_userid), {
      month: Number(row.month_count) || 0,
      today: Number(row.today_count) || 0,
    });
  }
  const eligible: string[] = [];
  const blocked: string[] = [];
  for (const c of target) {
    const u = usage.get(c.external_userid);
    if ((u?.month || 0) >= 4 || (u?.today || 0) >= 1) blocked.push(c.external_userid);
    else eligible.push(c.external_userid);
    if (eligible.length >= 500) break;
  }
  if (eligible.length === 0) {
    await query(
      `UPDATE growth_wecom_group_task SET status='failed', error_msg=$3, updated_at=NOW() WHERE id=$1 AND user_id=$2`,
      [taskId, userId, '全部客户已达官方群发上限（每客户每月 4 条 / 每天 1 条）'],
    );
    return { error: '匹配客户均已达到官方群发上限（每客户每月 4 条 / 每天 1 条）' as const };
  }

  const failList: string[] = [];
  const msgids: string[] = [];
  const accepted: string[] = [];
  for (let i = 0; i < eligible.length; i += 100) {
    const chunk = eligible.slice(i, i + 100);
    try {
      const res = await wecomPost<any>(token, '/cgi-bin/externalcontact/add_msg_template', {
        chat_type: 'single',
        external_userid: chunk,
        text: { content: task.content },
      });
      if (res.msgid) msgids.push(String(res.msgid));
      const chunkFail = Array.isArray(res.fail_list) ? res.fail_list.map(String) : [];
      failList.push(...chunkFail);
      for (const id of chunk) {
        if (!chunkFail.includes(id)) accepted.push(id);
      }
    } catch (err: any) {
      failList.push(...chunk);
    }
  }

  for (const externalUserid of accepted) {
    await query(
      `INSERT INTO growth_wecom_send_log (user_id, external_userid, kind, task_id) VALUES ($1,$2,'group',$3)`,
      [userId, externalUserid, taskId],
    );
    await query(
      `UPDATE growth_wecom_customer SET last_msg_at = NOW(), updated_at = NOW()
       WHERE user_id=$1 AND external_userid=$2`,
      [userId, externalUserid],
    );
  }
  if (accepted.length > 0) {
    await query(
      `INSERT INTO growth_wecom_message (user_id, external_userid, direction, msg_type, content, msg_id)
       SELECT $1, unnest($2::text[]), 'out', 'group', $3, $4`,
      [userId, accepted, task.content, msgids[0] || null],
    );
  }

  const status = accepted.length > 0 ? 'sent' : 'failed';
  const errorMsg =
    failList.length > 0
      ? `部分客户提交失败 ${failList.length} 人：${failList.slice(0, 5).join(',')}${failList.length > 5 ? '…' : ''}`
      : blocked.length > 0
        ? `已跳过 ${blocked.length} 位达上限客户`
        : null;
  const updated = await query(
    `UPDATE growth_wecom_group_task
     SET status=$3, sent_count=$4, msgid=$5, fail_list=$6, sent_at=NOW(), error_msg=$7, updated_at=NOW()
     WHERE id=$1 AND user_id=$2 RETURNING *`,
    [
      taskId,
      userId,
      status,
      accepted.length,
      msgids[0] || null,
      JSON.stringify(failList.slice(0, 500)),
      errorMsg,
    ],
  );
  return {
    task: updated.rows[0],
    accepted: accepted.length,
    failed: failList.length,
    blocked: blocked.length,
    note: '群发已提交，需员工在企业微信客户端确认后才会送达客户',
  };
}

/* ---------------- 客户朋友圈 ---------------- */

export async function listMomentTasks(userId: number) {
  const res = await query(
    `SELECT * FROM growth_wecom_moment_task WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200`,
    [userId],
  );
  return res.rows;
}

export async function createMomentTask(
  userId: number,
  input: { name?: string; content?: string; tag_filter?: string[]; tag_ids?: string[] },
) {
  const name = String(input.name || '').trim().slice(0, 128);
  const content = String(input.content || '').trim().slice(0, 2000);
  if (!name) return { error: '请填写任务名称' as const };
  if (!content) return { error: '请填写朋友圈文案' as const };
  const tagFilter = Array.isArray(input.tag_filter) ? input.tag_filter.slice(0, 20).map(String) : [];
  const tagIds = Array.isArray(input.tag_ids) ? input.tag_ids.slice(0, 20).map(String) : [];
  const { token } = await getToken(userId);
  const body: any = { text: { content } };
  if (tagIds.length > 0) {
    body.visible_range = { external_contact_list: { tag_list: tagIds } };
  }
  let jobid = '';
  try {
    const res = await wecomPost<any>(token, '/cgi-bin/externalcontact/add_moment_task', body);
    jobid = String(res.jobid || '');
  } catch (err: any) {
    const ins = await query(
      `INSERT INTO growth_wecom_moment_task (user_id, name, content, tag_filter, tag_ids, status, error_msg)
       VALUES ($1,$2,$3,$4,$5,'failed',$6) RETURNING *`,
      [userId, name, content, JSON.stringify(tagFilter), JSON.stringify(tagIds), err.message],
    );
    return { error: `朋友圈任务创建失败：${err.message}`, task: ins.rows[0] };
  }
  const ins = await query(
    `INSERT INTO growth_wecom_moment_task (user_id, name, content, tag_filter, tag_ids, jobid, status)
     VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING *`,
    [userId, name, content, JSON.stringify(tagFilter), JSON.stringify(tagIds), jobid || null],
  );
  return {
    task: ins.rows[0],
    note: '朋友圈任务已创建，需员工在企业微信客户端确认发表；客户是否可见还受成员/客户权限与每日 3 条限制',
  };
}

export async function refreshMomentTask(userId: number, id: number) {
  const { token } = await getToken(userId);
  const res = await query(`SELECT * FROM growth_wecom_moment_task WHERE id=$1 AND user_id=$2`, [id, userId]);
  const task = res.rows[0];
  if (!task) return { error: '朋友圈任务不存在' as const };
  if (!task.jobid) return { error: '该任务没有 jobid，无法刷新结果' as const };
  const result = await wecomGet<any>(token, '/cgi-bin/externalcontact/get_moment_task_result', {
    jobid: task.jobid,
  });
  const statusCode = Number(result.status) || 0;
  const sendList = Array.isArray(result.send_list) ? result.send_list : [];
  // send_list 通常按成员返回，external_contact_list 才是可见客户明细；两者都兼容
  let visible = 0;
  for (const item of sendList) {
    if (Array.isArray(item?.external_contact_list)) visible += item.external_contact_list.length;
  }
  const count = visible > 0 ? visible : sendList.length;
  const status = statusCode === 2 ? 'sent' : statusCode === 1 ? 'processing' : 'pending';
  const updated = await query(
    `UPDATE growth_wecom_moment_task SET status=$3, sent_count=$4, updated_at=NOW()
     WHERE id=$1 AND user_id=$2 RETURNING *`,
    [id, userId, status, count],
  );
  return { task: updated.rows[0], send_count: count };
}

/* ---------------- 概览 ---------------- */

export async function getWecomOverview(userId: number) {
  const [customers, today, rules, groupPending, momentPending, cfg] = await Promise.all([
    query(`SELECT COUNT(*)::int AS c FROM growth_wecom_customer WHERE user_id=$1 AND COALESCE(state,'') <> 'deleted'`, [userId]),
    query(
      `SELECT COUNT(*)::int AS c FROM growth_wecom_customer
       WHERE user_id=$1 AND created_at >= CURRENT_DATE AND COALESCE(state,'') <> 'deleted'`,
      [userId],
    ),
    query(`SELECT COUNT(*)::int AS c FROM growth_wecom_welcome_rule WHERE user_id=$1 AND enabled = TRUE`, [userId]),
    query(
      `SELECT COUNT(*)::int AS c FROM growth_wecom_group_task WHERE user_id=$1 AND status IN ('pending','sending')`,
      [userId],
    ),
    query(
      `SELECT COUNT(*)::int AS c FROM growth_wecom_moment_task WHERE user_id=$1 AND status IN ('pending','processing')`,
      [userId],
    ),
    getWecomConfigPublic(userId),
  ]);
  return {
    customers: customers.rows[0]?.c || 0,
    customers_today: today.rows[0]?.c || 0,
    welcome_rules: rules.rows[0]?.c || 0,
    group_pending: groupPending.rows[0]?.c || 0,
    moment_pending: momentPending.rows[0]?.c || 0,
    configured: cfg.configured,
    enabled: cfg.enabled,
    last_sync_at: cfg.last_sync_at,
  };
}

/* ---------------- 回调：签名与解密 ---------------- */

export function wecomSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return crypto
    .createHash('sha1')
    .update([token, timestamp, nonce, encrypt].sort().join(''))
    .digest('hex');
}

function decodeAesKey(encodingAesKey: string): Buffer {
  return Buffer.from(`${encodingAesKey}=`, 'base64');
}

export function decryptWecomMessage(encodingAesKey: string, encrypted: string): string {
  const key = decodeAesKey(encodingAesKey);
  if (key.length !== 32) throw new Error('EncodingAESKey 无效');
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  let decrypted = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]);
  const pad = decrypted[decrypted.length - 1];
  if (pad >= 1 && pad <= 32) decrypted = decrypted.subarray(0, decrypted.length - pad);
  const contentLen = decrypted.readUInt32BE(16);
  return decrypted.subarray(20, 20 + contentLen).toString('utf8');
}

function xmlField(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (!m) return '';
  return m[1].replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

async function logWecomEvent(userId: number, externalUserid: string, content: string, direction: 'in' | 'out' = 'out', msgType = 'event') {
  await query(
    `INSERT INTO growth_wecom_message (user_id, external_userid, direction, msg_type, content)
     VALUES ($1,$2,$3,$4,$5)`,
    [userId, externalUserid, direction, msgType, content.slice(0, 2000)],
  );
  await query(
    `UPDATE growth_wecom_customer SET last_msg_at = NOW(), updated_at = NOW()
     WHERE user_id=$1 AND external_userid=$2`,
    [userId, externalUserid],
  );
}

/** 处理企微回调事件；返回 null 表示无需处理 */
export async function handleWecomCallback(userId: number, xml: string): Promise<{ handled: boolean; event?: string }> {
  const cfg = await getWecomConfigRow(userId);
  if (!cfg) return { handled: false };
  const corpId = xmlField(xml, 'CorpId') || xmlField(xml, 'ToUserName');
  if (cfg.corp_id && corpId && corpId !== cfg.corp_id) {
    return { handled: false };
  }
  const event = xmlField(xml, 'Event');
  const changeType = xmlField(xml, 'ChangeType');
  const externalUserid = xmlField(xml, 'ExternalUserID');
  const userid = xmlField(xml, 'UserID');
  const state = xmlField(xml, 'State');
  const welcomeCode = xmlField(xml, 'WelcomeCode');

  if (event !== 'change_external_contact' || !externalUserid) {
    return { handled: false, event };
  }

  if (changeType === 'add_external_contact' || changeType === 'add_half_external_contact') {
    await query(
      `INSERT INTO growth_wecom_customer (user_id, external_userid, follow_userid, state, last_msg_at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (user_id, external_userid) DO UPDATE SET
         follow_userid = COALESCE(EXCLUDED.follow_userid, growth_wecom_customer.follow_userid),
         state = COALESCE(EXCLUDED.state, growth_wecom_customer.state),
         last_msg_at = NOW(), updated_at = NOW()`,
      [userId, externalUserid, userid || null, state || null],
    );
    await logWecomEvent(userId, externalUserid, `客户已添加成员${userid ? `（${userid}）` : ''}${state ? `，渠道标识：${state}` : ''}`);

    // v3.0 线索池：渠道 State 使用 lead_<线索ID>（或 lead-<ID>）时自动关联并标记好友已通过
    const leadMatch = /^lead[-_](\d+)$/.exec(String(state || ''));
    if (leadMatch) {
      const leadId = Number(leadMatch[1]);
      const bound = await query(
        `UPDATE growth_lead
         SET wecom_external_userid = $3, wecom_friend_status = 'passed',
             wecom_friend_synced_at = NOW(), updated_at = NOW()
         WHERE user_id = $1 AND id = $2
         RETURNING id`,
        [userId, leadId, externalUserid],
      );
      if (bound.rows[0]) {
        await logWecomEvent(userId, externalUserid, `已关联线索 #${leadId}，好友状态：已通过`);
      }
    }

    if (cfg.enabled && cfg.welcome_enabled && welcomeCode) {
      const rule: any = await matchWelcomeRule(userId, state || undefined);
      if (rule) {
        try {
          const { token } = await getToken(userId);
          await wecomPost(token, '/cgi-bin/externalcontact/send_welcome_msg', {
            welcome_code: welcomeCode,
            text: { content: rule.content },
          });
          await logWecomEvent(userId, externalUserid, `自动欢迎语已发送：${rule.content}`, 'out', 'welcome');
          if (cfg.auto_tag && Array.isArray(rule.tag_ids) && rule.tag_ids.length > 0 && userid) {
            try {
              await wecomPost(token, '/cgi-bin/externalcontact/mark_tag', {
                userid,
                external_userid: externalUserid,
                add_tag: rule.tag_ids,
              });
            } catch {
              // 打标失败不影响欢迎语
            }
          }
        } catch (err: any) {
          await logWecomEvent(userId, externalUserid, `自动欢迎语发送失败：${err.message}`);
        }
      } else {
        await logWecomEvent(userId, externalUserid, '客户已添加，但未配置启用的欢迎语规则');
      }
    }
    return { handled: true, event: changeType };
  }

  if (changeType === 'del_external_contact' || changeType === 'del_follow_user') {
    await query(
      `UPDATE growth_wecom_customer SET state='deleted', updated_at=NOW()
       WHERE user_id=$1 AND external_userid=$2`,
      [userId, externalUserid],
    );
    await query(
      `UPDATE growth_lead
       SET wecom_friend_status='failed', wecom_friend_synced_at=NOW(), updated_at=NOW()
       WHERE user_id=$1 AND wecom_external_userid=$2`,
      [userId, externalUserid],
    );
    await logWecomEvent(
      userId,
      externalUserid,
      changeType === 'del_external_contact' ? '客户已删除成员' : '成员已删除客户',
    );
    return { handled: true, event: changeType };
  }

  return { handled: false, event };
}

export async function getWecomAccessToken(userId: number): Promise<{ token: string; cfg: WecomRawConfig }> {
  return getToken(userId);
}
