/**
 * 聚量AI获客 · 浏览器闭环 API（v1）
 *
 * 所有接口均需登录；桌面端 Growth Worker 通过本地代理（/jlyl/growth/worker/*）调用。
 */
import { Router, Request, Response } from 'express';
import { authMiddleware } from '../auth';
import {
  listGrowthAccounts,
  createGrowthAccount,
  updateGrowthAccount,
  deleteGrowthAccount,
  createCommentTask,
  listCommentTasks,
  runCommentTask,
  cancelCommentTask,
  dequeueCommentTask,
  completeCommentTask,
  listComments,
  createDmTask,
  listDmTasks,
  approveDmTask,
  cancelDmTask,
  dequeueDmTask,
  completeDmTask,
  getDmStats,
} from '../services/growthRepository';
import { chatCompletion } from '../services/content/aiClient';
import { getDefaultModelConfig, getEnterpriseKnowledges } from '../repository';
import { decrypt } from '../utils/crypto';

const router = Router();
router.use(authMiddleware);

function getUserId(req: Request): number {
  const user = (req as any).user;
  return Number(user?.id ?? user?.userId ?? 0);
}

function fail(res: Response, message: string, status = 400) {
  res.status(status).json({ code: status, message });
}

/* ---------------- 账号 ---------------- */

