/**
 * 聚量AI获客 — 内容生产与矩阵发布核心服务（v2.25.0 独立闭环）
 *
 * 模块边界：
 *  - 数据表仅使用 growth_material / growth_content_task / growth_publish_task / growth_publish_item
 *  - 账号仅使用 platform_auth 中 platform_type = 'growth' 的获客专属账号
 *  - 模型仅使用门户「API 管理」中「聚量AI获客」(module_code = 'growth') 配置的独立 LLM，绝不借用其他模块 KEY
 *  - 矩阵发布由桌面端 growthWorker 拉取 growth_publish_item 队列执行并真实回写结果与作品链接
 */
import crypto from 'crypto';
import { query, pool } from '../db';
import { decrypt } from '../utils/crypto';
import { chatCompletion } from './content/aiClient';
import { getModuleModelConfig } from './moduleApiProfile';
import { getBusinessCard, buildBusinessCardDigest, getCompanyProfile } from './growthBusinessCards';
import { getGrowthTestMode } from './growthRepository';

export const GROWTH_PUBLISH_PLATFORMS = [
  { value: 'dy', label: '抖音', kind: 'video' },
  { value: 'xhs', label: '小红书', kind: 'both' },
  { value: 'sph', label: '视频号', kind: 'video' },
  { value: 'wxgzh', label: '微信公众号', kind: 'article' },
] as const;

function platformSupportsKind(platform: string, kind: 'video' | 'article'): boolean {
  if (kind === 'video') return ['dy', 'xhs', 'sph'].includes(platform);
  return ['xhs', 'wxgzh'].includes(platform);
}

function extractJson(text: string): any {
  const clean = String(text || '').replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  try { return JSON.parse(clean); } catch { /* continue */ }
  const m = clean.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
  return null;
}

async function requireGrowthLlm(userId: number) {
  const cfg = await getModuleModelConfig(userId, 'growth');
  if (!cfg) {
    throw new Error('请先在门户「API 管理」中为「聚量AI获客」配置专用大模型 API Key（模块间模型配置独立，不借用其他模块 KEY）');
  }
  return cfg;
}

async function buildBizContext(userId: number, businessCardId?: number | null): Promise<string> {
  const [companyProfile, card] = await Promise.all([
    getCompanyProfile(userId),
    businessCardId
      ? getBusinessCard(userId, Number(businessCardId)).catch(() => null)
      : query('SELECT id FROM growth_business_card WHERE user_id=$1 AND enabled=TRUE ORDER BY id DESC LIMIT 1', [userId])
          .then((r: any) => (r.rows[0]?.id ? getBusinessCard(userId, Number(r.rows[0].id)).catch(() => null) : null)),
  ]);
  return buildBusinessCardDigest(card, companyProfile) || '（暂无业务卡资料，保持通用真实不编造参数）';
}

/* ==================== 1. 素材库（云端元数据，本机文件） ==================== */

export async function listGrowthMaterials(userId: number, tag?: string) {
  const params: any[] = [userId];
  let where = 'user_id = $1';
  if (tag) {
    params.push(tag);
    where += ` AND tags @> $${params.length}::jsonb`;
  }
  const r = await query(`SELECT * FROM growth_material WHERE ${where} ORDER BY created_at DESC LIMIT 500`, params);
  return r.rows;
}

export async function upsertGrowthMaterial(userId: number, body: any) {
  const filePath = String(body?.file_path || '').trim();
  const name = String(body?.name || '').trim().slice(0, 128);
  if (!filePath || !name) throw new Error('素材名称与本地文件路径不能为空');
  const mediaType = body?.media_type === 'image' ? 'image' : 'video';
  const tags = Array.isArray(body?.tags) ? body.tags.map((t: any) => String(t).slice(0, 20)).filter(Boolean).slice(0, 12) : [];
  const machineId = String(body?.machine_id || '').slice(0, 128);

  const r = await query(
    `INSERT INTO growth_material
       (user_id, name, media_type, file_path, cover_path, duration_sec, width, height, file_size, tags, machine_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,NOW())
     ON CONFLICT (user_id, file_path) DO UPDATE SET
       name = EXCLUDED.name,
       cover_path = EXCLUDED.cover_path,
       duration_sec = EXCLUDED.duration_sec,
       width = EXCLUDED.width,
       height = EXCLUDED.height,
       file_size = EXCLUDED.file_size,
       tags = EXCLUDED.tags,
       machine_id = EXCLUDED.machine_id,
       updated_at = NOW()
     RETURNING *`,
    [
      userId,
      name,
      mediaType,
      filePath,
      String(body?.cover_path || ''),
      Math.max(0, Number(body?.duration_sec) || 0),
      Number(body?.width) || 0,
      Number(body?.height) || 0,
      Number(body?.file_size) || 0,
      JSON.stringify(tags),
      machineId,
    ],
  );
  return r.rows[0];
}

