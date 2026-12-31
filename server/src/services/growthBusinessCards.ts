/**
 * 业务卡片库（多业务身份）+ 统一任务计划卡片中心（v2.21.0）
 *
 * 理念：
 *  - 所有计划（综合任务 / 养号计划 / 内容运营 / 获客计划）统一存于 growth_comprehensive_task，
 *    使用同一套节点模式配置与真实执行引擎，只是 plan_type 不同、允许的节点种类不同。
 *  - 每种计划预置系统卡片（存真实数据库，默认草稿不自动执行，防误触风控），支持：
 *      ① 节点链完整编辑（精细配置所有项）
 *      ② 卡片关键信息快速配置（关键信息 + 预设/业务卡默认值自动生成完整节点配置）
 *  - 企业业务库独立于单一企业档案：一个企业可有多张「业务卡片」，每张业务卡片定义一种业务/产品线的
 *    目标客户、产品卖点、痛点案例、获客关键词、专属话术与转化承接方式。
 *  - 业务员执行时领取两种卡片：任务卡片（做什么）× 业务卡片（做哪项业务）→ 落 growth_task_card_claim，
 *    并真实驱动节点执行参数、业务员默认业务身份、私信话术与值守 AI 知识上下文。
 */
import { pool, query } from '../db';
import { saveComprehensiveTask, getComprehensiveTask } from './growthComprehensive';
import {
  normalizePlanType,
  PLAN_TYPE_ALLOWED_STAGES,
  PLAN_TYPE_DEFAULT_CATEGORY,
  PLAN_TYPE_LABELS,
  type NodeStage,
  type PlanType,
} from './growthPlanTypes';

export { PLAN_TYPE_ALLOWED_STAGES, PLAN_TYPE_LABELS };

/* ---------------- 业务卡片 CRUD ---------------- */

const THEME_PALETTE = ['#4f7cff', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4'];

export interface BusinessCardInput {
  name?: string;
  industry?: string;
  region?: string;
  target_customers?: string;
  products_services?: string;
  selling_points?: string;
  pain_points?: string;
  cases_trust?: string;
  keywords?: string[] | string;
  needs?: string;
  pitch?: string;
  conversion_goal?: string;
  contact_script?: string;
  theme_color?: string;
  enabled?: boolean;
}

function cleanKeywords(raw: string[] | string | undefined): string[] {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,，、;；\n/|]+/);
  return Array.from(new Set(list.map((s) => String(s || '').trim()).filter((s) => s.length >= 1 && s.length <= 40))).slice(0, 20);
}

export async function listBusinessCards(userId: number) {
  const r = await query(
    `SELECT b.*,
            (SELECT COUNT(DISTINCT a.id)::int FROM growth_agent a WHERE a.business_card_id = b.id AND a.user_id = b.user_id) AS agent_count,
            (SELECT COUNT(DISTINCT t.id)::int FROM growth_comprehensive_task t WHERE t.business_card_id = b.id AND t.user_id = b.user_id) AS task_count
     FROM growth_business_card b
     WHERE b.user_id = $1
     ORDER BY b.enabled DESC, b.created_at DESC, b.id DESC`,
    [userId],
  );
  return r.rows;
}

export async function getBusinessCard(userId: number, id: number | null | undefined) {
  if (!id) return null;
  const r = await query(`SELECT * FROM growth_business_card WHERE id = $1 AND user_id = $2`, [id, userId]);
  return r.rows[0] || null;
}