router.get('/accounts', async (req, res) => {
  try {
    const list = await listGrowthAccounts(getUserId(req));
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/accounts', async (req, res) => {
  try {
    const { account_name, storage_state, avatar_url, expires_at, platform } = req.body || {};
    if (!storage_state) return fail(res, '缺少登录态 storage_state');
    const account = await createGrowthAccount(getUserId(req), {
      platform,
      account_name: account_name || '抖音账号',
      storage_state,
      avatar_url,
      expires_at,
    });
    res.json({ code: 200, data: account });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/accounts/:id', async (req, res) => {
  try {
    const account = await updateGrowthAccount(getUserId(req), Number(req.params.id), req.body || {});
    if (!account) return fail(res, '账号不存在', 404);
    res.json({ code: 200, data: account });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/accounts/:id', async (req, res) => {
  try {
    const ok = await deleteGrowthAccount(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '账号不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- AI 任务推荐 ---------------- */

function splitList(text?: string): string[] {
  if (!text) return [];
  return String(text)
    .split(/[\n,，、;；|/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 30)
    .slice(0, 12);
}

function buildKnowledgeDigest(rows: any[]): string {
  return rows
    .map((k) =>
      [
        `企业：${k.company_short_name || k.company_full_name || ''}`,
        k.industry ? `行业：${k.industry}` : '',
        k.city ? `城市：${k.city}` : '',
        k.business_scope ? `经营范围：${k.business_scope}` : '',
        k.intro_text ? `简介：${k.intro_text}` : '',
        k.products_services ? `产品服务：${k.products_services}` : '',
        k.product_features ? `产品特点：${k.product_features}` : '',
        k.user_pain_points ? `用户痛点：${k.user_pain_points}` : '',
        k.trust_endorsement ? `信任背书：${k.trust_endorsement}` : '',
        k.cases_text ? `客户案例：${k.cases_text}` : '',
        k.local_competitors ? `本地竞品：${k.local_competitors}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n')
    .slice(0, 6000);
}

function extractJson(text: string): any | null {
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function fallbackSuggest(userId: number, knowledge: any[], body: any) {
  const primary = knowledge[0] || {};
  const industry = String(body.industry || primary.industry || '').trim();
  const region = String(body.region || primary.city || '').trim();
  const productWords = splitList(primary.products_services || primary.product_features || '');
  const painWords = splitList(primary.user_pain_points || '');
  const benchmarkWords = splitList(primary.local_competitors || '');
  const provided = Array.isArray(body.keywords) ? body.keywords.filter(Boolean) : [];
  const keywords = Array.from(
    new Set([
      ...provided,
      ...productWords.slice(0, 6),
      ...painWords.slice(0, 4),
      industry && region ? `${region}${industry}` : '',
      industry ? `${industry}厂家` : '',
      industry ? `${industry}价格` : '',
    ].filter(Boolean)),
  ).slice(0, 12);
  return {
    industry,
    region,
    keywords,
    benchmarks: benchmarkWords.slice(0, 6),
    needs: painWords.slice(0, 8),
    reason: '未配置可用 AI 模型，已根据企业智库中的产品、痛点与本地竞品信息生成建议。',
  };
}

router.post('/ai/suggest-task', async (req, res) => {
  try {
    const userId = getUserId(req);
    const body = req.body || {};
    const [knowledge, config] = await Promise.all([
      getEnterpriseKnowledges(userId),
      getDefaultModelConfig(userId),
    ]);

    if (!config?.api_key_encrypted || !config?.base_url || !config?.model_name) {
      return res.json({ code: 200, data: fallbackSuggest(userId, knowledge, body) });
    }

    let apiKey = '';
    try { apiKey = decrypt(config.api_key_encrypted); } catch { apiKey = ''; }
    if (!apiKey) {
      return res.json({ code: 200, data: fallbackSuggest(userId, knowledge, body) });
    }

    const digest = buildKnowledgeDigest(knowledge) || '（企业智库为空）';
    const system = [
      '你是抖音获客投放策划，负责为「评论区截流」任务设计搜索方案。',
      '请基于企业智库，推荐能在抖音搜到同行/目标客户视频的关键词、对标账号类型、地域范围与用户需求词。',
      '要求：关键词必须具体、可在抖音搜索框直接搜到内容；避免宽泛词；优先包含产品词、痛点词、地域词。',
      '只输出 JSON，不要输出解释或 Markdown。JSON 结构：',
      '{"industry":"","region":"","keywords":[""],"benchmarks":[""],"needs":[""],"reason":""}',
      'keywords 8-12 个，benchmarks 3-6 个（品牌名或账号名），needs 5-10 个。',
    ].join('\n');
    const user = [
      `企业智库：\n${digest}`,
      `用户已填写：行业=${body.industry || '未填'}；地区=${body.region || '未填'}；需求=${body.needs || '未填'}；已有词=${Array.isArray(body.keywords) ? body.keywords.join('、') : '无'}`,
      '请输出 JSON。',
    ].join('\n\n');

    const result = await chatCompletion({
      baseUrl: config.base_url,
      apiKey,
      model: config.model_name,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.3,
      maxTokens: 1500,
      timeout: 60000,
    });

    const parsed = extractJson(result.content || '');
    if (!parsed) {
      return res.json({ code: 200, data: fallbackSuggest(userId, knowledge, body) });
    }
    const normalize = (v: any) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 12) : []);
    res.json({
      code: 200,
      data: {
        industry: String(parsed.industry || body.industry || '').trim(),
        region: String(parsed.region || body.region || '').trim(),
        keywords: normalize(parsed.keywords),
        benchmarks: normalize(parsed.benchmarks).slice(0, 6),
        needs: normalize(parsed.needs),
        reason: String(parsed.reason || 'AI 已根据企业智库生成建议'),
        source: 'ai',
      },
    });
  } catch (err: any) {
    // AI 失败时降级为规则建议，不阻断任务创建
    try {
      const knowledge = await getEnterpriseKnowledges(getUserId(req));
      res.json({ code: 200, data: { ...fallbackSuggest(getUserId(req), knowledge, req.body || {}), reason: `AI 调用失败，已降级：${err.message}` } });
    } catch {
      fail(res, err.message, 500);
    }
  }
});

/* ---------------- 评论监控任务 ---------------- */

router.get('/comment-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listCommentTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comment-tasks', async (req, res) => {
  try {
    const userId = getUserId(req);
    const {
      name, target_type, target_url, keyword, keywords, benchmarks,
      scope_industry, scope_region, needs, search_mode, video_limit,
      comments_per_video, ai_profile, account_id, max_comments,
    } = req.body || {};
    if (!name || !String(name).trim()) return fail(res, '请填写任务名称');
    const type = target_type || 'search';
    if (type === 'video' && !target_url) return fail(res, '请填写目标视频链接');
    if (type === 'search') {
      const kw = Array.isArray(keywords) ? keywords.filter(Boolean) : [];
      const bm = Array.isArray(benchmarks) ? benchmarks.filter(Boolean) : [];
      if (kw.length === 0 && bm.length === 0) return fail(res, '请至少填写一个关键词或对标账号');
    }
    const task = await createCommentTask(userId, {
      name: String(name).trim(),
      target_type: type,
      target_url,
      keyword,
      keywords: Array.isArray(keywords) ? keywords : [],
      benchmarks: Array.isArray(benchmarks) ? benchmarks : [],
      scope_industry,
      scope_region,
      needs,
      search_mode,
      video_limit: video_limit ? Number(video_limit) : undefined,
      comments_per_video: comments_per_video ? Number(comments_per_video) : undefined,
      ai_profile,
      account_id: account_id ? Number(account_id) : undefined,
      max_comments: max_comments ? Number(max_comments) : undefined,
    });
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comment-tasks/:id/run', async (req, res) => {
  try {
    const task = await runCommentTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '任务不存在或当前状态不可启动');
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comment-tasks/:id/cancel', async (req, res) => {
  try {
    const task = await cancelCommentTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '任务不存在或当前状态不可取消');
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 评论 ---------------- */

router.get('/comments', async (req, res) => {
  try {
    const list = await listComments(getUserId(req), {
      taskId: req.query.taskId ? Number(req.query.taskId) : undefined,
      level: req.query.level ? String(req.query.level) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comments/:id/queue-dm', async (req, res) => {
  try {
    const { content, account_id } = req.body || {};
    const result = await createDmTask(getUserId(req), Number(req.params.id), {
      content,
      account_id: account_id ? Number(account_id) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error || '加入队列失败'), 404);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 私信任务 ---------------- */

router.get('/dm-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listDmTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/dm-stats', async (req, res) => {
  try {
    res.json({ code: 200, data: await getDmStats(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/dm-tasks/:id/approve', async (req, res) => {
  try {
    const result = await approveDmTask(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error || '确认失败'));
    res.json({ code: 200, data: result.task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/dm-tasks/:id/cancel', async (req, res) => {
  try {
    const task = await cancelDmTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '任务不存在或当前状态不可取消');
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- Worker 领取 / 回写 ---------------- */

router.get('/worker/comment-task', async (req, res) => {
  try {
    const task = await dequeueCommentTask(getUserId(req));
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/comment-task/:id/result', async (req, res) => {
  try {
    const { status, error_msg, comments } = req.body || {};
    if (!['done', 'failed'].includes(status)) return fail(res, 'status 必须为 done/failed');
    const result = await completeCommentTask(getUserId(req), Number(req.params.id), {
      status,
      error_msg,
      comments,
    });
    if (!result) return fail(res, '任务不存在', 404);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/worker/dm-task', async (req, res) => {
  try {
    const task = await dequeueDmTask(getUserId(req));
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/dm-task/:id/result', async (req, res) => {
  try {
    const { status, error_msg } = req.body || {};
    if (!['sent', 'failed'].includes(status)) return fail(res, 'status 必须为 sent/failed');
    const task = await completeDmTask(getUserId(req), Number(req.params.id), { status, error_msg });
    if (!task) return fail(res, '任务不存在', 404);
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

export default router;
