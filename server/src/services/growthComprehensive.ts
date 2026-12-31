/**
 * v3.1 综合任务：节点图 + 单次/循环/触发节点
 *
 * 真实执行：
 *  - content_produce：为选中的内容生产任务写入生产条数，本机完成渲染后才有可发布产物
 *  - publish（矩阵发布）：只引用本模块内容生产已产出的内容，按内容类型分别选择账号，生成矩阵发布任务
 *  - comment：调用领取制 claimCommentTask，模板保持可复用
 *  - exposure：创建真实公域曝光任务
 *  - dm_watch：开启私信值守（growth_watch_state）
 *  - wecom_reception：开启对应抖音账号的值守（growth_watch_state）并启用欢迎语规则
 *  - wecom_ops：创建企微朋友圈 / 企业群发待确认任务（不伪造发送）
 *  - trigger：好友通过 / 线索回信 / 新评论线索 命中后真实更新线索阶段
 */
import crypto from 'crypto';
import { pool, query } from '../db';
import { claimCommentTask, createCommentTask, createGrowthExposureTask, getGrowthTestMode } from './growthRepository';
import { createGroupTask, createMomentTask } from './growthWecom';
import { normalizePlanType, PLAN_TYPE_ALLOWED_STAGES } from './growthPlanTypes';

export type NodeType = 'single' | 'loop' | 'trigger';
export type NodeStage =
  | 'content_produce'
  | 'publish'
  | 'comment'
  | 'exposure'
  | 'dm_watch'
  | 'wecom_reception'
  | 'wecom_ops';

export interface ComprehensiveNodeInput {
  id?: number;
  node_key: string;
  node_type: NodeType;
  stage: NodeStage;
  title?: string;
  config?: any;
  seq?: number;
  status?: string;
  position?: { x: number; y: number };
}

export interface ComprehensiveSaveInput {
  name: string;
  goal?: string;
  graph?: any;
  nodes?: ComprehensiveNodeInput[];
  plan_type?: string;
  business_card_id?: number | null;
  category?: string;
  preset_key?: string;
  key_config?: any;
}

const STAGE_SET = new Set([
  'content_produce',
  'publish',
  'comment',
  'exposure',
  'dm_watch',
  'wecom_reception',
  'wecom_ops',
]);
const NODE_TYPE_SET = new Set(['single', 'loop', 'trigger']);

function normalizeNode(input: ComprehensiveNodeInput): ComprehensiveNodeInput {
  const stage = STAGE_SET.has(String(input.stage)) ? (String(input.stage) as NodeStage) : 'comment';
  const nodeType = NODE_TYPE_SET.has(String(input.node_type))
    ? (String(input.node_type) as NodeType)
    : 'single';
  return {
    ...input,
    node_key: String(input.node_key || crypto.randomUUID()).slice(0, 64),
    stage,
    node_type: nodeType,
    title: String(input.title || '').slice(0, 128),
    config: input.config && typeof input.config === 'object' ? input.config : {},
  };
}

/* ---------------- 任务 CRUD ---------------- */

export async function listComprehensiveTasks(userId: number) {
  const result = await query(
    `SELECT t.*, bc.name AS business_card_name, bc.theme_color AS business_card_color,
            (SELECT COUNT(*)::int FROM growth_comprehensive_node n WHERE n.task_id = t.id) AS node_count,
            (SELECT COUNT(*)::int FROM growth_comprehensive_node n
             WHERE n.task_id = t.id AND n.status IN ('pending','running')) AS active_node_count,
            (SELECT MAX(n.last_run_at) FROM growth_comprehensive_node n WHERE n.task_id = t.id) AS last_run_at
     FROM growth_comprehensive_task t
     LEFT JOIN growth_business_card bc ON bc.id = t.business_card_id
     WHERE t.user_id = $1
     ORDER BY t.created_at DESC
     LIMIT 100`,
    [userId],
  );
  return result.rows;
}