export async function createBusinessCard(userId: number, input: BusinessCardInput) {
  const name = String(input.name || '').trim().slice(0, 128);
  if (!name) return { error: '请填写业务名称' as const };
  const goal = ['lead_phone', 'official_component', 'wecom_or_wechat', 'visit_store'].includes(String(input.conversion_goal))
    ? String(input.conversion_goal)
    : 'lead_phone';
  try {
    const r = await query(
      `INSERT INTO growth_business_card
         (user_id, name, industry, region, target_customers, products_services, selling_points, pain_points, cases_trust,
          keywords, needs, pitch, conversion_goal, contact_script, theme_color, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,COALESCE($16, true))
       RETURNING *`,
      [
        userId,
        name,
        String(input.industry || '').trim() || null,
        String(input.region || '').trim() || null,
        String(input.target_customers || '').trim() || null,
        String(input.products_services || '').trim() || null,
        String(input.selling_points || '').trim() || null,
        String(input.pain_points || '').trim() || null,
        String(input.cases_trust || '').trim() || null,
        JSON.stringify(cleanKeywords(input.keywords)),
        String(input.needs || '').trim() || null,
        String(input.pitch || '').trim() || null,
        goal,
        String(input.contact_script || '').trim() || null,
        String(input.theme_color || THEME_PALETTE[Math.floor(Math.random() * THEME_PALETTE.length)]),
        input.enabled === undefined ? true : Boolean(input.enabled),
      ],
    );
    return { card: r.rows[0] };
  } catch (err: any) {
    if (/duplicate key/i.test(String(err?.message || ''))) return { error: '同名业务卡片已存在，请换一个名称' as const };
    throw err;
  }
}

export async function updateBusinessCard(userId: number, id: number, input: BusinessCardInput) {
  const cur = await getBusinessCard(userId, id);
  if (!cur) return null;
  const name = input.name !== undefined ? String(input.name || '').trim().slice(0, 128) : cur.name;
  if (!name) return { error: '请填写业务名称' as const };
  const val = (k: keyof BusinessCardInput, old: any) => (input[k] !== undefined ? String(input[k] || '').trim() || null : old);
  const goal = input.conversion_goal !== undefined
    ? (['lead_phone', 'official_component', 'wecom_or_wechat', 'visit_store'].includes(String(input.conversion_goal)) ? String(input.conversion_goal) : 'lead_phone')
    : cur.conversion_goal;
  try {
    const r = await query(
      `UPDATE growth_business_card
       SET name = $3, industry = $4, region = $5, target_customers = $6, products_services = $7, selling_points = $8,
           pain_points = $9, cases_trust = $10, keywords = $11::jsonb, needs = $12, pitch = $13, conversion_goal = $14,
           contact_script = $15, theme_color = $16, enabled = $17, updated_at = NOW()
       WHERE id = $1 AND user_id = $2 RETURNING *`,
      [
        id,
        userId,
        name,
        val('industry', cur.industry),
        val('region', cur.region),
        val('target_customers', cur.target_customers),
        val('products_services', cur.products_services),
        val('selling_points', cur.selling_points),
        val('pain_points', cur.pain_points),
        val('cases_trust', cur.cases_trust),
        JSON.stringify(input.keywords !== undefined ? cleanKeywords(input.keywords) : (Array.isArray(cur.keywords) ? cur.keywords : [])),
        val('needs', cur.needs),
        val('pitch', cur.pitch),
        goal,
        val('contact_script', cur.contact_script),
        input.theme_color !== undefined ? String(input.theme_color || '#4f7cff') : cur.theme_color,
        input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled !== false,
      ],
    );
    return { card: r.rows[0] };
  } catch (err: any) {
    if (/duplicate key/i.test(String(err?.message || ''))) return { error: '同名业务卡片已存在' as const };
    throw err;
  }
}

export async function deleteBusinessCard(userId: number, id: number) {
  await query(`UPDATE growth_agent SET business_card_id = NULL, updated_at = NOW() WHERE user_id = $1 AND business_card_id = $2`, [userId, id]);
  await query(`UPDATE growth_comprehensive_task SET business_card_id = NULL, updated_at = NOW() WHERE user_id = $1 AND business_card_id = $2`, [userId, id]);
  const r = await query(`DELETE FROM growth_business_card WHERE id = $1 AND user_id = $2`, [id, userId]);
  return (r.rowCount || 0) > 0;
}

/* ---------------- 企业公共档案（真实落库，替代原静态智库假数据） ---------------- */

export async function getCompanyProfile(userId: number) {
  const r = await query(`SELECT company_profile FROM growth_user_setting WHERE user_id = $1`, [userId]);
  return r.rows[0]?.company_profile || {};
}