export async function updateGrowthMaterial(userId: number, id: number, body: any) {
  const r = await query(
    `UPDATE growth_material
     SET name = COALESCE($3, name),
         tags = COALESCE($4::jsonb, tags),
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [id, userId, body?.name ? String(body.name).slice(0, 128) : null, Array.isArray(body?.tags) ? JSON.stringify(body.tags) : null],
  );
  return r.rows[0] || null;
}

export async function deleteGrowthMaterial(userId: number, id: number) {
  const r = await query('DELETE FROM growth_material WHERE id=$1 AND user_id=$2 RETURNING id', [id, userId]);
  return Boolean(r.rows[0]);
}

/* ==================== 2. AI 分镜脚本与图文创作生成 ==================== */

/**
 * 生成真实 AI 分镜脚本（根据创作需求 + 业务卡 + 用户真实素材库生成可渲染分镜 JSON）
 */
export async function generateGrowthStoryboard(userId: number, body: any) {
  const topic = String(body?.topic || body?.requirements || '').trim();
  if (!topic) throw new Error('请填写视频创作主题或需求描述');
  const mode = String(body?.mode || 'storyboard');
  const variantsCount = mode === 'free' ? Math.max(1, Math.min(3, Number(body?.variants) || 2)) : 1;
  const platform = String(body?.platform || 'dy');

  const [cfg, bizDigest, materials] = await Promise.all([
    requireGrowthLlm(userId),
    buildBizContext(userId, body?.business_card_id),
    listGrowthMaterials(userId),
  ]);

  const materialBrief = materials.slice(0, 100).map((m: any) => ({
    id: Number(m.id),
    name: m.name,
    type: m.media_type,
    duration_sec: Math.round(Number(m.duration_sec || 0) * 10) / 10,
    tags: Array.isArray(m.tags) ? m.tags : [],
  }));

  const system = [
    '你是短视频获客编导专家，擅长把企业产品服务卖点写成适合抖音/小红书/视频号的短视频分镜脚本。',
    '要求：',
    '1. 开头 3 秒必须有强钩子（痛点提问/反差/利益点），结尾自然引导评论或私信咨询。',
    '2. 每个镜头时长 2~8 秒，整条视频总时长控制在 15~60 秒；字幕简洁有力（每镜 10~22 字），同时给出配音口播文案。',
    materialBrief.length > 0
      ? '3. 已从下方提供的「真实素材清单」中挑选最匹配的素材 id 填入 material_id（必须从清单真实 id 中选，不得编造 id）；确实没有合适素材的镜头 material_id 填 null。'
      : '3. 用户当前素材库为空，material_id 一律填 null，visual_hint 描述建议补拍或选用的画面。',
    '只输出 JSON，不要 Markdown 代码块或多余解释。',
  ].join('\n');

  const user = [
    `业务资料：\n${bizDigest}`,
    `目标平台：${platform}`,
    `创作模式：${mode === 'free' ? 'AI自由混剪（生成风格差异化的方案）' : 'AI分镜混剪（精细分镜）'}`,
    `创作需求/主题：${topic}`,
    materialBrief.length ? `真实素材清单：\n${JSON.stringify(materialBrief)}` : '',
    `请输出 ${variantsCount} 套方案，JSON 结构：{"variants":[{"title":"方案名","angle":"风格角度","shots":[{"subtitle":"屏幕字幕","voiceover":"口播稿","duration_sec":4,"material_id":123,"transition":"硬切"}]}]}`,
  ].filter(Boolean).join('\n\n');

  const res = await chatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature: 0.7,
    maxTokens: 3200,
    timeout: 60000,
  });
  const parsed = extractJson(res.content || '');
  const rawVariants = Array.isArray(parsed?.variants) ? parsed.variants : (Array.isArray(parsed?.shots) ? [{ title: topic.slice(0, 20), shots: parsed.shots }] : []);
  if (!rawVariants.length) throw new Error('AI 未返回有效分镜脚本，请重试或调整需求描述');

  const materialIds = new Set(materials.map((m: any) => Number(m.id)));
  const variants = rawVariants.slice(0, variantsCount).map((v: any, idx: number) => {
    const rawShots = Array.isArray(v?.shots) ? v.shots : [];
    const shots = rawShots.slice(0, 20).map((s: any, i: number) => {
      const mid = Number(s?.material_id);
      return {
        id: `sh_${Date.now()}_${idx}_${i}`,
        subtitle: String(s?.subtitle || '').slice(0, 80),
        voiceover: String(s?.voiceover || '').slice(0, 200),
        duration: Math.max(1, Math.min(15, Number(s?.duration_sec || s?.duration) || 4)),
        material_id: materialIds.has(mid) ? mid : null,
        transition: String(s?.transition || '硬切').slice(0, 20),
      };
    });
    const plannedSeconds = shots.reduce((acc: number, s: any) => acc + Number(s.duration || 3), 0);
    return {
      title: String(v?.title || `混剪方案 ${idx + 1}`).slice(0, 60),
      angle: String(v?.angle || '').slice(0, 80),
      plannedSeconds,
      shots,
    };
  }).filter((v: any) => v.shots.length > 0);

  if (!variants.length) throw new Error('AI 生成的分镜为空，请重试');
  return { variants, materialCount: materials.length };
}

/**
 * 生成真实图文内容（小红书图文 / 公众号图文）并保存为已完成产出的内容任务
 */
export async function generateGrowthArticleTask(userId: number, body: any) {
  const topic = String(body?.topic || '').trim();
  if (!topic) throw new Error('请填写图文主题');
  const platform = String(body?.platform || 'xhs') === 'wxgzh' ? 'wxgzh' : 'xhs';
  const [cfg, bizDigest] = await Promise.all([
    requireGrowthLlm(userId),
    buildBizContext(userId, body?.business_card_id),
  ]);

  const sys = platform === 'xhs'
    ? '你是小红书获客笔记写手，擅长写高点击标题、口语化种草正文与精准话题标签。绝不编造虚假功效。只输出 JSON。'
    : '你是公众号商业文案写手，擅长写结构清晰、专业有说服力的图文文章。只输出 JSON。';
  const user = [
    `业务资料：\n${bizDigest}`,
    `主题：${topic}`,
    platform === 'xhs'
      ? '要求：标题带情绪或利益点且不超过20字（不要含违规极限词），正文 300~600 字分段清晰自然带 emoji 适度，tags 给 6 个话题词（不带#号）。'
      : '要求：标题专业有吸引力（30字内），正文 800~1500 字分小节（用\\n\\n分段），tags 给 5 个关键词。',
    'JSON 格式：{"title":"","content":"","tags":[""]}',
  ].join('\n\n');

  const res = await chatCompletion({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0.7,
    maxTokens: 3200,
    timeout: 60000,
  });
  const parsed = extractJson(res.content || '');
  const title = String(parsed?.title || '').trim();
  const content = String(parsed?.content || '').trim();
  if (!title || !content) throw new Error('AI 未返回有效图文内容，请重试');
  const tags = Array.isArray(parsed?.tags) ? parsed.tags.map((t: any) => String(t).replace(/^#/, '').trim()).filter(Boolean).slice(0, 10) : [];

  const coverImagePath = body?.cover_image_path ? String(body.cover_image_path) : '';
  const machineId = String(body?.machine_id || '');
  const taskKey = `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const outputItem = { kind: 'article', platform, title, content, tags, cover_path: coverImagePath };
  const name = `${platform === 'xhs' ? '小红书图文' : '公众号图文'} · ${title.slice(0, 24)}`;

  const r = await query(
    `INSERT INTO growth_content_task
       (user_id, task_key, name, content_type, mode, status, progress, planned_outputs, outputs, real_render, source, detail, output_files, machine_id, updated_at)
     VALUES ($1,$2,$3,'article','article','done',100,1,1,TRUE,'studio',$4::jsonb,$5::jsonb,$6,NOW())
     RETURNING *`,
    [
      userId,
      taskKey,
      name,
      JSON.stringify({ script: content, requirements: topic, tags, cover_image_path: coverImagePath, platform }),
      JSON.stringify([outputItem]),
      machineId,
    ],
  );
  return r.rows[0];
}

/** 更新图文产出文案（在线编辑后保存到 output_files 与 detail） */
export async function updateGrowthContentArticle(userId: number, taskId: number, body: any) {
  const cur = await query('SELECT * FROM growth_content_task WHERE id=$1 AND user_id=$2', [taskId, userId]);
  const row = cur.rows[0];
  if (!row) return null;
  if (row.content_type !== 'article') throw new Error('仅图文任务支持在线编辑文案');
  const files: any[] = Array.isArray(row.output_files) ? [...row.output_files] : [];
  if (!files.length) files.push({ kind: 'article', platform: 'xhs' });
  const prev = files[0] || {};
  const title = String(body?.title ?? prev.title ?? '').trim().slice(0, 120);
  const content = String(body?.content ?? prev.content ?? '');
  const tags = Array.isArray(body?.tags)
    ? body.tags.map((t: any) => String(t).replace(/^#/, '').trim()).filter(Boolean).slice(0, 10)
    : (Array.isArray(prev.tags) ? prev.tags : []);
  const coverPath = body?.cover_image_path !== undefined ? String(body.cover_image_path || '') : String(prev.cover_path || '');
  files[0] = { ...prev, kind: 'article', title, content, tags, cover_path: coverPath };
  const detail = { ...(row.detail || {}), script: content, tags, cover_image_path: coverPath };
  const r = await query(
    `UPDATE growth_content_task
     SET name = $3, detail = $4::jsonb, output_files = $5::jsonb, updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId, `${files[0].platform === 'xhs' ? '小红书图文' : '公众号图文'} · ${title.slice(0, 24)}`, JSON.stringify(detail), JSON.stringify(files)],
  );
  return r.rows[0];
}

/** 桌面端 FFmpeg 真实渲染进度/产出回写 */
export async function reportGrowthContentTask(userId: number, taskId: number, body: any) {
  const r = await query(
    `UPDATE growth_content_task
     SET status = COALESCE($3, status),
         progress = COALESCE($4, progress),
         outputs = COALESCE($5, outputs),
         output_files = COALESCE($6::jsonb, output_files),
         machine_id = COALESCE(NULLIF($7, ''), machine_id),
         error_msg = COALESCE($8, error_msg),
         real_render = COALESCE($9, real_render),
         detail = COALESCE(detail, '{}'::jsonb) || COALESCE($10::jsonb, '{}'::jsonb),
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [
      taskId,
      userId,
      body?.status ? String(body.status).slice(0, 16) : null,
      body?.progress !== undefined ? Math.max(0, Math.min(100, Number(body.progress) || 0)) : null,
      body?.outputs !== undefined ? Math.max(0, Number(body.outputs) || 0) : null,
      Array.isArray(body?.output_files) ? JSON.stringify(body.output_files) : null,
      String(body?.machine_id || ''),
      body?.error_msg !== undefined ? String(body.error_msg || '').slice(0, 500) : null,
      body?.real_render !== undefined ? Boolean(body.real_render) : null,
      body?.detail && typeof body.detail === 'object' ? JSON.stringify(body.detail) : null,
    ],
  );
  return r.rows[0] || null;
}

/** 新建或更新一条视频创作任务（存库，刷新不丢） */
export async function createOrUpdateVideoTask(userId: number, body: any) {
  const name = String(body?.name || '').trim().slice(0, 128);
  if (!name) throw new Error('请填写任务名称');
  const taskKey = body?.task_key ? String(body.task_key).slice(0, 64) : `ct_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const mode = ['storyboard', 'free', 'oneclick', 'digital'].includes(String(body?.mode)) ? String(body.mode) : 'oneclick';
  const detail = body?.detail && typeof body.detail === 'object' ? body.detail : {};
  const planned = Math.max(1, Math.min(50, Number(body?.planned_outputs) || 1));

  const r = await query(
    `INSERT INTO growth_content_task
       (user_id, task_key, name, content_type, mode, status, progress, planned_outputs, outputs, real_render, source, detail, machine_id, updated_at)
     VALUES ($1,$2,$3,'video',$4,'draft',0,$5,0,FALSE,'studio',$6::jsonb,$7,NOW())
     ON CONFLICT (user_id, task_key) DO UPDATE SET
       name = EXCLUDED.name,
       mode = EXCLUDED.mode,
       planned_outputs = EXCLUDED.planned_outputs,
       detail = EXCLUDED.detail,
       machine_id = COALESCE(NULLIF(EXCLUDED.machine_id, ''), growth_content_task.machine_id),
       updated_at = NOW()
     RETURNING *`,
    [userId, taskKey, name, mode, planned, JSON.stringify(detail), String(body?.machine_id || '')],
  );
  return r.rows[0];
}

/* ==================== 3. 矩阵发布：批次 + 原子明细队列 ==================== */

export async function listGrowthPublishBatches(userId: number, status?: string) {
  const params: any[] = [userId];
  let where = 'pt.user_id = $1';
  if (status && status !== 'all') {
    params.push(status);
    where += ` AND pt.status = $${params.length}`;
  }
  const r = await query(
    `SELECT pt.*,
            pa.account_name,
            COALESCE(cnt.total, 0)::int AS real_total,
            COALESCE(cnt.done, 0)::int AS real_done,
            COALESCE(cnt.failed, 0)::int AS real_failed,
            COALESCE(cnt.pending, 0)::int AS real_pending
     FROM growth_publish_task pt
     LEFT JOIN platform_auth pa ON pa.id = pt.account_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE i.status = 'success') AS done,
              COUNT(*) FILTER (WHERE i.status = 'failed') AS failed,
              COUNT(*) FILTER (WHERE i.status IN ('pending','processing')) AS pending
       FROM growth_publish_item i WHERE i.task_id = pt.id
     ) cnt ON TRUE
     WHERE ${where}
     ORDER BY pt.created_at DESC
     LIMIT 200`,
    params,
  );
  return r.rows;
}

export async function getGrowthPublishBatchDetail(userId: number, batchId: number) {
  const b = await query('SELECT * FROM growth_publish_task WHERE id=$1 AND user_id=$2', [batchId, userId]);
  if (!b.rows[0]) return null;
  const items = await query(
    `SELECT i.*, pa.account_name, pa.health_status AS account_health, ct.name AS content_task_name
     FROM growth_publish_item i
     LEFT JOIN platform_auth pa ON pa.id = i.account_id
     LEFT JOIN growth_content_task ct ON ct.id = i.content_task_id
     WHERE i.task_id = $1 AND i.user_id = $2
     ORDER BY i.scheduled_at ASC NULLS FIRST, i.id ASC`,
    [batchId, userId],
  );
  return { batch: b.rows[0], items: items.rows };
}

export async function createGrowthPublishBatch(userId: number, body: any) {
  const contentTaskId = Number(body?.content_task_id || 0);
  if (!contentTaskId) throw new Error('请选择要发布的内容生产产物');

  const taskRes = await query('SELECT * FROM growth_content_task WHERE id=$1 AND user_id=$2', [contentTaskId, userId]);
  const contentTask = taskRes.rows[0];
  if (!contentTask) throw new Error('所选内容生产任务不存在');

  const outputFiles: any[] = Array.isArray(contentTask.output_files) ? contentTask.output_files : [];
  const kind: 'video' | 'article' = contentTask.content_type === 'article' ? 'article' : 'video';

  let selectedOutputs: Array<{ item: any; index: number }> = [];
  if (outputFiles.length > 0) {
    const idxs: number[] | null = Array.isArray(body?.output_indexes) && body.output_indexes.length
      ? body.output_indexes.map((x: any) => Number(x))
      : null;
    selectedOutputs = outputFiles
      .map((item, index) => ({ item, index }))
      .filter((o) => (idxs ? idxs.includes(o.index) : true));
  }
  if (!selectedOutputs.length) {
    throw new Error('该内容生产任务还没有真实产出文件/内容，请先在「内容生产」完成生成或渲染');
  }

  // 账号筛选：严格 platform_type='growth' 且属于当前用户
  const rawAccountIds: number[] = Array.isArray(body?.account_ids)
    ? body.account_ids.map((x: any) => Number(x)).filter(Boolean)
    : [];
  let accounts: any[] = [];
  if (rawAccountIds.length) {
    const ar = await query(
      `SELECT id, platform, growth_agent_id, health_status, run_device_id
       FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth' AND id = ANY($2::int[])`,
      [String(userId), rawAccountIds],
    );
    accounts = ar.rows;
  } else if (Array.isArray(body?.platforms) && body.platforms.length) {
    const plats = body.platforms.map((p: any) => String(p));
    const ar = await query(
      `SELECT id, platform, growth_agent_id, health_status, run_device_id
       FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth' AND platform = ANY($2::text[]) AND COALESCE(health_status,'normal') = 'normal'
       ORDER BY id`,
      [String(userId), plats],
    );
    accounts = ar.rows;
  }
  if (!accounts.length) throw new Error('请至少选择 1 个可用的获客专属账号（与外部发布模块账号池隔离）');

  const validAccounts = accounts.filter((a: any) => platformSupportsKind(String(a.platform), kind));
  if (!validAccounts.length) {
    throw new Error(kind === 'video'
      ? '所选账号中没有支持视频发布的平台（视频支持抖音 / 小红书 / 视频号）'
      : '所选账号中没有支持图文发布的平台（图文支持小红书 / 微信公众号）');
  }

  const scheduleMode = ['now', 'time', 'interval'].includes(String(body?.schedule_mode)) ? String(body.schedule_mode) : 'now';
  let baseSchedule: Date | null = null;
  if (scheduleMode === 'time') {
    baseSchedule = new Date(String(body?.scheduled_at || ''));
    if (Number.isNaN(baseSchedule.getTime())) throw new Error('请设置有效的定时发布时间');
  }
  const intervalMinutes = scheduleMode === 'interval'
    ? Math.max(1, Math.min(1440, Number(body?.interval_minutes) || 30))
    : 0;

  const testCfg = await getGrowthTestMode(userId);
  const isTest = Boolean(testCfg.test_mode || body?.is_test);
  const batchStatus = isTest ? 'test_pending' : (scheduleMode === 'now' ? 'running' : 'scheduled');
  const batchName = String(body?.name || body?.batch_name || `${contentTask.name} · 矩阵发布`).slice(0, 128);
  const machineId = String(body?.machine_id || contentTask.machine_id || '');

  const customTitles: string[] = Array.isArray(body?.titles) ? body.titles.map((t: any) => String(t || '').trim()).filter(Boolean) : [];
  const defaultTitle = String(body?.title || '').trim();
  const defaultContent = body?.content !== undefined ? String(body.content) : '';
  const defaultTags: string[] = Array.isArray(body?.tags) ? body.tags.map((t: any) => String(t).replace(/^#/, '')).filter(Boolean) : [];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const batchInsert = await client.query(
      `INSERT INTO growth_publish_task
         (user_id, content_task_id, platform, status, source, comprehensive_node_id, account_id, agent_id,
          schedule_mode, scheduled_at, interval_minutes, batch_name, total_count, done_count, failed_count, machine_id, is_test)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,0,0,0,$13,$14)
       RETURNING id`,
      [
        userId,
        contentTaskId,
        String(validAccounts[0].platform),
        batchStatus,
        String(body?.source || 'studio').slice(0, 24),
        body?.comprehensive_node_id ? Number(body.comprehensive_node_id) : null,
        Number(validAccounts[0].id),
        validAccounts[0].growth_agent_id ? Number(validAccounts[0].growth_agent_id) : null,
        scheduleMode,
        baseSchedule,
        intervalMinutes || null,
        batchName,
        machineId,
        isTest,
      ],
    );
    const batchId = Number(batchInsert.rows[0].id);

    let seq = 0;
    const itemInserts: Array<{ seq: number; account: any; out: { item: any; index: number } }> = [];
    for (const out of selectedOutputs) {
      for (const account of validAccounts) {
        itemInserts.push({ seq, account, out });
        seq += 1;
      }
    }

    for (const entry of itemInserts) {
      const acc = entry.account;
      const outItem = entry.out.item || {};
      const isArticle = kind === 'article' || outItem.kind === 'article';

      // 文案：优先用户自定义 titles 轮换 → 用户 title → 图文产出标题 → 内容任务名
      const fallbackTitle = isArticle ? String(outItem.title || contentTask.name) : contentTask.name;
      const title = (customTitles.length
        ? customTitles[entry.seq % customTitles.length]
        : (defaultTitle || fallbackTitle)).slice(0, 256);
      const content = defaultContent !== '' ? defaultContent : String(isArticle ? (outItem.content || '') : (contentTask.detail?.script || ''));
      const tags = defaultTags.length
        ? defaultTags
        : (Array.isArray(outItem.tags) ? outItem.tags : (Array.isArray(contentTask.detail?.tags) ? contentTask.detail.tags : []));

      // 媒体文件：视频为 mp4 本地绝对路径；图文为封面/配图本地路径数组（公众号正文可含富文本图）
      let mediaFiles: string[] = [];
      if (!isArticle) {
        const p = String(outItem.path || outItem.file_path || '');
        if (p) mediaFiles = [p];
      } else {
        const overrideCover = body?.cover_image_path ? String(body.cover_image_path) : '';
        const imgs = overrideCover
          ? [overrideCover]
          : (Array.isArray(outItem.images) && outItem.images.length ? outItem.images : (outItem.cover_path ? [outItem.cover_path] : []));
        mediaFiles = imgs.map((x: any) => String(x)).filter(Boolean);
      }

      const scheduledAt = baseSchedule
        ? new Date(baseSchedule.getTime())
        : (scheduleMode === 'interval' ? new Date(Date.now() + entry.seq * intervalMinutes * 60 * 1000) : new Date());

      await client.query(
        `INSERT INTO growth_publish_item
           (task_id, user_id, account_id, agent_id, platform, content_task_id, output_index, media_files,
            title, content, tags, status, schedule_mode, scheduled_at, interval_minutes, machine_id, is_test)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,'pending',$12,$13,$14,$15,$16)`,
        [
          batchId,
          userId,
          Number(acc.id),
          acc.growth_agent_id ? Number(acc.growth_agent_id) : null,
          String(acc.platform),
          contentTaskId,
          entry.out.index,
          JSON.stringify(mediaFiles),
          title,
          content,
          JSON.stringify(tags),
          scheduleMode,
          scheduledAt,
          intervalMinutes || null,
          String(acc.run_device_id || machineId || ''),
          isTest,
        ],
      );
    }

    await client.query(`UPDATE growth_publish_task SET total_count = $1 WHERE id = $2`, [itemInserts.length, batchId]);
    await client.query('COMMIT');
    return { id: batchId, is_test: isTest, total_count: itemInserts.length };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function updateGrowthPublishBatchAction(userId: number, batchId: number, action: string) {
  if (action === 'pause') {
    await query(`UPDATE growth_publish_task SET status='paused', updated_at=NOW() WHERE id=$1 AND user_id=$2 AND status IN ('running','scheduled')`, [batchId, userId]);
  } else if (action === 'resume') {
    await query(`UPDATE growth_publish_task SET status='running', updated_at=NOW() WHERE id=$1 AND user_id=$2 AND status IN ('paused','scheduled')`, [batchId, userId]);
  } else if (action === 'cancel') {
    await query(`UPDATE growth_publish_item SET status='cancelled', updated_at=NOW() WHERE task_id=$1 AND user_id=$2 AND status='pending'`, [batchId, userId]);
    await query(`UPDATE growth_publish_task SET status='cancelled', updated_at=NOW() WHERE id=$1 AND user_id=$2`, [batchId, userId]);
    await refreshBatchStats(batchId);
  }
  return getGrowthPublishBatchDetail(userId, batchId);
}

async function refreshBatchStats(batchId: number) {
  await query(
    `UPDATE growth_publish_task pt
     SET total_count = s.total,
         done_count = s.done,
         failed_count = s.failed,
         status = CASE
           WHEN s.pending > 0 AND pt.status IN ('cancelled','partial_cancelled') THEN 'partial_cancelled'
           WHEN s.pending > 0 THEN pt.status
           WHEN s.cancelled > 0 THEN 'partial_cancelled'
           WHEN s.total > 0 AND s.failed = 0 AND s.done > 0 THEN 'completed'
           WHEN s.done > 0 THEN 'partial_failed'
           WHEN s.failed > 0 THEN 'failed'
           ELSE pt.status END,
         updated_at = NOW()
     FROM (
       SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'success')::int AS done,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE status IN ('pending','processing'))::int AS pending
       FROM growth_publish_item WHERE task_id = $1
     ) s
     WHERE pt.id = $1`,
    [batchId],
  );
}

export async function retryGrowthPublishItem(userId: number, itemId: number) {
  const r = await query(
    `UPDATE growth_publish_item i
     SET status='pending', error_msg='', scheduled_at=NOW(), started_at=NULL, completed_at=NULL, retry_count = retry_count + 1, updated_at=NOW()
     FROM growth_publish_task pt
     WHERE i.id=$1 AND i.user_id=$2 AND i.task_id = pt.id AND pt.is_test IS NOT TRUE AND i.status IN ('failed','cancelled')
     RETURNING i.*`,
    [itemId, userId],
  );
  if (r.rows[0]) {
    await query(`UPDATE growth_publish_task SET status='running' WHERE id=$1 AND status NOT IN ('cancelled','paused')`, [r.rows[0].task_id]);
    await refreshBatchStats(Number(r.rows[0].task_id));
  }
  return r.rows[0] || null;
}

export async function transferGrowthPublishItem(userId: number, itemId: number, newAccountId: number) {
  const ir = await query('SELECT * FROM growth_publish_item WHERE id=$1 AND user_id=$2', [itemId, userId]);
  const item = ir.rows[0];
  if (!item) throw new Error('发布明细不存在');
  const ar = await query(
    `SELECT id, platform, growth_agent_id, health_status FROM platform_auth
     WHERE id=$1 AND user_id=$2::text AND platform_type='growth'`,
    [newAccountId, String(userId)],
  );
  const acc = ar.rows[0];
  if (!acc) throw new Error('目标账号不存在或不属于获客专属账号池');
  if (String(acc.platform) !== String(item.platform)) {
    throw new Error(`目标账号平台不匹配（该明细需要 ${item.platform} 平台账号）`);
  }
  await query(
    `UPDATE growth_publish_item
     SET account_id=$2, agent_id=$3, status='pending', error_msg='', scheduled_at=NOW(), started_at=NULL, completed_at=NULL, updated_at=NOW()
     WHERE id=$1`,
    [itemId, Number(acc.id), acc.growth_agent_id ? Number(acc.growth_agent_id) : null],
  );
  await refreshBatchStats(Number(item.task_id));
}

/** Worker 出队：拉取一条当前机器可执行（有文件、有账号登录态、非测试、账号正常）的发布明细 */
export async function dequeueGrowthPublishItem(userId: number, machineId: string) {
  if ((await getGrowthTestMode(userId)).test_mode) return null;
  if (!machineId) return null;

  // 卡死回收：processing 超过 20 分钟且重试次数 < 3 自动退回 pending
  await query(
    `UPDATE growth_publish_item
     SET status = CASE WHEN retry_count < 3 THEN 'pending' ELSE 'failed' END,
         retry_count = retry_count + 1,
         error_msg = CASE WHEN retry_count < 3 THEN '' ELSE '发布执行超时，已自动终止（重试达上限）' END,
         updated_at = NOW()
     WHERE user_id = $1 AND status = 'processing' AND started_at < NOW() - INTERVAL '20 minutes'`,
    [userId],
  );

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cand = await client.query(
      `SELECT i.id, i.task_id, i.account_id, i.platform, i.title, i.content, i.tags, i.media_files, i.interval_minutes
       FROM growth_publish_item i
       JOIN growth_publish_task pt ON pt.id = i.task_id
       JOIN platform_auth a ON a.id = i.account_id
       WHERE i.user_id = $1
         AND i.status = 'pending'
         AND i.is_test IS NOT TRUE
         AND pt.status IN ('running', 'scheduled')
         AND pt.is_test IS NOT TRUE
         AND (i.scheduled_at IS NULL OR i.scheduled_at <= NOW())
         AND a.platform_type = 'growth'
         AND a.user_id = $1::text
         AND COALESCE(a.health_status, 'normal') = 'normal'
         AND (a.run_device_id = $2 OR a.run_device_id IS NULL)
         AND (
           i.interval_minutes IS NULL OR i.interval_minutes <= 0 OR NOT EXISTS (
             SELECT 1 FROM growth_publish_item prev
             WHERE prev.account_id = i.account_id AND prev.status = 'success'
               AND prev.completed_at > NOW() - (i.interval_minutes::text || ' minutes')::interval
           )
         )
         AND ($2 = '' OR i.machine_id = '' OR i.machine_id = $2)
       ORDER BY i.scheduled_at ASC NULLS FIRST, i.id ASC
       LIMIT 1
       FOR UPDATE OF i SKIP LOCKED`,
      [userId, machineId],
    );
    const row = cand.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return null;
    }

    await client.query(
      `UPDATE growth_publish_item SET status='processing', started_at=NOW(), updated_at=NOW() WHERE id=$1`,
      [row.id],
    );
    await client.query(`UPDATE growth_publish_task SET status='running', updated_at=NOW() WHERE id=$1 AND status='scheduled'`, [row.task_id]);
    await client.query('COMMIT');

    const accRes = await query(
      `SELECT pa.id, pa.platform, pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1 AND pa.user_id = $2::text`,
      [row.account_id, String(userId)],
    );
    const acc = accRes.rows[0] || {};
    let accountProxy: any = null;
    if (acc.proxy_endpoint) {
      let password = acc.proxy_password || '';
      try { password = decrypt(password); } catch { /* ignore */ }
      accountProxy = { endpoint: acc.proxy_endpoint, username: acc.proxy_username || '', password };
    }

    return {
      id: Number(row.id),
      task_id: Number(row.task_id),
      platform: String(row.platform),
      title: String(row.title || ''),
      content: String(row.content || ''),
      tags: Array.isArray(row.tags) ? row.tags : [],
      media_files: Array.isArray(row.media_files) ? row.media_files : [],
      account_id: Number(row.account_id),
      account_name: acc.account_name || '',
      storage_state: acc.storage_state || null,
      account_proxy: accountProxy,
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function completeGrowthPublishItem(userId: number, itemId: number, body: any) {
  const ok = body?.status === 'success';
  const r = await query(
    `UPDATE growth_publish_item
     SET status = $3,
         result_url = COALESCE($4, ''),
         error_msg = COALESCE($5, ''),
         screenshot_path = COALESCE($6, ''),
         completed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING task_id`,
    [
      itemId,
      userId,
      ok ? 'success' : 'failed',
      body?.result_url ? String(body.result_url).slice(0, 500) : '',
      body?.error_msg ? String(body.error_msg).slice(0, 600) : '',
      body?.screenshot_path ? String(body.screenshot_path).slice(0, 500) : '',
    ],
  );
  if (r.rows[0]) await refreshBatchStats(Number(r.rows[0].task_id));
  return Boolean(r.rows[0]);
}