export async function getComprehensiveTask(userId: number, id: number) {
  const taskRes = await query(
    `SELECT * FROM growth_comprehensive_task WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  const task = taskRes.rows[0];
  if (!task) return null;
  const nodesRes = await query(
    `SELECT * FROM growth_comprehensive_node WHERE task_id = $1 AND user_id = $2 ORDER BY seq ASC, id ASC`,
    [id, userId],
  );
  return { task, nodes: nodesRes.rows };
}

export async function saveComprehensiveTask(
  userId: number,
  id: number | null,
  input: ComprehensiveSaveInput,
) {
  const name = String(input.name || '').trim().slice(0, 128);
  if (!name) return { error: '请填写综合任务名称' as const };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let taskId = Number(id) || 0;
    let curPlanType = normalizePlanType(input.plan_type);
    if (taskId) {
      const owned = await client.query(
        `SELECT plan_type FROM growth_comprehensive_task WHERE id = $1 AND user_id = $2`,
        [taskId, userId],
      );
      if (!owned.rows[0]) {
        await client.query('ROLLBACK');
        return { error: '综合任务不存在' as const };
      }
      curPlanType = input.plan_type !== undefined ? normalizePlanType(input.plan_type) : normalizePlanType(owned.rows[0].plan_type);
      // 只更新调用方显式传入的字段，避免节点编辑器保存 name/nodes 时覆盖卡片墙设置的 category / business_card_id
      const sets: string[] = ['name = $3', 'goal = $4', 'graph = COALESCE($5::jsonb, graph)', 'updated_at = NOW()'];
      const params: any[] = [taskId, userId, name, input.goal || null, input.graph ? JSON.stringify(input.graph) : null];
      const pushSet = (sql: string, val: any) => { params.push(val); sets.push(`${sql} = $${params.length}`); };
      if (input.plan_type !== undefined) pushSet('plan_type', curPlanType);
      if (input.business_card_id !== undefined) pushSet('business_card_id', input.business_card_id ? Number(input.business_card_id) : null);
      if (input.category !== undefined) pushSet('category', String(input.category || '默认分组').slice(0, 64));
      if (input.preset_key !== undefined) pushSet('preset_key', input.preset_key ? String(input.preset_key).slice(0, 64) : null);
      if (input.key_config !== undefined) {
        params.push(input.key_config && typeof input.key_config === 'object' ? JSON.stringify(input.key_config) : null);
        sets.push(`key_config = $${params.length}::jsonb`);
      }
      await client.query(`UPDATE growth_comprehensive_task SET ${sets.join(', ')} WHERE id = $1 AND user_id = $2`, params);
    } else {
      const inserted = await client.query(
        `INSERT INTO growth_comprehensive_task (user_id, name, goal, status, graph, plan_type, business_card_id, category, preset_key, key_config)
         VALUES ($1, $2, $3, 'draft', COALESCE($4::jsonb, '{}'::jsonb), $5, $6, $7, $8, $9::jsonb)
         RETURNING id`,
        [
          userId,
          name,
          input.goal || null,
          input.graph ? JSON.stringify(input.graph) : null,
          curPlanType,
          input.business_card_id ? Number(input.business_card_id) : null,
          String(input.category || '默认分组').slice(0, 64) || '默认分组',
          input.preset_key ? String(input.preset_key).slice(0, 64) : null,
          input.key_config && typeof input.key_config === 'object' ? JSON.stringify(input.key_config) : null,
        ],
      );
      taskId = Number(inserted.rows[0].id);
    }

    if (Array.isArray(input.nodes)) {
      // 统一节点模式白名单：不同计划类型只包含各自允许的节点种类
      const allowedStages = PLAN_TYPE_ALLOWED_STAGES[curPlanType] || PLAN_TYPE_ALLOWED_STAGES.comprehensive;
      const validNodes = input.nodes.filter((n) => allowedStages.includes(String(n.stage) as any));
      const keepKeys: string[] = [];
      for (let i = 0; i < validNodes.length; i += 1) {
        const node = normalizeNode(validNodes[i]);
        keepKeys.push(node.node_key);
        const seq = Number(node.seq) || i + 1;
        const existing = await client.query(
          `SELECT id FROM growth_comprehensive_node WHERE task_id = $1 AND node_key = $2`,
          [taskId, node.node_key],
        );
        if (existing.rows[0]) {
          await client.query(
            `UPDATE growth_comprehensive_node
             SET node_type = $3, stage = $4, title = $5, config = $6::jsonb, seq = $7,
                 status = COALESCE($8, status), updated_at = NOW()
             WHERE task_id = $1 AND node_key = $2`,
            [
              taskId,
              node.node_key,
              node.node_type,
              node.stage,
              node.title || null,
              JSON.stringify(node.config || {}),
              seq,
              node.status || null,
            ],
          );
        } else {
          await client.query(
            `INSERT INTO growth_comprehensive_node
               (task_id, user_id, node_key, node_type, stage, title, config, status, seq)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
            [
              taskId,
              userId,
              node.node_key,
              node.node_type,
              node.stage,
              node.title || null,
              JSON.stringify(node.config || {}),
              node.status || 'draft',
              seq,
            ],
          );
        }
      }
      if (keepKeys.length > 0) {
        await client.query(
          `DELETE FROM growth_comprehensive_node
           WHERE task_id = $1 AND NOT (node_key = ANY($2::text[]))`,
          [taskId, keepKeys],
        );
      } else {
        await client.query(`DELETE FROM growth_comprehensive_node WHERE task_id = $1`, [taskId]);
      }
    }

    await client.query('COMMIT');
    return await getComprehensiveTask(userId, taskId);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteComprehensiveTask(userId: number, id: number) {
  const result = await query(
    `DELETE FROM growth_comprehensive_task WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return (result.rowCount || 0) > 0;
}

/* ---------------- 时间计算（按上海时区） ---------------- */

function shanghaiParts(from: Date) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(from)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return parts;
}

function parseTimes(config: any): string[] {
  const raw = config?.schedule?.times;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((t: any) => String(t).trim())
    .filter((t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))
    .sort();
}

export function computeNextRun(config: any, from = new Date()): Date {
  const interval = Math.max(0, Number(config?.schedule?.interval_minutes) || 0);
  if (interval > 0) return new Date(from.getTime() + interval * 60_000);
  const times = parseTimes(config);
  if (times.length === 0) return new Date(from.getTime() + 24 * 3600_000);
  const rawDays = Array.isArray(config?.schedule?.days) ? config.schedule.days : [];
  const days = rawDays
    .map((d: any) => Number(d))
    .filter((d: number) => Number.isInteger(d) && d >= 1 && d <= 7);
  const parts = shanghaiParts(from);
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  for (let offset = 0; offset < 8; offset += 1) {
    const base = new Date(Date.UTC(year, month - 1, day + offset));
    const dow = base.getUTCDay() === 0 ? 7 : base.getUTCDay();
    if (days.length > 0 && !days.includes(dow)) continue;
    for (const t of times) {
      const [h, m] = t.split(':').map(Number);
      const ts = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), h, m) - 8 * 3600_000;
      if (ts > from.getTime() + 30_000) return new Date(ts);
    }
  }
  return new Date(from.getTime() + 24 * 3600_000);
}

/* ---------------- 节点执行 ---------------- */

export async function setComprehensiveStatus(userId: number, id: number, status: string) {
  const allowed = ['draft', 'active', 'paused', 'done'];
  if (!allowed.includes(status)) return { error: '状态不支持' as const };
  const taskRes = await query(
    `UPDATE growth_comprehensive_task SET status = $3, updated_at = NOW()
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [id, userId, status],
  );
  if (!taskRes.rows[0]) return { error: '综合任务不存在' as const };

  if (status === 'active') {
    const nodesRes = await query(
      `SELECT * FROM growth_comprehensive_node WHERE task_id = $1 AND user_id = $2`,
      [id, userId],
    );
    for (const node of nodesRes.rows) {
      const nextRun = node.node_type === 'loop' ? computeNextRun(node.config || {}) : null;
      await query(
        `UPDATE growth_comprehensive_node
         SET status = CASE WHEN status = 'done' THEN 'done' ELSE 'pending' END,
             next_run_at = $2, updated_at = NOW()
         WHERE id = $1`,
        [node.id, nextRun ? nextRun.toISOString() : null],
      );
    }
  } else if (status === 'paused') {
    await query(
      `UPDATE growth_comprehensive_node SET status = 'paused', updated_at = NOW()
       WHERE task_id = $1 AND user_id = $2 AND status IN ('pending','running')`,
      [id, userId],
    );
  }
  return await getComprehensiveTask(userId, id);
}

