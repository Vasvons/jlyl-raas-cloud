/**
 * 聚量AI获客 · 高级运营能力（v1.10）
 *
 * 覆盖：
 *  - 留资识别（手机号 / 微信号）
 *  - 黑白名单
 *  - 审计日志
 *  - AI 运营计划（Growth Planner）
 *  - 养号计划
 *  - ROI 归因
 *  - 统一接管队列
 *  - 标题 / 话题批量生成
 */
import crypto from 'crypto';
import { query } from '../db';
import { decrypt } from '../utils/crypto';
import { chatCompletion } from './content/aiClient';
import { getModuleModelConfigCompat } from './moduleApiProfile';

/* ---------------- 留资识别 ---------------- */

export function extractContactInfo(text: string): { phone?: string; wechat?: string } {
  const raw = String(text || '');
  const phoneMatch = raw.match(/(?<!\d)(1[3-9]\d{9})(?!\d)/);
  const wechatMatch =
    raw.match(/(?:微信|威信|薇信|vx|VX|wx|WX|v信|V信)\s*[:：]?\s*([a-zA-Z][-_a-zA-Z0-9]{5,19})/) ||
    raw.match(/(?:加|联系)\s*([a-zA-Z][-_a-zA-Z0-9]{5,19})/);
  return {
    phone: phoneMatch ? phoneMatch[1] : undefined,
    wechat: wechatMatch ? wechatMatch[1] : undefined,
  };
}

/* ---------------- 黑白名单 ---------------- */

export interface BlacklistEntry {
  id: number;
  kind: 'user' | 'keyword' | 'phone' | 'wechat';
  value: string;
  note?: string;
  created_at: string;
}

export async function listBlacklist(userId: number): Promise<BlacklistEntry[]> {
  const res = await query(
    `SELECT id, kind, value, note, created_at FROM growth_blacklist
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`,
    [userId],
  );
  return res.rows;
}

export async function addBlacklist(
  userId: number,
  input: { kind: string; value: string; note?: string },
) {
  const kind = String(input.kind || '').trim();
  if (!['user', 'keyword', 'phone', 'wechat'].includes(kind)) return { error: '名单类型不支持' as const };
  const value = String(input.value || '').trim().slice(0, 200);
  if (!value) return { error: '请填写名单内容' as const };
  const res = await query(
    `INSERT INTO growth_blacklist (user_id, kind, value, note)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, kind, value) DO UPDATE SET note = EXCLUDED.note
     RETURNING *`,
    [userId, kind, value, String(input.note || '').slice(0, 200) || null],
  );
  return { entry: res.rows[0] };
}

export async function deleteBlacklist(userId: number, id: number) {
  const res = await query(`DELETE FROM growth_blacklist WHERE id = $1 AND user_id = $2 RETURNING id`, [
    id,
    userId,
  ]);
  return Boolean(res.rows[0]);
}

/** 一次性加载名单，供采集 / 私信批量过滤 */
export async function loadBlacklistSet(userId: number) {
  const rows = await listBlacklist(userId);
  const users = new Set<string>();
  const keywords = new Set<string>();
  const phones = new Set<string>();
  const wechats = new Set<string>();
  for (const r of rows) {
    const v = String(r.value || '').trim().toLowerCase();
    if (!v) continue;
    if (r.kind === 'user') users.add(v);
    else if (r.kind === 'keyword') keywords.add(v);
    else if (r.kind === 'phone') phones.add(v);
    else if (r.kind === 'wechat') wechats.add(v);
  }
  return {
    users,
    keywords,
    phones,
    wechats,
    hit(input: { profileUrl?: string; name?: string; text?: string; phone?: string; wechat?: string }) {
      const profile = String(input.profileUrl || '').toLowerCase();
      const name = String(input.name || '').toLowerCase();
      const text = String(input.text || '').toLowerCase();
      if (profile && [...users].some((u) => profile.includes(u))) return 'user';
      if (name && users.has(name)) return 'user';
      if (input.phone && phones.has(String(input.phone))) return 'phone';
      if (input.wechat && wechats.has(String(input.wechat).toLowerCase())) return 'wechat';
      if (text && [...keywords].some((k) => text.includes(k))) return 'keyword';
      return '';
    },
  };
}

/* ---------------- 审计日志 ---------------- */

