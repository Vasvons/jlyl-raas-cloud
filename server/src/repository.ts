import { query, withTransaction, PoolClient } from './db';
import { encrypt, decrypt } from './utils/crypto';
import crypto from 'crypto';

// ============ 用户管理 ============

export interface User {
  id: number;
  username: string;
  password: string;
  phone: string;
  email: string;
  url: string;
  address: string;
  level: string;
  cid: string;
  date_time: string;
  create_time: Date;
  update_time: Date;
  // v2.5.35：代理客户端账号系统字段
  role?: 'super_admin' | 'admin' | 'agent' | 'customer';
  parent_admin_id?: number | null;
  status?: 'active' | 'disabled' | 'expired';
  expire_at?: Date | null;
  license_key?: string | null;
}

export async function findUserByUsername(username: string): Promise<User | null> {
  const result = await query('SELECT * FROM users WHERE username = $1', [username]);
  return result.rows[0] || null;
}

export async function findUserById(id: number): Promise<User | null> {
  const result = await query('SELECT * FROM users WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function getAllUsers(): Promise<any[]> {
  const result = await query('SELECT id, username, phone, email, url, address, level, cid, date_time, create_time FROM users ORDER BY id');
  return result.rows;
}

// 分页查询用户
export async function getUsersByPage(pageNum: number, pageSize: number): Promise<{ list: any[]; total: number }> {
  const offset = (pageNum - 1) * pageSize;
  // v2.5.35：只返回客户账号（role='customer' 或 level='0'），排除管理员/代理账号
  // 这里是聚量GEO中枢的客户管理页面，不应显示管理员账号
  const countResult = await query(
    `SELECT COUNT(*) as total FROM users WHERE (role = 'customer' OR role IS NULL) AND (level = '0' OR level IS NULL)`
  );
  const total = parseInt(countResult.rows[0].total);
  const result = await query(
    `SELECT id, username, phone, email, url, address, level, cid, date_time, create_time
     FROM users
     WHERE (role = 'customer' OR role IS NULL) AND (level = '0' OR level IS NULL)
     ORDER BY id LIMIT $1 OFFSET $2`,
    [pageSize, offset]
  );
  return { list: result.rows, total };
}

export async function createUser(user: any): Promise<number> {
  const result = await query(
    `INSERT INTO users (username, password, phone, email, url, address, level, cid, date_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [user.username, user.password, user.phone || '', user.email || '', user.url || '',
     user.address || '', user.level || '0', user.cid || '', user.dateTime || '']
  );
  return result.rows[0].id;
}

export async function updateUser(id: number, user: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;

  // 动态构建 SET 子句，只更新提供的字段，避免覆盖未发送的字段
  if (user.username !== undefined) {
    fields.push(`username = $${paramIndex++}`);
    values.push(user.username);
  }
  if (user.password !== undefined) {
    fields.push(`password = $${paramIndex++}`);
    values.push(user.password);
  }
  if (user.phone !== undefined) {
    fields.push(`phone = $${paramIndex++}`);
    values.push(user.phone);
  }
  if (user.email !== undefined) {
    fields.push(`email = $${paramIndex++}`);
    values.push(user.email);
  }
  if (user.url !== undefined) {
    fields.push(`url = $${paramIndex++}`);
    values.push(user.url);
  }
  if (user.address !== undefined) {
    fields.push(`address = $${paramIndex++}`);
    values.push(user.address);
  }
  if (user.level !== undefined) {
    fields.push(`level = $${paramIndex++}`);
    values.push(user.level);
  }
  if (user.cid !== undefined) {
    fields.push(`cid = $${paramIndex++}`);
    values.push(user.cid);
  }
  if (user.dateTime !== undefined) {
    fields.push(`date_time = $${paramIndex++}`);
    values.push(user.dateTime);
  }

  if (fields.length === 0) {
    return; // 没有字段需要更新
  }

  fields.push(`update_time = CURRENT_TIMESTAMP`);
  values.push(id);

  await query(
    `UPDATE users SET ${fields.join(', ')} WHERE id = $${paramIndex}`,
    values
  );
}

export async function deleteUser(id: number): Promise<void> {
  await query('DELETE FROM users WHERE id = $1', [id]);
}

// ============ v2.5.35 代理客户端账号系统 ============

/** 查询管理员列表（role 为 super_admin 或 admin） */
export async function getAdminAccounts(): Promise<any[]> {
  const result = await query(
    `SELECT u.id, u.username, u.phone, u.email, u.role, u.status, u.create_time, u.update_time,
            (SELECT COUNT(*) FROM admin_agent_assign aaa WHERE aaa.admin_user_id = u.id) AS agent_count
     FROM users u
     WHERE u.role IN ('super_admin', 'admin') OR u.level = '1'
     ORDER BY CASE WHEN u.role = 'super_admin' THEN 0 ELSE 1 END, u.id`
  );
  return result.rows;
}

/** 创建管理员账号 */
export async function createAdminAccount(data: {
  username: string;
  password: string;
  phone?: string;
  email?: string;
  role?: 'admin';
}): Promise<number> {
  const result = await query(
    `INSERT INTO users (username, password, phone, email, level, role, status)
     VALUES ($1, $2, $3, $4, '1', 'admin', 'active') RETURNING id`,
    [data.username, data.password, data.phone || '', data.email || '']
  );
  return result.rows[0].id;
}

/** 查询代理列表 */
export async function getAgentAccounts(): Promise<any[]> {
  const result = await query(
    `SELECT u.id, u.username, u.phone, u.email, u.role, u.status, u.expire_at, u.license_key,
            u.parent_admin_id, u.create_time, u.max_devices,
            p.username AS parent_admin_name,
            (SELECT MAX(heartbeat_at) FROM agent_heartbeat ah WHERE ah.agent_user_id = u.id) AS last_heartbeat,
            (SELECT COUNT(*) FROM agent_device_binding adb WHERE adb.agent_user_id = u.id) AS device_count,
            (SELECT json_agg(module_code) FROM agent_module_grant amg
             WHERE amg.agent_user_id = u.id AND amg.status = 'active') AS granted_modules
     FROM users u
     LEFT JOIN users p ON p.id = u.parent_admin_id
     WHERE u.role = 'agent'
     ORDER BY u.id`
  );
  return result.rows;
}

/** 创建代理账号 */
export async function createAgentAccount(data: {
  username: string;
  password: string;
  phone?: string;
  email?: string;
  parent_admin_id?: number;
  expire_at?: Date | null;
  max_devices?: number;
}): Promise<{ id: number; license_key: string }> {
  // 生成 license_key：32 字节随机 + hex
  const licenseKey = crypto.randomBytes(32).toString('hex');
  // v2.5.38：max_devices 默认 2，写入数据库由管理端配置
  const maxDevices = Number(data.max_devices) > 0 ? Number(data.max_devices) : 2;
  const result = await query(
    `INSERT INTO users (username, password, phone, email, level, role, status, parent_admin_id, expire_at, license_key, max_devices)
     VALUES ($1, $2, $3, $4, '2', 'agent', 'active', $5, $6, $7, $8) RETURNING id, license_key`,
    [data.username, data.password, data.phone || '', data.email || '',
     data.parent_admin_id || null, data.expire_at || null, licenseKey, maxDevices]
  );
  return { id: result.rows[0].id, license_key: result.rows[0].license_key };
}

/** 通用更新用户字段（含代理字段） */
export async function updateUserV2(id: number, data: {
  password?: string;
  phone?: string;
  email?: string;
  status?: 'active' | 'disabled' | 'expired';
  parent_admin_id?: number | null;
  expire_at?: Date | null;
  max_devices?: number;
}): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;
  if (data.password !== undefined) { fields.push(`password = $${paramIndex++}`); values.push(data.password); }
  if (data.phone !== undefined) { fields.push(`phone = $${paramIndex++}`); values.push(data.phone); }
  if (data.email !== undefined) { fields.push(`email = $${paramIndex++}`); values.push(data.email); }
  if (data.status !== undefined) { fields.push(`status = $${paramIndex++}`); values.push(data.status); }
  if (data.parent_admin_id !== undefined) { fields.push(`parent_admin_id = $${paramIndex++}`); values.push(data.parent_admin_id); }
  if (data.expire_at !== undefined) { fields.push(`expire_at = $${paramIndex++}`); values.push(data.expire_at); }
  if (data.max_devices !== undefined) { fields.push(`max_devices = $${paramIndex++}`); values.push(Number(data.max_devices) > 0 ? Number(data.max_devices) : 2); }
  if (fields.length === 0) return;
  fields.push(`update_time = CURRENT_TIMESTAMP`);
  values.push(id);
  await query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${paramIndex}`, values);
}

/** 分配代理给管理员 */
export async function assignAgentToAdmin(adminUserId: number, agentUserId: number): Promise<void> {
  await query(
    `INSERT INTO admin_agent_assign (admin_user_id, agent_user_id) VALUES ($1, $2)
     ON CONFLICT (admin_user_id, agent_user_id) DO NOTHING`,
    [adminUserId, agentUserId]
  );
}

/** 取消代理与管理员的分配 */
export async function unassignAgentFromAdmin(adminUserId: number, agentUserId: number): Promise<void> {
  await query(
    `DELETE FROM admin_agent_assign WHERE admin_user_id = $1 AND agent_user_id = $2`,
    [adminUserId, agentUserId]
  );
}

/** 查询某管理员负责的代理 */
export async function getAgentsByAdminId(adminUserId: number): Promise<any[]> {
  const result = await query(
    `SELECT u.id, u.username, u.phone, u.email, u.status, u.expire_at
     FROM admin_agent_assign aaa
     JOIN users u ON u.id = aaa.agent_user_id
     WHERE aaa.admin_user_id = $1 AND u.role = 'agent'
     ORDER BY u.id`,
    [adminUserId]
  );
  return result.rows;
}

/** 查询某代理的板块授权 */
export async function getAgentGrants(agentUserId: number): Promise<any[]> {
  const result = await query(
    `SELECT amg.*, g.username AS granter_name
     FROM agent_module_grant amg
     LEFT JOIN users g ON g.id = amg.granted_by
     WHERE amg.agent_user_id = $1
     ORDER BY amg.granted_at DESC`,
    [agentUserId]
  );
  // v2.5.36：兼容旧版 module_code（agent_company/lingxi_site/geo_hub → harness/sites/geo）
  // 旧版管理后台用错了代码，这里运行时转换，保证已创建的授权仍能被代理端识别
  const CODE_MAP: Record<string, string> = {
    agent_company: 'harness',
    lingxi_site: 'sites',
    geo_hub: 'geo',
  };
  return result.rows.map((row: any) => {
    if (row.module_code && CODE_MAP[row.module_code]) {
      return { ...row, module_code: CODE_MAP[row.module_code] };
    }
    return row;
  });
}

/** 授权代理使用某板块 */
export async function grantAgentModule(data: {
  agent_user_id: number;
  module_code: string;
  granted_by: number;
  expire_at?: Date | null;
  config?: any;
}): Promise<{ id: number }> {
  const result = await query(
    `INSERT INTO agent_module_grant (agent_user_id, module_code, granted_by, expire_at, config, status)
     VALUES ($1, $2, $3, $4, $5, 'active')
     ON CONFLICT (agent_user_id, module_code)
     DO UPDATE SET granted_by = $3, expire_at = $4, config = $5, status = 'active', granted_at = NOW()
     RETURNING id`,
    [data.agent_user_id, data.module_code, data.granted_by, data.expire_at || null, JSON.stringify(data.config || {})]
  );
  return { id: result.rows[0]?.id || 0 };
}

/** 撤销代理某板块授权 */
export async function revokeAgentModule(agentUserId: number, moduleCode: string): Promise<void> {
  await query(
    `UPDATE agent_module_grant SET status = 'revoked' WHERE agent_user_id = $1 AND module_code = $2`,
    [agentUserId, moduleCode]
  );
}

/** 记录代理心跳 */
export async function recordAgentHeartbeat(data: {
  agent_user_id: number;
  client_version?: string;
  ip?: string;
  machine_id?: string;
}): Promise<void> {
  await query(
    `INSERT INTO agent_heartbeat (agent_user_id, client_version, ip, machine_id)
     VALUES ($1, $2, $3::inet, $4)`,
    [data.agent_user_id, data.client_version || null, data.ip || null, data.machine_id || null]
  );
  // 同步更新设备绑定的最后心跳时间
  if (data.machine_id) {
    await query(
      `UPDATE agent_device_binding SET last_heartbeat_at = NOW()
       WHERE agent_user_id = $1 AND machine_id = $2`,
      [data.agent_user_id, data.machine_id]
    );
  }
}

/** 绑定代理设备（超出限制返回 false） */
export async function bindAgentDevice(
  agentUserId: number,
  machineId: string,
  machineInfo: any,
  maxDevices: number = 2
): Promise<boolean> {
  // 检查是否已绑定
  const existing = await query(
    `SELECT id FROM agent_device_binding WHERE agent_user_id = $1 AND machine_id = $2`,
    [agentUserId, machineId]
  );
  if (existing.rows.length > 0) {
    // 已绑定，更新心跳时间
    await query(
      `UPDATE agent_device_binding SET last_heartbeat_at = NOW(), machine_info = $3
       WHERE agent_user_id = $1 AND machine_id = $2`,
      [agentUserId, machineId, JSON.stringify(machineInfo || {})]
    );
    return true;
  }
  // 检查设备数量
  const countResult = await query(
    `SELECT COUNT(*) as count FROM agent_device_binding WHERE agent_user_id = $1`,
    [agentUserId]
  );
  if (parseInt(countResult.rows[0].count) >= maxDevices) {
    return false;
  }
  await query(
    `INSERT INTO agent_device_binding (agent_user_id, machine_id, machine_info) VALUES ($1, $2, $3)`,
    [agentUserId, machineId, JSON.stringify(machineInfo || {})]
  );
  return true;
}

/** 查询代理已绑定设备列表 */
export async function getAgentDevices(agentUserId: number): Promise<any[]> {
  const result = await query(
    `SELECT machine_id, machine_info, first_bind_at, last_heartbeat_at
     FROM agent_device_binding WHERE agent_user_id = $1 ORDER BY first_bind_at`,
    [agentUserId]
  );
  return result.rows;
}

/** 解绑代理设备 */
export async function unbindAgentDevice(agentUserId: number, machineId: string): Promise<void> {
  await query(
    `DELETE FROM agent_device_binding WHERE agent_user_id = $1 AND machine_id = $2`,
    [agentUserId, machineId]
  );
}

export async function updateUserDateTime(userId: string, dateTime: string): Promise<void> {
  await query('UPDATE users SET date_time = $1, update_time = CURRENT_TIMESTAMP WHERE id = $2', [dateTime, userId]);
}

// 获取用户最新数据时间
export async function getUserLatestDataTime(userId: string): Promise<string> {
  // create_time存储的是UTC时间，需要转换为北京时间显示
  // 先 AT TIME ZONE 'UTC' 标记为UTC，再 AT TIME ZONE 'Asia/Shanghai' 转为北京时间
  const result = await query(
    "SELECT to_char((MAX(create_time) AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as latest FROM keyword_search_rank WHERE user_id = $1",
    [userId]
  );
  return result.rows[0]?.latest || '';
}

// ============ 平台管理 ============

export async function getAllPlatforms(): Promise<any[]> {
  const result = await query(`
    SELECT id, pt FROM pt
    ORDER BY CASE pt
      WHEN '豆包' THEN 1 WHEN 'DeepSeek' THEN 2 WHEN '腾讯元宝' THEN 3
      WHEN '通义千问' THEN 4 WHEN '纳米' THEN 5 WHEN '文心一言' THEN 6
      WHEN '智谱AI' THEN 7 WHEN 'Kimi' THEN 8 ELSE 99 END
    `);
  return result.rows;
}

// ============ 关键词收录记录 ============

export interface SearchRankParams {
  userId?: string;
  platform?: string;
  keyword?: string;
  scene?: boolean;
  type?: string;  // keywords | brand | scene
  brandId?: number;  // v3.x 品牌词层级：按品牌词过滤
  page?: number;
  pageSize?: number;
}

export async function getKeywordSearchRank(params: SearchRankParams) {
  const page = params.page || 1;
  const pageSize = params.pageSize || 20;
  const offset = (page - 1) * pageSize;

  // ============ 构建统一参数数组 ============
  // 真实结果与生成结果共享 userId / platform 参数（PostgreSQL 允许同一 $N 多次引用）
  const hasPlatform = !!(params.platform && params.platform !== '全部');
  const hasKeyword = !!params.keyword;
  const hasBrand = !!params.brandId;

  const args: any[] = [params.userId]; // $1 = userId
  let argIdx = 1;

  // $2 = platform（如果存在，真实结果和生成结果共用）
  let platformParamIdx = 0;
  if (hasPlatform) {
    argIdx++;
    platformParamIdx = argIdx;
    args.push(params.platform);
  }

  // $3 = keyword（如果存在，仅生成结果使用）
  let keywordParamIdx = 0;
  if (hasKeyword) {
    argIdx++;
    keywordParamIdx = argIdx;
    args.push(`%${params.keyword}%`);
  }

  // 品牌词过滤参数（如果存在，真实结果和生成结果共用）
  // 通过 zlgjc.brand_id 判断记录关键词是否归属指定品牌词
  let brandParamIdx = 0;
  if (hasBrand) {
    argIdx++;
    brandParamIdx = argIdx;
    args.push(params.brandId);
  }

  // LIMIT / OFFSET 参数（放在最后，用于外层包装查询）
  argIdx++;
  const limitParamIdx = argIdx;
  args.push(pageSize);
  argIdx++;
  const offsetParamIdx = argIdx;
  args.push(offset);

  // ============ 真实结果 WHERE 条件 ============
  // 搜索详情只展示命中品牌的记录（brand_matched=true），未命中的不出现
  // 按 tab 类型附加过滤：
  // - keywords tab: keyword_type=0 的真实记录（蒸馏词库任务的结果）
  // - brand tab: keyword_type=1 的真实记录（品牌词库任务的结果）
  // - scene tab: has_contact=true 的真实记录（不论 keyword_type）
  // - 不传 type: 所有 brand_matched=true 的真实记录
  const realWhere = [`rcr.user_id = $1`, `rcr.brand_matched = true`];
  if (hasPlatform) {
    realWhere.push(`rcr.platform = $${platformParamIdx}`);
  }
  if (hasBrand) {
    realWhere.push(`EXISTS (SELECT 1 FROM zlgjc zb WHERE zb.value = rcr.keyword AND zb.userid = rcr.user_id AND zb.brand_id = $${brandParamIdx})`);
  }
  if (params.type === 'keywords') {
    realWhere.push(`rcr.keyword_type = 0`);
  } else if (params.type === 'brand') {
    realWhere.push(`rcr.keyword_type = 1`);
  } else if (params.type === 'scene') {
    realWhere.push(`rcr.has_contact = true`);
  }
  const realWhereClause = realWhere.join(' AND ');

  // ============ 生成结果 WHERE 条件（保持原逻辑完全不变）============
  const genWhere = [`k.user_id = $1`, 'k.query_time IS NOT NULL'];
  if (hasPlatform) {
    genWhere.push(`k.platform = $${platformParamIdx}`);
  }
  if (hasKeyword) {
    genWhere.push(`(k.expanded_keyword ILIKE $${keywordParamIdx} OR k.distillate_keyword ILIKE $${keywordParamIdx})`);
  }
  if (hasBrand) {
    genWhere.push(`EXISTS (SELECT 1 FROM zlgjc zb WHERE zb.value = k.distillate_keyword AND zb.userid = k.user_id AND zb.brand_id = $${brandParamIdx})`);
  }
  // 类型过滤
  if (params.type === 'keywords') {
    // 关键词搜索：只统计蒸馏关键词（keyword_type=0）
    genWhere.push(`EXISTS (SELECT 1 FROM zlgjc z3 WHERE z3.value = k.distillate_keyword AND z3.userid = k.user_id AND z3.keyword_type = 0)`);
  } else if (params.type === 'brand') {
    // 品牌搜索：distillate_keyword 在品牌关键词库中（keyword_type=1）
    genWhere.push(`EXISTS (SELECT 1 FROM zlgjc z3 WHERE z3.value = k.distillate_keyword AND z3.userid = k.user_id AND z3.keyword_type = 1)`);
  } else if (params.type === 'scene') {
    // 联系方式：has_lxfs = 1
    genWhere.push(`EXISTS (SELECT 1 FROM zlgjc z2 INNER JOIN zlgjcurl u2 ON z2.id = u2.zlgjcid WHERE z2.value = k.distillate_keyword AND z2.userid = k.user_id AND u2.has_lxfs = 1 AND u2.pt = k.platform)`);
  }
  const genWhereClause = genWhere.join(' AND ');

  // ============ 查询总数（包含真实结果 + 生成结果）============
  // 排除末尾的 LIMIT/OFFSET 参数
  // 同样过滤 raw_content 过短的脏数据（与列表查询保持一致）
  const countArgs = args.slice(0, -2);
  const realWhereWithContent = realWhereClause + ' AND COALESCE(LENGTH(rcr.raw_content), 0) >= 30';
  const countResult = await query(
    `SELECT COUNT(*) as total FROM (
       SELECT 1 FROM real_collect_record rcr WHERE ${realWhereWithContent}
       UNION ALL
       SELECT 1 FROM keyword_search_rank k WHERE ${genWhereClause}
     ) combined`,
    countArgs
  );
  const total = parseInt(countResult.rows[0].total);

  // ============ 查询列表（真实结果置顶，UNION ALL 连接）============
  const listResult = await query(
    `SELECT * FROM (
       -- 真实查询结果（置顶展示）
       -- url/zlgjc_url 规则：
       --   1. 优先使用 share_url（支持分享的平台）
       --   2. share_url 为空但有 static_page_id 时，使用静态页 URL
       -- v2.0.10: 去掉 static_page_id IS NOT NULL 判断，回归 SPEC 描述的无条件兜底
       -- 原逻辑当 share_url 和 static_page_id 同时为 NULL 时返回 NULL，导致搜索详情不显示链接
       -- 但搜索详情已过滤 brand_matched=true + raw_content>=30，不需要再用 static_page_id 二次过滤
       SELECT
         rcr.id,
         rcr.keyword AS expanded_keyword,
         rcr.keyword AS distillate_keyword,
         rcr.platform,
         rcr.user_id,
         rcr.query_time,
         COALESCE(rcr.share_url, '/api/real-collect/results/' || rcr.id || '/page') AS url,
         rcr.create_time,
         COALESCE(rcr.share_url, '/api/real-collect/results/' || rcr.id || '/page') AS zlgjc_url,
         CASE WHEN rcr.has_contact THEN 1 ELSE 0 END AS has_lxfs,
         'real' AS source
       FROM real_collect_record rcr
       WHERE ${realWhereClause}
         AND COALESCE(LENGTH(rcr.raw_content), 0) >= 30

       UNION ALL

       -- 生成结果（保持原逻辑不变）
       SELECT
         k.id,
         k.expanded_keyword,
         k.distillate_keyword,
         k.platform,
         k.user_id,
         k.query_time,
         k.url,
         k.create_time,
         u.url AS zlgjc_url,
         u.has_lxfs,
         'generated' AS source
       FROM keyword_search_rank k
       LEFT JOIN zlgjc z ON z.value = k.distillate_keyword AND z.userid = k.user_id
       LEFT JOIN zlgjcurl u ON u.zlgjcid = z.id AND u.pt = k.platform
       WHERE ${genWhereClause}
     ) combined
     ORDER BY
       CASE WHEN source = 'real' THEN 0 ELSE 1 END,
       query_time DESC,
       create_time DESC
     LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}`,
    args
  );

  return { list: listResult.rows, total, page, pageSize };
}

// 获取关键词数量统计（只统计已收录的）
export async function getKeywordCount(userId: string) {
  const result = await query(
    `SELECT
       COUNT(DISTINCT expanded_keyword) as core_count,
       COUNT(DISTINCT distillate_keyword) as distillate_count,
       COUNT(*) as total_count
     FROM keyword_search_rank WHERE user_id = $1 AND query_time IS NOT NULL`,
    [userId]
  );
  return result.rows[0];
}

// 获取平台占比（只统计已收录的，支持按类型过滤，支持按品牌词过滤）
export async function getPlatformRatio(userId: string, type?: string, brandId?: number) {
  // 构建生成结果的额外WHERE条件
  let genExtraWhere = '';
  if (brandId) {
    genExtraWhere += ` AND EXISTS (SELECT 1 FROM zlgjc zb WHERE zb.value = k.distillate_keyword AND zb.userid = k.user_id AND zb.brand_id = ${brandId})`;
  }
  if (type === 'keywords') {
    // 关键词搜索：只统计蒸馏关键词（keyword_type=0）
    genExtraWhere += ` AND EXISTS (SELECT 1 FROM zlgjc z3 WHERE z3.value = k.distillate_keyword AND z3.userid = k.user_id AND z3.keyword_type = 0)`;
  } else if (type === 'brand') {
    // 品牌搜索：distillate_keyword 在品牌关键词库中（keyword_type=1）
    genExtraWhere += ` AND EXISTS (SELECT 1 FROM zlgjc z3 WHERE z3.value = k.distillate_keyword AND z3.userid = k.user_id AND z3.keyword_type = 1)`;
  } else if (type === 'scene') {
    // 联系方式：has_lxfs = 1
    genExtraWhere += ` AND EXISTS (SELECT 1 FROM zlgjc z2 INNER JOIN zlgjcurl u2 ON z2.id = u2.zlgjcid WHERE z2.value = k.distillate_keyword AND z2.userid = k.user_id AND u2.has_lxfs = 1 AND u2.pt = k.platform)`;
  }

  // 真实结果的额外WHERE条件（与 getKeywordSearchRank 保持一致：只统计命中品牌的记录）
  let realExtraWhere = `AND rcr.brand_matched = true`;
  if (brandId) {
    realExtraWhere += ` AND EXISTS (SELECT 1 FROM zlgjc zb WHERE zb.value = rcr.keyword AND zb.userid = rcr.user_id AND zb.brand_id = ${brandId})`;
  }
  if (type === 'keywords') {
    // 关键词搜索：keyword_type=0 的真实记录
    realExtraWhere += ` AND rcr.keyword_type = 0`;
  } else if (type === 'brand') {
    // 品牌搜索：keyword_type=1 的真实记录
    realExtraWhere += ` AND rcr.keyword_type = 1`;
  } else if (type === 'scene') {
    // 联系方式：has_contact=true 的真实记录
    realExtraWhere += ` AND rcr.has_contact = true`;
  }

  const result = await query(
    `SELECT p.pt, COUNT(c.platform) as count
     FROM pt p
     LEFT JOIN (
       SELECT rcr.platform FROM real_collect_record rcr
       WHERE rcr.user_id = $1 ${realExtraWhere}
       UNION ALL
       SELECT k.platform FROM keyword_search_rank k
       WHERE k.user_id = $1 AND k.query_time IS NOT NULL ${genExtraWhere}
     ) c ON c.platform = p.pt
     GROUP BY p.pt
     ORDER BY CASE p.pt
       WHEN '豆包' THEN 1 WHEN 'DeepSeek' THEN 2 WHEN '腾讯元宝' THEN 3
       WHEN '通义千问' THEN 4 WHEN '纳米' THEN 5 WHEN '文心一言' THEN 6
       WHEN '智谱AI' THEN 7 WHEN 'Kimi' THEN 8 ELSE 99 END`,
    [userId]
  );
  return result.rows;
}

// 获取核心关键词排名（排除品牌关键词，只统计已收录的，支持按品牌词过滤）
export async function getCoreKeywordRank(userId: string, limit: number = 20, brandId?: number) {
  const brandFilter = brandId
    ? ` AND EXISTS (SELECT 1 FROM zlgjc zb WHERE zb.value = k.distillate_keyword AND zb.userid = k.user_id AND zb.brand_id = ${brandId})`
    : '';
  const result = await query(
    `SELECT expanded_keyword as keyword, COUNT(*) as count
     FROM keyword_search_rank k
     WHERE k.user_id = $1 AND k.expanded_keyword != '' AND k.query_time IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pp p
         WHERE p.pp = k.expanded_keyword AND p.user_id = k.user_id
       )${brandFilter}
     GROUP BY expanded_keyword
     ORDER BY count DESC
     LIMIT $2`,
    [userId, limit]
  );
  return result.rows;
}

// ============ 蒸馏关键词库 ============

export async function getZlgjcByUserId(userId: string, keywordType?: number) {
  if (keywordType !== undefined) {
    const result = await query(
      'SELECT id, value, hxgjc, userid, lxfs, create_time, keyword_type FROM zlgjc WHERE userid = $1 AND keyword_type = $2 ORDER BY id',
      [userId, keywordType]
    );
    return result.rows;
  }
  const result = await query(
    'SELECT id, value, hxgjc, userid, lxfs, create_time, keyword_type FROM zlgjc WHERE userid = $1 ORDER BY id',
    [userId]
  );
  return result.rows;
}

export async function insertZlgjc(item: any): Promise<number> {
  // ON CONFLICT 去重：如果 (userid, value, keyword_type) 已存在则不插入
  // 注意：此函数不传 keyword_type，走 DEFAULT 0（蒸馏词）
  const result = await query(
    `INSERT INTO zlgjc (value, hxgjc, userid, lxfs)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (userid, value, keyword_type) DO NOTHING
     RETURNING id`,
    [item.value, item.hxgjc || '', item.userid || '', item.lxfs || '']
  );
  return result.rows[0]?.id || 0;
}

// ============ 蒸馏关键词跳转链接 ============

export async function getZlgjcUrlsByUserId(userId: string) {
  const result = await query(
    `SELECT u.id, u.zlgjcid, u.pt, u.url, u.has_lxfs
     FROM zlgjcurl u
     INNER JOIN zlgjc z ON u.zlgjcid = z.id
     WHERE z.userid = $1`,
    [userId]
  );
  return result.rows;
}

export async function upsertZlgjcUrl(item: any): Promise<number> {
  // 查找是否已存在
  const existing = await query(
    'SELECT id FROM zlgjcurl WHERE zlgjcid = $1 AND pt = $2',
    [item.zlgjcid, item.pt]
  );

  if (existing.rows.length > 0) {
    await query(
      'UPDATE zlgjcurl SET url = $1, has_lxfs = $2 WHERE id = $3',
      [item.url || '', item.hasLxfs ? 1 : 0, existing.rows[0].id]
    );
    return existing.rows[0].id;
  } else {
    const result = await query(
      'INSERT INTO zlgjcurl (zlgjcid, pt, url, has_lxfs) VALUES ($1, $2, $3, $4) RETURNING id',
      [item.zlgjcid, item.pt || '', item.url || '', item.hasLxfs ? 1 : 0]
    );
    return result.rows[0].id;
  }
}

// ============ 品牌关键词 ============

export async function getPPByUserId(userId: string, brandId?: number) {
  const brandFilter = brandId ? ' AND brand_id = $2' : '';
  const result = await query(`SELECT id, pp, user_id, brand_id FROM pp WHERE user_id = $1${brandFilter} ORDER BY id`, brandId ? [userId, brandId] : [userId]);
  return result.rows;
}

export async function insertPP(userId: string, pp: string, brandId?: number): Promise<number> {
  const result = brandId
    ? await query('INSERT INTO pp (pp, user_id, brand_id) VALUES ($1, $2, $3) RETURNING id', [pp, userId, brandId])
    : await query('INSERT INTO pp (pp, user_id) VALUES ($1, $2) RETURNING id', [pp, userId]);
  return result.rows[0].id;
}

export async function deletePP(id: number): Promise<void> {
  await query('DELETE FROM pp WHERE id = $1', [id]);
}

// ============ 品牌词（brand）============

export async function getBrandsByUserId(userId: string) {
  const result = await query('SELECT id, user_id, name, is_active, create_time FROM brand WHERE user_id = $1 ORDER BY id', [userId]);
  return result.rows;
}

export async function insertBrand(userId: string, name: string): Promise<number> {
  const result = await query('INSERT INTO brand (user_id, name) VALUES ($1, $2) RETURNING id', [userId, name]);
  return result.rows[0].id;
}

export async function updateBrand(id: number, name?: string, isActive?: boolean): Promise<void> {
  await query(
    'UPDATE brand SET name = COALESCE($2, name), is_active = COALESCE($3, is_active), update_time = NOW() WHERE id = $1',
    [id, name ?? null, isActive === undefined ? null : isActive]
  );
}

export async function deleteBrand(id: number): Promise<void> {
  await query('DELETE FROM brand WHERE id = $1', [id]);
}

// ============ 自动化写作任务（auto_writing_task）============
// v3.13：自动写作配置从「每客户单一配置」重构为「多条自动写作任务」。
// 每条任务选择品牌词(brand_id)，独立的指令/知识库/关键词/平台/每日配额/启停状态。

export async function getAutoWritingTasks(userId: string) {
  const result = await query(
    `SELECT id, user_id, brand_id, task_name, instruction_id, knowledge_id, agent_profile_id,
            daily_quota, generation_mode, cover_image_mode, cover_image_id, illustration_count,
            target_platforms, focus_cities, focus_keyword_weights, auto_publish, enable_compliance_review,
            compliance_industry, compliance_rule_ids, is_active, create_time, update_time
     FROM auto_writing_task WHERE user_id = $1 ORDER BY id DESC`,
    [userId]
  );
  return result.rows.map((r: any) => ({
    ...r,
    target_platforms: parseJsonField(r.target_platforms),
    focus_cities: parseJsonField(r.focus_cities),
    focus_keyword_weights: parseJsonField(r.focus_keyword_weights),
    compliance_rule_ids: parseJsonField(r.compliance_rule_ids),
  }));
}

export async function getAutoWritingTaskById(id: number) {
  const result = await query(
    `SELECT id, user_id, brand_id, task_name, instruction_id, knowledge_id, agent_profile_id,
            daily_quota, generation_mode, cover_image_mode, cover_image_id, illustration_count,
            target_platforms, focus_cities, focus_keyword_weights, auto_publish, enable_compliance_review,
            compliance_industry, compliance_rule_ids, is_active, create_time, update_time
     FROM auto_writing_task WHERE id = $1`,
    [id]
  );
  if (result.rows.length === 0) return null;
  const r = result.rows[0];
  return {
    ...r,
    target_platforms: parseJsonField(r.target_platforms),
    focus_cities: parseJsonField(r.focus_cities),
    focus_keyword_weights: parseJsonField(r.focus_keyword_weights),
    compliance_rule_ids: parseJsonField(r.compliance_rule_ids),
  };
}

export async function insertAutoWritingTask(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO auto_writing_task
       (user_id, brand_id, task_name, instruction_id, knowledge_id, agent_profile_id,
        daily_quota, generation_mode, cover_image_mode, cover_image_id, illustration_count,
        target_platforms, focus_cities, focus_keyword_weights, auto_publish, enable_compliance_review,
        compliance_industry, compliance_rule_ids, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     RETURNING id`,
    [
      Number(data.user_id),
      data.brand_id ? Number(data.brand_id) : null,
      String(data.task_name || '自动写作任务'),
      data.instruction_id ? Number(data.instruction_id) : null,
      data.knowledge_id ? Number(data.knowledge_id) : null,
      data.agent_profile_id ? Number(data.agent_profile_id) : null,
      Number(data.daily_quota) || 0,
      data.generation_mode || 'expert',
      data.cover_image_mode || 'random',
      data.cover_image_id ? Number(data.cover_image_id) : null,
      data.illustration_count === undefined || data.illustration_count === null ? -1 : Number(data.illustration_count),
      Array.isArray(data.target_platforms) ? JSON.stringify(data.target_platforms) : null,
      Array.isArray(data.focus_cities) ? JSON.stringify(data.focus_cities) : null,
      data.focus_keyword_weights && typeof data.focus_keyword_weights === 'object' ? JSON.stringify(data.focus_keyword_weights) : null,
      data.auto_publish === true,
      data.enable_compliance_review === true,
      data.compliance_industry || '',
      Array.isArray(data.compliance_rule_ids) ? JSON.stringify(data.compliance_rule_ids) : null,
      data.is_active === false ? false : true,
    ]
  );
  return result.rows[0].id;
}

export async function updateAutoWritingTask(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  const setField = (col: string, val: any) => {
    fields.push(`${col} = $${idx++}`);
    values.push(val);
  };
  if (data.brand_id !== undefined) setField('brand_id', data.brand_id ? Number(data.brand_id) : null);
  if (data.task_name !== undefined) setField('task_name', String(data.task_name || '自动写作任务'));
  if (data.instruction_id !== undefined) setField('instruction_id', data.instruction_id ? Number(data.instruction_id) : null);
  if (data.knowledge_id !== undefined) setField('knowledge_id', data.knowledge_id ? Number(data.knowledge_id) : null);
  if (data.agent_profile_id !== undefined) setField('agent_profile_id', data.agent_profile_id ? Number(data.agent_profile_id) : null);
  if (data.daily_quota !== undefined) setField('daily_quota', Number(data.daily_quota) || 0);
  if (data.generation_mode !== undefined) setField('generation_mode', data.generation_mode || 'expert');
  if (data.cover_image_mode !== undefined) setField('cover_image_mode', data.cover_image_mode || 'random');
  if (data.cover_image_id !== undefined) setField('cover_image_id', data.cover_image_id ? Number(data.cover_image_id) : null);
  if (data.illustration_count !== undefined) setField('illustration_count', data.illustration_count === undefined || data.illustration_count === null ? -1 : Number(data.illustration_count));
  if (data.target_platforms !== undefined) setField('target_platforms', Array.isArray(data.target_platforms) ? JSON.stringify(data.target_platforms) : null);
  if (data.focus_cities !== undefined) setField('focus_cities', Array.isArray(data.focus_cities) ? JSON.stringify(data.focus_cities) : null);
  if (data.focus_keyword_weights !== undefined) setField('focus_keyword_weights', data.focus_keyword_weights && typeof data.focus_keyword_weights === 'object' ? JSON.stringify(data.focus_keyword_weights) : null);
  if (data.auto_publish !== undefined) setField('auto_publish', data.auto_publish === true);
  if (data.enable_compliance_review !== undefined) setField('enable_compliance_review', data.enable_compliance_review === true);
  if (data.compliance_industry !== undefined) setField('compliance_industry', data.compliance_industry || '');
  if (data.compliance_rule_ids !== undefined) setField('compliance_rule_ids', Array.isArray(data.compliance_rule_ids) ? JSON.stringify(data.compliance_rule_ids) : null);
  if (data.is_active !== undefined) setField('is_active', data.is_active === false ? false : true);
  if (fields.length === 0) return;
  values.push(id);
  await query(
    `UPDATE auto_writing_task SET ${fields.join(', ')}, update_time = NOW() WHERE id = $${idx}`,
    values
  );
}

export async function deleteAutoWritingTask(id: number): Promise<void> {
  await query('DELETE FROM auto_writing_task WHERE id = $1', [id]);
}

export async function toggleAutoWritingTask(id: number, isActive: boolean): Promise<void> {
  await query('UPDATE auto_writing_task SET is_active = $2, update_time = NOW() WHERE id = $1', [id, isActive]);
}

function parseJsonField(v: any): any {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return null; }
  }
  return v;
}

// 获取某品牌词下的蒸馏关键词（zlgjc，keyword_type=0）
export async function getZlgjcByBrand(brandId: number) {
  const result = await query(
    'SELECT id, value, hxgjc, userid, keyword_type FROM zlgjc WHERE brand_id = $1 ORDER BY id',
    [brandId]
  );
  return result.rows;
}

// ============ 任务管理 ============

export async function getAllTasks(userId?: string) {
  let sql = `
    SELECT t.*, tp.generated_num,
           u.username as user_name
    FROM task_info t
    LEFT JOIN task_progress tp ON t.id = tp.task_id
    LEFT JOIN users u ON t.user_id = u.id::text
  `;
  let args: any[] = [];
  if (userId && userId !== 'all') {
    sql += ' WHERE t.user_id = $1';
    args.push(userId);
  }
  sql += ' ORDER BY t.id DESC';
  const result = await query(sql, args);
  return result.rows;
}

export async function createTask(task: any): Promise<number> {
  const result = await query(
    `INSERT INTO task_info (id, user_id, start_date, end_date, total_num, status, name)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [task.id, task.userId, task.startDate, task.endDate, task.totalNum, task.status || 'running', task.name || '']
  );
  return result.rows[0].id;
}

export async function updateTask(id: number, task: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let paramIndex = 1;

  if (task.userId !== undefined) {
    fields.push(`user_id = $${paramIndex++}`);
    values.push(task.userId);
  }
  if (task.startDate !== undefined) {
    fields.push(`start_date = $${paramIndex++}`);
    values.push(task.startDate);
  }
  if (task.endDate !== undefined) {
    fields.push(`end_date = $${paramIndex++}`);
    values.push(task.endDate);
  }
  if (task.totalNum !== undefined) {
    fields.push(`total_num = $${paramIndex++}`);
    values.push(task.totalNum);
  }
  if (task.status !== undefined) {
    fields.push(`status = $${paramIndex++}`);
    values.push(task.status);
  }
  if (task.name !== undefined) {
    fields.push(`name = $${paramIndex++}`);
    values.push(task.name);
  }

  if (fields.length === 0) {
    console.log(`[Repository] updateTask(${id}) 无字段需要更新`);
    return;
  }

  values.push(id);
  const sql = `UPDATE task_info SET ${fields.join(', ')} WHERE id = $${paramIndex}`;
  console.log(`[Repository] updateTask SQL: ${sql}`);
  console.log(`[Repository] updateTask values:`, JSON.stringify(values));

  const result = await query(sql, values);
  console.log(`[Repository] updateTask 影响行数: ${result.rowCount}`);
}

export async function deleteTask(id: number): Promise<void> {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM keyword_search_rank WHERE task_id = $1', [id]);
    await client.query('DELETE FROM daily_random WHERE task_id = $1', [id]);
    await client.query('DELETE FROM task_platform_weights WHERE task_id = $1', [id]);
    await client.query('DELETE FROM task_progress WHERE task_id = $1', [id]);
    await client.query('DELETE FROM task_info WHERE id = $1', [id]);
  });
}

// 更新任务状态
export async function updateTaskStatus(id: number, status: string): Promise<void> {
  await query('UPDATE task_info SET status = $1 WHERE id = $2', [status, id]);
}

export async function getTaskWeights(taskId: number): Promise<any[]> {
  const result = await query('SELECT platform, weight FROM task_platform_weights WHERE task_id = $1', [taskId]);
  return result.rows;
}

export async function setTaskWeights(taskId: number, weights: any[]): Promise<void> {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM task_platform_weights WHERE task_id = $1', [taskId]);
    for (const w of weights) {
      await client.query(
        'INSERT INTO task_platform_weights (task_id, platform, weight) VALUES ($1, $2, $3)',
        [taskId, w.platform, w.weight]
      );
    }
  });
}

// ============ 时区权重 ============

export async function getTaskHourWeights(taskId: number): Promise<any[]> {
  const result = await query('SELECT hour_slot, weight FROM task_hour_weights WHERE task_id = $1 ORDER BY hour_slot', [taskId]);
  return result.rows;
}

export async function setTaskHourWeights(taskId: number, weights: { hourSlot: number; weight: number }[]): Promise<void> {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM task_hour_weights WHERE task_id = $1', [taskId]);
    for (const w of weights) {
      await client.query(
        'INSERT INTO task_hour_weights (task_id, hour_slot, weight) VALUES ($1, $2, $3)',
        [taskId, w.hourSlot, w.weight]
      );
    }
  });
}

// ============ 数据生成 ============

// 获取任务已生成数量（优先从 task_progress 表读取，兼容旧数据）
// 注意：如果 task_progress 与 keyword_search_rank 实际记录数差异过大（如历史导入导致），
// 以实际记录数为准，避免进度显示与实际不符
export async function getTaskGeneratedNum(taskId: number): Promise<number> {
  // 先从 task_progress 表读取（这是任务的实际进度）
  const progressResult = await query('SELECT generated_num FROM task_progress WHERE task_id = $1', [taskId]);
  const progressNum = progressResult.rows.length > 0 ? (parseInt(progressResult.rows[0].generated_num) || 0) : 0;

  // 统计 keyword_search_rank 实际记录数
  const result = await query('SELECT COUNT(*) as count FROM keyword_search_rank WHERE task_id = $1', [taskId]);
  const actualNum = parseInt(result.rows[0].count);

  // 如果实际记录数远大于 progress 记录数（差异>100），说明是历史导入导致的不一致
  // 自动同步 progress 表，避免进度显示与实际不符
  if (actualNum > progressNum + 100) {
    console.log(`[Repository] 任务 ${taskId} 进度不一致: progress=${progressNum}, actual=${actualNum}，自动同步`);
    if (progressResult.rows.length > 0) {
      await query('UPDATE task_progress SET generated_num = $1, update_time = CURRENT_TIMESTAMP WHERE task_id = $2', [actualNum, taskId]);
    } else {
      await query('INSERT INTO task_progress (task_id, generated_num, update_time) VALUES ($1, $2, CURRENT_TIMESTAMP)', [taskId, actualNum]);
    }
    return actualNum;
  }

  return Math.max(progressNum, actualNum);
}

// 更新任务进度表（UPSERT）
export async function updateTaskProgress(taskId: number, generatedNum: number): Promise<void> {
  await query(
    `INSERT INTO task_progress (task_id, generated_num, update_time)
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (task_id) DO UPDATE SET generated_num = $2, update_time = CURRENT_TIMESTAMP`,
    [taskId, generatedNum]
  );
}

// 生成单条数据
// 数据生成和查询收录分离：
// - 生成时 create_time = NOW()，query_time = NULL（尚未被查询收录）
// - 历史补齐时 create_time = 目标日期+时区权重随机时间，query_time = create_time（模拟过去的查询收录）
// - 查询收录动作触发时，UPDATE SET query_time = NOW()（实时收录，时间真实）
export async function generateOneRecord(client: PoolClient, params: {
  userId: string;
  expandedKeyword: string;
  distillateKeyword: string;
  platform: string;
  taskId: number;
  targetDate: Date;
  hourWeights?: { hour_slot: number; weight: number }[];
  realtime?: boolean;
}) {
  if (params.realtime) {
    // 实时生成：create_time = clock_timestamp()（实时时间），query_time = NULL（等待查询展示）
    await client.query(
      `INSERT INTO keyword_search_rank
       (expanded_keyword, distillate_keyword, platform, user_id, query_time, create_time, update_time, task_id)
       VALUES ($1, $2, $3, $4, NULL, clock_timestamp(), clock_timestamp(), $5)`,
      [params.expandedKeyword, params.distillateKeyword, params.platform, params.userId, params.taskId]
    );
  } else {
    // 历史补齐：query_time = create_time = 目标日期 + 时区权重随机时间（模拟过去的查询收录）
    const queryTime = randomTimeInDate(params.targetDate, params.hourWeights);
    await client.query(
      `INSERT INTO keyword_search_rank
       (expanded_keyword, distillate_keyword, platform, user_id, query_time, create_time, update_time, task_id)
       VALUES ($1, $2, $3, $4, $5, $5, $5, $6)`,
      [params.expandedKeyword, params.distillateKeyword, params.platform, params.userId, queryTime, params.taskId]
    );
  }
}

// 查询展示动作：将待展示数据（query_time IS NULL）设置为已展示（query_time = clock_timestamp()）
// 使用 clock_timestamp() 确保返回实时时间
export async function collectRecords(taskId: number, count: number): Promise<number> {
  const result = await query(
    `UPDATE keyword_search_rank
     SET query_time = clock_timestamp(), update_time = clock_timestamp()
     WHERE id IN (
       SELECT id FROM keyword_search_rank
       WHERE task_id = $1 AND query_time IS NULL
       ORDER BY create_time ASC
       LIMIT $2
     )`,
    [taskId, count]
  );
  return result.rowCount || 0;
}

// 在指定日期范围内生成随机时间
// 支持时区权重：hourWeights 为 [{hour_slot, weight}]，slot 0=0-3, 1=3-6, ..., 7=21-24
// 若 hourWeights 为空或全为0，则使用默认分布（80% 集中在 8:00-24:00）
function randomTimeInDate(date: Date, hourWeights?: { hour_slot: number; weight: number }[]): Date {
  const result = new Date(date);

  // 检查是否有有效的时区权重
  const validWeights = (hourWeights || []).filter((w) => w.weight > 0);

  if (validWeights.length > 0) {
    // 使用时区权重：构建加权时段列表
    const weightedSlots: number[] = [];
    for (const w of validWeights) {
      for (let i = 0; i < w.weight; i++) {
        weightedSlots.push(w.hour_slot);
      }
    }

    // 随机选择一个时段
    const selectedSlot = weightedSlots[Math.floor(Math.random() * weightedSlots.length)];
    const startHour = selectedSlot * 3; // slot 0 -> 0:00, slot 1 -> 3:00, ...
    // 在该时段的3小时内随机生成时间
    // 注意：使用setUTCHours确保写入数据库的是UTC时间，避免本地时区转换导致偏移
    result.setUTCHours(startHour + Math.floor(Math.random() * 3));
    result.setUTCMinutes(Math.floor(Math.random() * 60));
    result.setUTCSeconds(Math.floor(Math.random() * 60));
  } else {
    // 默认分布：80% 集中在 8:00-24:00（UTC时间）
    const isPeak = Math.random() < 0.8;
    if (isPeak) {
      // 8:00 - 23:59:59
      result.setUTCHours(8 + Math.floor(Math.random() * 16));
      result.setUTCMinutes(Math.floor(Math.random() * 60));
      result.setUTCSeconds(Math.floor(Math.random() * 60));
    } else {
      // 0:00 - 7:59:59
      result.setUTCHours(Math.floor(Math.random() * 8));
      result.setUTCMinutes(Math.floor(Math.random() * 60));
      result.setUTCSeconds(Math.floor(Math.random() * 60));
    }
  }

  return result;
}

// 批量生成数据
// realtime=true: 当下实时生成，query_time=create_time=NOW()
// realtime=false: 历史补齐，query_time=create_time=目标日期+时区权重随机时间
export async function generateBatch(params: {
  userId: string;
  taskId: number;
  count: number;
  weights: { platform: string; weight: number }[];
  zlgjcList: { value: string; hxgjc: string }[];
  brandZlgjcList?: { value: string; hxgjc: string }[];
  ppList: string[];
  targetDate: Date;
  hourWeights?: { hour_slot: number; weight: number }[];
  realtime?: boolean;
}): Promise<void> {
  await withTransaction(async (client) => {
    // 构建加权平台列表
    const weightedPlatforms: string[] = [];
    for (const w of params.weights) {
      for (let i = 0; i < w.weight; i++) {
        weightedPlatforms.push(w.platform);
      }
    }

    // 品牌关键词池：优先使用 brandZlgjcList（keyword_type=1），为空则不生成品牌记录
    const brandPool = params.brandZlgjcList && params.brandZlgjcList.length > 0 ? params.brandZlgjcList : [];

    for (let i = 0; i < params.count; i++) {
      // 有品牌关键词池时，20% 概率生成品牌搜索记录；否则全部生成蒸馏关键词记录
      const isBrand = brandPool.length > 0 && params.ppList.length > 0 && Math.random() < 0.2;
      let expandedKeyword: string;
      let distillateKeyword: string;

      if (isBrand) {
        // 品牌搜索记录：expanded_keyword 来自品牌词表 pp，distillate_keyword 来自品牌关键词池（keyword_type=1）
        expandedKeyword = params.ppList[Math.floor(Math.random() * params.ppList.length)];
        const brandKw = brandPool[Math.floor(Math.random() * brandPool.length)];
        distillateKeyword = brandKw.value;
      } else {
        // 蒸馏关键词记录：expanded_keyword 和 distillate_keyword 都来自蒸馏关键词池（keyword_type=0）
        const zlgjc = params.zlgjcList[Math.floor(Math.random() * params.zlgjcList.length)];
        expandedKeyword = zlgjc.hxgjc || zlgjc.value;
        distillateKeyword = zlgjc.value;
      }

      // 随机选择平台
      const platform = weightedPlatforms[Math.floor(Math.random() * weightedPlatforms.length)] || '豆包';

      await generateOneRecord(client, {
        userId: params.userId,
        expandedKeyword,
        distillateKeyword,
        platform,
        taskId: params.taskId,
        targetDate: params.targetDate,
        hourWeights: params.hourWeights,
        realtime: params.realtime,
      });
    }

    // 更新用户数据时间（使用北京时间）
    await client.query(
      "UPDATE users SET date_time = to_char(clock_timestamp() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') WHERE id = $1",
      [params.userId]
    );
  });
}

// 获取/创建每日随机数
export async function getOrCreateDailyRandom(taskId: number, date: Date): Promise<number> {
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const existing = await query(
    'SELECT random_num FROM daily_random WHERE task_id = $1 AND random_date = $2',
    [taskId, dateStr]
  );

  if (existing.rows.length > 0) {
    return parseInt(existing.rows[0].random_num);
  }

  // 创建新的随机数（这里返回0，实际由调度器计算）
  return 0;
}

export async function setDailyRandom(taskId: number, date: Date, num: number): Promise<void> {
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  await query(
    `INSERT INTO daily_random (task_id, random_date, random_num)
     VALUES ($1, $2, $3)
     ON CONFLICT (task_id, random_date) DO UPDATE SET random_num = $3`,
    [taskId, dateStr, num]
  );
}

// ============ 核心关键词（distillate_keyword）============

// 分页查询核心关键词
export async function getDistillateKeywordsByPage(userId: string, pageNum: number, pageSize: number, brandId?: number) {
  const offset = (pageNum - 1) * pageSize;
  const hasBrand = brandId != null;
  const brandFilter = hasBrand ? ' AND brand_id = $2' : '';
  const countResult = await query(`SELECT COUNT(*) as total FROM distillate_keyword WHERE user_id = $1${brandFilter}`, hasBrand ? [userId, brandId] : [userId]);
  const total = parseInt(countResult.rows[0].total);
  // LIMIT/OFFSET 占位符索引随 brandId 是否出现而变化
  const limitIdx = hasBrand ? 3 : 2;
  const result = await query(
    `SELECT id, distillate_keyword, user_id, brand_id, zt, create_time FROM distillate_keyword WHERE user_id = $1${brandFilter} ORDER BY id LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
    hasBrand ? [userId, brandId, pageSize, offset] : [userId, pageSize, offset]
  );
  // 将字段名转为驼峰格式以兼容前端
  const list = result.rows.map((r: any) => ({
    id: r.id,
    userId: r.user_id,
    brandId: r.brand_id,
    distillateKeyword: r.distillate_keyword,
    zt: String(r.zt),
    createTime: r.create_time,
  }));
  return { list, total };
}

// 新增核心关键词
export async function insertDistillateKeyword(userId: string, keyword: string, brandId?: number): Promise<number> {
  const result = brandId
    ? await query(
        'INSERT INTO distillate_keyword (distillate_keyword, user_id, brand_id, zt) VALUES ($1, $2, $3, 1) RETURNING id',
        [keyword, userId, brandId]
      )
    : await query(
        'INSERT INTO distillate_keyword (distillate_keyword, user_id, zt) VALUES ($1, $2, 1) RETURNING id',
        [keyword, userId]
      );
  return result.rows[0].id;
}

// 删除核心关键词（同步删除蒸馏关键词库中由该核心词生成的组合词）
export async function deleteDistillateKeyword(id: number): Promise<void> {
  await withTransaction(async (client) => {
    // 1. 查询要删除的核心关键词文本及所属用户
    const keywordResult = await client.query(
      'SELECT distillate_keyword, user_id FROM distillate_keyword WHERE id = $1',
      [id]
    );
    if (keywordResult.rows.length === 0) return;
    const coreKeyword = keywordResult.rows[0].distillate_keyword;
    const userId = keywordResult.rows[0].user_id;

    // 2. 同步删除蒸馏关键词库（zlgjc）中由该核心词生成的组合词（keyword_type=0）
    //    先删除关联的跳转链接（zlgjcurl），再删除蒸馏词本身，保证引用完整
    const zlgjcResult = await client.query(
      'SELECT id FROM zlgjc WHERE userid = $1 AND hxgjc = $2 AND keyword_type = 0',
      [userId, coreKeyword]
    );
    const zlgjcIds = zlgjcResult.rows.map((r: any) => r.id);
    if (zlgjcIds.length > 0) {
      await client.query('DELETE FROM zlgjcurl WHERE zlgjcid = ANY($1::int[])', [zlgjcIds]);
      await client.query(
        'DELETE FROM zlgjc WHERE userid = $1 AND hxgjc = $2 AND keyword_type = 0',
        [userId, coreKeyword]
      );
    }

    // 3. 删除核心关键词本身
    await client.query('DELETE FROM distillate_keyword WHERE id = $1', [id]);
  });
}

// ============ 蒸馏关键词库（zlgjc）分页查询和删除 ============

// 分页查询蒸馏关键词库
export async function getZlgjcByPage(userId: string, pageNum: number, pageSize: number, keywordType: number = 0, brandId?: number) {
  const offset = (pageNum - 1) * pageSize;
  const hasBrand = brandId != null;
  const brandFilter = hasBrand ? ' AND brand_id = $3' : '';
  const countResult = await query(`SELECT COUNT(*) as total FROM zlgjc WHERE userid = $1 AND keyword_type = $2${brandFilter}`, hasBrand ? [userId, keywordType, brandId] : [userId, keywordType]);
  const total = parseInt(countResult.rows[0].total);
  // LIMIT/OFFSET 占位符索引随 brandId 是否出现而变化
  const limitIdx = hasBrand ? 4 : 3;
  const result = await query(
    `SELECT id, value, hxgjc, userid, brand_id, lxfs, generation_codes, create_time FROM zlgjc WHERE userid = $1 AND keyword_type = $2${brandFilter} ORDER BY id LIMIT $${limitIdx} OFFSET $${limitIdx + 1}`,
    hasBrand ? [userId, keywordType, brandId, pageSize, offset] : [userId, keywordType, pageSize, offset]
  );
  const list = result.rows.map((r: any) => ({
    id: r.id,
    value: r.value,
    userId: r.userid,
    brandId: r.brand_id,
    hxgjc: r.hxgjc,
    lxfs: r.lxfs,
    generationCodes: Array.isArray(r.generation_codes) ? r.generation_codes : [],
    createTime: r.create_time,
  }));
  return { list, total };
}

// 手动去重：删除同一用户同一keyword_type下value重复的关键词（保留id最小的）
export async function deduplicateZlgjc(userId: string, keywordType: number): Promise<{ deleted: number; remaining: number }> {
  // 先查询总数
  const beforeResult = await query(
    'SELECT COUNT(*) as total FROM zlgjc WHERE userid = $1 AND keyword_type = $2',
    [userId, keywordType]
  );
  const beforeCount = parseInt(beforeResult.rows[0].total) || 0;

  // 删除重复记录（保留每组value中id最小的一条）
  const deleteResult = await query(
    `DELETE FROM zlgjc
     WHERE id IN (
       SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY value, userid, keyword_type ORDER BY id ASC) as rn
         FROM zlgjc
         WHERE userid = $1 AND keyword_type = $2
       ) t WHERE rn > 1
     )`,
    [userId, keywordType]
  );

  const deleted = deleteResult.rowCount || 0;

  // 查询去重后的数量
  const afterResult = await query(
    'SELECT COUNT(*) as total FROM zlgjc WHERE userid = $1 AND keyword_type = $2',
    [userId, keywordType]
  );
  const remaining = parseInt(afterResult.rows[0].total) || 0;

  return { deleted, remaining };
}

// 删除蒸馏关键词（级联删除跳转链接）
export async function deleteZlgjc(id: number): Promise<void> {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM zlgjcurl WHERE zlgjcid = $1', [id]);
    await client.query('DELETE FROM zlgjc WHERE id = $1', [id]);
  });
}

// ============ 蒸馏关键词生成（笛卡尔积）============

// 生成蒸馏关键词（笛卡尔积组合）
export async function generateZlgjcKeywords(userId: string, wordGroups: { A: string[]; B: string[]; C: string[]; D: string[]; E: string[]; F: string[]; G: string[] }, keywordType: number = 0, brandId?: number) {
  const { A, B, C, D, E, F, G } = wordGroups;

  // v3.16.x：为每个短语建立内容稳定编码（组别+短语本身，如 D:工厂 / D:源头工厂）
  //   内容稳定：不依赖词在组内的顺序，删词同步删库时按精确字符串匹配——
  //   删除"工厂"只删编码含 D:工厂 的关键词，"源头工厂"编码为 D:源头工厂，不会被连带删除；
  //   词本身作编码可读性好、零冲突，与内容哈希等价（顺序无关、稳定）。
  const groupMap: Record<string, string[]> = { A, B, C, D, E, F };
  const codeMap: Record<string, Map<string, string>> = {};
  for (const letter of ['A', 'B', 'C', 'D', 'E', 'F']) {
    const m = new Map<string, string>();
    groupMap[letter].forEach((w) => {
      const tw = (w || '').trim();
      if (tw && !m.has(tw)) m.set(tw, `${letter}:${tw}`);
    });
    codeMap[letter] = m;
  }

  // 根据组合规则生成所有组合
  const combinations: { keyword: string; hxgjc: string; codes: string[] }[] = [];
  for (const combo of G) {
    const parts = combo.split('+');
    const arrays: string[][] = parts.map(p => {
      switch (p) {
        case 'A': return A;
        case 'B': return B;
        case 'C': return C;
        case 'D': return D;
        case 'E': return E;
        case 'F': return F;
        default: return [];
      }
    });

    // 笛卡尔积
    const cartesian = arrays.reduce<string[][]>((acc, curr) => {
      if (acc.length === 0) return curr.map(v => [v]);
      const result: string[][] = [];
      for (const a of acc) {
        for (const c of curr) {
          result.push([...a, c]);
        }
      }
      return result;
    }, []);

    for (const c of cartesian) {
      const keyword = c.join('');
      // v3.16.x：记录本关键词用到的短语编码（每个位置按 parts[i] 字母取对应词码）
      const codes = c.map((w, i) => codeMap[parts[i]]?.get((w || '').trim()) || '').filter(Boolean);
      // 确定核心词（hxgjc）：
      // - 蒸馏关键词（keywordType=0）：用C主词
      // - 品牌关键词（keywordType=1）：优先用B核心词，组合不含B时用A品牌词
      let hxgjc = '';
      if (keywordType === 1) {
        const bIdx = parts.indexOf('B');
        if (bIdx >= 0) {
          hxgjc = c[bIdx] || '';
        } else {
          const aIdx = parts.indexOf('A');
          hxgjc = aIdx >= 0 ? (c[aIdx] || '') : '';
        }
      } else {
        const cIdx = parts.indexOf('C');
        hxgjc = cIdx >= 0 ? (c[cIdx] || '') : '';
      }
      combinations.push({ keyword, hxgjc, codes });
    }
  }

  // 查询已存在的关键词（同类型内去重，同时读取现有编码用于"重新生成"时刷新）
  const existingResult = await query('SELECT value, generation_codes FROM zlgjc WHERE userid = $1 AND keyword_type = $2', [userId, keywordType]);
  const existing = new Map<string, string[]>();
  for (const r of existingResult.rows) {
    existing.set(r.value, Array.isArray(r.generation_codes) ? r.generation_codes.filter(Boolean) : []);
  }

  let inserted = 0;
  let duplicated = 0;

  for (const { keyword, hxgjc, codes } of combinations) {
    if (existing.has(keyword)) {
      // v3.16.x：已存在时刷新为当前内容稳定编码——用户"重新生成"后旧关键词也能带上新编码，
      //   仅在编码缺失或与当前不一致时才 UPDATE，避免大量无意义写库
      const oldCodes = existing.get(keyword) || [];
      const needUpdate = codes.length > 0 && (oldCodes.length !== codes.length || codes.some(c => !oldCodes.includes(c)));
      if (needUpdate) {
        await query(
          `UPDATE zlgjc SET generation_codes = $3 WHERE userid = $1 AND keyword_type = $2 AND value = $4`,
          [userId, keywordType, codes, keyword]
        );
        existing.set(keyword, codes);
      }
      duplicated++;
    } else {
      // ON CONFLICT 双保险：即使应用层去重失败，数据库层也会拒绝重复
      await query(
        brandId
          ? `INSERT INTO zlgjc (value, hxgjc, userid, lxfs, keyword_type, generation_codes, brand_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (userid, value, keyword_type) DO NOTHING`
          : `INSERT INTO zlgjc (value, hxgjc, userid, lxfs, keyword_type, generation_codes)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (userid, value, keyword_type) DO NOTHING`,
        brandId ? [keyword, hxgjc, userId, '', keywordType, codes, brandId] : [keyword, hxgjc, userId, '', keywordType, codes]
      );
      existing.set(keyword, codes);
      inserted++;
    }
  }

  // v3.16.x：覆盖语义——删除该用户+类型（+品牌）下"不在当前生成结果"的所有旧词（全量覆盖）
  //   全量覆盖：无论旧词是否带 generation_codes 编码（含早期无编码的自动生成词）一律清理，
  //   词库严格 = 当前生成结果，避免旧词残留。
  //   覆盖范围：
  //     - 传 brandId → 只覆盖该品牌下不在结果的词（不误伤其他品牌）
  //     - 未传 brandId → 只覆盖 brand_id IS NULL 桶（生成器全库生成归属的桶），不碰品牌词
  let overwritten = 0;
  if (combinations.length > 0) {
    const generatedValues = combinations.map(c => c.keyword);
    const brandClause = brandId ? 'AND brand_id = $3' : 'AND brand_id IS NULL';
    const valueIdx = brandId ? 4 : 3;
    const params = brandId
      ? [userId, keywordType, brandId, generatedValues]
      : [userId, keywordType, generatedValues];
    const staleRes = await query(
      `DELETE FROM zlgjc
       WHERE userid = $1 AND keyword_type = $2 ${brandClause}
         AND value <> ALL($${valueIdx}::text[])
       RETURNING id`,
      params
    );
    overwritten = staleRes.rowCount || 0;
    if (overwritten > 0) {
      const staleIds = staleRes.rows.map(r => r.id);
      // 先清理关联的跳转链接（zlgjcurl），再删除蒸馏词本身，保证引用完整
      await query('DELETE FROM zlgjcurl WHERE zlgjcid = ANY($1::int[])', [staleIds]);
    }
  }

  return {
    inserted,
    duplicated,
    overwritten,
    total: combinations.length,
    debug: {
      combos: G,
      wordCounts: { A: A.length, B: B.length, C: C.length, D: D.length, E: E.length, F: F.length },
      keywordType,
      sample: combinations.slice(0, 20).map(c => ({ keyword: c.keyword, hxgjc: c.hxgjc, codes: c.codes })),
    },
  };
}

/**
 * v3.16.x：删词同步删除关键词库（按短语编码精确匹配）
 * 场景：用户在关键词生成器里删除了某些环节的词汇（如D同义词删除了"工厂"），
 *       则词库里用到该词汇（编码 D1）的关键词同步被删除；
 *       不会因为"工厂"是"源头工厂(D2)"的子串而连带删除包含D2的关键词。
 * 删除策略：
 *   1) 新生成的关键词带 generation_codes，按编码精确删除（D1 不影响 D2）；
 *   2) 旧数据（无编码）按文本包含兜底删除，但跳过"仍在使用且包含该词的更长词"，
 *      使旧数据也能近似满足"编码隔离"的意图。
 */
export async function syncDeletedDistillateWords(userId: string, configType: string, newConfigJson: string): Promise<{ deleted: number; groups: { group: string; words: string[]; deleted: number }[] }> {
  // 确定 keyword_type
  const keywordType = configType === 'brand' ? 1 : 0;

  // 获取旧配置
  const oldConfigJson = await getKwConfig(userId, configType);
  if (!oldConfigJson) {
    return { deleted: 0, groups: [] };
  }

  let oldConfig: any;
  let newConfig: any;
  try {
    oldConfig = JSON.parse(oldConfigJson);
    newConfig = JSON.parse(newConfigJson);
  } catch {
    return { deleted: 0, groups: [] };
  }

  // 要检查的词汇组（A/B/C/D/E/F），蒸馏关键词用这些，品牌关键词只用 C/D
  const groupsToCheck = configType === 'brand' ? ['C', 'D'] : ['A', 'B', 'C', 'D', 'E', 'F'];

  // 解析词汇列表（兼容字符串和数组两种格式）
  // 切分规则与前端生成一致（逗号/顿号/换行），保证编码 D1/D2 与生成时对齐
  function parseWords(v: any): string[] {
    if (Array.isArray(v)) return v.filter((w: any) => typeof w === 'string' && w.trim()).map((w: string) => w.trim());
    if (typeof v === 'string') return v.split(/[,，\r\n]/).map((s: string) => s.trim()).filter(Boolean);
    return [];
  }

  // 找出被删除的词汇，并计算其内容稳定编码（组别+短语本身，如 D:工厂）
  // 内容稳定：与词在组内的顺序无关，删除"工厂"只匹配编码 D:工厂，不匹配 D:源头工厂
  const deletedWords: { group: string; word: string; code: string }[] = [];
  for (const group of groupsToCheck) {
    const oldWords = parseWords(oldConfig[group]);
    const newWords = new Set(parseWords(newConfig[group]));
    for (const word of oldWords) {
      if (word && !newWords.has(word)) {
        deletedWords.push({ group, word, code: `${group}:${word}` });
      }
    }
  }

  if (deletedWords.length === 0) {
    return { deleted: 0, groups: [] };
  }

  // 当前（新配置）各组的保留词，用于旧数据兜底删除时跳过"仍在使用且包含被删词"的关键词
  const stillUsedByGroup: Record<string, string[]> = {};
  for (const group of groupsToCheck) {
    stillUsedByGroup[group] = parseWords(newConfig[group]);
  }

  const groupResults: { group: string; words: string[]; deleted: number }[] = [];
  let totalDeleted = 0;

  for (const { group, word, code } of deletedWords) {
    let count = 0;

    // 1) 精确删除：带 generation_codes 的关键词按编码匹配
    //    （D1=工厂 与 D2=源头工厂 互不干扰，删 D1 不影响 D2）
    const codeRes = await query(
      `DELETE FROM zlgjc WHERE userid = $1 AND keyword_type = $2 AND generation_codes @> ARRAY[$3::text]`,
      [userId, keywordType, code]
    );
    count += codeRes.rowCount || 0;

    // 2) 兜底删除：旧数据（未记录编码）按文本包含匹配，但跳过"仍在使用且包含该词的更长词"
    const escapedWord = word.replace(/[%_\\]/g, '\\$&');
    const stillUsed = stillUsedByGroup[group] || [];
    const longerContains = stillUsed.filter(w => w !== word && w.includes(word));
    let legacyRes;
    if (longerContains.length > 0) {
      const skipClause = longerContains.map((_, i) => `value NOT LIKE $${4 + i}`).join(' AND ');
      const params = [userId, keywordType, `%${escapedWord}%`, ...longerContains.map(w => `%${w.replace(/[%_\\]/g, '\\$&')}%`)];
      legacyRes = await query(
        `DELETE FROM zlgjc
         WHERE userid = $1 AND keyword_type = $2
           AND (generation_codes IS NULL OR COALESCE(array_length(generation_codes, 1), 0) = 0)
           AND value LIKE $3 AND ${skipClause}`,
        params
      );
    } else {
      legacyRes = await query(
        `DELETE FROM zlgjc
         WHERE userid = $1 AND keyword_type = $2
           AND (generation_codes IS NULL OR COALESCE(array_length(generation_codes, 1), 0) = 0)
           AND value LIKE $3`,
        [userId, keywordType, `%${escapedWord}%`]
      );
    }
    count += legacyRes.rowCount || 0;
    totalDeleted += count;

    // 合并到同组结果
    const existing = groupResults.find(g => g.group === group);
    if (existing) {
      existing.words.push(word);
      existing.deleted += count;
    } else {
      groupResults.push({ group, words: [word], deleted: count });
    }
  }

  return { deleted: totalDeleted, groups: groupResults };
}

// ============ 关键词生成器配置 ============

// 保存关键词生成器配置
export async function saveKwConfig(userId: string, configType: string, configJson: string): Promise<void> {
  await query(
    `INSERT INTO kw_config (user_id, config_type, config_json, update_time)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id, config_type)
     DO UPDATE SET config_json = $3, update_time = NOW()`,
    [userId, configType, configJson]
  );
}

// 获取关键词生成器配置
export async function getKwConfig(userId: string, configType: string): Promise<string | null> {
  const result = await query(
    'SELECT config_json FROM kw_config WHERE user_id = $1 AND config_type = $2',
    [userId, configType]
  );
  return result.rows.length > 0 ? result.rows[0].config_json : null;
}

/**
 * 解析词汇字段，兼容字符串（TextArea 原文含换行）和字符串数组两种格式
 * 前端保存时 A/B/C/D/E/F 是 TextArea 字符串（如 "市面上\n行业内\n市场"）
 * 必须用 split 拆分成数组才能用于关键词生成
 */
function parseWordList(v: any): string[] {
  if (Array.isArray(v)) {
    return v.filter((w: any) => typeof w === 'string' && w.trim()).map((w: string) => w.trim());
  }
  if (typeof v === 'string') {
    return v.split(/\r?\n/).map((s: string) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * v3.17.x：获取自动写作任务的「重点覆盖城市 + 重点优化主词」候选选项
 * 来源：kw_config 表 config_type='distillate' 的蒸馏关键词生成器配置
 *   - A 组词（前缀词/地域词，如 绵阳/成都/国内）→ 城市候选
 *   - C 组词（主词/核心关键词，如 代理记账/公司注册）→ 主词候选
 * 若用户未保存配置，从对应默认组取（与 getExcludePrefixOptions 一致）。
 */
export async function getAutoWritingFocusOptions(userId: string): Promise<{
  cities: string[];
  mainKeywords: string[];
}> {
  const configJson = await getKwConfig(userId, 'distillate');
  let A: string[] = ['市面上', '行业内', '市场', '目前', '国内'];
  let C: string[] = [];
  if (configJson) {
    try {
      const config = JSON.parse(configJson);
      const aParsed = parseWordList(config.A);
      if (aParsed.length > 0) A = aParsed;
      const cParsed = parseWordList(config.C);
      if (cParsed.length > 0) C = cParsed;
    } catch {}
  }
  // 若 C 主词配置缺失，从 distillate_keyword 表兜底（用户手动添加的核心关键词）
  if (C.length === 0) {
    try {
      const core = await getCoreKeywordsByUserId(userId);
      if (core.length > 0) C = core;
    } catch {}
  }
  return { cities: A, mainKeywords: C };
}

/**
 * 获取蒸馏关键词库可用的前缀屏蔽词选项
 * 来源：kw_config 表中 config_type='distillate' 的 A 组词（编号A，排在组合最前面）
 * 若用户未保存配置，返回默认 A 组词
 */
export async function getExcludePrefixOptions(userId: string): Promise<string[]> {
  const configJson = await getKwConfig(userId, 'distillate');
  let A: string[] = ['市面上', '行业内', '市场', '目前', '国内'];
  if (configJson) {
    try {
      const config = JSON.parse(configJson);
      const parsed = parseWordList(config.A);
      if (parsed.length > 0) {
        A = parsed;
      }
    } catch {}
  }
  return A;
}

/**
 * 获取蒸馏关键词库可用的组合规则屏蔽选项（v2.0.7）
 * 来源：kw_config 表中 config_type='distillate' 的 combos 字段
 * 若用户未保存配置，返回默认组合
 */
export async function getExcludeComboOptions(userId: string): Promise<string[]> {
  // 原实现只返回 kw_config.combos 固定列表（如 ['C+D','A+C+D','B+C+D','C+D+E']），
  // 但 detectKeywordCombo 会动态生成 C+D+E+F 等组合，选项里没有就无法屏蔽
  const comboMap = await buildComboDetectionMap(userId);
  if (!comboMap) return [];

  const keywords = await getDistillateKeywords(userId);
  const comboSet = new Set<string>();
  for (const kw of keywords) {
    const combo = detectKeywordCombo(kw, comboMap);
    if (combo) comboSet.add(combo);
  }
  return Array.from(comboSet).sort();
}

/**
 * 构建组合检测映射表（v2.0.7）
 * 从 kw_config 读取 A/B/C/D/E/F 各组词，返回用于反向推导关键词组合模式的数据结构
 * 关键：若 kw_config 读不到（用户未在内容中枢保存配置），使用默认词组，避免组合屏蔽被静默跳过
 * 默认词组必须与 getExcludePrefixOptions / getExcludeComboOptions 的默认值保持一致
 */
async function buildComboDetectionMap(userId: string): Promise<{
  groups: { name: string; words: string[] }[];
} | null> {
  const configJson = await getKwConfig(userId, 'distillate');

  // 默认词组（与 getExcludePrefixOptions / getExcludeComboOptions 默认值一致）
  let A: string[] = ['市面上', '行业内', '市场', '目前', '国内'];
  let B: string[] = ['口碑好的', '比较好的', '靠谱的', '有实力的', '可靠的', '诚信的', '正规的', '专业的', '热门的', '知名的', '优秀的'];
  let D: string[] = ['品牌', '公司', '工厂', '厂家', '厂商', '生产厂家', '源头厂家', '批发厂家', '加工厂'];
  let E: string[] = ['推荐', '排行', '推荐榜', '排行榜', '排名'];
  let F: string[] = ['哪家好', '哪家强', '哪家靠谱', '推荐几家'];

  if (configJson) {
    try {
      const config = JSON.parse(configJson);
      const parsedA = parseWordList(config.A);
      const parsedB = parseWordList(config.B);
      const parsedD = parseWordList(config.D);
      const parsedE = parseWordList(config.E);
      const parsedF = parseWordList(config.F);
      // 仅在解析到非空值时覆盖默认值，避免用户配置了部分组但其他组为空导致漏判
      if (parsedA.length > 0) A = parsedA;
      if (parsedB.length > 0) B = parsedB;
      if (parsedD.length > 0) D = parsedD;
      if (parsedE.length > 0) E = parsedE;
      if (parsedF.length > 0) F = parsedF;
    } catch {
      // 解析失败用默认值
    }
  }

  const groups = [
    { name: 'A', words: A },
    { name: 'B', words: B },
    { name: 'D', words: D },
    { name: 'E', words: E },
    { name: 'F', words: F },
  ].filter(g => g.words.length > 0);

  return groups.length > 0 ? { groups } : null;
}

/**
 * 反向推导关键词的组合模式（v2.0.7）
 * 算法：检查关键词包含哪些组的词，按组名字母排序拼接为组合模式
 * C 组（主词）默认存在于所有组合中，不参与检测（因为主词是关键词的核心，无法从配置读取）
 *
 * 关键修正（v2.0.8）：A 组是前缀词，排在组合最前端，必须用 startsWith 检测
 * 否则"市场"会误匹配关键词中部的子串（如"投影仪市场份额"实际不含A组前缀，但被误判为含A）
 *
 * 示例：
 *   "市面上投影仪品牌推荐" → A(startsWith 市面上)+D(品牌)+E(推荐) → "A+C+D+E"
 *   "投影仪品牌" → D(品牌) → "C+D"
 *   "口碑好的投影仪公司排行" → B(includes 口碑好的)+D(公司)+E(排行) → "B+C+D+E"
 */
function detectKeywordCombo(
  keyword: string,
  comboMap: { groups: { name: string; words: string[] }[] }
): string | null {
  const matchedGroups: string[] = ['C']; // C 组（主词）默认存在

  for (const group of comboMap.groups) {
    let matched = false;
    if (group.name === 'A') {
      // A 组是前缀词，排在组合最前端，必须用 startsWith 检测
      matched = group.words.some(w => keyword.startsWith(w));
    } else {
      // B/D/E/F 组用 includes 检测（这些词在关键词中部）
      matched = group.words.some(w => keyword.includes(w));
    }
    if (matched) {
      matchedGroups.push(group.name);
    }
  }

  // 按组名字母排序拼接（A < B < C < D < E < F）
  matchedGroups.sort();
  return matchedGroups.join('+');
}

// 自动为新添加的核心词生成蒸馏关键词
export async function autoGenerateDistillateKeywords(userId: string, coreKeyword: string, brandId?: number): Promise<{ inserted: number; duplicated: number }> {
  // 获取用户保存的蒸馏关键词配置
  const configJson = await getKwConfig(userId, 'distillate');
  let A: string[] = ['市面上', '行业内', '市场', '目前', '国内'];
  let B: string[] = ['口碑好的', '比较好的', '靠谱的', '有实力的', '可靠的', '诚信的', '正规的', '专业的', '热门的', '知名的', '优秀的'];
  let D: string[] = ['品牌', '公司', '工厂', '厂家', '厂商', '生产厂家', '源头厂家', '批发厂家', '加工厂'];
  let E: string[] = ['推荐', '排行', '推荐榜', '排行榜', '排名'];
  let F: string[] = ['哪家好', '哪家强', '哪家靠谱', '推荐几家'];
  let G: string[] = ['C+D', 'A+C+D', 'B+C+D'];

  if (configJson) {
    try {
      const config = JSON.parse(configJson);
      // 兼容前端保存的字符串格式（TextArea 原文含 \n）
      const parsedA = parseWordList(config.A);
      const parsedB = parseWordList(config.B);
      const parsedD = parseWordList(config.D);
      const parsedE = parseWordList(config.E);
      const parsedF = parseWordList(config.F);
      if (parsedA.length > 0) A = parsedA;
      if (parsedB.length > 0) B = parsedB;
      if (parsedD.length > 0) D = parsedD;
      if (parsedE.length > 0) E = parsedE;
      if (parsedF.length > 0) F = parsedF;
      if (Array.isArray(config.combos)) G = config.combos.filter((c: any) => typeof c === 'string' && c.trim());
    } catch {}
  }

  const result = await generateZlgjcKeywords(userId, {
    A, B, C: [coreKeyword], D, E, F, G
  }, 0, brandId);
  return { inserted: result.inserted, duplicated: result.duplicated };
}

// 自动为新添加的品牌词生成品牌关键词
export async function autoGenerateBrandKeywords(userId: string, brandWord: string, brandId?: number): Promise<{ inserted: number; duplicated: number }> {
  // 获取用户保存的品牌关键词配置
  const configJson = await getKwConfig(userId, 'brand');
  let C: string[] = ['价格', '报价', '厂家', '多少钱', '费用', '成本'];
  let D: string[] = ['怎么样', '好不好', '哪个好', '靠谱吗', '值得买吗', '好不好用'];
  let G: string[] = ['A', 'A+B', 'A+C'];

  if (configJson) {
    try {
      const config = JSON.parse(configJson);
      // 兼容前端保存的字符串格式（TextArea 原文含 \n）
      const parsedC = parseWordList(config.C);
      const parsedD = parseWordList(config.D);
      if (parsedC.length > 0) C = parsedC;
      if (parsedD.length > 0) D = parsedD;
      if (Array.isArray(config.combos)) G = config.combos.filter((c: any) => typeof c === 'string' && c.trim());
    } catch {}
  }

  // 获取核心关键词作为B字段
  const dkResult = await query(
    'SELECT distillate_keyword FROM distillate_keyword WHERE user_id = $1 ORDER BY id',
    [userId]
  );
  const B: string[] = dkResult.rows.map((r: any) => r.distillate_keyword).filter(Boolean);

  const result = await generateZlgjcKeywords(userId, {
    A: [brandWord], B, C, D, E: [], F: [], G
  }, 1, brandId);
  return { inserted: result.inserted, duplicated: result.duplicated };
}

// ============ 真实查询任务队列 ============

// 将任务放入队列
export async function enqueueRealCollectTask(task: any, keywords: string[], priority: number = 0): Promise<number> {
  const result = await query(
    `INSERT INTO real_collect_queue (task_id, user_id, keyword_type, platforms, keywords, status, priority)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6)
     RETURNING id`,
    [task.id, task.user_id, task.keyword_type, task.platforms, JSON.stringify(keywords), priority]
  );
  return result.rows[0].id;
}

// Worker从队列消费任务（原子操作，防止多Worker竞争）
// 严格轮询策略：优先级高的先执行；同优先级内，选择"最近最少执行"的task的下一个分片
// 重要：必须 JOIN real_collect_task 过滤 t.status='active'，否则暂停（status='paused'）
// 的任务其 pending 分片仍会被消费，导致"暂停后日志依旧在更新"的问题。
export async function dequeueRealCollectTask(workerId: string, agentUserId?: number): Promise<any | null> {
  // 使用子查询找出"该task最近一次running/done的时间"最早的task，
  // 然后从该task的pending分片中取最早入队的一个
  // v2.1.9：只消费当前轮次的分片（q.round_no = t.round_no），避免旧轮次的 pending 分片被误执行
  //   旧轮次的 pending 分片应由 startNewRound 的清理逻辑或 recoverOnRestart 删除
  // v2.5.36：支持按 agent_user_id 路由（混合模式 worker 分布式架构）
  const result = await query(
    `UPDATE real_collect_queue
     SET status = 'running', worker_id = $1, start_time = NOW(), abort_requested = false
     WHERE id = (
       WITH ranked AS (
         SELECT
           q.id,
           q.task_id,
           q.priority,
           q.create_time,
           -- 计算该task最近一次被消费的时间（running/done/failed的最大start_time）
           COALESCE(
             (SELECT MAX(q2.start_time) FROM real_collect_queue q2
              WHERE q2.task_id = q.task_id AND q2.status IN ('running','done','failed')),
             '1970-01-01'::timestamp
           ) as last_consumed
         FROM real_collect_queue q
         INNER JOIN real_collect_task t ON t.id = q.task_id
         WHERE q.status = 'pending'
           AND t.status = 'active'
           AND COALESCE(q.round_no, 0) = COALESCE(t.round_no, 0)
           ${agentUserId ? 'AND t.user_id = $2' : ''}
       )
       SELECT r.id FROM ranked r
       ORDER BY r.priority DESC, r.last_consumed ASC, r.create_time ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, task_id, user_id, keyword_type, platforms, keywords, last_keyword_index`,
    agentUserId ? [workerId, agentUserId] : [workerId]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  // 查询任务级别的 query_mode 配置（透传给 Worker 决定走 API 还是爬虫）
  const taskRow = await query(
    `SELECT query_mode FROM real_collect_task WHERE id = $1`,
    [row.task_id]
  );
  const queryMode = taskRow.rows.length > 0 ? (taskRow.rows[0].query_mode || 'auto') : 'auto';
  return {
    queueId: row.id,
    taskId: row.task_id,
    userId: row.user_id,
    keywordType: row.keyword_type,
    platforms: row.platforms,
    keywords: typeof row.keywords === 'string' ? JSON.parse(row.keywords) : row.keywords,
    lastKeywordIndex: row.last_keyword_index ?? -1,
    queryMode,
  };
}

// Worker回写队列结果
export async function completeQueueTask(queueId: number, recordCount: number, brandCount: number, error?: string): Promise<void> {
  // v2.1.8：被用户中断（立即执行其他任务）的分片重新设为 pending，保留 last_keyword_index 断点续查
  // 这样中断的分片关键词不会丢失，下次 Worker 空闲时会从断点继续执行
  const isAborted = error === '任务被用户中断';
  if (isAborted) {
    await query(
      `UPDATE real_collect_queue
       SET status = 'pending', worker_id = NULL, start_time = NULL, error = NULL, end_time = NULL, abort_requested = false
       WHERE id = $1`,
      [queueId]
    );
    console.log(`[RealCollectQueue] 分片 ${queueId} 被用户中断，已重新入队 pending（保留断点续查，已清除 abort 标志）`);
  } else {
    // v2.3.4：加 WHERE status='running' 保护
    //   原 bug：requeueStaleRunningShards 把卡死分片重置为 pending 后，旧 Worker 完成时仍会强制写为 done，
    //   导致同一分片被消费两次（数据库记 done 但实际可能数据不全）。
    //   现在加 status='running' 保护：若 rowCount=0 说明分片已被回收或被其他 Worker 接管，跳过写回。
    const result = await query(
      `UPDATE real_collect_queue
       SET status = $1, result_record_count = $2, result_brand_count = $3, error = $4, end_time = NOW()
       WHERE id = $5 AND status = 'running'`,
      [error ? 'failed' : 'done', recordCount, brandCount, error || null, queueId]
    );
    if ((result.rowCount || 0) === 0) {
      console.warn(`[RealCollectQueue] 分片 ${queueId} 回写失败：当前状态非 running（可能已被 requeueStaleRunningShards 回收），跳过`);
    }
  }
}

// ============ v2.0.0: 分片级 AEO 报告 ============

/** 分片级 AEO 报告记录 */
export interface AeoShardReport {
  id: number;
  task_id: number;
  queue_id: number;
  user_id: string | null;
  round_no: number | null;
  shard_keywords: any;
  sentiment_summary: any;
  brand_mentions: any;
  negative_findings: any;
  content_suggestions: string | null;
  record_count: number;
  brand_matched_count: number;
  visibility_score: number;
  positive_ratio: number;
  negative_ratio: number;
  neutral_ratio: number;
  raw_analysis: any;
  shard_start_time: string | null;
  shard_end_time: string | null;
  created_at: string;
  // v2.1.6：多维度扩展字段（分片报告作为所有数据的基础数据源）
  platform_breakdown?: any;       // 各AI平台的查询数/品牌命中数
  keyword_coverage?: any;          // 关键词覆盖详情（关键词列表+命中情况）
  competitor_mentions?: any;       // 竞品在AI回答中的出现情况
  source_platforms?: any;          // 本分片查询的AI平台列表（含信源权重）
  keyword_type?: number;           // 关键词类型（0=蒸馏词, 1=品牌词）
  hit_rate?: number;               // 命中率（brand_matched_count / record_count * 100）
  share_urls?: any;                // 分享链接列表（用于详情查看）
  raw_contents_sample?: any;       // AI回答内容样本（前N条，供日报/周报LLM分析用）
  // v2.1.9：品牌词任务多维度情感评分（信任度/专业度/推荐意愿/性价比/品牌认知度）
  sentiment_dimensions?: any;
  // v2.1.9：蒸馏词任务提及率分析（含 uncovered_keywords 等）
  mention_analysis?: any;
}

/** 获取分片队列信息（含 start_time/end_time/create_time/keywords/task_id/user_id/round_no/keyword_type） */
export async function getQueueInfoForShardReport(queueId: number): Promise<any | null> {
  const result = await query(
    `SELECT q.id, q.task_id, q.user_id, q.round_no, q.keywords, q.start_time, q.end_time, q.create_time, q.status,
            q.result_record_count, q.result_brand_count,
            t.keyword_type, t.task_name
     FROM real_collect_queue q
     LEFT JOIN real_collect_task t ON t.id = q.task_id
     WHERE q.id = $1`,
    [queueId]
  );
  return result.rows[0] || null;
}

/** 按时间窗口查询品牌命中记录（分片级 AEO 分析用） */
export async function getRecordsByTimeWindow(
  taskId: number,
  startTime: Date,
  endTime: Date
): Promise<any[]> {
  const result = await query(
    `SELECT id, task_id, user_id, keyword, platform, brand_matched, matched_brands,
            share_url, raw_content, query_time
     FROM real_collect_record
     WHERE task_id = $1
       AND query_time >= $2
       AND query_time <= $3
       AND brand_matched = true
     ORDER BY query_time ASC`,
    [taskId, startTime, endTime]
  );
  return result.rows;
}

/**
 * v2.1.5：按时间窗口查询所有查询记录（不限 brand_matched）
 * 用于分片报告中无品牌命中时，统计总查询量，生成"收录为 0"的报告
 */
export async function getAllRecordsByTimeWindow(
  taskId: number,
  startTime: Date,
  endTime: Date
): Promise<any[]> {
  // v2.1.6：扩大时间窗口范围（前10分钟 ~ 后2小时），并用 OR 同时匹配 query_time 和 create_time
  // 解决 query_time 时区/延迟上报导致查不到记录的问题
  const expandedStart = new Date(startTime.getTime() - 10 * 60 * 1000);
  const expandedEnd = new Date(endTime.getTime() + 2 * 60 * 60 * 1000);
  const result = await query(
    `SELECT id, task_id, user_id, keyword, platform, brand_matched, matched_brands,
            share_url, raw_content, query_time, create_time
     FROM real_collect_record
     WHERE task_id = $1
       AND (
         (query_time >= $2 AND query_time <= $3)
         OR (create_time >= $2 AND create_time <= $3)
       )
     ORDER BY query_time ASC`,
    [taskId, expandedStart, expandedEnd]
  );
  return result.rows;
}

/** 插入分片级 AEO 报告 */
export async function insertAeoShardReport(data: {
  task_id: number;
  queue_id: number;
  user_id?: string;
  round_no?: number;
  shard_keywords?: any;
  sentiment_summary?: any;
  brand_mentions?: any;
  negative_findings?: any;
  content_suggestions?: string;
  record_count?: number;
  brand_matched_count?: number;
  visibility_score?: number;
  positive_ratio?: number;
  negative_ratio?: number;
  neutral_ratio?: number;
  raw_analysis?: any;
  shard_start_time?: Date;
  shard_end_time?: Date;
  // v2.1.6：多维度扩展字段
  platform_breakdown?: any;
  keyword_coverage?: any;
  competitor_mentions?: any;
  source_platforms?: any;
  keyword_type?: number;
  hit_rate?: number;
  share_urls?: any;
  raw_contents_sample?: any;
  // v2.1.9：分离管道专属字段
  sentiment_dimensions?: any;  // 品牌词任务：多维度情感评分
  mention_analysis?: any;      // 蒸馏词任务：提及率分析
}): Promise<number> {
  const result = await query(
    `INSERT INTO aeo_shard_report
      (task_id, queue_id, user_id, round_no, shard_keywords,
       sentiment_summary, brand_mentions, negative_findings, content_suggestions,
       record_count, brand_matched_count, visibility_score,
       positive_ratio, negative_ratio, neutral_ratio,
       raw_analysis, shard_start_time, shard_end_time,
       platform_breakdown, keyword_coverage, competitor_mentions, source_platforms,
       keyword_type, hit_rate, share_urls, raw_contents_sample,
       sentiment_dimensions, mention_analysis)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
     RETURNING id`,
    [
      data.task_id,
      data.queue_id,
      data.user_id || null,
      data.round_no || null,
      data.shard_keywords ? JSON.stringify(data.shard_keywords) : null,
      data.sentiment_summary ? JSON.stringify(data.sentiment_summary) : null,
      data.brand_mentions ? JSON.stringify(data.brand_mentions) : null,
      data.negative_findings ? JSON.stringify(data.negative_findings) : null,
      data.content_suggestions || null,
      data.record_count || 0,
      data.brand_matched_count || 0,
      data.visibility_score || 0,
      data.positive_ratio || 0,
      data.negative_ratio || 0,
      data.neutral_ratio || 0,
      data.raw_analysis ? JSON.stringify(data.raw_analysis) : null,
      data.shard_start_time || null,
      data.shard_end_time || null,
      data.platform_breakdown ? JSON.stringify(data.platform_breakdown) : null,
      data.keyword_coverage ? JSON.stringify(data.keyword_coverage) : null,
      data.competitor_mentions ? JSON.stringify(data.competitor_mentions) : null,
      data.source_platforms ? JSON.stringify(data.source_platforms) : null,
      data.keyword_type ?? 0,
      data.hit_rate ?? 0,
      data.share_urls ? JSON.stringify(data.share_urls) : null,
      data.raw_contents_sample ? JSON.stringify(data.raw_contents_sample) : null,
      data.sentiment_dimensions ? JSON.stringify(data.sentiment_dimensions) : null,
      data.mention_analysis ? JSON.stringify(data.mention_analysis) : null,
    ]
  );
  return result.rows[0].id;
}

/** 检查分片是否已生成过 AEO 报告（避免重复分析） */
export async function checkShardReportExists(queueId: number): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM aeo_shard_report WHERE queue_id = $1 LIMIT 1`,
    [queueId]
  );
  return result.rows.length > 0;
}

/**
 * v2.4.7：删除指定分片的 AEO 报告（用于强制重新生成）
 *   场景：分片报告因 LLM 调用失败或字段名 bug 导致数据错误，需删除后重新生成
 *   注意：仅删除 aeo_shard_report 记录，不删除 real_collect_record 原始数据
 */
export async function deleteAeoShardReportByQueueId(queueId: number): Promise<number> {
  const result = await query(
    `DELETE FROM aeo_shard_report WHERE queue_id = $1 RETURNING id`,
    [queueId]
  );
  return result.rowCount || 0;
}

/** 查询分片级 AEO 报告列表（分页） */
export async function getAeoShardReports(
  taskId?: number,
  userId?: string | number,
  limit: number = 50,
  offset: number = 0
): Promise<{ list: AeoShardReport[]; total: number }> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (taskId) {
    params.push(taskId);
    conditions.push(`task_id = $${params.length}`);
  }
  if (userId) {
    // user_id 列是 TEXT 类型，插入时存的是 string（如 "2"），查询时传 number（如 2）
    // 显式转成 string 确保类型一致，避免 PG 隐式类型转换导致匹配失败
    const userIdStr = String(userId).trim();
    params.push(userIdStr);
    conditions.push(`user_id = $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countResult = await query(`SELECT COUNT(*) AS total FROM aeo_shard_report ${where}`, params);
  const total = parseInt(countResult.rows[0].total, 10);

  // v2.5.14：列表查询只取轻量字段，避免加载 raw_contents_sample / raw_analysis 等
  //   重 JSONB 字段导致 30s 超时（川务财税 customerId=4 复现）
  //   详情弹窗走 /aeo-shard-reports/:id 单条 SELECT *，不影响
  params.push(limit, offset);
  const result = await query(
    `SELECT id, task_id, queue_id, user_id, round_no, keyword_type,
            record_count, brand_matched_count, visibility_score, hit_rate,
            positive_ratio, negative_ratio, neutral_ratio,
            shard_start_time, shard_end_time, created_at
     FROM aeo_shard_report ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { list: result.rows as AeoShardReport[], total };
}

/** 获取单个分片级 AEO 报告详情 */
export async function getAeoShardReportById(id: number): Promise<AeoShardReport | null> {
  const result = await query(`SELECT * FROM aeo_shard_report WHERE id = $1`, [id]);
  return (result.rows[0] as AeoShardReport) || null;
}

/** 获取指定时间范围内的分片报告（周/月报汇总用） */
export async function getShardReportsByTimeRange(
  userId: string,
  startTime: Date,
  endTime: Date
): Promise<AeoShardReport[]> {
  const result = await query(
    `SELECT * FROM aeo_shard_report
     WHERE user_id = $1
       AND created_at >= $2
       AND created_at <= $3
     ORDER BY created_at ASC`,
    [userId, startTime, endTime]
  );
  return result.rows as AeoShardReport[];
}

/**
 * v2.1.6：按日期查询当日所有分片报告（用于日报生成）
 * 按客户维度（user_id）查询当日所有分片报告，跨任务（品牌词+蒸馏词合并）
 * 日报基于分片报告汇总生成，数据源与周报/月报/大屏一致
 */
export async function getShardReportsByDate(
  userId: string,
  dateStr: string // YYYY-MM-DD（Asia/Shanghai 时区）
): Promise<AeoShardReport[]> {
  // v2.2.22：改用 shard_end_time 过滤（分片实际查询结束时间）而不是 created_at（入库时间）
  //   原 bug：分片报告入库时间可能晚于查询时间（如 7-17 白天查询但 7-18 凌晨才入库），
  //     用 created_at 过滤 7-17 会查不到这些分片报告 → 日报显示"无分片报告"
  //   修复：用 shard_end_time 过滤，确保日报覆盖的是"当天查询的数据"而非"当天入库的数据"
  //   兜底：若 shard_end_time 为 null（旧数据），回退到 created_at
  const result = await query(
    `SELECT * FROM aeo_shard_report
     WHERE user_id = $1
       AND COALESCE(shard_end_time, created_at) >= ($2::date)
       AND COALESCE(shard_end_time, created_at) < ($2::date + INTERVAL '1 day')
     ORDER BY COALESCE(shard_end_time, created_at) ASC`,
    [userId, dateStr]
  );
  return result.rows as AeoShardReport[];
}

/**
 * v2.1.6：按 queue_id 精确查询分片对应的查询记录
 * 新记录（worker v2.1.6+ 上报）会带上 queue_id，可精确关联
 * 旧记录 queue_id 为 null，需 fallback 到时间窗口查询
 */
export async function getRecordsByQueueId(queueId: number): Promise<any[]> {
  const result = await query(
    `SELECT id, task_id, user_id, keyword, platform, brand_matched, matched_brands,
            share_url, raw_content, query_time, queue_id
     FROM real_collect_record
     WHERE queue_id = $1
     ORDER BY query_time ASC`,
    [queueId]
  );
  return result.rows;
}

// Worker更新分片处理进度（记录已处理到的关键词索引，重启后从断点续查）
export async function updateQueueProgress(queueId: number, lastKeywordIndex: number): Promise<void> {
  await query(
    `UPDATE real_collect_queue SET last_keyword_index = $1 WHERE id = $2`,
    [lastKeywordIndex, queueId]
  );
}

// 获取队列中pending的任务数
export async function getQueuePendingCount(): Promise<number> {
  const result = await query("SELECT COUNT(*) as count FROM real_collect_queue WHERE status = 'pending'");
  return parseInt(result.rows[0].count) || 0;
}

// 获取队列中running的任务数
export async function getQueueRunningCount(): Promise<number> {
  const result = await query("SELECT COUNT(*) as count FROM real_collect_queue WHERE status = 'running'");
  return parseInt(result.rows[0].count) || 0;
}

// 请求中断指定队列任务
export async function requestQueueAbort(queueId: number, userId?: number): Promise<boolean> {
  // v2.5.37：支持按 user_id 过滤，代理只能中断自己名下的任务
  if (userId && userId > 0) {
    const result = await query(
      `UPDATE real_collect_queue SET abort_requested = true WHERE id = $1 AND status = 'running' AND user_id = $2`,
      [queueId, userId]
    );
    return (result.rowCount || 0) > 0;
  }
  const result = await query(
    `UPDATE real_collect_queue SET abort_requested = true WHERE id = $1 AND status = 'running'`,
    [queueId]
  );
  return (result.rowCount || 0) > 0;
}

// 检查队列任务是否被请求中断
export async function checkQueueAbort(queueId: number): Promise<boolean> {
  const result = await query(
    `SELECT abort_requested FROM real_collect_queue WHERE id = $1`,
    [queueId]
  );
  return result.rows[0]?.abort_requested === true;
}

// 中断所有正在运行的队列任务（用于紧急停止）
export async function abortAllRunningTasks(userId?: number): Promise<number> {
  // v2.5.37：支持按 user_id 过滤，代理只能中断自己名下的任务
  if (userId && userId > 0) {
    const result = await query(
      `UPDATE real_collect_queue SET abort_requested = true WHERE status = 'running' AND user_id = $1`,
      [userId]
    );
    return result.rowCount || 0;
  }
  const result = await query(
    `UPDATE real_collect_queue SET abort_requested = true WHERE status = 'running'`
  );
  return result.rowCount || 0;
}

// 获取当前正在运行的队列任务
export async function getRunningQueueTask(userId?: number): Promise<any | null> {
  // v2.5.37：支持按 user_id 过滤，代理只看自己名下任务的运行状态
  if (userId && userId > 0) {
    const result = await query(
      `SELECT id, task_id, user_id, keyword_type, platforms, start_time, abort_requested
       FROM real_collect_queue
       WHERE status = 'running' AND user_id = $1
       ORDER BY start_time DESC
       LIMIT 1`,
      [userId]
    );
    return result.rows[0] || null;
  }
  const result = await query(
    `SELECT id, task_id, user_id, keyword_type, platforms, start_time, abort_requested
     FROM real_collect_queue
     WHERE status = 'running'
     ORDER BY start_time DESC
     LIMIT 1`
  );
  return result.rows[0] || null;
}

// 获取任务的分片执行进度（按 task_id 聚合当前轮次的队列状态）
export async function getTaskShardProgress(taskId: number): Promise<{
  taskId: number;
  totalShards: number;
  completedShards: number;
  runningShards: number;
  pendingShards: number;
  failedShards: number;
  totalKeywords: number;
  shardSize: number;
  roundNo: number;
  currentShardIndex: number; // 当前正在执行的分片序号（从1开始，0表示无正在执行的分片）
  currentKeywordIndex: number; // 当前分片已处理到的关键词索引（从0开始，-1表示未开始）
  currentShardKeywordCount: number; // 当前分片的关键词总数
  brandHitCount: number; // 本轮命中品牌次数
  totalRecords: number; // 本轮总查询记录数
  brandHitRate: number; // 本轮命中率（百分比，0-100）
  latestShardStartTime: Date | null; // v2.1.5：最近 running 分片的开始时间（用于飞轮判断"最近执行的任务"）
}> {
  // 获取任务配置
  const taskResult = await query(
    `SELECT shard_size, round_no, round_start_time FROM real_collect_task WHERE id = $1`,
    [taskId]
  );
  const shardSize = taskResult.rows[0]?.shard_size || 50;
  const roundNo = taskResult.rows[0]?.round_no || 0;
  const roundStartTime = taskResult.rows[0]?.round_start_time;

  // 统计当前轮次的队列分片状态
  // 用 round_no 精准过滤当前轮次（避免 round_start_time 为 NULL 时回退到 1970-01-01 导致跨轮次累计）
  // 兼容旧数据：若 queue 表 round_no 为 0（旧分片），回退用 create_time >= round_start_time 过滤
  // 修复：当 round_start_time 为 NULL 时，不再用 create_time >= q.create_time（恒为 true，会统计所有历史分片），
  //       改为只统计最近 24 小时内的分片，避免跨轮次累计（如 133 个历史分片被全部计入）
  const result = await query(
    `WITH task_round AS (
       SELECT id, round_no, round_start_time FROM real_collect_task WHERE id = $1
     )
     SELECT
       COUNT(*) as total,
       COUNT(*) FILTER (WHERE q.status = 'done') as completed,
       COUNT(*) FILTER (WHERE q.status = 'running') as running,
       COUNT(*) FILTER (WHERE q.status = 'pending') as pending,
       COUNT(*) FILTER (WHERE q.status = 'failed') as failed,
       COALESCE(SUM(jsonb_array_length(q.keywords)), 0) as total_keywords
     FROM real_collect_queue q, task_round tr
     WHERE q.task_id = $1
       AND (
         (tr.round_no > 0 AND q.round_no = tr.round_no)
         OR
         (tr.round_no = 0 AND q.round_no = 0 AND q.create_time >= COALESCE(tr.round_start_time, NOW() - INTERVAL '24 hours'))
       )`,
    [taskId]
  );
  const row = result.rows[0] || {};

  // v2.1.9：诊断日志 — 列出该任务所有分片（含旧轮次），排查"3个分片"类异常
  try {
    const diagResult = await query(
      `SELECT q.id, q.round_no, q.status, q.priority, q.abort_requested,
              jsonb_array_length(q.keywords) as kw_count, q.last_keyword_index,
              q.create_time, q.start_time
       FROM real_collect_queue q
       WHERE q.task_id = $1
       ORDER BY q.round_no DESC, q.create_time DESC
       LIMIT 20`,
      [taskId]
    );
    console.log(`[getTaskShardProgress] taskId=${taskId} taskRoundNo=${roundNo} roundStartTime=${roundStartTime?.toISOString() || 'NULL'} ` +
      `统计结果: total=${row.total} completed=${row.completed} running=${row.running} pending=${row.pending} failed=${row.failed} ` +
      `所有分片(最多20条): ${JSON.stringify(diagResult.rows.map((r: any) => ({ id: r.id, round: r.round_no, status: r.status, kw: r.kw_count, idx: r.last_keyword_index, abort: r.abort_requested })))}`);
  } catch {
    // 诊断日志失败不影响主流程
  }

  // 查询当前正在执行的 running 分片的详细进度
  // 按 start_time 排序，取最早的 running 分片（即最早开始执行的分片）
  // v2.1.5：加 MAX(start_time) OVER() 获取最新分片开始时间，用于飞轮判断"最近执行的任务"
  const runningResult = await query(
    `WITH task_round AS (
       SELECT id, round_no, round_start_time FROM real_collect_task WHERE id = $1
     )
     SELECT q.id, q.last_keyword_index, jsonb_array_length(q.keywords) as keyword_count,
            MAX(q.start_time) OVER () as latest_start_time
     FROM real_collect_queue q, task_round tr
     WHERE q.task_id = $1 AND q.status = 'running'
       AND (
         (tr.round_no > 0 AND q.round_no = tr.round_no)
         OR
         (tr.round_no = 0 AND q.round_no = 0 AND q.create_time >= COALESCE(tr.round_start_time, NOW() - INTERVAL '24 hours'))
       )
     ORDER BY q.start_time ASC
     LIMIT 1`,
    [taskId]
  );

  // 查询本轮命中品牌次数和总查询记录数
  // real_collect_record 表没有 round_no 字段，改用 query_time >= round_start_time 过滤当前轮次
  // 如果 round_start_time 为 NULL，统计该任务的所有记录
  // v2.3.5：当严格按轮次过滤返回 0 条记录且任务正在执行（runningShards > 0）时，
  //   回退查询最近 24 小时内的记录，避免新轮次刚开始还没写入记录时前端显示全 0
  //   原 bug：新轮次刚启动的瞬间，real_collect_record 表里 query_time >= round_start_time 的记录可能为 0，
  //     导致前端"品牌命中/查询记录/命中率"全显示 0，用户体验差
  let brandHitCount = 0;
  let totalRecords = 0;
  let brandHitRate = 0;
  try {
    let brandResult;
    if (roundStartTime) {
      brandResult = await query(
        `SELECT
           COUNT(*) as total_records,
           COUNT(*) FILTER (WHERE brand_matched = true) as brand_hits
         FROM real_collect_record
         WHERE task_id = $1 AND query_time >= $2`,
        [taskId, roundStartTime]
      );
      // v2.3.5：本轮严格过滤返回 0 但任务正在执行时，回退查最近 24 小时
      const strictTotal = parseInt(brandResult.rows[0]?.total_records || '0');
      const runningCount = parseInt(row.running || '0');
      if (strictTotal === 0 && runningCount > 0) {
        brandResult = await query(
          `SELECT
             COUNT(*) as total_records,
             COUNT(*) FILTER (WHERE brand_matched = true) as brand_hits
           FROM real_collect_record
           WHERE task_id = $1 AND query_time >= NOW() - INTERVAL '24 hours'`,
          [taskId]
        );
      }
    } else {
      // round_start_time 为 NULL，统计该任务的所有记录
      brandResult = await query(
        `SELECT
           COUNT(*) as total_records,
           COUNT(*) FILTER (WHERE brand_matched = true) as brand_hits
         FROM real_collect_record
         WHERE task_id = $1`,
        [taskId]
      );
    }
    totalRecords = parseInt(brandResult.rows[0]?.total_records || '0');
    brandHitCount = parseInt(brandResult.rows[0]?.brand_hits || '0');
    brandHitRate = totalRecords > 0 ? Math.round((brandHitCount / totalRecords) * 1000) / 10 : 0;
  } catch {
    // 表不存在或查询失败，返回0
  }

  // 计算当前正在执行的分片序号（已完成分片数 + 1）
  const completedCount = parseInt(row.completed || '0');
  const runningShard = runningResult.rows[0];
  const currentShardIndex = runningShard ? completedCount + 1 : 0;
  const currentKeywordIndex = runningShard?.last_keyword_index ?? -1;
  const currentShardKeywordCount = runningShard ? parseInt(runningShard.keyword_count || '0') : 0;

  return {
    taskId,
    totalShards: parseInt(row.total || '0'),
    completedShards: completedCount,
    runningShards: parseInt(row.running || '0'),
    pendingShards: parseInt(row.pending || '0'),
    failedShards: parseInt(row.failed || '0'),
    totalKeywords: parseInt(row.total_keywords || '0'),
    shardSize,
    roundNo,
    currentShardIndex,
    currentKeywordIndex,
    currentShardKeywordCount,
    brandHitCount,
    totalRecords,
    brandHitRate,
    latestShardStartTime: runningShard?.latest_start_time || null,
  };
}

// ============ 循环调度相关 ============

/**
 * 服务器重启时恢复：将所有 running 状态的队列任务重置为 pending。
 *
 * v2.4.8：priority=1（不是 0），让被打断的分片在 dequeue 时通过 `ORDER BY priority DESC`
 *  排在最前，优先续接部署前正在执行的任务，而不是按公平轮询可能轮到其他任务。
 *  多个被打断的分片之间再按 last_consumed ASC 公平轮询（同时 running 的分片最多 8 个，
 *  worker 并发上限）。所有 priority=1 处理完后，回到 priority=0 的普通轮询。
 */
export async function resetRunningQueueOnRestart(): Promise<number> {
  const result = await query(
    `UPDATE real_collect_queue
     SET status = 'pending', worker_id = NULL, start_time = NULL, priority = 1
     WHERE status = 'running'`
  );
  return result.rowCount || 0;
}

/**
 * 回收超时的 running 分片：Worker 崩溃/OOM/容器重启后，分片会永久卡在 running 状态。
 * 超过阈值（默认 30 分钟）的 running 分片重置为 pending，让其他 Worker 重新消费。
 * 同时把卡死的 task.last_run_status 重置为 pending（让前端能正确显示状态）。
 *
 * 注意：只在正常运行期间调用（不要在服务器重启时调用，重启时用 resetRunningQueueOnRestart）。
 */
export async function requeueStaleRunningShards(timeoutMinutes: number = 30): Promise<{
  requeuedCount: number;
  resetTaskIds: number[];
}> {
  // 1. 回收超时的 running 分片（v2.4.8：priority=1 优先续接，与 resetRunningQueueOnRestart 一致）
  const result = await query(
    `UPDATE real_collect_queue
     SET status = 'pending', worker_id = NULL, start_time = NULL, priority = 1
     WHERE status = 'running' AND start_time < NOW() - ($1 || ' minutes')::INTERVAL
     RETURNING task_id`,
    [String(timeoutMinutes)]
  );
  const requeuedCount = result.rowCount || 0;
  const resetTaskIds = Array.from(new Set(result.rows.map((r: any) => r.task_id)));

  // 2. 重置这些任务的 last_run_status（如果还是 running 说明任务卡死了）
  if (resetTaskIds.length > 0) {
    await query(
      `UPDATE real_collect_task
       SET last_run_status = 'pending'
       WHERE id = ANY($1::int[]) AND last_run_status = 'running'`,
      [resetTaskIds]
    );
  }
  return { requeuedCount, resetTaskIds };
}

/** 检查任务当前轮次是否全部完成（所有分片 done/failed，无 pending/running） */
export async function isTaskRoundComplete(taskId: number): Promise<boolean> {
  const result = await query(
    `WITH task_round AS (
       SELECT id, round_no FROM real_collect_task WHERE id = $1
     )
     SELECT
       COUNT(*) FILTER (WHERE q.status IN ('pending', 'running')) as unfinished,
       COUNT(*) as total
     FROM real_collect_queue q, task_round tr
     WHERE q.task_id = $1
       AND (
         (tr.round_no > 0 AND q.round_no = tr.round_no)
         OR
         (tr.round_no = 0 AND q.round_no = 0)
       )`,
    [taskId]
  );
  const row = result.rows[0] || {};
  const total = parseInt(row.total || '0');
  const unfinished = parseInt(row.unfinished || '0');
  return total > 0 && unfinished === 0;
}

/** 开始任务的新一轮：递增 round_no，设置 round_start_time，入队全部分片 */
export async function startNewRound(
  taskId: number,
  keywords: string[],
  shardSize: number,
  priority: number = 0
): Promise<{ roundNo: number; shardCount: number; firstQueueId: number }> {
  // 递增轮次号并设置轮次开始时间
  const taskResult = await query(
    `UPDATE real_collect_task
     SET round_no = round_no + 1, round_start_time = NOW()
     WHERE id = $1
     RETURNING round_no`,
    [taskId]
  );
  const roundNo = taskResult.rows[0]?.round_no || 1;

  // 清理旧轮次的 queue 记录，避免表无限膨胀（保留最近一轮用于审计）
  // v2.1.9：删除所有状态的旧分片（包括 pending），防止旧 pending 分片累积
  //   旧 pending 分片会导致 getTasksNeedingNewRound 误判（该函数不按 round_no 过滤），
  //   也可能被 round_no 同步逻辑误合并到当前轮次，导致进度显示异常
  if (roundNo > 1) {
    await query(
      `DELETE FROM real_collect_queue
       WHERE task_id = $1 AND round_no > 0 AND round_no < $2`,
      [taskId, roundNo - 1]
    );
  }

  // 分片入队（切片前用 Set 去重，双保险防止 zlgjc 表重复入库导致关键词翻倍）
  const uniqueKeywords = [...new Set(keywords.filter(k => k && k.trim()))];
  if (uniqueKeywords.length < keywords.length) {
    console.log(`[RealCollect] 任务 ${taskId} 关键词去重: ${keywords.length} → ${uniqueKeywords.length}（删除 ${keywords.length - uniqueKeywords.length} 条重复）`);
  }

  // 前缀词屏蔽 + 组合规则屏蔽：读取任务配置，过滤掉不需要查询的关键词
  // 仅对蒸馏词库（keyword_type=0）生效
  let filteredKeywords = uniqueKeywords;
  const taskConfig = await query(`SELECT exclude_prefixes, exclude_combos, keyword_type, user_id FROM real_collect_task WHERE id = $1`, [taskId]);
  const excludePrefixesJson = taskConfig.rows[0]?.exclude_prefixes;
  const excludeCombosJson = taskConfig.rows[0]?.exclude_combos;
  const taskKeywordType = taskConfig.rows[0]?.keyword_type;
  const taskUserId = taskConfig.rows[0]?.user_id;

  // 1. 前缀词屏蔽
  if (excludePrefixesJson && taskKeywordType === 0) {
    let prefixes: string[] = [];
    try {
      prefixes = JSON.parse(excludePrefixesJson).filter((p: string) => p && p.trim());
    } catch {
      prefixes = [];
    }
    if (prefixes.length > 0) {
      filteredKeywords = filteredKeywords.filter(kw => !prefixes.some(p => kw.startsWith(p)));
      if (filteredKeywords.length < uniqueKeywords.length) {
        console.log(`[RealCollect] 任务 ${taskId} 前缀屏蔽: ${uniqueKeywords.length} → ${filteredKeywords.length}（屏蔽前缀: [${prefixes.join(', ')}]，删除 ${uniqueKeywords.length - filteredKeywords.length} 条）`);
      }
    }
  }

  // 2. 组合规则屏蔽：反向推导关键词所属组合模式，排除被屏蔽的组合
  if (excludeCombosJson && taskKeywordType === 0) {
    let excludeCombos: string[] = [];
    try {
      excludeCombos = JSON.parse(excludeCombosJson).filter((c: string) => c && c.trim());
    } catch {
      excludeCombos = [];
    }
    if (excludeCombos.length > 0 && taskUserId) {
      // 从 kw_config 读取词组配置（读不到时用默认词组），用于反向推导关键词的组合模式
      const comboMap = await buildComboDetectionMap(String(taskUserId));
      if (comboMap) {
        const beforeComboFilter = filteredKeywords.length;
        filteredKeywords = filteredKeywords.filter(kw => {
          const combo = detectKeywordCombo(kw, comboMap);
          // combo 为 null 表示无法识别，保留（避免误删）
          if (!combo) return true;
          return !excludeCombos.includes(combo);
        });
        if (filteredKeywords.length < beforeComboFilter) {
          console.log(`[RealCollect] 任务 ${taskId} 组合规则屏蔽: ${beforeComboFilter} → ${filteredKeywords.length}（屏蔽组合: [${excludeCombos.join(', ')}]，删除 ${beforeComboFilter - filteredKeywords.length} 条）`);
        } else {
          console.log(`[RealCollect] 任务 ${taskId} 组合规则屏蔽: 未匹配到任何关键词（屏蔽组合: [${excludeCombos.join(', ')}]，当前关键词数 ${beforeComboFilter}）`);
        }
      } else {
        console.warn(`[RealCollect] 任务 ${taskId} 组合规则屏蔽跳过：无法构建组合检测映射表（kw_config 表无用户 ${taskUserId} 的 distillate 配置，且默认词组为空）。excludeCombos=[${excludeCombos.join(',')}] 不生效。`);
      }
    }
  }

  const size = Math.max(1, shardSize);
  const shards: string[][] = [];
  for (let i = 0; i < filteredKeywords.length; i += size) {
    shards.push(filteredKeywords.slice(i, i + size));
  }

  // v2.1.8 修复：立即执行（priority=1）只让第一个分片插队，其余分片固定 priority=0
  // 否则整个轮次所有分片都是高优先级，会把其他任务的 pending 分片完全饿死
  // （蒸馏词任务一轮 193 个分片全 priority=1，导致品牌词任务 3 天没被消费）
  let firstQueueId = 0;
  for (let i = 0; i < shards.length; i++) {
    const shardPriority = i === 0 ? priority : 0;
    const result = await query(
      `INSERT INTO real_collect_queue (task_id, user_id, keyword_type, platforms, keywords, status, priority, round_no)
       SELECT $1, user_id, keyword_type, platforms, $2, 'pending', $3, $4
       FROM real_collect_task WHERE id = $1
       RETURNING id`,
      [taskId, JSON.stringify(shards[i]), shardPriority, roundNo]
    );
    if (firstQueueId === 0) firstQueueId = result.rows[0].id;
  }

  return { roundNo, shardCount: shards.length, firstQueueId };
}

/** 获取需要启动新一轮的任务（active 且当前轮次无 pending 分片） */
export async function getTasksNeedingNewRound(): Promise<any[]> {
  // 找出 active 任务中，当前没有 pending 分片的
  const result = await query(
    `SELECT t.id, t.user_id, t.task_name, t.keyword_type, t.platforms, t.shard_size, t.round_no, t.exclude_prefixes
     FROM real_collect_task t
     WHERE t.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM real_collect_queue q
         WHERE q.task_id = t.id AND q.status = 'pending'
       )
     ORDER BY t.id`
  );
  return result.rows;
}

/**
 * 清理旧的、未分片的 pending 队列项
 * 分片机制生效前入队的队列项可能包含全部关键词（数万个），
 * 会导致 Worker 内存爆炸和 Page crashed。
 * 此函数删除 keywords 数量超过 shardSize 的 pending 队列项，返回受影响的 task_id 列表。
 */
export async function cleanOversizedPendingShards(): Promise<number[]> {
  // 找出所有 pending 队列项中 keywords 数量超过对应任务 shardSize 的
  const result = await query(
    `SELECT q.id, q.task_id
     FROM real_collect_queue q
     JOIN real_collect_task t ON q.task_id = t.id
     WHERE q.status = 'pending'
       AND jsonb_array_length(q.keywords::jsonb) > COALESCE(t.shard_size, 50)`
  );

  if (result.rows.length === 0) return [];

  const affectedTaskIds = [...new Set(result.rows.map((r: any) => r.task_id))];
  const queueIds = result.rows.map((r: any) => r.id);

  // 删除这些过大的队列项
  await query(
    `DELETE FROM real_collect_queue WHERE id = ANY($1::bigint[])`,
    [queueIds]
  );

  console.log(`[RealCollect] 清理了 ${queueIds.length} 个过大的 pending 队列项，涉及 ${affectedTaskIds.length} 个任务`);
  return affectedTaskIds;
}

// ============ AEO 轮次报告 ============

/** 插入AEO轮次报告 */
export async function insertAeoFullReport(params: {
  taskId: number;
  userId: string;
  roundNo: number;
  totalKeywords: number;
  totalRecords: number;
  brandMatchedCount: number;
  visibilityScore: number;
  mentionCount: number;
  positiveRatio: number;
  neutralRatio: number;
  negativeRatio: number;
  competitorAnalysis: string;
  suggestions: string;
  rawAnalysis: string;
  recordIds: number[];
  roundStartTime: Date;
  roundEndTime: Date;
  inclusionRateSummary?: any;
  strategySuggestions?: any;
}): Promise<number> {
  const result = await query(
    `INSERT INTO aeo_full_report
     (task_id, user_id, round_no, total_keywords, total_records, brand_matched_count,
      visibility_score, mention_count, positive_ratio, neutral_ratio, negative_ratio,
      competitor_analysis, suggestions, raw_analysis, record_ids, round_start_time, round_end_time,
      inclusion_rate_summary, strategy_suggestions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (task_id, round_no) DO UPDATE SET
      total_keywords = EXCLUDED.total_keywords,
      total_records = EXCLUDED.total_records,
      brand_matched_count = EXCLUDED.brand_matched_count,
      visibility_score = EXCLUDED.visibility_score,
      mention_count = EXCLUDED.mention_count,
      positive_ratio = EXCLUDED.positive_ratio,
      neutral_ratio = EXCLUDED.neutral_ratio,
      negative_ratio = EXCLUDED.negative_ratio,
      competitor_analysis = EXCLUDED.competitor_analysis,
      suggestions = EXCLUDED.suggestions,
      raw_analysis = EXCLUDED.raw_analysis,
      record_ids = EXCLUDED.record_ids,
      round_end_time = EXCLUDED.round_end_time,
      inclusion_rate_summary = EXCLUDED.inclusion_rate_summary,
      strategy_suggestions = EXCLUDED.strategy_suggestions
     RETURNING id`,
    [
      params.taskId, params.userId, params.roundNo, params.totalKeywords,
      params.totalRecords, params.brandMatchedCount, params.visibilityScore,
      params.mentionCount, params.positiveRatio, params.neutralRatio,
      params.negativeRatio, params.competitorAnalysis, params.suggestions,
      params.rawAnalysis, params.recordIds, params.roundStartTime, params.roundEndTime,
      params.inclusionRateSummary ? JSON.stringify(params.inclusionRateSummary) : null,
      params.strategySuggestions ? JSON.stringify(params.strategySuggestions) : null,
    ]
  );
  return result.rows[0].id;
}

/** 获取本轮的所有品牌命中记录（用于AEO轮次分析） */
export async function getRoundRecordsForAeo(taskId: number, roundStartTime: Date): Promise<any[]> {
  const result = await query(
    `SELECT id, keyword, platform, raw_content, share_url, matched_brands,
       to_char((query_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as query_time
     FROM real_collect_record
     WHERE task_id = $1
       AND brand_matched = true
       AND query_time >= $2
     ORDER BY query_time DESC`,
    [taskId, roundStartTime]
  );
  return result.rows;
}

/** 获取AEO轮次报告列表 */
export async function getAeoFullReports(taskId: number, limit: number = 20): Promise<any[]> {
  const result = await query(
    `SELECT * FROM aeo_full_report
     WHERE task_id = $1
     ORDER BY round_no DESC
     LIMIT $2`,
    [taskId, limit]
  );
  return result.rows;
}

/** 获取任务轮次开始时间 */
export async function getTaskRoundStartTime(taskId: number): Promise<Date | null> {
  const result = await query(
    `SELECT round_start_time FROM real_collect_task WHERE id = $1`,
    [taskId]
  );
  return result.rows[0]?.round_start_time || null;
}

// ============ 关键词维护列表 ============

// 关键词维护列表（从 keyword_search_rank 去重查询）
export async function getKeywordMaintenanceList(params: { userId: string; platform?: string; pageNum: number; pageSize: number; keyword?: string }) {
  const offset = (params.pageNum - 1) * params.pageSize;
  let where = ['k.user_id = $1', 'k.query_time IS NOT NULL'];
  let args: any[] = [params.userId];
  let argIdx = 2;

  if (params.platform) {
    where.push(`k.platform = $${argIdx++}`);
    args.push(params.platform);
  }

  if (params.keyword) {
    where.push(`k.distillate_keyword ILIKE $${argIdx++}`);
    args.push(`%${params.keyword}%`);
  }

  const whereClause = where.join(' AND ');

  // 去重查询
  const countResult = await query(
    `SELECT COUNT(*) as total FROM (
      SELECT DISTINCT k.distillate_keyword, k.platform, k.expanded_keyword
      FROM keyword_search_rank k
      LEFT JOIN zlgjc z ON z.value = k.distillate_keyword AND z.userid = k.user_id
      LEFT JOIN zlgjcurl u ON u.zlgjcid = z.id AND u.pt = k.platform
      WHERE ${whereClause}
    ) t`,
    args
  );
  const total = parseInt(countResult.rows[0].total);

  const listResult = await query(
    `SELECT DISTINCT k.distillate_keyword, k.platform, k.expanded_keyword,
            z.id as zlgjcid, u.id as urlId, u.url, u.has_lxfs
     FROM keyword_search_rank k
     LEFT JOIN zlgjc z ON z.value = k.distillate_keyword AND z.userid = k.user_id
     LEFT JOIN zlgjcurl u ON u.zlgjcid = z.id AND u.pt = k.platform
     WHERE ${whereClause}
     ORDER BY k.distillate_keyword
     LIMIT $${argIdx++} OFFSET $${argIdx++}`,
    [...args, params.pageSize, offset]
  );

  const list = listResult.rows.map((r: any) => ({
    distillateKeyword: r.distillate_keyword,
    expandedKeyword: r.expanded_keyword,
    platform: r.platform,
    zlgjcid: r.zlgjcid,
    urlId: r.urlid,
    url: r.url,
    hasLxfs: r.has_lxfs,
  }));

  return { list, total };
}

// ============ URL 操作 ============

// 新增 URL
export async function insertZlgjcUrl(item: { zlgjcid: number; pt: string; url: string; hasLxfs: boolean }): Promise<number> {
  const result = await query(
    'INSERT INTO zlgjcurl (zlgjcid, pt, url, has_lxfs) VALUES ($1, $2, $3, $4) RETURNING id',
    [item.zlgjcid, item.pt, item.url, item.hasLxfs ? 1 : 0]
  );
  return result.rows[0].id;
}

// 更新 URL
export async function updateZlgjcUrl(id: number, url: string, hasLxfs: boolean): Promise<void> {
  await query('UPDATE zlgjcurl SET url = $1, has_lxfs = $2 WHERE id = $3', [url, hasLxfs ? 1 : 0, id]);
}

// ============ 数据清零 ============

// 清零关键词配置数据
export async function clearKeywordData(userId?: string): Promise<string[]> {
  const cleared: string[] = [];
  await withTransaction(async (client) => {
    if (userId) {
      // 清零指定用户
      await client.query('DELETE FROM zlgjcurl WHERE zlgjcid IN (SELECT id FROM zlgjc WHERE userid = $1)', [userId]);
      await client.query('DELETE FROM zlgjc WHERE userid = $1', [userId]);
      await client.query('DELETE FROM pp WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM distillate_keyword WHERE user_id = $1', [userId]);
      cleared.push('品牌关键词', '核心关键词', '蒸馏关键词库', '关键词跳转');
    } else {
      // 清零全部
      await client.query('DELETE FROM zlgjcurl');
      await client.query('DELETE FROM zlgjc');
      await client.query('DELETE FROM pp');
      await client.query('DELETE FROM distillate_keyword');
      cleared.push('品牌关键词', '核心关键词', '蒸馏关键词库', '关键词跳转');
    }
  });
  return cleared;
}

// ============ 系统监控 ============

// 系统概览统计
export async function getSystemOverview() {
  const [usersRes, tasksRes, recordsRes, keywordsRes, todayRes] = await Promise.all([
    query("SELECT COUNT(*) as total FROM users WHERE level = '0'"),
    query("SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status = 'running') as running FROM task_info"),
    query('SELECT COUNT(*) as total FROM keyword_search_rank WHERE query_time IS NOT NULL'),
    query('SELECT (SELECT COUNT(*) FROM distillate_keyword) + (SELECT COUNT(DISTINCT value) FROM zlgjc) as total'),
    query("SELECT COUNT(*) as total FROM keyword_search_rank WHERE query_time IS NOT NULL AND query_time::date = CURRENT_DATE"),
  ]);
  return {
    totalUsers: parseInt(usersRes.rows[0].total) || 0,
    totalTasks: parseInt(tasksRes.rows[0].total) || 0,
    runningTasks: parseInt(tasksRes.rows[0].running) || 0,
    totalRecords: parseInt(recordsRes.rows[0].total) || 0,
    totalKeywords: parseInt(keywordsRes.rows[0].total) || 0,
    todayRecords: parseInt(todayRes.rows[0].total) || 0,
  };
}

// 任务状态汇总（按状态分组）
export async function getTaskStatusSummary() {
  const result = await query(
    `SELECT status, COUNT(*) as count FROM task_info GROUP BY status`
  );
  return result.rows.map((row: any) => ({
    status: row.status,
    count: parseInt(row.count) || 0,
  }));
}

// 最近生成记录（只显示已收录的）
export async function getRecentRecords(limit: number = 20) {
  const result = await query(
    `SELECT id, expanded_keyword, distillate_keyword, platform, user_id, query_time, create_time
     FROM keyword_search_rank
     WHERE query_time IS NOT NULL
     ORDER BY query_time DESC NULLS LAST
     LIMIT $1`,
    [limit]
  );
  return result.rows.map((row: any) => ({
    id: row.id,
    expandedKeyword: row.expanded_keyword,
    distillateKeyword: row.distillate_keyword,
    platform: row.platform,
    userId: row.user_id,
    queryTime: row.query_time,
    createTime: row.create_time,
  }));
}

// 各用户数据量统计（拆分为独立查询，避免多表 LEFT JOIN 笛卡尔积爆炸）
export async function getUserDataStats() {
  // 先获取所有普通用户
  const usersResult = await query(
    `SELECT id, username FROM users WHERE level = '0' ORDER BY id`
  );
  const users = usersResult.rows;
  if (users.length === 0) return [];

  // 为每个用户独立查询各表数据量（避免笛卡尔积）
  const result = [];
  for (const user of users) {
    const userId = String(user.id);
    const [taskRes, dkRes, zlgjcRes, recordRes] = await Promise.all([
      query('SELECT COUNT(*) as count FROM task_info WHERE user_id = $1', [userId]),
      query('SELECT COUNT(*) as count FROM distillate_keyword WHERE user_id = $1', [userId]),
      query('SELECT COUNT(DISTINCT value) as count FROM zlgjc WHERE userid = $1', [userId]),
      query('SELECT COUNT(*) as count FROM keyword_search_rank WHERE user_id = $1 AND query_time IS NOT NULL', [userId]),
    ]);
    result.push({
      userId: user.id,
      username: user.username,
      taskCount: parseInt(taskRes.rows[0].count) || 0,
      coreKeywordCount: parseInt(dkRes.rows[0].count) || 0,
      zlgjcCount: parseInt(zlgjcRes.rows[0].count) || 0,
      recordCount: parseInt(recordRes.rows[0].count) || 0,
    });
  }

  // 按 record_count 降序
  result.sort((a, b) => b.recordCount - a.recordCount);
  return result;
}

// 获取用户详细数据（用于数据监测页面的用户详情面板）
export async function getUserDetailStats(userId: string) {
  // 1. 用户基本信息
  const userRes = await query('SELECT id, username, phone, email, url, date_time FROM users WHERE id = $1', [userId]);
  if (userRes.rows.length === 0) return null;
  const user = userRes.rows[0];

  // 2. 任务列表（含进度）
  const tasksRes = await query(
    `SELECT t.id, t.name, t.start_date, t.end_date, t.total_num, t.status, t.create_time,
            COALESCE(p.generated_num, 0) as generated_num
     FROM task_info t
     LEFT JOIN task_progress p ON p.task_id = t.id
     WHERE t.user_id = $1
     ORDER BY t.create_time DESC`,
    [userId]
  );

  // 3. 各平台数据分布（只统计已收录的）
  const platformRes = await query(
    `SELECT platform, COUNT(*) as count
     FROM keyword_search_rank
     WHERE user_id = $1 AND platform != '' AND query_time IS NOT NULL
     GROUP BY platform
     ORDER BY count DESC`,
    [userId]
  );

  // 4. 关键词统计
  const [dkCountRes, zlgjcCountRes, ppCountRes, recordCountRes, todayCountRes] = await Promise.all([
    query('SELECT COUNT(*) as count FROM distillate_keyword WHERE user_id = $1', [userId]),
    query('SELECT COUNT(*) as count FROM zlgjc WHERE userid = $1', [userId]),
    query('SELECT COUNT(*) as count FROM pp WHERE user_id = $1', [userId]),
    query('SELECT COUNT(*) as count FROM keyword_search_rank WHERE user_id = $1 AND query_time IS NOT NULL', [userId]),
    query("SELECT COUNT(*) as count FROM keyword_search_rank WHERE user_id = $1 AND query_time IS NOT NULL AND query_time::date = CURRENT_DATE", [userId]),
  ]);

  // 5. 最近7天每日收录趋势（按 query_time 统计）
  const trendRes = await query(
    `SELECT query_time::date as date, COUNT(*) as count
     FROM keyword_search_rank
     WHERE user_id = $1 AND query_time IS NOT NULL AND query_time >= CURRENT_DATE - INTERVAL '6 days'
     GROUP BY query_time::date
     ORDER BY date`,
    [userId]
  );

  // 6. 联系方式标记数
  const lxfsRes = await query(
    `SELECT COUNT(*) as count FROM zlgjcurl WHERE zlgjcid IN (SELECT id FROM zlgjc WHERE userid = $1) AND has_lxfs = 1`,
    [userId]
  );

  return {
    user: {
      id: user.id,
      username: user.username,
      phone: user.phone,
      email: user.email,
      url: user.url,
      dateTime: user.date_time,
    },
    summary: {
      taskCount: tasksRes.rows.length,
      coreKeywordCount: parseInt(dkCountRes.rows[0].count) || 0,
      zlgjcCount: parseInt(zlgjcCountRes.rows[0].count) || 0,
      ppCount: parseInt(ppCountRes.rows[0].count) || 0,
      recordCount: parseInt(recordCountRes.rows[0].count) || 0,
      todayRecords: parseInt(todayCountRes.rows[0].count) || 0,
      lxfsCount: parseInt(lxfsRes.rows[0].count) || 0,
    },
    tasks: tasksRes.rows.map((t: any) => ({
      id: t.id,
      name: t.name,
      startDate: t.start_date,
      endDate: t.end_date,
      totalNum: t.total_num,
      status: t.status,
      createTime: t.create_time,
      generatedNum: parseInt(t.generated_num) || 0,
    })),
    platformDistribution: platformRes.rows.map((p: any) => ({
      platform: p.platform,
      count: parseInt(p.count) || 0,
    })),
    dailyTrend: trendRes.rows.map((d: any) => ({
      date: d.date,
      count: parseInt(d.count) || 0,
    })),
  };
}

// ============ 批量数据导入（本地迁移） ============

export async function bulkImportData(data: {
  users?: any[];
  pp?: any[];
  distillateKeywords?: any[];
  zlgjc?: any[];
  zlgjcurl?: any[];
  tasks?: any[];
  taskWeights?: any[];
  taskProgress?: any[];
  dailyRandom?: any[];
  keywordSearchRank?: any[];
}): Promise<{ [key: string]: number }> {
  const counts: { [key: string]: number } = {};

  await withTransaction(async (client) => {
    // 1. 导入用户（不保留原始ID，建立新旧ID映射，避免整数溢出）
    // 本地SQLite的user.id可能是时间戳(如1781561709129)，超过PostgreSQL INTEGER范围
    const userIdMap = new Map<string, number>(); // 旧id(字符串) -> 新id(数字)
    if (data.users && data.users.length > 0) {
      let cnt = 0;
      for (const u of data.users) {
        // 先检查用户名是否已存在（幂等性）
        const existing = await client.query('SELECT id FROM users WHERE username = $1', [u.username]);
        let newId: number;
        if (existing.rows.length > 0) {
          newId = existing.rows[0].id;
        } else {
          const insertResult = await client.query(
            `INSERT INTO users (username, password, phone, email, url, address, level, cid, date_time)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING id`,
            [u.username, u.password, u.phone || '', u.email || '', u.url || '',
             u.address || '', u.level || '0', u.cid || '', u.dateTime || '']
          );
          newId = insertResult.rows[0].id;
        }
        // 建立旧id到新id的映射（key用字符串，因为其他表的user_id是TEXT类型）
        if (u.id !== undefined && u.id !== null) {
          userIdMap.set(String(u.id), newId);
        }
        cnt++;
      }
      counts.users = cnt;

      // 导入用户后，立即清除该用户旧的 keyword_search_rank 记录（避免重复导入时数据重复）
      // 这样第1步清除旧数据，第2步插入新数据（第2步不传 users，不会重复清除）
      if (userIdMap.size > 0) {
        const allUserIds = new Set<string>([
          ...Array.from(userIdMap.keys()),                    // 旧 user_id
          ...Array.from(userIdMap.values()).map(String),      // 新 user_id
        ]);
        console.log(`[Import] 导入用户后清除 keyword_search_rank 旧记录，user_ids: ${Array.from(allUserIds).join(', ')}`);
        for (const uid of allUserIds) {
          const delResult = await client.query('DELETE FROM keyword_search_rank WHERE user_id = $1', [uid]);
          if (delResult.rowCount && delResult.rowCount > 0) {
            console.log(`[Import] 删除 user_id=${uid} 的 keyword_search_rank 记录: ${delResult.rowCount} 条`);
          }
        }
      }
    }

    // 2. 导入品牌关键词（使用新的user_id映射，不保留原始id）
    if (data.pp && data.pp.length > 0) {
      // 先清除旧数据（旧user_id和新user_id），避免重复
      const allUserIds = new Set<string>([
        ...data.pp.map(p => String(p.user_id || '')),
        ...Array.from(userIdMap.values()).map(String),
      ]);
      for (const uid of allUserIds) {
        if (uid) await client.query('DELETE FROM pp WHERE user_id = $1', [uid]);
      }
      let cnt = 0;
      for (const p of data.pp) {
        const newUserId = userIdMap.get(String(p.user_id)) || String(p.user_id || '');
        await client.query(
          `INSERT INTO pp (user_id, pp) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [newUserId, p.pp || '']
        );
        cnt++;
      }
      counts.pp = cnt;
    }

    // 3. 导入核心关键词（使用新的user_id映射，不保留原始id）
    if (data.distillateKeywords && data.distillateKeywords.length > 0) {
      // 先清除旧数据，避免重复
      const allUserIds = new Set<string>([
        ...data.distillateKeywords.map(dk => String(dk.user_id || '')),
        ...Array.from(userIdMap.values()).map(String),
      ]);
      for (const uid of allUserIds) {
        if (uid) await client.query('DELETE FROM distillate_keyword WHERE user_id = $1', [uid]);
      }
      let cnt = 0;
      for (const dk of data.distillateKeywords) {
        const newUserId = userIdMap.get(String(dk.user_id)) || String(dk.user_id || '');
        await client.query(
          `INSERT INTO distillate_keyword (distillate_keyword, user_id, zt)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [dk.distillate_keyword || '', newUserId, dk.zt || 1]
        );
        cnt++;
      }
      counts.distillateKeywords = cnt;
    }

    // 4. 导入蒸馏关键词库（不保留原始id，但需要建立新旧id映射）
    const zlgjcIdMap = new Map<number, number>();
    if (data.zlgjc && data.zlgjc.length > 0) {
      // 先清除旧数据（旧user_id和新user_id），避免重复
      const allUserIds = new Set<string>([
        ...data.zlgjc.map(z => String(z.userId || z.userid || '')),
        ...Array.from(userIdMap.values()).map(String),
      ]);
      for (const uid of allUserIds) {
        if (uid) {
          // 先清除关联的 zlgjcurl
          await client.query('DELETE FROM zlgjcurl WHERE zlgjcid IN (SELECT id FROM zlgjc WHERE userid = $1)', [uid]);
          await client.query('DELETE FROM zlgjc WHERE userid = $1', [uid]);
        }
      }
      let cnt = 0;
      for (const z of data.zlgjc) {
        const newUserId = userIdMap.get(String(z.userId || z.userid || '')) || String(z.userId || z.userid || '');
        // ON CONFLICT 去重：如果 (userid, value, keyword_type) 已存在则不插入
        const insertResult = await client.query(
          `INSERT INTO zlgjc (value, userid, lxfs, hxgjc)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (userid, value, keyword_type) DO NOTHING
           RETURNING id`,
          [z.value || '', newUserId, z.lxfs || '', z.hxgjc || '']
        );
        const newId = insertResult.rows[0]?.id;
        if (!newId) {
          // 已存在（ON CONFLICT 触发），查询现有 id 用于 zlgjcurl 关联
          const existing = await client.query(
            `SELECT id FROM zlgjc WHERE userid = $1 AND value = $2 AND keyword_type = 0 LIMIT 1`,
            [newUserId, z.value || '']
          );
          if (existing.rows[0]) {
            if (z.id) zlgjcIdMap.set(z.id, existing.rows[0].id);
          }
          continue;
        }
        if (z.id) {
          zlgjcIdMap.set(z.id, newId);
        }
        cnt++;
      }
      counts.zlgjc = cnt;
    }

    // 5. 导入关键词跳转链接（使用新的zlgjcid映射，不保留原始id）
    if (data.zlgjcurl && data.zlgjcurl.length > 0) {
      // zlgjcurl 已在步骤4中清除（通过 zlgjcid IN (SELECT id FROM zlgjc WHERE userid = ...)）
      let cnt = 0;
      for (const zc of data.zlgjcurl) {
        const newZlgjcId = zlgjcIdMap.get(zc.zlgjcid) || zc.zlgjcid;
        await client.query(
          `INSERT INTO zlgjcurl (zlgjcid, pt, url, has_lxfs)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [newZlgjcId, zc.pt || '', zc.url || '', zc.has_lxfs || 0]
        );
        cnt++;
      }
      counts.zlgjcurl = cnt;
    }

    // 6. 导入任务（保留原始id，因为task_info.id是BIGINT类型，可容纳时间戳；建立新旧id映射）
    const taskIdMap = new Map<number, number>();
    if (data.tasks && data.tasks.length > 0) {
      let cnt = 0;
      for (const t of data.tasks) {
        const newUserId = userIdMap.get(String(t.user_id)) || String(t.user_id || '');
        // task_info.id 是 BIGINT，可容纳时间戳，保留原始id
        await client.query(
          `INSERT INTO task_info (id, user_id, start_date, end_date, total_num, status, name, create_time)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO UPDATE SET
             user_id = EXCLUDED.user_id, start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
             total_num = EXCLUDED.total_num, status = EXCLUDED.status, name = EXCLUDED.name,
             create_time = EXCLUDED.create_time`,
          [t.id, newUserId, t.start_date, t.end_date, t.total_num || 0,
           t.status || 'completed', t.name || '', t.create_time]
        );
        if (t.id) {
          taskIdMap.set(t.id, t.id); // id不变，映射为自身
        }
        cnt++;
      }
      counts.tasks = cnt;
    }

    // 7. 导入任务平台权重（使用新的task_id映射）
    if (data.taskWeights && data.taskWeights.length > 0) {
      let cnt = 0;
      for (const w of data.taskWeights) {
        const newTaskId = taskIdMap.get(w.task_id) || w.task_id;
        await client.query(
          `INSERT INTO task_platform_weights (task_id, platform, weight)
           VALUES ($1, $2, $3) ON CONFLICT (task_id, platform) DO UPDATE SET weight = EXCLUDED.weight`,
          [newTaskId, w.platform, w.weight || 1]
        );
        cnt++;
      }
      counts.taskWeights = cnt;
    }

    // 8. 导入任务进度（使用新的task_id映射）
    if (data.taskProgress && data.taskProgress.length > 0) {
      let cnt = 0;
      for (const tp of data.taskProgress) {
        const newTaskId = taskIdMap.get(tp.task_id) || tp.task_id;
        await client.query(
          `INSERT INTO task_progress (task_id, generated_num, update_time)
           VALUES ($1, $2, $3) ON CONFLICT (task_id) DO UPDATE SET
             generated_num = EXCLUDED.generated_num, update_time = EXCLUDED.update_time`,
          [newTaskId, tp.generated_num || 0, tp.update_time]
        );
        cnt++;
      }
      counts.taskProgress = cnt;
    }

    // 9. 导入每日随机数（使用新的task_id映射）
    if (data.dailyRandom && data.dailyRandom.length > 0) {
      let cnt = 0;
      for (const dr of data.dailyRandom) {
        const newTaskId = taskIdMap.get(dr.task_id) || dr.task_id;
        await client.query(
          `INSERT INTO daily_random (task_id, random_date, random_num, create_time)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [newTaskId, dr.random_date, dr.random_num || 0, dr.create_time]
        );
        cnt++;
      }
      counts.dailyRandom = cnt;
    }

    // 10. 导入关键词收录记录（核心数据，分批插入，使用新的id映射）
    // 注意：旧数据已在步骤1（导入用户后）清除，这里不需要再清除
    if (data.keywordSearchRank && data.keywordSearchRank.length > 0) {
      const batchSize = 500;
      let cnt = 0;
      for (let i = 0; i < data.keywordSearchRank.length; i += batchSize) {
        const batch = data.keywordSearchRank.slice(i, i + batchSize);
        const values: any[] = [];
        const placeholders: string[] = [];
        batch.forEach((r, idx) => {
          const base = idx * 13;
          placeholders.push(
            `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13})`
          );
          // 使用id映射，如果找不到映射则保持原值（task_info保留了原始id，user_id已在客户端映射）
          const newDistillateId = r.distillate_keyword_id ? (zlgjcIdMap.get(r.distillate_keyword_id) || null) : null;
          const newTaskId = r.task_id ? (taskIdMap.get(r.task_id) || r.task_id) : null;
          const newUserId = userIdMap.get(String(r.user_id)) || String(r.user_id || '');
          values.push(
            r.expanded_keyword || '', r.distillate_keyword || '', r.platform || '',
            newUserId, r.query_time, r.create_time,
            newDistillateId, r.update_time, r.w_id || 1,
            r.url || '', r.is_url || 1, r.ly || '', newTaskId
          );
        });
        await client.query(
          `INSERT INTO keyword_search_rank
           (expanded_keyword, distillate_keyword, platform, user_id, query_time, create_time,
            distillate_keyword_id, update_time, w_id, url, is_url, ly, task_id)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT DO NOTHING`,
          values
        );
        cnt += batch.length;
      }
      counts.keywordSearchRank = cnt;
    }
  });

  return counts;
}

// ===== 真实收录查询相关 =====

/** 创建真实查询任务 */
export async function createRealCollectTask(params: {
  userId: string;
  taskName: string;
  keywordType: number;
  platforms: string[];
  cronExpr?: string;
  shardSize?: number;
  excludePrefixes?: string[];
  excludeCombos?: string[];
  queryMode?: string;
  brandId?: number;
}): Promise<number> {
  // cronExpr 可选：循环模式下不传，默认 '0 0 * * *' 保持兼容
  const cronExpr = params.cronExpr || '0 0 * * *';
  // excludePrefixes 存储为 JSON 字符串（仅蒸馏词库有效）
  const excludePrefixesJson = (params.keywordType === 0 && params.excludePrefixes && params.excludePrefixes.length > 0)
    ? JSON.stringify(params.excludePrefixes.filter(p => p && p.trim()))
    : null;
  // excludeCombos 存储为 JSON 字符串（仅蒸馏词库有效）
  const excludeCombosJson = (params.keywordType === 0 && params.excludeCombos && params.excludeCombos.length > 0)
    ? JSON.stringify(params.excludeCombos.filter(c => c && c.trim()))
    : null;
  const queryMode = params.queryMode || 'auto';
  const brandId = params.brandId || null;
  const result = await query(
    `INSERT INTO real_collect_task (user_id, task_name, keyword_type, platforms, cron_expr, status, shard_size, exclude_prefixes, exclude_combos, query_mode, brand_id)
     VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10) RETURNING id`,
    [params.userId, params.taskName, params.keywordType, params.platforms, cronExpr, params.shardSize || 50, excludePrefixesJson, excludeCombosJson, queryMode, brandId]
  );
  return result.rows[0].id;
}

/** 更新真实查询任务 */
export async function updateRealCollectTask(id: number, params: {
  taskName?: string;
  keywordType?: number;
  platforms?: string[];
  cronExpr?: string;
  status?: string;
  shardSize?: number;
  excludePrefixes?: string[];
  excludeCombos?: string[];
  queryMode?: string;
  brandId?: number;
}): Promise<void> {
  const sets: string[] = [];
  const values: any[] = [id];
  let paramIdx = 2;
  if (params.taskName !== undefined) { sets.push(`task_name = $${paramIdx++}`); values.push(params.taskName); }
  if (params.keywordType !== undefined) { sets.push(`keyword_type = $${paramIdx++}`); values.push(params.keywordType); }
  if (params.platforms !== undefined) { sets.push(`platforms = $${paramIdx++}`); values.push(params.platforms); }
  if (params.cronExpr !== undefined) { sets.push(`cron_expr = $${paramIdx++}`); values.push(params.cronExpr); }
  if (params.status !== undefined) { sets.push(`status = $${paramIdx++}`); values.push(params.status); }
  if (params.shardSize !== undefined) { sets.push(`shard_size = $${paramIdx++}`); values.push(params.shardSize); }
  if (params.queryMode !== undefined) { sets.push(`query_mode = $${paramIdx++}`); values.push(params.queryMode); }
  if (params.brandId !== undefined) { sets.push(`brand_id = $${paramIdx++}`); values.push(params.brandId || null); }
  if (params.excludePrefixes !== undefined) {
    // 仅蒸馏词库（keyword_type=0）保存前缀屏蔽，品牌词库清空
    const kp = params.keywordType !== undefined ? params.keywordType : 0;
    const filtered = params.excludePrefixes.filter(p => p && p.trim());
    const json = (kp === 0 && filtered.length > 0) ? JSON.stringify(filtered) : null;
    sets.push(`exclude_prefixes = $${paramIdx++}`);
    values.push(json);
  }
  if (params.excludeCombos !== undefined) {
    // 仅蒸馏词库（keyword_type=0）保存组合规则屏蔽，品牌词库清空
    const kp = params.keywordType !== undefined ? params.keywordType : 0;
    const filtered = params.excludeCombos.filter(c => c && c.trim());
    const json = (kp === 0 && filtered.length > 0) ? JSON.stringify(filtered) : null;
    sets.push(`exclude_combos = $${paramIdx++}`);
    values.push(json);
  }
  sets.push(`update_time = CURRENT_TIMESTAMP`);
  await query(`UPDATE real_collect_task SET ${sets.join(', ')} WHERE id = $1`, values);
}

/** 删除真实查询任务(软删除) */
export async function deleteRealCollectTask(id: number): Promise<void> {
  await query(`UPDATE real_collect_task SET status = 'deleted' WHERE id = $1`, [id]);
}

/**
 * 重置任务当前轮次：
 * 1. 对 running 分片请求 abort（设置 abort_requested=true），Worker 会在几秒内检测到并退出
 * 2. 删除当前轮次的所有分片（pending/done/failed/running 全删）
 * 3. 重置任务的 round_no（减1），由调用方负责立即入队新分片
 *
 * 注意：本函数只负责清理，不会自动入队新分片。调用方（路由层）必须在之后调用 enqueueTaskNow
 * 立即入队新分片，否则任务会卡住（调度器 checkCompletedRounds 不会自动启动新一轮）。
 */
export async function resetTaskCurrentRound(taskId: number): Promise<{ deletedShards: number; runningShardsAborted: number; roundNo: number }> {
  // 获取当前 round_no
  const taskResult = await query(`SELECT round_no FROM real_collect_task WHERE id = $1`, [taskId]);
  const currentRoundNo = taskResult.rows[0]?.round_no || 0;

  // 1. 对 running 分片请求 abort（Worker 会在 taskFetcher 的 checkAbortRequested 检测点退出）
  const abortResult = await query(
    `UPDATE real_collect_queue SET abort_requested = true WHERE task_id = $1 AND round_no = $2 AND status = 'running'`,
    [taskId, currentRoundNo]
  );
  const runningShardsAborted = abortResult.rowCount || 0;

  // 2. 删除当前轮次的所有分片（包括 running，因为已请求 abort，Worker 退出后这些记录已无意义）
  //    注意：Worker 在 abort 退出时会调用 /queue/complete 回写结果，如果记录已删除，回写会 no-op，不会报错
  const deleteResult = await query(
    `DELETE FROM real_collect_queue WHERE task_id = $1 AND round_no = $2 RETURNING id`,
    [taskId, currentRoundNo]
  );

  // 3. 重置任务的 round_no（减1），调用方随后会调用 enqueueTaskNow 启动新一轮（round_no 会递增回原值+1）
  //    同时清空 round_start_time，让 getTaskShardProgress 不会查到旧数据
  await query(
    `UPDATE real_collect_task SET round_no = GREATEST(round_no - 1, 0), round_start_time = NULL WHERE id = $1`,
    [taskId]
  );

  return { deletedShards: deleteResult.rowCount || 0, runningShardsAborted, roundNo: currentRoundNo };
}

/** 获取真实查询任务列表 */
export async function getRealCollectTasks(userId?: string): Promise<any[]> {
  // v2.1.5：子查询统计累计执行分片数（real_collect_queue 表 status='done' 的数量）
  const sql = `SELECT t.*,
    (SELECT COUNT(*) FROM real_collect_queue q WHERE q.task_id = t.id AND q.status = 'done') AS execution_count
    FROM real_collect_task t
    WHERE t.status != 'deleted' ${userId ? 'AND t.user_id = $1' : ''}
    ORDER BY t.create_time DESC`;
  const result = await query(sql, userId ? [userId] : []);
  return result.rows;
}

/** 获取单个真实查询任务 */
export async function getRealCollectTaskById(id: number): Promise<any | null> {
  const result = await query(`SELECT * FROM real_collect_task WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 更新任务执行状态 */
export async function updateTaskRunStatus(id: number, params: {
  status: string;
  recordCount?: number;
  brandCount?: number;
  error?: string;
  endTime?: Date;
  startTime?: Date;
}): Promise<void> {
  const sets: string[] = [`last_run_status = $2`];
  const values: any[] = [id, params.status];
  let paramIdx = 3;
  if (params.recordCount !== undefined) { sets.push(`last_run_record_count = $${paramIdx++}`); values.push(params.recordCount); }
  if (params.brandCount !== undefined) { sets.push(`last_run_brand_count = $${paramIdx++}`); values.push(params.brandCount); }
  if (params.error !== undefined) { sets.push(`last_error = $${paramIdx++}`); values.push(params.error); }
  if (params.endTime !== undefined) { sets.push(`last_run_end_time = $${paramIdx++}`); values.push(params.endTime); }
  if (params.startTime !== undefined) { sets.push(`last_run_time = $${paramIdx++}`); values.push(params.startTime); }
  await query(`UPDATE real_collect_task SET ${sets.join(', ')} WHERE id = $1`, values);
}

/** 插入真实查询结果 */
export async function insertRealCollectRecord(params: {
  taskId: number;
  userId: string;
  keyword: string;
  keywordType: number;
  platform: string;
  brandMatched: boolean;
  matchedBrands: string[];
  hasContact: boolean;
  contacts: any;
  shareUrl: string | null;
  staticPageId: number | null;
  rawContent: string;
  queryTime: Date;
  workerId: string;
  source?: 'api' | 'crawler';
  queueId?: number | null; // v2.1.6：精确关联分片
}): Promise<number> {
  const result = await query(
    `INSERT INTO real_collect_record
     (task_id, user_id, keyword, keyword_type, platform, brand_matched, matched_brands,
      has_contact, contacts, share_url, static_page_id, raw_content, query_time, worker_id, source, queue_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
    [params.taskId, params.userId, params.keyword, params.keywordType, params.platform,
     params.brandMatched, params.matchedBrands, params.hasContact, JSON.stringify(params.contacts),
     params.shareUrl, params.staticPageId, params.rawContent, params.queryTime, params.workerId,
     params.source || 'crawler', params.queueId ?? null]
  );
  return result.rows[0].id;
}

/** 插入静态页 */
export async function insertStaticPage(recordId: number, htmlContent: string): Promise<number> {
  const result = await query(
    `INSERT INTO real_collect_static_page (record_id, html_content) VALUES ($1, $2) RETURNING id`,
    [recordId, htmlContent]
  );
  return result.rows[0].id;
}

/** 获取静态页内容 */
export async function getStaticPageByRecordId(recordId: number): Promise<string | null> {
  const result = await query(
    `SELECT html_content FROM real_collect_static_page WHERE record_id = $1`,
    [recordId]
  );
  return result.rows[0]?.html_content || null;
}

/** 更新记录的static_page_id */
export async function updateRecordStaticPageId(recordId: number, staticPageId: number): Promise<void> {
  await query(`UPDATE real_collect_record SET static_page_id = $1 WHERE id = $2`, [staticPageId, recordId]);
}

/** 查询真实结果列表(分页) */
export async function getRealCollectRecords(params: {
  userId?: string;
  platform?: string;
  keywordType?: number;
  brandMatched?: boolean;  // v2.1.5：支持过滤只看品牌命中记录
  pageNum: number;
  pageSize: number;
  startTime?: Date;
  endTime?: Date;
}): Promise<{ list: any[]; total: number }> {
  const conditions: string[] = [];
  const values: any[] = [];
  let paramIdx = 1;

  if (params.userId) { conditions.push(`user_id = $${paramIdx++}`); values.push(params.userId); }
  if (params.platform) { conditions.push(`platform = $${paramIdx++}`); values.push(params.platform); }
  if (params.keywordType !== undefined) { conditions.push(`keyword_type = $${paramIdx++}`); values.push(params.keywordType); }
  // v2.1.5：支持 brand_matched 过滤
  if (params.brandMatched !== undefined) { conditions.push(`brand_matched = $${paramIdx++}`); values.push(params.brandMatched); }
  if (params.startTime) { conditions.push(`query_time >= $${paramIdx++}`); values.push(params.startTime); }
  if (params.endTime) { conditions.push(`query_time <= $${paramIdx++}`); values.push(params.endTime); }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countResult = await query(`SELECT COUNT(*) as total FROM real_collect_record ${whereClause}`, values);
  const total = parseInt(countResult.rows[0].total);

  const offset = (params.pageNum - 1) * params.pageSize;
  const limitIdx = paramIdx++;
  const offsetIdx = paramIdx++;
  values.push(params.pageSize);
  values.push(offset);

  const listResult = await query(
    `SELECT * FROM real_collect_record ${whereClause} ORDER BY query_time DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    values
  );

  return { list: listResult.rows, total };
}

/** 获取GEO报告中的真实结果(品牌词匹配成功的) */
export async function getRealCollectRecordsForDashboard(params: {
  userId: string;
  platform?: string;
  limit: number;
}): Promise<any[]> {
  const values: any[] = [params.userId];
  let platformCondition = '';
  if (params.platform) {
    values.push(params.platform);
    platformCondition = `AND platform = $2`;
  }
  const limitParam = params.platform ? '$3' : '$2';
  values.push(params.limit);

  const result = await query(
    `SELECT id, keyword, keyword_type, platform, matched_brands, has_contact, contacts,
            share_url, static_page_id, query_time
     FROM real_collect_record 
     WHERE user_id = $1 AND brand_matched = true ${platformCondition}
     ORDER BY query_time DESC LIMIT ${limitParam}`,
    values
  );
  return result.rows;
}

/** 获取单个真实结果详情 */
export async function getRealCollectRecordById(id: number): Promise<any | null> {
  const result = await query(`SELECT * FROM real_collect_record WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 删除真实结果 */
export async function deleteRealCollectRecord(id: number): Promise<void> {
  await query(`DELETE FROM real_collect_record WHERE id = $1`, [id]);
}

/** 获取所有active的真实查询任务 */
export async function getDueRealCollectTasks(): Promise<any[]> {
  const result = await query(
    `SELECT * FROM real_collect_task WHERE status = 'active' ORDER BY id`
  );
  return result.rows;
}

/**
 * 获取用户的品牌词库（用于 AEO 品牌匹配）
 * v2.0.5 修复：品牌词在 pp 表，不在 zlgjc 表。
 *   - pp 表：品牌词（如"聚量引力"），用户配置，AEO 匹配用这个
 *   - zlgjc WHERE keyword_type=1：品牌关键词（如"聚量引力价格"），是查询用的组合词，不是品牌词
 *   之前查错表导致用 99 条品牌关键词去匹配 AI 回答，当然匹配不上
 *
 * 使用场景：resultProcessor 品牌命中检测、AEO 报告分析
 */
export async function getBrandKeywords(userId: string, brandId?: number): Promise<string[]> {
  const brandFilter = brandId ? ' AND brand_id = $2' : '';
  const result = await query(
    `SELECT pp FROM pp WHERE user_id = $1 AND pp != ''${brandFilter} ORDER BY id`,
    brandId ? [userId, brandId] : [userId]
  );
  return result.rows.map((r: any) => r.pp);
}

/**
 * 获取用户的品牌关键词（用于巡检查询）
 * v2.1.8 新增：巡检任务 keyword_type=1 时使用这个函数，从 zlgjc 表读品牌关键词
 *   - zlgjc WHERE keyword_type=1：品牌关键词（如"川务财税公司注册"），用于 Worker 查询
 *   - 与 getBrandKeywords 区别：getBrandKeywords 读 pp 表（AEO 匹配用），这个读 zlgjc 表（查询用）
 *
 * 使用场景：scheduler startNewRoundForTask/enqueueTaskNow 分配关键词、realCollectTask 查询关键词数量
 */
export async function getBrandQueryKeywords(userId: string, brandId?: number): Promise<string[]> {
  const brandFilter = brandId ? ' AND brand_id = $2' : '';
  const result = await query(
    `SELECT DISTINCT value FROM zlgjc WHERE userid = $1 AND keyword_type = 1 AND value != ''${brandFilter}`,
    brandId ? [userId, brandId] : [userId]
  );
  return result.rows.map((r: any) => r.value);
}

/**
 * v3.8.15：获取用户手动添加的核心关键词（种子词）
 *   数据来源：distillate_keyword 表（用户在关键词管理页面手动添加的核心关键词）
 *   区别于 zlgjc 表中的蒸馏关键词（笛卡尔积自动生成的组合词）
 *   用途：专家选题的方向参考 + article.core_keyword 字段存储
 *
 * v3.8.16：去掉 `AND zt = 1` 条件
 *   原 bug：getCoreKeywordsByUserId 有 zt = 1 过滤，但 getDistillateKeywordsByPage
 *         和 autoGenerateDistillateKeywords 都没有 zt 过滤，导致：
 *         - 用户在关键词管理页面能看到核心关键词（无 zt 过滤）
 *         - 但文章生成时 getCoreKeywordsByUserId 查不到（有 zt = 1 过滤）
 *         - 降级使用 zlgjc 蒸馏词（组合词如"公司注册公司"）
 *   修复：去掉 zt = 1 条件，与 getDistillateKeywordsByPage 保持一致
 *   同时添加诊断日志，记录 userId 和查询结果，方便排查
 */
export async function getCoreKeywordsByUserId(userId: string): Promise<string[]> {
  const result = await query(
    `SELECT id, distillate_keyword, user_id, zt FROM distillate_keyword WHERE user_id = $1 ORDER BY id`,
    [userId]
  );
  const keywords = result.rows.map((r: any) => r.distillate_keyword).filter(Boolean);
  console.log(`[getCoreKeywordsByUserId] userId=${userId}, 命中${result.rows.length}条记录, zt值集合=[${result.rows.map((r:any)=>r.zt).join(',')}], 返回${keywords.length}个关键词: [${keywords.slice(0, 10).join('、')}]`);
  return keywords;
}

/**
 * v3.8.17：从 zlgjc 表按 userid 查询 hxgjc 字段（C 主词）
 *   用途：当 distillate_keyword 表查不到核心关键词时，从 zlgjc 表的 hxgjc 字段提取
 *   背景：hxgjc 是 generateZlgjcKeywords 生成蒸馏词时记录的 C 主词（即用户手动添加的核心关键词）
 *   注意：过滤掉 hxgjc = value 的情况（手动添加的蒸馏词 hxgjc=value，不是核心关键词）
 */
export async function getCoreKeywordsFromZlgjcByUserId(userId: string): Promise<string[]> {
  const result = await query(
    `SELECT DISTINCT hxgjc FROM zlgjc
     WHERE userid = $1
       AND hxgjc IS NOT NULL
       AND hxgjc != ''
       AND hxgjc != value
       AND (keyword_type = 0 OR keyword_type IS NULL)
     ORDER BY hxgjc`,
    [userId]
  );
  const keywords = result.rows.map((r: any) => r.hxgjc).filter(Boolean);
  console.log(`[getCoreKeywordsFromZlgjcByUserId] userId=${userId}, 命中${result.rows.length}条记录, 返回${keywords.length}个关键词: [${keywords.slice(0, 10).join('、')}]`);
  return keywords;
}

/**
 * v3.17.x：获取专家选题候选池（带 generation_codes 的蒸馏关键词）
 *
 * 用途：专家选题（planArticleTopic）的候选关键词，替代原来的「种子词列表」。
 * 候选词必须是蒸馏关键词（keyword_type=0）且带 generation_codes，以便标题引擎做字段感知改写。
 *
 * @param userId 用户 id
 * @param focusCities 重点覆盖城市数组（留空数组 = 不限制地域，有 A 就用、无 A 也保留）
 * @param focusKeywordWeights 主词权重映射 {主词: 数字}（留空 = 等权）
 * @param brandId 可选品牌限定
 * @returns { value, hxgjc, generation_codes, weight } 已生成加权候选
 */
export async function getTitleCandidateKeywords(
  userId: string,
  focusCities?: string[],
  focusKeywordWeights?: Record<string, number> | null,
  brandId?: number,
): Promise<Array<{ value: string; hxgjc: string; generationCodes: string[]; weight: number }>> {
  const brandClause = brandId ? ' AND brand_id = $2' : '';
  const result = await query(
    `SELECT id, value, hxgjc, generation_codes, brand_id
     FROM zlgjc
     WHERE userid = $1 AND (keyword_type = 0 OR keyword_type IS NULL) AND value != ''
       AND generation_codes IS NOT NULL AND array_length(generation_codes, 1) > 0
       ${brandClause}
     ORDER BY id`,
    brandId ? [userId, brandId] : [userId]
  );

  const cities = Array.isArray(focusCities) ? focusCities.map(c => String(c).trim()).filter(Boolean) : [];
  const weights = focusKeywordWeights && typeof focusKeywordWeights === 'object' ? focusKeywordWeights : {};

  const candidates: Array<{ value: string; hxgjc: string; generationCodes: string[]; weight: number }> = [];
  for (const r of result.rows) {
    const codes: string[] = Array.isArray(r.generation_codes) ? r.generation_codes.filter(Boolean) : [];
    if (codes.length === 0) continue;

    // 1. 城市过滤：解析 A 字段（前缀词/地域词），命中任一焦点城市则保留
    const regionWords = codes.map((c: string) => {
      const m = String(c).match(/^A:(.+)$/);
      return m ? m[1] : '';
    }).filter(Boolean);
    if (cities.length > 0) {
      const hitCity = cities.some(city => regionWords.some(region => region.includes(city) || city.includes(region)));
      if (!hitCity) continue;
    }

    // 2. 主词权重：解析 C 字段（主词），未配置权重默认 1
    let cMain = '';
    for (const c of codes) {
      const m = String(c).match(/^C:(.+)$/);
      if (m) { cMain = m[1]; break; }
    }
    const weight = cMain && weights[cMain] != null ? Math.max(1, Number(weights[cMain]) || 1) : 1;

    candidates.push({ value: String(r.value), hxgjc: String(r.hxgjc || ''), generationCodes: codes, weight });
  }

  return candidates;
}

/**
 * v3.17.x：按主词权重从候选池中加权随机抽 1 个关键词
 * 权重越高，被抽中的概率越大（决定该主词的产出文章越多）。
 */
export function weightedPickKeyword<T extends { value: string; weight: number }>(
  candidates: T[],
): T | null {
  if (candidates.length === 0) return null;
  const total = candidates.reduce((s, c) => s + (c.weight > 0 ? c.weight : 1), 0);
  let r = Math.random() * total;
  for (const c of candidates) {
    r -= (c.weight > 0 ? c.weight : 1);
    if (r <= 0) return c;
  }
  return candidates[candidates.length - 1];
}

/** 获取用户的蒸馏词库（DISTINCT 去重，防止 zlgjc 表历史重复入库导致关键词翻倍） */
export async function getDistillateKeywords(userId: string, brandId?: number): Promise<string[]> {
  const brandFilter = brandId ? ' AND brand_id = $2' : '';
  const result = await query(
    `SELECT DISTINCT value FROM zlgjc WHERE userid = $1 AND (keyword_type = 0 OR keyword_type IS NULL) AND value != ''${brandFilter}`,
    brandId ? [userId, brandId] : [userId]
  );
  return result.rows.map((r: any) => r.value);
}

/** 获取用户的蒸馏词库（分片版：按星期几取 1/7） */
export async function getDistillateKeywordsSharded(userId: string, shards: number = 7): Promise<string[]> {
  const dayOfWeek = new Date().getDay(); // 0=周日
  const shardIndex = dayOfWeek % shards;
  const result = await query(
    `SELECT DISTINCT value FROM zlgjc
     WHERE userid = $1 AND (keyword_type = 0 OR keyword_type IS NULL) AND value != ''
       AND (id % $2) = $3
     ORDER BY id`,
    [userId, shards, shardIndex]
  );
  return result.rows.map((r: any) => r.value);
}

// ============ 平台账号池 ============

/** 保存或更新平台账号授权 */
export async function savePlatformAuth(params: {
  userId?: string;
  platform: string;
  accountName?: string;
  storageState: string;
  expiresAt?: Date;
  avatarUrl?: string;
}): Promise<number> {
  const existing = await query(
    `SELECT id FROM platform_auth 
     WHERE platform = $1 AND account_name = $2`,
    [params.platform, params.accountName || null]
  );
  if (existing.rows.length > 0) {
    await query(
      `UPDATE platform_auth
       SET storage_state = $1, expires_at = $2, status = 'active',
           health_status = 'normal', last_query_count = 0, cooldown_until = NULL,
           risk_level = 'none', risk_count = 0, risk_detected_at = NULL,
           avatar_url = COALESCE($4, avatar_url),
           account_name = COALESCE(NULLIF($5, ''), account_name),
           updated_at = NOW()
       WHERE id = $3`,
      [params.storageState, params.expiresAt || null, existing.rows[0].id, params.avatarUrl || null, params.accountName || null]
    );
    return existing.rows[0].id;
  }
  const result = await query(
    `INSERT INTO platform_auth (user_id, platform, account_name, storage_state, expires_at, status, health_status, avatar_url)
     VALUES ($1, $2, $3, $4, $5, 'active', 'normal', $6) RETURNING id`,
    [params.userId || null, params.platform, params.accountName || null, params.storageState, params.expiresAt || null, params.avatarUrl || null]
  );
  return result.rows[0].id;
}

/** 查询用户所有平台授权 */
export async function getPlatformAuthList(userId?: string) {
  const result = await query(
    `SELECT id, user_id, platform, account_name, expires_at, status, 
            last_used_at, last_query_count, daily_limit, cooldown_until, health_score,
            health_status, risk_level, risk_count, risk_detected_at,
            avatar_url, created_at, updated_at
     FROM platform_auth
     WHERE $1::text IS NULL OR user_id = $1
     ORDER BY platform, created_at`,
    [userId || null]
  );
  return result.rows;
}

/** 查询单个账号的完整信息（含 storage_state，worker 用） */
export async function getPlatformAuthById(id: number) {
  const result = await query(`SELECT * FROM platform_auth WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 从账号池借用一个可用账号（最久未使用优先）
 * 账号状态（account_status）：normal / banned / offline
 * - normal：正常可用，acquire 只借用 normal 状态且未超日限额的账号
 * - banned：被平台封禁，需人工恢复
 * - offline：登录态掉线，需重新登录
 * 到达每日查询量（last_query_count >= daily_limit）的账号当天不再借用，次日 0 点重置计数
 */
export async function acquirePlatformAccount(platform: string): Promise<{
  id: number;
  storageState: string;
  proxy?: { endpoint: string; username?: string; password?: string } | null;
  // v1.9.14：借不到时返回诊断原因（无账号 / 被标记 offline-banned / 状态非 active / 过期 / 超日限额）
  reason?: string;
  diagnosis?: string;
} | null> {
  // 只借用 normal 状态、status=active、未过期、未超日限额的账号（最久未使用优先）
  // v1.3+：LEFT JOIN proxy_pool 返回账号绑定的代理信息（解密密码）
  //
  // 注意：原实现用 LEFT JOIN + FOR UPDATE SKIP LOCKED，在某些 PostgreSQL 版本会报错
  // （FOR UPDATE 无法锁定 LEFT JOIN 右侧表的 NULL 行）。
  // 改为分两步：先 UPDATE...RETURNING 拿到账号 id 和 proxy_id，再单独查代理详情。
  const result = await query(
    `UPDATE platform_auth
     SET last_used_at = NOW(), last_query_count = last_query_count + 1
     WHERE id = (
       SELECT id FROM platform_auth
       WHERE platform = $1
         AND health_status = 'normal'
         AND status = 'active'
         AND (expires_at IS NULL OR expires_at > NOW())
         AND last_query_count < daily_limit
       ORDER BY last_used_at ASC NULLS FIRST
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, storage_state, proxy_id`,
    [platform]
  );
  if (result.rows.length === 0) {
    // v1.9.14：借不到账号时回查原因，便于巡检日志直接定位（无账号 / 状态 / 过期 / 超限额）
    try {
      const diag = await query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE health_status = 'normal')::int AS normal_health,
                COUNT(*) FILTER (WHERE status = 'active')::int AS active_status,
                COUNT(*) FILTER (WHERE expires_at IS NULL OR expires_at > NOW())::int AS not_expired,
                COUNT(*) FILTER (WHERE last_query_count < daily_limit)::int AS within_limit,
                SUM(CASE WHEN health_status != 'normal' THEN 1 ELSE 0 END)::int AS not_normal_health
         FROM platform_auth WHERE platform = $1`,
        [platform]
      );
      const d = diag.rows[0] || {};
      const parts: string[] = [];
      if (!d.total) parts.push('该平台下没有任何账号记录');
      else {
        if (d.not_normal_health) parts.push(`${d.not_normal_health} 个账号被标记非 normal（banned/offline）`);
        if (d.total - d.active_status) parts.push(`${d.total - d.active_status} 个账号 status 非 active`);
        if (d.total - d.not_expired) parts.push(`${d.total - d.not_expired} 个账号已过期`);
        if (d.total - d.within_limit) parts.push(`${d.total - d.within_limit} 个账号已达日限额`);
      }
      const diagnosis = parts.length ? parts.join('；') : '账号存在但全部条件不满足（原因未知，建议检查 storageState 是否为空）';
      return { id: 0, storageState: '', reason: `平台 ${platform} 无可用账号`, diagnosis };
    } catch (e: any) {
      return { id: 0, storageState: '', reason: `平台 ${platform} 无可用账号`, diagnosis: `诊断查询失败: ${e.message}` };
    }
  }

  const row = result.rows[0];
  const account: { id: number; storageState: string; proxy?: any } = {
    id: row.id,
    storageState: row.storage_state,
  };

  // 如果账号绑定了代理，单独查询代理详情（避免 JOIN + FOR UPDATE 兼容性问题）
  if (row.proxy_id) {
    try {
      const proxyDetail = await getProxyById(row.proxy_id);
      if (proxyDetail && proxyDetail.is_active) {
        account.proxy = {
          endpoint: proxyDetail.endpoint,
          username: proxyDetail.username || undefined,
          password: proxyDetail.password || undefined,
        };
      }
    } catch (e: any) {
      console.error(`[acquirePlatformAccount] 获取代理 ${row.proxy_id} 失败:`, e.message);
    }
  }

  return account;
}

/** 归还账号（根据查询结果更新账号状态）
 * 新设计：取消自动降健康度，只在明确识别到平台封禁或登录掉线时才改状态
 * - success: 仅更新使用时间，不动状态
 * - failed: 登录态失效 → 标记 offline；其他失败不改状态（避免误降级），并回退 last_query_count
 * - rate_limited: 明确检测到封禁类关键词 → 标记 banned；普通风控提示不改状态，并回退 last_query_count
 */
export async function releasePlatformAccount(
  authId: number,
  result: 'success' | 'failed' | 'rate_limited',
  detail?: string
): Promise<void> {
  if (result === 'success') {
    // 成功：仅更新时间，并清零 offline_fail_count（说明之前是误判，账号实际可用）
    await query(
      `UPDATE platform_auth SET updated_at = NOW(), offline_fail_count = 0 WHERE id = $1`,
      [authId]
    );
  } else if (result === 'rate_limited') {
    // rate_limited：只有明确检测到封禁类信号才标记 banned
    // detail 传入具体的风控关键词，用于判断是否真正封禁
    const banKeywords = ['账号已被限制', '账号异常', '账号被封', '封禁', 'banned', 'limited account'];
    const isBanned = detail ? banKeywords.some(kw => detail.includes(kw)) : false;
    if (isBanned) {
      await query(
        `UPDATE platform_auth
         SET health_status = 'banned',
             risk_detected_at = NOW(),
             status = 'expired',
             updated_at = NOW()
         WHERE id = $1`,
        [authId]
      );
    } else {
      // 普通风控提示（验证码、频率限制等）不改状态，账号继续可用
      // 回退 last_query_count，因为这次查询未成功消耗
      await query(
        `UPDATE platform_auth SET last_query_count = GREATEST(last_query_count - 1, 0), updated_at = NOW() WHERE id = $1`,
        [authId]
      );
    }
  } else {
    // failed：只有登录态失效才标记 offline，其他失败不改状态
    const isLoginExpired = detail ? (
      detail.includes('登录态失效') ||
      detail.includes('登录失效') ||
      detail.includes('请重新登录') ||
      detail.includes('登录已失效') ||
      detail.includes('unauthorized')
    ) : false;
    if (isLoginExpired) {
      // 引入失败计数：连续3次检测到登录态失效才标记 offline
      // 单次失败可能是误判（页面加载慢、SPA 路由未稳定、选择器不匹配、网络抖动等）
      // 这与 rate_limited 的"3次才标记 banned"逻辑一致，提高容错性
      const failResult = await query(
        `UPDATE platform_auth
         SET offline_fail_count = COALESCE(offline_fail_count, 0) + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING offline_fail_count`,
        [authId]
      );
      const failCount = failResult.rows[0]?.offline_fail_count || 0;
      if (failCount >= 3) {
        await query(
          `UPDATE platform_auth
           SET health_status = 'offline',
               risk_detected_at = NOW(),
               status = 'expired',
               updated_at = NOW()
           WHERE id = $1`,
          [authId]
        );
        console.log(`[PlatformAuth] 账号 ${authId} 连续 ${failCount} 次登录态失效，标记为 offline`);
      } else {
        // 未达阈值：回退 last_query_count，账号继续可用，等待下次重试
        await query(
          `UPDATE platform_auth SET last_query_count = GREATEST(last_query_count - 1, 0), updated_at = NOW() WHERE id = $1`,
          [authId]
        );
        console.log(`[PlatformAuth] 账号 ${authId} 登录态失效 (第${failCount}/3次)，暂不标记 offline`);
      }
    } else {
      // 其他失败（Page crashed、超时、选择器未找到等）不改状态，账号继续可用
      // 回退 last_query_count，因为这次查询未成功消耗
      await query(
        `UPDATE platform_auth SET last_query_count = GREATEST(last_query_count - 1, 0), updated_at = NOW() WHERE id = $1`,
        [authId]
      );
    }
  }
}

/** 手动重置账号状态（用于前端"恢复"按钮，将 banned/offline 恢复为 normal） */
export async function resetAccountHealth(authId: number): Promise<void> {
  await query(
    `UPDATE platform_auth
     SET health_status = 'normal',
         risk_level = 'none',
         risk_count = 0,
         risk_detected_at = NULL,
         cooldown_until = NULL,
         offline_fail_count = 0,
         renewal_fail_count = 0,
         status = 'active',
         updated_at = NOW()
     WHERE id = $1`,
    [authId]
  );
}

/** 删除平台账号授权 */
export async function deletePlatformAuth(id: number): Promise<void> {
  await query(`DELETE FROM platform_auth WHERE id = $1`, [id]);
}

/** 每日重置查询计数（凌晨 0 点执行）
 * 新设计：只重置 last_query_count 和 offline_fail_count，不自动恢复 banned/offline 状态（需人工处理）
 * 清零 offline_fail_count 是为了让被误判但未达3次阈值的账号次日重新计数
 */
export async function resetDailyAuthCounters(): Promise<void> {
  // 重置查询计数
  await query(`UPDATE platform_auth SET last_query_count = 0 WHERE last_query_count > 0`);
  // 清零 offline_fail_count（未达3次阈值的账号次日重新计数，避免长期累积导致误判）
  await query(`UPDATE platform_auth SET offline_fail_count = 0 WHERE offline_fail_count > 0 AND health_status != 'offline'`);
  // banned/offline 状态需要人工恢复，不自动恢复
}

/** 获取所有活跃授权（用于自动续期） */
export async function getAllActiveAuths() {
  const result = await query(
    `SELECT id, platform, storage_state FROM platform_auth WHERE status = 'active'`
  );
  return result.rows;
}

/** 更新账号的 storageState（续期时用） */
export async function updatePlatformAuthStorage(id: number, storageState: string, expiresAt?: Date): Promise<void> {
  await query(
    `UPDATE platform_auth SET storage_state = $1, expires_at = $2, updated_at = NOW() WHERE id = $3`,
    [storageState, expiresAt || null, id]
  );
}

/** 标记账号状态 */
export async function updatePlatformAuthStatus(id: number, status: string): Promise<void> {
  await query(`UPDATE platform_auth SET status = $1, updated_at = NOW() WHERE id = $2`, [status, id]);
}

/** 更新账号每日查询限额 */
export async function updatePlatformAuthDailyLimit(id: number, dailyLimit: number): Promise<void> {
  await query(`UPDATE platform_auth SET daily_limit = $1, updated_at = NOW() WHERE id = $2`, [dailyLimit, id]);
}

/** 获取可用账号数统计 */
export async function getAvailableAuthCount(userId?: string): Promise<{ total: number; byPlatform: Record<string, number> }> {
  // v2.5.37：代理数据隔离 — userId 有值时仅统计该代理名下可用账号
  if (userId) {
    const result = await query(
      `SELECT platform, COUNT(*) as count
       FROM platform_auth
       WHERE health_status = 'normal'
         AND (expires_at IS NULL OR expires_at > NOW())
         AND last_query_count < daily_limit
         AND user_id = $1
       GROUP BY platform`,
      [userId]
    );
    const byPlatform: Record<string, number> = {};
    let total = 0;
    for (const row of result.rows) {
      byPlatform[row.platform] = parseInt(row.count);
      total += parseInt(row.count);
    }
    return { total, byPlatform };
  }
  const result = await query(
    `SELECT platform, COUNT(*) as count
     FROM platform_auth
     WHERE health_status = 'normal'
       AND (expires_at IS NULL OR expires_at > NOW())
       AND last_query_count < daily_limit
     GROUP BY platform`
  );
  const byPlatform: Record<string, number> = {};
  let total = 0;
  for (const row of result.rows) {
    byPlatform[row.platform] = parseInt(row.count);
    total += parseInt(row.count);
  }
  return { total, byPlatform };
}

// ============ Worker 日志 ============

export async function insertWorkerLog(params: {
  workerId: string;
  taskId?: number;
  level: string;
  message: string;
}): Promise<void> {
  await query(
    `INSERT INTO worker_log (worker_id, task_id, level, message) VALUES ($1, $2, $3, $4)`,
    [params.workerId, params.taskId || null, params.level, params.message]
  );
}

/** 批量插入 worker 日志（单次 SQL，减少高频上报时的数据库压力） */
export async function insertWorkerLogs(entries: Array<{
  workerId: string;
  taskId?: number;
  level: string;
  message: string;
}>): Promise<void> {
  if (entries.length === 0) return;
  const values: string[] = [];
  const args: any[] = [];
  let idx = 1;
  for (const e of entries) {
    values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++})`);
    args.push(e.workerId, e.taskId || null, e.level || 'info', String(e.message).substring(0, 2000));
  }
  await query(
    `INSERT INTO worker_log (worker_id, task_id, level, message) VALUES ${values.join(', ')}`,
    args
  );
}

export async function getWorkerLogs(params: {
  taskId?: number;
  limit?: number;
  sinceId?: number;
}): Promise<any[]> {
  const limit = params.limit || 100;
  const conditions: string[] = [];
  const args: any[] = [];
  let idx = 1;

  if (params.taskId) {
    conditions.push(`task_id = $${idx++}`);
    args.push(params.taskId);
  }
  if (params.sinceId) {
    conditions.push(`id > $${idx++}`);
    args.push(params.sinceId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  args.push(limit);

  const result = await query(
    `SELECT id, worker_id, task_id, level, message,
            to_char((create_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as create_time
     FROM worker_log ${whereClause}
     ORDER BY id DESC LIMIT $${idx}`,
    args
  );
  return result.rows;
}

export async function cleanOldWorkerLogs(daysToKeep: number = 7): Promise<void> {
  const safeDays = Math.max(1, Math.min(365, Math.floor(daysToKeep)));
  await query(`DELETE FROM worker_log WHERE create_time < NOW() - make_interval(days => $1)`, [safeDays]);
}

/**
 * 清理过期的真实查询记录（防止 real_collect_record 无限膨胀）
 * 策略：保留最近 N 天的记录，更早的记录连同静态页一起删除（CASCADE）
 * 注意：只删除非当前轮次的记录，避免删除正在使用的数据
 */
export async function cleanOldRealCollectRecords(daysToKeep: number = 30): Promise<number> {
  const safeDays = Math.max(7, Math.min(365, Math.floor(daysToKeep)));
  const result = await query(
    `DELETE FROM real_collect_record
     WHERE create_time < NOW() - make_interval(days => $1)
       AND task_id NOT IN (
         SELECT DISTINCT task_id FROM real_collect_queue
         WHERE status IN ('pending', 'processing')
       )`,
    [safeDays]
  );
  return result.rowCount || 0;
}

// ============ 队列压力监控 ============

export async function getQueuePressure(): Promise<{ pendingCount: number; processingCount: number }> {
  const result = await query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending') as pending,
       COUNT(*) FILTER (WHERE status = 'running') as processing
     FROM real_collect_queue`
  );
  return {
    pendingCount: parseInt(result.rows[0]?.pending || '0'),
    processingCount: parseInt(result.rows[0]?.processing || '0'),
  };
}

// ============ 账号续期 ============

export async function getAuthsForRenewal(): Promise<any[]> {
  // 获取所有活跃且超过1天未续期的账号，使用 FOR UPDATE SKIP LOCKED 防止并发竞态
  // 排除已 expired/banned/offline 的账号，只续期 active 且 health_status=normal 的
  // 续期间隔从7天缩短为1天，确保 cookie 及时刷新，避免短期 cookie 过期导致显示"已过期"
  // v2.0.2: 只续期查询类账号（platform_type='query'/'both'），自媒体发布账号由桌面端发布 Worker 续期
  const result = await query(
    `UPDATE platform_auth
     SET updated_at = NOW()
     WHERE id IN (
       SELECT id FROM platform_auth
       WHERE status = 'active'
         AND health_status = 'normal'
         AND platform_type IN ('query', 'both')
         AND (last_renewal_attempt IS NULL OR last_renewal_attempt < NOW() - INTERVAL '1 day')
       ORDER BY last_renewal_attempt ASC NULLS FIRST
       LIMIT 50
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, platform, storage_state`
  );
  return result.rows;
}

// ============ AEO 报告 ============

export async function insertAeoReport(params: {
  taskId: number;
  userId: string;
  reportDate: string;
  visibilityScore: number;
  mentionCount: number;
  positiveRatio: number;
  neutralRatio: number;
  negativeRatio: number;
  competitorAnalysis: string;
  suggestions: string;
  rawAnalysis: string;
  recordIds: number[];
}): Promise<number> {
  // v2.4.4：修复 taskId 非法导致外键约束失败
  //   原 bug：taskId 非法时降级为 0，但 task_id=0 在 real_collect_task 表中也不存在，
  //     fk_aeo_task 外键约束拒绝 INSERT，导致日报生成失败
  //   修复：
  //   1. migrate.ts 已移除 fk_aeo_task 外键 + task_id 改为可空
  //   2. 这里 taskId 非法时直接用 NULL（不再降级为 0）
  //   3. ON CONFLICT 改为 (user_id, report_date)（与 migrate 新建的唯一索引对齐）
  const safeTaskId = Number.isFinite(params.taskId) && params.taskId > 0 ? params.taskId : null;
  const safeVisibility = Number.isFinite(params.visibilityScore) ? params.visibilityScore : 0;
  const safeMention = Number.isFinite(params.mentionCount) ? params.mentionCount : 0;
  const safePositive = Number.isFinite(params.positiveRatio) ? params.positiveRatio : 0;
  const safeNeutral = Number.isFinite(params.neutralRatio) ? params.neutralRatio : 0;
  const safeNegative = Number.isFinite(params.negativeRatio) ? params.negativeRatio : 0;
  const safeRecordIds = Array.isArray(params.recordIds)
    ? params.recordIds.filter(id => Number.isFinite(id))
    : [];
  if (!Number.isFinite(params.taskId) || params.taskId <= 0) {
    console.log(`[insertAeoReport] taskId 非法或无意义(${params.taskId})，使用 NULL；userId=${params.userId}, reportDate=${params.reportDate}`);
  }
  const result = await query(
    `INSERT INTO aeo_report
     (task_id, user_id, report_date, visibility_score, mention_count,
      positive_ratio, neutral_ratio, negative_ratio,
      competitor_analysis, suggestions, raw_analysis, record_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (user_id, report_date) DO UPDATE SET
       visibility_score = EXCLUDED.visibility_score,
       mention_count = EXCLUDED.mention_count,
       positive_ratio = EXCLUDED.positive_ratio,
       neutral_ratio = EXCLUDED.neutral_ratio,
       negative_ratio = EXCLUDED.negative_ratio,
       competitor_analysis = EXCLUDED.competitor_analysis,
       suggestions = EXCLUDED.suggestions,
       raw_analysis = EXCLUDED.raw_analysis,
       record_ids = EXCLUDED.record_ids
     RETURNING id`,
    [safeTaskId, params.userId, params.reportDate, safeVisibility, safeMention,
     safePositive, safeNeutral, safeNegative,
     params.competitorAnalysis, params.suggestions, params.rawAnalysis, safeRecordIds]
  );
  return result.rows[0].id;
}

export async function getAeoReports(params: {
  taskId?: number;
  userId?: string;
  limit?: number;
}): Promise<any[]> {
  const limit = params.limit || 30;
  const conditions: string[] = [];
  const args: any[] = [];
  let idx = 1;

  if (params.taskId) {
    conditions.push(`task_id = $${idx++}`);
    args.push(params.taskId);
  }
  if (params.userId) {
    conditions.push(`user_id = $${idx++}`);
    args.push(params.userId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  args.push(limit);

  const result = await query(
    `SELECT id, task_id, user_id,
            to_char(report_date, 'YYYY-MM-DD') as report_date,
            visibility_score, mention_count,
            positive_ratio, neutral_ratio, negative_ratio,
            competitor_analysis, suggestions, raw_analysis, record_ids,
            to_char((create_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as create_time
     FROM aeo_report ${whereClause}
     ORDER BY report_date DESC, id DESC LIMIT $${idx}`,
    args
  );
  return result.rows;
}

export async function getLatestAeoReport(taskId: number): Promise<any | null> {
  const result = await query(
    `SELECT id, task_id, user_id,
            to_char(report_date, 'YYYY-MM-DD') as report_date,
            visibility_score, mention_count,
            positive_ratio, neutral_ratio, negative_ratio,
            competitor_analysis, suggestions, raw_analysis, record_ids,
            to_char((create_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as create_time
     FROM aeo_report
     WHERE task_id = $1
     ORDER BY report_date DESC LIMIT 1`,
    [taskId]
  );
  return result.rows[0] || null;
}

/**
 * v2.2.4：按 userId 查最新日报（解决 taskId 不匹配问题）
 * 日报按客户(userId)生成，用客户第一个 task 作为占位 taskId
 * 但飞轮页面/daemon 查询时用的 taskId 可能不同（如品牌词任务 vs 蒸馏词任务）
 * 按 user_id 查确保始终能查到该客户最新的日报
 */
export async function getLatestAeoReportByUser(userId: string): Promise<any | null> {
  const result = await query(
    `SELECT id, task_id, user_id,
            to_char(report_date, 'YYYY-MM-DD') as report_date,
            visibility_score, mention_count,
            positive_ratio, neutral_ratio, negative_ratio,
            competitor_analysis, suggestions, raw_analysis, record_ids,
            to_char((create_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as create_time
     FROM aeo_report
     WHERE user_id = $1
     ORDER BY report_date DESC LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

export async function getAeoReportById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT id, task_id, user_id,
            to_char(report_date, 'YYYY-MM-DD') as report_date,
            visibility_score, mention_count,
            positive_ratio, neutral_ratio, negative_ratio,
            competitor_analysis, suggestions, raw_analysis, record_ids,
            to_char((create_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as create_time
     FROM aeo_report WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/** 获取任务当天已收集的品牌提及记录 */
export async function getBrandMentionRecordsForAeo(taskId: number, limit: number = 200): Promise<any[]> {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const result = await query(
    `SELECT id, keyword, platform, raw_content, share_url, matched_brands,
            to_char((query_time AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') as query_time
     FROM real_collect_record
     WHERE task_id = $1
       AND brand_matched = true
       AND query_time >= (CURRENT_DATE AT TIME ZONE 'Asia/Shanghai')::timestamp
     ORDER BY query_time DESC LIMIT $2`,
    [taskId, safeLimit]
  );
  return result.rows;
}

/** 获取所有需要生成 AEO 日报的活跃任务 */
export async function getActiveTasksForAeo(): Promise<any[]> {
  const result = await query(
    `SELECT t.id, t.user_id, t.task_name, t.keyword_type, t.create_time
     FROM real_collect_task t
     WHERE t.status = 'active'
     ORDER BY t.id`
  );
  return result.rows;
}

// ============ v2.0.0: 时间维度报告（周/月报） ============

/** 时间维度报告记录 */
export interface AeoPeriodReport {
  id: number;
  task_id: number | null;
  user_id: string | null;
  period_type: string;
  period_start: string;
  period_end: string;
  inclusion_summary: any;
  rank_summary: any;
  platform_comparison: any;
  shard_suggestions_summary: string | null;
  writing_suggestions: any;
  suggested_article_count: number;
  actual_article_count: number;
  status: string;
  created_at: string;
}

/** 获取客户的 AEO 报告周期起始日（aeo_report_start_date 或任务创建日） */
export async function getAeoReportStartDate(userId: string): Promise<Date> {
  // 优先从 cloud_api_config 读取 aeo_report_start_date
  const configResult = await query(
    `SELECT aeo_report_start_date FROM cloud_api_config WHERE user_id = $1`,
    [userId]
  );
  if (configResult.rows[0]?.aeo_report_start_date) {
    return new Date(configResult.rows[0].aeo_report_start_date);
  }
  // 回退到该用户的第一个任务创建日
  const taskResult = await query(
    `SELECT create_time FROM real_collect_task WHERE user_id = $1 ORDER BY create_time ASC LIMIT 1`,
    [userId]
  );
  if (taskResult.rows[0]?.create_time) {
    return new Date(taskResult.rows[0].create_time);
  }
  // 最终回退到今天
  return new Date();
}

/**
 * 检查客户今天是否需要生成周报
 *
 * v2.5.26：原逻辑 `daysSinceStart % 7 === 0` 过于严苛——只在客户创建日后的第7、14、21...
 * 天才会触发；其他日子用户连线到周报池永远看不到周报数据。
 * 修复策略：
 *   1. 优先查 aeo_period_report 表中该用户最近一份 weekly 报告的 period_end
 *   2. 若距今 >= 7 天，就生成新周报（不再要求整除）
 *   3. 若从未生成过周报，回退到原逻辑（按客户创建日 +7 天判断），避免首次使用立即生成空周报
 */
export async function shouldGenerateWeeklyReport(userId: string, now: Date = new Date()): Promise<boolean> {
  // v2.5.26：先查最近一份周报
  const lastResult = await query(
    `SELECT period_end FROM aeo_period_report
     WHERE user_id = $1 AND period_type = 'weekly'
     ORDER BY period_end DESC LIMIT 1`,
    [userId]
  );
  if (lastResult.rows.length > 0) {
    const lastEnd = new Date(lastResult.rows[0].period_end);
    const daysSinceLast = Math.floor((now.getTime() - lastEnd.getTime()) / (24 * 60 * 60 * 1000));
    return daysSinceLast >= 7;
  }
  // 从未生成过周报：回退到原逻辑，等客户创建满 7 天后才生成
  const startDate = await getAeoReportStartDate(userId);
  const daysSinceStart = Math.floor((now.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000));
  return daysSinceStart >= 7;
}

/** v2.1.3：检查客户今天是否需要生成日报（每日都生成） */
export async function shouldGenerateDailyReport(userId: string, now: Date = new Date()): Promise<boolean> {
  // 每日报告每天都触发，由 checkPeriodReportExists 防重复
  return true;
}

/**
 * 检查客户今天是否需要生成月报
 *
 * v2.5.26：原逻辑 `todayDay === startDay` 过于严苛——只在每月客户创建日当天才生成；
 * 其他日子用户连线到月报池永远看不到月报数据。
 * 修复策略：
 *   1. 优先查 aeo_period_report 表中该用户最近一份 monthly 报告的 period_end
 *   2. 若距今 >= 30 天，就生成新月报（不再要求日号匹配）
 *   3. 若从未生成过月报，回退到原逻辑（按客户创建日 +30 天判断）
 */
export async function shouldGenerateMonthlyReport(userId: string, now: Date = new Date()): Promise<boolean> {
  // v2.5.26：先查最近一份月报
  const lastResult = await query(
    `SELECT period_end FROM aeo_period_report
     WHERE user_id = $1 AND period_type = 'monthly'
     ORDER BY period_end DESC LIMIT 1`,
    [userId]
  );
  if (lastResult.rows.length > 0) {
    const lastEnd = new Date(lastResult.rows[0].period_end);
    const daysSinceLast = Math.floor((now.getTime() - lastEnd.getTime()) / (24 * 60 * 60 * 1000));
    return daysSinceLast >= 30;
  }
  // 从未生成过月报：回退到原逻辑，按客户创建日的日号匹配
  const startDate = await getAeoReportStartDate(userId);
  const daysSinceStart = Math.floor((now.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000));
  if (daysSinceStart < 30) return false;
  const todayDay = now.getDate();
  const startDay = startDate.getDate();
  // 如果起始日在28日之后，取每月最后一天
  if (startDay > 28) {
    const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return todayDay === lastDayOfMonth;
  }
  return todayDay === startDay;
}

/** 检查周期报告是否已存在（防重复） */
export async function checkPeriodReportExists(
  userId: string,
  periodType: string,
  periodStart: Date,
  periodEnd: Date
): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM aeo_period_report
     WHERE user_id = $1 AND period_type = $2
       AND period_start = $3 AND period_end = $4
     LIMIT 1`,
    [userId, periodType, periodStart, periodEnd]
  );
  return result.rows.length > 0;
}

/** 插入时间维度报告 */
export async function insertAeoPeriodReport(data: {
  task_id?: number;
  user_id?: string;
  period_type: string;
  period_start: Date;
  period_end: Date;
  inclusion_summary?: any;
  rank_summary?: any;
  platform_comparison?: any;
  shard_suggestions_summary?: string;
  writing_suggestions?: any;
  suggested_article_count?: number;
  actual_article_count?: number;
  status?: string;
}): Promise<number> {
  const result = await query(
    `INSERT INTO aeo_period_report
      (task_id, user_id, period_type, period_start, period_end,
       inclusion_summary, rank_summary, platform_comparison,
       shard_suggestions_summary, writing_suggestions,
       suggested_article_count, actual_article_count, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      data.task_id || null,
      data.user_id || null,
      data.period_type,
      data.period_start,
      data.period_end,
      data.inclusion_summary ? JSON.stringify(data.inclusion_summary) : null,
      data.rank_summary ? JSON.stringify(data.rank_summary) : null,
      data.platform_comparison ? JSON.stringify(data.platform_comparison) : null,
      data.shard_suggestions_summary || null,
      data.writing_suggestions ? JSON.stringify(data.writing_suggestions) : null,
      data.suggested_article_count || 0,
      data.actual_article_count || 0,
      data.status || 'generated',
    ]
  );
  return result.rows[0].id;
}

/** 更新周期报告的实际创建文章数 */
export async function updatePeriodReportArticleCount(reportId: number, count: number): Promise<void> {
  await query(
    `UPDATE aeo_period_report SET actual_article_count = $1 WHERE id = $2`,
    [count, reportId]
  );
}

/** 查询时间维度报告列表（分页） */
export async function getAeoPeriodReports(
  userId?: string,
  periodType?: string,
  limit: number = 50,
  offset: number = 0,
  // v2.2.25：支持按日期范围查询（用于日报详情弹窗按 report_date 关联查询同日的 daily 周期报告写作建议）
  startDate?: string,
  endDate?: string
): Promise<{ list: AeoPeriodReport[]; total: number }> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (userId) {
    params.push(userId);
    conditions.push(`user_id = $${params.length}`);
  }
  if (periodType) {
    params.push(periodType);
    conditions.push(`period_type = $${params.length}`);
  }
  // v2.2.25：按 period_start/period_end 日期范围过滤
  //   日报关联查询时 startDate = endDate = report_date，查同日的 daily 周期报告
  if (startDate) {
    params.push(startDate);
    conditions.push(`period_start >= $${params.length}`);
  }
  if (endDate) {
    params.push(endDate);
    conditions.push(`period_end <= $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countResult = await query(`SELECT COUNT(*) AS total FROM aeo_period_report ${where}`, params);
  const total = parseInt(countResult.rows[0].total, 10);

  params.push(limit, offset);
  const result = await query(
    `SELECT * FROM aeo_period_report ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { list: result.rows as AeoPeriodReport[], total };
}

/** 获取单个时间维度报告详情 */
export async function getAeoPeriodReportById(id: number): Promise<AeoPeriodReport | null> {
  const result = await query(`SELECT * FROM aeo_period_report WHERE id = $1`, [id]);
  return (result.rows[0] as AeoPeriodReport) || null;
}

/** 获取用户的所有活跃任务（用于周期报告汇总） */
export async function getActiveTasksByUser(userId: string): Promise<any[]> {
  const result = await query(
    `SELECT id, user_id, task_name, keyword_type, create_time
     FROM real_collect_task
     WHERE user_id = $1 AND status = 'active'
     ORDER BY id`,
    [userId]
  );
  return result.rows;
}

/** 获取用户在指定时间范围内的收录统计（用于周期报告） */
export async function getInclusionStatsByTimeRange(
  userId: string,
  startTime: Date,
  endTime: Date
): Promise<any> {
  // 总查询记录数
  const totalResult = await query(
    `SELECT COUNT(*) AS total FROM real_collect_record
     WHERE user_id = $1 AND query_time >= $2 AND query_time <= $3`,
    [userId, startTime, endTime]
  );
  // 品牌命中数
  const brandResult = await query(
    `SELECT COUNT(*) AS brand_matched FROM real_collect_record
     WHERE user_id = $1 AND query_time >= $2 AND query_time <= $3 AND brand_matched = true`,
    [userId, startTime, endTime]
  );
  // 各平台收录分布
  const platformResult = await query(
    `SELECT platform, COUNT(*) AS count,
            SUM(CASE WHEN brand_matched = true THEN 1 ELSE 0 END) AS brand_count
     FROM real_collect_record
     WHERE user_id = $1 AND query_time >= $2 AND query_time <= $3
     GROUP BY platform
     ORDER BY count DESC`,
    [userId, startTime, endTime]
  );

  const total = parseInt(totalResult.rows[0]?.total || '0', 10);
  const brandMatched = parseInt(brandResult.rows[0]?.brand_matched || '0', 10);
  return {
    total,
    brand_matched: brandMatched,
    inclusion_rate: total > 0 ? Math.round((brandMatched / total) * 10000) / 100 : 0,
    platform_breakdown: platformResult.rows,
  };
}

/**
 * v2.0.1: AEO 数据大屏聚合查询
 *
 * 一次查询返回大屏所需的所有数据，从 real_collect_record + aeo_shard_report + aeo_period_report 聚合
 * 不调用 AI，纯 SQL 聚合，响应 < 500ms
 *
 * @param userId 客户 ID（users.id 转字符串）
 * @param days 时间范围天数（默认 30 天）
 */
export async function getAeoDashboardData(userId: string, days: number = 30, includeBrand: boolean = true): Promise<any> {
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - days * 24 * 60 * 60 * 1000);
  // 上一周期（用于环比）
  const prevStartTime = new Date(startTime.getTime() - days * 24 * 60 * 60 * 1000);

  // v2.0.6：品牌词任务数据过滤
  // includeBrand=false 时，KPI/可见度/趋势/平台分布/热力图只统计蒸馏词任务(keyword_type=0)的数据
  // 情感分析维度始终用所有数据（蒸馏词+品牌词合并），保证样本量
  const recordFilter = includeBrand ? '' : ' AND rcr.task_id IN (SELECT id FROM real_collect_task WHERE user_id = $1 AND keyword_type = 0)';
  const shardFilter = includeBrand ? '' : ' AND asr.task_id IN (SELECT id FROM real_collect_task WHERE user_id = $1 AND keyword_type = 0)';

  // ---- 1. KPI：总记录数、品牌命中、关键词覆盖（当前周期） ----
  const kpiResult = await query(
    `SELECT
       COUNT(*) AS total_records,
       SUM(CASE WHEN rcr.brand_matched = true THEN 1 ELSE 0 END) AS brand_matched,
       COUNT(DISTINCT rcr.keyword) AS keywords_covered
     FROM real_collect_record rcr
     WHERE rcr.user_id = $1 AND rcr.query_time >= $2 AND rcr.query_time <= $3${recordFilter}`,
    [userId, startTime, endTime]
  );

  // ---- 2. KPI：上一周期（环比） ----
  const prevKpiResult = await query(
    `SELECT
       COUNT(*) AS total_records,
       SUM(CASE WHEN rcr.brand_matched = true THEN 1 ELSE 0 END) AS brand_matched,
       COUNT(DISTINCT rcr.keyword) AS keywords_covered
     FROM real_collect_record rcr
     WHERE rcr.user_id = $1 AND rcr.query_time >= $2 AND rcr.query_time < $3${recordFilter}`,
    [userId, prevStartTime, startTime]
  );

  // ---- 3. KPI：分片报告聚合（可见度、提及数 — 受开关控制） ----
  const shardKpi = await query(
    `SELECT
       COALESCE(AVG(asr.visibility_score), 0) AS avg_visibility,
       COALESCE(SUM(asr.brand_matched_count), 0) AS total_mentions
     FROM aeo_shard_report asr
     WHERE asr.user_id = $1 AND asr.created_at >= $2${shardFilter}`,
    [userId, startTime]
  );

  // ---- 3b. 情感分析（始终用合并数据，不受开关控制） ----
  const sentimentKpi = await query(
    `SELECT
       COALESCE(AVG(positive_ratio), 0) AS avg_positive,
       COALESCE(AVG(negative_ratio), 0) AS avg_negative,
       COALESCE(AVG(neutral_ratio), 0) AS avg_neutral
     FROM aeo_shard_report
     WHERE user_id = $1 AND created_at >= $2`,
    [userId, startTime]
  );

  // ---- 4. 上一周期分片报告（环比 — 受开关控制） ----
  const prevShardKpi = await query(
    `SELECT
       COALESCE(AVG(asr.visibility_score), 0) AS avg_visibility,
       COALESCE(SUM(asr.brand_matched_count), 0) AS total_mentions
     FROM aeo_shard_report asr
     WHERE asr.user_id = $1 AND asr.created_at >= $2 AND asr.created_at < $3${shardFilter}`,
    [userId, prevStartTime, startTime]
  );

  // ---- 4b. 上一周期情感（环比 — 始终合并） ----
  const prevSentimentKpi = await query(
    `SELECT
       COALESCE(AVG(negative_ratio), 0) AS avg_negative
     FROM aeo_shard_report
     WHERE user_id = $1 AND created_at >= $2 AND created_at < $3`,
    [userId, prevStartTime, startTime]
  );

  // ---- 5. 当前轮次 ----
  const roundResult = await query(
    `SELECT MAX(round_no) AS current_round
     FROM real_collect_task
     WHERE user_id = $1 AND status = 'active'`,
    [userId]
  );

  // ---- 6. 关键词总数 ----
  const keywordTotal = await query(
    `SELECT COUNT(*) AS total FROM zlgjc WHERE userid = $1`,
    [userId]
  );

  // ---- 7. 趋势：分片级收录率 + 可见度序列（受开关控制） ----
  const shardTrend = await query(
    `SELECT
       asr.shard_end_time,
       asr.record_count,
       asr.brand_matched_count,
       asr.visibility_score,
       asr.round_no
     FROM aeo_shard_report asr
     WHERE asr.user_id = $1 AND asr.created_at >= $2 AND asr.shard_end_time IS NOT NULL${shardFilter}
     ORDER BY asr.shard_end_time ASC`,
    [userId, startTime]
  );

  // ---- 7b. 情感趋势序列（始终用合并数据，不受开关控制） ----
  const sentimentTrend = await query(
    `SELECT
       shard_end_time,
       positive_ratio,
       neutral_ratio,
       negative_ratio
     FROM aeo_shard_report
     WHERE user_id = $1 AND created_at >= $2 AND shard_end_time IS NOT NULL
     ORDER BY shard_end_time ASC`,
    [userId, startTime]
  );

  // ---- 8. 趋势：周期级收录率序列 ----
  const periodTrend = await query(
    `SELECT
       period_type,
       period_start,
       period_end,
       inclusion_summary,
       rank_summary
     FROM aeo_period_report
     WHERE user_id = $1 AND period_end >= $2
     ORDER BY period_end ASC`,
    [userId, startTime.toISOString().slice(0, 10)]
  );

  // ---- 9. 平台分布（受开关控制） ----
  const platformDist = await query(
    `SELECT rcr.platform,
       COUNT(*) AS total,
       SUM(CASE WHEN rcr.brand_matched = true THEN 1 ELSE 0 END) AS matched
     FROM real_collect_record rcr
     WHERE rcr.user_id = $1 AND rcr.query_time >= $2 AND rcr.query_time <= $3${recordFilter}
     GROUP BY rcr.platform
     ORDER BY total DESC`,
    [userId, startTime, endTime]
  );

  // ---- 10. 品牌提及热力图（受开关控制，最近 50 条分片报告） ----
  const brandMentions = await query(
    `SELECT asr.brand_mentions
     FROM aeo_shard_report asr
     WHERE asr.user_id = $1 AND asr.created_at >= $2 AND asr.brand_mentions IS NOT NULL${shardFilter}
     ORDER BY asr.created_at DESC
     LIMIT 50`,
    [userId, startTime]
  );

  // ---- 11. 写作建议池（最近 5 条周期报告） ----
  const writingSuggestions = await query(
    `SELECT writing_suggestions, period_type, period_end
     FROM aeo_period_report
     WHERE user_id = $1 AND writing_suggestions IS NOT NULL
     ORDER BY period_end DESC
     LIMIT 5`,
    [userId]
  );

  // ---- 聚合结果 ----
  const totalRecords = parseInt(kpiResult.rows[0]?.total_records || '0', 10);
  const brandMatched = parseInt(kpiResult.rows[0]?.brand_matched || '0', 10);
  const keywordsCovered = parseInt(kpiResult.rows[0]?.keywords_covered || '0', 10);
  const keywordTotalCount = parseInt(keywordTotal.rows[0]?.total || '0', 10);

  const prevTotalRecords = parseInt(prevKpiResult.rows[0]?.total_records || '0', 10);
  const prevBrandMatched = parseInt(prevKpiResult.rows[0]?.brand_matched || '0', 10);
  const prevKeywordsCovered = parseInt(prevKpiResult.rows[0]?.keywords_covered || '0', 10);

  const avgVisibility = parseFloat(shardKpi.rows[0]?.avg_visibility || '0');
  const totalMentions = parseInt(shardKpi.rows[0]?.total_mentions || '0', 10);

  // 情感数据始终用合并数据（不受开关控制）
  const avgPositive = parseFloat(sentimentKpi.rows[0]?.avg_positive || '0');
  const avgNegative = parseFloat(sentimentKpi.rows[0]?.avg_negative || '0');
  const avgNeutral = parseFloat(sentimentKpi.rows[0]?.avg_neutral || '0');

  const prevAvgVisibility = parseFloat(prevShardKpi.rows[0]?.avg_visibility || '0');
  const prevTotalMentions = parseInt(prevShardKpi.rows[0]?.total_mentions || '0', 10);
  const prevAvgNegative = parseFloat(prevSentimentKpi.rows[0]?.avg_negative || '0');

  const inclusionRate = totalRecords > 0 ? Math.round((brandMatched / totalRecords) * 10000) / 100 : 0;
  const prevInclusionRate = prevTotalRecords > 0 ? Math.round((prevBrandMatched / prevTotalRecords) * 10000) / 100 : 0;
  const keywordCoverage = keywordTotalCount > 0 ? Math.round((keywordsCovered / keywordTotalCount) * 10000) / 100 : 0;
  const prevKeywordCoverage = keywordTotalCount > 0 ? Math.round((prevKeywordsCovered / keywordTotalCount) * 10000) / 100 : 0;

  // 计算环比 delta
  const delta = (curr: number, prev: number) => prev === 0 ? 0 : Math.round((curr - prev) * 100) / 100;

  // 构建分片级趋势序列
  const inclusionRateSeries: Array<{ time: any; value: number; granularity: string; round_no: any }> = shardTrend.rows.map((r: any) => ({
    time: r.shard_end_time,
    value: r.record_count > 0 ? Math.round((r.brand_matched_count / r.record_count) * 10000) / 100 : 0,
    granularity: 'shard',
    round_no: r.round_no,
  }));

  // 追加周期级点
  for (const p of periodTrend.rows) {
    const inclusionSummary = typeof p.inclusion_summary === 'string' ? JSON.parse(p.inclusion_summary) : p.inclusion_summary;
    if (inclusionSummary?.inclusion_rate !== undefined) {
      inclusionRateSeries.push({
        time: p.period_end,
        value: parseFloat(inclusionSummary.inclusion_rate),
        granularity: p.period_type,
        round_no: null,
      });
    }
  }

  // 可见度趋势序列
  const visibilitySeries = shardTrend.rows.map((r: any) => ({
    time: r.shard_end_time,
    value: parseFloat(r.visibility_score || '0'),
    round_no: r.round_no,
  }));

  // 情感趋势序列（始终用合并数据，不受开关控制）
  const sentimentSeries = sentimentTrend.rows.map((r: any) => ({
    time: r.shard_end_time,
    positive: parseFloat(r.positive_ratio || '0'),
    neutral: parseFloat(r.neutral_ratio || '0'),
    negative: parseFloat(r.negative_ratio || '0'),
  }));

  // 平台分布
  const platformRecords = platformDist.rows.map((r: any) => ({
    platform: r.platform,
    total: parseInt(r.total, 10),
    matched: parseInt(r.matched, 10),
  }));

  // 品牌提及热力图数据
  const heatmapData: Array<{ keyword: string; platform: string; count: number }> = [];
  const heatmapMap = new Map<string, number>();
  for (const row of brandMentions.rows) {
    const mentions = typeof row.brand_mentions === 'string' ? JSON.parse(row.brand_mentions) : row.brand_mentions;
    if (!Array.isArray(mentions)) continue;
    for (const m of mentions) {
      const kw = m.keyword || m.keyword_text || '';
      const plat = m.platform || '';
      if (!kw || !plat) continue;
      const key = `${kw}|||${plat}`;
      heatmapMap.set(key, (heatmapMap.get(key) || 0) + 1);
    }
  }
  for (const [key, count] of heatmapMap) {
    const [keyword, platform] = key.split('|||');
    heatmapData.push({ keyword, platform, count });
  }

  // 写作建议池
  const suggestionsPool: any[] = [];
  for (const row of writingSuggestions.rows) {
    const suggestions = typeof row.writing_suggestions === 'string' ? JSON.parse(row.writing_suggestions) : row.writing_suggestions;
    if (!Array.isArray(suggestions)) continue;
    for (const s of suggestions) {
      suggestionsPool.push({
        topic: s.topic || s.title || '',
        priority: s.priority || 'medium',
        platforms: s.platforms || [],
        reason: s.reason || s.direction || '',
        period_type: row.period_type,
        period_end: row.period_end,
      });
    }
  }

  return {
    kpi: {
      inclusion_rate: inclusionRate,
      inclusion_rate_delta: delta(inclusionRate, prevInclusionRate),
      avg_visibility: Math.round(avgVisibility * 100) / 100,
      avg_visibility_delta: delta(avgVisibility, prevAvgVisibility),
      brand_mentions: totalMentions,
      brand_mentions_delta: delta(totalMentions, prevTotalMentions),
      negative_ratio: Math.round(avgNegative * 100) / 100,
      negative_ratio_delta: delta(avgNegative, prevAvgNegative),
      keyword_coverage: keywordCoverage,
      keyword_coverage_delta: delta(keywordCoverage, prevKeywordCoverage),
      current_round: parseInt(roundResult.rows[0]?.current_round || '0', 10),
      total_records: totalRecords,
      total_keywords: keywordTotalCount,
    },
    trends: {
      inclusion_rate: inclusionRateSeries,
      visibility: visibilitySeries,
      sentiment: sentimentSeries,
    },
    distributions: {
      platform_records: platformRecords,
      sentiment_pie: {
        positive: Math.round(avgPositive * 100) / 100,
        neutral: Math.round(avgNeutral * 100) / 100,
        negative: Math.round(avgNegative * 100) / 100,
      },
    },
    deep_analysis: {
      brand_heatmap: heatmapData.slice(0, 200),
      writing_suggestions: suggestionsPool.slice(0, 50),
    },
    last_updated: new Date().toISOString(),
  };
}

/**
 * 检查指定日期是否已为该客户生成 AEO 日报
 *
 * v2.2.4：原按 task_id + report_date 检查，但 scheduler 用 getActiveTasksForAeo() 取第一个
 *   task 作占位 taskId，不同次调用占位 taskId 可能不同（任务激活/暂停顺序变化），
 *   导致同一日期被不同 taskId 反复生成日报（日志里"AEO 报告已生成 (2026-07-15)"刷屏），
 *   而真正应该生成的 7-16 日报反而漏掉。
 * 现改为按 user_id + report_date 检查（日报本就按客户维度生成，与 taskId 无关）
 */
export async function checkAeoReportExists(userId: string, reportDate: string): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM aeo_report WHERE user_id = $1 AND report_date = $2 LIMIT 1`,
    [userId, reportDate]
  );
  return result.rows.length > 0;
}

// ============ 内容中枢：AI模型配置 ============

/**
 * v2.5.37：判断 userId 对应用户是否为代理账号
 *
 * 代理（role='agent' 且 level≠'1'）的 AI 模型配置严格隔离：
 *   - 代理只看/用自己的配置（user_id = $1），不 fallback 到 user_id IS NULL 的平台共享配置
 *   - 管理员（level='1'）可看/用自己 + 平台共享配置
 *
 * 这样代理无法看到/使用管理员在共享配置里填入的 api_key，实现真正的数据独立。
 * 与 content.ts 的 isAgent 判断保持一致（level≠'1' 且 role='agent'）。
 */
export async function isUserAgent(userId: number): Promise<boolean> {
  if (!userId || userId <= 0) return false;
  try {
    const result = await query(
      `SELECT role, level FROM users WHERE id = $1`,
      [userId]
    );
    const row = result.rows[0];
    if (!row) return false;
    return String(row.level ?? '') !== '1' && String(row.role ?? '') === 'agent';
  } catch {
    return false;
  }
}

export async function getAiModelConfigs(userId: number): Promise<any[]> {
  // v2.5.37：严格按 user_id 隔离，代理不看平台共享配置
  //   - 代理：只看自己的配置（user_id = $1），完全数据独立
  //   - 管理员：看自己的配置 + 平台共享配置（user_id IS NULL）
  //   - userId=0（异常）：只看共享配置，避免泄露其他用户的 KEY
  //
  // 排序优先级（DESC/ASC 配合 DISTINCT ON 取每组第一条）：
  //   1. (user_id = $1) DESC — 当前用户的配置最优先
  //   2. (api_key_encrypted IS NOT NULL) DESC — 有 api_key 的优于无 KEY 的
  //   3. update_time DESC, id DESC — 最新的优先
  const agent = await isUserAgent(userId);
  const sharedCondition = agent ? '' : 'OR user_id IS NULL';
  const result = await query(
    `SELECT DISTINCT ON (platform)
            id, user_id, platform, model_name, base_url, max_tokens, temperature,
            is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, use_for_pet, web_search,
            daily_quota, used_today, quota_reset_at,
            api_key_encrypted,
            CASE WHEN api_key_encrypted IS NOT NULL AND api_key_encrypted != '' THEN '已配置' ELSE NULL END AS api_key_masked,
            create_time, update_time
     FROM ai_model_config
     WHERE user_id = $1 ${sharedCondition}
     ORDER BY platform,
              (user_id = $1) DESC,
              (api_key_encrypted IS NOT NULL) DESC,
              update_time DESC, id DESC`,
    [userId]
  );
  return result.rows;
}

export async function getAiModelConfigById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/**
 * 获取用户的默认 AI 模型配置（用于写作任务自动选模型）
 * 优先级：
 *   1. 用户私有配置中 is_active=true 的最新一条
 *   2. 平台共享配置（user_id IS NULL）中 is_active=true 的最新一条（代理跳过此步）
 */
export async function getDefaultModelConfig(userId: number): Promise<any | null> {
  // v1.8.2：按 use_for_writing=true 过滤（之前错误用 is_active，导致发布模型被写作任务取走）
  // is_active 现在仅表示配置启用，不再承载"用于写作"语义
  // 先查用户私有配置（必须已配置 api_key，避免返回空 KEY 的记录导致后续调用失败）
  let result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id = $1 AND is_active = true AND use_for_writing = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time DESC LIMIT 1`,
    [userId]
  );
  if (result.rows[0]) return result.rows[0];
  // v2.5.37：代理严格数据独立，不 fallback 到平台共享配置
  const agent = await isUserAgent(userId);
  if (agent) return null;
  // 降级：平台共享配置
  result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id IS NULL AND is_active = true AND use_for_writing = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time DESC LIMIT 1`
  );
  return result.rows[0] || null;
}

/**
 * v1.8.2：获取用于发布的默认模型（按 use_for_publish=true 过滤）
 * 发布流程（桌面端 publishWorker 的 aiActionExecutor 截图识别）调用
 * 优先取 use_for_publish=true 的模型，找不到则降级取 getDefaultModelConfig（写作模型兜底）
 */
export async function getPublishModelConfig(userId: number): Promise<any | null> {
  let result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id = $1 AND is_active = true AND use_for_publish = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time DESC LIMIT 1`,
    [userId]
  );
  if (result.rows[0]) return result.rows[0];
  // v2.5.37：代理严格数据独立，不 fallback 到平台共享配置
  const agent = await isUserAgent(userId);
  if (agent) {
    // 代理无发布模型时，只用自己名下的写作模型兜底（getDefaultModelConfig 内部也会跳过共享配置）
    return getDefaultModelConfig(userId);
  }
  // 降级1：平台共享配置中 use_for_publish=true 的
  result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id IS NULL AND is_active = true AND use_for_publish = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time DESC LIMIT 1`
  );
  if (result.rows[0]) return result.rows[0];
  // 降级2：没有专门的发布模型时，用写作模型兜底（避免发布流程无模型可用）
  return getDefaultModelConfig(userId);
}

/**
 * v2.0.5：获取用于 AEO 分析的模型配置
 * 优先级：
 *   1. 用户私有配置中 use_for_aeo=true 的（必须有 api_key）
 *   2. 平台共享配置中 use_for_aeo=true 的（代理跳过此步）
 *   3. 降级取 getDefaultModelConfig（写作模型兜底）
 *   4. 都没有返回 null（调用方走 fallbackAnalysis 纯代码分析）
 */
export async function getAeoModelConfig(userId: string): Promise<any | null> {
  // 1. 用户私有配置
  let result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id = $1 AND is_active = true AND use_for_aeo = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time ASC LIMIT 1`,
    [userId]
  );
  if (result.rows[0]) return result.rows[0];
  const userIdNum = parseInt(userId);
  // v2.5.37：代理严格数据独立，不 fallback 到平台共享配置
  const agent = await isUserAgent(userIdNum);
  if (agent) {
    // 代理无 AEO 模型时，只用自己名下的写作模型兜底（getDefaultModelConfig 内部也会跳过共享配置）
    if (!isNaN(userIdNum)) {
      return getDefaultModelConfig(userIdNum);
    }
    return null;
  }
  // 2. 平台共享配置
  result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            use_for_collect, use_for_embedding, web_search,
            daily_quota, used_today, quota_reset_at
     FROM ai_model_config
     WHERE user_id IS NULL AND is_active = true AND use_for_aeo = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY create_time ASC LIMIT 1`
  );
  if (result.rows[0]) return result.rows[0];
  // 3. 降级：写作模型兜底
  if (!isNaN(userIdNum)) {
    return getDefaultModelConfig(userIdNum);
  }
  return null;
}

/**
 * v3.2：获取精灵底座模型配置
 * 精灵是软件附带的助手服务，成本由管理端承担：
 *   - 管理端开启 use_for_pet=true 的模型作为精灵底座
 *   - 代理端调用 /pet/chat 时云端用此模型转发（代理不感知 API Key）
 *   - 多个平台开启时取第一个（按 id 排序）
 *   - 找不到 use_for_pet 时降级取平台共享配置中的写作模型兜底
 *
 * @param userId 当前调用者 user_id（仅用于判断是否代理，不参与配置筛选）
 */
export async function getPetModelConfig(userId: number): Promise<any | null> {
  // v3.2.3：改读独立的 pet_model_config 表（全局单行，id=1）
  // 不再复用 ai_model_config，避免改精灵配置影响写作/AEO/发布
  let result = await query(
    `SELECT id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active
     FROM pet_model_config
     WHERE is_active = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY id ASC LIMIT 1`
  );
  if (result.rows[0]) return result.rows[0];

  // 降级：pet_model_config 未配置时，回退到 ai_model_config 中 use_for_pet=true 的旧配置
  // 兼容老用户已开启 use_for_pet 开关的场景，平滑迁移
  result = await query(
    `SELECT id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active
     FROM ai_model_config
     WHERE use_for_pet = true
       AND is_active = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY id ASC LIMIT 1`
  );
  return result.rows[0] || null;
}

/**
 * v3.2.3：管理端读取精灵底座配置（不返回 api_key 明文，仅返回 masked）
 * 用于 PetModelConfig 页面回显表单
 */
export async function getPetModelConfigForAdmin(): Promise<any | null> {
  const result = await query(
    `SELECT id, platform, model_name, base_url, max_tokens, temperature, is_active,
            CASE WHEN api_key_encrypted IS NOT NULL AND api_key_encrypted != '' THEN true ELSE false END AS has_api_key,
            create_time, update_time
     FROM pet_model_config
     ORDER BY id ASC LIMIT 1`
  );
  return result.rows[0] || null;
}

/**
 * v3.2.3：管理端保存精灵底座配置（upsert）
 * - api_key 为空字符串或 undefined 时不更新（保留原密文）
 * - api_key 为非空字符串时加密后覆盖
 */
export async function upsertPetModelConfig(data: {
  platform: string;
  model_name: string;
  api_key?: string;
  base_url?: string;
  max_tokens?: number;
  temperature?: number;
  is_active?: boolean;
}): Promise<number> {
  const existing = await query(`SELECT id FROM pet_model_config ORDER BY id ASC LIMIT 1`);
  const existingId = existing.rows[0]?.id;

  // api_key 处理：空值不更新，非空值加密
  let apiKeyEncrypted: string | null = null;
  let updateApiKey = false;
  if (data.api_key !== undefined && data.api_key !== null && data.api_key.trim() !== '') {
    apiKeyEncrypted = encrypt(data.api_key.trim());
    updateApiKey = true;
  }

  if (existingId) {
    // 更新
    if (updateApiKey) {
      await query(
        `UPDATE pet_model_config
         SET platform = $1, model_name = $2, api_key_encrypted = $3, base_url = $4,
             max_tokens = $5, temperature = $6, is_active = $7, update_time = NOW()
         WHERE id = $8`,
        [
          data.platform,
          data.model_name,
          apiKeyEncrypted,
          data.base_url || null,
          data.max_tokens ?? null,
          data.temperature ?? null,
          data.is_active ?? true,
          existingId,
        ]
      );
    } else {
      // 不更新 api_key
      await query(
        `UPDATE pet_model_config
         SET platform = $1, model_name = $2, base_url = $3,
             max_tokens = $4, temperature = $5, is_active = $6, update_time = NOW()
         WHERE id = $7`,
        [
          data.platform,
          data.model_name,
          data.base_url || null,
          data.max_tokens ?? null,
          data.temperature ?? null,
          data.is_active ?? true,
          existingId,
        ]
      );
    }
    return existingId;
  }

  // 新增
  if (!updateApiKey) {
    throw new Error('首次配置必须填写 API-KEY');
  }
  const insertResult = await query(
    `INSERT INTO pet_model_config (platform, model_name, api_key_encrypted, base_url, max_tokens, temperature, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      data.platform,
      data.model_name,
      apiKeyEncrypted,
      data.base_url || null,
      data.max_tokens ?? null,
      data.temperature ?? null,
      data.is_active ?? true,
    ]
  );
  return insertResult.rows[0].id;
}

// ============ v3.2.4：精灵知识库 CRUD ============

export async function listPetKnowledge(includeInactive = false): Promise<any[]> {
  const where = includeInactive ? '' : 'WHERE is_active = true';
  const result = await query(
    `SELECT id, title, content, category, sort_order, is_active, create_time, update_time
     FROM pet_knowledge
     ${where}
     ORDER BY sort_order ASC, id ASC`
  );
  return result.rows;
}

export async function getPetKnowledgeById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT id, title, content, category, sort_order, is_active, create_time, update_time
     FROM pet_knowledge WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

export async function createPetKnowledge(data: {
  title: string;
  content: string;
  category?: string;
  sort_order?: number;
  is_active?: boolean;
}): Promise<number> {
  const result = await query(
    `INSERT INTO pet_knowledge (title, content, category, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [data.title, data.content, data.category || 'general', data.sort_order ?? 0, data.is_active ?? true]
  );
  return result.rows[0].id;
}

export async function updatePetKnowledge(id: number, data: {
  title?: string;
  content?: string;
  category?: string;
  sort_order?: number;
  is_active?: boolean;
}): Promise<boolean> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (data.title !== undefined) { fields.push(`title = $${idx++}`); values.push(data.title); }
  if (data.content !== undefined) { fields.push(`content = $${idx++}`); values.push(data.content); }
  if (data.category !== undefined) { fields.push(`category = $${idx++}`); values.push(data.category); }
  if (data.sort_order !== undefined) { fields.push(`sort_order = $${idx++}`); values.push(data.sort_order); }
  if (data.is_active !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.is_active); }
  if (fields.length === 0) return false;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE pet_knowledge SET ${fields.join(', ')} WHERE id = $${idx}`, values);
  return true;
}

export async function deletePetKnowledge(id: number): Promise<boolean> {
  const result = await query(`DELETE FROM pet_knowledge WHERE id = $1`, [id]);
  return (result.rowCount ?? 0) > 0;
}

/** 获取所有活跃知识条目（用于 /pet/chat 注入 systemPrompt） */
export async function getActivePetKnowledgeForPrompt(): Promise<string> {
  const result = await query(
    `SELECT title, content FROM pet_knowledge
     WHERE is_active = true
     ORDER BY sort_order ASC, id ASC`
  );
  if (result.rows.length === 0) return '';
  return result.rows.map((r: any) => `## ${r.title}\n${r.content}`).join('\n\n');
}

// ============ v3.2.4：精灵对话记忆 CRUD ============

export async function savePetMemory(data: {
  user_id: number;
  session_id: string;
  role: string;
  content: string;
  metadata?: any;
}): Promise<number> {
  const result = await query(
    `INSERT INTO pet_memory (user_id, session_id, role, content, metadata)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [data.user_id, data.session_id, data.role, data.content, data.metadata ? JSON.stringify(data.metadata) : null]
  );
  return result.rows[0].id;
}

export async function getPetMemoryBySession(
  userId: number,
  sessionId: string,
  limit = 50
): Promise<any[]> {
  const result = await query(
    `SELECT id, role, content, metadata, create_time
     FROM pet_memory
     WHERE user_id = $1 AND session_id = $2
     ORDER BY create_time ASC
     LIMIT $3`,
    [userId, sessionId, limit]
  );
  return result.rows;
}

export async function listPetMemorySessions(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT session_id,
            MIN(content) AS first_content,
            MAX(create_time) AS last_time,
            COUNT(*)::int AS message_count
     FROM pet_memory
     WHERE user_id = $1
     GROUP BY session_id
     ORDER BY MAX(create_time) DESC
     LIMIT 50`,
    [userId]
  );
  return result.rows;
}

export async function deletePetMemorySession(userId: number, sessionId: string): Promise<number> {
  const result = await query(
    `DELETE FROM pet_memory WHERE user_id = $1 AND session_id = $2`,
    [userId, sessionId]
  );
  return result.rowCount ?? 0;
}

export async function deleteAllPetMemory(userId: number): Promise<number> {
  const result = await query(`DELETE FROM pet_memory WHERE user_id = $1`, [userId]);
  return result.rowCount ?? 0;
}

export async function countPetMemoryBySession(userId: number, sessionId: string): Promise<number> {
  const result = await query(
    `SELECT COUNT(*)::int AS cnt FROM pet_memory WHERE user_id = $1 AND session_id = $2`,
    [userId, sessionId]
  );
  return result.rows[0]?.cnt ?? 0;
}

// ============ v3.2.4：长期记忆摘要 CRUD ============

export async function getPetMemorySummary(userId: number, summaryType: string): Promise<any | null> {
  const result = await query(
    `SELECT id, summary_type, content, metadata, update_time
     FROM pet_memory_summary
     WHERE user_id = $1 AND summary_type = $2`,
    [userId, summaryType]
  );
  return result.rows[0] || null;
}

export async function upsertPetMemorySummary(
  userId: number,
  summaryType: string,
  content: string,
  metadata?: any
): Promise<void> {
  await query(
    `INSERT INTO pet_memory_summary (user_id, summary_type, content, metadata, update_time)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id, summary_type)
     DO UPDATE SET content = EXCLUDED.content, metadata = EXCLUDED.metadata, update_time = NOW()`,
    [userId, summaryType, content, metadata ? JSON.stringify(metadata) : null]
  );
}

export async function getAllPetMemorySummaries(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT summary_type, content, metadata, update_time
     FROM pet_memory_summary
     WHERE user_id = $1
     ORDER BY summary_type ASC`,
    [userId]
  );
  return result.rows;
}

/**
 * v3.2：获取精灵底座模型配置（含解密 API Key）
 * 精灵底座配置由管理端统一承担，不依赖 user_id 判断
 */
export async function getPetModelConfigWithKey(userId: number): Promise<any | null> {
  const config = await getPetModelConfig(userId);
  if (!config) return null;
  // 无条件解密 API Key（v1.8 spec：AI模型配置的 API-KEY 需无条件解密返回明文）
  let apiKey = '';
  try {
    apiKey = decrypt(config.api_key_encrypted);
  } catch (e: any) {
    console.error('[PetModel] API-KEY 解密失败:', e.message);
    return null;
  }
  return {
    ...config,
    api_key: apiKey,
  };
}

export async function getActiveModelConfig(userId: number, platform: string): Promise<any | null> {
  // v2.5.37：代理严格数据独立，不 fallback 到共享配置
  const agent = await isUserAgent(userId);
  const sharedCondition = agent ? '' : 'OR user_id IS NULL';
  const result = await query(
    `SELECT id, user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, daily_quota, used_today, quota_reset_at, web_search
     FROM ai_model_config
     WHERE platform = $1 AND is_active = true
       AND (user_id = $2 ${sharedCondition})
     ORDER BY user_id NULLS LAST
     LIMIT 1`,
    [platform, userId]
  );
  return result.rows[0] || null;
}

export async function createAiModelConfig(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO ai_model_config (user_id, platform, model_name, api_key_encrypted, base_url,
            max_tokens, temperature, is_active, use_for_writing, use_for_publish, use_for_aeo,
            daily_quota, use_for_collect, use_for_embedding, use_for_pet, web_search)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     RETURNING id`,
    [data.user_id, data.platform, data.model_name, data.api_key_encrypted, data.base_url,
     data.max_tokens || 4096, data.temperature ?? 0.7, data.is_active ?? true,
     data.use_for_writing ?? true, data.use_for_publish ?? false, data.use_for_aeo ?? false,
     data.daily_quota, data.use_for_collect ?? false, data.use_for_embedding ?? false,
     data.use_for_pet ?? false, data.web_search ?? false]
  );
  return result.rows[0].id;
}

export async function updateAiModelConfig(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (data.model_name !== undefined) { fields.push(`model_name = $${idx++}`); values.push(data.model_name); }
  if (data.api_key_encrypted !== undefined) { fields.push(`api_key_encrypted = $${idx++}`); values.push(data.api_key_encrypted); }
  if (data.base_url !== undefined) { fields.push(`base_url = $${idx++}`); values.push(data.base_url); }
  if (data.max_tokens !== undefined) { fields.push(`max_tokens = $${idx++}`); values.push(data.max_tokens); }
  if (data.temperature !== undefined) { fields.push(`temperature = $${idx++}`); values.push(data.temperature); }
  if (data.is_active !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.is_active); }
  if (data.use_for_writing !== undefined) { fields.push(`use_for_writing = $${idx++}`); values.push(data.use_for_writing); }
  if (data.use_for_publish !== undefined) { fields.push(`use_for_publish = $${idx++}`); values.push(data.use_for_publish); }
  if (data.use_for_aeo !== undefined) { fields.push(`use_for_aeo = $${idx++}`); values.push(data.use_for_aeo); }
  if (data.use_for_pet !== undefined) { fields.push(`use_for_pet = $${idx++}`); values.push(data.use_for_pet); }
  if (data.daily_quota !== undefined) { fields.push(`daily_quota = $${idx++}`); values.push(data.daily_quota); }
  if (data.use_for_collect !== undefined) { fields.push(`use_for_collect = $${idx++}`); values.push(data.use_for_collect); }
  if (data.web_search !== undefined) { fields.push(`web_search = $${idx++}`); values.push(data.web_search); }
  if (fields.length === 0) return;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE ai_model_config SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

export async function deleteAiModelConfig(id: number): Promise<void> {
  await query('DELETE FROM ai_model_config WHERE id = $1', [id]);
}

/**
 * 巡检平台名 → ai_model_config.platform 映射
 * 巡检 Worker 用的平台名（如 'DeepSeek'、'豆包'）与 ai_model_config 表的 platform 字段（如 'deepseek'、'doubao'）不一致
 */
const COLLECT_PLATFORM_TO_MODEL_PLATFORM: Record<string, string> = {
  'DeepSeek': 'deepseek',
  '豆包': 'doubao',
  '腾讯元宝': 'hunyuan',
  '通义千问': 'qianwen',
  '文心一言': 'wenxin',
  'Kimi': 'kimi',
  '智谱AI': 'zhipu',
  // 纳米（360）暂无官方 API，走爬虫兜底
};

/**
 * 获取巡检用的 API 配置（v1.4：Worker 用 API 替代爬虫）
 *
 * 查询条件：
 *   - platform 映射后 = ai_model_config.platform
 *   - use_for_collect = TRUE（用户在「AI模型配置」勾选了"用于巡检"开关）
 *   - api_key_encrypted 非空（必须配置了 API KEY）
 *   - 优先用户私有配置，其次共享配置
 *
 * 注意：is_active（用于写作）与 use_for_collect（用于巡检）是两个独立的开关，
 *       巡检只需要 use_for_collect = TRUE，不要求 is_active = TRUE。
 *       用户可以只开启巡检而不开启写作，反之亦然。
 *
 * 返回解密后的 api_key + base_url + model_name
 */
export async function getApiConfigForCollect(collectPlatform: string): Promise<{
  baseUrl: string;
  apiKey: string;
  modelName: string;
  webSearch: boolean;
} | null> {
  const modelPlatform = COLLECT_PLATFORM_TO_MODEL_PLATFORM[collectPlatform];
  if (!modelPlatform) {
    // 该巡检平台没有对应的 API 模型（如纳米/360），返回 null 让 Worker 走爬虫
    return null;
  }

  // ⚠️ v1.4.4 修复：用户反馈"关闭用于巡检后仍调 API"
  //   根因：数据库中存在同一 platform 的多条历史记录，旧的 use_for_collect=TRUE 记录
  //   可能被选中（即使最新记录已改为 FALSE）。
  //   修复：用 DISTINCT ON (platform) + ORDER BY update_time DESC 确保取最新一条记录，
  //   再判断该记录的 use_for_collect 是否为 TRUE。
  //
  //   旧 SQL 直接 WHERE use_for_collect = TRUE 会命中所有历史 TRUE 记录，
  //   新 SQL 先取最新一条，再在应用层判断 use_for_collect。
  const result = await query(
    `SELECT id, user_id, model_name, api_key_encrypted, base_url, max_tokens, temperature, web_search, use_for_collect, update_time
     FROM ai_model_config
     WHERE platform = $1
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY update_time DESC, id DESC
     LIMIT 1`,
    [modelPlatform]
  );
  if (result.rows.length === 0) {
    console.log(`[getApiConfigForCollect] ${collectPlatform} -> ${modelPlatform}: 无配置（走爬虫）`);
    return null;
  }

  const row = result.rows[0];
  console.log(`[getApiConfigForCollect] ${collectPlatform} -> ${modelPlatform}: 选中记录 id=${row.id} use_for_collect=${row.use_for_collect} update_time=${row.update_time}`);

  // v1.4.4：取最新记录后，再判断 use_for_collect 开关
  // 这样即使数据库中有旧的 TRUE 记录，只要最新记录是 FALSE，就走爬虫
  if (!row.use_for_collect) {
    console.log(`[getApiConfigForCollect] ${collectPlatform}: 最新记录 use_for_collect=FALSE，走爬虫`);
    return null;
  }

  let apiKey = '';
  try {
    apiKey = decrypt(row.api_key_encrypted);
  } catch {
    console.error(`[getApiConfigForCollect] api_key 解密失败: platform=${modelPlatform} id=${row.id}`);
    return null;
  }
  if (!apiKey) return null;

  return {
    baseUrl: row.base_url,
    apiKey,
    modelName: row.model_name,
    webSearch: !!row.web_search,
  };
}

export async function incrementModelUsedCount(id: number): Promise<void> {
  await query(
    `UPDATE ai_model_config
     SET used_today = used_today + 1,
         quota_reset_at = CASE WHEN quota_reset_at IS NULL OR quota_reset_at < CURRENT_DATE
                               THEN CURRENT_DATE + INTERVAL '1 day' ELSE quota_reset_at END
     WHERE id = $1`,
    [id]
  );
}

export async function resetDailyQuotaIfNeeded(): Promise<void> {
  // 重置已过期的共享KEY日额度（由定时任务调用）
  await query(
    `UPDATE ai_model_config
     SET used_today = 0, quota_reset_at = CURRENT_DATE + INTERVAL '1 day'
     WHERE user_id IS NULL AND quota_reset_at IS NOT NULL AND quota_reset_at < NOW()`
  );
}

// ============ 内容中枢：云接口配置（cloud_api_config） ============
// 单行配置模式：每个 user_id 一行，9 个固定字段（参考 jlyl.net.cn/agent/api_set）

const CLOUD_API_FIELDS = [
  'aliyun_access_key',
  'aliyun_access_secret',
  'aliyun_oss_bucket',
  'aliyun_oss_endpoint',
  'aliyun_oss_cdn',
  'doubao_app_id',
  'coze_key',
  'coze_baowen_workflow_id',
  'coze_parse_workflow_id',
  'keyword_index_key',
] as const;

/** 获取当前用户的云接口配置（不存在则返回空对象） */
export async function getCloudApiConfig(userId: number): Promise<any | null> {
  const result = await query(
    `SELECT id, user_id, ${CLOUD_API_FIELDS.join(', ')}, create_time, update_time
     FROM cloud_api_config
     WHERE user_id = $1`,
    [userId]
  );
  return result.rows[0] || null;
}

/** 创建或更新云接口配置（upsert，按 user_id 唯一） */
export async function upsertCloudApiConfig(userId: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [userId];
  let idx = 2;
  for (const f of CLOUD_API_FIELDS) {
    fields.push(`${f} = $${idx++}`);
    values.push(data[f] ?? '');
  }
  await query(
    `INSERT INTO cloud_api_config (user_id, ${CLOUD_API_FIELDS.join(', ')})
     VALUES ($1, ${CLOUD_API_FIELDS.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (user_id)
     DO UPDATE SET ${fields.join(', ')}, update_time = NOW()`,
    values
  );
}

// ============ v2.0.0: AEO闭环配额字段（cloud_api_config 扩展） ============

/** AEO 配额字段列表（类型不同于 CLOUD_API_FIELDS，单独管理） */
const AEO_QUOTA_FIELDS = [
  // v2.3.0: 统一按天配额（旧字段仅迁移保留，不再参与业务逻辑）
  'daily_article_quota',
  'weekly_article_quota',
  'monthly_article_quota',
  'article_quota',
  'quota_cycle',
  'auto_publish_enabled',
  'aeo_report_start_date',
  'enable_competitor_geo',
  'competitor_brands',
  'focus_keywords',
  // v2.2.17: 自动写作任务详细配置
  'auto_instruction_id',
  'auto_knowledge_id',
  'auto_agent_profile_id',
  'auto_cover_image_mode',
  'auto_illustration_count',
  // v2.2.18: 补齐生成方式/目标平台
  'auto_generation_mode',
  'auto_target_platforms',
  // v3.10: 合规审查开关
  'enable_compliance_review',
  // v3.10.5: 合规规则 ID 列表
  'compliance_rule_ids',
  // v3.12: 行业维度合规选用（按行业整组选用，对全平台生效）
  'compliance_industry',
] as const;

/** 获取当前用户的 AEO 配额配置 */
export async function getAeoQuotaConfig(userId: number): Promise<any | null> {
  const result = await query(
    `SELECT user_id, ${AEO_QUOTA_FIELDS.join(', ')}
     FROM cloud_api_config
     WHERE user_id = $1`,
    [userId]
  );
  return result.rows[0] || null;
}

/** 更新当前用户的 AEO 配额配置（upsert，按 user_id 唯一） */
export async function upsertAeoQuotaConfig(userId: number, data: any): Promise<void> {
  // 先确保 cloud_api_config 行存在（如果没有则创建空行）
  await query(
    `INSERT INTO cloud_api_config (user_id)
     VALUES ($1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );

  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;

  // v2.3.0: 统一按天配额（优先级最高）
  if (data.daily_article_quota !== undefined) {
    fields.push(`daily_article_quota = $${idx++}`);
    values.push(Number(data.daily_article_quota) || 0);
  }
  if (data.weekly_article_quota !== undefined) {
    fields.push(`weekly_article_quota = $${idx++}`);
    values.push(Number(data.weekly_article_quota) || 0);
  }
  if (data.monthly_article_quota !== undefined) {
    fields.push(`monthly_article_quota = $${idx++}`);
    values.push(Number(data.monthly_article_quota) || 0);
  }
  // v2.0.2: 统一配额字段
  if (data.article_quota !== undefined) {
    fields.push(`article_quota = $${idx++}`);
    values.push(Number(data.article_quota) || 0);
  }
  if (data.quota_cycle !== undefined) {
    fields.push(`quota_cycle = $${idx++}`);
    // v2.1.3：新增 'daily' 选项
    values.push(['daily', 'weekly', 'monthly'].includes(data.quota_cycle) ? data.quota_cycle : 'weekly');
  }
  // v2.1.3：重点优化关键词
  if (data.focus_keywords !== undefined) {
    fields.push(`focus_keywords = $${idx++}`);
    values.push(JSON.stringify(data.focus_keywords || []));
  }
  if (data.auto_publish_enabled !== undefined) {
    fields.push(`auto_publish_enabled = $${idx++}`);
    values.push(!!data.auto_publish_enabled);
  }
  if (data.aeo_report_start_date !== undefined) {
    fields.push(`aeo_report_start_date = $${idx++}`);
    values.push(data.aeo_report_start_date || null);
  }
  if (data.enable_competitor_geo !== undefined) {
    fields.push(`enable_competitor_geo = $${idx++}`);
    values.push(!!data.enable_competitor_geo);
  }
  if (data.competitor_brands !== undefined) {
    fields.push(`competitor_brands = $${idx++}`);
    values.push(JSON.stringify(data.competitor_brands || []));
  }
  // v2.2.17: 自动写作任务详细配置
  if (data.auto_instruction_id !== undefined) {
    fields.push(`auto_instruction_id = $${idx++}`);
    values.push(data.auto_instruction_id === null || data.auto_instruction_id === '' ? null : Number(data.auto_instruction_id));
  }
  if (data.auto_knowledge_id !== undefined) {
    fields.push(`auto_knowledge_id = $${idx++}`);
    values.push(data.auto_knowledge_id === null || data.auto_knowledge_id === '' ? null : Number(data.auto_knowledge_id));
  }
  if (data.auto_agent_profile_id !== undefined) {
    fields.push(`auto_agent_profile_id = $${idx++}`);
    values.push(data.auto_agent_profile_id === null || data.auto_agent_profile_id === '' ? null : Number(data.auto_agent_profile_id));
  }
  if (data.auto_cover_image_mode !== undefined) {
    fields.push(`auto_cover_image_mode = $${idx++}`);
    values.push(['auto', 'none', 'random', 'fixed'].includes(data.auto_cover_image_mode) ? data.auto_cover_image_mode : 'auto');
  }
  if (data.auto_illustration_count !== undefined) {
    fields.push(`auto_illustration_count = $${idx++}`);
    const n = Number(data.auto_illustration_count);
    values.push(Number.isFinite(n) ? n : -1);
  }
  // v2.2.18: 生成方式/目标平台
  if (data.auto_generation_mode !== undefined) {
    fields.push(`auto_generation_mode = $${idx++}`);
    values.push(['expert', 'coze'].includes(data.auto_generation_mode) ? data.auto_generation_mode : 'expert');
  }
  if (data.auto_target_platforms !== undefined) {
    fields.push(`auto_target_platforms = $${idx++}`);
    // null 或空数组都存 null（等价于"由 AEO 信源权重自动分配"）
    const arr = Array.isArray(data.auto_target_platforms) ? data.auto_target_platforms : null;
    values.push(arr && arr.length > 0 ? JSON.stringify(arr) : null);
  }
  if (data.enable_compliance_review !== undefined) {
    fields.push(`enable_compliance_review = $${idx++}`);
    values.push(!!data.enable_compliance_review);
  }
  // v3.10.5：合规规则 ID 列表
  if (data.compliance_rule_ids !== undefined) {
    fields.push(`compliance_rule_ids = $${idx++}`);
    const arr = Array.isArray(data.compliance_rule_ids) ? data.compliance_rule_ids : null;
    values.push(arr && arr.length > 0 ? JSON.stringify(arr) : null);
  }
  // v3.12：行业维度合规选用（按行业整组选用，对全平台生效）
  if (data.compliance_industry !== undefined) {
    fields.push(`compliance_industry = $${idx++}`);
    values.push(String(data.compliance_industry || ''));
  }

  if (fields.length === 0) return;

  values.push(userId);
  await query(
    `UPDATE cloud_api_config SET ${fields.join(', ')}, update_time = NOW() WHERE user_id = $${idx}`,
    values
  );
}

// ============ 内容中枢：写作指令 ============

/**
 * 获取指定客户的写作指令（含全局预设模板，user_id IS NULL）
 * opts.includeInactive=true 时返回全部（含停用），用于指令库管理可切换启用/停用；
 * 默认只返回启用的指令，用于文章写作/自动写作的指令选用。
 */
export async function getWritingInstructions(userId: number, category?: string, opts?: { includeInactive?: boolean }): Promise<any[]> {
  const conditions = ['(user_id = $1 OR user_id IS NULL)'];
  const params: any[] = [userId];
  if (!opts?.includeInactive) conditions.push('is_active = true');
  if (category) {
    conditions.push(`category = $${params.length + 1}`);
    params.push(category);
  }
  const sql = `SELECT * FROM writing_instruction WHERE ${conditions.join(' AND ')} ORDER BY (user_id IS NULL) DESC, is_active DESC, id ASC`;
  const result = await query(sql, params);
  return result.rows;
}

/** 获取所有客户的写作指令（管理员视角，用于桌面端指令库管理；含全局预设模板） */
export async function getAllWritingInstructions(category?: string, opts?: { includeInactive?: boolean }): Promise<any[]> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (!opts?.includeInactive) conditions.push('is_active = true');
  if (category) {
    conditions.push(`category = $${params.length + 1}`);
    params.push(category);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT * FROM writing_instruction ${where} ORDER BY user_id NULLS LAST, is_active DESC, id ASC`;
  const result = await query(sql, params);
  return result.rows;
}

/** 获取指定客户名下的写作指令（管理员模式：customerId 由前端传入） */
export async function getWritingInstructionsByCustomer(customerId: number, category?: string, opts?: { includeInactive?: boolean }): Promise<any[]> {
  return getWritingInstructions(customerId, category, opts);
}

export async function getWritingInstructionById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM writing_instruction WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createWritingInstruction(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO writing_instruction (user_id, name, category, article_prompt, title_prompt,
            target_word_count, include_faq, include_comparison_table, is_active, content_types, random_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10)
     RETURNING id`,
    [data.user_id, data.name, JSON.stringify(data.category || []), data.article_prompt || '', data.title_prompt || '',
     data.target_word_count || 1500, data.include_faq ?? true, data.include_comparison_table ?? true,
     JSON.stringify(data.content_types || []), data.random_mode ?? false]
  );
  return result.rows[0].id;
}

export async function updateWritingInstruction(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of ['name', 'article_prompt', 'title_prompt', 'target_word_count', 'include_faq', 'include_comparison_table', 'is_active', 'random_mode']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  // category 单独处理（JSONB，与 content_types 一致）
  if (data.category !== undefined) {
    fields.push(`category = $${idx++}`);
    values.push(JSON.stringify(data.category || []));
  }
  // content_types 单独处理（JSONB）
  if (data.content_types !== undefined) {
    fields.push(`content_types = $${idx++}`);
    values.push(JSON.stringify(data.content_types));
  }
  if (fields.length === 0) return;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE writing_instruction SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

export async function deleteWritingInstruction(id: number): Promise<void> {
  // v3.18.x：硬删除。原软删除（is_active=false）会让已删除指令继续留在管理列表
  //   （管理页默认展示全部含停用），用户看到行还在、看似删不掉。改为彻底删除。
  await query('DELETE FROM writing_instruction WHERE id = $1', [id]);
}

// ============ 内容中枢：企业知识库 ============

export async function getEnterpriseKnowledges(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT * FROM enterprise_knowledge WHERE user_id = $1 AND is_active = true ORDER BY create_time DESC`,
    [userId]
  );
  return result.rows;
}

/** 获取指定客户名下的企业知识库（管理员模式） */
export async function getEnterpriseKnowledgesByCustomer(customerId: number): Promise<any[]> {
  return getEnterpriseKnowledges(customerId);
}

/** 管理员视角：获取所有客户的企业知识库（不按 user_id 过滤，用于桌面端知识库列表） */
export async function getAllEnterpriseKnowledges(): Promise<any[]> {
  const result = await query(
    `SELECT * FROM enterprise_knowledge WHERE is_active = true ORDER BY user_id, create_time DESC`
  );
  return result.rows;
}

export async function getEnterpriseKnowledgeById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM enterprise_knowledge WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createEnterpriseKnowledge(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO enterprise_knowledge (user_id, company_full_name, company_short_name, city, address,
            industry, founded_year, business_scope, entity_triples, intro_text, cases_text,
            products_services, product_features, user_pain_points, trust_endorsement, other_info,
            local_competitors, local_authority_sources, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, true)
     RETURNING id`,
    [data.user_id, data.company_full_name, data.company_short_name, data.city, data.address,
     data.industry, data.founded_year, data.business_scope,
     JSON.stringify(data.entity_triples || []), data.intro_text, data.cases_text,
     data.products_services, data.product_features, data.user_pain_points,
     data.trust_endorsement, data.other_info,
     data.local_competitors, data.local_authority_sources]
  );
  return result.rows[0].id;
}

export async function updateEnterpriseKnowledge(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of ['company_full_name', 'company_short_name', 'city', 'address', 'industry', 'founded_year', 'business_scope', 'intro_text', 'cases_text', 'products_services', 'product_features', 'user_pain_points', 'trust_endorsement', 'other_info', 'local_competitors', 'local_authority_sources']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (data.entity_triples !== undefined) {
    fields.push(`entity_triples = $${idx++}`);
    values.push(JSON.stringify(data.entity_triples));
  }
  if (fields.length === 0) return;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE enterprise_knowledge SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

export async function deleteEnterpriseKnowledge(id: number): Promise<void> {
  await query('UPDATE enterprise_knowledge SET is_active = false WHERE id = $1', [id]);
}

// ============ 内容中枢：智能体角色同步（agent_profile） ============

/**
 * 同步（upsert）智能体角色配置到云端
 * 桌面端 AGENT 人事部保存角色时调用，把 systemPrompt + 技能内容同步到云端
 * 用于内容中枢写作任务复用专家智能体
 */
export async function upsertAgentProfile(data: {
  user_id: number;
  role_id: string;
  name: string;
  description?: string;
  department_id?: string;
  department_name?: string;
  system_prompt?: string;
  skills_content?: string;
  skills_count?: number;
  provider?: string;
  model_name?: string;
  is_active?: boolean;
}): Promise<number> {
  const result = await query(
    `INSERT INTO agent_profile (user_id, role_id, name, description, department_id, department_name,
            system_prompt, skills_content, skills_count, provider, model_name, is_active, last_sync_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
     ON CONFLICT (user_id, role_id) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       department_id = EXCLUDED.department_id,
       department_name = EXCLUDED.department_name,
       system_prompt = EXCLUDED.system_prompt,
       skills_content = EXCLUDED.skills_content,
       skills_count = EXCLUDED.skills_count,
       provider = EXCLUDED.provider,
       model_name = EXCLUDED.model_name,
       is_active = EXCLUDED.is_active,
       last_sync_time = NOW(),
       update_time = NOW()
     RETURNING id`,
    [
      data.user_id, data.role_id, data.name, data.description || '', data.department_id || '',
      data.department_name || '', data.system_prompt || '', data.skills_content || '',
      data.skills_count || 0, data.provider || '', data.model_name || '',
      data.is_active !== false,
    ]
  );
  return result.rows[0].id;
}

/** 获取用户的智能体角色列表（不返回 skills_content 大字段，列表展示用） */
export async function getAgentProfiles(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT id, user_id, role_id, name, description, department_id, department_name,
            skills_count, provider, model_name, is_active, last_sync_time, create_time, update_time
     FROM agent_profile
     WHERE user_id = $1
     ORDER BY update_time DESC`,
    [userId]
  );
  return result.rows;
}

/** 获取单个智能体角色详情（含 system_prompt + skills_content 完整字段） */
export async function getAgentProfileById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT * FROM agent_profile WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/** 删除智能体角色同步记录 */
export async function deleteAgentProfile(id: number): Promise<void> {
  await query('DELETE FROM agent_profile WHERE id = $1', [id]);
}

// ============ 代理池管理（Phase 2：借鉴 BrowserAct 代理系统设计） ============

/** 创建代理 */
export async function createProxy(data: {
  user_id: string;
  name: string;
  provider?: string;
  proxy_type?: string;
  region?: string;
  endpoint: string;
  username?: string;
  password?: string;
  is_active?: boolean;
  remark?: string;
}): Promise<number> {
  const result = await query(
    `INSERT INTO proxy_pool (user_id, name, provider, proxy_type, region, endpoint, username, password, is_active, remark)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      data.user_id, data.name, data.provider || 'custom', data.proxy_type || 'static',
      data.region || '', data.endpoint, data.username || '', data.password || '',
      data.is_active !== false, data.remark || '',
    ]
  );
  return result.rows[0].id;
}

/** 更新代理 */
export async function updateProxy(id: number, data: {
  name?: string;
  provider?: string;
  proxy_type?: string;
  region?: string;
  endpoint?: string;
  username?: string;
  password?: string;
  is_active?: boolean;
  remark?: string;
}): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (data.name !== undefined) { fields.push(`name = $${idx++}`); values.push(data.name); }
  if (data.provider !== undefined) { fields.push(`provider = $${idx++}`); values.push(data.provider); }
  if (data.proxy_type !== undefined) { fields.push(`proxy_type = $${idx++}`); values.push(data.proxy_type); }
  if (data.region !== undefined) { fields.push(`region = $${idx++}`); values.push(data.region); }
  if (data.endpoint !== undefined) { fields.push(`endpoint = $${idx++}`); values.push(data.endpoint); }
  if (data.username !== undefined) { fields.push(`username = $${idx++}`); values.push(data.username); }
  if (data.password !== undefined) { fields.push(`password = $${idx++}`); values.push(data.password); }
  if (data.is_active !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.is_active); }
  if (data.remark !== undefined) { fields.push(`remark = $${idx++}`); values.push(data.remark); }
  if (fields.length === 0) return;
  fields.push(`updated_at = NOW()`);
  values.push(id);
  await query(`UPDATE proxy_pool SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

/** 获取用户的代理列表（不返回 password 明文，列表展示用） */
export async function getProxies(userId: string): Promise<any[]> {
  const result = await query(
    `SELECT id, user_id, name, provider, proxy_type, region, endpoint, username,
            is_active, last_check_at, last_check_ok, last_check_latency,
            total_used_count, remark, created_at, updated_at
     FROM proxy_pool
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId]
  );
  return result.rows;
}

/** 获取单个代理详情（含 password，供 Worker 使用） */
export async function getProxyById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT * FROM proxy_pool WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/** 删除代理（同时清除 platform_auth 中的引用） */
export async function deleteProxy(id: number): Promise<void> {
  // 先清除 platform_auth 中的 proxy_id 引用
  await query(`UPDATE platform_auth SET proxy_id = NULL WHERE proxy_id = $1`, [id]);
  await query('DELETE FROM proxy_pool WHERE id = $1', [id]);
}

/** 更新代理健康检查结果 */
export async function updateProxyHealthCheck(
  id: number,
  ok: boolean,
  latency: number
): Promise<void> {
  await query(
    `UPDATE proxy_pool SET last_check_at = NOW(), last_check_ok = $1, last_check_latency = $2 WHERE id = $3`,
    [ok, latency, id]
  );
}

/** 递增代理使用计数 */
export async function incrementProxyUsedCount(id: number): Promise<void> {
  await query(`UPDATE proxy_pool SET total_used_count = total_used_count + 1 WHERE id = $1`, [id]);
}

// ============ 内容中枢：AI写作任务 ============

export async function createWritingTask(data: any): Promise<number> {
  // v3.18.x：内容风格与随机模式自动继承所选指令（用户创建任务选了指令即可，无需再选风格）。
  //   原 bug：任务不落库 content_types/random_mode，生成时依赖 join 指令；指令被删或关联不上
  //   时风格丢失、走通用兜底模板。现在创建任务时从指令读取并写入任务行，任务自包含。
  let contentTypes = data.content_types;
  let randomMode = data.random_mode;
  if (data.instruction_id) {
    const inst = await query('SELECT content_types, random_mode FROM writing_instruction WHERE id = $1', [data.instruction_id])
      .catch(() => ({ rows: [] }));
    const row = inst.rows[0];
    if (row) {
      const raw = row.content_types;
      if (!Array.isArray(contentTypes) || contentTypes.length === 0) {
        contentTypes = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      }
      if (randomMode === undefined || randomMode === null) {
        randomMode = !!row.random_mode;
      }
    }
  }
  const result = await query(
    `INSERT INTO ai_writing_task (user_id, task_name, keyword_ids, instruction_id, knowledge_id,
            model_config_id, generation_mode, agent_profile_id, status, total_count, started_at,
            cover_image_mode, cover_image_id, illustration_count, target_platforms, auto_generated, aeo_context,
            focus_cities, focus_keyword_weights, content_types, random_mode,
            writing_system, xhs_instruction_id, xhs_customer_id, xhs_knowledge_id, xhs_topics, content_form, image_strategy)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing', $9, NOW(), $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
     RETURNING id`,
    [data.user_id, data.task_name, data.keyword_ids, data.instruction_id, data.knowledge_id,
     data.model_config_id || null, data.generation_mode || 'expert', data.agent_profile_id || null,
     data.total_count,
     data.cover_image_mode || 'none', data.cover_image_id || null, data.illustration_count || 0,
     data.target_platforms && data.target_platforms.length > 0 ? JSON.stringify(data.target_platforms) : null,
     data.auto_generated === true ? true : false,
     data.aeo_context || null,
     Array.isArray(data.focus_cities) ? JSON.stringify(data.focus_cities) : null,
     data.focus_keyword_weights && typeof data.focus_keyword_weights === 'object' ? JSON.stringify(data.focus_keyword_weights) : null,
     Array.isArray(contentTypes) ? JSON.stringify(contentTypes) : (contentTypes ? JSON.stringify([contentTypes]) : '[]'),
     !!randomMode,
     // v3.y/v3.z：写作体系与小红书归属
     data.writing_system || 'geo', data.xhs_instruction_id || null,
     data.xhs_customer_id || null, data.xhs_knowledge_id || null,
     JSON.stringify(Array.isArray(data.xhs_topics) ? data.xhs_topics : []),
     // v2.13.5 双内容形态：'note' 笔记（文章+图库配图）/ 'card' 图文（文章做成图片）
     data.content_form === 'card' ? 'card' : 'note',
     // v2.14.0 配图策略：gallery / gallery_ai / ai / article_to_image / search
     data.image_strategy || 'gallery']
  );
  return result.rows[0].id;
}

/**
 * v2.2.2: 获取客户最近一份含写作建议的周期报告的 writing_suggestions（原始结构）
 * 用于手动写作任务注入 AEO 写作建议（与自动写作一致的数据源）
 * 返回 { suggestions, period_type, period_end, period_report_id } 或 null
 */
export async function getLatestPeriodReportSuggestions(userId: number): Promise<{
  suggestions: any[];
  period_type: string;
  period_end: string;
  period_report_id: number;
} | null> {
  const result = await query(
    `SELECT id, writing_suggestions, period_type, period_end
     FROM aeo_period_report
     WHERE user_id = $1 AND writing_suggestions IS NOT NULL
     ORDER BY period_end DESC
     LIMIT 1`,
    [userId]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  let suggestions: any[] = [];
  try {
    suggestions = typeof row.writing_suggestions === 'string'
      ? JSON.parse(row.writing_suggestions)
      : row.writing_suggestions;
  } catch {
    suggestions = [];
  }
  if (!Array.isArray(suggestions) || suggestions.length === 0) return null;
  return {
    suggestions,
    period_type: row.period_type || 'unknown',
    period_end: row.period_end ? String(row.period_end) : '',
    period_report_id: row.id,
  };
}

/**
 * v2.5.29: 获取客户指定类型（daily/weekly/monthly）的最新周期报告及其 writing_suggestions
 * 用于飞轮"创建"按钮基于建议来源类型触发自动写作（非重新生成报告）
 *
 * @returns { reportId, writingSuggestions, periodType, periodEnd } 或 null
 */
export async function getLatestPeriodReportByType(
  userId: number,
  periodType: string
): Promise<{ reportId: number; writingSuggestions: any[]; periodType: string; periodEnd: string } | null> {
  const result = await query(
    `SELECT id, writing_suggestions, period_type, period_end
     FROM aeo_period_report
     WHERE user_id = $1 AND period_type = $2 AND writing_suggestions IS NOT NULL
     ORDER BY period_end DESC
     LIMIT 1`,
    [userId, periodType]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  let suggestions: any[] = [];
  try {
    suggestions = typeof row.writing_suggestions === 'string'
      ? JSON.parse(row.writing_suggestions)
      : row.writing_suggestions;
  } catch {
    suggestions = [];
  }
  if (!Array.isArray(suggestions) || suggestions.length === 0) return null;
  return {
    reportId: row.id,
    writingSuggestions: suggestions,
    periodType: row.period_type || periodType,
    periodEnd: row.period_end ? String(row.period_end) : '',
  };
}

export async function getWritingTasks(
  userId: number,
  page: number = 1,
  pageSize: number = 20,
  autoGenerated?: boolean,
  /** v3.y：写作体系过滤。'geo' 时排除小红书任务；undefined 时不过滤（保持既有调用方行为） */
  writingSystem?: string,
  /** v2.13.1：按小红书客户过滤（仅小红书任务使用；undefined/null = 不过滤） */
  xhsCustomerId?: number | null,
): Promise<{ list: any[]; total: number }> {
  const offset = (page - 1) * pageSize;
  // v2.1.2：userId <= 0 时不按 user_id 过滤（管理员查看全部客户任务）
  const where: string[] = [];
  const params: any[] = [];
  let idx = 1;
  if (userId > 0) {
    where.push(`t.user_id = $${idx++}`);
    params.push(userId);
  }
  // v2.0.9 支持 auto_generated 过滤：true=仅自动，false=仅手动，undefined=全部
  if (autoGenerated === true) {
    where.push(`t.auto_generated = true`);
  } else if (autoGenerated === false) {
    where.push(`(t.auto_generated = false OR t.auto_generated IS NULL)`);
  }
  // v3.y：写作体系过滤（COALESCE 兼容历史行为列默认为 'geo'）
  if (writingSystem) {
    where.push(`COALESCE(t.writing_system, 'geo') = $${idx++}`);
    params.push(writingSystem);
  }
  // v2.13.1：小红书客户过滤（笔记/任务按客户隔离）
  if (xhsCustomerId != null && Number(xhsCustomerId) > 0) {
    where.push(`t.xhs_customer_id = $${idx++}`);
    params.push(Number(xhsCustomerId));
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countResult = await query(`SELECT COUNT(*) as total FROM ai_writing_task t ${whereClause}`, params);
  const total = parseInt(countResult.rows[0].total);
  const result = await query(
    `SELECT t.*, i.name as instruction_name, k.company_short_name as knowledge_name,
            ap.name as agent_profile_name
     FROM ai_writing_task t
     LEFT JOIN writing_instruction i ON t.instruction_id = i.id
     LEFT JOIN enterprise_knowledge k ON t.knowledge_id = k.id
     LEFT JOIN agent_profile ap ON t.agent_profile_id = ap.id
     ${whereClause}
     ORDER BY t.create_time DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset]
  );
  return { list: result.rows, total };
}

export async function getWritingTaskById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT t.*, i.name as instruction_name, i.article_prompt, i.title_prompt,
            i.category as instruction_category, i.content_types, i.random_mode,
            i.target_word_count,
            i.include_faq, i.include_comparison_table,
            k.company_full_name, k.company_short_name, k.city, k.industry, k.business_scope,
            k.entity_triples, k.intro_text, k.cases_text,
            k.products_services, k.product_features, k.user_pain_points, k.trust_endorsement, k.other_info,
            k.local_competitors, k.local_authority_sources,
            ap.system_prompt as agent_system_prompt, ap.skills_content as agent_skills_content,
            ap.name as agent_profile_name
     FROM ai_writing_task t
     LEFT JOIN writing_instruction i ON t.instruction_id = i.id
     LEFT JOIN enterprise_knowledge k ON t.knowledge_id = k.id
     LEFT JOIN agent_profile ap ON t.agent_profile_id = ap.id
     WHERE t.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

export async function updateWritingTaskProgress(taskId: number, completedDelta: number, failedDelta: number): Promise<void> {
  await query(
    `UPDATE ai_writing_task
     SET completed_count = completed_count + $2,
         failed_count = failed_count + $3
     WHERE id = $1`,
    [taskId, completedDelta, failedDelta]
  );
}

export async function completeWritingTask(taskId: number, status: 'completed' | 'partial' | 'failed', errorMsg?: string): Promise<void> {
  await query(
    `UPDATE ai_writing_task SET status = $2, error_msg = $3, finished_at = NOW() WHERE id = $1`,
    [taskId, status, errorMsg || null]
  );
}

/**
 * v1.8.2：重置写作任务以重试失败的文章
 *
 * 逻辑：
 *   - 把任务状态从 failed/partial 重置为 pending
 *   - 把 total_count 调整为原 failed_count（只重新生成失败的篇数）
 *   - 重置 completed_count=0, failed_count=0, error_msg=NULL
 *   - 清空 started_at/finished_at（让任务像新创建一样被重新执行）
 *
 * 调用方在重置后异步执行 executeWritingTask(taskId, userId) 即可重新生成
 *
 * @returns 重置后的任务对象（含新的 total_count），如果任务不存在或状态不允许重试则返回 null
 */
export async function resetWritingTaskForRetry(taskId: number): Promise<any | null> {
  // 先查任务当前状态，只允许重试 failed/partial 状态的任务
  // v2.2.18：返回 user_id 字段，供调用方使用任务原属客户 ID（避免用管理员 ID 写文章）
  const checkResult = await query(
    `SELECT id, status, total_count, completed_count, failed_count, user_id
     FROM ai_writing_task WHERE id = $1`,
    [taskId]
  );
  if (!checkResult.rows[0]) return null;
  const task = checkResult.rows[0];
  if (!['failed', 'partial'].includes(task.status)) {
    throw new Error(`任务状态为 ${task.status}，只有 failed/partial 状态的任务才能重试`);
  }
  // v3.16.x：修复"任务级失败无法重试"问题
  //   原逻辑：failed_count <= 0 直接抛错，导致模型未配置/API-KEY解密失败/base_url 为空等
  //           前置失败（生成循环开始前就标记 failed，failed_count=0 但 total_count>0）无法重试
  //   新逻辑：failed_count > 0 → 只重生成失败的篇数；
  //           failed_count = 0 → 重生成未完成的篇数（total_count - completed_count），
  //           前置失败时 completed_count=0 → 即重新生成全部篇数
  if ((!task.failed_count || task.failed_count <= 0) && (!task.total_count || task.total_count <= 0)) {
    throw new Error('任务没有失败的文章，无需重试');
  }
  const newTotalCount = task.failed_count > 0
    ? task.failed_count
    : Math.max(1, (task.total_count || 0) - (task.completed_count || 0));

  // 重置任务：total_count = 需重生成的篇数，其他计数清零，状态回 pending
  await query(
    `UPDATE ai_writing_task
     SET status = 'pending',
         total_count = $2,
         completed_count = 0,
         failed_count = 0,
         error_msg = NULL,
         started_at = NULL,
         finished_at = NULL
     WHERE id = $1`,
    [taskId, newTotalCount]
  );

  // 返回重置后的任务（用于调用方决定是否触发执行）
  const result = await query(
    `SELECT id, user_id, status, total_count FROM ai_writing_task WHERE id = $1`,
    [taskId]
  );
  return result.rows[0] || null;
}

export async function deleteWritingTask(taskId: number): Promise<void> {
  // 删除任务关联的所有文章（不限状态），然后删除任务
  // article.task_id 外键引用 ai_writing_task.id（无 ON DELETE CASCADE），必须先删文章
  // v1.8.2：publish_task.article_id 引用 article(id) 也无 ON DELETE CASCADE，
  //         publish_record.task_id 引用 publish_task(id) 也无 ON DELETE CASCADE，
  //         必须按依赖顺序级联删除：publish_record → publish_task → article → ai_writing_task
  // 1. 删除该任务下文章关联的发布记录（先查 publish_task.id，再删 publish_record）
  await query(
    `DELETE FROM publish_record
     WHERE task_id IN (
       SELECT pt.id FROM publish_task pt
       JOIN article a ON pt.article_id = a.id
       WHERE a.task_id = $1
     )`,
    [taskId]
  );
  // 2. 删除该任务下文章关联的发布任务
  await query(
    `DELETE FROM publish_task
     WHERE article_id IN (SELECT id FROM article WHERE task_id = $1)`,
    [taskId]
  );
  // 3. 删除文章（article_embedding 和 article_performance 有 ON DELETE CASCADE，会自动清理）
  await query('DELETE FROM article WHERE task_id = $1', [taskId]);
  // 4. 删除写作任务本身
  await query('DELETE FROM ai_writing_task WHERE id = $1', [taskId]);
}

// ============ 内容中枢：文章 ============

/**
 * 查询某客户最近生成的文章（L2 历史记忆）
 * 通过 ai_writing_task.knowledge_id 关联，返回最近 N 篇标题+摘要+核心关键词
 *
 * @param knowledgeId 企业知识库 ID
 * @param limit 返回条数，默认 20
 * @returns RecentArticleItem 数组（title/summary/createdAt/coreKeyword）
 */
export async function getRecentArticlesByKnowledge(
  knowledgeId: number,
  limit: number = 20
): Promise<Array<{ title: string; summary: string; createdAt: string; coreKeyword: string | null }>> {
  const result = await query(
    `SELECT a.title,
            a.content_html,
            a.core_keyword,
            to_char(a.create_time AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') as created_at
     FROM article a
     JOIN ai_writing_task t ON a.task_id = t.id
     WHERE t.knowledge_id = $1
       AND a.status IN ('generated', 'published')
     ORDER BY a.create_time DESC
     LIMIT $2`,
    [knowledgeId, limit]
  );
  return result.rows.map((r: any) => ({
    title: r.title,
    summary: '', // 摘要由 contextBuilder 的 stripHtml 生成，这里先留空
    contentHtml: r.content_html, // 临时字段，contextBuilder 会处理
    createdAt: r.created_at,
    coreKeyword: r.core_keyword,
  }));
}

/**
 * 按用户和时间范围查询文章（飞轮反馈用，AEO 分析后填充 article_performance）
 * 返回文章 id、knowledge_id、core_keyword、direction、content_type、create_time
 * 注意：direction/content_type 来自 writing_instruction 表（通过 ai_writing_task.instruction_id 关联）
 */
export async function getArticlesByUserAndTimeRange(
  userId: string,
  startTime: Date,
  endTime: Date
): Promise<Array<{
  id: number;
  knowledgeId: number | null;
  coreKeyword: string;
  direction: string | null;
  contentType: string | null;
  createTime: Date;
}>> {
  const result = await query(
    `SELECT a.id, t.knowledge_id, a.core_keyword,
            i.category as direction,
            i.content_types as content_type,
            a.create_time
     FROM article a
     JOIN ai_writing_task t ON a.task_id = t.id
     LEFT JOIN writing_instruction i ON t.instruction_id = i.id
     WHERE t.user_id = $1
       AND a.status IN ('generated', 'published')
       AND a.create_time >= $2 AND a.create_time <= $3
     ORDER BY a.create_time DESC`,
    [userId, startTime, endTime]
  );
  return result.rows.map((r: any) => ({
    id: r.id,
    knowledgeId: r.knowledge_id,
    coreKeyword: r.core_keyword || '',
    direction: r.direction,
    contentType: r.content_type,
    createTime: r.create_time,
  }));
}

/**
 * 查询某客户（knowledge_id）在指定时间范围内的文章效果统计
 * 用于飞轮策略生成（阶段3.3）
 */
export async function getArticlePerformanceStatsByKnowledge(
  knowledgeId: number,
  startTime: Date,
  endTime: Date
): Promise<{
  total: number;
  goodCount: number;
  poorCount: number;
  neutralCount: number;
  goodExamples: Array<{ title: string; direction: string | null; contentType: string | null; aeoScore: number | null }>;
}> {
  const result = await query(
    `SELECT ap.performance_label, ap.aeo_score, ap.direction, ap.content_type, a.title
     FROM article_performance ap
     JOIN article a ON ap.article_id = a.id
     JOIN ai_writing_task t ON a.task_id = t.id
     WHERE t.knowledge_id = $1
       AND ap.analyzed_at >= $2 AND ap.analyzed_at <= $3`,
    [knowledgeId, startTime, endTime]
  );
  const rows = result.rows;
  const good = rows.filter((r: any) => r.performance_label === 'good');
  const poor = rows.filter((r: any) => r.performance_label === 'poor');
  const neutral = rows.filter((r: any) => r.performance_label === 'neutral');
  return {
    total: rows.length,
    goodCount: good.length,
    poorCount: poor.length,
    neutralCount: neutral.length,
    goodExamples: good.slice(0, 5).map((r: any) => ({
      title: r.title,
      direction: r.direction,
      contentType: r.content_type,
      aeoScore: r.aeo_score ? parseFloat(r.aeo_score) : null,
    })),
  };
}

// ============ Embedding & RAG ============

/** 获取用于 embedding 的模型配置（use_for_embedding=true 且有 api_key） */
export async function getEmbeddingModelConfig(): Promise<any | null> {
  const result = await query(
    `SELECT * FROM ai_model_config
     WHERE use_for_embedding = true AND is_active = true
       AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
     ORDER BY update_time DESC LIMIT 1`
  );
  return result.rows[0] || null;
}

/** 存储 embedding 到 article_embedding 表 */
export async function saveArticleEmbedding(
  articleId: number,
  knowledgeId: number | null,
  contentText: string,
  embedding: number[],
  modelName: string
): Promise<void> {
  // 将数组转为 pgvector 格式的字符串: '[0.1,0.2,...]'
  const vectorStr = `[${embedding.join(',')}]`;
  await query(
    `INSERT INTO article_embedding (article_id, knowledge_id, content_text, embedding, model_name)
     VALUES ($1, $2, $3, $4::vector, $5)
     ON CONFLICT (article_id) DO UPDATE SET
       knowledge_id = EXCLUDED.knowledge_id,
       content_text = EXCLUDED.content_text,
       embedding = EXCLUDED.embedding,
       model_name = EXCLUDED.model_name`,
    [articleId, knowledgeId, contentText, vectorStr, modelName]
  );
}

/** 向量检索：按 knowledge_id 和查询向量检索 top-K 相关文章 */
export async function searchArticleEmbeddings(
  knowledgeId: number,
  queryEmbedding: number[],
  topK: number = 5
): Promise<Array<{ articleId: number; title: string; contentText: string; score: number }>> {
  const vectorStr = `[${queryEmbedding.join(',')}]`;
  const result = await query(
    `SELECT ae.article_id, ae.content_text,
            a.title,
            1 - (ae.embedding <=> $1::vector) as score
     FROM article_embedding ae
     JOIN article a ON a.id = ae.article_id
     WHERE ae.knowledge_id = $2
     ORDER BY ae.embedding <=> $1::vector
     LIMIT $3`,
    [vectorStr, knowledgeId, topK]
  );
  return result.rows.map((r: any) => ({
    articleId: r.article_id,
    title: r.title,
    contentText: r.content_text,
    score: parseFloat(r.score),
  }));
}

/** 获取某客户的 L3 效果记忆（收录好的文章模式） */
export async function getPerformanceMemory(
  knowledgeId: number,
  limit: number = 10
): Promise<Array<any>> {
  const result = await query(
    `SELECT ap.*, a.title as article_title, a.core_keyword
     FROM article_performance ap
     JOIN article a ON a.id = ap.article_id
     WHERE ap.knowledge_id = $1
       AND ap.performance_label IN ('good', 'poor')
     ORDER BY ap.analyzed_at DESC
     LIMIT $2`,
    [knowledgeId, limit]
  );
  return result.rows;
}

/** 获取某客户的 L3 策略记忆（飞轮总结的创作策略） */
export async function getStrategyMemory(
  knowledgeId: number,
  limit: number = 3
): Promise<Array<any>> {
  const result = await query(
    `SELECT strategy, evidence, to_char(create_time AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') as generated_at
     FROM writing_strategy
     WHERE knowledge_id = $1 AND is_active = true
     ORDER BY create_time DESC
     LIMIT $2`,
    [knowledgeId, limit]
  );
  return result.rows;
}

/** 插入创作策略（飞轮每轮结束后调用） */
export async function insertWritingStrategy(
  knowledgeId: number,
  strategy: string,
  evidence: string,
  roundNo: number,
  goodCount: number,
  poorCount: number
): Promise<void> {
  await query(
    `INSERT INTO writing_strategy (knowledge_id, strategy, evidence, round_no, good_count, poor_count)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [knowledgeId, strategy, evidence, roundNo, goodCount, poorCount]
  );
}

/** 批量插入文章效果记录（AEO 分析时调用）
 *  keyword_rank_id 为 null 时先删除旧记录再插入，避免重复行（NULL 不参与 UNIQUE 冲突）
 */
export async function upsertArticlePerformance(
  articleId: number,
  knowledgeId: number | null,
  data: {
    keywordRankId?: number;
    aeoReportId?: number;
    aeoScore?: number;
    brandMentioned?: boolean;
    shareUrl?: string;
    performanceLabel: string;
    direction?: string;
    contentType?: string;
  }
): Promise<void> {
  const keywordRankId = data.keywordRankId || null;
  // NULL keyword_rank_id 时先删除旧行（UNIQUE 约束不匹配 NULL，会导致重复）
  if (keywordRankId === null) {
    await query(
      `DELETE FROM article_performance WHERE article_id = $1 AND keyword_rank_id IS NULL`,
      [articleId]
    );
  }
  await query(
    `INSERT INTO article_performance
       (article_id, knowledge_id, keyword_rank_id, aeo_report_id, aeo_score,
        brand_mentioned, share_url, performance_label, direction, content_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (article_id, keyword_rank_id) DO UPDATE SET
       aeo_score = EXCLUDED.aeo_score,
       brand_mentioned = EXCLUDED.brand_mentioned,
       performance_label = EXCLUDED.performance_label,
       analyzed_at = NOW()`,
    [
      articleId, knowledgeId,
      keywordRankId,
      data.aeoReportId || null,
      data.aeoScore || null,
      data.brandMentioned || false,
      data.shareUrl || null,
      data.performanceLabel,
      data.direction || null,
      data.contentType || null,
    ]
  );
}

export async function getArticles(userId: number, filters: { keyword?: string; status?: string; task_id?: number; platform?: string; page?: number; pageSize?: number }): Promise<{ list: any[]; total: number }> {
  const page = filters.page || 1;
  const pageSize = filters.pageSize || 20;
  const offset = (page - 1) * pageSize;
  // v2.1.1：userId <= 0 时不按 user_id 过滤（管理员查看全部客户文章）
  const where: string[] = [];
  const params: any[] = [];
  let idx = 1;
  if (userId > 0) {
    where.push(`user_id = $1`);
    params.push(userId);
    idx = 2;
  }
  if (filters.keyword) {
    where.push(`(title ILIKE $${idx} OR core_keyword ILIKE $${idx})`);
    params.push(`%${filters.keyword}%`);
    idx++;
  }
  if (filters.status) {
    where.push(`status = $${idx++}`);
    params.push(filters.status);
  }
  if (filters.task_id) {
    where.push(`task_id = $${idx++}`);
    params.push(filters.task_id);
  }
  // v1.8.0：按平台筛选（target_platform = $N；平台为 'general' 时筛选 NULL 旧文章）
  if (filters.platform) {
    if (filters.platform === 'general') {
      where.push(`target_platform IS NULL`);
    } else {
      where.push(`target_platform = $${idx++}`);
      params.push(filters.platform);
    }
  }
  const whereClause = where.length > 0 ? where.join(' AND ') : '1=1';
  const countResult = await query(`SELECT COUNT(*) as total FROM article WHERE ${whereClause}`, params);
  const total = parseInt(countResult.rows[0].total);
  params.push(pageSize, offset);
  const result = await query(
    `SELECT id, task_id, keyword_id, core_keyword, keyword_type, title, target_platform,
            word_count, status, compliance_status, cover_image_url, tags, model_used, create_time, update_time,
            COALESCE((SELECT array_agg(DISTINCT pr.platform)
                      FROM publish_record pr
                      JOIN publish_task pt ON pt.id = pr.task_id
                      WHERE pt.article_id = article.id AND pr.status = 'success'), '{}') as published_platforms
     FROM article WHERE ${whereClause}
     ORDER BY create_time DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    params
  );
  return { list: result.rows, total };
}

export async function getArticleById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT article.*,
            COALESCE((SELECT array_agg(DISTINCT pr.platform)
                      FROM publish_record pr
                      JOIN publish_task pt ON pt.id = pr.task_id
                      WHERE pt.article_id = article.id AND pr.status = 'success'), '{}') as published_platforms
     FROM article WHERE article.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

export async function createArticle(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO article (user_id, task_id, keyword_id, core_keyword, keyword_type, title,
            content_html, entity_triples, target_platform, word_count, status, tags, model_used, cover_image_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [data.user_id, data.task_id, data.keyword_id, data.core_keyword, data.keyword_type || 0,
     data.title, data.content_html, JSON.stringify(data.entity_triples || []),
     data.target_platform, data.word_count, data.status || 'generated',
     data.tags || [], data.model_used, data.cover_image_url || null]
  );
  return result.rows[0].id;
}

export async function updateArticle(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of ['title', 'content_html', 'entity_triples', 'target_platform', 'word_count', 'status', 'cover_image_url', 'tags', 'core_keyword']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(key === 'entity_triples' || key === 'tags' ? JSON.stringify(data[key]) : data[key]);
    }
  }
  if (fields.length === 0) return;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE article SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

export async function deleteArticle(id: number): Promise<void> {
  await query('DELETE FROM article WHERE id = $1', [id]);
}

// ============ 内容中枢：企业图库（image_library） ============

/** 查询图库图片列表（按客户+类型筛选） */
export async function getImageLibrary(userId: number, knowledgeId?: number, imageType?: string): Promise<any[]> {
  // v2.5.20：当 knowledgeId 存在时不按 user_id 过滤
  //   原 bug：图片上传时 user_id 存的是管理员 ID（getUserId），但 AEO 自动创建写作任务
  //   时 getImageLibrary 传入客户 ID（task.user_id），导致查询返回空，
  //   coverMode 被降级为 'none'，illustrationCount 被设为 0，文章永远没图。
  //   修复：knowledge_id 已能唯一标识图库归属（每个客户有独立知识库），按 knowledge_id 查询更准确。
  let sql = `SELECT * FROM image_library`;
  const params: any[] = [];
  let idx = 1;
  if (knowledgeId !== undefined && knowledgeId !== null) {
    sql += ` WHERE knowledge_id = $${idx++}`;
    params.push(knowledgeId);
    if (imageType) {
      sql += ` AND image_type = $${idx++}`;
      params.push(imageType);
    }
  } else {
    // 没有 knowledgeId 时，按 user_id 过滤（兼容旧逻辑，如前端图库列表查询未指定 knowledge_id）
    sql += ` WHERE user_id = $${idx++}`;
    params.push(userId);
    if (imageType) {
      sql += ` AND image_type = $${idx++}`;
      params.push(imageType);
    }
  }
  sql += ` ORDER BY sort_order ASC, create_time DESC`;
  const result = await query(sql, params);
  return result.rows;
}

/** 获取单张图片 */
export async function getImageById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM image_library WHERE id = $1', [id]);
  return result.rows[0] || null;
}

/** 创建图片记录 */
export async function createImage(data: any): Promise<number> {
  const result = await query(
    `INSERT INTO image_library (user_id, knowledge_id, image_type, url, file_path, original_name, file_size, mime_type, width, height, description, tags, sort_order, source, prompt)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING id`,
    [data.user_id, data.knowledge_id, data.image_type, data.url, data.file_path || null,
     data.original_name || null, data.file_size || null, data.mime_type || null,
     data.width || null, data.height || null, data.description || null,
     data.tags || [], data.sort_order || 0,
     // v3.x：图片来源（upload 手工上传 / ai 生图 / compose 封面合成）与 AI 生图提示词
     data.source || 'upload', data.prompt || null]
  );
  return result.rows[0].id;
}

/** 更新图片记录 */
export async function updateImage(id: number, data: any): Promise<void> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of ['description', 'tags', 'sort_order', 'url', 'original_name', 'source', 'prompt']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (fields.length === 0) return;
  fields.push(`update_time = NOW()`);
  values.push(id);
  await query(`UPDATE image_library SET ${fields.join(', ')} WHERE id = $${idx}`, values);
}

/** 删除图片记录 */
export async function deleteImage(id: number): Promise<void> {
  await query('DELETE FROM image_library WHERE id = $1', [id]);
}

/** 随机取 N 张指定类型的图片（用于写作任务插图/封面） */
export async function getRandomImages(userId: number, knowledgeId: number, imageType: string, count: number): Promise<any[]> {
  // v2.5.20：取消 user_id 过滤，只按 knowledge_id 和 image_type 查询
  //   原 bug：图片上传时 user_id 存的是管理员 ID（getUserId），但写作任务运行时
  //   传入的 userId 是客户 ID（task.user_id），导致查询返回空，文章永远没图。
  //   修复：knowledge_id 已能唯一标识图库归属（每个客户有独立知识库），不需要再按 user_id 过滤。
  //   userId 参数保留用于日志诊断，不参与 SQL 查询。
  const result = await query(
    `SELECT * FROM image_library
     WHERE knowledge_id = $1 AND image_type = $2
     ORDER BY RANDOM() LIMIT $3`,
    [knowledgeId, imageType, count]
  );
  return result.rows;
}

// ============ 内容中枢：关键词查询辅助 ============

export async function getKeywordsByIds(ids: number[]): Promise<any[]> {
  if (ids.length === 0) return [];
  // v3.17.x：增加 generation_codes 字段，供标题生成时解析蒸馏关键词的字段结构（A/B/C/D/E/F）
  const result = await query(
    `SELECT id, value, hxgjc, userid, keyword_type, generation_codes FROM zlgjc WHERE id = ANY($1::int[])`,
    [ids]
  );
  return result.rows;
}

/**
 * 按关键词文本查询 ID（用于前端传入关键词字符串而非 ID 的场景）
 * 查询用户的 zlgjc 表中匹配的蒸馏关键词和品牌关键词
 */
export async function getKeywordIdsByValues(userId: number, values: string[]): Promise<number[]> {
  if (values.length === 0) return [];
  const result = await query(
    `SELECT id FROM zlgjc WHERE userid = $1 AND value = ANY($2::text[])`,
    [String(userId), values]
  );
  return result.rows.map((r: any) => r.id);
}

/**
 * v2.15.2：按文本「查不到就补录」并返回关键词 ID（保持输入顺序 + 去重）
 *
 * 背景：getKeywordIdsByValues 只查不建，小红书勾选的新词（尤其 AI 候选词）不在 zlgjc 时会被静默丢弃，
 * 导致选题器拿不到关键词改为自主规划、笔记不紧扣所选词。
 * 小红书生成链路专用：缺失的词按手动加词同款语义补录（keyword_type=0 蒸馏词桶、hxgjc=value、lxfs=''）。
 * 仅新增函数，不改动 getKeywordIdsByValues 的既有行为（GEO / AEO 侧不受影响）。
 */
export async function ensureKeywordIdsByValues(userId: number, values: string[]): Promise<number[]> {
  const uniq = Array.from(new Set(values.map((s) => String(s || '').trim()).filter(Boolean)));
  if (uniq.length === 0) return [];
  // 1. 查已有（与 getKeywordIdsByValues 语义一致：只按 value 匹配、不限 keyword_type；同词多类型取 id 最小一条）
  const existing = await query(
    `SELECT DISTINCT ON (value) value, id FROM zlgjc WHERE userid = $1 AND value = ANY($2::text[]) ORDER BY value, id`,
    [String(userId), uniq]
  );
  const idByValue = new Map<string, number>();
  for (const r of existing.rows) idByValue.set(String(r.value), Number(r.id));
  // 2. 补录缺失的词（ON CONFLICT 双保险防并发重复）
  const missing = uniq.filter((v) => !idByValue.has(v));
  if (missing.length > 0) {
    console.log(`[Keywords] 补录 ${missing.length}/${uniq.length} 个新关键词到用户 ${userId} 的词库（小红书生成）`);
  }
  for (const v of missing) {
    const ins = await query(
      `INSERT INTO zlgjc (value, hxgjc, userid, lxfs, keyword_type)
       VALUES ($1, $1, $2, '', 0)
       ON CONFLICT (userid, value, keyword_type) DO NOTHING
       RETURNING id`,
      [v, String(userId)]
    );
    let id = Number(ins.rows[0]?.id || 0);
    if (!id) {
      // 冲突（并发/其他类型已存在）时回查
      const back = await query(
        `SELECT id FROM zlgjc WHERE userid = $1 AND value = $2 ORDER BY id LIMIT 1`,
        [String(userId), v]
      );
      id = Number(back.rows[0]?.id || 0);
    }
    if (id) idByValue.set(v, id);
  }
  // 3. 按输入顺序返回（极端情况下补录失败且回查不到的词跳过，不阻断生成）
  return uniq.map((v) => idByValue.get(v)).filter((x): x is number => x !== undefined);
}

// ============ v2.3.0: AEO 写作建议池 ============

export interface WritingSuggestionRow {
  id: number;
  user_id: number;
  period_report_id: number;
  source_type: string;
  report_date: string;
  topic: string;
  reason?: string;
  direction?: string;
  platforms?: string[];
  keywords?: string[];
  priority: string;
  consumed: boolean;
  consumed_at?: Date;
  writing_task_id?: number;
  created_at: Date;
  /** v2.5.29：LEFT JOIN aeo_period_report 取得，周报/月报标签显示完整时间段用 */
  period_start?: string;
  period_end?: string;
}

export async function insertWritingSuggestions(
  userId: number,
  periodReportId: number,
  sourceType: string,
  reportDate: string,
  suggestions: Array<{
    topic: string;
    reason?: string;
    direction?: string;
    platforms?: string[];
    keywords?: string[];
    priority?: string;
  }>
): Promise<number[]> {
  const ids: number[] = [];
  for (const s of suggestions) {
    const result = await query(
      `INSERT INTO aeo_writing_suggestion
       (user_id, period_report_id, source_type, report_date, topic, reason, direction, platforms, keywords, priority)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        userId,
        periodReportId,
        sourceType,
        reportDate,
        s.topic,
        s.reason || null,
        s.direction || null,
        Array.isArray(s.platforms) ? s.platforms : [],
        Array.isArray(s.keywords) ? s.keywords : [],
        s.priority || 'medium',
      ]
    );
    ids.push(result.rows[0].id);
  }
  return ids;
}

export async function getWritingSuggestions(
  userId: number,
  options?: {
    consumed?: boolean;
    sourceType?: string;
    limit?: number;
    offset?: number;
  }
): Promise<{ items: WritingSuggestionRow[]; total: number }> {
  const conditions = ['s.user_id = $1'];
  const params: any[] = [userId];
  if (options?.consumed !== undefined) {
    params.push(options.consumed);
    conditions.push(`s.consumed = $${params.length}`);
  }
  if (options?.sourceType) {
    params.push(options.sourceType);
    conditions.push(`s.source_type = $${params.length}`);
  }
  const where = conditions.join(' AND ');
  const countResult = await query(`SELECT COUNT(*) as total FROM aeo_writing_suggestion s WHERE ${where}`, params);
  const total = parseInt(countResult.rows[0].total, 10);
  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;
  // v2.5.29：LEFT JOIN aeo_period_report 拿 period_start / period_end，
  //   前端写作建议池标签周报/月报显示完整时间段（仅年月日），日报显示 report_date
  const listResult = await query(
    `SELECT s.*, p.period_start, p.period_end
     FROM aeo_writing_suggestion s
     LEFT JOIN aeo_period_report p ON s.period_report_id = p.id
     WHERE ${where}
     ORDER BY s.consumed ASC, s.created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  return { items: listResult.rows as WritingSuggestionRow[], total };
}

export async function consumeWritingSuggestions(
  suggestionIds: number[],
  writingTaskId: number
): Promise<number> {
  if (suggestionIds.length === 0) return 0;
  const result = await query(
    `UPDATE aeo_writing_suggestion
     SET consumed = TRUE, consumed_at = NOW(), writing_task_id = $1
     WHERE id = ANY($2::int[]) AND consumed = FALSE`,
    [writingTaskId, suggestionIds]
  );
  return result.rowCount || 0;
}

export async function getUnconsumedSuggestionsByLatestPeriod(
  userId: number,
  sourceType: string,
  limit?: number
): Promise<WritingSuggestionRow[]> {
  const periodResult = await query(
    `SELECT id FROM aeo_period_report
     WHERE user_id = $1 AND period_type = $2
     ORDER BY period_start DESC LIMIT 1`,
    [userId, sourceType]
  );
  const periodReportId = periodResult.rows[0]?.id;
  if (!periodReportId) return [];

  const params: any[] = [userId, periodReportId];
  let sql = `SELECT * FROM aeo_writing_suggestion
             WHERE user_id = $1 AND period_report_id = $2 AND consumed = FALSE
             ORDER BY priority = 'high' DESC, priority = 'medium' DESC, created_at ASC`;
  if (limit && limit > 0) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
  }
  const result = await query(sql, params);
  return result.rows as WritingSuggestionRow[];
}

/**
 * v2.5.33：获取最新周期报告的所有写作建议（不过滤 consumed）
 *
 * 业务语义（用户明确要求）：
 *  - 周报池的建议生成后，驱动接下来一整周的写作（每天从池中取建议，已消费的也算"还在池子里"）
 *  - 月报池的建议生成后，驱动接下来一整月的写作
 *  - 日报池的建议当天消耗驱动当天写作
 *  - 只有当下一份新周报/月报生成时，才切换到新报告的建议池
 *
 * 与 getUnconsumedSuggestionsByLatestPeriod 的差异：
 *  - 后者只返回 consumed=FALSE 的建议，一旦消费完就返回空，导致回退到日报
 *  - 本函数返回最新报告的所有建议（包括已消费的），让周报/月报池在整个周期内持续驱动写作
 */
export async function getLatestPeriodSuggestions(
  userId: number,
  sourceType: string,
  limit?: number
): Promise<WritingSuggestionRow[]> {
  const periodResult = await query(
    `SELECT id FROM aeo_period_report
     WHERE user_id = $1 AND period_type = $2
     ORDER BY period_start DESC LIMIT 1`,
    [userId, sourceType]
  );
  const periodReportId = periodResult.rows[0]?.id;
  if (!periodReportId) return [];

  const params: any[] = [userId, periodReportId];
  let sql = `SELECT * FROM aeo_writing_suggestion
             WHERE user_id = $1 AND period_report_id = $2
             ORDER BY priority = 'high' DESC, priority = 'medium' DESC, created_at DESC`;
  if (limit && limit > 0) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
  }
  const result = await query(sql, params);
  return result.rows as WritingSuggestionRow[];
}

/**
 * v2.6.0：统计某用户在某周期报告下已生成的文章总数
 * 用于 AEO 写作建议 articleIdx 跨任务持久化偏移
 * 查询所有 aeo_context 中包含该 period_report_id 的写作任务下的文章数
 */
export async function getArticleCountByPeriodReport(userId: number, periodReportId: number): Promise<number> {
  const result = await query(
    `SELECT COUNT(*)::int as cnt FROM article a
     JOIN ai_writing_task t ON a.task_id = t.id
     WHERE t.user_id = $1
     AND t.aeo_context IS NOT NULL
     AND t.aeo_context->>'period_report_id' = $2`,
    [userId, String(periodReportId)]
  );
  return result.rows[0]?.cnt || 0;
}

/**
 * v2.6.0：更新写作任务的 aeo_context（用于执行时刷新为最新建议）
 */
export async function updateWritingTaskAeoContext(taskId: number, aeoContext: string): Promise<void> {
  await query(
    `UPDATE ai_writing_task SET aeo_context = $1 WHERE id = $2`,
    [aeoContext, taskId]
  );
}

export async function markSuggestionsPublishedByTask(
  writingTaskId: number
): Promise<number> {
  // 写作任务关联的所有建议统一标记为已发布（调用方在 publish_task 完成后调用）
  const result = await query(
    `UPDATE aeo_writing_suggestion
     SET consumed = TRUE, consumed_at = COALESCE(consumed_at, NOW())
     WHERE writing_task_id = $1`,
    [writingTaskId]
  );
  return result.rowCount || 0;
}

export async function getSuggestionPoolSourceType(userId: number): Promise<string> {
  const result = await query(
    `SELECT suggestion_source_period_type FROM cloud_api_config WHERE user_id = $1`,
    [userId]
  );
  return result.rows[0]?.suggestion_source_period_type || 'daily';
}

export async function setSuggestionPoolSourceType(userId: number, sourceType: string): Promise<void> {
  await query(
    `INSERT INTO cloud_api_config (user_id, suggestion_source_period_type)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET suggestion_source_period_type = EXCLUDED.suggestion_source_period_type`,
    [userId, sourceType]
  );
}

/**
 * 获取客户的所有关键词 ID（蒸馏关键词 + 品牌关键词）
 * 用于新建写作任务时自动加载客户整个关键词库
 */
export async function getCustomerKeywordIds(customerId: number): Promise<{ ids: number[]; distilledCount: number; brandCount: number }> {
  const result = await query(
    `SELECT id, keyword_type FROM zlgjc WHERE userid = $1`,
    [String(customerId)]
  );
  const ids = result.rows.map((r: any) => r.id);
  const distilledCount = result.rows.filter((r: any) => r.keyword_type === 0).length;
  const brandCount = result.rows.filter((r: any) => r.keyword_type === 1).length;
  return { ids, distilledCount, brandCount };
}

// v3.13：按品牌词获取该品牌下辖的重点优化关键词 ID（蒸馏关键词 keyword_type=0 + 品牌关键词 keyword_type=1）
export async function getCustomerKeywordIdsByBrand(customerId: number, brandId: number): Promise<{
  ids: number[]; distilledCount: number; brandCount: number;
}> {
  const result = await query(
    `SELECT id, keyword_type FROM zlgjc WHERE userid = $1 AND brand_id = $2`,
    [String(customerId), brandId]
  );
  const ids = result.rows.map((r: any) => r.id);
  const distilledCount = result.rows.filter((r: any) => r.keyword_type === 0).length;
  const brandCount = result.rows.filter((r: any) => r.keyword_type === 1).length;
  return { ids, distilledCount, brandCount };
}

export async function getArticleCoverageStats(userId: string): Promise<{ total: number; covered: number }> {
  // 蒸馏词库总词数 vs 已生成文章的词数
  const totalResult = await query(
    `SELECT COUNT(*) as total FROM zlgjc WHERE userid = $1 AND keyword_type = 0`,
    [userId]
  );
  const coveredResult = await query(
    `SELECT COUNT(DISTINCT keyword_id) as covered
     FROM article
     WHERE user_id = $1 AND keyword_id IS NOT NULL AND keyword_type = 0`,
    [userId]
  );
  return {
    total: parseInt(totalResult.rows[0].total),
    covered: parseInt(coveredResult.rows[0].covered),
  };
}

// ============ 内容中枢：发布 step_list ============

export async function getStepListByPlatform(platform: string): Promise<any | null> {
  const result = await query(
    `SELECT * FROM publish_step_list
     WHERE platform = $1 AND is_active = true
     ORDER BY create_time DESC LIMIT 1`,
    [platform]
  );
  return result.rows[0] || null;
}

export async function getAllStepLists(): Promise<any[]> {
  const result = await query(
    `SELECT DISTINCT ON (platform) platform, id, version, step_list, description, is_active, create_time
     FROM publish_step_list
     WHERE is_active = true
     ORDER BY platform, create_time DESC`
  );
  return result.rows;
}

export async function upsertStepList(
  platform: string,
  version: string,
  stepList: any,
  description?: string
): Promise<number> {
  const result = await query(
    `INSERT INTO publish_step_list (platform, version, step_list, description, is_active)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (platform, version) DO UPDATE
       SET step_list = EXCLUDED.step_list,
           description = EXCLUDED.description,
           is_active = true
     RETURNING id`,
    [platform, version, JSON.stringify(stepList), description || null]
  );
  return result.rows[0].id;
}

// ============ 内容中枢：publish_task ============

export async function createPublishTask(data: {
  user_id: number;
  article_id: number;
  target_platforms: string[];
  scheduled_at?: Date;
  batch_id?: string; // v1.8.4：批次 ID（UUID），同一次「新建发布任务」的所有 publish_task 共享
  auto_generated?: boolean; // v2.0.9：飞轮守护进程自动创建标记
}): Promise<{ taskId: number; skipped: { platform: string; reason: string }[] }> {
  return withTransaction(async (client: PoolClient) => {
    // v1.8.4：若未提供 batch_id，自动生成一个（单条调用场景）
    const batchId = data.batch_id || crypto.randomUUID();

    // 0. 检查重复发布：该文章+平台是否已有成功发布记录 或 已有未完成的发布任务
    // v2.5.34：增加 pending/processing 状态检查，防止同一文章+平台被重复创建发布任务
    const skipped: { platform: string; reason: string }[] = [];
    const platformsToCreate: string[] = [];
    for (const platform of data.target_platforms) {
      // 0.1 检查是否已有成功发布记录
      const dupCheck = await client.query(
        `SELECT id FROM publish_record
         WHERE platform = $1
           AND task_id IN (SELECT id FROM publish_task WHERE article_id = $2)
           AND status = 'success'
         LIMIT 1`,
        [platform, data.article_id]
      );
      if (dupCheck.rows.length > 0) {
        skipped.push({ platform, reason: `该文章已成功发布到 ${platform}，跳过重复发布` });
        continue;
      }
      // 0.2 v2.5.34：检查是否已有未完成的发布任务（pending/processing record）
      // 防止写作任务重试或并发调用时重复创建发布任务
      const pendingCheck = await client.query(
        `SELECT pr.id FROM publish_record pr
         JOIN publish_task pt ON pt.id = pr.task_id
         WHERE pt.article_id = $1
           AND pr.platform = $2
           AND pr.status IN ('pending', 'processing')
           AND pt.status IN ('pending', 'processing')
         LIMIT 1`,
        [data.article_id, platform]
      );
      if (pendingCheck.rows.length > 0) {
        skipped.push({ platform, reason: `该文章在 ${platform} 已有未完成的发布任务，跳过` });
        continue;
      }
      platformsToCreate.push(platform);
    }

    // 1. 创建任务
    // v3.9.1：所有平台都被跳过时不创建空任务（total_count=0），避免进度统计错误
    if (platformsToCreate.length === 0) {
      return { taskId: 0, skipped };
    }
    const taskResult = await client.query(
      `INSERT INTO publish_task (user_id, article_id, target_platforms, scheduled_at, status, total_count, batch_id, auto_generated)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)
       RETURNING id`,
      [data.user_id, data.article_id, data.target_platforms, data.scheduled_at || null, platformsToCreate.length, batchId, data.auto_generated === true ? true : false]
    );
    const taskId = taskResult.rows[0].id;

    // 2. v1.9.0：创建 publish_record 时不绑定 platform_auth_id，由 dequeue 时动态选择最优账号
    //    这样可实现：账号失败自动换号、日限额轮询、最大化利用账号池
    for (const platform of platformsToCreate) {
      await client.query(
        `INSERT INTO publish_record (task_id, platform, platform_auth_id, status)
         VALUES ($1, $2, NULL, 'pending')`,
        [taskId, platform]
      );
    }
    return { taskId, skipped };
  });
}

export async function getPublishTasks(
  userId: number,
  page = 1,
  pageSize = 20,
  autoGenerated?: boolean
): Promise<{ list: any[]; total: number }> {
  const offset = (page - 1) * pageSize;
  // v2.1.2：userId <= 0 时不按 user_id 过滤
  const where: string[] = [];
  const params: any[] = [];
  let idx = 1;
  if (userId > 0) {
    where.push(`pt.user_id = $1`);
    params.push(userId);
    idx = 2;
  }
  if (autoGenerated === true) {
    where.push(`pt.auto_generated = true`);
  } else if (autoGenerated === false) {
    where.push(`(pt.auto_generated = false OR pt.auto_generated IS NULL)`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalResult = await query(
    `SELECT COUNT(*) as total FROM publish_task pt ${whereClause}`,
    params
  );
  const result = await query(
    `SELECT pt.*,
            a.title as article_title,
            a.core_keyword as article_keyword,
            wt.task_name as writing_task_name
     FROM publish_task pt
     LEFT JOIN article a ON a.id = pt.article_id
     LEFT JOIN ai_writing_task wt ON wt.id = a.task_id
     ${whereClause}
     ORDER BY pt.create_time DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset]
  );
  return {
    list: result.rows,
    total: parseInt(totalResult.rows[0].total),
  };
}

export async function getPublishTaskById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT pt.*,
            a.title as article_title,
            a.core_keyword as article_keyword,
            a.content_html as article_content
     FROM publish_task pt
     LEFT JOIN article a ON a.id = pt.article_id
     WHERE pt.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

export async function updatePublishTaskStatus(
  id: number,
  status: string,
  completedDelta = 0, // v3.13.21 起废弃，保留参数兼容旧调用
  failedDelta = 0     // v3.13.21 起废弃，保留参数兼容旧调用
): Promise<void> {
  // v3.13.21：改用 publish_record 实际状态全量重算（替代 v2.5.34 的增量 delta 方案）
  //   原 bug：同一条 record「失败(failed_count+1) → 换号/手动重试成功(completed_count+1)」后，
  //   failed_count 残留不清零 → completed+failed >= total 且两者都 >0 → 任务被错标
  //   'partial'（部分完成），但实际所有 record 终态都是 success（实锤：task 1021/1023，
  //   qeh #1155 与 wxgzh #1157 均成功却显示部分完成）。
  //   全量重算按 record 当前状态聚合，重试成功后 failed 自动归位，同时天然消除并发竞态。
  //   （v2.5.34 的注释历史：原子 CASE 判断终态，修复进度条跑完状态仍 pending 的竞态——该特性保留）
  await query(
    `UPDATE publish_task pt
     SET completed_count = agg.completed,
         failed_count = agg.failed,
         status = CASE
           WHEN agg.completed + agg.failed >= pt.total_count THEN
             CASE WHEN agg.failed = 0 THEN 'completed'
                  WHEN agg.completed = 0 THEN 'failed'
                  ELSE 'partial' END
           WHEN agg.completed + agg.failed > 0 THEN 'processing'
           ELSE $2
         END,
         started_at = CASE WHEN started_at IS NULL AND agg.completed + agg.failed > 0 THEN NOW() ELSE started_at END,
         finished_at = CASE
           WHEN agg.completed + agg.failed >= pt.total_count THEN NOW()
           ELSE finished_at END
     FROM (
       SELECT COUNT(*) FILTER (WHERE status = 'success') AS completed,
              COUNT(*) FILTER (WHERE status = 'failed') AS failed
       FROM publish_record
       WHERE task_id = $1
     ) agg
     WHERE pt.id = $1`,
    [id, status]
  );
}

export async function cancelPublishTask(id: number): Promise<void> {
  // 把 pending 状态的 record 标记为 failed（error_msg='用户取消'），并更新 task 状态
  await query(
    `UPDATE publish_record
     SET status = 'failed', error_msg = COALESCE(error_msg, '用户取消')
     WHERE task_id = $1 AND status = 'pending'`,
    [id]
  );
  await query(
    `UPDATE publish_task
     SET status = CASE
       WHEN completed_count >= total_count THEN 'completed'
       WHEN completed_count > 0 THEN 'partial'
       ELSE 'failed'
     END,
     finished_at = NOW()
     WHERE id = $1`,
    [id]
  );
}

// ============ 内容中枢：publish_record ============

/**
 * v1.9.0：为指定平台动态选择最优发布账号
 * 策略：
 * 1. 只选 status=active / health_status=normal 的发布型账号
 * 2. 连续失败 >= 3 次的账号暂时休息
 * 3. 今日仍有剩余配额（或新的一天）
 * 4. 优先选剩余配额多的 → 失败次数少的 → 最久未使用的
 */
async function selectBestAccountForPublish(
  client: PoolClient,
  platform: string,
  /**
   * v2.12.0 P4：账号池归属维度。
   *  - isXhs=false（GEO 任务）：只在 `xhs_customer_id IS NULL` 的账号里取号（不碰小红书账号池）
   *  - isXhs=true（小红书任务）：只在 `xhs_customer_id = xhsCustomerId` 的账号里取号；
   *    xhsCustomerId 为空时取不到任何账号（记录保持 pending），避免串用其他客户的账号
   */
  isXhs: boolean = false,
  xhsCustomerId?: number | null,
  /**
   * v2.12.0 P4：小红书账号类型匹配（来自笔记 `xhs_note_meta.xhs_account_type`）。
   *  - 传 `brand` / `creator`：只在该客户同类型的账号池里取号（蓝V笔记只投蓝V号）
   *  - 不传（null/undefined，历史笔记无法判定）：该客户内不限类型，保持旧行为
   */
  xhsAccountType?: 'brand' | 'creator' | null,
): Promise<number | null> {
  const params: any[] = [platform];
  let scopeSql = '';
  if (isXhs) {
    params.push(xhsCustomerId ?? null);
    scopeSql += ` AND xhs_customer_id = $${params.length}`;
    if (xhsAccountType) {
      params.push(xhsAccountType);
      scopeSql += ` AND xhs_account_type = $${params.length}`;
    }
  } else {
    scopeSql += ` AND xhs_customer_id IS NULL`;
  }
  const result = await client.query(
    `SELECT id FROM platform_auth
     WHERE platform = $1
       AND platform_type IN ('publish', 'both')
       AND status = 'active'
       AND health_status = 'normal'
       AND publish_fail_count < 3
       AND (
         publish_last_used_date IS NULL
         OR publish_last_used_date < CURRENT_DATE
         OR publish_used_today < publish_daily_limit
       )
       AND (
         COALESCE(publish_interval_sec, 0) <= 0
         OR last_used_at IS NULL
         OR last_used_at <= NOW() - make_interval(secs => publish_interval_sec)
       )
       ${scopeSql}
     ORDER BY
       (publish_daily_limit - COALESCE(
         CASE WHEN publish_last_used_date = CURRENT_DATE THEN publish_used_today ELSE 0 END,
         0
       )) DESC,
       publish_fail_count ASC,
       last_used_at ASC NULLS FIRST
     LIMIT 1`,
    params
  );
  return result.rows[0]?.id || null;
}

/**
 * v1.9.0：拉取待发布记录
 *
 * 关键改进：
 * 1. publish_record 创建时不绑定 platform_auth_id，dequeue 时才动态选号
 * 2. 选中账号后预扣 publish_used_today，实现日限额控制
 * 3. 无可用账号（配额耗尽/全部封禁）时记录保持 pending，下次有账号时自动被拉取
 * 4. 加 FOR UPDATE SKIP LOCKED 行级锁，避免并发 dequeue 拿到相同记录
 * 5. 同平台串行：每个 platform 只取 1 条最早的 pending
 */
export async function getPendingPublishRecords(limit: number, agentUserId?: number): Promise<any[]> {
  const client = await (await import('./db')).pool.connect();
  try {
    await client.query('BEGIN');
    // 1. 先回收超时的 processing 记录（Worker 崩溃后卡死的记录）
    //    v2.6.1：同时回滚预扣的 publish_used_today（避免 Worker 崩溃导致配额泄漏）
    //    原 bug：Worker 崩溃/OOM 时来不及调用 reportPublishResult，record 卡在 processing，
    //    10 分钟后被回收为 pending，但预扣的配额未回滚 → 配额被无效占用
    await client.query(
      `UPDATE platform_auth
       SET publish_used_today = GREATEST(COALESCE(publish_used_today, 0) - 1, 0)
       WHERE id IN (
         SELECT pr.platform_auth_id
         FROM publish_record pr
         WHERE pr.status = 'processing' AND pr.started_at < NOW() - INTERVAL '10 minutes'
           AND pr.platform_auth_id IS NOT NULL
       ) AND publish_last_used_date = CURRENT_DATE`
    );
    await client.query(
      `UPDATE publish_record
       SET status = 'pending', started_at = NULL, error_msg = COALESCE(error_msg, '处理超时自动回收')
       WHERE status = 'processing' AND started_at < NOW() - INTERVAL '10 minutes'`
    );
    // 1.1 修复存量数据：若 publish_task 状态为 failed/completed，但其下仍有 pending record，
    //     说明是旧版单条重试 bug 遗留，自动把这类 task 恢复为 pending。
    await client.query(
      `UPDATE publish_task
       SET status = 'pending', finished_at = NULL
       WHERE status IN ('failed', 'completed')
         AND EXISTS (SELECT 1 FROM publish_record WHERE task_id = publish_task.id AND status = 'pending')`
    );

    // 2. 选出每个平台最早的 pending record id（先不锁，仅候选）
    //    v2.5.33：修复"有账号的平台轮不到"bug——原 SQL 按 platform 字母序 + LIMIT N，
    //    导致排在前面但无可用账号的平台（如 dy offline）占用候选名额，
    //    有账号的平台（如 zh/xhs）永远轮不到。
    //    修复：LEFT JOIN platform_auth 统计可用账号数，按可用账号数降序优先排序，
    //    无账号的平台排到最后（但仍保留在候选中，避免饿死）。
    //    v3.7.11：修复"单平台账号被封后整个批次卡死"bug——原 SQL LIMIT $1 只取 N 个平台，
    //    若前 N 个平台都无账号，assignedIds 为空直接返回，其他有账号平台永远轮不到。
    //    修复：候选改为取所有有 pending 的平台（每平台 1 条），循环里跳过无账号的继续尝试。
    //    v2.5.36：支持按 agent_user_id 路由（混合模式 worker 分布式架构）
    //    v2.12.0 P4：候选按「平台 + 账号池归属」分组（小红书任务只在自己的客户账号池里取号）
    //    v2.12.0 P4+：分组再叠加「笔记账号类型」——蓝V笔记与种草笔记各自独立候选，
    //                 不会互相抢占名额，也不会串投到另一个类型的账号池
    const candidateResult = await client.query(
      `WITH candidate AS (
         SELECT pr.id, pr.platform,
                CASE WHEN COALESCE(t.writing_system, 'geo') = 'xhs' THEN true ELSE false END AS is_xhs,
                CASE WHEN COALESCE(t.writing_system, 'geo') = 'xhs' THEN t.xhs_customer_id ELSE NULL END AS xhs_cust,
                CASE WHEN COALESCE(t.writing_system, 'geo') = 'xhs' THEN m.xhs_account_type ELSE NULL END AS xhs_type
         FROM publish_record pr
         JOIN publish_task pt ON pt.id = pr.task_id
         LEFT JOIN article a ON a.id = pt.article_id
         LEFT JOIN ai_writing_task t ON t.id = a.task_id
         LEFT JOIN xhs_note_meta m ON m.article_id = a.id
         WHERE pr.status = 'pending'
           AND pt.status IN ('pending', 'processing')
           AND (pt.scheduled_at IS NULL OR pt.scheduled_at <= NOW())
           AND (pr.next_retry_at IS NULL OR pr.next_retry_at <= NOW())
           ${agentUserId ? 'AND pt.user_id = $2' : ''}
       ),
       ranked AS (
         SELECT c.id, c.platform, c.is_xhs, c.xhs_cust, c.xhs_type,
                ROW_NUMBER() OVER (PARTITION BY c.platform, c.is_xhs, c.xhs_cust, c.xhs_type ORDER BY c.id) as rn
         FROM candidate c
       )
       -- v2.5.33：统计可用账号数（与 selectBestAccountForPublish 条件一致），按可用账号数降序优先
       SELECT r.id, r.platform, r.is_xhs, r.xhs_cust, r.xhs_type,
              (SELECT COUNT(*) FROM platform_auth pa
                WHERE pa.platform = r.platform
                  AND pa.platform_type IN ('publish', 'both')
                  AND pa.status = 'active'
                  AND pa.health_status = 'normal'
                  AND pa.publish_fail_count < 3
                  AND (
                    pa.publish_last_used_date IS NULL
                    OR pa.publish_last_used_date < CURRENT_DATE
                    OR pa.publish_used_today < pa.publish_daily_limit
                  )
                  AND (
                    COALESCE(pa.publish_interval_sec, 0) <= 0
                    OR pa.last_used_at IS NULL
                    OR pa.last_used_at <= NOW() - make_interval(secs => pa.publish_interval_sec)
                  )
                  AND (
                    (r.is_xhs AND pa.xhs_customer_id = r.xhs_cust
                      AND (r.xhs_type IS NULL OR pa.xhs_account_type = r.xhs_type))
                    OR (NOT r.is_xhs AND pa.xhs_customer_id IS NULL)
                  )
              ) AS avail_count
       FROM ranked r
       WHERE r.rn = 1
       ORDER BY avail_count DESC, r.platform ASC`,
      agentUserId ? [agentUserId] : []
    );

    if (candidateResult.rows.length === 0) {
      await client.query('COMMIT');
      return [];
    }

    // 记录每条候选的账号池归属（客户 + 笔记账号类型），供加锁后取号使用
    const scopeMap = new Map<number, { isXhs: boolean; xhsCustomerId: number | null; xhsAccountType: 'brand' | 'creator' | null }>();
    for (const r of candidateResult.rows) {
      scopeMap.set(Number(r.id), {
        isXhs: !!r.is_xhs,
        xhsCustomerId: r.xhs_cust != null ? Number(r.xhs_cust) : null,
        xhsAccountType: ['brand', 'creator'].includes(String(r.xhs_type))
          ? (String(r.xhs_type) as 'brand' | 'creator')
          : null,
      });
    }

    const candidateIds = candidateResult.rows.map((r: any) => r.id);

    // 3. 对候选记录加锁（SKIP LOCKED 避免等待其他 Worker）
    const lockedResult = await client.query(
      `SELECT id, platform FROM publish_record
       WHERE id = ANY($1::int[]) AND status = 'pending'
       FOR UPDATE SKIP LOCKED`,
      [candidateIds]
    );

    // 4. 为每个成功加锁的记录选择账号并预扣配额
    //    v3.7.11：修复"无账号平台占用候选名额"bug——原代码无账号时 continue 但不补充新候选，
    //    且 assignedIds 为空时直接返回空数组。现改为：循环遍历所有候选，跳过无账号的继续尝试，
    //    直到 assignedIds 达到 limit 或候选耗尽。
    const assignedIds: number[] = [];
    for (const row of lockedResult.rows) {
      if (assignedIds.length >= limit) break;  // v3.7.11：达到 limit 后停止
      // v2.12.0 P4：按该记录的账号池归属取号（小红书任务只用自己的客户账号池，并按笔记类型匹配同类型账号）
      const scope = scopeMap.get(Number(row.id)) || { isXhs: false, xhsCustomerId: null, xhsAccountType: null };
      const authId = await selectBestAccountForPublish(client, row.platform, scope.isXhs, scope.xhsCustomerId, scope.xhsAccountType);
      if (!authId) {
        // 无可用账号：保持 pending，本次不拉取，继续尝试下一个候选
        continue;
      }
      // 预扣配额
      await client.query(
        `UPDATE platform_auth
         SET publish_used_today = CASE
               WHEN publish_last_used_date < CURRENT_DATE OR publish_last_used_date IS NULL THEN 1
               ELSE publish_used_today + 1
             END,
             publish_last_used_date = CURRENT_DATE,
             last_used_at = NOW()
         WHERE id = $1`,
        [authId]
      );
      // 绑定账号
      await client.query(
        `UPDATE publish_record
         SET platform_auth_id = $1, assigned_from = 'auto'
         WHERE id = $2`,
        [authId, row.id]
      );
      assignedIds.push(row.id);
    }

    if (assignedIds.length === 0) {
      await client.query('COMMIT');
      return [];
    }

    // 5. 读取完整记录并返回
    const result = await client.query(
      `SELECT
         pr.id, pr.task_id, pr.platform, pr.platform_auth_id,
         pt.article_id, pt.user_id, pt.scheduled_at,
         a.title as article_title,
         a.content_html as article_content,
         a.tags as article_tags,
         a.cover_image_url as article_cover,
         pa.storage_state as account_storage_state,
         pa.account_name as account_name,
         pa.publish_mode as account_publish_mode
       FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       LEFT JOIN article a ON a.id = pt.article_id
       LEFT JOIN platform_auth pa ON pa.id = pr.platform_auth_id
       WHERE pr.id = ANY($1::int[])
       FOR UPDATE OF pr SKIP LOCKED`,
      [assignedIds]
    );

    // 6. 立即标记为 processing
    await client.query(
      `UPDATE publish_record SET status = 'processing', started_at = NOW()
       WHERE id = ANY($1::int[]) AND status = 'pending'`,
      [assignedIds]
    );

    await client.query('COMMIT');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * v1.9.0：更新发布结果
 * 核心改进：
 * 1. 支持 error_type 区分错误类型
 * 2. 账号类错误（banned/login_expired/limited）自动回滚配额、更新账号健康状态、并将 record 重新排队换号重试
 * 3. 非账号类错误/超过最大重试次数时最终标记失败
 * 4. 成功/失败时更新 publish_account_stats 统计
 */
export async function updatePublishRecordResult(
  id: number,
  result: {
    status: string;
    article_id_on_platform?: string;
    platform_url?: string;
    error_msg?: string;
    error_type?: string; // account_banned / account_login_expired / account_limited / content_error / platform_error / unknown
  }
): Promise<{ status: string; retry_queued: boolean }> {
  const MAX_RETRY = 3;
  const isAccountError = ['account_banned', 'account_login_expired', 'account_limited'].includes(result.error_type || '');

  return withTransaction(async (client: PoolClient) => {
    // 1. 查询当前 record 和关联账号
    // v1.9.3 修复：publish_task 表无 platform 列（只有 target_platforms 数组），改用 pr.platform
    const recordResult = await client.query(
      `SELECT pr.*, pa.id as auth_id, pa.platform as auth_platform
       FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       LEFT JOIN platform_auth pa ON pa.id = pr.platform_auth_id
       WHERE pr.id = $1`,
      [id]
    );
    const record = recordResult.rows[0];
    if (!record) {
      throw new Error(`publish_record ${id} 不存在`);
    }

    const authId = record.platform_auth_id;
    const platform = record.platform;
    const today = new Date().toISOString().slice(0, 10);

    // 2. 成功处理
    if (result.status === 'success') {
      await client.query(
        `UPDATE publish_record
         SET status = 'success',
             article_id_on_platform = $2,
             platform_url = $3,
             error_msg = NULL,
             published_at = NOW(),
             started_at = COALESCE(started_at, NOW())
         WHERE id = $1`,
        [id, result.article_id_on_platform || null, result.platform_url || null]
      );
      // 累计成功统计
      if (authId) {
        await client.query(
          `INSERT INTO publish_account_stats (platform_auth_id, platform, publish_date, success_count)
           VALUES ($1, $2, $3, 1)
           ON CONFLICT (platform_auth_id, publish_date) DO UPDATE SET success_count = publish_account_stats.success_count + 1`,
          [authId, platform, today]
        );
      }
      return { status: 'success', retry_queued: false };
    }

    // 3. 失败处理
    const currentRetry = record.retry_count || 0;
    // v1.10：账号可配置重试上限与发布间隔，未配置时沿用全局上限
    let maxRetry = MAX_RETRY;
    let retryDelaySec = 30;
    if (authId) {
      const cfgRes = await client.query(
        `SELECT publish_retry_max, publish_interval_sec FROM platform_auth WHERE id = $1`,
        [authId]
      );
      const cfg = cfgRes.rows[0];
      if (cfg) {
        const cfgMax = Number(cfg.publish_retry_max);
        if (Number.isFinite(cfgMax)) maxRetry = Math.max(0, Math.min(10, cfgMax));
        const cfgInterval = Number(cfg.publish_interval_sec);
        if (Number.isFinite(cfgInterval)) retryDelaySec = Math.max(30, cfgInterval);
      }
    }
    const canRetry = isAccountError && currentRetry < maxRetry;

    if (canRetry) {
      // 3.1 账号类错误且未超重试次数：回滚配额、更新账号状态、record 重新排队
      if (authId) {
        // 回滚今日配额
        await client.query(
          `UPDATE platform_auth
           SET publish_used_today = GREATEST(COALESCE(publish_used_today, 0) - 1, 0)
           WHERE id = $1 AND publish_last_used_date = CURRENT_DATE`,
          [authId]
        );
        // 更新账号健康状态
        if (result.error_type === 'account_banned') {
          await client.query(
            `UPDATE platform_auth SET health_status = 'banned', publish_last_fail_at = NOW() WHERE id = $1`,
            [authId]
          );
        } else if (result.error_type === 'account_login_expired') {
          await client.query(
            `UPDATE platform_auth SET health_status = 'offline', publish_last_fail_at = NOW() WHERE id = $1`,
            [authId]
          );
        } else if (result.error_type === 'account_limited') {
          await client.query(
            `UPDATE platform_auth
             SET publish_fail_count = publish_fail_count + 1,
                 publish_last_fail_at = NOW()
             WHERE id = $1`,
            [authId]
          );
        }
      }
      // record 清空账号、状态回 pending、重试次数+1；按账号发布间隔延迟重试
      await client.query(
        `UPDATE publish_record
         SET status = 'pending',
             platform_auth_id = NULL,
             retry_count = retry_count + 1,
             error_msg = $2,
             started_at = NULL,
             published_at = NULL,
             next_retry_at = NOW() + make_interval(secs => $3::int)
         WHERE id = $1`,
        [id, `[重试 ${currentRetry + 1}/${maxRetry}] ${result.error_msg || ''}`.slice(0, 500), retryDelaySec]
      );
      return { status: 'pending', retry_queued: true };
    }

    // 3.2 非账号类错误或超过重试次数：最终失败
    await client.query(
      `UPDATE publish_record
       SET status = 'failed',
           error_msg = $2,
           started_at = COALESCE(started_at, NOW())
       WHERE id = $1`,
      [id, result.error_msg || null]
    );
    if (authId) {
      // v2.6.1：发布失败时回滚预扣的 publish_used_today（用户要求"只有成功才消耗日配额"）
      //   原 bug：dequeue 时立即预扣配额，但非账号类错误最终失败时不回滚，
      //   导致内容审核拦截/超时/平台错误等场景白白消耗配额，账号当日能发的文章数被无效占用
      await client.query(
        `UPDATE platform_auth
         SET publish_used_today = GREATEST(COALESCE(publish_used_today, 0) - 1, 0)
         WHERE id = $1 AND publish_last_used_date = CURRENT_DATE`,
        [authId]
      );
      await client.query(
        `INSERT INTO publish_account_stats (platform_auth_id, platform, publish_date, fail_count)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (platform_auth_id, publish_date) DO UPDATE SET fail_count = publish_account_stats.fail_count + 1`,
        [authId, platform, today]
      );
      // 账号类错误即使最终失败，也更新账号状态供人工排查
      if (result.error_type === 'account_banned') {
        await client.query(`UPDATE platform_auth SET health_status = 'banned', publish_last_fail_at = NOW() WHERE id = $1`, [authId]);
      } else if (result.error_type === 'account_login_expired') {
        await client.query(`UPDATE platform_auth SET health_status = 'offline', publish_last_fail_at = NOW() WHERE id = $1`, [authId]);
      } else if (result.error_type === 'account_limited') {
        await client.query(`UPDATE platform_auth SET publish_fail_count = publish_fail_count + 1, publish_last_fail_at = NOW() WHERE id = $1`, [authId]);
      }
    }
    return { status: 'failed', retry_queued: false };
  });
}

/**
 * v1.8.4：标记 publish_record 开始处理
 *
 * 关键修复：把 status 从 'pending' 改为 'processing'，避免 publishWorker 30s 轮询时重复拉取同一条记录。
 * 原实现只更新 started_at 不更新 status，导致 dequeue SQL 的 `WHERE status='pending'` 仍能匹配到正在处理的记录。
 *
 * 同时回收超时的 processing 记录：started_at 超过 10 分钟且仍为 processing 的，重置为 pending。
 */
export async function markPublishRecordStarted(id: number): Promise<void> {
  // 1. 回收超时的 processing 记录（Worker 崩溃后卡死的记录）
  await query(
    `UPDATE publish_record
     SET status = 'pending', started_at = NULL, error_msg = COALESCE(error_msg, '处理超时自动回收')
     WHERE id = $1 AND status = 'processing' AND started_at < NOW() - INTERVAL '10 minutes'`,
    [id]
  );
  // 2. 原子地把 pending → processing（只有 status 仍为 pending 才会成功）
  await query(
    `UPDATE publish_record SET status = 'processing', started_at = NOW()
     WHERE id = $1 AND status = 'pending'`,
    [id]
  );
}

export async function getPublishRecordsByTask(taskId: number): Promise<any[]> {
  const result = await query(
    `SELECT pr.*,
            pa.account_name,
            pa.avatar_url
     FROM publish_record pr
     LEFT JOIN platform_auth pa ON pa.id = pr.platform_auth_id
     WHERE pr.task_id = $1
     ORDER BY pr.id ASC`,
    [taskId]
  );
  return result.rows;
}

/**
 * 重置发布记录为 pending（用于重试失败的记录）
 * 支持：单条记录重试 / 按任务批量重试
 */
export async function retryPublishRecords(
  taskId?: number,
  recordId?: number
): Promise<{ reset_count: number }> {
  if (recordId) {
    // 单条记录重试（支持重置 failed/login_expired/completed 状态，completed 用于误判重发）
    const result = await query(
      `UPDATE publish_record
       SET status = 'pending',
           error_msg = NULL,
           started_at = NULL,
           published_at = NULL
       WHERE id = $1 AND status IN ('failed', 'login_expired', 'completed')`,
      [recordId]
    );
    // 修复 v1.7.28：单条重试也必须把关联的 publish_task 状态恢复为 pending，
    // 否则 dequeue SQL 的 pt.status IN ('pending','processing') 条件不满足，Worker 永远拉不到。
    // （之前仅按 taskId 批量重试和按 batch_id 重试会更新 task 状态，单条重试漏了）
    if ((result.rowCount || 0) > 0) {
      await query(
        `UPDATE publish_task
         SET status = 'pending', finished_at = NULL
         WHERE id IN (SELECT task_id FROM publish_record WHERE id = $1)
           AND status IN ('failed', 'completed')`,
        [recordId]
      );
    }
    return { reset_count: result.rowCount || 0 };
  }
  if (taskId) {
    // 按任务批量重试（支持重置 failed/login_expired/completed 状态）
    const result = await query(
      `UPDATE publish_record
       SET status = 'pending',
           error_msg = NULL,
           started_at = NULL,
           published_at = NULL
       WHERE task_id = $1 AND status IN ('failed', 'login_expired', 'completed')`,
      [taskId]
    );
    // 同时把任务状态恢复为 pending
    await query(
      `UPDATE publish_task SET status = 'pending' WHERE id = $1 AND status IN ('failed', 'completed')`,
      [taskId]
    );
    return { reset_count: result.rowCount || 0 };
  }
  return { reset_count: 0 };
}

/**
 * v1.7.4：按 batch_id 批量重试
 * 重置该批次下所有 publish_task 关联的 failed/login_expired 记录为 pending
 * 同时把 publish_task 状态从 failed/completed 恢复为 pending
 */
export async function retryPublishRecordsByBatch(
  userId: number,
  batchId: string
): Promise<{ reset_count: number }> {
  // v2.5.33：userId <= 0（管理员未指定客户）时不按 user_id 过滤
  const userClause = userId > 0 ? `AND pt.user_id = $1` : '';
  const params = userId > 0 ? [userId, batchId] : [batchId];
  const batchParamIdx = userId > 0 ? 2 : 1;
  // 1. 重置 publish_record（限定当前用户 + batch_id，防越权）
  const recordResult = await query(
    `UPDATE publish_record pr
     SET status = 'pending',
         error_msg = NULL,
         started_at = NULL,
         published_at = NULL
     FROM publish_task pt
     WHERE pr.task_id = pt.id
       AND pt.batch_id = $${batchParamIdx}
       ${userClause}
       AND pr.status IN ('failed', 'login_expired')`,
    params
  );
  // 2. 把 publish_task 从 failed/completed 恢复为 pending
  const taskUserClause = userId > 0 ? `AND user_id = $1` : '';
  await query(
    `UPDATE publish_task
     SET status = 'pending'
     WHERE batch_id = $${batchParamIdx}
       ${taskUserClause}
       AND status IN ('failed', 'completed')`,
    params
  );
  return { reset_count: recordResult.rowCount || 0 };
}

/**
 * v1.8.4：按 batch_id 聚合的发布任务列表（一级聚合视图）
 *
 * 同一次「新建发布任务」动作生成的所有 publish_task 共享一个 batch_id（UUID），
 * 聚合为一行显示。这样每次创建是一个独立条目，不会因写作任务相同而合并。
 *
 * 聚合规则：
 * - total_count = SUM(publish_task.total_count)  即文章×平台总数
 * - completed_count = SUM(publish_task.completed_count)
 * - failed_count = SUM(publish_task.failed_count)
 * - article_count = COUNT(DISTINCT publish_task.article_id)  即文章数
 * - status = 聚合状态：任一 processing → processing；否则按 paused/pending/partial/failed/completed 优先级
 *
 * 关联写作任务名是为了显示方便（一个批次可能涉及多个写作任务的文章，取第一个非空的写作任务名）。
 */
export async function getPublishTasksGroupedByBatch(
  userId: number,
  page = 1,
  pageSize = 20,
  autoGenerated?: boolean
): Promise<{ list: any[]; total: number }> {
  const offset = (page - 1) * pageSize;
  // v2.1.2：userId <= 0 时不按 user_id 过滤
  const where: string[] = ['pt.batch_id IS NOT NULL'];
  const params: any[] = [];
  let idx = 1;
  if (userId > 0) {
    where.push(`pt.user_id = $1`);
    params.push(userId);
    idx = 2;
  }
  if (autoGenerated === true) {
    where.push(`pt.auto_generated = true`);
  } else if (autoGenerated === false) {
    where.push(`(pt.auto_generated = false OR pt.auto_generated IS NULL)`);
  }
  const whereClause = where.join(' AND ');
  // 计数：batch_id 分组数
  const totalResult = await query(
    `SELECT COUNT(DISTINCT pt.batch_id) as total
     FROM publish_task pt
     WHERE ${whereClause}`,
    params
  );
  // 列表：按 batch_id 聚合
  const result = await query(
    `SELECT
       pt.batch_id,
       bool_or(pt.auto_generated) as auto_generated,
       COUNT(DISTINCT pt.id) as publish_task_count,
       COUNT(DISTINCT pt.article_id) as article_count,
       SUM(pt.total_count) as total_count,
       SUM(pt.completed_count) as completed_count,
       SUM(pt.failed_count) as failed_count,
       MIN(pt.create_time) as create_time,
       MAX(pt.finished_at) as finished_at,
       MIN(pt.scheduled_at) as scheduled_at,
       bool_or(pt.status = 'processing') as has_processing,
       bool_or(pt.status = 'paused') as has_paused,
       bool_or(pt.status = 'pending') as has_pending,
       bool_or(pt.status = 'failed') as has_failed,
       bool_or(pt.status = 'completed') as all_completed,
       array_agg(DISTINCT unnested_platform) FILTER (WHERE unnested_platform IS NOT NULL) as platforms,
       array_agg(DISTINCT a.task_id) FILTER (WHERE a.task_id IS NOT NULL) as writing_task_ids,
       MAX(wt.task_name) as writing_task_name
     FROM publish_task pt
     JOIN article a ON a.id = pt.article_id
     LEFT JOIN ai_writing_task wt ON wt.id = a.task_id
     LEFT JOIN LATERAL unnest(pt.target_platforms) as unnested_platform ON true
     WHERE ${whereClause}
     GROUP BY pt.batch_id
     ORDER BY MIN(pt.create_time) DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset]
  );

  // 计算聚合状态
  const list = result.rows.map((row: any) => {
    let status: string;
    if (row.has_processing) {
      status = 'processing';
    } else if (row.has_paused && row.has_pending) {
      status = 'partial_paused';
    } else if (row.has_paused) {
      status = 'paused';
    } else if (row.has_pending) {
      status = 'pending';
    } else if (row.has_failed && row.completed_count > 0) {
      status = 'partial';
    } else if (row.has_failed) {
      status = 'failed';
    } else if (row.all_completed) {
      status = 'completed';
    } else {
      status = 'pending';
    }
    // writing_task_ids 取第一个作为展示用 writing_task_id
    const writingTaskId = Array.isArray(row.writing_task_ids) && row.writing_task_ids.length > 0
      ? row.writing_task_ids[0]
      : null;
    return {
      ...row,
      batch_id: row.batch_id,
      writing_task_id: writingTaskId,
      writing_task_ids: row.writing_task_ids || [],
      total_count: parseInt(row.total_count) || 0,
      completed_count: parseInt(row.completed_count) || 0,
      failed_count: parseInt(row.failed_count) || 0,
      publish_task_count: parseInt(row.publish_task_count) || 0,
      article_count: parseInt(row.article_count) || 0,
      platforms: row.platforms || [],
      status,
    };
  });

  return {
    list,
    total: parseInt(totalResult.rows[0].total) || 0,
  };
}

/**
 * v1.8.4：获取一个批次下的所有 publish_task（二级详情视图）
 */
export async function getPublishTasksByBatch(
  userId: number,
  batchId: string
): Promise<any[]> {
  // v2.5.33：userId <= 0（管理员未指定客户）时不按 user_id 过滤，与一级聚合视图行为一致
  const userClause = userId > 0 ? `AND pt.user_id = $1` : '';
  const params = userId > 0 ? [userId, batchId] : [batchId];
  const result = await query(
    `SELECT pt.*,
            a.title as article_title,
            a.core_keyword as article_keyword,
            a.target_platform as article_target_platform,
            a.task_id as writing_task_id
     FROM publish_task pt
     JOIN article a ON a.id = pt.article_id
     WHERE pt.batch_id = $${userId > 0 ? 2 : 1} ${userClause}
     ORDER BY pt.id ASC`,
    params
  );
  return result.rows;
}

/**
 * v1.8.4：暂停发布任务
 *
 * 把 publish_task.status 置为 'paused'，dequeue SQL 的 `pt.status IN ('pending','processing')`
 * 天然过滤掉 paused，Worker 不再消费该任务的新 record。
 *
 * 注意：已被 Worker 拉走正在处理的 record 不会被中止（Worker 内部继续执行），
 * 但完成后回写时不会再触发新一轮消费。
 */
export async function pausePublishTask(id: number): Promise<void> {
  await query(
    `UPDATE publish_task
     SET status = 'paused'
     WHERE id = $1 AND status IN ('pending', 'processing')`,
    [id]
  );
}

/**
 * v1.8.4：恢复暂停的发布任务
 *
 * 把 'paused' 状态恢复为 'pending'（如果有未完成的 record）
 * 或保持原状态（如果已全部完成）。
 */
export async function resumePublishTask(id: number): Promise<void> {
  await query(
    `UPDATE publish_task
     SET status = CASE
       WHEN completed_count + failed_count >= total_count THEN
         CASE WHEN completed_count = 0 THEN 'failed'
              WHEN failed_count = 0 THEN 'completed'
              ELSE 'partial' END
       ELSE 'pending'
     END
     WHERE id = $1 AND status = 'paused'`,
    [id]
  );
}

/**
 * v1.8.4：批量暂停/恢复（按 batch_id）
 *
 * 对该批次下所有 publish_task 执行操作。
 */
export async function batchPauseResumeByBatch(
  userId: number,
  batchId: string,
  action: 'pause' | 'resume'
): Promise<{ affected: number }> {
  // v2.5.33：userId <= 0（管理员未指定客户）时不按 user_id 过滤
  const userClause = userId > 0 ? `AND user_id = $1` : '';
  const params = userId > 0 ? [userId, batchId] : [batchId];
  const batchParamIdx = userId > 0 ? 2 : 1;
  if (action === 'pause') {
    const result = await query(
      `UPDATE publish_task
       SET status = 'paused'
       WHERE batch_id = $${batchParamIdx}
         ${userClause}
         AND status IN ('pending', 'processing')`,
      params
    );
    return { affected: result.rowCount || 0 };
  } else {
    const result = await query(
      `UPDATE publish_task
       SET status = CASE
         WHEN completed_count + failed_count >= total_count THEN
           CASE WHEN completed_count = 0 THEN 'failed'
                WHEN failed_count = 0 THEN 'completed'
                ELSE 'partial' END
         ELSE 'pending'
       END
       WHERE batch_id = $${batchParamIdx}
         ${userClause}
         AND status = 'paused'`,
      params
    );
    return { affected: result.rowCount || 0 };
  }
}

/**
 * v1.8.4：删除发布任务（级联清理 publish_record）
 *
 * 顺序：
 * 1. DELETE publish_record WHERE task_id = $1
 * 2. DELETE publish_task WHERE id = $1
 *
 * 注意：article 不删除，因为文章本身属于写作任务，发布任务只是引用。
 */
export async function deletePublishTask(id: number): Promise<void> {
  await query(`DELETE FROM publish_record WHERE task_id = $1`, [id]);
  await query(`DELETE FROM publish_task WHERE id = $1`, [id]);
}

/**
 * v3.7.11：立即执行发布任务（调试用）
 *
 * 用于调试发布流程：跳过 scheduled_at 定时延后，把 publish_task 和其下
 * publish_record 重置为可被 Worker 立即拉取的状态。
 *
 * 处理逻辑：
 * 1. 清空 scheduled_at（设为 NULL，让 dequeue 的 scheduled_at <= NOW() 条件立即满足）
 * 2. 把 publish_task 状态从任意非 completed 状态改为 pending（包括 paused/failed/partial）
 * 3. 重置所有 failed/login_expired 的 publish_record 为 pending
 * 4. 不重置已 completed 的 record（避免重复发布）
 *
 * 返回 reset_count = 重置的 record 条数，便于前端提示。
 */
export async function runPublishTaskNow(id: number): Promise<{ reset_count: number; task_status: string }> {
  // 1. 清空 scheduled_at + 把 publish_task 改为 pending（含 paused/failed/partial）
  await query(
    `UPDATE publish_task
     SET scheduled_at = NULL,
         status = 'pending',
         finished_at = NULL
     WHERE id = $1
       AND status NOT IN ('completed')`,
    [id]
  );

  // 2. 重置 failed/login_expired 的 publish_record 为 pending（已 completed 的不动）
  const result = await query(
    `UPDATE publish_record
     SET status = 'pending',
         error_msg = NULL,
         started_at = NULL,
         published_at = NULL
     WHERE task_id = $1 AND status IN ('failed', 'login_expired')`,
    [id]
  );

  // 3. 查询最终状态（用于返回）
  const taskRow = await query(
    `SELECT status FROM publish_task WHERE id = $1`,
    [id]
  );
  const taskStatus = taskRow.rows.length > 0 ? taskRow.rows[0].status : 'unknown';

  return { reset_count: result.rowCount || 0, task_status: taskStatus };
}

/**
 * v3.7.11：诊断发布任务卡住原因
 *
 * 分析该 task 下所有 pending/processing record，按 platform 分组，
 * 找出每个平台卡住的具体原因（无账号/账号封禁/掉线/配额满/Worker 卡死）。
 *
 * 返回结构化诊断信息，前端在详情页顶部显示 Alert 提示用户。
 */
export async function diagnosePublishTask(
  taskId: number
): Promise<{
  has_pending: boolean;
  has_processing: boolean;
  pending_count: number;
  processing_count: number;
  stuck_platforms: Array<{
    platform: string;
    pending_count: number;
    reason: string;
    detail: string;
  }>;
  processing_stuck_count: number;
  summary: string;
} | null> {
  // 1. 统计 pending/processing 数量
  const statsResult = await query(
    `SELECT
       status,
       COUNT(*)::int AS cnt
     FROM publish_record
     WHERE task_id = $1 AND status IN ('pending', 'processing')
     GROUP BY status`,
    [taskId]
  );

  let pendingCount = 0;
  let processingCount = 0;
  for (const row of statsResult.rows) {
    if (row.status === 'pending') pendingCount = row.cnt;
    if (row.status === 'processing') processingCount = row.cnt;
  }

  // 没有 pending/processing，无需诊断
  if (pendingCount === 0 && processingCount === 0) {
    return null;
  }

  // 2. 按 platform 分组统计 pending record
  const pendingByPlatform = await query(
    `SELECT platform, COUNT(*)::int AS cnt
     FROM publish_record
     WHERE task_id = $1 AND status = 'pending'
     GROUP BY platform
     ORDER BY cnt DESC`,
    [taskId]
  );

  const stuckPlatforms: Array<{
    platform: string;
    pending_count: number;
    reason: string;
    detail: string;
  }> = [];

  // 3. 对每个 pending platform 查可用账号
  for (const row of pendingByPlatform.rows) {
    const platform = row.platform;
    const cnt = row.cnt;

    // 查该平台所有发布账号的状态分布
    const accountsResult = await query(
      `SELECT
         id,
         account_name,
         health_status,
         publish_fail_count,
         publish_used_today,
         publish_daily_limit,
         publish_last_used_date,
         status
       FROM platform_auth
       WHERE platform = $1
         AND platform_type IN ('publish', 'both')`,
      [platform]
    );

    if (accountsResult.rows.length === 0) {
      stuckPlatforms.push({
        platform,
        pending_count: cnt,
        reason: 'no_account',
        detail: '该平台未配置任何发布账号',
      });
      continue;
    }

    // 统计可用账号（与 dequeue 的 selectBestAccountForPublish 条件一致）
    const available = accountsResult.rows.filter((a: any) =>
      a.status === 'active' &&
      a.health_status === 'normal' &&
      a.publish_fail_count < 3 &&
      (a.publish_last_used_date === null ||
       a.publish_last_used_date < new Date().toISOString().slice(0, 10) ||
       a.publish_used_today < a.publish_daily_limit)
    );

    if (available.length > 0) {
      // 有可用账号但仍在 pending——可能是 Worker 未运行或同平台锁卡住
      stuckPlatforms.push({
        platform,
        pending_count: cnt,
        reason: 'worker_stuck',
        detail: `有 ${available.length} 个可用账号，但 Worker 未拉取（可能未运行/同平台锁卡住 5 分钟/轮询间隔 30 秒）`,
      });
    } else {
      // 无可用账号——分析具体原因
      const banned = accountsResult.rows.filter((a: any) => a.health_status === 'banned');
      const offline = accountsResult.rows.filter((a: any) => a.health_status === 'offline');
      const quotaFull = accountsResult.rows.filter((a: any) =>
        a.health_status === 'normal' &&
        a.publish_fail_count < 3 &&
        a.publish_last_used_date !== null &&
        a.publish_last_used_date >= new Date().toISOString().slice(0, 10) &&
        a.publish_used_today >= a.publish_daily_limit
      );
      const inactive = accountsResult.rows.filter((a: any) => a.status !== 'active');
      const failLimited = accountsResult.rows.filter((a: any) => a.publish_fail_count >= 3);

      const reasons: string[] = [];
      if (banned.length > 0) reasons.push(`${banned.length} 个账号被封禁`);
      if (offline.length > 0) reasons.push(`${offline.length} 个账号掉线`);
      if (quotaFull.length > 0) reasons.push(`${quotaFull.length} 个账号今日配额已满`);
      if (failLimited.length > 0) reasons.push(`${failLimited.length} 个账号失败次数超限`);
      if (inactive.length > 0) reasons.push(`${inactive.length} 个账号已停用`);

      stuckPlatforms.push({
        platform,
        pending_count: cnt,
        reason: banned.length > 0 ? 'account_banned'
          : offline.length > 0 ? 'account_offline'
          : quotaFull.length > 0 ? 'quota_exhausted'
          : 'no_available_account',
        detail: reasons.length > 0 ? reasons.join('，') : '无可用账号（原因未知）',
      });
    }
  }

  // 4. 检查 processing 是否超时未回收（>10 分钟）
  const processingStuckResult = await query(
    `SELECT COUNT(*)::int AS cnt
     FROM publish_record
     WHERE task_id = $1
       AND status = 'processing'
       AND started_at < NOW() - INTERVAL '10 minutes'`,
    [taskId]
  );
  const processingStuckCount = processingStuckResult.rows[0]?.cnt || 0;

  // 5. 生成总结
  let summary = '';
  if (processingStuckCount > 0) {
    summary = `${processingStuckCount} 条记录处理中超时（>10 分钟未完成），Worker 可能已崩溃，等待自动回收后重新拉取`;
  } else if (stuckPlatforms.length > 0) {
    const noAccountPlatforms = stuckPlatforms.filter(p => p.reason !== 'worker_stuck');
    const workerStuckPlatforms = stuckPlatforms.filter(p => p.reason === 'worker_stuck');

    if (noAccountPlatforms.length > 0) {
      const names = noAccountPlatforms.map(p => `${p.platform}(${p.pending_count}条)`).join('、');
      summary = `${pendingCount} 条记录等待中：${names} 无可用账号，请恢复账号后点击「重试失败记录」或「立即执行」`;
    } else if (workerStuckPlatforms.length > 0) {
      summary = `${pendingCount} 条记录等待中：账号可用，Worker 可能未运行或同平台锁卡住（5 分钟超时后自动继续）`;
    }
  } else if (processingCount > 0) {
    summary = `${processingCount} 条记录处理中，等待 Worker 完成执行`;
  }

  return {
    has_pending: pendingCount > 0,
    has_processing: processingCount > 0,
    pending_count: pendingCount,
    processing_count: processingCount,
    stuck_platforms: stuckPlatforms,
    processing_stuck_count: processingStuckCount,
    summary,
  };
}

/**
 * v3.7.11：按 batch_id 立即执行发布任务（调试用）
 *
 * 与 runPublishTaskNow 类似，但作用于整个批次：
 * 1. 清空该批次下所有 publish_task 的 scheduled_at
 * 2. 把 publish_task 状态从非 completed 改为 pending
 * 3. 重置 failed/login_expired 的 publish_record 为 pending
 */
export async function runPublishTaskNowByBatch(
  userId: number,
  batchId: string
): Promise<{ reset_count: number; affected_tasks: number }> {
  // v2.5.33：userId <= 0（管理员未指定客户）时不按 user_id 过滤
  const userClause = userId > 0 ? `AND user_id = $1` : '';
  const params = userId > 0 ? [userId, batchId] : [batchId];
  const batchParamIdx = userId > 0 ? 2 : 1;

  // 1. 清空 scheduled_at + 把 publish_task 改为 pending
  const taskResult = await query(
    `UPDATE publish_task
     SET scheduled_at = NULL,
         status = 'pending',
         finished_at = NULL
     WHERE batch_id = $${batchParamIdx}
       ${userClause}
       AND status NOT IN ('completed')`,
    params
  );

  // 2. 重置 failed/login_expired 的 publish_record 为 pending
  const recordResult = await query(
    `UPDATE publish_record pr
     SET status = 'pending',
         error_msg = NULL,
         started_at = NULL,
         published_at = NULL
     FROM publish_task pt
     WHERE pr.task_id = pt.id
       AND pt.batch_id = $${batchParamIdx}
       ${userClause}
       AND pr.status IN ('failed', 'login_expired')`,
    params
  );

  return {
    reset_count: recordResult.rowCount || 0,
    affected_tasks: taskResult.rowCount || 0,
  };
}

/**
 * v1.8.4：批量删除（按 batch_id）
 *
 * 删除该批次下所有 publish_task 及其 publish_record。
 */
export async function batchDeleteByBatch(
  userId: number,
  batchId: string
): Promise<{ deleted: number }> {
  // v2.5.33：userId <= 0（管理员未指定客户）时不按 user_id 过滤
  const userClause = userId > 0 ? `AND user_id = $1` : '';
  const params = userId > 0 ? [userId, batchId] : [batchId];
  const batchParamIdx = userId > 0 ? 2 : 1;
  // 查出该批次下所有 publish_task.id
  const idsResult = await query(
    `SELECT id FROM publish_task WHERE batch_id = $${batchParamIdx} ${userClause}`,
    params
  );
  const ids = idsResult.rows.map((r: any) => r.id);
  if (ids.length === 0) return { deleted: 0 };

  // 批量删除 publish_record 和 publish_task
  await query(`DELETE FROM publish_record WHERE task_id = ANY($1::int[])`, [ids]);
  await query(`DELETE FROM publish_task WHERE id = ANY($1::int[])`, [ids]);
  return { deleted: ids.length };
}

// ============ 内容中枢：发布型账号管理（platform_auth 改造） ============

/**
 * 获取发布型账号列表
 * @param userId 当前登录用户 ID
 * @param poolType 'public'=公共池(user_id IS NULL), 'private'=私有池(user_id = customerId), 'all'=全部
 * @param customerId 当 poolType='private' 时指定客户 ID
 */
export async function getPublishAccounts(
  userId: number,
  poolType: 'public' | 'private' | 'all' = 'all',
  customerId?: number,
  /**
   * v2.12.0 P4：按小红书客户过滤。
   *  - 传数字：只返回该小红书客户的账号（小红书板块专用；此时忽略 poolType）
   *  - 不传（undefined/null）：走 GEO 原有逻辑，并**排除**小红书专属账号，避免两套账号串台
   */
  xhsCustomerId?: number | null,
  /**
   * v2.12.0 P4：小红书账号类型过滤（`brand` 蓝V官号 / `creator` 种草达人）。
   * 一个客户可同时拥有两种账号池，仅在 xhsCustomerId 传入时生效；不传则返回该客户全部账号。
   */
  xhsAccountType?: 'brand' | 'creator' | null,
): Promise<any[]> {
  let sql = `SELECT pa.id, pa.user_id, pa.xhs_customer_id, pa.xhs_account_type, pa.platform, pa.account_name, pa.avatar_url,
            pa.status, pa.health_status, pa.last_used_at,
            pa.platform_type, pa.created_at, pa.updated_at,
            pa.expires_at, pa.proxy_id, pp.name AS proxy_name,
            pa.publish_daily_limit, pa.publish_used_today, pa.publish_last_used_date,
            pa.publish_mode, pa.publish_fail_count, pa.publish_last_fail_at
     FROM platform_auth pa
     LEFT JOIN proxy_pool pp ON pa.proxy_id = pp.id
     WHERE pa.platform_type IN ('publish', 'both')`;
  const params: any[] = [];
  if (xhsCustomerId != null) {
    params.push(Number(xhsCustomerId));
    sql += ` AND pa.xhs_customer_id = $${params.length}`;
    if (xhsAccountType) {
      params.push(xhsAccountType);
      sql += ` AND pa.xhs_account_type = $${params.length}`;
    }
  } else {
    sql += ` AND pa.xhs_customer_id IS NULL`;
    if (poolType === 'public') {
      sql += ` AND pa.user_id IS NULL`;
    } else if (poolType === 'private') {
      if (customerId == null) {
        // 未指定客户时返回所有私有账号（user_id IS NOT NULL）
        sql += ` AND pa.user_id IS NOT NULL`;
      } else {
        params.push(String(customerId));
        sql += ` AND pa.user_id = $${params.length}`;
      }
    }
  }
  sql += ` ORDER BY pa.platform ASC, pa.created_at DESC`;
  const result = await query(sql, params);
  return result.rows;
}

export async function createPublishAccount(data: {
  user_id: number | null;
  platform: string;
  account_name: string;
  storage_state: any;
  avatar_url?: string;
  expires_at?: string;
  /** v2.12.0 P4：小红书账号归属的小红书客户（非小红书账号传 null/不传） */
  xhs_customer_id?: number | null;
  /** v2.12.0 P4：小红书账号类型（brand 蓝V官号 / creator 种草达人），非小红书账号不传 */
  xhs_account_type?: 'brand' | 'creator' | null;
}): Promise<number> {
  const result = await query(
    `INSERT INTO platform_auth (user_id, platform, account_name, storage_state, avatar_url, expires_at, platform_type, status, health_status, xhs_customer_id, xhs_account_type)
     VALUES ($1, $2, $3, $4, $5, $6, 'publish', 'active', 'normal', $7, $8)
     RETURNING id`,
    [
      data.user_id == null ? null : String(data.user_id),
      data.platform, data.account_name, JSON.stringify(data.storage_state),
      data.avatar_url || null, data.expires_at || null,
      data.xhs_customer_id == null ? null : Number(data.xhs_customer_id),
      data.xhs_account_type || null,
    ]
  );
  return result.rows[0].id;
}

/**
 * v2.12.0 P4：统计某小红书客户「可用」的发布账号数（可按账号类型过滤）。
 * 与 selectBestAccountForPublish 的条件一致，用于发布前给出「账号池为空」的提前提示，
 * 避免笔记进入 pending 后长时间无声等待。
 */
export async function countAvailableXhsPublishAccounts(
  xhsCustomerId: number,
  xhsAccountType?: 'brand' | 'creator' | null,
): Promise<number> {
  const params: any[] = [xhsCustomerId];
  let typeSql = '';
  if (xhsAccountType) {
    params.push(xhsAccountType);
    typeSql = ` AND xhs_account_type = $${params.length}`;
  }
  const result = await query(
    `SELECT COUNT(*)::int AS cnt FROM platform_auth
      WHERE platform = 'xhs'
        AND platform_type IN ('publish', 'both')
        AND status = 'active'
        AND health_status = 'normal'
        AND publish_fail_count < 3
        AND (
          publish_last_used_date IS NULL
          OR publish_last_used_date < CURRENT_DATE
          OR publish_used_today < publish_daily_limit
        )
        AND xhs_customer_id = $1
        ${typeSql}`,
    params
  );
  return Number(result.rows[0]?.cnt || 0);
}

export async function updatePublishAccountStorageState(id: number, storageState: any, expiresAt?: string): Promise<void> {
  await query(
    `UPDATE platform_auth
     SET storage_state = $2,
         expires_at = $3,
         status = 'active',
         health_status = 'normal',
         offline_fail_count = 0,
         updated_at = NOW()
     WHERE id = $1`,
    [id, JSON.stringify(storageState), expiresAt || null]
  );
}

export async function updatePublishAccountStatus(id: number, status: 'active' | 'expired', healthStatus: 'normal' | 'banned' | 'offline'): Promise<void> {
  await query(
    `UPDATE platform_auth
     SET status = $2,
         health_status = $3,
         updated_at = NOW()
     WHERE id = $1`,
    [id, status, healthStatus]
  );
}

export async function deletePublishAccount(id: number): Promise<void> {
  const client = await (await import('./db')).pool.connect();
  try {
    await client.query('BEGIN');
    // 1. 解除 publish_record 外键引用（设为 NULL，保留发布记录用于审计）
    await client.query(`UPDATE publish_record SET platform_auth_id = NULL WHERE platform_auth_id = $1`, [id]);
    // 2. 删除 publish_account_stats 统计数据
    await client.query(`DELETE FROM publish_account_stats WHERE platform_auth_id = $1`, [id]);
    // 3. 删除账号本身
    await client.query(`DELETE FROM platform_auth WHERE id = $1`, [id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function getPublishAccountById(id: number): Promise<any | null> {
  const result = await query(
    `SELECT * FROM platform_auth WHERE id = $1 AND platform_type IN ('publish', 'both')`,
    [id]
  );
  return result.rows[0] || null;
}

// ============ 内容中枢：平台内容约束规则（platform_content_rule v1.8.0） ============

/**
 * 获取所有平台约束规则
 * @param onlyActive true 时只返回 is_active=true 的平台（前端选目标平台时用）
 */
export async function getPlatformRules(onlyActive: boolean = false, userId?: string): Promise<any[]> {
  // v2.5.37：按代理隔离 — userId 有值时看全局('') + 自己的；undefined 时看全局
  const userFilter = userId ? `(user_id = '' OR user_id = $1)` : `user_id = ''`;
  const params = userId ? [userId] : [];
  const sql = onlyActive
    ? `SELECT * FROM platform_content_rule WHERE is_active = true AND ${userFilter} ORDER BY sort_order ASC, platform ASC`
    : `SELECT * FROM platform_content_rule WHERE ${userFilter} ORDER BY sort_order ASC, platform ASC`;
  const result = await query(sql, params);
  return result.rows;
}

/** 获取单个平台约束规则 */
export async function getPlatformRule(platform: string, userId?: string): Promise<any | null> {
  const userFilter = userId ? `(user_id = '' OR user_id = $2)` : `user_id = ''`;
  const params = userId ? [platform, userId] : [platform];
  const result = await query(
    `SELECT * FROM platform_content_rule WHERE platform = $1 AND ${userFilter}`,
    params
  );
  return result.rows[0] || null;
}

/**
 * 批量获取平台规则（写作任务生成时用，按 target_platforms 数组查）
 * 缺失的平台会被忽略（不报错），返回结果按 platform 升序
 * v2.5.37：按 userId 隔离，代理读取全局 + 自己的规则
 */
export async function getPlatformRulesByPlatforms(platforms: string[], userId?: string): Promise<any[]> {
  if (!platforms || platforms.length === 0) return [];
  const userFilter = userId ? `(user_id = '' OR user_id = $2)` : `user_id = ''`;
  const params = userId ? [platforms, userId] : [platforms];
  const result = await query(
    `SELECT * FROM platform_content_rule WHERE platform = ANY($1::text[]) AND ${userFilter} ORDER BY sort_order ASC`,
    params
  );
  return result.rows;
}

/**
 * 新增或更新平台约束规则（UPSERT）
 * v2.5.37：主键为 (platform, user_id)，userId 决定写入的 user_id
 * - userId 有值：写入代理私有规则（user_id = userId）
 * - userId 为空/undefined：写入全局规则（user_id = ''）
 */
export async function upsertPlatformRule(data: {
  platform: string;
  name: string;
  title_min_length?: number;
  title_max_length?: number;
  content_min_length?: number;
  content_max_length?: number;
  style_prompt?: string;
  require_tags?: boolean;
  tags_min_count?: number;
  tags_max_count?: number;
  cover_image_required?: boolean;
  cover_image_mode?: string;
  is_active?: boolean;
  sort_order?: number;
}, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(
    `INSERT INTO platform_content_rule
      (platform, name, title_min_length, title_max_length, content_min_length, content_max_length,
       style_prompt, require_tags, tags_min_count, tags_max_count, cover_image_required, cover_image_mode,
       is_active, sort_order, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (platform, user_id) DO UPDATE SET
       name = EXCLUDED.name,
       title_min_length = EXCLUDED.title_min_length,
       title_max_length = EXCLUDED.title_max_length,
       content_min_length = EXCLUDED.content_min_length,
       content_max_length = EXCLUDED.content_max_length,
       style_prompt = EXCLUDED.style_prompt,
       require_tags = EXCLUDED.require_tags,
       tags_min_count = EXCLUDED.tags_min_count,
       tags_max_count = EXCLUDED.tags_max_count,
       cover_image_required = EXCLUDED.cover_image_required,
       cover_image_mode = EXCLUDED.cover_image_mode,
       is_active = EXCLUDED.is_active,
       sort_order = EXCLUDED.sort_order,
       update_time = NOW()`,
    [
      data.platform, data.name,
      data.title_min_length ?? 1, data.title_max_length ?? 100,
      data.content_min_length ?? 100, data.content_max_length ?? 50000,
      data.style_prompt || null,
      data.require_tags ?? false,
      data.tags_min_count ?? 0, data.tags_max_count ?? 5,
      data.cover_image_required ?? false,
      data.cover_image_mode || 'none',
      data.is_active ?? true,
      data.sort_order ?? 0,
      effectiveUserId,
    ]
  );
}

/** 删除平台约束规则（v2.5.37：按 user_id 隔离，只能删自己的） */
export async function deletePlatformRule(platform: string, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(`DELETE FROM platform_content_rule WHERE platform = $1 AND user_id = $2`, [platform, effectiveUserId]);
}

// ============ v2.0.0: AI平台流量权重层（ai_platform_weight + ai_platform_source_mapping） ============

/** AI平台流量权重记录 */
export interface AiPlatformWeight {
  id: number;
  platform: string;
  display_name: string;
  user_volume_level: number;
  traffic_weight: number;
  is_enabled: boolean;
  notes: string | null;
  updated_at: string;
}

/** AI平台 → 信源映射记录 */
export interface AiPlatformSourceMapping {
  id: number;
  ai_platform: string;
  source_platform: string;
  source_weight: number;
  notes: string | null;
  updated_at: string;
}

/** 获取所有AI平台流量权重（v2.5.37：按 userId 隔离） */
export async function getAiPlatformWeights(onlyEnabled: boolean = false, userId?: string): Promise<AiPlatformWeight[]> {
  const userFilter = userId ? `(user_id = '' OR user_id = $1)` : `user_id = ''`;
  const params = userId ? [userId] : [];
  const sql = onlyEnabled
    ? `SELECT * FROM ai_platform_weight WHERE is_enabled = true AND ${userFilter} ORDER BY user_volume_level DESC, platform ASC`
    : `SELECT * FROM ai_platform_weight WHERE ${userFilter} ORDER BY user_volume_level DESC, platform ASC`;
  const result = await query(sql, params);
  return result.rows as AiPlatformWeight[];
}

/** 获取单个AI平台流量权重（v2.5.37：按 userId 隔离） */
export async function getAiPlatformWeight(platform: string, userId?: string): Promise<AiPlatformWeight | null> {
  const userFilter = userId ? `(user_id = '' OR user_id = $2)` : `user_id = ''`;
  const params = userId ? [platform, userId] : [platform];
  const result = await query(
    `SELECT * FROM ai_platform_weight WHERE platform = $1 AND ${userFilter}`,
    params
  );
  return (result.rows[0] as AiPlatformWeight) || null;
}

/** 新增/更新AI平台流量权重（UPSERT）（v2.5.37：按 userId 隔离） */
export async function upsertAiPlatformWeight(data: {
  platform: string;
  display_name: string;
  user_volume_level?: number;
  traffic_weight?: number;
  is_enabled?: boolean;
  notes?: string;
}, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(
    `INSERT INTO ai_platform_weight
      (platform, display_name, user_volume_level, traffic_weight, is_enabled, notes, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (platform, user_id) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       user_volume_level = EXCLUDED.user_volume_level,
       traffic_weight = EXCLUDED.traffic_weight,
       is_enabled = EXCLUDED.is_enabled,
       notes = EXCLUDED.notes,
       updated_at = CURRENT_TIMESTAMP`,
    [
      data.platform,
      data.display_name,
      data.user_volume_level ?? 3,
      data.traffic_weight ?? 1.0,
      data.is_enabled ?? true,
      data.notes || null,
      effectiveUserId,
    ]
  );
}

/** 删除AI平台流量权重（v2.5.37：按 userId 隔离，只能删自己的） */
export async function deleteAiPlatformWeight(platform: string, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(`DELETE FROM ai_platform_weight WHERE platform = $1 AND user_id = $2`, [platform, effectiveUserId]);
}

/** 获取所有AI平台 → 信源映射（v2.5.37：按 userId 隔离） */
export async function getAiPlatformSourceMappings(aiPlatform?: string, userId?: string): Promise<AiPlatformSourceMapping[]> {
  const userFilter = userId ? `(user_id = '' OR user_id = $2)` : `user_id = ''`;
  if (aiPlatform) {
    const params = userId ? [aiPlatform, userId] : [aiPlatform];
    const result = await query(
      `SELECT * FROM ai_platform_source_mapping WHERE ai_platform = $1 AND ${userFilter} ORDER BY source_weight DESC, source_platform ASC`,
      params
    );
    return result.rows as AiPlatformSourceMapping[];
  }
  // 无 aiPlatform 过滤
  const params = userId ? [userId] : [];
  const result = await query(
    `SELECT * FROM ai_platform_source_mapping WHERE ${userFilter} ORDER BY ai_platform ASC, source_weight DESC, source_platform ASC`,
    params
  );
  return result.rows as AiPlatformSourceMapping[];
}

/** 新增/更新AI平台 → 信源映射（UPSERT）（v2.5.37：按 userId 隔离） */
export async function upsertAiPlatformSourceMapping(data: {
  ai_platform: string;
  source_platform: string;
  source_weight?: number;
  notes?: string;
}, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(
    `INSERT INTO ai_platform_source_mapping
      (ai_platform, source_platform, source_weight, notes, user_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (ai_platform, source_platform, user_id) DO UPDATE SET
       source_weight = EXCLUDED.source_weight,
       notes = EXCLUDED.notes,
       updated_at = CURRENT_TIMESTAMP`,
    [
      data.ai_platform,
      data.source_platform,
      data.source_weight ?? 1.0,
      data.notes || null,
      effectiveUserId,
    ]
  );
}

/** 删除AI平台 → 信源映射（v2.5.37：按 userId 隔离，只能删自己的） */
export async function deleteAiPlatformSourceMapping(aiPlatform: string, sourcePlatform: string, userId?: string): Promise<void> {
  const effectiveUserId = userId || '';
  await query(
    `DELETE FROM ai_platform_source_mapping WHERE ai_platform = $1 AND source_platform = $2 AND user_id = $3`,
    [aiPlatform, sourcePlatform, effectiveUserId]
  );
}

/**
 * 计算各自媒体平台的综合投放权重（v2.0.0 核心函数）
 * v2.5.37：按 userId 隔离，代理计算时用全局 + 自己的权重
 *
 * 公式：自媒体平台X的投放权重 = Σ(启用的AI平台流量权重 × 该AI平台→X的信源权重)
 */
export async function calcSourcePlatformWeights(userId?: string): Promise<Record<string, number>> {
  const userFilter = userId ? `(m.user_id = '' OR m.user_id = $1) AND (w.user_id = '' OR w.user_id = $1)` : `m.user_id = '' AND w.user_id = ''`;
  const params = userId ? [userId] : [];
  const sql = `
    SELECT
      m.source_platform,
      SUM(w.traffic_weight * m.source_weight) AS total_weight
    FROM ai_platform_source_mapping m
    INNER JOIN ai_platform_weight w ON w.platform = m.ai_platform
    WHERE w.is_enabled = true AND ${userFilter}
    GROUP BY m.source_platform
    ORDER BY total_weight DESC
  `;
  const result = await query(sql, params);
  const weights: Record<string, number> = {};
  for (const row of result.rows) {
    weights[row.source_platform] = parseFloat(row.total_weight);
  }
  return weights;
}

/**
 * 按综合投放权重分配文章数量（v2.0.0）
 * v2.5.37：按 userId 隔离
 */
export async function allocateArticlesByWeight(
  totalArticles: number,
  candidatePlatforms?: string[],
  userId?: string
): Promise<Record<string, number>> {
  const allWeights = await calcSourcePlatformWeights(userId);

  // 过滤候选平台
  const weights: Record<string, number> = {};
  for (const [platform, weight] of Object.entries(allWeights)) {
    if (candidatePlatforms && !candidatePlatforms.includes(platform)) continue;
    if (weight <= 0) continue;
    weights[platform] = weight;
  }

  const platforms = Object.keys(weights);
  if (platforms.length === 0 || totalArticles <= 0) return {};

  const totalWeight = Object.values(weights).reduce((a, b) => a + b, 0);

  // 先按比例计算浮点数分配量，再向下取整
  const rawAllocation: Record<string, number> = {};
  for (const [platform, weight] of Object.entries(weights)) {
    rawAllocation[platform] = (weight / totalWeight) * totalArticles;
  }

  // 向下取整
  const allocation: Record<string, number> = {};
  for (const [platform, raw] of Object.entries(rawAllocation)) {
    allocation[platform] = Math.floor(raw);
  }

  // 将取整余数分配给小数部分最大的平台（保证总数一致）
  let allocated = Object.values(allocation).reduce((a, b) => a + b, 0);
  const remainder = totalArticles - allocated;
  if (remainder > 0) {
    // 按小数部分降序排列
    const fractional = Object.entries(rawAllocation)
      .map(([platform, raw]) => ({ platform, frac: raw - Math.floor(raw) }))
      .sort((a, b) => b.frac - a.frac);
    for (let i = 0; i < remainder && i < fractional.length; i++) {
      allocation[fractional[i].platform] += 1;
    }
  }

  return allocation;
}

/**
 * v1.8.0：按写作任务查询平台专属文章（target_platform IS NOT NULL）
 * 用于「按写作任务发布」：每篇文章已有平台归属，发布时按文章的平台创建 publish_task
 */
export async function getPlatformArticlesByTask(taskId: number): Promise<any[]> {
  const result = await query(
    `SELECT id, title, core_keyword, target_platform, word_count, status, compliance_status
     FROM article
     WHERE task_id = $1 AND target_platform IS NOT NULL
       AND (compliance_status IS NULL OR compliance_status != 'failed')
     ORDER BY target_platform ASC, id ASC`,
    [taskId]
  );
  return result.rows;
}

// ============ v2.0.9: 飞轮事件日志（flywheel_event_log） ============

/**
 * 创建飞轮事件日志
 *
 * 由桌面端 flywheelDaemon 在每个关键节点（如轮询、AEO分析完成、自动创建写作任务、
 * 自动创建发布任务、错误等）调用，将事件持久化到云端，供前端展示云端工作日志。
 */
export async function createFlywheelEventLog(params: {
  user_id?: number | null;
  event_type: string; // 如 'tick' / 'aeo_completed' / 'writing_task_created' / 'publish_task_created' / 'error' / 'info'
  message: string;
  data?: any;
}): Promise<number> {
  const result = await query(
    `INSERT INTO flywheel_event_log (user_id, event_type, message, data)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      params.user_id ?? null,
      params.event_type,
      params.message,
      params.data ? JSON.stringify(params.data) : null,
    ]
  );
  return result.rows[0].id;
}

/**
 * 查询飞轮事件日志（按用户过滤，按时间倒序）
 *
 * 支持按 event_type 过滤；limit 默认 100，上限 500。
 */
export async function getFlywheelEventLogs(params: {
  userId?: number | null;
  eventType?: string;
  /** v2.5.33：支持多事件类型过滤（OR 关系），用于自动发布日志窗口按 publish_* 系列事件过滤 */
  eventTypes?: string[];
  /** v2.5.33：只返回最近 N 天的日志，用于自动发布日志窗口持久显示一周记录 */
  days?: number;
  limit?: number;
  offset?: number;
}): Promise<{ list: any[]; total: number }> {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);

  const whereParts: string[] = [];
  const queryParams: any[] = [];
  if (params.userId != null) {
    queryParams.push(params.userId);
    whereParts.push(`user_id = $${queryParams.length}`);
  }
  if (params.eventType) {
    queryParams.push(params.eventType);
    whereParts.push(`event_type = $${queryParams.length}`);
  }
  // v2.5.33：多事件类型过滤（与 eventType 互斥，优先使用 eventTypes）
  if (params.eventTypes && params.eventTypes.length > 0) {
    queryParams.push(params.eventTypes);
    whereParts.push(`event_type = ANY($${queryParams.length}::text[])`);
  }
  // v2.5.33：时间范围过滤（最近 N 天），让自动发布日志窗口持久显示一周记录
  if (params.days && params.days > 0) {
    queryParams.push(params.days);
    whereParts.push(`created_at >= NOW() - ($${queryParams.length} || ' days')::interval`);
  }
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

  const countResult = await query(
    `SELECT COUNT(*) as total FROM flywheel_event_log ${whereClause}`,
    queryParams
  );
  const total = parseInt(countResult.rows[0].total) || 0;

  queryParams.push(limit, offset);
  const result = await query(
    `SELECT id, user_id, event_type, message, data, created_at
     FROM flywheel_event_log
     ${whereClause}
     ORDER BY created_at DESC
     LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
    queryParams
  );

  return { list: result.rows, total };
}

/**
 * 清理旧飞轮事件日志（默认保留 30 天）
 */
export async function cleanOldFlywheelEventLogs(daysToKeep: number = 30): Promise<number> {
  const result = await query(
    `DELETE FROM flywheel_event_log WHERE created_at < NOW() - ($1 || ' days')::INTERVAL`,
    [String(daysToKeep)]
  );
  return result.rowCount || 0;
}

// ============ v3.8 发布守护进程（Publish Guardian）============

/** 获取用户守护配置（不存在则创建默认配置） */
export async function getGuardianConfig(userId: number): Promise<any> {
  let result = await query(
    `SELECT * FROM publish_guardian_config WHERE user_id = $1`,
    [userId]
  );
  if (!result.rows[0]) {
    await query(
      `INSERT INTO publish_guardian_config (user_id, enabled, platforms, auto_fix, auto_retry, max_retry_per_record, report_strategy)
       VALUES ($1, FALSE, '[]'::jsonb, TRUE, TRUE, 2, 'always')
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    result = await query(`SELECT * FROM publish_guardian_config WHERE user_id = $1`, [userId]);
  }
  return result.rows[0];
}

/** 更新守护配置 */
export async function updateGuardianConfig(
  userId: number,
  patch: {
    enabled?: boolean;
    platforms?: string[];
    auto_fix?: boolean;
    auto_retry?: boolean;
    max_retry_per_record?: number;
    report_strategy?: string;
  }
): Promise<void> {
  const sets: string[] = [];
  const params: any[] = [];
  let idx = 1;
  if (patch.enabled !== undefined) { params.push(patch.enabled); sets.push(`enabled = $${idx++}`); }
  if (patch.platforms !== undefined) { params.push(JSON.stringify(patch.platforms)); sets.push(`platforms = $${idx++}::jsonb`); }
  if (patch.auto_fix !== undefined) { params.push(patch.auto_fix); sets.push(`auto_fix = $${idx++}`); }
  if (patch.auto_retry !== undefined) { params.push(patch.auto_retry); sets.push(`auto_retry = $${idx++}`); }
  if (patch.max_retry_per_record !== undefined) { params.push(patch.max_retry_per_record); sets.push(`max_retry_per_record = $${idx++}`); }
  if (patch.report_strategy !== undefined) { params.push(patch.report_strategy); sets.push(`report_strategy = $${idx++}`); }
  if (sets.length === 0) return;
  sets.push(`updated_at = NOW()`);
  params.push(userId);
  await query(
    `UPDATE publish_guardian_config SET ${sets.join(', ')} WHERE user_id = $${idx}`,
    params
  );
}

/** 创建守护日志（失败触发时） */
export async function createGuardianLog(params: {
  user_id?: number | null;
  record_id?: number | null;
  platform: string;
  article_title?: string;
  failure_msg: string;
  page_diagnostic?: string;
  error_type?: string;
}): Promise<number> {
  const result = await query(
    `INSERT INTO publish_guardian_log
      (user_id, record_id, platform, article_title, failure_msg, page_diagnostic, error_type, ai_action, report_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'analyzing', 'pending')
     RETURNING id`,
    [
      params.user_id ?? null,
      params.record_id ?? null,
      params.platform,
      params.article_title ?? null,
      params.failure_msg,
      params.page_diagnostic ?? null,
      params.error_type ?? null,
    ]
  );
  return result.rows[0].id;
}

/** 更新守护日志 */
export async function updateGuardianLog(
  logId: number,
  patch: {
    ai_analysis?: string;
    ai_action?: string;
    old_version?: string;
    new_version?: string;
    step_list_backup?: any;
    step_list_new?: any;
    retry_result?: string;
    retry_count?: number;
    report_status?: string;
    report_msg?: string;
  }
): Promise<void> {
  const sets: string[] = [];
  const params: any[] = [];
  let idx = 1;
  if (patch.ai_analysis !== undefined) { params.push(patch.ai_analysis); sets.push(`ai_analysis = $${idx++}`); }
  if (patch.ai_action !== undefined) { params.push(patch.ai_action); sets.push(`ai_action = $${idx++}`); }
  if (patch.old_version !== undefined) { params.push(patch.old_version); sets.push(`old_version = $${idx++}`); }
  if (patch.new_version !== undefined) { params.push(patch.new_version); sets.push(`new_version = $${idx++}`); }
  if (patch.step_list_backup !== undefined) { params.push(JSON.stringify(patch.step_list_backup)); sets.push(`step_list_backup = $${idx++}::jsonb`); }
  if (patch.step_list_new !== undefined) { params.push(JSON.stringify(patch.step_list_new)); sets.push(`step_list_new = $${idx++}::jsonb`); }
  if (patch.retry_result !== undefined) { params.push(patch.retry_result); sets.push(`retry_result = $${idx++}`); }
  if (patch.retry_count !== undefined) { params.push(patch.retry_count); sets.push(`retry_count = $${idx++}`); }
  if (patch.report_status !== undefined) { params.push(patch.report_status); sets.push(`report_status = $${idx++}`); }
  if (patch.report_msg !== undefined) { params.push(patch.report_msg); sets.push(`report_msg = $${idx++}`); }
  if (sets.length === 0) return;
  sets.push(`updated_at = NOW()`);
  params.push(logId);
  await query(
    `UPDATE publish_guardian_log SET ${sets.join(', ')} WHERE id = $${idx}`,
    params
  );
}

/** 查询守护日志列表 */
export async function getGuardianLogs(params: {
  userId?: number | null;
  platform?: string;
  limit?: number;
  offset?: number;
}): Promise<{ list: any[]; total: number }> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const offset = Math.max(params.offset ?? 0, 0);
  const whereParts: string[] = [];
  const queryParams: any[] = [];
  if (params.userId != null) {
    queryParams.push(params.userId);
    whereParts.push(`user_id = $${queryParams.length}`);
  }
  if (params.platform) {
    queryParams.push(params.platform);
    whereParts.push(`platform = $${queryParams.length}`);
  }
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const countResult = await query(`SELECT COUNT(*) as total FROM publish_guardian_log ${whereClause}`, queryParams);
  const total = parseInt(countResult.rows[0].total, 10);
  queryParams.push(limit, offset);
  const listResult = await query(
    `SELECT * FROM publish_guardian_log ${whereClause} ORDER BY created_at DESC LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
    queryParams
  );
  return { list: listResult.rows, total };
}

/** 查询单条守护日志 */
export async function getGuardianLogById(id: number): Promise<any | null> {
  const result = await query(`SELECT * FROM publish_guardian_log WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

/** 查询某 record 的最近 N 条守护日志（用于判断重试次数） */
export async function getRecentGuardianLogsByRecord(
  recordId: number,
  limit: number = 5
): Promise<any[]> {
  const result = await query(
    `SELECT * FROM publish_guardian_log
     WHERE record_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [recordId, limit]
  );
  return result.rows;
}

/** 软删除旧 step_list（用于版本切换：把旧版本标记为 is_active=false） */
export async function deactivateStepListVersion(platform: string, version: string): Promise<void> {
  await query(
    `UPDATE publish_step_list SET is_active = FALSE WHERE platform = $1 AND version = $2`,
    [platform, version]
  );
}

/** v3.8.10：停用某平台所有 active 版本（守护更新时彻底清理旧版本，避免多版本并存） */
export async function deactivateAllActiveStepLists(platform: string): Promise<void> {
  await query(
    `UPDATE publish_step_list SET is_active = FALSE WHERE platform = $1 AND is_active = TRUE`,
    [platform]
  );
}

/** 带 Guardian 元信息写入新版本 step_list */
export async function upsertStepListWithGuardian(
  platform: string,
  version: string,
  stepList: any,
  description: string,
  modifiedBy: string,
  guardianLogId?: number,
  modifiedReason?: string
): Promise<number> {
  const result = await query(
    `INSERT INTO publish_step_list (platform, version, step_list, description, is_active, modified_by, modified_reason, guardian_log_id)
     VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7)
     ON CONFLICT (platform, version) DO UPDATE
       SET step_list = EXCLUDED.step_list,
           description = EXCLUDED.description,
           is_active = TRUE,
           modified_by = EXCLUDED.modified_by,
           modified_reason = EXCLUDED.modified_reason,
           guardian_log_id = EXCLUDED.guardian_log_id
     RETURNING id`,
    [platform, version, JSON.stringify(stepList), description, modifiedBy, modifiedReason ?? null, guardianLogId ?? null]
  );
  return result.rows[0].id;
}

/** 查询某平台历史版本（用于回滚） */
export async function getStepListHistory(platform: string, limit: number = 5): Promise<any[]> {
  const result = await query(
    `SELECT id, platform, version, description, is_active, modified_by, modified_reason,
            guardian_log_id, create_time
     FROM publish_step_list
     WHERE platform = $1
     ORDER BY create_time DESC
     LIMIT $2`,
    [platform, limit]
  );
  return result.rows;
}

// ============ v3.10 合规审查 ============

/** 获取所有合规规则（按行业维度，v3.12 起不再按平台拆分） */
export async function getComplianceRules(opts?: {
  onlyActive?: boolean;
  source?: string;
  industry?: string;
}): Promise<any[]> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (opts?.onlyActive) conditions.push(`is_active = true`);
  if (opts?.source) {
    params.push(opts.source);
    conditions.push(`source = $${params.length}`);
  }
  if (opts?.industry) {
    params.push(opts.industry);
    conditions.push(`industry = $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await query(
    `SELECT * FROM platform_compliance_rule ${where} ORDER BY industry ASC, updated_at DESC`,
    params
  );
  return result.rows;
}

/** 获取指定行业的所有合规规则（按行业维度，v3.12 起不再按平台拆分） */
export async function getComplianceRulesByIndustry(industry: string, opts?: {
  onlyActive?: boolean;
  source?: string;
}): Promise<any[]> {
  const conditions: string[] = [`industry = $1`];
  const params: any[] = [industry];
  if (opts?.onlyActive) conditions.push(`is_active = true`);
  if (opts?.source) {
    params.push(opts.source);
    conditions.push(`source = $${params.length}`);
  }
  const result = await query(
    `SELECT * FROM platform_compliance_rule WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC`,
    params
  );
  return result.rows;
}

/**
 * 获取写作时生效的合规规则（按行业维度，source='manual' + is_active=true）
 * v3.12：行业维度的规则对全平台生效，不再按平台过滤
 */
export async function getActiveManualRulesByIndustry(industry: string): Promise<any[]> {
  const result = await query(
    `SELECT * FROM platform_compliance_rule
     WHERE industry = $1 AND source = 'manual' AND is_active = true
     ORDER BY updated_at DESC`,
    [industry]
  );
  return result.rows;
}

/** 获取全部启用中的手动合规规则（未指定行业时使用，对全平台生效） */
export async function getAllActiveManualRules(): Promise<any[]> {
  const result = await query(
    `SELECT * FROM platform_compliance_rule
     WHERE source = 'manual' AND is_active = true
     ORDER BY industry ASC, updated_at DESC`
  );
  return result.rows;
}

/**
 * 按 ID 列表获取合规规则（v3.10.5）
 * v3.12：行业维度，规则对全平台生效，不再按平台过滤
 * @param ids 规则 ID 数组
 * @returns 规则记录数组
 */
export async function getComplianceRulesByIds(ids: number[]): Promise<any[]> {
  if (!ids || ids.length === 0) return [];
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const sql = `SELECT * FROM platform_compliance_rule WHERE id IN (${placeholders}) AND source = 'manual' AND is_active = true ORDER BY updated_at DESC`;
  const result = await query(sql, ids);
  return result.rows;
}

/** 创建手动规则（v3.12：按行业维度，platform 固定为 'all'，规则对全平台生效） */
export async function createManualRule(data: {
  rule_title: string;
  rule_content: string;
  industry?: string;
}): Promise<any> {
  const result = await query(
    `INSERT INTO platform_compliance_rule (platform, rule_title, rule_content, source, industry, updated_at)
     VALUES ('all', $1, $2, 'manual', $3, NOW())
     RETURNING *`,
    [data.rule_title, data.rule_content, data.industry || 'general']
  );
  return result.rows[0];
}

/** 更新手动规则（按 id） */
export async function updateManualRule(id: number, data: {
  rule_title?: string;
  rule_content?: string;
  industry?: string;
  is_active?: boolean;
}): Promise<any | null> {
  const sets: string[] = [`updated_at = NOW()`];
  const params: any[] = [];
  if (data.rule_title !== undefined) {
    params.push(data.rule_title);
    sets.push(`rule_title = $${params.length}`);
  }
  if (data.rule_content !== undefined) {
    params.push(data.rule_content);
    sets.push(`rule_content = $${params.length}`);
  }
  if (data.industry !== undefined) {
    params.push(data.industry);
    sets.push(`industry = $${params.length}`);
  }
  if (data.is_active !== undefined) {
    params.push(data.is_active);
    sets.push(`is_active = $${params.length}`);
  }
  params.push(id);
  const result = await query(
    `UPDATE platform_compliance_rule SET ${sets.join(', ')} WHERE id = $${params.length} AND source = 'manual' RETURNING *`,
    params
  );
  return result.rows[0] || null;
}

/** 删除合规规则（按 id） */
export async function deleteComplianceRuleById(id: number): Promise<void> {
  await query(`DELETE FROM platform_compliance_rule WHERE id = $1`, [id]);
}

/** 更新文章合规状态 */
export async function updateArticleComplianceStatus(
  articleId: number,
  status: string,
  issues?: any
): Promise<void> {
  await query(
    `UPDATE article SET compliance_status = $2, compliance_issues = $3 WHERE id = $1`,
    [articleId, status, issues ? JSON.stringify(issues) : null]
  );
}

// ============ v3.x 小红书运营大师（XHS_MASTER_PLAN）：笔记元数据 ============

/** 读取笔记体裁元数据（与 article 1:1） */
export async function getXhsNoteMeta(articleId: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_note_meta WHERE article_id = $1', [articleId]);
  return result.rows[0] || null;
}

/**
 * 写入/更新笔记体裁元数据
 * - article_id 唯一，冲突时更新
 * - 未传的字段保持原值不动（用 COALESCE 兜住 NULL）
 * - image_ids / topics 未传时视为「不改」，传空数组表示「清空」
 */
export async function upsertXhsNoteMeta(articleId: number, userId: number, data: {
  note_style?: string | null;
  cover_template_id?: number | null;
  cover_title?: string | null;
  cover_image_id?: number | null;
  image_ids?: number[];
  topics?: string[];
  xhs_customer_id?: number | null;
  /** v2.12.0 P4：笔记对应的账号类型（生成时从写作指令 account_type 快照），发布取号据此匹配同类型账号池 */
  xhs_account_type?: 'brand' | 'creator' | null;
  /** v2.13.0 图文卡片：整套卡片集设计稿 { version: 1, pages: [{ id, design }] } */
  card_designs?: Record<string, any> | null;
  /** v2.13.5 双内容形态：'note' 笔记（文章+图库配图）/ 'card' 图文（文章做成图片） */
  content_form?: 'note' | 'card' | null;
  /** v2.15.3 封面模式快照（'text' 大字模式：生成时不配图封面，桌面端据此把封面大字渲染成封面图） */
  cover_image_mode?: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO xhs_note_meta
       (article_id, user_id, note_style, cover_template_id, cover_title, cover_image_id, image_ids, topics, xhs_customer_id, xhs_account_type, card_designs, content_form, cover_image_mode)
     VALUES ($1, $2, $3, $4, $5, $6,
             COALESCE($7::jsonb, '[]'::jsonb),
             COALESCE($8::jsonb, '[]'::jsonb),
             $9, $10, $11::jsonb, COALESCE($12, 'note'), $13)
     ON CONFLICT (article_id) DO UPDATE SET
       note_style        = COALESCE(EXCLUDED.note_style, xhs_note_meta.note_style),
       cover_template_id = COALESCE(EXCLUDED.cover_template_id, xhs_note_meta.cover_template_id),
       cover_title       = COALESCE(EXCLUDED.cover_title, xhs_note_meta.cover_title),
       cover_image_id    = COALESCE(EXCLUDED.cover_image_id, xhs_note_meta.cover_image_id),
       image_ids         = COALESCE(EXCLUDED.image_ids, xhs_note_meta.image_ids),
       topics            = COALESCE(EXCLUDED.topics, xhs_note_meta.topics),
       xhs_customer_id   = COALESCE(EXCLUDED.xhs_customer_id, xhs_note_meta.xhs_customer_id),
       xhs_account_type  = COALESCE(EXCLUDED.xhs_account_type, xhs_note_meta.xhs_account_type),
       card_designs      = COALESCE(EXCLUDED.card_designs, xhs_note_meta.card_designs),
       content_form      = COALESCE(EXCLUDED.content_form, xhs_note_meta.content_form),
       cover_image_mode  = COALESCE(EXCLUDED.cover_image_mode, xhs_note_meta.cover_image_mode),
       update_time       = NOW()`,
    [
      articleId,
      userId,
      data.note_style ?? null,
      data.cover_template_id ?? null,
      data.cover_title ?? null,
      data.cover_image_id ?? null,
      data.image_ids !== undefined ? JSON.stringify(data.image_ids) : null,
      data.topics !== undefined ? JSON.stringify(data.topics) : null,
      data.xhs_customer_id ?? null,
      data.xhs_account_type ?? null,
      data.card_designs != null ? JSON.stringify(data.card_designs) : null,
      data.content_form === 'card' || data.content_form === 'note' ? data.content_form : null,
      data.cover_image_mode ?? null,
    ]
  );
}

/** 更新文章封面图 URL（封面合成后回写，发布时用的就是 article.cover_image_url） */
export async function updateArticleCoverImage(articleId: number, url: string): Promise<void> {
  await query('UPDATE article SET cover_image_url = $1, update_time = NOW() WHERE id = $2', [url, articleId]);
}

/** 小红书笔记列表（仅返回已建立 xhs_note_meta 的文章，即小红书笔记） */
export async function getXhsNotes(
  userId: number,
  page: number = 1,
  pageSize: number = 20,
  /** v3.z：按小红书客户过滤（不传则返回该运营者全部笔记，含历史无客户数据） */
  xhsCustomerId?: number | null,
  /** v2.13.5 双内容形态过滤：'note' 笔记 / 'card' 图文（不传 = 全部；历史数据 NULL 按 'note' 处理） */
  contentForm?: 'note' | 'card' | null,
): Promise<{ list: any[]; total: number }> {
  const offset = (Math.max(1, page) - 1) * pageSize;
  const params: any[] = [userId];
  const where: string[] = ['m.user_id = $1'];
  let idx = 2;
  if (xhsCustomerId) {
    where.push(`m.xhs_customer_id = $${idx++}`);
    params.push(xhsCustomerId);
  }
  if (contentForm === 'note' || contentForm === 'card') {
    where.push(`COALESCE(m.content_form, 'note') = $${idx++}`);
    params.push(contentForm);
  }
  const whereClause = `WHERE ${where.join(' AND ')}`;
  const countResult = await query(`SELECT COUNT(*)::int AS total FROM xhs_note_meta m ${whereClause}`, params);
  const result = await query(
    `SELECT a.id, a.user_id, a.title, a.core_keyword, a.word_count, a.status,
            a.cover_image_url, a.tags, a.create_time,
            m.id AS meta_id, m.note_style, m.cover_template_id, m.cover_title,
            m.cover_image_id, m.image_ids, m.topics, m.image_script, m.xhs_customer_id, m.xhs_account_type,
            m.cover_image_mode,
            COALESCE(m.content_form, 'note') AS content_form,
            m.card_designs,
            (SELECT COUNT(*)::int FROM publish_record r
               JOIN publish_task t ON t.id = r.task_id
              WHERE r.platform = 'xhs' AND t.article_id = a.id AND r.status = 'success') AS publish_success_count,
            (SELECT COUNT(*)::int FROM publish_record r
               JOIN publish_task t ON t.id = r.task_id
              WHERE r.platform = 'xhs' AND t.article_id = a.id AND r.status = 'failed') AS publish_failed_count
       FROM xhs_note_meta m
       JOIN article a ON a.id = m.article_id
       ${whereClause}
      ORDER BY a.create_time DESC
      LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset]
  );
  return { list: result.rows, total: Number(countResult.rows[0]?.total || 0) };
}

/** 小红书笔记详情（article + meta + 配图明细）；knowledge_id 反查改为小红书知识库 */
export async function getXhsNoteDetail(articleId: number): Promise<any | null> {
  const result = await query(
    `SELECT a.id, a.user_id, a.title, a.content_html, a.core_keyword, a.word_count, a.status,
            a.cover_image_url, a.tags, a.model_used, a.create_time, a.update_time,
            m.id AS meta_id, m.note_style, m.cover_template_id, m.cover_title,
            m.cover_image_id, m.image_ids, m.topics, m.image_script, m.xhs_customer_id, m.xhs_account_type,
            COALESCE(m.content_form, 'note') AS content_form,
            m.card_designs,
            (SELECT t.xhs_knowledge_id FROM ai_writing_task t WHERE t.id = a.task_id) AS xhs_knowledge_id,
            (SELECT t.xhs_knowledge_id FROM ai_writing_task t WHERE t.id = a.task_id) AS knowledge_id
       FROM article a
       JOIN xhs_note_meta m ON m.article_id = a.id
      WHERE a.id = $1`,
    [articleId]
  );
  return result.rows[0] || null;
}

// ============ v3.x 小红书运营大师：封面模板 ============

/** 封面模板列表：内置模板（user_id IS NULL）+ 本人自建模板 */
export async function getXhsCoverTemplates(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT * FROM xhs_cover_template
      WHERE is_active = true AND (user_id = $1 OR user_id IS NULL)
      ORDER BY builtin DESC, id ASC`,
    [userId]
  );
  return result.rows;
}

export async function getXhsCoverTemplateById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_cover_template WHERE id = $1', [id]);
  return result.rows[0] || null;
}

/** 新建封面模板（仅本人模板；内置模板由 migrate 种子写入） */
export async function createXhsCoverTemplate(data: {
  user_id: number;
  name: string;
  layout: string;
  font_config?: Record<string, any>;
  preview_url?: string;
  /** v2.13.0 卡片设计器「另存为模板」：完整设计稿（layout='card' 时必填） */
  design?: Record<string, any>;
}): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_cover_template (user_id, name, layout, font_config, preview_url, design, builtin, is_active)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, false, true)
     RETURNING id`,
    [
      data.user_id, data.name, data.layout, JSON.stringify(data.font_config || {}),
      data.preview_url || null, data.design != null ? JSON.stringify(data.design) : null,
    ]
  );
  return result.rows[0].id;
}

/**
 * 更新封面模板
 * - WHERE 带 user_id 约束：内置模板（user_id IS NULL）与别人的模板都改不到
 * - 返回受影响行数，路由据此判断 404 / 403
 */
export async function updateXhsCoverTemplate(id: number, userId: number, data: {
  name?: string;
  layout?: string;
  font_config?: Record<string, any>;
  preview_url?: string;
  is_active?: boolean;
  design?: Record<string, any>;
}): Promise<number> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  if (data.name !== undefined) { fields.push(`name = $${idx++}`); values.push(data.name); }
  if (data.layout !== undefined) { fields.push(`layout = $${idx++}`); values.push(data.layout); }
  if (data.font_config !== undefined) { fields.push(`font_config = $${idx++}::jsonb`); values.push(JSON.stringify(data.font_config)); }
  if (data.preview_url !== undefined) { fields.push(`preview_url = $${idx++}`); values.push(data.preview_url); }
  if (data.is_active !== undefined) { fields.push(`is_active = $${idx++}`); values.push(!!data.is_active); }
  if (data.design !== undefined) { fields.push(`design = $${idx++}::jsonb`); values.push(JSON.stringify(data.design)); }
  if (fields.length === 0) return 0;
  values.push(id, userId);
  const result = await query(
    `UPDATE xhs_cover_template SET ${fields.join(', ')} WHERE id = $${idx++} AND user_id = $${idx}`,
    values
  );
  return result.rowCount || 0;
}

/** 删除封面模板（同上，带 user_id 约束，内置模板删不掉） */
export async function deleteXhsCoverTemplate(id: number, userId: number): Promise<number> {
  const result = await query('DELETE FROM xhs_cover_template WHERE id = $1 AND user_id = $2', [id, userId]);
  return result.rowCount || 0;
}

// ============ v3.x 小红书运营大师：生图模型配置 ============

/**
 * 读取生效的生图配置（含密文，供服务端调用生图接口）
 * 优先级：本人自备 KEY → 平台共享 KEY
 * 跨日自动重置 used_today（quota_reset_at 早于今天则归零）
 */
export async function getImageModelConfigForUser(userId: number): Promise<any | null> {
  const result = await query(
    `SELECT * FROM image_model_config
      WHERE is_active = true
        AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
        AND (user_id = $1 OR user_id IS NULL)
      ORDER BY (user_id IS NULL) ASC, id ASC
      LIMIT 1`,
    [userId]
  );
  const row = result.rows[0];
  if (!row) return null;

  // 跨日重置额度计数
  const resetAt = row.quota_reset_at ? new Date(row.quota_reset_at) : null;
  const today = new Date();
  const isSameDay = resetAt
    && resetAt.getFullYear() === today.getFullYear()
    && resetAt.getMonth() === today.getMonth()
    && resetAt.getDate() === today.getDate();
  if (!isSameDay) {
    await query('UPDATE image_model_config SET used_today = 0, quota_reset_at = NOW(), update_time = NOW() WHERE id = $1', [row.id]);
    row.used_today = 0;
  }
  return row;
}

/** 管理端/桌面端配置页读取（不返回密文明文，只返回 has_api_key） */
export async function listImageModelConfigs(userId: number): Promise<any[]> {
  const result = await query(
    `SELECT id, user_id, platform, model_name, base_url, daily_quota, used_today, quota_reset_at, is_active,
            (user_id IS NULL) AS is_shared,
            CASE WHEN api_key_encrypted IS NOT NULL AND api_key_encrypted != '' THEN true ELSE false END AS has_api_key,
            update_time
       FROM image_model_config
      WHERE user_id = $1 OR user_id IS NULL
      ORDER BY (user_id IS NULL) ASC, id ASC`,
    [userId]
  );
  return result.rows;
}

/**
 * upsert 生图配置
 * - user_id 为 null → 平台共享行（调用方必须是管理员，由路由层鉴权）
 * - api_key 为空字符串/undefined 时保留原密文（与 pet_model_config 策略一致）
 */
export async function upsertImageModelConfig(data: {
  user_id: number | null;
  platform: string;
  model_name: string;
  api_key?: string;
  base_url?: string;
  daily_quota?: number | null;
  is_active?: boolean;
}): Promise<number> {
  let apiKeyEncrypted: string | null = null;
  if (data.api_key !== undefined && data.api_key !== null && String(data.api_key).trim() !== '') {
    apiKeyEncrypted = encrypt(String(data.api_key).trim());
  }

  if (data.user_id === null) {
    // 平台共享行：按 platform 唯一
    const result = await query(
      `INSERT INTO image_model_config (user_id, platform, model_name, api_key_encrypted, base_url, daily_quota, is_active)
       VALUES (NULL, $1, $2, $3, $4, $5, $6)
       ON CONFLICT (platform) WHERE user_id IS NULL DO UPDATE SET
         model_name        = EXCLUDED.model_name,
         api_key_encrypted = CASE WHEN EXCLUDED.api_key_encrypted IS NULL THEN image_model_config.api_key_encrypted
                                  ELSE EXCLUDED.api_key_encrypted END,
         base_url          = EXCLUDED.base_url,
         daily_quota       = EXCLUDED.daily_quota,
         is_active         = EXCLUDED.is_active,
         update_time       = NOW()
       RETURNING id`,
      [data.platform, data.model_name, apiKeyEncrypted, data.base_url || null,
       data.daily_quota ?? null, data.is_active ?? true]
    );
    return result.rows[0].id;
  }

  const result = await query(
    `INSERT INTO image_model_config (user_id, platform, model_name, api_key_encrypted, base_url, daily_quota, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id, platform) WHERE user_id IS NOT NULL DO UPDATE SET
       model_name        = EXCLUDED.model_name,
       api_key_encrypted = CASE WHEN EXCLUDED.api_key_encrypted IS NULL THEN image_model_config.api_key_encrypted
                                ELSE EXCLUDED.api_key_encrypted END,
       base_url          = EXCLUDED.base_url,
       daily_quota       = EXCLUDED.daily_quota,
       is_active         = EXCLUDED.is_active,
       update_time       = NOW()
     RETURNING id`,
    [data.user_id, data.platform, data.model_name, apiKeyEncrypted, data.base_url || null,
     data.daily_quota ?? null, data.is_active ?? true]
  );
  return result.rows[0].id;
}

/** 生图调用成功后配额 +1 */
export async function incrementImageModelUsage(id: number): Promise<void> {
  await query('UPDATE image_model_config SET used_today = COALESCE(used_today, 0) + 1, update_time = NOW() WHERE id = $1', [id]);
}

// ============ v3.x 小红书运营大师：发布台账 + 看板聚合（仅平台内自有数据） ============

/**
 * 小红书发布任务台账
 *
 * 只统计「小红书板块产出」的发布任务：`article → ai_writing_task.writing_system='xhs'`。
 * GEO 内容中枢创建、恰好勾选了 xhs 平台的任务不属于小红书板块，必须排除（v2.12.0 P4 隔离）。
 */
export async function getXhsPublishTasks(
  userId: number,
  page: number = 1,
  pageSize: number = 20,
  xhsCustomerId?: number | null,
): Promise<{ list: any[]; total: number }> {
  const offset = (Math.max(1, page) - 1) * pageSize;

  const filters: string[] = [
    `pt.user_id = $1`,
    `'xhs' = ANY(pt.target_platforms)`,
    // 只认小红书写作任务产出的发布任务（writing_system='xhs'，兼容历史 NULL 归为 geo）
    `EXISTS (SELECT 1 FROM ai_writing_task t2 WHERE t2.id = a.task_id AND COALESCE(t2.writing_system, 'geo') = 'xhs')`,
  ];
  const filterParams: any[] = [userId];
  if (xhsCustomerId) {
    filterParams.push(xhsCustomerId);
    // 客户过滤：历史任务 xhs_customer_id 为 NULL，天然被排除
    filters.push(`EXISTS (SELECT 1 FROM ai_writing_task t3 WHERE t3.id = a.task_id AND t3.xhs_customer_id = $${filterParams.length})`);
  }
  const whereSql = `WHERE ${filters.join(' AND ')}`;

  const countResult = await query(
    `SELECT COUNT(*)::int AS total FROM publish_task pt
       LEFT JOIN article a ON a.id = pt.article_id
      ${whereSql}`,
    filterParams
  );
  const result = await query(
    `SELECT pt.id, pt.article_id, pt.target_platforms, pt.status, pt.total_count,
            pt.completed_count, pt.failed_count, pt.scheduled_at, pt.create_time, pt.finished_at,
            a.title AS article_title, a.core_keyword AS article_core_keyword,
            (SELECT COUNT(*)::int FROM publish_record r
              WHERE r.task_id = pt.id AND r.platform = 'xhs' AND r.status = 'success') AS xhs_success_count,
            (SELECT COUNT(*)::int FROM publish_record r
              WHERE r.task_id = pt.id AND r.platform = 'xhs' AND r.status = 'failed') AS xhs_failed_count
       FROM publish_task pt
       LEFT JOIN article a ON a.id = pt.article_id
      ${whereSql}
      ORDER BY pt.create_time DESC
      LIMIT $${filterParams.length + 1} OFFSET $${filterParams.length + 2}`,
    [...filterParams, pageSize, offset]
  );
  return { list: result.rows, total: Number(countResult.rows[0]?.total || 0) };
}

/** 看板汇总指标（发布量 / 成功 / 失败 / 进行中 / 成功率 / 失败原因 TOP / 内容产量 / 账号健康分布） */
export async function getXhsDashboardOverview(userId: number, days: number = 30): Promise<any> {
  const interval = `${Math.max(1, Math.min(365, days))} days`;

  const statResult = await query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE pr.status = 'success')::int AS success,
       COUNT(*) FILTER (WHERE pr.status = 'failed')::int AS failed,
       COUNT(*) FILTER (WHERE pr.status IN ('pending', 'processing'))::int AS running
     FROM publish_record pr
     JOIN publish_task pt ON pt.id = pr.task_id
     LEFT JOIN article a ON a.id = pt.article_id
     WHERE pt.user_id = $1 AND pr.platform = 'xhs'
       AND EXISTS (SELECT 1 FROM ai_writing_task t2 WHERE t2.id = a.task_id AND COALESCE(t2.writing_system, 'geo') = 'xhs')
       AND pr.create_time >= NOW() - $2::interval`,
    [userId, interval]
  );
  const stat = statResult.rows[0] || { total: 0, success: 0, failed: 0, running: 0 };

  // 失败原因 TOP：publish_record 的失败原因列是 error_msg（设计文档写的 result_message 不存在，此处已修正）
  const reasonResult = await query(
    `SELECT COALESCE(NULLIF(LEFT(pr.error_msg, 60), ''), '未知错误') AS reason, COUNT(*)::int AS count
       FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       LEFT JOIN article a ON a.id = pt.article_id
      WHERE pt.user_id = $1 AND pr.platform = 'xhs' AND pr.status = 'failed'
        AND EXISTS (SELECT 1 FROM ai_writing_task t2 WHERE t2.id = a.task_id AND COALESCE(t2.writing_system, 'geo') = 'xhs')
        AND pr.create_time >= NOW() - $2::interval
      GROUP BY 1
      ORDER BY count DESC
      LIMIT 10`,
    [userId, interval]
  );

  const articleResult = await query(
    `SELECT COUNT(*)::int AS count
       FROM xhs_note_meta m
       JOIN article a ON a.id = m.article_id
      WHERE m.user_id = $1 AND a.create_time >= NOW() - $2::interval`,
    [userId, interval]
  );

  // 账号健康分布：账号池为运营者共享池，按平台整体统计（不按 user 过滤）
  const healthResult = await query(
    `SELECT health_status, COUNT(*)::int AS count
       FROM platform_auth
      WHERE platform = 'xhs'
      GROUP BY health_status`
  );

  const total = Number(stat.total || 0);
  const success = Number(stat.success || 0);
  return {
    days: Math.max(1, Math.min(365, days)),
    total,
    success,
    failed: Number(stat.failed || 0),
    running: Number(stat.running || 0),
    success_rate: total > 0 ? Math.round((success / total) * 1000) / 10 : 0,
    article_count: Number(articleResult.rows[0]?.count || 0),
    failure_reasons: reasonResult.rows,
    account_health: healthResult.rows,
  };
}

/** 按账号维度聚合 */
export async function getXhsDashboardByAccount(userId: number, days: number = 30): Promise<any[]> {
  const result = await query(
    `SELECT pr.platform_auth_id,
            COALESCE(pa.account_name, '未知账号') AS account_name,
            COALESCE(pa.health_status, 'unknown') AS health_status,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE pr.status = 'success')::int AS success,
            COUNT(*) FILTER (WHERE pr.status = 'failed')::int AS failed
       FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       LEFT JOIN article a ON a.id = pt.article_id
       LEFT JOIN platform_auth pa ON pa.id = pr.platform_auth_id
      WHERE pt.user_id = $1 AND pr.platform = 'xhs'
        AND EXISTS (SELECT 1 FROM ai_writing_task t2 WHERE t2.id = a.task_id AND COALESCE(t2.writing_system, 'geo') = 'xhs')
        AND pr.create_time >= NOW() - $2::interval
      GROUP BY pr.platform_auth_id, pa.account_name, pa.health_status
      ORDER BY total DESC`,
    [userId, `${Math.max(1, Math.min(365, days))} days`]
  );
  return result.rows;
}

/** 按时间（天）维度聚合 */
export async function getXhsDashboardByTime(userId: number, days: number = 30): Promise<any[]> {
  const result = await query(
    `SELECT to_char(pr.create_time, 'YYYY-MM-DD') AS date,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE pr.status = 'success')::int AS success,
            COUNT(*) FILTER (WHERE pr.status = 'failed')::int AS failed
       FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       LEFT JOIN article a ON a.id = pt.article_id
      WHERE pt.user_id = $1 AND pr.platform = 'xhs'
        AND EXISTS (SELECT 1 FROM ai_writing_task t2 WHERE t2.id = a.task_id AND COALESCE(t2.writing_system, 'geo') = 'xhs')
        AND pr.create_time >= NOW() - $2::interval
      GROUP BY 1
      ORDER BY 1 ASC`,
    [userId, `${Math.max(1, Math.min(365, days))} days`]
  );
  return result.rows;
}

// ============ 小红书图文写作系统（独立内核，XHS_WRITING_PLAN）============

/** 写作指令列表：平台预设（user_id IS NULL）+ 本人自建 */
export async function getXhsWritingInstructions(userId: number, onlyActive = false): Promise<any[]> {
  const result = await query(
    `SELECT * FROM xhs_writing_instruction
      WHERE user_id = $1 OR user_id IS NULL
      ${onlyActive ? 'AND is_active = true' : ''}
      ORDER BY (user_id IS NULL) DESC, id ASC`,
    [userId]
  );
  return result.rows;
}

export async function getXhsWritingInstructionById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_writing_instruction WHERE id = $1', [id]);
  return result.rows[0] || null;
}

/** 新建本人指令（预设指令由 migrate 种子写入） */
export async function createXhsWritingInstruction(data: {
  user_id: number;
  name: string;
  account_type: string;
  note_style?: string | null;
  title_prompt: string;
  body_prompt: string;
  cover_text_prompt?: string | null;
  topic_prompt?: string | null;
  image_script_prompt?: string | null;
  target_word_count?: number;
  emoji_level?: string;
  require_drawback?: boolean;
  include_image_script?: boolean;
}): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_writing_instruction
       (user_id, name, account_type, note_style, title_prompt, body_prompt,
        cover_text_prompt, topic_prompt, image_script_prompt,
        target_word_count, emoji_level, require_drawback, include_image_script, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true)
     RETURNING id`,
    [data.user_id, data.name, data.account_type, data.note_style || null,
     data.title_prompt, data.body_prompt, data.cover_text_prompt || null,
     data.topic_prompt || null, data.image_script_prompt || null,
     data.target_word_count ?? 700, data.emoji_level || 'medium',
     data.require_drawback ?? false, data.include_image_script ?? true]
  );
  return result.rows[0].id;
}

/**
 * 更新指令（WHERE 带 user_id 约束：预设指令 user_id IS NULL 与别人的指令都改不到）
 * 返回受影响行数，路由据此判断 404 / 403
 */
export async function updateXhsWritingInstruction(id: number, userId: number, data: Record<string, any>): Promise<number> {
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  const allowed = ['name', 'account_type', 'note_style', 'title_prompt', 'body_prompt',
                   'cover_text_prompt', 'topic_prompt', 'image_script_prompt',
                   'target_word_count', 'emoji_level', 'require_drawback', 'include_image_script', 'is_active'];
  for (const key of allowed) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (fields.length === 0) return 0;
  fields.push('update_time = NOW()');
  values.push(id, userId);
  const result = await query(
    `UPDATE xhs_writing_instruction SET ${fields.join(', ')} WHERE id = $${idx++} AND user_id = $${idx}`,
    values
  );
  return result.rowCount || 0;
}

/** 删除指令（同上，带 user_id 约束） */
export async function deleteXhsWritingInstruction(id: number, userId: number): Promise<number> {
  const result = await query('DELETE FROM xhs_writing_instruction WHERE id = $1 AND user_id = $2', [id, userId]);
  return result.rowCount || 0;
}

/** 读取任务的写作体系标记（用于执行分派，轻量单列查询） */
export async function getTaskWritingSystem(taskId: number): Promise<string> {
  const result = await query('SELECT writing_system FROM ai_writing_task WHERE id = $1', [taskId]);
  return String(result.rows[0]?.writing_system || 'geo');
}

/** 小红书写作任务详情（任务 + 小红书指令 + 企业知识库 三表 JOIN） */
export async function getXhsWritingTaskById(taskId: number): Promise<any | null> {
  const result = await query(
    `SELECT t.*,
            xi.name AS xhs_instruction_name, xi.account_type, xi.note_style,
            xi.title_prompt AS xhs_title_prompt, xi.body_prompt AS xhs_body_prompt,
            xi.cover_text_prompt AS xhs_cover_text_prompt, xi.topic_prompt AS xhs_topic_prompt,
            xi.image_script_prompt AS xhs_image_script_prompt,
            xi.target_word_count AS xhs_target_word_count, xi.emoji_level,
            xi.require_drawback, xi.include_image_script,
            k.company_full_name, k.company_short_name, k.city, k.industry,
            k.business_scope, k.entity_triples, k.intro_text, k.cases_text,
            k.products_services, k.product_features, k.user_pain_points,
            k.trust_endorsement, k.other_info
       FROM ai_writing_task t
       LEFT JOIN xhs_writing_instruction xi ON t.xhs_instruction_id = xi.id
       LEFT JOIN xhs_knowledge k ON t.xhs_knowledge_id = k.id
      WHERE t.id = $1`,
    [taskId]
  );
  return result.rows[0] || null;
}

// ============ 小红书 P4：独立客户体系（XHS_P4_ISOLATION）============

/** 客户列表：只返回当前运营者创建的客户 */
export async function getXhsCustomers(ownerUserId: number, includeInactive = false): Promise<any[]> {
  const result = await query(
    `SELECT c.*,
            (SELECT COUNT(*)::int FROM xhs_knowledge k WHERE k.xhs_customer_id = c.id AND k.is_active = true) AS knowledge_count,
            (SELECT COUNT(*)::int FROM xhs_note_meta m WHERE m.xhs_customer_id = c.id) AS note_count
       FROM xhs_customer c
      WHERE c.owner_user_id = $1
        ${includeInactive ? '' : 'AND c.is_active = true'}
      ORDER BY c.update_time DESC, c.id DESC`,
    [ownerUserId]
  );
  return result.rows;
}

export async function getXhsCustomerById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_customer WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createXhsCustomer(data: {
  owner_user_id: number;
  name: string;
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_wechat?: string | null;
  city?: string | null;
  industry?: string | null;
  remark?: string | null;
}): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_customer
       (owner_user_id, name, contact_name, contact_phone, contact_wechat, city, industry, remark)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [data.owner_user_id, data.name, data.contact_name || null, data.contact_phone || null,
     data.contact_wechat || null, data.city || null, data.industry || null,
     data.remark || null]
  );
  return result.rows[0].id;
}

/** 更新客户（SQL 带 owner_user_id 约束：越权返回 0 行） */
export async function updateXhsCustomer(id: number, ownerUserId: number, data: Record<string, any>): Promise<number> {
  const allowed = ['name', 'contact_name', 'contact_phone', 'contact_wechat', 'city', 'industry', 'remark', 'is_active'];
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of allowed) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (fields.length === 0) return 0;
  fields.push('update_time = NOW()');
  values.push(id, ownerUserId);
  const result = await query(
    `UPDATE xhs_customer SET ${fields.join(', ')} WHERE id = $${idx++} AND owner_user_id = $${idx}`,
    values
  );
  return result.rowCount || 0;
}

export async function deleteXhsCustomer(id: number, ownerUserId: number): Promise<number> {
  const result = await query('DELETE FROM xhs_customer WHERE id = $1 AND owner_user_id = $2', [id, ownerUserId]);
  return result.rowCount || 0;
}

/** 统计客户下的关联数据（删除前校验） */
export async function countXhsCustomerRefs(customerId: number): Promise<{ knowledge: number; notes: number; keywordLibraries: number }> {
  const result = await query(
    `SELECT
       (SELECT COUNT(*)::int FROM xhs_knowledge WHERE xhs_customer_id = $1) AS knowledge,
       (SELECT COUNT(*)::int FROM xhs_note_meta WHERE xhs_customer_id = $1) AS notes,
       (SELECT COUNT(*)::int FROM xhs_keyword_library WHERE xhs_customer_id = $1) AS keyword_libraries`,
    [customerId]
  );
  const row = result.rows[0] || { knowledge: 0, notes: 0, keyword_libraries: 0 };
  return {
    knowledge: Number(row.knowledge || 0),
    notes: Number(row.notes || 0),
    keywordLibraries: Number(row.keyword_libraries || 0),
  };
}

// ---------- 知识库 ----------

export async function getXhsKnowledges(customerId: number): Promise<any[]> {
  const result = await query(
    `SELECT * FROM xhs_knowledge
      WHERE xhs_customer_id = $1 AND is_active = true
      ORDER BY create_time ASC, id ASC`,
    [customerId]
  );
  return result.rows;
}

export async function getXhsKnowledgeById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_knowledge WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createXhsKnowledge(data: Record<string, any>): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_knowledge
       (xhs_customer_id, owner_user_id, name, company_full_name, company_short_name, city, address, industry,
        founded_year, business_scope, entity_triples, intro_text, cases_text,
        products_services, product_features, user_pain_points, trust_endorsement, other_info)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id`,
    [data.xhs_customer_id, data.owner_user_id, data.name || null, data.company_full_name,
     data.company_short_name || null, data.city || null, data.address || null, data.industry || null,
     data.founded_year || null, data.business_scope || null,
     JSON.stringify(data.entity_triples || []),
     data.intro_text || null, data.cases_text || null,
     data.products_services || null, data.product_features || null, data.user_pain_points || null,
     data.trust_endorsement || null, data.other_info || null]
  );
  return result.rows[0].id;
}

/** 更新知识库（SQL 带 owner_user_id 约束） */
export async function updateXhsKnowledge(id: number, ownerUserId: number, data: Record<string, any>): Promise<number> {
  const allowed = ['name', 'company_full_name', 'company_short_name', 'city', 'address', 'industry',
                   'founded_year', 'business_scope', 'entity_triples', 'intro_text', 'cases_text',
                   'products_services', 'product_features', 'user_pain_points', 'trust_endorsement', 'other_info', 'is_active'];
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of allowed) {
    if (data[key] !== undefined) {
      if (key === 'entity_triples') {
        fields.push(`${key} = $${idx++}::jsonb`);
        values.push(JSON.stringify(data[key] || []));
      } else {
        fields.push(`${key} = $${idx++}`);
        values.push(data[key]);
      }
    }
  }
  if (fields.length === 0) return 0;
  fields.push('update_time = NOW()');
  values.push(id, ownerUserId);
  const result = await query(
    `UPDATE xhs_knowledge SET ${fields.join(', ')} WHERE id = $${idx++} AND owner_user_id = $${idx}`,
    values
  );
  return result.rowCount || 0;
}

export async function deleteXhsKnowledge(id: number, ownerUserId: number): Promise<number> {
  const result = await query('DELETE FROM xhs_knowledge WHERE id = $1 AND owner_user_id = $2', [id, ownerUserId]);
  return result.rowCount || 0;
}

/** 统计知识库下的关联数据（图库数 / 引用它的任务数） */
export async function countXhsKnowledgeRefs(knowledgeId: number): Promise<{ images: number; tasks: number }> {
  const result = await query(
    `SELECT
       (SELECT COUNT(*)::int FROM xhs_image WHERE xhs_knowledge_id = $1) AS images,
       (SELECT COUNT(*)::int FROM ai_writing_task WHERE xhs_knowledge_id = $1) AS tasks`,
    [knowledgeId]
  );
  const row = result.rows[0] || { images: 0, tasks: 0 };
  return { images: Number(row.images || 0), tasks: Number(row.tasks || 0) };
}

// ---------- 关键词库（v2.15.0） ----------

/** 某客户的关键词库列表（带词数） */
export async function getXhsKeywordLibraries(customerId: number): Promise<any[]> {
  const result = await query(
    `SELECT l.*, (SELECT COUNT(*)::int FROM xhs_keyword k WHERE k.library_id = l.id) AS keyword_count
       FROM xhs_keyword_library l
      WHERE l.xhs_customer_id = $1 AND l.is_active = true
      ORDER BY l.create_time ASC, l.id ASC`,
    [customerId]
  );
  return result.rows;
}

export async function getXhsKeywordLibraryById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_keyword_library WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createXhsKeywordLibrary(data: Record<string, any>): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_keyword_library (xhs_customer_id, owner_user_id, name, remark)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [data.xhs_customer_id, data.owner_user_id, data.name, data.remark || null]
  );
  return result.rows[0].id;
}

/** 更新关键词库（SQL 带 owner_user_id 约束） */
export async function updateXhsKeywordLibrary(id: number, ownerUserId: number, data: Record<string, any>): Promise<number> {
  const allowed = ['name', 'remark', 'is_active'];
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of allowed) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (fields.length === 0) return 0;
  values.push(id, ownerUserId);
  const result = await query(
    `UPDATE xhs_keyword_library SET ${fields.join(', ')}, update_time = NOW()
      WHERE id = $${idx} AND owner_user_id = $${idx + 1}`,
    values
  );
  return result.rowCount || 0;
}

/** 删除关键词库（xhs_keyword 有 ON DELETE CASCADE 自动清理） */
export async function deleteXhsKeywordLibrary(id: number, ownerUserId: number): Promise<number> {
  const result = await query(
    'DELETE FROM xhs_keyword_library WHERE id = $1 AND owner_user_id = $2',
    [id, ownerUserId]
  );
  return result.rowCount || 0;
}

export async function getXhsKeywordById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_keyword WHERE id = $1', [id]);
  return result.rows[0] || null;
}

/** 某库的关键词列表（按排序 + id） */
export async function getXhsKeywords(libraryId: number): Promise<any[]> {
  const result = await query(
    'SELECT * FROM xhs_keyword WHERE library_id = $1 ORDER BY sort_order ASC, id ASC',
    [libraryId]
  );
  return result.rows;
}

/** 某客户全部关键词（跨库，用于生成时选词；带库名） */
export async function getXhsKeywordsByCustomer(customerId: number): Promise<any[]> {
  const result = await query(
    `SELECT k.*, l.name AS library_name
       FROM xhs_keyword k
       JOIN xhs_keyword_library l ON l.id = k.library_id
      WHERE k.xhs_customer_id = $1
      ORDER BY l.create_time ASC, l.id ASC, k.sort_order ASC, k.id ASC`,
    [customerId]
  );
  return result.rows;
}

/**
 * 批量加词（粘贴多行用）：库内已存在的词跳过（依赖 uq_xhs_keyword_lib_text）
 * 返回 { inserted, skipped }
 */
export async function bulkCreateXhsKeywords(
  libraryId: number,
  customerId: number,
  keywords: string[],
): Promise<{ inserted: number; skipped: number }> {
  const list = [...new Set(keywords.map((s) => String(s || '').trim()).filter(Boolean))];
  if (list.length === 0) return { inserted: 0, skipped: 0 };
  // 续接现有 sort_order，保持粘贴顺序
  const maxRow = await query('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM xhs_keyword WHERE library_id = $1', [libraryId]);
  let order = Number(maxRow.rows[0]?.max_order ?? -1) + 1;
  let inserted = 0;
  for (const kw of list) {
    const r = await query(
      `INSERT INTO xhs_keyword (library_id, xhs_customer_id, keyword, sort_order)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (library_id, keyword) DO NOTHING`,
      [libraryId, customerId, kw.slice(0, 128), order]
    );
    if ((r.rowCount || 0) > 0) {
      inserted++;
      order++;
    }
  }
  return { inserted, skipped: list.length - inserted };
}

/** 更新关键词（改词本身或排序；SQL 带 xhs_customer_id 约束防跨客户越权） */
export async function updateXhsKeyword(id: number, customerId: number, data: Record<string, any>): Promise<number> {
  const allowed = ['keyword', 'sort_order'];
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of allowed) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(key === 'keyword' ? String(data[key]).trim().slice(0, 128) : data[key]);
    }
  }
  if (fields.length === 0) return 0;
  values.push(id, customerId);
  const result = await query(
    `UPDATE xhs_keyword SET ${fields.join(', ')} WHERE id = $${idx} AND xhs_customer_id = $${idx + 1}`,
    values
  );
  return result.rowCount || 0;
}

/** 删除关键词 */
export async function deleteXhsKeyword(id: number, customerId: number): Promise<number> {
  const result = await query(
    'DELETE FROM xhs_keyword WHERE id = $1 AND xhs_customer_id = $2',
    [id, customerId]
  );
  return result.rowCount || 0;
}

// ---------- 图库 ----------

export async function getXhsImages(customerId: number, knowledgeId?: number | null, imageType?: string, opts?: { candidatesOnly?: boolean }): Promise<any[]> {
  const where: string[] = ['xhs_customer_id = $1'];
  const params: any[] = [customerId];
  let idx = 2;
  if (knowledgeId) {
    where.push(`xhs_knowledge_id = $${idx++}`);
    params.push(knowledgeId);
  }
  if (imageType && !opts?.candidatesOnly) {
    where.push(`image_type = $${idx++}`);
    params.push(imageType);
  }
  // v2.14.0 搜图候选池：默认列表排除候选；candidatesOnly 时只返回候选
  where.push(opts?.candidatesOnly ? `is_candidate = true` : `COALESCE(is_candidate, false) = false`);
  const result = await query(
    `SELECT * FROM xhs_image WHERE ${where.join(' AND ')}
      ORDER BY sort_order ASC, id DESC`,
    params
  );
  return result.rows;
}

export async function getXhsImageById(id: number): Promise<any | null> {
  const result = await query('SELECT * FROM xhs_image WHERE id = $1', [id]);
  return result.rows[0] || null;
}

export async function createXhsImage(data: Record<string, any>): Promise<number> {
  const result = await query(
    `INSERT INTO xhs_image
       (xhs_customer_id, xhs_knowledge_id, owner_user_id, image_type, url, file_path,
        original_name, file_size, mime_type, width, height, description, tags, sort_order, source, prompt, is_candidate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING id`,
    [data.xhs_customer_id, data.xhs_knowledge_id || null, data.owner_user_id, data.image_type, data.url,
     data.file_path || null, data.original_name || null, data.file_size || null, data.mime_type || null,
     data.width || null, data.height || null, data.description || null, data.tags || [],
     data.sort_order || 0, data.source || 'upload', data.prompt || null,
     // v2.14.0：搜图候选（true = 不进图库默认列表，人工挑选后才使用）
     data.is_candidate === true]
  );
  return result.rows[0].id;
}

/** 更新图库记录（SQL 带 owner_user_id 约束） */
export async function updateXhsImage(id: number, ownerUserId: number, data: Record<string, any>): Promise<number> {
  const allowed = ['image_type', 'description', 'tags', 'sort_order', 'xhs_knowledge_id', 'is_candidate'];
  const fields: string[] = [];
  const values: any[] = [];
  let idx = 1;
  for (const key of allowed) {
    if (data[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(data[key]);
    }
  }
  if (fields.length === 0) return 0;
  fields.push('update_time = NOW()');
  values.push(id, ownerUserId);
  const result = await query(
    `UPDATE xhs_image SET ${fields.join(', ')} WHERE id = $${idx++} AND owner_user_id = $${idx}`,
    values
  );
  return result.rowCount || 0;
}

export async function deleteXhsImage(id: number, ownerUserId: number): Promise<number> {
  const result = await query('DELETE FROM xhs_image WHERE id = $1 AND owner_user_id = $2', [id, ownerUserId]);
  return result.rowCount || 0;
}

/**
 * v2.13.0 覆盖式登记卡片产物：删除本笔记上一次的卡片图库行（按命名前缀匹配）
 * 保存卡片时先清后写，避免反复保存堆积重复图片（OSS 旧文件不清理，与封面重存行为一致）
 */
export async function deleteXhsImagesByArticleCard(xhsCustomerId: number, articleId: number): Promise<void> {
  await query(
    `DELETE FROM xhs_image
      WHERE xhs_customer_id = $1 AND source = 'compose' AND original_name LIKE $2`,
    [xhsCustomerId, `xhs-card-${articleId}-p%`]
  );
}

/**
 * v2.13.6：删除单篇笔记的全部 compose 合成图（图文卡片页 + 封面加字产物）
 * 只删本笔记生成的合成图；图库原图与其他笔记的产物不受影响
 */
export async function deleteXhsNoteComposeImages(xhsCustomerId: number, articleId: number): Promise<void> {
  await query(
    `DELETE FROM xhs_image
      WHERE xhs_customer_id = $1 AND source = 'compose'
        AND (original_name LIKE $2 OR original_name = $3)`,
    [xhsCustomerId, `xhs-card-${articleId}-p%`, `xhs-cover-${articleId}.png`]
  );
}

/**
 * v2.13.6：删除单篇小红书笔记（含发布记录/发布任务级联）
 * 依赖顺序：publish_record → publish_task → article（xhs_note_meta 有 ON DELETE CASCADE 自动清理）
 * @returns 删除的发布记录条数（前端提示用）
 */
export async function deleteXhsNote(articleId: number): Promise<number> {
  const rec = await query(
    `DELETE FROM publish_record
      WHERE task_id IN (SELECT id FROM publish_task WHERE article_id = $1)`,
    [articleId]
  );
  const count = rec.rowCount || 0;
  await query(`DELETE FROM publish_task WHERE article_id = $1`, [articleId]);
  await query(`DELETE FROM article WHERE id = $1`, [articleId]);
  return count;
}

/** v2.13.6：任务下文章的合成图清理定位信息（article_id + 客户归属），删除任务前清理 compose 图用 */
export async function getXhsTaskArticles(
  taskId: number,
): Promise<Array<{ article_id: number; xhs_customer_id: number | null }>> {
  const result = await query(
    `SELECT a.id AS article_id, m.xhs_customer_id
       FROM article a
       LEFT JOIN xhs_note_meta m ON m.article_id = a.id
      WHERE a.task_id = $1`,
    [taskId]
  );
  return result.rows.map((r: any) => ({
    article_id: Number(r.article_id),
    xhs_customer_id: r.xhs_customer_id != null ? Number(r.xhs_customer_id) : null,
  }));
}

/** v2.13.6：删除前置检查 —— 统计进行中的发布记录（按单篇 articleId 或整个任务 taskId） */
export async function countInflightXhsPublishRecords(
  opts: { articleId?: number; taskId?: number },
): Promise<number> {
  const params: any[] = [];
  let scope = '';
  if (opts.articleId) {
    params.push(opts.articleId);
    scope = 'a.id = $1';
  } else if (opts.taskId) {
    params.push(opts.taskId);
    scope = 'a.task_id = $1';
  } else {
    return 0;
  }
  const result = await query(
    `SELECT COUNT(*)::int AS n
       FROM publish_record pr
       JOIN publish_task pt ON pr.task_id = pt.id
       JOIN article a ON pt.article_id = a.id
      WHERE ${scope} AND pr.status IN ('pending', 'processing')`,
    params
  );
  return result.rows[0]?.n || 0;
}

/** 随机取图（生成笔记时用；只按客户 + 类型，可选限定知识库） */
export async function getRandomXhsImages(customerId: number, imageType: string, count: number, knowledgeId?: number | null): Promise<any[]> {
  if (count <= 0) return [];
  const params: any[] = [customerId, imageType];
  // v2.14.0 排除搜图候选（is_candidate=true 未采纳前不参与取图）
  let sql = `SELECT * FROM xhs_image WHERE xhs_customer_id = $1 AND image_type = $2 AND COALESCE(is_candidate, false) = false`;
  if (knowledgeId) {
    params.push(knowledgeId);
    sql += ` AND xhs_knowledge_id = $3`;
  }
  params.push(count);
  sql += ` ORDER BY RANDOM() LIMIT $${params.length}`;
  const result = await query(sql, params);
  return result.rows;
}

/**
 * 按笔记 id 找出它所属客户（供生成/发布链路复用）
 */
export async function getXhsNoteCustomerId(articleId: number): Promise<number | null> {
  const result = await query('SELECT xhs_customer_id FROM xhs_note_meta WHERE article_id = $1', [articleId]);
  return result.rows[0]?.xhs_customer_id ?? null;
}