async function recordRun(
  userId: number,
  taskId: number,
  nodeId: number,
  action: 'materialize' | 'trigger',
  status: 'running' | 'success' | 'failed' | 'skipped',
  detail?: any,
  errorMsg?: string,
) {
  const result = await query(
    `INSERT INTO growth_comprehensive_run
       (user_id, task_id, node_id, action, status, detail, error_msg, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
     RETURNING id`,
    [
      userId,
      taskId,
      nodeId,
      action,
      status,
      detail ? JSON.stringify(detail) : null,
      errorMsg || null,
      status === 'running' ? null : new Date().toISOString(),
    ],
  );
  return result.rows[0]?.id as number;
}

/* ---------------- 内容生产 / 矩阵发布 ---------------- */

const CONTENT_MODES = new Set(['storyboard', 'free', 'oneclick', 'digital']);
const CONTENT_STATUS = new Set(['draft', 'rendering', 'done', 'failed']);

/** 矩阵发布仅支持的平台（其余平台不再出现在节点配置中） */
const MATRIX_PLATFORM_OPTIONS = [
  { value: 'dy', label: '抖音' },
  { value: 'xhs', label: '小红书' },
  { value: 'wxgzh', label: '微信公众号' },
  { value: 'sph', label: '视频号' },
];
const MATRIX_PLATFORM_SET = new Set(MATRIX_PLATFORM_OPTIONS.map((p) => p.value));

export async function listGrowthContentTasks(userId: number) {
  const result = await query(
    `SELECT id, task_key, name, content_type, mode, status, progress,
            planned_outputs, outputs, real_render, source, detail, created_at, updated_at
     FROM growth_content_task
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT 200`,
    [userId],
  );
  return result.rows;
}

/** 桌面端内容生产任务同步（本机任务 → 云端，供矩阵发布选择） */
export async function syncGrowthContentTasks(userId: number, tasks: any[]) {
  const list = Array.isArray(tasks) ? tasks.slice(0, 100) : [];
  const saved: any[] = [];
  for (const item of list) {
    const taskKey = String(item?.task_key || '').trim().slice(0, 64);
    const name = String(item?.name || '').trim().slice(0, 128);
    if (!taskKey || !name) continue;
    const contentType = item?.content_type === 'article' ? 'article' : 'video';
    const mode = CONTENT_MODES.has(String(item?.mode)) ? String(item.mode) : 'oneclick';
    const status = CONTENT_STATUS.has(String(item?.status)) ? String(item.status) : 'draft';
    const progress = Math.max(0, Math.min(100, Number(item?.progress) || 0));
    const plannedOutputs = Math.max(0, Math.min(1000, Number(item?.planned_outputs) || 0));
    const outputs = Math.max(0, Math.min(1000, Number(item?.outputs) || 0));
    const detail = item?.detail && typeof item.detail === 'object' ? item.detail : {};
    const result = await query(
      `INSERT INTO growth_content_task
         (user_id, task_key, name, content_type, mode, status, progress, planned_outputs, outputs, real_render, source, detail, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'studio',$11::jsonb,NOW())
       ON CONFLICT (user_id, task_key) DO UPDATE SET
         name = EXCLUDED.name,
         content_type = EXCLUDED.content_type,
         mode = EXCLUDED.mode,
         status = EXCLUDED.status,
         progress = EXCLUDED.progress,
         planned_outputs = EXCLUDED.planned_outputs,
         outputs = EXCLUDED.outputs,
         real_render = EXCLUDED.real_render,
         detail = COALESCE(growth_content_task.detail, '{}'::jsonb) || COALESCE(EXCLUDED.detail, '{}'::jsonb),
         updated_at = NOW()
       RETURNING *`,
      [
        userId,
        taskKey,
        name,
        contentType,
        mode,
        status,
        progress,
        plannedOutputs,
        outputs,
        Boolean(item?.real_render),
        JSON.stringify(detail),
      ],
    );
    saved.push(result.rows[0]);
  }
  return saved;
}