export async function auditGrowth(
  userId: number,
  action: string,
  targetType?: string,
  targetId?: string | number,
  detail?: any,
  actor = 'user',
) {
  try {
    await query(
      `INSERT INTO growth_audit_log (user_id, actor, action, target_type, target_id, detail)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        userId,
        actor,
        String(action).slice(0, 64),
        targetType ? String(targetType).slice(0, 32) : null,
        targetId === undefined || targetId === null ? null : String(targetId).slice(0, 64),
        detail ? JSON.stringify(detail).slice(0, 4000) : null,
      ],
    );
  } catch {
    // 审计失败不阻塞主流程
  }
}

export async function listAuditLogs(
  userId: number,
  filters: { action?: string; targetType?: string; limit?: number } = {},
) {
  const where = ['user_id = $1'];
  const params: any[] = [userId];
  if (filters.action) {
    params.push(`%${filters.action}%`);
    where.push(`action ILIKE $${params.length}`);
  }
  if (filters.targetType) {
    params.push(filters.targetType);
    where.push(`target_type = $${params.length}`);
  }
  params.push(Math.min(500, Math.max(1, Number(filters.limit) || 200)));
  const res = await query(
    `SELECT * FROM growth_audit_log WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

/** 导出审计日志为 CSV 文本 */
export async function exportAuditCsv(userId: number) {
  const rows = await listAuditLogs(userId, { limit: 500 });
  const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['时间,操作人,动作,对象类型,对象ID,详情'];
  for (const r of rows) {
    lines.push(
      [r.created_at, r.actor, r.action, r.target_type, r.target_id, JSON.stringify(r.detail || {})]
        .map(esc)
        .join(','),
    );
  }
  return lines.join('\n');
}

/* ---------------- AI 运营计划 ---------------- */

const PLAN_KINDS = new Set(['comment_task', 'exposure', 'activation']);

interface PlanStepInput {
  kind: string;
  title: string;
  config?: any;
}

function safeJson(text: string): any {
  const raw = String(text || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function fallbackPlan(input: { goal: string; industry?: string; region?: string }) {
  const words = String(`${input.goal} ${input.industry || ''} ${input.region || ''}`)
    .split(/[^\u4e00-\u9fa5a-zA-Z0-9]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 3);
  const keywords = words.length ? words : ['行业关键词'];
  return {
    name: `${input.industry || '获客'}运营计划`.slice(0, 60),
    steps: [
      {
        kind: 'comment_task',
        title: `评论区截流：${keywords.join(' / ')}`,
        config: {
          keywords,
          max_comments: 300,
          auto_dm: true,
          filters: { min_like: 0, exclude_words: [] },
        },
      },
      {
        kind: 'exposure',
        title: `公域曝光：点赞 ${keywords[0]}`,
        config: {
          action: 'like',
          target_type: 'keyword',
          keywords,
          max_actions: 30,
        },
      },
      {
        kind: 'activation',
        title: '沉睡线索激活（30 天未互动）',
        config: {
          stages: ['new', 'chatting'],
          inactive_days: 30,
          content_template: '之前聊到的方案还在，最近我们更新了案例，需要我发你参考吗？',
        },
      },
    ],
  };
}

async function planByAI(userId: number, input: { goal: string; industry?: string; region?: string }) {
  const config = await getModuleModelConfigCompat(userId, 'growth');
  if (!config?.base_url || !config?.model_name) return null;
  let apiKey = '';
  try {
    apiKey = config.api_key_encrypted ? decrypt(config.api_key_encrypted) : '';
  } catch {
    apiKey = '';
  }
  if (!apiKey) return null;
  const prompt = `你是企业获客运营总监。根据目标生成可执行任务计划，只输出 JSON，不要解释。
目标：${input.goal}
行业：${input.industry || '未指定'}
地区：${input.region || '未指定'}

可用步骤类型：
1) comment_task 评论区截流：config { keywords: string[], max_comments: number, auto_dm: boolean, filters: { min_like: number, exclude_words: string[] } }
2) exposure 公域曝光：config { action: 'like'|'follow'|'comment', target_type: 'keyword'|'benchmark'|'video', keywords: string[], max_actions: number, content?: string }
3) activation 沉睡线索激活：config { stages: string[], inactive_days: number, content_template: string }

输出格式：
{"name":"计划名","steps":[{"kind":"comment_task","title":"步骤名","config":{...}}]}
要求：3-5 个步骤，关键词具体，数量克制（评论 ≤ 500，曝光 ≤ 50）。`;
  try {
    const res = await chatCompletion({
      baseUrl: config.base_url,
      apiKey,
      model: config.model_name,
      messages: [
        { role: 'system', content: '你只输出合法 JSON。' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.4,
      maxTokens: 1200,
      timeout: 90000,
    });
    return safeJson(res.content);
  } catch {
    return null;
  }
}

function normalizeSteps(raw: any): PlanStepInput[] {
  const list = Array.isArray(raw?.steps) ? raw.steps : [];
  const steps: PlanStepInput[] = [];
  for (const item of list.slice(0, 8)) {
    const kind = String(item?.kind || '').trim();
    if (!PLAN_KINDS.has(kind)) continue;
    const title = String(item?.title || '').trim().slice(0, 200);
    if (!title) continue;
    steps.push({ kind, title, config: item?.config && typeof item.config === 'object' ? item.config : {} });
  }
  return steps;
}

export async function generateGrowthPlan(
  userId: number,
  input: { goal: string; industry?: string; region?: string; name?: string },
) {
  const goal = String(input.goal || '').trim();
  if (!goal) return { error: '请描述你的获客目标' as const };
  let generated = await planByAI(userId, {
    goal,
    industry: input.industry,
    region: input.region,
  });
  let source: 'ai' | 'template' = 'ai';
  if (!generated || normalizeSteps(generated).length === 0) {
    generated = fallbackPlan({ goal, industry: input.industry, region: input.region });
    source = 'template';
  }
  const steps = normalizeSteps(generated);
  if (steps.length === 0) return { error: '未能生成有效计划，请补充目标描述' as const };
  const name = String(input.name || generated.name || '获客运营计划').trim().slice(0, 128);
  const planRes = await query(
    `INSERT INTO growth_plan (user_id, name, goal, industry, region, raw_input, status, source)
     VALUES ($1,$2,$3,$4,$5,$6,'draft',$7) RETURNING *`,
    [
      userId,
      name,
      goal,
      input.industry || null,
      input.region || null,
      generated ? JSON.stringify(generated).slice(0, 20000) : null,
      source,
    ],
  );
  const plan = planRes.rows[0];
  for (let i = 0; i < steps.length; i += 1) {
    await query(
      `INSERT INTO growth_plan_step (plan_id, user_id, seq, kind, title, config)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [plan.id, userId, i + 1, steps[i].kind, steps[i].title, JSON.stringify(steps[i].config || {})],
    );
  }
  return { plan, steps, source };
}

export async function listGrowthPlans(userId: number) {
  const res = await query(
    `SELECT p.*,
            (SELECT COUNT(*)::int FROM growth_plan_step s WHERE s.plan_id = p.id) AS step_count,
            (SELECT COUNT(*)::int FROM growth_plan_step s WHERE s.plan_id = p.id AND s.status = 'created') AS created_count
     FROM growth_plan p WHERE p.user_id = $1 ORDER BY p.created_at DESC LIMIT 100`,
    [userId],
  );
  return res.rows;
}

export async function getGrowthPlanDetail(userId: number, planId: number) {
  const planRes = await query(`SELECT * FROM growth_plan WHERE id = $1 AND user_id = $2`, [planId, userId]);
  if (!planRes.rows[0]) return null;
  const steps = await query(
    `SELECT * FROM growth_plan_step WHERE plan_id = $1 AND user_id = $2 ORDER BY seq ASC`,
    [planId, userId],
  );
  return { plan: planRes.rows[0], steps: steps.rows };
}

export async function deleteGrowthPlan(userId: number, planId: number) {
  const res = await query(`DELETE FROM growth_plan WHERE id = $1 AND user_id = $2 RETURNING id`, [
    planId,
    userId,
  ]);
  return Boolean(res.rows[0]);
}

function pickNumber(v: any, def: number, min: number, max: number) {
  return Math.max(min, Math.min(max, Number(v) || def));
}

function pickStrings(v: any): string[] {
  if (!Array.isArray(v)) return [];
  return Array.from(new Set(v.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 10);
}

/**
 * 执行计划：按步骤创建真实任务。
 * - comment_task → 进入评论任务池（待派单）
 * - exposure → 需要 account_id，创建曝光任务
 * - activation → 需要 account_id，创建并生成待确认私信
 */
export async function runGrowthPlan(userId: number, planId: number, accountId?: number) {
  const detail = await getGrowthPlanDetail(userId, planId);
  if (!detail) return { error: '计划不存在' as const };
  const { plan, steps } = detail;
  if (plan.status === 'done') return { error: '计划已全部完成' as const };

  let account: any = null;
  if (accountId) {
    const acc = await query(
      `SELECT id, growth_agent_id FROM platform_auth
       WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
      [accountId, String(userId)],
    );
    account = acc.rows[0] || null;
  }

  const created: Array<{ stepId: number; taskId: number; kind: string }> = [];
  const errors: string[] = [];

  for (const step of steps) {
    if (step.status !== 'pending') continue;
    const config = typeof step.config === 'string' ? JSON.parse(step.config || '{}') : step.config || {};
    try {
      if (step.kind === 'comment_task') {
        const keywords = pickStrings(config.keywords);
        if (keywords.length === 0) throw new Error('缺少关键词');
        const res = await query(
          `INSERT INTO growth_comment_task
             (user_id, name, target_type, keyword, keywords, max_comments, auto_dm, status, filters, require_confirm)
           VALUES ($1,$2,'search',$3,$4,$5,$6,'pool',$7,$8) RETURNING id`,
          [
            userId,
            String(step.title).slice(0, 128),
            keywords[0],
            JSON.stringify(keywords),
            pickNumber(config.max_comments, 300, 10, 2000),
            config.auto_dm !== false,
            JSON.stringify(config.filters || {}),
            config.require_confirm === true,
          ],
        );
        const taskId = Number(res.rows[0].id);
        await query(
          `UPDATE growth_plan_step SET status = 'created', task_id = $3, started_at = NOW(), error_msg = NULL
           WHERE id = $1 AND user_id = $2`,
          [step.id, userId, taskId],
        );
        created.push({ stepId: step.id, taskId, kind: step.kind });
      } else if (step.kind === 'exposure') {
        if (!account) throw new Error('执行曝光步骤需要选择执行账号');
        const action = ['like', 'follow', 'comment'].includes(String(config.action)) ? String(config.action) : 'like';
        const targetType = ['keyword', 'benchmark', 'video'].includes(String(config.target_type))
          ? String(config.target_type)
          : 'keyword';
        const keywords = pickStrings(config.keywords);
        if (targetType === 'keyword' && keywords.length === 0) throw new Error('缺少曝光关键词');
        if (action === 'comment' && !String(config.content || '').trim()) throw new Error('评论曝光缺少内容');
        const res = await query(
          `INSERT INTO growth_exposure_task
             (user_id, name, action, target_type, keyword, keywords, content, account_id, agent_id, max_actions, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending') RETURNING id`,
          [
            userId,
            String(step.title).slice(0, 128),
            action,
            targetType,
            keywords[0] || null,
            JSON.stringify(keywords),
            String(config.content || '').slice(0, 500) || null,
            account.id,
            account.growth_agent_id || null,
            pickNumber(config.max_actions, 20, 1, 200),
          ],
        );
        const taskId = Number(res.rows[0].id);
        await query(
          `UPDATE growth_plan_step SET status = 'created', task_id = $3, started_at = NOW(), error_msg = NULL
           WHERE id = $1 AND user_id = $2`,
          [step.id, userId, taskId],
        );
        created.push({ stepId: step.id, taskId, kind: step.kind });
      } else if (step.kind === 'activation') {
        if (!account) throw new Error('执行激活步骤需要选择执行账号');
        const content = String(config.content_template || '').trim();
        if (!content) throw new Error('激活步骤缺少话术模板');
        const { createGrowthActivationTask, runGrowthActivationTask } = await import('./growthRepository');
        const createdRes = await createGrowthActivationTask(userId, {
          name: String(step.title).slice(0, 128),
          account_id: Number(account.id),
          content_template: content,
          stages: Array.isArray(config.stages) ? config.stages : undefined,
          inactive_days: pickNumber(config.inactive_days, 30, 1, 365),
        });
        if ('error' in createdRes) throw new Error(String(createdRes.error));
        const activation: any = createdRes.task;
        const runRes: any = await runGrowthActivationTask(userId, Number(activation.id));
        if (runRes?.error) throw new Error(String(runRes.error));
        await query(
          `UPDATE growth_plan_step SET status = 'created', task_id = $3, started_at = NOW(), error_msg = NULL
           WHERE id = $1 AND user_id = $2`,
          [step.id, userId, activation.id],
        );
        created.push({ stepId: step.id, taskId: Number(activation.id), kind: step.kind });
      }
    } catch (err: any) {
      errors.push(`${step.title}：${err.message || '创建失败'}`);
      await query(
        `UPDATE growth_plan_step SET status = 'failed', error_msg = $3 WHERE id = $1 AND user_id = $2`,
        [step.id, userId, String(err.message || '创建失败').slice(0, 500)],
      );
    }
  }

  const nextStatus = errors.length && created.length === 0 ? 'failed' : 'running';
  await query(`UPDATE growth_plan SET status = $2, updated_at = NOW() WHERE id = $1 AND user_id = $3`, [
    planId,
    nextStatus,
    userId,
  ]);
  await auditGrowth(userId, 'plan.run', 'plan', planId, { created: created.length, errors });
  return { created, errors, status: nextStatus };
}

/** 刷新计划步骤状态：根据关联任务当前状态映射 */
export async function refreshGrowthPlan(userId: number, planId: number) {
  const detail = await getGrowthPlanDetail(userId, planId);
  if (!detail) return null;
  for (const step of detail.steps) {
    if (!step.task_id || !['created', 'running', 'done'].includes(step.status)) continue;
    let status = step.status;
    if (step.kind === 'comment_task') {
      const r = await query(`SELECT status FROM growth_comment_task WHERE id = $1 AND user_id = $2`, [
        step.task_id,
        userId,
      ]);
      const s = r.rows[0]?.status;
      status = s === 'done' ? 'done' : s === 'failed' ? 'failed' : 'running';
    } else if (step.kind === 'exposure') {
      const r = await query(`SELECT status FROM growth_exposure_task WHERE id = $1 AND user_id = $2`, [
        step.task_id,
        userId,
      ]);
      const s = r.rows[0]?.status;
      status = s === 'done' ? 'done' : s === 'failed' ? 'failed' : 'running';
    } else if (step.kind === 'activation') {
      const r = await query(`SELECT status FROM growth_activation_task WHERE id = $1 AND user_id = $2`, [
        step.task_id,
        userId,
      ]);
      const s = r.rows[0]?.status;
      status = s === 'done' ? 'done' : s === 'failed' ? 'failed' : 'running';
    }
    if (status !== step.status) {
      await query(
        `UPDATE growth_plan_step SET status = $3, finished_at = CASE WHEN $3 IN ('done','failed') THEN NOW() ELSE finished_at END
         WHERE id = $1 AND user_id = $2`,
        [step.id, userId, status],
      );
    }
  }
  const steps = await query(
    `SELECT status FROM growth_plan_step WHERE plan_id = $1 AND user_id = $2`,
    [planId, userId],
  );
  const allDone = steps.rows.length > 0 && steps.rows.every((s: any) => s.status === 'done');
  const anyFailed = steps.rows.some((s: any) => s.status === 'failed');
  const planStatus = allDone ? 'done' : anyFailed && steps.rows.every((s: any) => ['done', 'failed'].includes(s.status)) ? 'failed' : 'running';
  await query(`UPDATE growth_plan SET status = $2, updated_at = NOW() WHERE id = $1 AND user_id = $3`, [
    planId,
    planStatus,
    userId,
  ]);
  return getGrowthPlanDetail(userId, planId);
}

/* ---------------- 养号计划 ---------------- */

export async function listWarmupPlans(userId: number) {
  const res = await query(
    `SELECT w.*, pa.account_name, ga.name AS agent_name,
            (SELECT COUNT(*)::int FROM growth_exposure_task t
             WHERE t.account_id = w.account_id AND t.name LIKE '养号:%' AND t.created_at::date = CURRENT_DATE) AS today_tasks
     FROM growth_warmup_plan w
     LEFT JOIN platform_auth pa ON pa.id = w.account_id
     LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
     WHERE w.user_id = $1 ORDER BY w.created_at DESC`,
    [userId],
  );
  return res.rows;
}

export async function createWarmupPlan(
  userId: number,
  input: {
    account_id: number;
    name?: string;
    days?: number;
    daily_like?: number;
    daily_follow?: number;
    keywords?: string[];
  },
) {
  const acc = await query(
    `SELECT id, account_name, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [input.account_id, String(userId)],
  );
  if (!acc.rows[0]) return { error: '账号不存在或不属于获客模块' as const };
  const keywords = pickStrings(input.keywords);
  if (keywords.length === 0) return { error: '请填写养号浏览关键词' as const };
  const res = await query(
    `INSERT INTO growth_warmup_plan
       (user_id, account_id, name, days, daily_like, daily_follow, keywords, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'active') RETURNING *`,
    [
      userId,
      input.account_id,
      String(input.name || `${acc.rows[0].account_name || '账号'}养号计划`).slice(0, 128),
      pickNumber(input.days, 7, 1, 30),
      pickNumber(input.daily_like, 5, 1, 30),
      pickNumber(input.daily_follow, 2, 0, 10),
      JSON.stringify(keywords),
    ],
  );
  await auditGrowth(userId, 'warmup.create', 'account', input.account_id, { plan_id: res.rows[0].id });
  return { plan: res.rows[0] };
}

export async function deleteWarmupPlan(userId: number, planId: number) {
  const res = await query(`DELETE FROM growth_warmup_plan WHERE id = $1 AND user_id = $2 RETURNING id`, [
    planId,
    userId,
  ]);
  return Boolean(res.rows[0]);
}

/**
 * 生成今日养号任务：点赞 + 关注各一条曝光任务（低配额、关键词浏览）。
 * 同一天重复调用返回已存在提示。
 */
export async function materializeWarmup(userId: number, planId: number) {
  const planRes = await query(
    `SELECT w.*, pa.growth_agent_id FROM growth_warmup_plan w
     LEFT JOIN platform_auth pa ON pa.id = w.account_id
     WHERE w.id = $1 AND w.user_id = $2`,
    [planId, userId],
  );
  const plan = planRes.rows[0];
  if (!plan) return { error: '养号计划不存在' as const };
  if (plan.status !== 'active') return { error: '养号计划已结束' as const };
  const today = await query(`SELECT CURRENT_DATE::text AS d`);
  if (plan.last_task_date && String(plan.last_task_date).slice(0, 10) === today.rows[0].d) {
    return { error: '今日养号任务已生成，明天再来' as const };
  }
  const keywords = Array.isArray(plan.keywords) ? plan.keywords : [];
  const taskIds: number[] = [];
  const makeTask = async (action: 'like' | 'follow', count: number) => {
    if (count <= 0) return;
    const res = await query(
      `INSERT INTO growth_exposure_task
         (user_id, name, action, target_type, keyword, keywords, content, account_id, agent_id, max_actions, status)
       VALUES ($1,$2,$3,'keyword',$4,$5,NULL,$6,$7,$8,'pending') RETURNING id`,
      [
        userId,
        `养号:${action === 'like' ? '点赞' : '关注'} · ${plan.name}`.slice(0, 128),
        action,
        keywords[0] || null,
        JSON.stringify(keywords),
        plan.account_id,
        plan.growth_agent_id || null,
        count,
      ],
    );
    taskIds.push(Number(res.rows[0].id));
  };
  await makeTask('like', Number(plan.daily_like) || 0);
  await makeTask('follow', Number(plan.daily_follow) || 0);
  const startedAt = new Date(String(plan.start_date)).getTime();
  const elapsedDays = Math.floor((Date.now() - startedAt) / 86_400_000) + 1;
  const finished = elapsedDays >= Number(plan.days || 7);
  await query(
    `UPDATE growth_warmup_plan
     SET last_task_date = CURRENT_DATE, status = $2, updated_at = NOW()
     WHERE id = $1 AND user_id = $3`,
    [planId, finished ? 'done' : 'active', userId],
  );
  await auditGrowth(userId, 'warmup.materialize', 'warmup', planId, { taskIds });
  return { taskIds, finished };
}

/* ---------------- ROI 归因 ---------------- */

export async function getGrowthRoi(userId: number, days = 30) {
  const span = Math.max(1, Math.min(180, Number(days) || 30));
  const res = await query(
    `SELECT ga.id AS agent_id, ga.name AS agent_name,
            COUNT(DISTINCT l.id)::int AS leads,
            COUNT(DISTINCT l.id) FILTER (WHERE l.stage = 'converted')::int AS converted,
            COUNT(DISTINCT l.id) FILTER (WHERE l.last_inbound_at IS NOT NULL)::int AS replied,
            COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'sent')::int AS dm_sent,
            COUNT(DISTINCT c.id)::int AS comments,
            COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'success')::int AS exposure_success
     FROM growth_agent ga
     LEFT JOIN platform_auth pa ON pa.growth_agent_id = ga.id AND pa.platform_type = 'growth'
     LEFT JOIN growth_lead l ON l.agent_id = ga.id AND l.created_at >= NOW() - ($2 || ' days')::interval
     LEFT JOIN growth_dm_task d ON d.agent_id = ga.id AND d.created_at >= NOW() - ($2 || ' days')::interval
     LEFT JOIN growth_comment c ON c.account_id = pa.id AND c.created_at >= NOW() - ($2 || ' days')::interval
     LEFT JOIN growth_exposure_result r ON r.account_id = pa.id AND r.created_at >= NOW() - ($2 || ' days')::interval
     WHERE ga.user_id = $1
     GROUP BY ga.id, ga.name
     ORDER BY leads DESC`,
    [userId, String(span)],
  );
  const rows = res.rows.map((r: any) => ({
    ...r,
    reply_rate: r.leads > 0 ? Math.round((Number(r.replied) / Number(r.leads)) * 100) : 0,
    convert_rate: r.leads > 0 ? Math.round((Number(r.converted) / Number(r.leads)) * 100) : 0,
  }));
  const totals = rows.reduce(
    (acc: any, r: any) => ({
      leads: acc.leads + Number(r.leads || 0),
      converted: acc.converted + Number(r.converted || 0),
      replied: acc.replied + Number(r.replied || 0),
      dm_sent: acc.dm_sent + Number(r.dm_sent || 0),
      comments: acc.comments + Number(r.comments || 0),
      exposure_success: acc.exposure_success + Number(r.exposure_success || 0),
    }),
    { leads: 0, converted: 0, replied: 0, dm_sent: 0, comments: 0, exposure_success: 0 },
  );
  return { days: span, agents: rows, totals };
}

/* ---------------- 消息检索 / 统一接管队列 ---------------- */

export async function searchGrowthMessages(
  userId: number,
  filters: { q?: string; leadId?: number; accountId?: number; days?: number; limit?: number } = {},
) {
  const where = ['m.user_id = $1'];
  const params: any[] = [userId];
  if (filters.q) {
    params.push(`%${filters.q}%`);
    where.push(`(m.content ILIKE $${params.length} OR l.name ILIKE $${params.length})`);
  }
  if (filters.leadId) {
    params.push(Number(filters.leadId));
    where.push(`m.lead_id = $${params.length}`);
  }
  if (filters.accountId) {
    params.push(Number(filters.accountId));
    where.push(`m.account_id = $${params.length}`);
  }
  if (filters.days) {
    params.push(Math.max(1, Math.min(365, Number(filters.days))));
    where.push(`m.sent_at >= NOW() - ($${params.length} || ' days')::interval`);
  }
  params.push(Math.min(300, Math.max(1, Number(filters.limit) || 100)));
  const res = await query(
    `SELECT m.id, m.direction, m.content, m.sent_at, m.lead_id, m.account_id,
            l.name AS lead_name, pa.account_name
     FROM growth_message m
     LEFT JOIN growth_lead l ON l.id = m.lead_id
     LEFT JOIN platform_auth pa ON pa.id = m.account_id
     WHERE ${where.join(' AND ')}
     ORDER BY m.sent_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getTakeoverQueue(userId: number) {
  const [guards, approvals, failedTasks, failedExposure, failedDm] = await Promise.all([
    query(
      `SELECT g.account_id, g.pause_reason, g.paused_until, g.last_error, pa.account_name
       FROM growth_account_guard g JOIN platform_auth pa ON pa.id = g.account_id
       WHERE g.user_id = $1 AND g.paused_until IS NOT NULL AND g.paused_until > NOW()
       ORDER BY g.updated_at DESC LIMIT 50`,
      [userId],
    ),
    query(
      `SELECT COUNT(*)::int AS count FROM growth_dm_task WHERE user_id = $1 AND status = 'pending_approval'`,
      [userId],
    ),
    query(
      `SELECT id, name, error_msg, updated_at FROM growth_comment_task
       WHERE user_id = $1 AND status = 'failed' ORDER BY updated_at DESC LIMIT 30`,
      [userId],
    ),
    query(
      `SELECT id, name, error_msg, updated_at FROM growth_exposure_task
       WHERE user_id = $1 AND status = 'failed' ORDER BY updated_at DESC LIMIT 30`,
      [userId],
    ),
    query(
      `SELECT id, lead_name, error_msg, updated_at FROM growth_dm_task
       WHERE user_id = $1 AND status = 'failed' ORDER BY updated_at DESC LIMIT 30`,
      [userId],
    ),
  ]);
  const items: any[] = [];
  for (const g of guards.rows) {
    items.push({
      type: 'guard',
      id: g.account_id,
      title: `${g.account_name || '账号'} 风控暂停`,
      reason: g.pause_reason || g.last_error || '连续失败触发熔断',
      action: '恢复账号',
      at: g.paused_until,
    });
  }
  for (const t of failedTasks.rows) {
    items.push({
      type: 'comment_task',
      id: t.id,
      title: `评论任务：${t.name}`,
      reason: t.error_msg || '执行失败',
      action: '重试任务',
      at: t.updated_at,
    });
  }
  for (const t of failedExposure.rows) {
    items.push({
      type: 'exposure_task',
      id: t.id,
      title: `曝光任务：${t.name}`,
      reason: t.error_msg || '执行失败',
      action: '继续任务',
      at: t.updated_at,
    });
  }
  for (const t of failedDm.rows) {
    items.push({
      type: 'dm_task',
      id: t.id,
      title: `私信失败：${t.lead_name || '线索'}`,
      reason: t.error_msg || '发送失败',
      action: '人工处理',
      at: t.updated_at,
    });
  }
  return {
    pending_approval: Number(approvals.rows[0]?.count || 0),
    items,
  };
}

/* ---------------- 标题 / 话题批量生成 ---------------- */

function fallbackTitles(topic: string) {
  const t = String(topic || '产品').trim() || '产品';
  return {
    titles: [
      `${t}怎么选？这 3 个细节最容易被忽略`,
      `做了 10 年${t}，说点行业里不公开的实话`,
      `同样是${t}，为什么价格差一倍？`,
    ],
    topics: [`#${t}`, `#${t}避坑`, `#${t}源头厂家`, '#行业干货', '#采购指南'],
  };
}

export async function suggestTitles(
  userId: number,
  input: { topic: string; platform?: string; count?: number },
) {
  const topic = String(input.topic || '').trim();
  if (!topic) return { error: '请填写主题' as const };
  const count = Math.max(1, Math.min(10, Number(input.count) || 3));
  const platform = String(input.platform || 'dy');
  const config = await getModuleModelConfigCompat(userId, 'growth').catch(() => null);
  if (config?.base_url && config?.model_name) {
    let apiKey = '';
    try {
      apiKey = config.api_key_encrypted ? decrypt(config.api_key_encrypted) : '';
    } catch {
      apiKey = '';
    }
    if (apiKey) {
      try {
        const res = await chatCompletion({
          baseUrl: config.base_url,
          apiKey,
          model: config.model_name,
          messages: [
            { role: 'system', content: '你是短视频运营，只输出 JSON。' },
            {
              role: 'user',
              content: `主题：${topic}\n平台：${platform}\n生成 ${count} 个标题和 5 个话题标签。\n输出：{"titles":["..."],"topics":["#..."]}`,
            },
          ],
          temperature: 0.8,
          maxTokens: 600,
          timeout: 60000,
        });
        const parsed = safeJson(res.content);
        const titles = Array.isArray(parsed?.titles)
          ? parsed.titles.map((x: any) => String(x).slice(0, 80)).filter(Boolean).slice(0, count)
          : [];
        const topics = Array.isArray(parsed?.topics)
          ? parsed.topics.map((x: any) => String(x).slice(0, 40)).filter(Boolean).slice(0, 8)
          : [];
        if (titles.length > 0) return { titles, topics: topics.length ? topics : fallbackTitles(topic).topics, source: 'ai' };
      } catch {
        // 降级模板
      }
    }
  }
  return { ...fallbackTitles(topic), source: 'template' };
}

/* ---------------- 素材去重 ---------------- */

export async function findDuplicateImage(userId: number, hash: string) {
  if (!hash) return null;
  const res = await query(
    `SELECT id, knowledge_id, image_type, url FROM image_library
     WHERE user_id = $1 AND file_hash = $2 LIMIT 1`,
    [userId, hash],
  );
  return res.rows[0] || null;
}

export function sha256(buffer: Buffer | string): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}