export async function saveCompanyProfile(userId: number, profile: any) {
  const clean = {
    company_name: String(profile?.company_name || '').slice(0, 128),
    company_short_name: String(profile?.company_short_name || '').slice(0, 64),
    city: String(profile?.city || '').slice(0, 64),
    intro: String(profile?.intro || '').slice(0, 2000),
    trust_endorsement: String(profile?.trust_endorsement || '').slice(0, 2000),
  };
  await query(
    `INSERT INTO growth_user_setting (user_id, company_profile, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE SET company_profile = EXCLUDED.company_profile, updated_at = NOW()`,
    [userId, JSON.stringify(clean)],
  );
  return clean;
}

/* ---------------- 预设任务卡片与关键信息 → 完整节点映射 ---------------- */

interface PresetDef {
  presetKey: string;
  planType: PlanType;
  name: string;
  goal: string;
  stages: NodeStage[];
  keyConfig: Record<string, any>;
}

const PRESET_PLANS: PresetDef[] = [
  {
    presetKey: 'preset_comprehensive',
    planType: 'comprehensive',
    name: '全链路矩阵获客闭环',
    goal: '内容生产 → 矩阵发布 → 评论截流 → 公域曝光 → 私信值守 → 微信承接全链路统一调度',
    stages: ['content_produce', 'publish', 'comment', 'exposure', 'dm_watch', 'wecom_reception'],
    keyConfig: { schedule_time: '09:30', max_comments: 200, intent_mode: 'AB', comment_days: 7, daily_outputs: 2, exposure_actions: 20 },
  },
  {
    presetKey: 'preset_warmup',
    planType: 'warmup',
    name: '账号权重日常养护',
    goal: '日常养号：内容生产与发布保持活跃，公域刷视频、评论与点赞互动提升账号权重',
    stages: ['content_produce', 'publish', 'exposure'],
    keyConfig: { schedule_time: '10:00', daily_outputs: 1, exposure_actions: 15 },
  },
  {
    presetKey: 'preset_content',
    planType: 'content',
    name: '内容矩阵运营与互动引流',
    goal: '内容生产与矩阵分发为主，结合评论维护与公域曝光引流动作放大自然流量',
    stages: ['content_produce', 'publish', 'comment', 'exposure'],
    keyConfig: { schedule_time: '10:30', max_comments: 120, intent_mode: 'ABC', comment_days: 7, daily_outputs: 3, exposure_actions: 20 },
  },
  {
    presetKey: 'preset_customer',
    planType: 'customer',
    name: '精准截流到私域承接链',
    goal: '评论截流锁定高意向线索 → 公域曝光强化触达 → 私信值守承接对话 → 微信承接沉淀私域',
    stages: ['comment', 'exposure', 'dm_watch', 'wecom_reception'],
    keyConfig: { schedule_time: '09:00', max_comments: 200, intent_mode: 'AB', comment_days: 3, exposure_actions: 20 },
  },
];

const STAGE_TITLE: Record<NodeStage, string> = {
  content_produce: '内容生产',
  publish: '矩阵发布',
  comment: '评论截流',
  exposure: '公域曝光',
  dm_watch: '私信值守',
  wecom_reception: '微信承接',
  wecom_ops: '微信日常运营',
};

function intentLevelsOf(mode: any): string[] {
  if (mode === 'A') return ['A'];
  if (mode === 'AB') return ['A', 'B'];
  return ['A', 'B', 'C'];
}

function inferIntentModeFromFilters(filters: any): string {
  const arr = filters && Array.isArray(filters.intent_levels) ? filters.intent_levels.map(String) : null;
  if (!arr || arr.length === 0) return 'AB';
  const set = new Set(arr);
  if (!set.has('C') && set.has('B')) return 'AB';
  if (set.size === 1 && set.has('A')) return 'A';
  return 'ABC';
}