/** 内容生产节点（旧配置兼容）：在云端登记一条待制作任务，桌面端「内容生产」拉取后本机渲染 */
async function createLegacyContentTaskForNode(userId: number, node: any, config: any) {
  const name = String(config?.name || node.title || '综合任务-内容生产').trim().slice(0, 128);
  if (!name) throw new Error('内容生产节点未填写任务名称');
  const mode = CONTENT_MODES.has(String(config?.mode)) ? String(config.mode) : 'oneclick';
  const plannedOutputs = Math.max(1, Math.min(100, Number(config?.planned_outputs) || 5));
  const requirements = String(config?.requirements || '').trim().slice(0, 2000);
  const detail = {
    script: config?.script ? String(config.script).slice(0, 5000) : undefined,
    requirements: requirements || undefined,
    from_comprehensive_node: Number(node.id) || undefined,
  };
  const result = await query(
    `INSERT INTO growth_content_task
       (user_id, task_key, name, content_type, mode, status, progress, planned_outputs, outputs, real_render, source, detail)
     VALUES ($1,$2,$3,'video',$4,'draft',0,$5,0,FALSE,'comprehensive',$6::jsonb)
     RETURNING id, task_key, name, mode, planned_outputs`,
    [
      userId,
      `ct_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      name,
      mode,
      plannedOutputs,
      JSON.stringify(detail),
    ],
  );
  return result.rows[0];
}

interface ContentPlanItem {
  id: number;
  outputs: number;
}

function parseContentPlanItems(config: any): ContentPlanItem[] {
  const raw = Array.isArray(config?.content_tasks) ? config.content_tasks : [];
  const items = new Map<number, ContentPlanItem>();
  for (const item of raw) {
    const id = Number(typeof item === 'object' && item ? item.id : item);
    if (!Number.isFinite(id) || id <= 0) continue;
    const outputs = Math.max(1, Math.min(50, Number(item?.outputs) || 1));
    items.set(id, { id, outputs });
  }
  return Array.from(items.values());
}

/** 内容生产节点：选中已有生产任务并分别写入生产条数，渲染仍在桌面端完成 */
async function planContentTasksForNode(userId: number, node: any, config: any) {
  const items = parseContentPlanItems(config);
  if (items.length === 0) {
    // 兼容旧节点配置：按名称/模式新建一条任务
    return { legacy: true as const, task: await createLegacyContentTaskForNode(userId, node, config) };
  }
  const ids = items.map((item) => item.id);
  const result = await query(
    `SELECT id, name, content_type, status, planned_outputs, outputs
     FROM growth_content_task WHERE user_id = $1 AND id = ANY($2::int[])`,
    [userId, ids],
  );
  const found = new Map<number, any>(result.rows.map((row: any) => [Number(row.id), row]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) throw new Error(`内容生产任务 #${missing.join('、#')} 不存在`);

  const planned: any[] = [];
  for (const item of items) {
    const row = found.get(item.id);
    await query(
      `UPDATE growth_content_task
       SET planned_outputs = $3,
           detail = COALESCE(detail, '{}'::jsonb) || $4::jsonb,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [
        item.id,
        userId,
        item.outputs,
        JSON.stringify({ from_comprehensive_node: Number(node.id) || undefined }),
      ],
    );
    planned.push({
      content_task_id: item.id,
      name: row?.name,
      content_type: row?.content_type || 'video',
      planned_outputs: item.outputs,
      outputs: Number(row?.outputs) || 0,
    });
  }
  return { legacy: false as const, planned };
}

/** 解析节点排期时间：datetime-local 按上海时区解释；带时区的 ISO 直接使用 */
function parseScheduledAt(raw: any): Date | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (!m) return null;
  const ts = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] || 0),
  ) - 8 * 3600_000;
  return new Date(ts);
}

/** 内容类型可发布的平台：视频可发抖音/小红书/视频号，图文可发小红书/公众号 */
const CONTENT_TYPE_PLATFORMS: Record<'video' | 'article', Set<string>> = {
  video: new Set(['dy', 'xhs', 'sph']),
  article: new Set(['xhs', 'wxgzh']),
};
const CONTENT_TYPE_LABELS: Record<'video' | 'article', string> = {
  video: '视频',
  article: '图文',
};

function contentPlanType(raw: any): 'video' | 'article' {
  return raw === 'article' ? 'article' : 'video';
}

function numberList(value: any): number[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set<number>(
      value
        .map((v: any) => Number(v))
        .filter((v: number) => Number.isFinite(v) && v > 0),
    ),
  );
}

/** 矩阵发布节点：只允许引用内容生产已产出的内容，并按内容类型分别指定发布账号 */
async function createPublishTasksForNode(userId: number, node: any, config: any) {
  const contentTaskIds = numberList(config?.content_task_ids);
  const platforms: string[] = Array.isArray(config?.platforms)
    ? Array.from(
        new Set<string>(
          config.platforms
            .map((v: any) => String(v))
            .filter((v: string) => MATRIX_PLATFORM_SET.has(v)),
        ),
      )
    : [];
  if (contentTaskIds.length === 0) throw new Error('矩阵发布节点未选择内容生产产物');

  const result = await query(
    `SELECT id, name, content_type, outputs FROM growth_content_task
     WHERE user_id = $1 AND id = ANY($2::int[])`,
    [userId, contentTaskIds],
  );
  const found = new Map<number, any>(result.rows.map((row: any) => [Number(row.id), row]));
  const missing = contentTaskIds.filter((id) => !found.has(id));
  if (missing.length > 0) throw new Error(`内容生产任务 #${missing.join('、#')} 不存在`);
  const notReady = contentTaskIds
    .map((id) => found.get(id))
    .filter((row) => Number(row?.outputs || 0) <= 0);
  if (notReady.length > 0) {
    throw new Error(`内容「${notReady.map((row) => row.name).join('、')}」还没有产出，请先在本机「内容生产」完成渲染`);
  }

  // v3.3：账号按内容类型分别选择；旧配置 account_ids 作为所有类型的兜底
  const legacyAccountIds = numberList(config?.account_ids);
  const byTypeRaw =
    config?.accounts_by_type && typeof config.accounts_by_type === 'object' ? config.accounts_by_type : {};
  const accountsByType: Record<'video' | 'article', number[]> = {
    video: numberList(byTypeRaw.video).length > 0 ? numberList(byTypeRaw.video) : legacyAccountIds,
    article: numberList(byTypeRaw.article).length > 0 ? numberList(byTypeRaw.article) : legacyAccountIds,
  };
  const allAccountIds = Array.from(new Set([...accountsByType.video, ...accountsByType.article]));
  let accountRows: any[] = [];
  if (allAccountIds.length > 0) {
    const accountRes = await query(
      `SELECT id, platform, growth_agent_id FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth' AND id = ANY($2::int[])`,
      [String(userId), allAccountIds],
    );
    accountRows = accountRes.rows;
  }

  const rawMode = String(config?.schedule_mode || 'now');
  const scheduleMode = ['now', 'time', 'interval'].includes(rawMode) ? rawMode : 'now';
  let scheduledAt: Date | null = null;
  if (scheduleMode === 'time') {
    const parsed = parseScheduledAt(config?.scheduled_at);
    if (!parsed) {
      throw new Error('矩阵发布节点未填写有效的发布时间');
    }
    scheduledAt = parsed;
  }
  const intervalMinutes =
    scheduleMode === 'interval'
      ? Math.max(1, Math.min(1440, Number(config?.interval_minutes) || 30))
      : null;

  const created: Array<{
    content_task_id: number;
    content_type: 'video' | 'article';
    platform: string;
    publish_task_id: number;
    account_id?: number;
  }> = [];

  const insertTask = async (
    contentTaskId: number,
    contentType: 'video' | 'article',
    platform: string,
    account?: any,
  ) => {
    const inserted = await query(
      `INSERT INTO growth_publish_task
         (user_id, content_task_id, platform, status, source, comprehensive_node_id,
          account_id, agent_id, schedule_mode, scheduled_at, interval_minutes)
       VALUES ($1,$2,$3,'pending','comprehensive',$4,$5,$6,$7,$8,$9)
       RETURNING id`,
      [
        userId,
        contentTaskId,
        platform,
        Number(node.id) || null,
        account ? Number(account.id) : null,
        account?.growth_agent_id ? Number(account.growth_agent_id) : null,
        scheduleMode,
        scheduledAt ? scheduledAt.toISOString() : null,
        intervalMinutes,
      ],
    );
    created.push({
      content_task_id: contentTaskId,
      content_type: contentType,
      platform,
      publish_task_id: Number(inserted.rows[0].id),
      ...(account ? { account_id: Number(account.id) } : {}),
    });
  };

  for (const contentTaskId of contentTaskIds) {
    const row = found.get(contentTaskId);
    const contentType = contentPlanType(row?.content_type);
    const typeLabel = CONTENT_TYPE_LABELS[contentType];
    const selectedIds = accountsByType[contentType];
    if (selectedIds.length > 0) {
      const typeAccounts = accountRows.filter(
        (account: any) =>
          selectedIds.includes(Number(account.id)) &&
          CONTENT_TYPE_PLATFORMS[contentType].has(String(account.platform)),
      );
      if (typeAccounts.length === 0) {
        throw new Error(`矩阵发布节点为「${typeLabel}」选择的账号与内容类型不匹配，请重新选择`);
      }
      for (const account of typeAccounts) {
        await insertTask(contentTaskId, contentType, String(account.platform), account);
      }
    } else {
      const typePlatforms = platforms.filter((p) => CONTENT_TYPE_PLATFORMS[contentType].has(p));
      if (typePlatforms.length === 0) {
        throw new Error(`矩阵发布节点未为「${typeLabel}」选择发布账号或平台`);
      }
      for (const platform of typePlatforms) {
        await insertTask(contentTaskId, contentType, platform);
      }
    }
  }
  return created;
}

/* ---------------- 评论截流节点：节点内配置或复用模板 ---------------- */

function stringList(value: any): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((v) => String(v).trim()).filter(Boolean))).slice(0, 50);
}

function stringValue(value: any, max = 500): string {
  return String(value || '').trim().slice(0, max);
}

/** 评论筛选条件：只保留当前支持的意向分与包含/排除词 */
function commentFiltersOf(config: any) {
  const raw = config?.filters && typeof config.filters === 'object' ? config.filters : {};
  const levels = Array.isArray(raw.intent_levels)
    ? Array.from(new Set(raw.intent_levels.map((x: any) => String(x).toUpperCase()).filter((x: string) => ['A', 'B', 'C'].includes(x))))
    : [];
  return {
    min_score: Math.max(0, Math.min(100, Number(raw.min_score) || 0)),
    include_words: stringList(raw.include_words),
    exclude_words: stringList(raw.exclude_words),
    ...(levels.length > 0 ? { intent_levels: levels } : {}),
    comment_days: Math.max(0, Math.min(365, Number(raw.comment_days) || 0)),
  };
}

/** 评论节点内联配置签名：配置变化时重新生成任务，避免循环节点反复建任务 */
function commentConfigSignature(config: any, node: any): string {
  const payload = {
    node_title: stringValue(node?.title, 128),
    name: stringValue(config?.name, 128),
    target_type: config?.target_type === 'video' ? 'video' : 'search',
    target_url: stringValue(config?.target_url, 500),
    keywords: stringList(config?.keywords),
    benchmarks: stringList(config?.benchmarks),
    scope_industry: stringValue(config?.scope_industry, 128),
    scope_region: stringValue(config?.scope_region, 128),
    needs: stringValue(config?.needs, 1000),
    max_comments: Number(config?.max_comments) || 100,
    auto_dm: config?.auto_dm !== false,
    require_confirm: config?.require_confirm === true,
    filters: commentFiltersOf(config),
  };
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex');
}

/** 评论节点任务来源：已有模板直接复用；节点内配置按签名复用/新建 */
async function resolveCommentTaskForNode(userId: number, node: any, config: any): Promise<number> {
  const source = String(config?.source || (config?.task_id ? 'template' : 'inline'));
  if (source === 'template') {
    const taskId = Number(config?.task_id) || 0;
    if (!taskId) throw new Error('评论节点未选择评论任务模板');
    return taskId;
  }

  // 节点内不再填写任务名称，用节点标题生成稳定名称
  const name = stringValue(config?.name, 128) || `${stringValue(node?.title, 64) || '综合任务'}-评论截流`;
  const targetType = config?.target_type === 'video' ? 'video' : 'search';
  const targetUrl = stringValue(config?.target_url, 500);
  const keywords = stringList(config?.keywords);
  const benchmarks = stringList(config?.benchmarks);
  if (targetType === 'video' && !targetUrl) throw new Error('评论节点未填写目标视频链接');
  if (targetType === 'search' && keywords.length === 0 && benchmarks.length === 0) {
    throw new Error('评论节点至少填写一个视频搜索关键词或对标账号');
  }

  const signature = commentConfigSignature(config, node);
  const reusableId = Number(config?.inline_task_id) || 0;
  if (reusableId && config?.inline_sig === signature) {
    const exists = await query(
      `SELECT id FROM growth_comment_task WHERE id = $1 AND user_id = $2`,
      [reusableId, userId],
    );
    if (exists.rows[0]) return reusableId;
  }

  const videoLimit = Math.max(1, Math.min(50, Number(config?.video_limit) || 10));
  const perVideo = Math.max(10, Math.min(200, Number(config?.comments_per_video) || 50));
  const maxComments = Math.max(1, Math.min(2000, Number(config?.max_comments) || 100));
  const created = await createCommentTask(userId, {
    name,
    target_type: targetType,
    target_url: targetType === 'video' ? targetUrl : undefined,
    keywords: targetType === 'search' ? keywords : [],
    benchmarks: targetType === 'search' ? benchmarks : [],
    scope_industry: stringValue(config?.scope_industry, 128) || undefined,
    scope_region: stringValue(config?.scope_region, 128) || undefined,
    needs: stringValue(config?.needs, 1000) || undefined,
    search_mode: benchmarks.length > 0 ? 'mixed' : 'keyword',
    video_limit: videoLimit,
    comments_per_video: perVideo,
    max_comments: maxComments,
    auto_dm: config?.auto_dm !== false,
    filters: commentFiltersOf(config),
    require_confirm: config?.require_confirm === true,
  });
  if ('error' in created) throw new Error(String(created.error));
  const taskId = Number(created.tasks?.[0]?.id) || 0;
  if (!taskId) throw new Error('评论任务创建失败');

  await query(
    `UPDATE growth_comprehensive_node
     SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb, updated_at = NOW()
     WHERE id = $1`,
    [Number(node.id), JSON.stringify({ inline_task_id: taskId, inline_sig: signature })],
  );
  return taskId;
}


/** 开启账号私信值守（无记录时自动创建） */
async function enableWatchForAccounts(userId: number, accountIds: number[], interval: number) {
  const updated: number[] = [];
  for (const accountId of accountIds) {
    const upserted = await query(
      `INSERT INTO growth_watch_state (account_id, user_id, enabled, interval_minutes, status, updated_at)
       SELECT pa.id, $1, TRUE, $3, 'idle', NOW()
       FROM platform_auth pa
       WHERE pa.id = $2 AND pa.user_id = $1::text AND pa.platform_type = 'growth'
       ON CONFLICT (account_id) DO UPDATE SET
         enabled = TRUE, interval_minutes = EXCLUDED.interval_minutes,
         status = 'idle', error_msg = NULL, updated_at = NOW()
       RETURNING account_id`,
      [userId, accountId, interval],
    );
    if (!upserted.rows[0]) throw new Error(`账号 #${accountId} 不存在或不属于当前用户`);
    updated.push(accountId);
  }
  return updated;
}

async function executeStage(userId: number, node: any) {
  const baseConfig = node.config && typeof node.config === 'object' ? node.config : {};
  // 业务卡片驱动：节点未填的行业 / 地区 / 需求 / 关键词自动由该计划绑定的业务卡片补齐（节点已填优先）
  let bizCard: any = null;
  try {
    const tRes = await query(`SELECT business_card_id FROM growth_comprehensive_task WHERE id = $1`, [node.task_id]);
    const bcId = tRes.rows[0]?.business_card_id;
    if (bcId) {
      bizCard = (await query(`SELECT * FROM growth_business_card WHERE id = $1 AND user_id = $2`, [bcId, userId])).rows[0] || null;
    }
  } catch {
    bizCard = null;
  }
  const config: any = { ...baseConfig };
  if (bizCard) {
    if (!config.scope_industry && bizCard.industry) config.scope_industry = bizCard.industry;
    if (!config.scope_region && bizCard.region) config.scope_region = bizCard.region;
    if (!config.needs) {
      const combined = [bizCard.needs, bizCard.target_customers].map((s) => String(s || '').trim()).filter(Boolean).join('；');
      if (combined) config.needs = combined.slice(0, 300);
    }
    if (!config.keyword && (!Array.isArray(config.keywords) || config.keywords.length === 0) && Array.isArray(bizCard.keywords) && bizCard.keywords.length) {
      config.keyword = String(bizCard.keywords[0] || '');
      if (node.stage === 'comment' && (!Array.isArray(config.keywords) || config.keywords.length === 0)) {
        config.keywords = bizCard.keywords.slice(0, 6).map(String);
      }
    }
  }

  if (node.stage === 'content_produce') {
    const plan = await planContentTasksForNode(userId, node, config);
    if (plan.legacy) {
      const contentTask = plan.task;
      return {
        content_produce: {
          content_task_id: contentTask.id,
          task_key: contentTask.task_key,
          name: contentTask.name,
          note: '已生成待制作任务，需在本机「内容生产」完成渲染后才会产生可发布内容',
        },
      };
    }
    return {
      content_produce: {
        tasks: plan.planned,
        note: '已写入选中任务的生产条数，需在本机「内容生产」完成渲染后才会产生可发布内容',
      },
    };
  }

  if (node.stage === 'publish') {
    const created = await createPublishTasksForNode(userId, node, config);
    return { publish: created };
  }

  if (node.stage === 'comment') {
    const taskId = await resolveCommentTaskForNode(userId, node, config);
    const agentId = Number(config.agent_id) || 0;
    const accountIds = Array.isArray(config.account_ids)
      ? config.account_ids.map(Number).filter(Boolean)
      : [];
    if (!agentId) throw new Error('评论节点未选择执行业务员');
    if (accountIds.length === 0) throw new Error('评论节点未选择执行账号');
    const result = await claimCommentTask(userId, taskId, agentId, accountIds);
    if ('error' in result) throw new Error(String(result.error));
    return { comment: { task_id: taskId, claim_ids: result.claims.map((c: any) => c.id) } };
  }

  if (node.stage === 'exposure') {
    const accountId = Number(config.account_id) || 0;
    if (!accountId) throw new Error('曝光节点未选择执行账号');
    const action = String(config.action || 'like');
    const targetType = String(config.target_type || 'keyword');
    const result = await createGrowthExposureTask(userId, {
      name: String(config.name || node.title || '综合任务-公域曝光').slice(0, 128),
      action,
      target_type: targetType,
      account_id: accountId,
      keyword: config.keyword ? String(config.keyword) : undefined,
      keywords: Array.isArray(config.keywords) ? config.keywords.map(String) : undefined,
      benchmarks: Array.isArray(config.benchmarks) ? config.benchmarks.map(String) : undefined,
      video_urls: Array.isArray(config.video_urls) ? config.video_urls.map(String) : undefined,
      content: config.content ? String(config.content) : undefined,
      max_actions: Number(config.max_actions) || 20,
    });
    if ('error' in result) throw new Error(String(result.error));
    return { exposure: { task_id: (result as any).task?.id } };
  }

  if (node.stage === 'dm_watch') {
    const accountIds = Array.isArray(config.account_ids)
      ? config.account_ids.map(Number).filter(Boolean)
      : [];
    if (accountIds.length === 0) throw new Error('私信值守节点未选择值守账号');
    const interval = Math.max(3, Math.min(180, Number(config.interval_minutes) || 10));
    const updated = await enableWatchForAccounts(userId, accountIds, interval);
    return { dm_watch: { account_ids: updated, interval_minutes: interval } };
  }

  if (node.stage === 'wecom_reception') {
    const accountIds = Array.isArray(config.account_ids)
      ? config.account_ids.map(Number).filter(Boolean)
      : [];
    if (accountIds.length === 0) throw new Error('微信承接节点未选择值守账号');
    const interval = Math.max(3, Math.min(180, Number(config.interval_minutes) || 10));
    const updated = await enableWatchForAccounts(userId, accountIds, interval);
    if (config.welcome_rule_id) {
      await query(
        `UPDATE growth_wecom_welcome_rule SET enabled = TRUE WHERE id = $1 AND user_id = $2`,
        [Number(config.welcome_rule_id), userId],
      );
    }
    return { wecom_reception: { account_ids: updated, interval_minutes: interval } };
  }

  if (node.stage === 'wecom_ops') {
    const kind = String(config.kind || 'moment');
    const name = String(config.name || node.title || '综合任务-微信日常运营').slice(0, 128);
    const content = String(config.content || '').trim();
    if (!content) throw new Error('微信日常运营节点未填写文案');
    if (kind === 'group') {
      const result = await createGroupTask(userId, {
        name,
        content,
        tag_filter: Array.isArray(config.tag_filter) ? config.tag_filter.map(String) : [],
        send_now: Boolean(config.send_now),
      });
      if ('error' in result) throw new Error(String(result.error));
      return { wecom_ops: { kind, task_id: result.task?.id } };
    }
    const result = await createMomentTask(userId, {
      name,
      content,
      tag_ids: Array.isArray(config.tag_ids) ? config.tag_ids.map(String) : [],
      tag_filter: Array.isArray(config.tag_filter) ? config.tag_filter.map(String) : [],
    });
    if ('error' in result) throw new Error(String(result.error));
    return { wecom_ops: { kind, task_id: result.task?.id } };
  }

  throw new Error(`不支持的节点阶段：${node.stage}`);
}

export async function runComprehensiveNode(
  userId: number,
  taskId: number,
  nodeId: number,
  trigger: 'manual' | 'schedule' | 'trigger' = 'manual',
) {
  const nodeRes = await query(
    `SELECT n.* FROM growth_comprehensive_node n
     JOIN growth_comprehensive_task t ON t.id = n.task_id
     WHERE n.id = $1 AND n.task_id = $2 AND t.user_id = $3`,
    [nodeId, taskId, userId],
  );
  const node = nodeRes.rows[0];
  if (!node) return { error: '节点不存在' as const };

  if (trigger === 'schedule' && node.node_type === 'loop' && (await getGrowthTestMode(userId)).test_mode) {
    return { skipped: true, reason: '测试模式下循环节点不自动执行' };
  }

  const runId = await recordRun(userId, taskId, nodeId, 'materialize', 'running', { trigger });
  try {
    const detail = await executeStage(userId, node);
    const nextRun = node.node_type === 'loop' ? computeNextRun(node.config || {}) : null;
    await query(
      `UPDATE growth_comprehensive_node
       SET status = $2, last_run_at = NOW(), next_run_at = $3, run_count = run_count + 1,
           error_msg = NULL, updated_at = NOW()
       WHERE id = $1`,
      [nodeId, node.node_type === 'single' ? 'done' : 'pending', nextRun ? nextRun.toISOString() : null],
    );
    await query(
      `UPDATE growth_comprehensive_run
       SET status = 'success', detail = $2::jsonb, finished_at = NOW()
       WHERE id = $1`,
      [runId, JSON.stringify({ trigger, ...detail })],
    );
    return { ok: true, detail };
  } catch (err: any) {
    const message = err?.message || String(err);
    const nextRun = node.node_type === 'loop' ? computeNextRun(node.config || {}) : null;
    await query(
      `UPDATE growth_comprehensive_node
       SET status = 'failed', error_msg = $2, last_run_at = NOW(), next_run_at = $3, updated_at = NOW()
       WHERE id = $1`,
      [nodeId, message, nextRun ? nextRun.toISOString() : null],
    );
    await query(
      `UPDATE growth_comprehensive_run
       SET status = 'failed', error_msg = $2, finished_at = NOW()
       WHERE id = $1`,
      [runId, message],
    );
    return { error: message };
  }
}

/* ---------------- 触发节点 ---------------- */

const TRIGGER_QUERIES: Record<string, string> = {
  friend_passed: `SELECT id, user_name FROM growth_lead
                  WHERE user_id = $1 AND wecom_friend_status = 'passed'
                    AND updated_at > COALESCE($2, $3)
                  ORDER BY updated_at DESC LIMIT 50`,
  lead_replied: `SELECT id, user_name FROM growth_lead
                 WHERE user_id = $1 AND last_inbound_at IS NOT NULL
                   AND last_inbound_at > COALESCE($2, $3)
                 ORDER BY last_inbound_at DESC LIMIT 50`,
  new_comment_lead: `SELECT id, user_name FROM growth_lead
                     WHERE user_id = $1 AND created_at > COALESCE($2, $3)
                       AND (source_type = 'comment' OR comment_id IS NOT NULL)
                     ORDER BY created_at DESC LIMIT 50`,
};

const TRIGGER_LABELS: Record<string, string> = {
  friend_passed: '客户通过好友',
  lead_replied: '客户回信',
  new_comment_lead: '新评论线索',
};

async function evaluateTriggerNode(userId: number, task: any, node: any) {
  const condition = String(node.config?.condition || 'friend_passed');
  const sql = TRIGGER_QUERIES[condition];
  if (!sql) return { skipped: true, reason: '未知触发条件' };
  const result = await query(sql, [userId, node.last_run_at, task.created_at]);
  if (result.rows.length === 0) {
    const recent = await query(
      `SELECT 1 FROM growth_comprehensive_run
       WHERE node_id = $1 AND status = 'skipped' AND created_at > NOW() - INTERVAL '10 minutes'
       LIMIT 1`,
      [node.id],
    );
    if (!recent.rows[0]) {
      await recordRun(userId, task.id, node.id, 'trigger', 'skipped', { condition });
    }
    return { skipped: true };
  }
  const leadIds = result.rows.map((r: any) => Number(r.id));
  await query(
    `UPDATE growth_lead
     SET stage = CASE WHEN stage IN ('converted','invalid','human') THEN stage ELSE 'chatting' END,
         next_follow_at = CASE WHEN stage IN ('converted','invalid','human') THEN next_follow_at ELSE NOW() END,
         updated_at = NOW()
     WHERE user_id = $1 AND id = ANY($2::bigint[])`,
    [userId, leadIds],
  );
  await recordRun(userId, task.id, node.id, 'trigger', 'success', {
    condition,
    label: TRIGGER_LABELS[condition],
    lead_ids: leadIds,
  });
  await query(
    `UPDATE growth_comprehensive_node
     SET last_run_at = NOW(), run_count = run_count + 1, updated_at = NOW()
     WHERE id = $1`,
    [node.id],
  );
  return { triggered: leadIds.length };
}

/* ---------------- 调度 ---------------- */

export async function runDueComprehensiveNodes() {
  const tasksRes = await query(
    `SELECT * FROM growth_comprehensive_task WHERE status = 'active' ORDER BY id ASC LIMIT 200`,
  );
  const testModeCache = new Map<number, boolean>();
  for (const task of tasksRes.rows) {
    const uid = Number(task.user_id);
    if (!testModeCache.has(uid)) {
      testModeCache.set(uid, (await getGrowthTestMode(uid)).test_mode);
    }
    const isTestUser = Boolean(testModeCache.get(uid));
    const nodesRes = await query(
      `SELECT * FROM growth_comprehensive_node WHERE task_id = $1 ORDER BY seq ASC`,
      [task.id],
    );
    for (const node of nodesRes.rows) {
      if (node.node_type === 'trigger') {
        await evaluateTriggerNode(Number(task.user_id), task, node);
        continue;
      }
      if (node.node_type !== 'loop') continue;
      if (isTestUser) continue;
      if (!['pending', 'failed', 'draft'].includes(node.status)) continue;
      const due = !node.next_run_at || new Date(node.next_run_at).getTime() <= Date.now();
      if (!due) continue;
      await runComprehensiveNode(Number(task.user_id), Number(task.id), Number(node.id), 'schedule');
    }
  }
}

export async function listComprehensiveRuns(userId: number, taskId: number) {
  const result = await query(
    `SELECT r.*, n.title AS node_title, n.stage AS node_stage
     FROM growth_comprehensive_run r
     LEFT JOIN growth_comprehensive_node n ON n.id = r.node_id
     WHERE r.user_id = $1 AND r.task_id = $2
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [userId, taskId],
  );
  return result.rows;
}

export async function listComprehensiveOptions(userId: number) {
  const [agentsRes, accountsRes, taskRes, contentRes, welcomeRes] = await Promise.all([
    query(
      `SELECT a.id, a.name, a.role, a.status,
              d.machine_id, d.device_name, d.last_heartbeat_at
       FROM growth_agent a
       LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
       WHERE a.user_id = $1 ORDER BY a.created_at ASC`,
      [userId],
    ),
    query(
      `SELECT pa.id, pa.account_name, pa.avatar_url, pa.health_status, pa.platform,
              pa.growth_agent_id AS agent_id, pa.run_device_id
       FROM platform_auth pa
       WHERE pa.user_id = $1::text AND pa.platform_type = 'growth'
         AND pa.platform IN ('dy', 'xhs', 'sph')
       ORDER BY pa.created_at ASC`,
      [String(userId)],
    ),
    query(
      `SELECT t.id, t.name, t.target_type, t.keywords, t.status,
              (SELECT COUNT(*)::int FROM growth_comment_claim cc
               WHERE cc.task_id = t.id AND cc.status IN ('claimed','running')) AS active_claim_count
       FROM growth_comment_task t
       WHERE t.user_id = $1
         AND (t.account_id IS NULL OR EXISTS (
           SELECT 1 FROM growth_comment_claim cc WHERE cc.task_id = t.id
         ))
       ORDER BY t.created_at DESC LIMIT 100`,
      [userId],
    ),
    query(
      `SELECT id, task_key, name, content_type, mode, status, planned_outputs, outputs, updated_at
       FROM growth_content_task
       WHERE user_id = $1
       ORDER BY updated_at DESC LIMIT 100`,
      [userId],
    ),
    query(
      `SELECT id, name, enabled, match_type, match_value
       FROM growth_wecom_welcome_rule WHERE user_id = $1 ORDER BY id ASC`,
      [userId],
    ),
  ]);
  return {
    agents: agentsRes.rows,
    accounts: accountsRes.rows,
    commentTasks: taskRes.rows,
    contentTasks: contentRes.rows,
    welcomeRules: welcomeRes.rows,
    // 企微标签由桌面端按需调用 /growth/wecom/tags 获取（需已配置企微）
    wecomTags: [],
    platforms: MATRIX_PLATFORM_OPTIONS,
  };
}