/** 把关键信息 + 业务卡片合并进单个节点的 config（保留已有精细配置如 content_tasks / platforms / welcome_rule_id 等） */
function mergeNodeConfig(stage: NodeStage, oldConfig: any, keyConfig: any, card: any, planType: PlanType) {
  const old = oldConfig && typeof oldConfig === 'object' ? { ...oldConfig } : {};
  const k = keyConfig || {};
  const time = String(k.schedule_time || '09:30');
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    old.schedule = { ...(old.schedule || {}), times: [time] };
  }

  if (stage === 'content_produce') {
    const outputs = Math.max(1, Math.min(50, Number(k.daily_outputs) || 1));
    if (Array.isArray(k.content_task_ids) && k.content_task_ids.length > 0) {
      old.content_tasks = k.content_task_ids.map((id: any) => ({ id: Number(id), outputs }));
    } else if (Array.isArray(old.content_tasks) && old.content_tasks.length > 0) {
      old.content_tasks = old.content_tasks.map((it: any) => ({
        id: Number(typeof it === 'object' && it ? it.id : it),
        outputs,
      }));
    }
    return old;
  }

  if (stage === 'publish') {
    if (Array.isArray(k.publish_platforms) && k.publish_platforms.length > 0) old.platforms = k.publish_platforms;
    return old;
  }

  if (stage === 'comment') {
    const targetType = old.target_type === 'video' || old.target_type === 'account' ? old.target_type : 'search';
    const kwList = Array.isArray(k.keywords) ? k.keywords.map(String).filter(Boolean) : [];
    const industry = k.industry !== undefined && k.industry !== '' ? String(k.industry) : (old.scope_industry || card?.industry || '');
    const region = k.region !== undefined && k.region !== '' ? String(k.region) : (old.scope_region || card?.region || '');
    const needs = k.needs !== undefined && k.needs !== '' ? String(k.needs) : (old.needs || (card ? [card.needs, card.target_customers].filter(Boolean).join('；').slice(0, 200) : ''));
    // 内联模式：由引擎的 inline_sig 签名机制自动按新参数生成/复用采集任务模板
    if (!old.task_id || old.source === 'inline') {
      old.source = 'inline';
      delete old.task_id;
    }
    old.target_type = targetType;
    if (targetType === 'search' && kwList.length > 0) {
      old.keywords = kwList.slice(0, 8);
    } else if (targetType === 'search' && (!Array.isArray(old.keywords) || old.keywords.length === 0) && Array.isArray(card?.keywords) && card.keywords.length) {
      old.keywords = card.keywords.slice(0, 6).map(String);
    }
    old.scope_industry = industry || undefined;
    old.scope_region = region || undefined;
    old.needs = needs || undefined;
    old.max_comments = Math.max(5, Math.min(2000, Number(k.max_comments) || Number(old.max_comments) || (planType === 'customer' ? 200 : 100)));
    old.video_limit = Number(old.video_limit) || 5;
    old.comments_per_video = Math.min(200, Math.max(20, Number(old.comments_per_video) || 50));
    old.filters = {
      ...(old.filters || {}),
      intent_levels: intentLevelsOf(k.intent_mode || inferIntentModeFromFilters(old.filters)),
      comment_days: k.comment_days !== undefined && k.comment_days !== null ? Math.max(0, Number(k.comment_days) || 0) : (old.filters?.comment_days ?? 3),
    };
    return old;
  }

  if (stage === 'exposure') {
    old.max_actions = Math.max(1, Math.min(200, Number(k.exposure_actions) || Number(old.max_actions) || 20));
    const kwList = Array.isArray(k.keywords) ? k.keywords.map(String).filter(Boolean) : [];
    if (kwList.length > 0 && old.target_type !== 'video' && old.target_type !== 'benchmark') {
      old.target_type = 'keyword';
      old.keyword = kwList[0];
    } else if (!old.keyword && !old.target_type) {
      old.target_type = 'keyword';
    }
    return old;
  }

  if (stage === 'dm_watch' || stage === 'wecom_reception') {
    old.interval_minutes = Math.max(3, Math.min(180, Number(k.watch_interval_minutes) || Number(old.interval_minutes) || 10));
    return old;
  }

  return old;
}

function defaultNodeType(stage: NodeStage): 'single' | 'loop' {
  // 评论截流 / 公域曝光 / 内容生产等按每日循环巡检执行；私信值守与微信承接开启类节点为单次执行（开启后由值守调度持续跑）
  if (stage === 'dm_watch' || stage === 'wecom_reception') return 'single';
  return 'loop';
}

function buildNodesFromKeyConfig(planType: PlanType, keyConfig: any, existingNodes: any[], card: any, presetStages?: NodeStage[]) {
  const allowed = PLAN_TYPE_ALLOWED_STAGES[planType] || PLAN_TYPE_ALLOWED_STAGES.comprehensive;
  const result: any[] = [];
  const usedStages = new Set<string>();

  // 1) 保留用户已有节点链中的全部节点（允许同 stage 多个节点）、顺序、node_key / id / 状态
  for (const n of existingNodes || []) {
    const st = String(n.stage || '') as NodeStage;
    if (!allowed.includes(st)) continue;
    result.push({
      id: n.id,
      node_key: String(n.node_key || `nk_${Date.now()}_${result.length}`),
      node_type: n.node_type || defaultNodeType(st),
      stage: st,
      title: n.title || STAGE_TITLE[st],
      config: mergeNodeConfig(st, n.config || {}, keyConfig, card, planType),
      status: n.status,
      seq: result.length + 1,
      position: n.position,
    });
  }

  // 2) 新建时（无 existingNodes）按预设链补齐；快速配置已存在的卡片时不强行加回用户手动删过的节点
  const wantStages = presetStages && presetStages.length ? presetStages : PLAN_TYPE_ALLOWED_STAGES[planType];
  if ((existingNodes || []).length === 0) {
    for (const st of wantStages) {
      if (!allowed.includes(st) || usedStages.has(st)) continue;
      usedStages.add(st);
      result.push({
        node_key: `nk_${st}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        node_type: defaultNodeType(st),
        stage: st,
        title: st === 'exposure' && planType === 'warmup' ? '刷视频点赞与评论互动' : st === 'comment' && planType === 'content' ? '评论区维护与互动' : STAGE_TITLE[st],
        config: mergeNodeConfig(st, {}, keyConfig, card, planType),
        status: 'draft',
        seq: result.length + 1,
      });
    }
  }

  return result.map((n, idx) => ({ ...n, seq: idx + 1 }));
}

/* ---------------- 任务计划卡片服务 ---------------- */

export async function listPlanCards(userId: number) {
  const [tasksRes, nodesRes, claimsRes] = await Promise.all([
    query(
      `SELECT t.*, bc.name AS business_card_name, bc.theme_color AS business_card_color
       FROM growth_comprehensive_task t
       LEFT JOIN growth_business_card bc ON bc.id = t.business_card_id
       WHERE t.user_id = $1
       ORDER BY t.updated_at DESC, t.id DESC
       LIMIT 200`,
      [userId],
    ),
    query(`SELECT * FROM growth_comprehensive_node WHERE user_id = $1 ORDER BY seq ASC, id ASC`, [userId]),
    query(
      `SELECT c.id, c.task_id, c.business_card_id, c.agent_id, c.status, a.name AS agent_name, bc.name AS business_card_name
       FROM growth_task_card_claim c
       JOIN growth_agent a ON a.id = c.agent_id
       LEFT JOIN growth_business_card bc ON bc.id = c.business_card_id
       WHERE c.user_id = $1 AND c.status = 'active'
       ORDER BY c.created_at DESC`,
      [userId],
    ),
  ]);
  const nodesByTask = new Map<number, any[]>();
  for (const n of nodesRes.rows) {
    const tid = Number(n.task_id);
    if (!nodesByTask.has(tid)) nodesByTask.set(tid, []);
    nodesByTask.get(tid)!.push(n);
  }
  const claimsByTask = new Map<number, any[]>();
  for (const c of claimsRes.rows) {
    const tid = Number(c.task_id);
    if (!claimsByTask.has(tid)) claimsByTask.set(tid, []);
    claimsByTask.get(tid)!.push(c);
  }

  return tasksRes.rows.map((t: any) => {
    const planType = normalizePlanType(t.plan_type);
    const nodes = nodesByTask.get(Number(t.id)) || [];
    return {
      ...t,
      plan_type: planType,
      plan_type_label: PLAN_TYPE_LABELS[planType],
      allowed_stages: PLAN_TYPE_ALLOWED_STAGES[planType],
      nodes: nodes.map((n) => ({ id: n.id, node_key: n.node_key, stage: n.stage, title: n.title, node_type: n.node_type, status: n.status })),
      node_count: nodes.length,
      claims: claimsByTask.get(Number(t.id)) || [],
    };
  });
}

/** 首次无综合任务时自动播种 4 张预设卡；也可手动调用 force=true 补齐缺失的预设 */
export async function ensurePresetPlanCards(userId: number, force = false) {
  const existing = await query(`SELECT preset_key FROM growth_comprehensive_task WHERE user_id = $1 AND preset_key IS NOT NULL`, [userId]);
  const haveKeys = new Set(existing.rows.map((r: any) => String(r.preset_key)));
  const total = await query(`SELECT COUNT(*)::int AS c FROM growth_comprehensive_task WHERE user_id = $1`, [userId]);
  const shouldSeed = force || Number(total.rows[0]?.c || 0) === 0;
  let created = 0;
  if (shouldSeed) {
    for (const p of PRESET_PLANS) {
      if (haveKeys.has(p.presetKey)) continue;
      const r = await createPlanCard(userId, {
        planType: p.planType,
        name: p.name,
        goal: p.goal,
        category: PLAN_TYPE_DEFAULT_CATEGORY[p.planType],
        presetKey: p.presetKey,
        presetStages: p.stages,
        keyConfig: { ...p.keyConfig },
      });
      if ('taskId' in r) created += 1;
    }
  }
  return { created };
}

export async function createPlanCard(
  userId: number,
  input: {
    planType?: PlanType | string;
    name?: string;
    goal?: string;
    category?: string;
    businessCardId?: number | null;
    keyConfig?: Record<string, any>;
    presetKey?: string;
    presetStages?: NodeStage[];
  },
) {
  const planType = normalizePlanType(input.planType);
  const preset = PRESET_PLANS.find((p) => p.planType === planType) || PRESET_PLANS[0];
  const card = input.businessCardId ? await getBusinessCard(userId, Number(input.businessCardId)) : null;
  if (input.businessCardId && !card) return { error: '所选业务卡片不存在' as const };
  const name = String(input.name || '').trim().slice(0, 128) || preset.name;
  const keyConfig = { ...preset.keyConfig, ...(input.keyConfig || {}) };
  // 若传入了业务卡片且用户没显式填行业/地区/需求/关键词，默认从业务卡预填关键信息，方便一眼看懂
  if (card) {
    if (!keyConfig.industry && card.industry) keyConfig.industry = card.industry;
    if (!keyConfig.region && card.region) keyConfig.region = card.region;
    if (!keyConfig.needs && card.needs) keyConfig.needs = card.needs;
    if ((!Array.isArray(keyConfig.keywords) || !keyConfig.keywords.length) && Array.isArray(card.keywords) && card.keywords.length) {
      keyConfig.keywords = card.keywords.slice(0, 6).map(String);
    }
  }
  const nodes = buildNodesFromKeyConfig(planType, keyConfig, [], card, input.presetStages || preset.stages);
  const saved: any = await saveComprehensiveTask(userId, null, {
    name,
    goal: input.goal || preset.goal,
    nodes,
    plan_type: planType,
    business_card_id: card ? Number(card.id) : null,
    category: String(input.category || PLAN_TYPE_DEFAULT_CATEGORY[planType]).slice(0, 64) || PLAN_TYPE_DEFAULT_CATEGORY[planType],
    preset_key: input.presetKey,
    key_config: keyConfig,
  });
  if (saved && saved.error) return { error: saved.error };
  return { taskId: Number(saved.task.id), detail: saved };
}

/** 快速配置：只传关键信息，保留现有节点链结构与精细配置，其余按预设/业务卡默认值补齐 */
export async function savePlanCardQuickConfig(
  userId: number,
  taskId: number,
  input: { name?: string; keyConfig?: Record<string, any>; businessCardId?: number | null; category?: string },
) {
  const detail = await getComprehensiveTask(userId, taskId);
  if (!detail) return { error: '任务计划卡片不存在' as const };
  const planType = normalizePlanType(detail.task.plan_type);
  const bizId = input.businessCardId !== undefined ? input.businessCardId : detail.task.business_card_id;
  const card = bizId ? await getBusinessCard(userId, Number(bizId)) : null;
  const keyConfig = { ...(detail.task.key_config || {}), ...(input.keyConfig || {}) };
  const nodes = buildNodesFromKeyConfig(planType, keyConfig, detail.nodes || [], card);
  const saved: any = await saveComprehensiveTask(userId, taskId, {
    name: String(input.name || detail.task.name || '').slice(0, 128),
    goal: detail.task.goal,
    graph: detail.task.graph,
    nodes,
    business_card_id: bizId ? Number(bizId) : null,
    category: input.category !== undefined ? String(input.category || '默认分组').slice(0, 64) : detail.task.category,
    key_config: keyConfig,
  });
  if (saved && saved.error) return { error: saved.error };
  return { ok: true, detail: saved };
}

export async function updatePlanCardMeta(userId: number, taskId: number, input: { category?: string; business_card_id?: number | null; name?: string }) {
  const detail = await getComprehensiveTask(userId, taskId);
  if (!detail) return null;
  const saved: any = await saveComprehensiveTask(userId, taskId, {
    name: input.name || detail.task.name,
    goal: detail.task.goal,
    nodes: detail.nodes, // 保留全部现有节点
    category: input.category,
    business_card_id: input.business_card_id,
  });
  if (saved && saved.error) return null;
  return saved;
}

/* ---------------- 业务员领两种卡片（任务卡 + 业务卡） ---------------- */

export async function claimTaskCardsForAgents(
  userId: number,
  input: { taskIds?: number[]; businessCardId?: number; agentIds?: number[] },
) {
  const taskIds = Array.from(new Set((input.taskIds || []).map(Number).filter(Boolean)));
  const agentIds = Array.from(new Set((input.agentIds || []).map(Number).filter(Boolean)));
  const bizId = Number(input.businessCardId) || 0;
  if (!taskIds.length) return { error: '请至少勾选一张任务计划卡片' as const };
  if (!bizId) return { error: '请选择要配给业务员的业务卡片' as const };
  if (!agentIds.length) return { error: '请至少勾选一位领取的业务员' as const };

  const bizCard = await getBusinessCard(userId, bizId);
  if (!bizCard) return { error: '所选业务卡片不存在' as const };

  const taskRows = await query(`SELECT id FROM growth_comprehensive_task WHERE user_id = $1 AND id = ANY($2::int[])`, [userId, taskIds]);
  const validTaskIds = taskRows.rows.map((r: any) => Number(r.id));
  const agentRows = await query(
    `SELECT a.id, a.name FROM growth_agent a WHERE a.user_id = $1 AND a.id = ANY($2::int[])`,
    [userId, agentIds],
  );
  const validAgents = agentRows.rows;
  if (!validTaskIds.length || !validAgents.length) return { error: '勾选的卡片或业务员无效' as const };

  // 取各业务员名下抖音账号（用于自动补齐节点执行账号，实现领卡即可执行）
  const accRows = await query(
    `SELECT id, growth_agent_id FROM platform_auth
     WHERE user_id = $1::text AND platform_type = 'growth' AND platform = 'dy'
       AND growth_agent_id = ANY($2::int[])
     ORDER BY created_at ASC`,
    [String(userId), validAgents.map((a: any) => Number(a.id))],
  );
  const accByAgent = new Map<number, number[]>();
  for (const r of accRows.rows) {
    const aid = Number(r.growth_agent_id);
    if (!accByAgent.has(aid)) accByAgent.set(aid, []);
    accByAgent.get(aid)!.push(Number(r.id));
  }

  const client = await pool.connect();
  let upserted = 0;
  try {
    await client.query('BEGIN');
    for (const ag of validAgents) {
      const agentId = Number(ag.id);
      // 绑定该业务员的精准业务身份：默认业务卡更新为本次领取的业务卡
      await client.query(`UPDATE growth_agent SET business_card_id = $2, updated_at = NOW() WHERE id = $1 AND user_id = $3`, [agentId, bizId, userId]);
      const agentAccountIds = accByAgent.get(agentId) || [];

      for (const tid of validTaskIds) {
        await client.query(
          `INSERT INTO growth_task_card_claim (user_id, agent_id, task_id, business_card_id, status, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'active',NOW(),NOW())
           ON CONFLICT (agent_id, task_id) DO UPDATE SET
             business_card_id = EXCLUDED.business_card_id, status = 'active', updated_at = NOW()`,
          [userId, agentId, tid, bizId],
        );
        upserted += 1;

        // 若任务尚未指定业务卡，同步默认业务卡（节点内联参数在 executeStage 时自动读业务卡补齐）
        await client.query(
          `UPDATE growth_comprehensive_task SET business_card_id = COALESCE(business_card_id, $2), updated_at = NOW() WHERE id = $1 AND user_id = $3`,
          [tid, bizId, userId],
        );

        // 将领取的业务员与名下抖音账号写入任务节点的执行配置（已有明确配置的节点尊重原配置，只补空缺）
        const nRes = await client.query(`SELECT id, stage, config FROM growth_comprehensive_node WHERE task_id = $1`, [tid]);
        for (const n of nRes.rows) {
          const cfg = n.config && typeof n.config === 'object' ? { ...n.config } : {};
          let changed = false;
          if (n.stage === 'comment') {
            if (!cfg.agent_id) { cfg.agent_id = agentId; changed = true; }
            if (!Array.isArray(cfg.account_ids) || cfg.account_ids.length === 0) {
              if (agentAccountIds.length) { cfg.account_ids = agentAccountIds; changed = true; }
            }
          } else if (n.stage === 'exposure' || n.stage === 'dm_watch' || n.stage === 'wecom_reception') {
            if (!cfg.account_id && (!Array.isArray(cfg.account_ids) || cfg.account_ids.length === 0) && agentAccountIds.length) {
              if (n.stage === 'exposure') cfg.account_id = agentAccountIds[0];
              else cfg.account_ids = agentAccountIds;
              changed = true;
            }
          }
          if (changed) {
            await client.query(`UPDATE growth_comprehensive_node SET config = $2::jsonb, updated_at = NOW() WHERE id = $1`, [n.id, JSON.stringify(cfg)]);
          }
        }
      }
    }
    await client.query('COMMIT');
    return { ok: true, claimed: upserted, business_card_name: bizCard.name, agent_names: validAgents.map((a: any) => a.name) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function cancelTaskCardClaim(userId: number, claimId: number) {
  const r = await query(
    `UPDATE growth_task_card_claim SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING *`,
    [claimId, userId],
  );
  return r.rows[0] || null;
}

/** 生成业务卡片摘要文本（供值守 AI、私信话术、内容 Prompt 精准注入，替代全部业务混拼） */
export function buildBusinessCardDigest(card: any, companyProfile?: any): string {
  if (!card) {
    if (companyProfile && (companyProfile.company_name || companyProfile.intro)) {
      return [
        companyProfile.company_name ? `企业：${companyProfile.company_name}` : '',
        companyProfile.intro ? `企业简介：${companyProfile.intro}` : '',
        companyProfile.trust_endorsement ? `资质背书：${companyProfile.trust_endorsement}` : '',
      ].filter(Boolean).join('\n');
    }
    return '';
  }
  const goalLabels: Record<string, string> = {
    lead_phone: '邀请对方留下手机号，由顾问电话跟进发资料（安全首选）',
    official_component: '引导对方查看主页官方电话/预约组件',
    wecom_or_wechat: '在对方明确强烈意愿后由人工协助转微信承接',
    visit_store: '邀请对方预约到店/看厂考察',
  };
  return [
    `【当前业务员唯一负责的业务：${card.name}】`,
    card.industry ? `所属行业：${card.industry}` : '',
    card.region ? `目标地区：${card.region}` : '',
    card.target_customers ? `目标客户群体：${card.target_customers}` : '',
    card.products_services ? `主营产品/服务与报价区间：${card.products_services}` : '',
    card.selling_points ? `核心卖点与差异化优势：${card.selling_points}` : '',
    card.pain_points ? `解决的客户痛点：${card.pain_points}` : '',
    card.cases_trust ? `案例与信任背书：${card.cases_trust}` : '',
    card.pitch ? `业务沟通基调/话术要点：${card.pitch}` : '',
    `本业务转化目标：${goalLabels[card.conversion_goal] || goalLabels.lead_phone}`,
    card.contact_script ? `本业务承接引导参考：${card.contact_script}` : '',
    companyProfile?.company_short_name || companyProfile?.company_name ? `所属企业：${companyProfile.company_short_name || companyProfile.company_name}` : '',
    '严格约束：只围绕上述这一项业务回答与介绍，不要混入或推销本公司其他业务；绝不主动发送微信号、手机号或外链文本。',
  ].filter(Boolean).join('\n').slice(0, 4000);
}
