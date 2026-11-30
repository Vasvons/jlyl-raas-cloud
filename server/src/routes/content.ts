import { Router, Request, Response } from 'express';
import { authMiddleware } from '../auth';
import { query } from '../db';
import crypto from 'crypto';
import {
  getAiModelConfigs,
  getAiModelConfigById,
  createAiModelConfig,
  updateAiModelConfig,
  deleteAiModelConfig,
  getWritingInstructions,
  getAllWritingInstructions,
  getWritingInstructionById,
  createWritingInstruction,
  updateWritingInstruction,
  deleteWritingInstruction,
  getBrandsByUserId,
  insertBrand,
  updateBrand,
  deleteBrand,
  getZlgjcByBrand,
  getAutoWritingTasks,
  getAutoWritingTaskById,
  insertAutoWritingTask,
  updateAutoWritingTask,
  deleteAutoWritingTask,
  toggleAutoWritingTask,
  getEnterpriseKnowledges,
  getAllEnterpriseKnowledges,
  getEnterpriseKnowledgeById,
  createEnterpriseKnowledge,
  updateEnterpriseKnowledge,
  deleteEnterpriseKnowledge,
  createWritingTask,
  getLatestPeriodReportSuggestions,
  getWritingTasks,
  getWritingTaskById,
  deleteWritingTask,
  resetWritingTaskForRetry,
  getArticles,
  getArticleById,
  updateArticle,
  deleteArticle,
  getArticleCoverageStats,
  // 发布相关
  getStepListByPlatform,
  getAllStepLists,
  upsertStepList,
  createPublishTask,
  getPublishTasks,
  getPublishTaskById,
  updatePublishTaskStatus,
  cancelPublishTask,
  getPendingPublishRecords,
  updatePublishRecordResult,
  markPublishRecordStarted,
  getPublishRecordsByTask,
  retryPublishRecords,
  // v1.8.4：发布任务聚合（按 batch_id）+ 暂停/恢复/删除
  getPublishTasksGroupedByBatch,
  getPublishTasksByBatch,
  pausePublishTask,
  resumePublishTask,
  batchPauseResumeByBatch,
  deletePublishTask,
  batchDeleteByBatch,
  // v1.7.4：批量重试（按 batch_id）
  retryPublishRecordsByBatch,
  // v3.7.11：立即执行发布任务（调试用）
  runPublishTaskNow,
  runPublishTaskNowByBatch,
  // v3.7.11：诊断发布任务卡住原因
  diagnosePublishTask,
  getPublishAccounts,
  createPublishAccount,
  // v2.12.0 P4：发布账号按小红书客户隔离
  getXhsCustomerById,
  updatePublishAccountStorageState,
  updatePublishAccountStatus,
  deletePublishAccount,
  getPublishAccountById,
  // 云接口配置
  getCloudApiConfig,
  upsertCloudApiConfig,
  // v2.0.0：AEO闭环配额配置
  getAeoQuotaConfig,
  upsertAeoQuotaConfig,
  // v2.0.0：分片级 AEO 报告
  getAeoShardReports,
  getAeoShardReportById,
  getShardReportsByTimeRange,
  // v2.0.0：时间维度报告（周/月报）
  getAeoPeriodReports,
  getAeoPeriodReportById,
  // v2.0.1：AEO 数据大屏聚合
  getAeoDashboardData,
  // 智能体角色同步
  upsertAgentProfile,
  getAgentProfiles,
  getAgentProfileById,
  deleteAgentProfile,
  // 代理池管理
  createProxy,
  updateProxy,
  getProxies,
  getProxyById,
  deleteProxy,
  updateProxyHealthCheck,
  incrementProxyUsedCount,
  // 企业图库
  getImageLibrary,
  getImageById,
  createImage,
  updateImage,
  deleteImage,
  getRandomImages,
  // 平台内容约束规则（v1.8.0）
  getPlatformRules,
  getPlatformRule,
  getPlatformRulesByPlatforms,
  upsertPlatformRule,
  deletePlatformRule,
  getPlatformArticlesByTask,
  // AI 模型默认配置（v1.5.6 vision 路由用）
  getDefaultModelConfig,
  // v1.8.2：发布专用模型配置
  getPublishModelConfig,
  // v2.0.0：AI平台流量权重层
  getAiPlatformWeights,
  getAiPlatformWeight,
  upsertAiPlatformWeight,
  deleteAiPlatformWeight,
  getAiPlatformSourceMappings,
  upsertAiPlatformSourceMapping,
  deleteAiPlatformSourceMapping,
  calcSourcePlatformWeights,
  allocateArticlesByWeight,
  // v2.0.9：飞轮事件日志
  createFlywheelEventLog,
  getFlywheelEventLogs,
  cleanOldFlywheelEventLogs,
  // v2.3.0：写作建议池
  getWritingSuggestions,
  getSuggestionPoolSourceType,
  setSuggestionPoolSourceType,
  // v3.8.14：文章覆盖关键词查询（用于前端高亮和统计）
  getKeywordsByIds,
  getBrandQueryKeywords,
  // v3.8.15：核心关键词查询（从 distillate_keyword 表，用户手动添加的种子词）
  getCoreKeywordsByUserId,
  // v3.10：合规审查（v3.12 起按行业维度，去掉平台设计）
  getComplianceRules,
  getComplianceRulesByIndustry,
  createManualRule,
  updateManualRule,
  deleteComplianceRuleById,
  updateArticleComplianceStatus,
} from '../repository';
import { encrypt, decrypt, maskApiKey } from '../utils/crypto';
import { testModelConnection, chatCompletion } from '../services/content/aiClient';
import { executeWritingTask, regenerateArticle } from '../services/content/articleGenerator';
import { extractTriplesFromKnowledge } from '../services/content/tripleExtractor';
import { organizeLocalCompetitors } from '../services/content/geoOrganizer';
import { getStyleEngines, buildTitleStructureRule, buildBodyStyleRule, parseKeywordStructure } from '../services/content/promptBuilder';
import { autoCreateWritingFromLatestPeriod } from '../services/aeo/analyzer';
import { wsBroadcast } from '../wsServer';
import multer from 'multer';
// v3.8 发布守护进程
import { handlePublishFailedEvent, handleRetryResult } from '../services/publishGuardian';
import {
  getGuardianConfig, updateGuardianConfig, getGuardianLogs, getGuardianLogById,
  getStepListHistory,
} from '../repository';

const router = Router();

// 所有内容中枢接口都需要登录鉴权
router.use(authMiddleware);

// 获取登录用户ID的辅助函数
// 注意：登录时 generateToken({ id: user.id, ... }) 用的字段名是 'id'，不是 'userId'
// 这里优先读 id 字段，避免 userId 为 undefined 时回退到 0
function getUserId(req: Request): number {
  const user = (req as any).user;
  const userId = Number(user?.id ?? user?.userId ?? 0);
  if (userId === 0) {
    console.warn('[getUserId] 警告：userId=0，可能 token 解析失败。user payload:', JSON.stringify(user));
  }
  return userId;
}

/**
 * v2.5.36：判断当前登录用户是否为代理账号
 *
 * 代理（role='agent' 且 level≠'1'）登录后只能看自己名下的数据，
 * 管理员（level='1'）可查看任意客户数据。
 * 与 GET /publish-accounts 的 isAgent 判断保持一致。
 *
 * v3.6：客户（role='customer'）也按代理逻辑做数据隔离，只能看自己的数据。
 */
function isAgent(req: Request): boolean {
  const userLevel = String((req as any).user?.level ?? '');
  const userRole = String((req as any).user?.role ?? '');
  if (userLevel === '1') return false;
  return userRole === 'agent' || userRole === 'customer';
}

/**
 * v3.6：判断是否为客户角色（与 isAgent 互斥，用于客户专属逻辑）
 */
function isCustomer(req: Request): boolean {
  const userLevel = String((req as any).user?.level ?? '');
  const userRole = String((req as any).user?.role ?? '');
  return userLevel !== '1' && userRole === 'customer';
}

/**
 * 解析 customer_id 查询参数：
 * - 管理员传入 ?customer_id=N 时使用该值（查看指定客户的数据）
 * - 未传时回退到当前登录用户 ID
 *
 * v2.5.36：代理账号强制返回自己的 userId，忽略任何 customer_id 参数，
 * 防止代理通过传 ?customer_id=N 越权查看其他客户数据。
 * 这是飞轮总览、数据监控等页面的统一数据隔离收口点。
 *
 * v3.6：客户角色同样强制返回自己的 userId，数据隔离逻辑与代理一致。
 */
function getCustomerId(req: Request): number {
  if (isAgent(req)) {
    return getUserId(req);
  }
  const raw = req.query.customer_id as string | undefined;
  if (raw && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  return getUserId(req);
}

/**
 * v2.5.33：解析批次操作的 userId（与 /publish/grouped-by-batch 对齐）
 *
 * 自动发布批次的 user_id 是飞轮守护进程配置的客户 ID，与管理员账号 ID 不同。
 * 管理员（level='1'）且未指定 customer_id 时返回 0，仓库层据此不按 user_id 过滤，
 * 否则管理员在"自动发布"Tab 点开批次详情会因 user_id 不匹配而看不到文章列表。
 *
 * customer_id 可能在 query（GET）或 body（POST/DELETE）里，统一兼容。
 */
function resolveBatchUserId(req: Request): number {
  // v2.5.36：代理强制只看自己的批次，忽略任何 customer_id 参数
  if (isAgent(req)) {
    return getUserId(req);
  }
  const rawQ = req.query.customer_id as string | undefined;
  const rawB = req.body?.customer_id as string | number | undefined;
  const raw = rawQ ?? rawB;
  if (raw != null && !Number.isNaN(Number(raw))) {
    return Number(raw);
  }
  const caller = (req as any).user;
  if (caller && caller.level === '1') {
    return 0;
  }
  return getUserId(req);
}

// ============ AI模型配置 ============

// 返回支持的7个平台及其默认配置
router.get('/models/platforms', (req: Request, res: Response) => {
  const platforms = [
    { platform: 'deepseek', name: 'DeepSeek', defaultModel: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1/chat/completions' },
    { platform: 'doubao', name: '豆包', defaultModel: 'doubao-pro-32k', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions' },
    { platform: 'hunyuan', name: '腾讯混元', defaultModel: 'hunyuan-pro', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1/chat/completions' },
    { platform: 'qianwen', name: '通义千问', defaultModel: 'qwen-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
    { platform: 'wenxin', name: '文心一言', defaultModel: 'ernie-bot-pro', baseUrl: 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/completions' },
    { platform: 'kimi', name: 'Kimi', defaultModel: 'moonshot-v1-32k', baseUrl: 'https://api.moonshot.cn/v1/chat/completions' },
    { platform: 'zhipu', name: '智谱AI', defaultModel: 'glm-4', baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions' },
  ];
  res.json({ code: 200, data: platforms });
});

router.get('/models', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const configs = await getAiModelConfigs(userId);
    // 诊断日志：排查"配置丢失"和"apikey 不显示"问题
    console.log(`[GET /models] userId=${userId}, 返回配置数=${configs.length}, platforms=[${configs.map(c => `${c.platform}(uid=${c.user_id},id=${c.id},hasKey=${!!c.api_key_encrypted})`).join(', ')}]`);

    // v1.4.3：无条件解密所有 api_key_encrypted（用户要求明文显示，且为私有部署）
    // 之前 bug：c.user_id !== null 判断可能因 userId=0 等情况误判，导致不解密
    const result = configs.map(c => {
      let apiKeyPlaintext = '';
      if (c.api_key_encrypted) {
        try {
          apiKeyPlaintext = decrypt(c.api_key_encrypted);
          console.log(`[GET /models] 解密成功: platform=${c.platform} id=${c.id} keyLength=${apiKeyPlaintext.length}`);
        } catch (e: any) {
          console.error(`[GET /models] api_key 解密失败: platform=${c.platform} id=${c.id} error=${e.message} encryptedLen=${c.api_key_encrypted?.length}`);
          apiKeyPlaintext = '';
        }
      } else {
        console.warn(`[GET /models] 无 api_key_encrypted: platform=${c.platform} id=${c.id}`);
      }
      return {
        ...c,
        api_key: apiKeyPlaintext, // 明文 API-KEY
        api_key_masked: c.api_key_encrypted ? '已配置' : null,
        is_shared: c.user_id === null,
        api_key_encrypted: undefined, // 不返回加密密文
      };
    });
    res.json({ code: 200, data: result });
  } catch (err: any) {
    console.error(`[GET /models] 查询失败: userId=${getUserId(req)} error=${err.message}`);
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/models', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { platform, model_name, api_key, base_url, max_tokens, temperature, is_active, daily_quota, use_for_collect, use_for_writing, use_for_publish, use_for_aeo, use_for_pet, web_search } = req.body;
    if (!platform || !model_name || !base_url) {
      return res.status(400).json({ code: 400, message: 'platform/model_name/base_url 必填' });
    }
    const id = await createAiModelConfig({
      user_id: userId,
      platform,
      model_name,
      api_key_encrypted: api_key ? encrypt(api_key) : null,
      base_url,
      max_tokens,
      temperature,
      is_active,
      daily_quota,
      use_for_writing,
      use_for_publish,
      use_for_aeo,
      use_for_pet,
      use_for_collect,
      web_search,
    });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/models/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const data = { ...req.body };
    if (data.api_key) {
      data.api_key_encrypted = encrypt(data.api_key);
      delete data.api_key;
    }
    await updateAiModelConfig(id, data);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/models/:id', async (req: Request, res: Response) => {
  try {
    await deleteAiModelConfig(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/models/:id/test', async (req: Request, res: Response) => {
  try {
    const config = await getAiModelConfigById(Number(req.params.id));
    if (!config) return res.status(404).json({ code: 404, message: '配置不存在' });

    // 优先使用请求体中传入的 api_key（支持"先填后测"工作流，不依赖保存是否成功）
    // 其次使用数据库中已加密的 api_key
    let apiKey = '';
    const bodyApiKey = req.body?.api_key;
    if (bodyApiKey && typeof bodyApiKey === 'string' && bodyApiKey.trim()) {
      apiKey = bodyApiKey.trim();
    } else if (config.api_key_encrypted) {
      try {
        apiKey = decrypt(config.api_key_encrypted);
      } catch {
        return res.json({ code: 200, data: { success: false, message: 'API-KEY 解密失败（数据库中的密文已损坏），请重新输入并保存' } });
      }
    }

    if (!apiKey) {
      return res.json({ code: 200, data: { success: false, message: '未配置 API-KEY，请先在表单中填写' } });
    }

    // model_name 和 base_url 也支持请求体覆盖（测试当前表单值，不依赖已保存的配置）
    const modelName = req.body?.model_name?.trim() || config.model_name;
    const baseUrl = req.body?.base_url?.trim() || config.base_url;

    const result = await testModelConnection({
      baseUrl,
      apiKey,
      model: modelName,
      messages: [],
    });
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// v1.5.6：多模态 LLM 视觉识别路由（混合模式发布引擎用）
// 桌面端 publishWorker 的 aiActionExecutor 截图后调用此路由，LLM 看图返回元素坐标
// 请求体：{ screenshot: base64, intent: string, action: 'fill'|'click'|'verify', value?: string, model_config_id?: number }
// 返回：{ success, x, y, confidence, reasoning, raw_response }
router.post('/ai/vision', async (req: Request, res: Response) => {
  try {
    const { screenshot, intent, action, value, model_config_id } = req.body;
    if (!screenshot || !intent) {
      return res.status(400).json({ code: 400, message: 'screenshot, intent 必填' });
    }

    // 读取模型配置：优先指定 ID，其次用户发布专用配置（v1.8.2：从 getDefaultModelConfig 改为 getPublishModelConfig）
    // 之前用 getDefaultModelConfig 会取到写作模型，现在按 use_for_publish=true 过滤取发布专用模型
    let modelConfig: any = null;
    if (model_config_id) {
      modelConfig = await getAiModelConfigById(Number(model_config_id));
    } else {
      const userId = getUserId(req);
      modelConfig = await getPublishModelConfig(userId);
    }
    if (!modelConfig || !modelConfig.api_key_encrypted) {
      return res.status(400).json({ code: 400, message: '未配置 AI 模型或缺少 API-KEY，请先在后台配置 AI 模型' });
    }

    let apiKey = '';
    try {
      apiKey = decrypt(modelConfig.api_key_encrypted);
    } catch {
      return res.status(500).json({ code: 500, message: 'API-KEY 解密失败' });
    }

    const baseUrl = (modelConfig.base_url || '').trim().replace(/^['"`]|['"`]$/g, '');
    const modelName = modelConfig.model_name;

    // 构造 vision prompt：要求 LLM 返回严格 JSON
    const actionDesc = action === 'fill'
      ? `需要找到可输入文本的元素并填入"${value || ''}"。`
      : action === 'click'
      ? '需要找到可点击的按钮或元素并点击。'
      : '需要验证当前页面状态是否符合预期。';

    const systemPrompt = `你是一个专业的网页自动化助手。用户会给你一张网页截图和操作意图，你需要找到截图中最符合意图的元素，并返回该元素中心的归一化坐标。

归一化坐标：x 和 y 都是 0 到 1 之间的浮点数，表示元素中心相对于截图宽高的比例位置。
- 左上角是 (0, 0)
- 右下角是 (1, 1)
- 例如截图正中心是 (0.5, 0.5)

你必须只返回一个 JSON 对象，不要有任何其他文字：
{"x": 0.5, "y": 0.3, "confidence": 0.9, "reasoning": "标题输入框位于页面上方居中位置"}

如果截图中找不到符合意图的元素，返回：
{"x": -1, "y": -1, "confidence": 0, "reasoning": "截图中未找到相关元素"}`;

    const userPrompt = `操作意图：${intent}
${actionDesc}
当前页面 URL 已知（截图为当前浏览器视图）。

请分析截图，找到最符合操作意图的元素，返回其中心的归一化坐标。`;

    console.log(`[POST /ai/vision] intent="${intent}", action=${action}, model=${modelName}, screenshot_len=${screenshot.length}`);

    const result = await chatCompletion({
      baseUrl,
      apiKey,
      model: modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPrompt },
            { type: 'image_url', image_url: { url: screenshot.startsWith('data:') ? screenshot : `data:image/png;base64,${screenshot}`, detail: 'high' } },
          ],
        },
      ],
      temperature: 0.1,
      maxTokens: 500,
      timeout: 60000,
    });

    // 解析 LLM 返回的 JSON
    let parsed: any = null;
    try {
      // 尝试从返回内容中提取 JSON
      const content = result.content || '';
      const jsonMatch = content.match(/\{[^{}]*\}/);
      if (jsonMatch) {
        parsed = JSON.parse(jsonMatch[0]);
      }
    } catch {}

    if (!parsed || typeof parsed.x !== 'number' || typeof parsed.y !== 'number') {
      console.warn(`[POST /ai/vision] LLM 响应解析失败，原始内容: ${(result.content || '').slice(0, 300)}`);
      return res.json({
        code: 200,
        data: { success: false, reason: 'LLM 响应解析失败', raw_response: result.content },
      });
    }

    res.json({
      code: 200,
      data: {
        success: parsed.x >= 0 && parsed.y >= 0,
        x: parsed.x,
        y: parsed.y,
        confidence: parsed.confidence ?? 0.5,
        reasoning: parsed.reasoning || '',
        usage: result.usage,
      },
    });
  } catch (err: any) {
    console.error('[POST /ai/vision] 错误:', err.message);
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 写作指令 ============

// v3.17.x：标题结构引擎 + 文章风格引擎 字典（供桌面端指令编辑页「内容风格联动高亮展示」）
//   - title: 九种内容风格 → 标题结构模板 + 示例
//   - body:  九种内容风格 → 正文骨架/写作手法/取舍
//   前端按内容风格勾选逐项展示，取消勾选即移除对应块。
router.get('/instruction-style-engines', (req: Request, res: Response) => {
  res.json({ code: 200, data: getStyleEngines() });
});

router.get('/instructions/categories', (req: Request, res: Response) => {
  const categories = [
    { key: '认知层', name: '认知层', description: '用户刚意识到问题存在，搜索泛词了解基础概念' },
    { key: '了解层', name: '了解层', description: '用户开始主动了解解决方案，搜索对比类词' },
    { key: '评估层', name: '评估层', description: '用户评估不同方案，搜索评测/口碑类词' },
    { key: '决策层', name: '决策层', description: '用户即将决策，搜索"哪家好/推荐"类词' },
    { key: '信任层', name: '信任层', description: '用户已转化，搜索品牌词/案例验证信任' },
  ];
  res.json({ code: 200, data: categories });
});

router.get('/instructions', async (req: Request, res: Response) => {
  try {
    const category = req.query.category as string | undefined;
    // active=1 时只返回启用的指令（用于文章写作/自动写作的指令选用）；
    // 默认返回全部（含停用），供指令库管理页切换启用/停用
    const includeInactive = !(req.query.active === '1');
    // v2.2.12：修复 ?all=1 越权漏洞——必须管理员才能查看所有客户的指令
    // 原 bug：任何登录用户传 ?all=1 即可拉到所有客户的指令库
    if (req.query.all === '1' && (req as any).user?.level === '1') {
      const list = await getAllWritingInstructions(category, { includeInactive });
      res.json({ code: 200, data: list });
      return;
    }
    const customerId = getCustomerId(req);
    const list = await getWritingInstructions(customerId, category, { includeInactive });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/instructions', async (req: Request, res: Response) => {
  try {
    // v3.17.x：customer_id 显式传 0（全部客户视图）时保留 0，不再回退成管理员 userId——
    //   原逻辑 `req.body.customer_id ? ... : getUserId(req)` 把 0 当 falsy，
    //   导致「全部客户」视图新建的指令绑到管理员账号，列表筛选（user_id=0 或 NULL）看不到、删不掉。
    const customerId = req.body.customer_id !== undefined && req.body.customer_id !== null
      ? Number(req.body.customer_id)
      : getUserId(req);
    const { name, category, article_prompt, title_prompt, system_prompt, user_prompt_template, target_word_count, include_faq, include_comparison_table, content_types, random_mode } = req.body;
    // 新字段优先；兼容旧字段 system_prompt/user_prompt_template
    const finalArticlePrompt = article_prompt ?? system_prompt ?? '';
    const finalTitlePrompt = title_prompt ?? user_prompt_template ?? '';
    if (!name || !finalArticlePrompt) {
      return res.status(400).json({ code: 400, message: 'name/article_prompt 必填' });
    }
    const id = await createWritingInstruction({
      user_id: customerId, name, category,
      article_prompt: finalArticlePrompt,
      title_prompt: finalTitlePrompt,
      target_word_count, include_faq, include_comparison_table,
      content_types: Array.isArray(content_types) ? content_types : [],
      random_mode: !!random_mode,
    });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/instructions/:id', async (req: Request, res: Response) => {
  try {
    await updateWritingInstruction(Number(req.params.id), req.body);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/instructions/:id', async (req: Request, res: Response) => {
  try {
    await deleteWritingInstruction(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 品牌词（brand，v3.x 品牌词层级管理）============
// 品牌词是关键词管理顶层实体，下辖核心关键词/蒸馏关键词/品牌关键词
router.get('/brands', async (req: Request, res: Response) => {
  try {
    // 兼容两种传参：桌面端用 customer_id，web 数据监控/巡检用 userId
    const userId = req.query.customer_id
      ? String(Number(req.query.customer_id))
      : (req.query.userId ? String(Number(req.query.userId)) : String(getUserId(req)));
    const list = await getBrandsByUserId(userId);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/brands', async (req: Request, res: Response) => {
  try {
    const userId = req.body.customer_id
      ? String(Number(req.body.customer_id))
      : String(getUserId(req));
    const { name } = req.body;
    if (!name) return res.status(400).json({ code: 400, message: 'name 必填' });
    const id = await insertBrand(userId, name);
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/brands/:id', async (req: Request, res: Response) => {
  try {
    const { name, is_active } = req.body;
    await updateBrand(Number(req.params.id), name, is_active);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/brands/:id', async (req: Request, res: Response) => {
  try {
    await deleteBrand(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 自动化写作任务（auto_writing_task，v3.13）============
// 自动写作配置从「每客户单一配置」重构为「多条自动写作任务」。
// 每条任务选择品牌词，独立的指令/知识库/关键词/平台/每日配额/启停状态。
router.get('/auto-writing-tasks', async (req: Request, res: Response) => {
  try {
    const userId = req.query.customer_id
      ? String(Number(req.query.customer_id))
      : String(getUserId(req));
    const list = await getAutoWritingTasks(userId);
    // v3.13.2：附带自动写作触发链路诊断，前端据此提示"为什么没在自动创建"
    //   链路：凌晨0点 cron → real_collect_task(active) → 日报 → 自动写作任务(daily_quota>0 且启用)
    //   任一环节断裂都会静默跳过，此前仅写服务端日志，用户无感知
    const userIdNum = Number(userId);
    let diagnostics: any = null;
    if (userIdNum) {
      const [collectRes, modelRes, knowledgeRes, quotaRes, lastTaskRes] = await Promise.all([
        query(`SELECT 1 FROM real_collect_task WHERE user_id = $1 AND status = 'active' LIMIT 1`, [userId]).catch(() => ({ rows: [] })),
        query(
          `SELECT 1 FROM ai_model_config
           WHERE ((user_id = $1 AND is_active = true) OR user_id IS NULL)
             AND use_for_writing = true AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
           LIMIT 1`,
          [userIdNum]
        ).catch(() => ({ rows: [] })),
        query(`SELECT COUNT(*)::int AS cnt FROM enterprise_knowledge WHERE user_id = $1`, [userIdNum]).catch(() => ({ rows: [{ cnt: 0 }] })),
        query(`SELECT COALESCE(daily_article_quota, 0) AS daily, COALESCE(article_quota, 0) AS legacy FROM cloud_api_config WHERE user_id = $1`, [userIdNum]).catch(() => ({ rows: [] })),
        query(`SELECT MAX(create_time) AS last_at, COUNT(*)::int AS cnt FROM ai_writing_task WHERE user_id = $1 AND auto_generated = true`, [userIdNum]).catch(() => ({ rows: [{ last_at: null, cnt: 0 }] })),
      ]);
      const activeTasks = (list || []).filter((t: any) => t.is_active !== false && Number(t.daily_quota) > 0);
      const collectActive = collectRes.rows.length > 0;
      const modelOk = modelRes.rows.length > 0;
      const knowledgeOk = (knowledgeRes.rows[0]?.cnt || 0) > 0;
      const legacyQuota = Number(quotaRes.rows[0]?.daily) > 0 || Number(quotaRes.rows[0]?.legacy) > 0;
      const hasActiveTask = activeTasks.length > 0;
      const reasons: string[] = [];
      if (!collectActive) reasons.push('无进行中的查询任务（real_collect_task 非 active），日报链路中断');
      if (!hasActiveTask && !legacyQuota) reasons.push('未配置启用的自动写作任务（每日配额>0），旧配额也为 0');
      if (!modelOk) reasons.push('无「用于写作」的生文模型（需启用且已配置 API-KEY）');
      if (!knowledgeOk) reasons.push('无企业知识库');
      diagnostics = {
        triggerable: reasons.length === 0,
        reasons,
        collect_task_active: collectActive,
        active_task_count: activeTasks.length,
        active_daily_quota: activeTasks.reduce((s: number, t: any) => s + (Number(t.daily_quota) || 0), 0),
        legacy_quota: legacyQuota,
        writing_model_ok: modelOk,
        knowledge_count: knowledgeRes.rows[0]?.cnt || 0,
        last_auto_task_at: lastTaskRes.rows[0]?.last_at || null,
        auto_task_total: lastTaskRes.rows[0]?.cnt || 0,
      };
    }
    res.json({ code: 200, data: list, diagnostics });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

router.get('/auto-writing-tasks/:id', async (req: Request, res: Response) => {
  try {
    const task = await getAutoWritingTaskById(Number(req.params.id));
    if (!task) return res.status(404).json({ code: 404, message: '任务不存在' });
    res.json({ code: 200, data: task });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

router.post('/auto-writing-tasks', async (req: Request, res: Response) => {
  try {
    const customerId = req.body.customer_id ? Number(req.body.customer_id) : Number(getUserId(req));
    const data = { ...req.body, user_id: customerId };
    const id = await insertAutoWritingTask(data);
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

router.put('/auto-writing-tasks/:id', async (req: Request, res: Response) => {
  try {
    await updateAutoWritingTask(Number(req.params.id), req.body);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

router.delete('/auto-writing-tasks/:id', async (req: Request, res: Response) => {
  try {
    await deleteAutoWritingTask(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

router.put('/auto-writing-tasks/:id/toggle', async (req: Request, res: Response) => {
  try {
    await toggleAutoWritingTask(Number(req.params.id), req.body.is_active === true);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: (err as Error).message });
  }
});

// 获取某品牌词下的蒸馏关键词（zlgjc）
router.get('/brands/:id/zlgjc', async (req: Request, res: Response) => {
  try {
    const list = await getZlgjcByBrand(Number(req.params.id));
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 企业知识库 ============

router.get('/knowledge', async (req: Request, res: Response) => {
  try {
    // v2.2.12：修复 ?all=1 越权漏洞——必须管理员才能查看所有客户的知识库
    if (req.query.all === '1' && (req as any).user?.level === '1') {
      const list = await getAllEnterpriseKnowledges();
      res.json({ code: 200, data: list });
      return;
    }
    const customerId = getCustomerId(req);
    const list = await getEnterpriseKnowledges(customerId);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/knowledge', async (req: Request, res: Response) => {
  try {
    const customerId = req.body.customer_id
      ? Number(req.body.customer_id)
      : getUserId(req);
    const id = await createEnterpriseKnowledge({ ...req.body, user_id: customerId });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/knowledge/:id', async (req: Request, res: Response) => {
  try {
    await updateEnterpriseKnowledge(Number(req.params.id), req.body);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/knowledge/:id', async (req: Request, res: Response) => {
  try {
    await deleteEnterpriseKnowledge(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 从企业知识库文本字段中抽取实体三元组
 * 调用 AI 模型分析 intro_text / cases_text / products_services 等文本，
 * 返回 Triple[] 数组（不自动写入数据库，由前端追加到编辑器，用户确认后再保存）
 */
router.post('/knowledge/:id/extract-triples', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const triples = await extractTriplesFromKnowledge(Number(req.params.id), userId);
    res.json({ code: 200, data: triples });
  } catch (err: any) {
    console.error('[POST /knowledge/:id/extract-triples] 抽取失败:', err.message);
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 一键整理本地同行 / 本地区域机构清单
 * 用户从外部 AI 平台复制回答文本，调用本系统 AI 模型整理成结构化清单，
 * 回填到输入框，用户确认后再保存（不自动写入数据库）
 */
router.post('/knowledge/organize-local-competitors', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { raw_text, city, industry } = req.body || {};
    if (!raw_text || !String(raw_text).trim()) {
      return res.status(400).json({ code: 400, message: '请先粘贴需要整理的文本' });
    }
    const organized = await organizeLocalCompetitors(String(raw_text), userId, city, industry);
    res.json({ code: 200, data: organized });
  } catch (err: any) {
    console.error('[POST /knowledge/organize-local-competitors] 整理失败:', err.message);
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 智能体角色同步（agent_profile） ============
// 桌面端 AGENT 人事部保存角色时同步到云端，供内容中枢写作任务复用

/**
 * 同步单个智能体角色到云端（upsert）
 * 桌面端保存角色后调用此接口，把 systemPrompt + 启用的技能内容同步过来
 */
router.post('/agent-profiles/sync', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { role_id, name, description, department_id, department_name, system_prompt, skills_content, skills_count, provider, model_name, is_active } = req.body;
    if (!role_id || !name) {
      return res.status(400).json({ code: 400, message: 'role_id/name 必填' });
    }
    const id = await upsertAgentProfile({
      user_id: userId, role_id, name, description, department_id, department_name,
      system_prompt, skills_content, skills_count, provider, model_name, is_active,
    });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取当前用户的智能体角色列表（列表展示，不含 skills_content 大字段） */
router.get('/agent-profiles', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const list = await getAgentProfiles(userId);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取单个智能体角色详情（含完整 system_prompt + skills_content） */
router.get('/agent-profiles/:id', async (req: Request, res: Response) => {
  try {
    const profile = await getAgentProfileById(Number(req.params.id));
    if (!profile) return res.status(404).json({ code: 404, message: '角色不存在' });
    res.json({ code: 200, data: profile });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 删除智能体角色同步记录 */
router.delete('/agent-profiles/:id', async (req: Request, res: Response) => {
  try {
    await deleteAgentProfile(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 代理池管理（Phase 2：借鉴 BrowserAct 代理系统设计） ============

/** 创建代理 */
router.post('/proxies', async (req: Request, res: Response) => {
  try {
    const userId = String(getUserId(req));
    const { name, provider, proxy_type, region, endpoint, username, password, is_active, remark } = req.body;
    if (!name || !endpoint) {
      res.status(400).json({ code: 400, message: 'name 和 endpoint 必填' });
      return;
    }
    // 密码加密存储（复用 ai_model_config 的加密逻辑）
    const encryptedPassword = password ? encrypt(password) : '';
    const id = await createProxy({
      user_id: userId, name, provider, proxy_type, region, endpoint,
      username, password: encryptedPassword, is_active, remark,
    });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取代理列表 */
router.get('/proxies', async (req: Request, res: Response) => {
  try {
    const userId = String(getUserId(req));
    const list = await getProxies(userId);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取单个代理详情 */
router.get('/proxies/:id', async (req: Request, res: Response) => {
  try {
    const proxy = await getProxyById(Number(req.params.id));
    if (!proxy) {
      res.status(404).json({ code: 404, message: '代理不存在' });
      return;
    }
    // 解密密码返回给调用方（Worker 调用时需要明文）
    if (proxy.password) {
      try { proxy.password = decrypt(proxy.password); } catch {}
    }
    res.json({ code: 200, data: proxy });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 更新代理 */
router.put('/proxies/:id', async (req: Request, res: Response) => {
  try {
    const { name, provider, proxy_type, region, endpoint, username, password, is_active, remark } = req.body;
    const updateData: any = { name, provider, proxy_type, region, endpoint, username, is_active, remark };
    // 密码非空时才更新（避免空值覆盖）
    if (password) {
      updateData.password = encrypt(password);
    }
    await updateProxy(Number(req.params.id), updateData);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 删除代理 */
router.delete('/proxies/:id', async (req: Request, res: Response) => {
  try {
    await deleteProxy(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 代理健康检查（简单 TCP 连通性测试） */
router.post('/proxies/:id/check', async (req: Request, res: Response) => {
  try {
    const proxy = await getProxyById(Number(req.params.id));
    if (!proxy) {
      res.status(404).json({ code: 404, message: '代理不存在' });
      return;
    }
    // 解密密码
    let password = proxy.password;
    try { if (password) password = decrypt(password); } catch {}

    const startTime = Date.now();
    const ok = await testProxyConnectivity(proxy.endpoint, proxy.username, password);
    const latency = Date.now() - startTime;

    await updateProxyHealthCheck(proxy.id, ok, latency);
    res.json({ code: 200, data: { ok, latency_ms: latency } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 简单代理连通性测试：通过代理访问 httpbin.org/ip
 */
async function testProxyConnectivity(endpoint: string, username: string, password: string): Promise<boolean> {
  try {
    const net = await import('net');
    const url = new URL(`http://${endpoint}`);
    const host = url.hostname;
    const port = parseInt(url.port || '80', 10);

    return new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(5000);
      socket.on('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.on('timeout', () => {
        socket.destroy();
        resolve(false);
      });
      socket.on('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.connect(port, host);
    });
  } catch {
    return false;
  }
}

// ============ AI写作任务 ============

router.get('/writing-tasks', async (req: Request, res: Response) => {
  try {
    // v2.1.2：管理员未指定 customer_id 时不按 user_id 过滤（查看全部客户的任务）
    // 客户自身调用时仍按自己的 user_id 过滤
    let userId = getCustomerId(req);
    const caller = (req as any).user;
    if (caller && caller.level === '1' && !req.query.customer_id) {
      userId = 0; // 0 = 不按 user_id 过滤
    }
    const page = Number(req.query.page) || 1;
    const pageSize = Number(req.query.pageSize) || 20;
    // v2.0.9：auto_generated 过滤（true=仅自动, false=仅手动, 不传=全部）
    let autoGenerated: boolean | undefined;
    if (req.query.auto_generated === 'true' || req.query.auto_generated === '1') {
      autoGenerated = true;
    } else if (req.query.auto_generated === 'false' || req.query.auto_generated === '0') {
      autoGenerated = false;
    }
    const result = await getWritingTasks(userId, page, pageSize, autoGenerated, 'geo');
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/writing-tasks/:id', async (req: Request, res: Response) => {
  try {
    const task = await getWritingTaskById(Number(req.params.id));
    if (!task) return res.status(404).json({ code: 404, message: '任务不存在' });
    res.json({ code: 200, data: task });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/writing-tasks', async (req: Request, res: Response) => {
  try {
    const callerUserId = getUserId(req);
    const { task_name, keyword_ids, keywords, instruction_id, knowledge_id, model_config_id, generation_mode, agent_profile_id, article_count,
            cover_image_mode, cover_image_id, illustration_count,
            target_platforms, auto_generated, user_id, apply_aeo_suggestions,
            focus_cities, focus_keyword_weights,
            enable_compliance_review, compliance_industry: complianceIndustryInput } = req.body;
    // v3.12：行业维度合规选用（用 let 声明，auto_generated=true 时可从 AEO 配置回填）
    let compliance_industry = complianceIndustryInput;
    // v3.10.5：compliance_rule_ids 用 let 声明，auto_generated=true 时可从 AEO 配置补全
    let compliance_rule_ids = req.body.compliance_rule_ids;
    // v2.0.9：管理员可通过 user_id 字段为客户创建任务（飞轮守护进程场景）
    // 非管理员调用时强制使用自己的 userId，防止越权
    let userId = callerUserId;
    if (user_id != null) {
      const requested = Number(user_id);
      if (!Number.isNaN(requested) && requested > 0) {
        const caller = (req as any).user;
        if (caller && caller.level === '1') {
          userId = requested;
        }
      }
    }

    // 关键词来源优先级：
    //   1. keyword_ids（显式传入，向后兼容）
    //   2. keywords（字符串数组，前端手动输入，需转换为 keyword_ids）
    //   3. 都没有 → 关键词库可为空（v1.4+：文章内容由指令+知识库+专家决定，关键词仅作主题参考）
    let finalKeywordIds: number[] = [];
    if (Array.isArray(keyword_ids) && keyword_ids.length > 0) {
      finalKeywordIds = keyword_ids;
    } else if (Array.isArray(keywords) && keywords.length > 0) {
      // 按关键词文本查 ID（兼容前端无 ID 场景）
      const { getKeywordIdsByValues } = await import('../repository');
      finalKeywordIds = await getKeywordIdsByValues(userId, keywords);
    }

    // v2.2.19：auto_generated=true 且 keyword_ids 为空时，从 AEO 配置 focus_keywords 或客户全量关键词补全
    //   背景：flywheelDaemon 传的 keywords 是 AEO 报告 competitor_analysis 前 20 字符（伪关键词），
    //   getKeywordIdsByValues 在关键词库查不到，导致 finalKeywordIds=[] → AI 完全没有主题方向。
    //   修复：与 analyzer.ts 行为一致，从 focus_keywords 或客户全量关键词补全。
    if (auto_generated === true && finalKeywordIds.length === 0) {
      try {
        const aeoConfig = await getAeoQuotaConfig(userId);
        const focusKeywords: string[] = Array.isArray(aeoConfig?.focus_keywords)
          ? aeoConfig.focus_keywords.filter((k: any) => typeof k === 'string' && k.trim())
          : [];
        if (focusKeywords.length > 0) {
          const { getKeywordIdsByValues, getCustomerKeywordIds } = await import('../repository');
          finalKeywordIds = await getKeywordIdsByValues(userId, focusKeywords);
          console.log(`[WritingTask] auto_generated=true：从 AEO focus_keywords 补全 ${finalKeywordIds.length}/${focusKeywords.length} 个关键词 ID`);
        }
        if (finalKeywordIds.length === 0) {
          // 回退到客户全量关键词（蒸馏 + 品牌）
          const { getCustomerKeywordIds } = await import('../repository');
          const customerKeywords = await getCustomerKeywordIds(userId);
          if (customerKeywords.ids.length > 0) {
            finalKeywordIds = customerKeywords.ids;
            console.log(`[WritingTask] auto_generated=true：focus_keywords 未匹配，回退到客户全量关键词 ${finalKeywordIds.length} 个（蒸馏 ${customerKeywords.distilledCount} + 品牌 ${customerKeywords.brandCount}）`);
          } else {
            console.warn(`[WritingTask] auto_generated=true：客户 ${userId} 全量关键词也为空，L4 主题参考层将为空`);
          }
        }
      } catch (e: any) {
        console.warn(`[WritingTask] auto_generated=true 关键词补全失败:`, e.message);
      }
    }

    // v1.4+：关键词库不再强制非空，文章内容由 指令+知识库+专家 决定
    // 兼容旧逻辑：未传 article_count 且有关键词时，回退到关键词数量
    // v2.2.18：auto_generated=true 时从 AEO 配置自动补全缺失字段
    //   背景：flywheelDaemon 创建任务时只传 instruction_id/knowledge_id/target_platforms，
    //   缺失 article_count/agent_profile_id/cover_image_mode/illustration_count/generation_mode，
    //   导致"配 10 篇只写 7 篇"、"配封面+插图却一张图都没有"、"内容没用专家"等问题。
    //   修复：auto_generated=true 时从 cloud_api_config 表的 AEO 配置字段补全（用户已配的优先）。
    let finalInstructionId = instruction_id;
    let finalKnowledgeId = knowledge_id;
    let finalAgentProfileId = agent_profile_id;
    let finalCoverImageMode = cover_image_mode;
    let finalIllustrationCount = illustration_count;
    let finalGenerationMode = generation_mode;
    let finalArticleCount = article_count;
    let finalTargetPlatforms: string[] = [];

    if (auto_generated === true) {
      try {
        const aeoConfig = await getAeoQuotaConfig(userId);
        if (aeoConfig) {
          // v2.2.18：AEO 配置优先（用户显式配置的意图最明确），调用方传入的值作为兜底
          //   背景：flywheelDaemon 取 instructions[0].id 作为指令，但用户可能在另一条指令上
          //   配置了 content_types（写作类型）等字段。若 AEO 配置了 auto_instruction_id，
          //   说明用户明确指定了用哪条指令，应优先使用。
          if (aeoConfig.auto_instruction_id) {
            finalInstructionId = Number(aeoConfig.auto_instruction_id);
          }
          if (aeoConfig.auto_knowledge_id) {
            finalKnowledgeId = Number(aeoConfig.auto_knowledge_id);
          }
          if (aeoConfig.auto_agent_profile_id) {
            finalAgentProfileId = Number(aeoConfig.auto_agent_profile_id);
          }
          if (aeoConfig.auto_cover_image_mode) {
            // v2.2.21：'auto' 在 articleGenerator 虽已兼容，但为了避免歧义统一规范化为 'random'
            //   原 bug：AEO 配置 Tab 早期默认值是 'auto'，数据库里可能存了 'auto'，
            //   前端虽然会读取时映射为 'random' 显示，但用户没点保存就不会回写数据库，
            //   导致 flywheelDaemon 创建任务时拿到的还是 'auto'。
            //   修复：POST 路由读取时直接规范化，确保 task.cover_image_mode 始终是 'none'/'random'/'fixed'。
            const mode = String(aeoConfig.auto_cover_image_mode).toLowerCase();
            finalCoverImageMode = (mode === 'auto' || mode === 'random') ? 'random' : (mode === 'fixed' ? 'fixed' : 'none');
          }
          if (aeoConfig.auto_illustration_count != null) {
            // -1 表示按图库自动决定，传给 articleGenerator 由它兜底
            finalIllustrationCount = Number(aeoConfig.auto_illustration_count);
          }
          if (aeoConfig.auto_generation_mode) {
            finalGenerationMode = aeoConfig.auto_generation_mode;
          }
          if (aeoConfig.article_quota) {
            finalArticleCount = Number(aeoConfig.article_quota);
          }
          // target_platforms：AEO 配置优先（auto_target_platforms），调用方传入的兜底
          const cfgPlatforms = Array.isArray(aeoConfig.auto_target_platforms)
            ? aeoConfig.auto_target_platforms
            : (typeof aeoConfig.auto_target_platforms === 'string'
                ? (() => { try { return JSON.parse(aeoConfig.auto_target_platforms); } catch { return []; } })()
                : []);
          if (Array.isArray(cfgPlatforms) && cfgPlatforms.length > 0) {
            finalTargetPlatforms = cfgPlatforms.filter((p: any) => typeof p === 'string' && p.trim());
            console.log(`[WritingTask] auto_generated=true：从 AEO 配置取 target_platforms=${finalTargetPlatforms.join(',')}`);
          }
          // v3.10.5：auto_generated=true 时，若调用方未传 compliance_rule_ids，则从 AEO 配置补全
          if (compliance_rule_ids === undefined && Array.isArray(aeoConfig.compliance_rule_ids)) {
            compliance_rule_ids = aeoConfig.compliance_rule_ids.filter((id: any) => typeof id === 'number' && id > 0);
            console.log(`[WritingTask] auto_generated=true：从 AEO 配置取 compliance_rule_ids=${JSON.stringify(compliance_rule_ids)}`);
          }
          // v3.12：auto_generated=true 时，若调用方未传 compliance_industry，则从 AEO 配置补全
          if ((compliance_industry === undefined || compliance_industry === '') && aeoConfig.compliance_industry) {
            compliance_industry = aeoConfig.compliance_industry;
            console.log(`[WritingTask] auto_generated=true：从 AEO 配置取 compliance_industry=${compliance_industry}`);
          }
          console.log(`[WritingTask] auto_generated=true：AEO 配置覆盖结果 instructionId=${finalInstructionId}, knowledgeId=${finalKnowledgeId}, agentProfileId=${finalAgentProfileId}, coverMode=${finalCoverImageMode}, illuCount=${finalIllustrationCount}, genMode=${finalGenerationMode}, articleCount=${finalArticleCount}`);
        }
      } catch (e: any) {
        console.warn(`[WritingTask] auto_generated=true 查询 AEO 配置失败（按原逻辑降级）:`, e.message);
      }
    }

    // 处理 target_platforms
    // v2.2.18：auto_generated=true 时 AEO 配置已优先填充 finalTargetPlatforms；
    //   仅当 finalTargetPlatforms 仍为空时，才使用调用方传入的 target_platforms 兜底
    if (finalTargetPlatforms.length === 0 && Array.isArray(target_platforms) && target_platforms.length > 0) {
      finalTargetPlatforms = Array.from(new Set(target_platforms.filter((p: any) => typeof p === 'string' && p.trim())));
      if (finalTargetPlatforms.length === 0) {
        return res.status(400).json({ code: 400, message: 'target_platforms 不能为空数组（如不需平台专属写作，请省略该字段）' });
      }
    }

    const articleCount = Math.max(1, Math.min(100, Number(finalArticleCount) || (finalKeywordIds.length > 0 ? finalKeywordIds.length : 1)));

    // v2.2.18 修复：totalCount 计算分两种语义
    //   - auto_generated=true（飞轮/AEO 自动创建）：articleCount 是"每周期总篇数"（来自 AEO 配置 article_quota），
    //     totalCount = articleCount，由 articleGenerator 按 i % platformCount 轮询覆盖各平台
    //   - 手动创建（auto_generated=false）：articleCount 是"每平台篇数"（前端 UI 注释明确），
    //     totalCount = articleCount × platforms.length（保留 v1.8.0 原行为，向后兼容）
    //   原 bug：自动创建时也用了 articleCount × platforms.length，导致 quota=10 + 12 平台 → 120 篇
    const totalCount = auto_generated === true
      ? articleCount
      : (finalTargetPlatforms.length > 0 ? articleCount * finalTargetPlatforms.length : articleCount);

    if (!finalInstructionId || !finalKnowledgeId) {
      return res.status(400).json({ code: 400, message: 'instruction_id/knowledge_id 必填（auto_generated=true 时也可在 AEO 配置中设置）' });
    }

    // v2.2.2：手动写作支持注入 AEO 写作建议（与自动写作一致的数据源）
    // 前端传 apply_aeo_suggestions=true 时，查询该客户最近一份含写作建议的周期报告
    // 将原始 writing_suggestions 数组（含 topic/direction/keywords/platforms/priority/reason 字段）
    // 打包成 aeo_context JSON 写入 ai_writing_task.aeo_context 字段
    // articleGenerator 的 buildLayer7AeoSuggestions 会解析该字段注入到 system message L7 层
    // v2.2.19：auto_generated=true 时也自动注入 AEO 建议（flywheelDaemon 没传该字段，需兜底）
    //   原 bug：flywheelDaemon 创建任务时没传 apply_aeo_suggestions，导致 L7 AEO 建议层不注入，
    //   AI 看不到 AEO 报告的写作建议（主题/方向/推荐平台），内容方向与 AEO 策略脱节。
    let aeoContext: string | null = null;
    const shouldApplyAeo = apply_aeo_suggestions === true || auto_generated === true;
    if (shouldApplyAeo) {
      try {
        const latestReport = await getLatestPeriodReportSuggestions(userId);
        if (latestReport && latestReport.suggestions.length > 0) {
          aeoContext = JSON.stringify({
            period_report_id: latestReport.period_report_id,
            period_type: latestReport.period_type,
            period_end: latestReport.period_end,
            suggestions: latestReport.suggestions,
            source: auto_generated === true ? 'auto_apply' : 'manual_apply',
            generated_at: new Date().toISOString(),
          });
          console.log(`[WritingTask] ${auto_generated === true ? '自动' : '手动'}写作任务注入 AEO 建议: userId=${userId}, periodReportId=${latestReport.period_report_id}, suggestions=${latestReport.suggestions.length}条`);
        } else {
          console.warn(`[WritingTask] 用户 ${userId} 无可用 AEO 写作建议，aeo_context 为空`);
        }
      } catch (e: any) {
        console.warn(`[WritingTask] 查询 AEO 写作建议失败（不影响任务创建）:`, e.message);
      }
    }

    // v1.5+：图库配置
    // cover_image_mode: 'none' 不用图库 / 'random' 随机选 / 'fixed' 指定一张
    // cover_image_id: 指定封面图 ID（cover_image_mode=fixed 时使用）
    // illustration_count: 插图数量（0=不插图，从插画图库随机取 N 张由 AI 决定插入位置）
    // v2.2.18：使用 final* 变量（auto_generated=true 时从 AEO 配置补全后的值）
    //   -1 表示"按图库自动决定"，传给 articleGenerator 由它兜底（与 analyzer.ts 行为一致）
    const finalIllustrationCountNum = finalIllustrationCount != null
      ? Math.max(-1, Math.min(20, Number(finalIllustrationCount)))
      : 0;
    const taskId = await createWritingTask({
      user_id: userId, task_name, keyword_ids: finalKeywordIds,
      instruction_id: finalInstructionId,
      knowledge_id: finalKnowledgeId,
      model_config_id: model_config_id || null,
      generation_mode: finalGenerationMode || 'expert',
      agent_profile_id: finalAgentProfileId || null,
      total_count: totalCount,
      cover_image_mode: (finalCoverImageMode || 'none') as 'none' | 'random' | 'fixed' | 'auto',
      cover_image_id: cover_image_id || null,
      illustration_count: finalIllustrationCountNum,
      target_platforms: finalTargetPlatforms,
      auto_generated: auto_generated === true,
      aeo_context: aeoContext,
      // v3.17.x：手动写作任务透传重点覆盖城市 + 主词权重，供文章生成选题阶段消费
      focus_cities: Array.isArray(focus_cities) ? focus_cities : undefined,
      focus_keyword_weights: focus_keyword_weights && typeof focus_keyword_weights === 'object' ? focus_keyword_weights : undefined,
    });
    // v3.10：保存合规审查开关
    if (enable_compliance_review !== undefined) {
      await query(`UPDATE ai_writing_task SET enable_compliance_review = $1 WHERE id = $2`, [!!enable_compliance_review, taskId]);
    }
    // v3.10.5：保存选中的合规规则 ID 列表
    if (compliance_rule_ids !== undefined) {
      const ids = Array.isArray(compliance_rule_ids) ? JSON.stringify(compliance_rule_ids.filter((id: any) => typeof id === 'number' && id > 0)) : null;
      await query(`UPDATE ai_writing_task SET compliance_rule_ids = $1 WHERE id = $2`, [ids, taskId]);
    }
    // v3.12：保存行业维度合规字段（按行业整组选用，对全平台生效）
    if (compliance_industry !== undefined) {
      await query(`UPDATE ai_writing_task SET compliance_industry = $1 WHERE id = $2`, [String(compliance_industry || ''), taskId]);
    }
    // 异步执行任务（不阻塞响应）
    executeWritingTask(taskId, userId).catch(err => {
      console.error(`Writing task ${taskId} failed:`, err);
    });
    // v2.4.0：推送写作任务创建事件
    wsBroadcast('writing_task_changed', {
      taskId,
      userId,
      action: 'created',
    }, userId);
    res.json({ code: 200, data: { id: taskId } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/writing-tasks/:id', async (req: Request, res: Response) => {
  try {
    const taskId = Number(req.params.id);
    // v2.4.0：删除前查 userId，用于推送广播
    const task = await getWritingTaskById(taskId);
    await deleteWritingTask(taskId);
    if (task?.user_id) {
      wsBroadcast('writing_task_changed', {
        taskId,
        userId: task.user_id,
        action: 'deleted',
      }, task.user_id);
      // v2.5.26：删除写作任务会级联删除 publish_record / publish_task / article
      //   原 bug：只广播 writing_task_changed，前端"内容发布"卡片监听的是 publish_task_changed，
      //     收不到更新事件，所以删除任务后发布卡片仍显示原 20 篇文章
      //   修复：同步广播 publish_task_changed，让前端发布卡片立即刷新
      wsBroadcast('publish_task_changed', {
        taskId,
        userId: task.user_id,
        action: 'deleted',
      }, task.user_id);
    }
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// v1.8.2：重试写作任务中失败的文章
// 之前 bug：前端调用此路由但后端从未实现，导致 404
// 实现：重置任务状态为 pending，total_count 调整为原 failed_count（只重新生成失败的篇数），
//       然后异步执行 executeWritingTask
router.post('/writing-tasks/:id/retry-failed', async (req: Request, res: Response) => {
  try {
    const taskId = Number(req.params.id);
    const resetTask = await resetWritingTaskForRetry(taskId);
    if (!resetTask) {
      return res.status(404).json({ code: 404, message: '任务不存在' });
    }
    // v2.2.18 修复：使用任务原属客户的 user_id（同 /execute 路由修复）
    const userId = Number(resetTask.user_id);
    // 异步执行任务（不阻塞响应）
    executeWritingTask(taskId, userId).catch(err => {
      console.error(`Retry writing task ${taskId} failed:`, err);
    });
    res.json({ code: 200, message: `已提交重试请求，将重新生成 ${resetTask.total_count} 篇文章` });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// v2.1.4: 重新执行写作任务（调试用，支持飞轮流程反复重试）
// 与 retry-failed 不同：此接口会重置所有文章（包括已成功的），从头开始生成
router.post('/writing-tasks/:id/execute', async (req: Request, res: Response) => {
  try {
    const taskId = Number(req.params.id);
    // 查询任务是否存在
    const task = await getWritingTaskById(taskId);
    if (!task) {
      return res.status(404).json({ code: 404, message: '任务不存在' });
    }
    // v2.2.18 修复：使用任务原属客户的 user_id，而不是当前登录管理员 ID
    // 原 bug：管理员点「立即执行写作」时，getUserId(req) 返回管理员 ID（如 1），
    //   生成的 article.user_id=管理员ID，但文章管理弹窗按 customer_id=客户ID 过滤，
    //   导致「任务显示成功 30 篇但文章管理看不到」
    const userId = Number(task.user_id);
    // 删除该任务下所有旧文章（包括成功和失败的），从头开始
    // v2.2.18：修复外键约束导致的 500 错误
    // 原 bug：publish_task.article_id 和 publish_record.task_id 没有 ON DELETE CASCADE，
    //   一旦文章发过（有 publish_task 记录），DELETE FROM article 会被外键阻止
    // 修复：按依赖顺序先删 publish_record（通过 task_id JOIN publish_task）→ publish_task → article
    await query(
      `DELETE FROM publish_record
       WHERE task_id IN (SELECT id FROM publish_task WHERE article_id IN (SELECT id FROM article WHERE task_id = $1))`,
      [taskId]
    );
    await query(
      `DELETE FROM publish_task WHERE article_id IN (SELECT id FROM article WHERE task_id = $1)`,
      [taskId]
    );
    await query('DELETE FROM article WHERE task_id = $1', [taskId]);
    // 重置任务状态为 processing
    await query('UPDATE ai_writing_task SET status = $1, completed_count = 0, failed_count = 0, error_msg = NULL, started_at = NOW(), finished_at = NULL WHERE id = $2', ['processing', taskId]);
    // 异步执行任务
    executeWritingTask(taskId, userId).catch(err => {
      console.error(`Re-execute writing task ${taskId} failed:`, err);
    });
    res.json({ code: 200, message: '已重新触发写作任务执行' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/writing-tasks/:id/articles', async (req: Request, res: Response) => {
  try {
    const taskId = Number(req.params.id);
    const result = await query(
      `SELECT id, title, core_keyword, keyword_type, target_platform, word_count, status, compliance_status, model_used, create_time
       FROM article WHERE task_id = $1 ORDER BY create_time DESC`,
      [taskId]
    );
    res.json({ code: 200, data: result.rows });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 文章管理 ============

router.get('/articles', async (req: Request, res: Response) => {
  try {
    // v2.1.1：管理员未指定 customer_id 时不按 user_id 过滤（查看全部客户文章）
    // 客户自身调用时仍按自己的 user_id 过滤
    let userId = getCustomerId(req);
    const caller = (req as any).user;
    if (caller && caller.level === '1' && !req.query.customer_id) {
      userId = 0; // 0 = 不按 user_id 过滤
    }
    const taskId = req.query.task_id ? Number(req.query.task_id) : undefined;
    const result = await getArticles(userId, {
      keyword: req.query.keyword as string,
      status: req.query.status as string,
      task_id: taskId,
      platform: req.query.platform as string,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 20,
    });
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/articles/:id', async (req: Request, res: Response) => {
  try {
    const article = await getArticleById(Number(req.params.id));
    if (!article) return res.status(404).json({ code: 404, message: '文章不存在' });

    // v3.8.14：查询覆盖关键词（蒸馏词+品牌词），用于前端高亮和统计
    //   蒸馏词：从任务 keyword_ids 关联查询（keyword_type=0 或 NULL）
    //   品牌词：从全量库按 user_id 查询（keyword_type=1）
    // v3.8.15：新增 core_keywords 字段，从 distillate_keyword 表查询用户手动添加的核心关键词
    //   区别：distilled_keywords 是 zlgjc 表自动生成的组合词（用于正文覆盖高亮）
    //         core_keywords 是 distillate_keyword 表用户手动添加的种子词（真正的核心关键词）
    try {
      if (article.task_id) {
        const task = await getWritingTaskById(article.task_id);
        if (task && task.keyword_ids) {
          let keywordIds: number[] = [];
          if (Array.isArray(task.keyword_ids)) {
            keywordIds = task.keyword_ids;
          } else if (typeof task.keyword_ids === 'string') {
            try { keywordIds = JSON.parse(task.keyword_ids); } catch {}
          }
          if (keywordIds.length > 0) {
            const keywords = await getKeywordsByIds(keywordIds);
            article.distilled_keywords = keywords
              .filter((k: any) => k.keyword_type === 0 || k.keyword_type == null)
              .map((k: any) => k.value)
              .filter((v: string, i: number, arr: string[]) => arr.indexOf(v) === i); // 去重
          }
        }
      }
      // 品牌词从全量库查询（不限任务关联，因为品牌词是全量覆盖目标）
      if (article.user_id) {
        article.brand_keywords = await getBrandQueryKeywords(String(article.user_id));
        // v3.8.15：核心关键词从 distillate_keyword 表查询（用户手动添加的种子词）
        article.core_keywords = await getCoreKeywordsByUserId(String(article.user_id));
      }
    } catch (err: any) {
      console.warn(`[Content] 查询文章 ${article.id} 覆盖关键词失败:`, err?.message);
      // 查询失败不阻塞文章详情返回
      article.distilled_keywords = article.distilled_keywords || [];
      article.brand_keywords = article.brand_keywords || [];
      article.core_keywords = article.core_keywords || [];
    }

    res.json({ code: 200, data: article });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/articles/:id', async (req: Request, res: Response) => {
  try {
    await updateArticle(Number(req.params.id), req.body);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/articles/:id', async (req: Request, res: Response) => {
  try {
    await deleteArticle(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/articles/:id/regenerate', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const articleId = Number(req.params.id);
    // 异步执行重新生成
    regenerateArticle(articleId, userId).catch(err => {
      console.error(`Regenerate article ${articleId} failed:`, err);
    });
    res.json({ code: 200, message: '重新生成已开始' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 批量发布：为多篇文章创建发布任务（每篇一个 publish_task）
// v1.8.2：每篇文章按自身 target_platform 发布（不再笛卡尔积到所有平台）
//   - 文章有 target_platform → 只发布到该平台（v1.8.0 平台专属写作引擎产出的文章）
//   - 文章无 target_platform（旧文章）→ 用 target_platforms 作为兜底发布到所有选中平台
//   - target_platforms 同时作为过滤条件：跳过文章 target_platform 不在列表中的文章
// v1.8.4：一次 batch-publish 调用共享一个 batch_id（UUID），用于一级聚合视图按批次分组
// Body: { article_ids: number[], target_platforms?: string[], scheduled_at?: string }
router.post('/articles/batch-publish', async (req: Request, res: Response) => {
  try {
    const callerUserId = getUserId(req);
    const { article_ids, target_platforms, scheduled_at, auto_generated, user_id } = req.body;
    if (!Array.isArray(article_ids) || article_ids.length === 0) {
      return res.status(400).json({ code: 400, message: 'article_ids 必填且非空' });
    }
    // v2.0.9：管理员可通过 user_id 字段为客户创建任务（飞轮守护进程场景）
    let userId = callerUserId;
    if (user_id != null) {
      const requested = Number(user_id);
      if (!Number.isNaN(requested) && requested > 0) {
        const caller = (req as any).user;
        if (caller && caller.level === '1') {
          userId = requested;
        }
      }
    }
    const platformFilter = Array.isArray(target_platforms) && target_platforms.length > 0 ? target_platforms : null;
    const scheduledDate = scheduled_at ? new Date(scheduled_at) : undefined;
    const isAutoGenerated = auto_generated === true;

    // v1.8.4：为本次批量发布生成一个共享的 batch_id
    const batchId = crypto.randomUUID();

    // 1. 一次性查询所有文章的 target_platform
    const articleResult = await query(
      `SELECT id, target_platform FROM article WHERE id = ANY($1::int[])`,
      [article_ids]
    );
    const articleMap = new Map<number, string | null>(articleResult.rows.map((r: any) => [r.id, r.target_platform]));

    // 2. 为每篇文章决定要发布到的平台
    const taskIds: number[] = [];
    const skipped: { article_id: number; reason: string }[] = [];
    for (const articleId of article_ids) {
      const numId = Number(articleId);
      const articlePlatform = articleMap.get(numId) ?? null;
      let platformsForThisArticle: string[];
      if (articlePlatform) {
        // 文章有 target_platform → 只发布到该平台
        if (platformFilter && !platformFilter.includes(articlePlatform)) {
          skipped.push({ article_id: numId, reason: `文章平台 ${articlePlatform} 不在目标平台过滤列表中` });
          continue;
        }
        platformsForThisArticle = [articlePlatform];
      } else {
        // 文章无 target_platform（旧通用文章）→ 用前端传的平台列表兜底
        if (!platformFilter) {
          skipped.push({ article_id: numId, reason: '旧文章（无 target_platform）且未指定目标平台' });
          continue;
        }
        platformsForThisArticle = platformFilter;
      }
      const { taskId, skipped: taskSkipped } = await createPublishTask({
        user_id: userId,
        article_id: numId,
        target_platforms: platformsForThisArticle,
        scheduled_at: scheduledDate,
        batch_id: batchId,
        auto_generated: isAutoGenerated,
      });
      // 将任务内跳过的平台汇总到 skipped
      for (const s of taskSkipped) {
        skipped.push({ article_id: numId, reason: s.reason });
      }
      // v3.9.1：taskId=0 表示所有平台已被跳过，不加入任务列表
      if (taskId > 0) {
        taskIds.push(taskId);
      }
    }
    res.json({
      code: 200,
      data: {
        task_ids: taskIds,
        batch_id: batchId,
        skipped,
        summary: {
          total: article_ids.length,
          created: taskIds.length,
          skipped: skipped.length,
        },
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/articles/:id/status', async (req: Request, res: Response) => {
  try {
    const { status } = req.body;
    if (!['draft', 'generated', 'editing', 'ready', 'published', 'archived'].includes(status)) {
      return res.status(400).json({ code: 400, message: '无效的状态' });
    }
    await updateArticle(Number(req.params.id), { status });
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 仪表盘统计 ============

router.get('/dashboard/stats', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const stats = await getArticleCoverageStats(String(userId));
    res.json({
      code: 200,
      data: {
        coverage: stats,
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 发布：12 个自媒体平台清单 ============

const PUBLISH_PLATFORMS = [
  // v1.5.2：修正登录入口，统一指向创作者后台/官方登录页（避免登录后不跳转或落在 C 端首页）
  { platform: 'bjh', name: '百家号', loginUrl: 'https://baijiahao.baidu.com' },
  { platform: 'csdn', name: 'CSDN', loginUrl: 'https://passport.csdn.net/login' },
  { platform: 'js', name: '简书', loginUrl: 'https://www.jianshu.com/sign_in' },
  { platform: 'zh', name: '知乎', loginUrl: 'https://www.zhihu.com/signin' },
  { platform: 'xhs', name: '小红书', loginUrl: 'https://creator.xiaohongshu.com/login' },
  { platform: 'qeh', name: '企鹅号', loginUrl: 'https://om.qq.com/userAuth/index' },
  { platform: 'sohu', name: '搜狐号', loginUrl: 'https://mp.sohu.com/mp/login' },
  { platform: 'tt', name: '今日头条', loginUrl: 'https://mp.toutiao.com/' },
  { platform: 'wxgzh', name: '微信公众号', loginUrl: 'https://mp.weixin.qq.com/' },
  { platform: 'wy', name: '网易号', loginUrl: 'https://mp.163.com/login' },
  { platform: 'bili', name: 'B站', loginUrl: 'https://passport.bilibili.com/login' },
  { platform: 'dy', name: '抖音', loginUrl: 'https://www.douyin.com/' },
];

router.get('/publish/platforms', (req: Request, res: Response) => {
  res.json({ code: 200, data: PUBLISH_PLATFORMS });
});

// ============ 发布：step_list 管理 ============

router.get('/publish/step-lists', async (req: Request, res: Response) => {
  try {
    const list = await getAllStepLists();
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/publish/step-lists/:platform', async (req: Request, res: Response) => {
  try {
    const data = await getStepListByPlatform(req.params.platform);
    if (!data) {
      return res.status(404).json({ code: 404, message: `平台 ${req.params.platform} 暂无 step_list 配置` });
    }
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/publish/step-lists/:platform', async (req: Request, res: Response) => {
  try {
    const { version, step_list, description } = req.body;
    if (!version || !step_list) {
      return res.status(400).json({ code: 400, message: 'version 和 step_list 必填' });
    }
    const id = await upsertStepList(req.params.platform, version, step_list, description);
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 平台内容约束规则（v1.8.0） ============

// 获取所有平台规则（?only_active=true 只返回启用的平台，前端选目标平台时用）
router.get('/platform-rules', async (req: Request, res: Response) => {
  try {
    const onlyActive = req.query.only_active === 'true' || req.query.onlyActive === 'true';
    const list = await getPlatformRules(onlyActive);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取单个平台规则
router.get('/platform-rules/:platform', async (req: Request, res: Response) => {
  try {
    const data = await getPlatformRule(req.params.platform);
    if (!data) {
      return res.status(404).json({ code: 404, message: `平台 ${req.params.platform} 规则不存在` });
    }
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 新增平台规则
router.post('/platform-rules', async (req: Request, res: Response) => {
  try {
    const { platform, name } = req.body;
    if (!platform || !name) {
      return res.status(400).json({ code: 400, message: 'platform 和 name 必填' });
    }
    await upsertPlatformRule(req.body);
    res.json({ code: 200, data: { platform } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 更新平台规则
router.put('/platform-rules/:platform', async (req: Request, res: Response) => {
  try {
    const platform = req.params.platform;
    const existing = await getPlatformRule(platform);
    if (!existing) {
      return res.status(404).json({ code: 404, message: `平台 ${platform} 规则不存在` });
    }
    // 合并现有字段与传入字段（未传的字段保留原值）
    await upsertPlatformRule({
      platform,
      name: req.body.name ?? existing.name,
      title_min_length: req.body.title_min_length ?? existing.title_min_length,
      title_max_length: req.body.title_max_length ?? existing.title_max_length,
      content_min_length: req.body.content_min_length ?? existing.content_min_length,
      content_max_length: req.body.content_max_length ?? existing.content_max_length,
      style_prompt: req.body.style_prompt ?? existing.style_prompt,
      require_tags: req.body.require_tags ?? existing.require_tags,
      tags_min_count: req.body.tags_min_count ?? existing.tags_min_count,
      tags_max_count: req.body.tags_max_count ?? existing.tags_max_count,
      cover_image_required: req.body.cover_image_required ?? existing.cover_image_required,
      cover_image_mode: req.body.cover_image_mode ?? existing.cover_image_mode,
      is_active: req.body.is_active ?? existing.is_active,
      sort_order: req.body.sort_order ?? existing.sort_order,
    }, isAgent(req) ? String(getUserId(req)) : undefined);
    res.json({ code: 200, data: { platform } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 删除平台规则
router.delete('/platform-rules/:platform', async (req: Request, res: Response) => {
  try {
    await deletePlatformRule(req.params.platform);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v3.10 合规规则管理 ============

// ============ v3.10.1 合规规则双池架构 API ============

/** 获取所有平台合规规则（支持按 source / industry 过滤） */
router.get('/compliance-rules', async (req: Request, res: Response) => {
  try {
    const rules = await getComplianceRules({
      onlyActive: req.query.only_active === 'true',
      source: req.query.source as string | undefined,
      industry: req.query.industry as string | undefined,
    });
    res.json({ code: 200, data: rules });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取指定行业的所有合规规则（v3.12 起按行业维度，规则对全平台生效） */
router.get('/compliance-rules/industry/:industry', async (req: Request, res: Response) => {
  try {
    const rules = await getComplianceRulesByIndustry(req.params.industry, {
      onlyActive: req.query.only_active === 'true',
    });
    // 返回数组（可能为空），不再返回 404
    res.json({ code: 200, data: rules });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 创建手动规则（v3.12：按行业维度，platform 固定为 'all'） */
router.post('/compliance-rules/manual', async (req: Request, res: Response) => {
  try {
    const { rule_title, rule_content, industry } = req.body;
    if (!rule_content || rule_content.trim() === '') {
      return res.status(400).json({ code: 400, message: 'rule_content 不能为空' });
    }
    if (!rule_title || rule_title.trim() === '') {
      return res.status(400).json({ code: 400, message: 'rule_title 不能为空' });
    }
    const rule = await createManualRule({
      rule_title,
      rule_content,
      industry: industry || 'general',
    });
    res.json({ code: 200, data: rule });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 更新手动规则（按 id） */
router.put('/compliance-rules/manual/:id', async (req: Request, res: Response) => {
  try {
    const { rule_title, rule_content, industry, is_active } = req.body;
    const rule = await updateManualRule(Number(req.params.id), {
      rule_title,
      rule_content,
      industry,
      is_active,
    });
    if (!rule) {
      return res.status(404).json({ code: 404, message: '未找到该手动规则' });
    }
    res.json({ code: 200, data: rule });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 删除合规规则（按 id） */
router.delete('/compliance-rules/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ code: 400, message: '无效的规则 ID' });
    }
    await deleteComplianceRuleById(id);
    res.json({ code: 200, message: '删除成功' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 获取文章合规审查详情 */
router.get('/articles/:id/compliance', async (req: Request, res: Response) => {
  try {
    const result = await query(
      `SELECT compliance_status, compliance_issues FROM article WHERE id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ code: 404, message: '文章不存在' });
    }
    res.json({ code: 200, data: result.rows[0] });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 人工修改文章合规状态 */
router.put('/articles/:id/compliance', async (req: Request, res: Response) => {
  try {
    const { compliance_status } = req.body;
    if (!['pending', 'passed', 'rewritten', 'failed', 'manual_review'].includes(compliance_status)) {
      return res.status(400).json({ code: 400, message: 'compliance_status 取值非法' });
    }
    await updateArticleComplianceStatus(Number(req.params.id), compliance_status);
    res.json({ code: 200, message: '更新成功' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.0.0: AI平台流量权重管理 ============

// 获取所有AI平台流量权重
router.get('/ai-platform-weights', async (req: Request, res: Response) => {
  try {
    const onlyEnabled = req.query.only_enabled === 'true' || req.query.onlyEnabled === 'true';
    const list = await getAiPlatformWeights(onlyEnabled);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取单个AI平台流量权重
router.get('/ai-platform-weights/:platform', async (req: Request, res: Response) => {
  try {
    const data = await getAiPlatformWeight(req.params.platform);
    if (!data) {
      return res.status(404).json({ code: 404, message: `AI平台 ${req.params.platform} 不存在` });
    }
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 新增/更新AI平台流量权重
router.post('/ai-platform-weights', async (req: Request, res: Response) => {
  try {
    const { platform, display_name } = req.body;
    if (!platform || !display_name) {
      return res.status(400).json({ code: 400, message: 'platform 和 display_name 必填' });
    }
    await upsertAiPlatformWeight(req.body);
    res.json({ code: 200, data: { platform } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 更新AI平台流量权重
router.put('/ai-platform-weights/:platform', async (req: Request, res: Response) => {
  try {
    const platform = req.params.platform;
    const existing = await getAiPlatformWeight(platform, isAgent(req) ? String(getUserId(req)) : undefined);
    if (!existing) {
      return res.status(404).json({ code: 404, message: `AI平台 ${platform} 不存在` });
    }
    await upsertAiPlatformWeight({
      platform,
      display_name: req.body.display_name ?? existing.display_name,
      user_volume_level: req.body.user_volume_level ?? existing.user_volume_level,
      traffic_weight: req.body.traffic_weight ?? existing.traffic_weight,
      is_enabled: req.body.is_enabled ?? existing.is_enabled,
      notes: req.body.notes ?? existing.notes,
    });
    res.json({ code: 200, data: { platform } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 删除AI平台流量权重
router.delete('/ai-platform-weights/:platform', async (req: Request, res: Response) => {
  try {
    await deleteAiPlatformWeight(req.params.platform, isAgent(req) ? String(getUserId(req)) : undefined);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取AI平台 → 信源映射列表（可按 ai_platform 过滤）
router.get('/ai-platform-sources', async (req: Request, res: Response) => {
  try {
    const aiPlatform = req.query.ai_platform as string | undefined;
    const list = await getAiPlatformSourceMappings(aiPlatform);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 新增/更新AI平台 → 信源映射
router.post('/ai-platform-sources', async (req: Request, res: Response) => {
  try {
    const { ai_platform, source_platform } = req.body;
    if (!ai_platform || !source_platform) {
      return res.status(400).json({ code: 400, message: 'ai_platform 和 source_platform 必填' });
    }
    await upsertAiPlatformSourceMapping(req.body);
    res.json({ code: 200, data: { ai_platform, source_platform } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 删除AI平台 → 信源映射
router.delete('/ai-platform-sources', async (req: Request, res: Response) => {
  try {
    const aiPlatform = req.query.ai_platform as string;
    const sourcePlatform = req.query.source_platform as string;
    if (!aiPlatform || !sourcePlatform) {
      return res.status(400).json({ code: 400, message: 'ai_platform 和 source_platform 查询参数必填' });
    }
    await deleteAiPlatformSourceMapping(aiPlatform, sourcePlatform);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 计算各自媒体平台的综合投放权重（核心查询）
router.get('/source-platform-weights', async (req: Request, res: Response) => {
  try {
    const weights = await calcSourcePlatformWeights();
    res.json({ code: 200, data: weights });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 按综合权重分配文章数量（供前端预览投放分配）
router.post('/allocate-articles', async (req: Request, res: Response) => {
  try {
    const { total_articles, candidate_platforms } = req.body;
    const total = Number(total_articles) || 0;
    if (total <= 0) {
      return res.status(400).json({ code: 400, message: 'total_articles 必须大于 0' });
    }
    const allocation = await allocateArticlesByWeight(
      total,
      Array.isArray(candidate_platforms) ? candidate_platforms : undefined,
      isAgent(req) ? String(getUserId(req)) : undefined
    );
    res.json({ code: 200, data: allocation });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 发布：任务管理 ============

router.get('/publish/tasks', async (req: Request, res: Response) => {
  try {
    // v2.1.2：管理员未指定 customer_id 时不按 user_id 过滤
    let userId = getCustomerId(req);
    const caller = (req as any).user;
    if (caller && caller.level === '1' && !req.query.customer_id) {
      userId = 0;
    }
    const page = Number(req.query.page) || 1;
    const pageSize = Number(req.query.pageSize) || 20;
    // v2.0.9：auto_generated 过滤
    let autoGenerated: boolean | undefined;
    if (req.query.auto_generated === 'true' || req.query.auto_generated === '1') {
      autoGenerated = true;
    } else if (req.query.auto_generated === 'false' || req.query.auto_generated === '0') {
      autoGenerated = false;
    }
    const data = await getPublishTasks(userId, page, pageSize, autoGenerated);
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/publish/tasks/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const task = await getPublishTaskById(id);
    if (!task) {
      return res.status(404).json({ code: 404, message: '任务不存在' });
    }
    const records = await getPublishRecordsByTask(id);
    // v3.7.11：诊断卡住原因（仅 pending/processing 状态时有数据）
    const diagnose = await diagnosePublishTask(id).catch(() => null);
    res.json({ code: 200, data: { ...task, records, diagnose } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/publish/tasks/:id/cancel', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await cancelPublishTask(id);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v1.8.4：发布任务聚合（按 batch_id）+ 暂停/恢复/删除 ============

/**
 * 按 batch_id 聚合的发布任务列表（一级聚合视图）
 *
 * Query: page, pageSize
 * 同一次「新建发布任务」的所有 publish_task 共享一个 batch_id，聚合为一行。
 */
router.get('/publish/grouped-by-batch', async (req: Request, res: Response) => {
  try {
    // v2.1.2：管理员未指定 customer_id 时不按 user_id 过滤
    let userId = getCustomerId(req);
    const caller = (req as any).user;
    if (caller && caller.level === '1' && !req.query.customer_id) {
      userId = 0;
    }
    const page = Number(req.query.page) || 1;
    const pageSize = Number(req.query.pageSize) || 20;
    // v2.0.9：auto_generated 过滤
    let autoGenerated: boolean | undefined;
    if (req.query.auto_generated === 'true' || req.query.auto_generated === '1') {
      autoGenerated = true;
    } else if (req.query.auto_generated === 'false' || req.query.auto_generated === '0') {
      autoGenerated = false;
    }
    const data = await getPublishTasksGroupedByBatch(userId, page, pageSize, autoGenerated);
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 获取一个批次下的所有 publish_task（二级详情视图）
 *
 * 返回该批次下所有 publish_task（每篇文章一个）。
 */
router.get('/publish/by-batch/:batchId', async (req: Request, res: Response) => {
  try {
    // v2.5.33：用 resolveBatchUserId 替代 getUserId，管理员未指定 customer_id 时返回 0 不过滤
    // （自动发布批次的 user_id 是客户 ID，与管理员账号 ID 不同，否则查不到文章列表）
    const userId = resolveBatchUserId(req);
    const batchId = req.params.batchId;
    if (!batchId) {
      return res.status(400).json({ code: 400, message: 'batchId 必填' });
    }
    const list = await getPublishTasksByBatch(userId, batchId);
    res.json({ code: 200, data: { list, total: list.length } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 暂停单个发布任务
 */
router.post('/publish/tasks/:id/pause', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await pausePublishTask(id);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 恢复单个暂停的发布任务
 */
router.post('/publish/tasks/:id/resume', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    await resumePublishTask(id);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 删除单个发布任务（级联清理 publish_record）
 */
router.delete('/publish/tasks/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const userId = getUserId(req);
    await deletePublishTask(id);
    // v2.5.29：广播 publish_task_changed，前端"内容发布"卡片立即刷新
    //   原 bug：只删了数据库记录，前端没收到 WS 事件，导致卡片仍显示已删除的任务
    if (userId > 0) {
      wsBroadcast('publish_task_changed', {
        taskId: id,
        userId,
        action: 'deleted',
      }, userId);
    }
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 批量暂停/恢复（按 batch_id）
 * Body: { action: 'pause' | 'resume' }
 */
router.post('/publish/batch/:batchId', async (req: Request, res: Response) => {
  try {
    // v2.5.33：用 resolveBatchUserId 对齐管理员逻辑（同 /publish/by-batch）
    const userId = resolveBatchUserId(req);
    const batchId = req.params.batchId;
    const action = req.body?.action;
    if (!batchId) {
      return res.status(400).json({ code: 400, message: 'batchId 必填' });
    }
    if (action !== 'pause' && action !== 'resume') {
      return res.status(400).json({ code: 400, message: 'action 必须为 pause 或 resume' });
    }
    const result = await batchPauseResumeByBatch(userId, batchId, action);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 批量删除（按 batch_id）
 */
router.delete('/publish/batch/:batchId', async (req: Request, res: Response) => {
  try {
    // v2.5.33：用 resolveBatchUserId 对齐管理员逻辑（同 /publish/by-batch）
    const userId = resolveBatchUserId(req);
    const batchId = req.params.batchId;
    if (!batchId) {
      return res.status(400).json({ code: 400, message: 'batchId 必填' });
    }
    const result = await batchDeleteByBatch(userId, batchId);
    // v2.5.29：广播 publish_task_changed，前端"内容发布"卡片立即刷新
    if (userId > 0) {
      wsBroadcast('publish_task_changed', {
        userId,
        batchId,
        action: 'deleted',
        count: result.deleted,
      }, userId);
    }
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 重试发布任务（重置失败记录为 pending，让 Worker 重新拉取）
router.post('/publish/tasks/:id/retry', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const result = await retryPublishRecords(id);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * v3.7.11：立即执行发布任务（调试用）
 *
 * 跳过 scheduled_at 定时延后，把 publish_task 和其下 publish_record 重置为
 * 可被 Worker 立即拉取的状态。Worker 下次轮询（默认 30 秒内）会拉取并执行。
 *
 * 适用场景：
 * - 调试发布流程：创建任务后不想等定时时间到，立即触发发布
 * - 任务因 scheduled_at 在未来而未执行，想立即触发
 * - 任务因部分 record 失败而进入 partial/failed，想立即重试失败部分
 *
 * 与 retry 的区别：
 * - retry 仅重置 failed/login_expired 的 record，不动 scheduled_at 和 task 状态
 * - run-now 同时清空 scheduled_at 并把 task 状态改为 pending，确保立即被 dequeue
 */
router.post('/publish/tasks/:id/run-now', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const result = await runPublishTaskNow(id);
    res.json({ code: 200, data: result, message: `任务已设为立即执行（重置 ${result.reset_count} 条记录，Worker 将在下次轮询时拉取）` });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 批量重试（按 batch_id）
 * 重置该批次下所有 publish_task 的 failed/login_expired 记录为 pending
 */
router.post('/publish/batch/:batchId/retry', async (req: Request, res: Response) => {
  try {
    // v2.5.33：用 resolveBatchUserId 对齐管理员逻辑（同 /publish/by-batch）
    const userId = resolveBatchUserId(req);
    const batchId = req.params.batchId;
    if (!batchId) {
      return res.status(400).json({ code: 400, message: 'batchId 必填' });
    }
    const result = await retryPublishRecordsByBatch(userId, batchId);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * v3.7.11：按 batch_id 立即执行发布任务（调试用）
 *
 * 把该批次下所有 publish_task 的 scheduled_at 清空、状态改为 pending，
 * 并重置 failed/login_expired 的 publish_record。Worker 下次轮询会拉取并执行。
 */
router.post('/publish/batch/:batchId/run-now', async (req: Request, res: Response) => {
  try {
    const userId = resolveBatchUserId(req);
    const batchId = req.params.batchId;
    if (!batchId) {
      return res.status(400).json({ code: 400, message: 'batchId 必填' });
    }
    const result = await runPublishTaskNowByBatch(userId, batchId);
    res.json({
      code: 200,
      data: result,
      message: `批次已设为立即执行（影响 ${result.affected_tasks} 个任务，重置 ${result.reset_count} 条记录，Worker 将在下次轮询时拉取）`,
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 重试单条发布记录
router.post('/publish/records/:id/retry', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const result = await retryPublishRecords(undefined, id);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 桌面端 Worker 拉取待发布记录（dequeue：拉取 + 标记 started + 附带 step_list）
router.get('/publish/records/dequeue', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 2, 8);
    // v2.5.36：混合模式 worker 路由——代理专属 worker（云端增强包/私有部署）只拉取自己的任务
    //   agent_user_id 通过 query 传递，本地 worker 不传则拉取全部（向后兼容）
    const agentUserIdRaw = req.query.agent_user_id as string | undefined;
    const agentUserId = agentUserIdRaw ? Number(agentUserIdRaw) : undefined;
    const records = await getPendingPublishRecords(limit, agentUserId);

    // v1.9.2：当拉取到 0 条记录时，查询诊断信息返回给 Worker，让用户知道"没反应"的原因
    if (records.length === 0) {
      const diagPending = await query(
        `SELECT pr.platform,
                COUNT(*) FILTER (WHERE pr.status = 'pending') AS pending_cnt,
                COUNT(*) FILTER (WHERE pr.status = 'processing') AS processing_cnt
         FROM publish_record pr
         JOIN publish_task pt ON pt.id = pr.task_id
         WHERE pt.status IN ('pending', 'processing')
           AND (pt.scheduled_at IS NULL OR pt.scheduled_at <= NOW())
         GROUP BY pr.platform`
      );
      const diagAccounts = await query(
        `SELECT platform,
                COUNT(*) AS total,
                COUNT(*) FILTER (WHERE status = 'active' AND health_status = 'normal' AND publish_fail_count < 3) AS available
         FROM platform_auth
         WHERE platform_type IN ('publish', 'both')
         GROUP BY platform`
      );
      const pendingRows = diagPending.rows as any[];
      const accountRows = diagAccounts.rows as any[];
      const reasons: string[] = [];
      if (pendingRows.length === 0) {
        reasons.push('无待发布任务（publish_record 无 pending 记录或 publish_task 非 pending/processing 状态）');
      } else {
        for (const row of pendingRows) {
          const acc = accountRows.find(a => a.platform === row.platform);
          const avail = acc ? Number(acc.available) : 0;
          if (avail === 0) {
            reasons.push(`平台 ${row.platform}：${row.pending_cnt} 条 pending，但无可用账号（需添加账号或恢复账号状态）`);
          } else {
            reasons.push(`平台 ${row.platform}：${row.pending_cnt} 条 pending，${avail} 个可用账号（可能配额已满或被锁）`);
          }
        }
      }
      const reason = reasons.join(' | ') || '未知原因';
      console.log(`[dequeue] 返回 0 条记录。原因: ${reason}`);
      res.json({ code: 200, data: [], reason });
      return;
    }
    console.log(`[dequeue] 返回 ${records.length} 条记录`);
    // 为每条记录附加 step_list + account_proxy，并标记为 started（processing）
    const enriched = await Promise.all(records.map(async (r: any) => {
      try {
        const stepList = await getStepListByPlatform(r.platform);
        await markPublishRecordStarted(r.id);

        // v2.13.2：小红书图文多图发布 —— 附上笔记内页配图（xhs_note_meta.image_ids → xhs_image.url，保持顺序）
        //   封面单独走 article.cover_image_url（input_files 第一张）；内页由 step_list 中 {image_urls} 展开上传。
        //   无内页时为空数组 → 仅传封面，行为与旧版一致。
        let innerImages: string[] = [];
        try {
          const metaResult = await query(`SELECT image_ids FROM xhs_note_meta WHERE article_id = $1`, [r.article_id]);
          const idsRaw = metaResult.rows[0]?.image_ids;
          const ids: number[] = Array.isArray(idsRaw)
            ? idsRaw.map((x: any) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)
            : [];
          if (ids.length > 0) {
            const imgResult = await query(`SELECT id, url FROM xhs_image WHERE id = ANY($1::int[])`, [ids]);
            const urlById = new Map<number, string>(
              imgResult.rows.map((row: any) => [Number(row.id), String(row.url)])
            );
            innerImages = ids.map((id) => urlById.get(id)).filter((u): u is string => Boolean(u));
            // 与封面重复的图不重复上传（封面在前，内页只补其余）
            if (r.article_cover) innerImages = innerImages.filter((u) => u !== r.article_cover);
            // 小红书单篇图片上限 18 张（含封面），内页最多 17 张
            innerImages = innerImages.slice(0, 17);
          }
        } catch (e: any) {
          console.error(`[Publish] record ${r.id} 读取笔记内页配图失败:`, e.message);
        }

        // 查询账号绑定的代理信息（Phase 2：代理池）
        let accountProxy: any = null;
        if (r.platform_auth_id) {
          const proxyResult = await query(
            `SELECT pp.id, pp.name, pp.endpoint, pp.username, pp.password, pp.region, pp.proxy_type
             FROM platform_auth pa
             LEFT JOIN proxy_pool pp ON pa.proxy_id = pp.id
             WHERE pa.id = $1 AND pa.proxy_id IS NOT NULL`,
            [r.platform_auth_id]
          );
          if (proxyResult.rows.length > 0 && proxyResult.rows[0].id) {
            const proxyRow = proxyResult.rows[0];
            // 解密密码
            let password = proxyRow.password;
            try { if (password) password = decrypt(password); } catch {}
            accountProxy = {
              id: proxyRow.id,
              name: proxyRow.name,
              endpoint: proxyRow.endpoint,
              username: proxyRow.username,
              password,
              region: proxyRow.region,
              proxy_type: proxyRow.proxy_type,
            };
            // 递增代理使用计数（异步执行，不阻塞 dequeue）
            incrementProxyUsedCount(proxyRow.id).catch((e) => {
              console.error('[Publish] incrementProxyUsedCount 失败:', e?.message);
            });
          }
        }

        return {
          record_id: r.id,
          task_id: r.task_id,
          platform: r.platform,
          platform_auth_id: r.platform_auth_id,
          account_name: r.account_name,
          account_storage_state: r.account_storage_state,
          account_proxy: accountProxy,
          // v2.5.33：返回 user_id，让 worker 推送事件时能带上正确的客户 ID
          user_id: r.user_id,
          article: {
            id: r.article_id,
            title: r.article_title,
            content_html: r.article_content,
            tags: r.article_tags ? (typeof r.article_tags === 'string' ? JSON.parse(r.article_tags) : r.article_tags) : [],
            // v1.8.4：cover_image_url 兜底——若文章无封面图，从 image_library 取该客户第一张封面图
            cover_image_url: r.article_cover || await getFallbackCoverImage(r.article_id),
            // v2.13.2：内页配图（有序，不含封面）——小红书图文多发用（step_list 的 {image_urls} 展开）
            images: innerImages,
          },
          scheduled_at: r.scheduled_at,
          step_list: stepList ? {
            platform: stepList.platform,
            version: stepList.version,
            login_check_url: stepList.step_list?.login_check_url,
            login_check_url_pattern: stepList.step_list?.login_check_url_pattern,
            login_check_selector: stepList.step_list?.login_check_selector,
            logout_keywords: stepList.step_list?.logout_keywords,
            // v3.8.10：防御 step_list 存储为扁平数组而非 {steps:[...]} 对象的情况
            //   之前 Bug：守护进程 AI 偶尔将 step_list 存为裸数组 [{...}, {...}]，
            //   stepList.step_list?.steps 返回 undefined → [] → Worker 报"无有效步骤"
            steps: Array.isArray(stepList.step_list) ? stepList.step_list : (stepList.step_list?.steps || []),
            is_placeholder: stepList.step_list?.is_placeholder || false,
          } : null,
        };
      } catch (e: any) {
        console.error(`[Publish] record ${r.id} enrich 失败:`, e.message);
        return null;
      }
    }));
    const valid = enriched.filter(Boolean);
    res.json({ code: 200, data: valid });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// v2.5.0：云端发布 Worker 上传截图（接收二进制，转存 OSS，返回 URL）
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
router.post('/publish/records/:id/screenshot', upload.single('screenshot'), async (req: Request, res: Response) => {
  try {
    const recordId = Number(req.params.id);
    if (!req.file?.buffer) {
      return res.status(400).json({ code: 400, message: '缺少 screenshot 文件' });
    }

    // 通过 record_id 反查 user_id（record -> task -> user_id）
    const recordResult = await query(
      `SELECT pt.user_id FROM publish_record pr
       JOIN publish_task pt ON pt.id = pr.task_id
       WHERE pr.id = $1`,
      [recordId]
    );
    if (recordResult.rows.length === 0) {
      return res.status(404).json({ code: 404, message: '记录不存在' });
    }
    const userId = recordResult.rows[0].user_id;

    // 拉取用户的 OSS 配置
    const cfg = await getCloudApiConfig(userId);
    if (!cfg?.aliyun_access_key || !cfg?.aliyun_access_secret || !cfg?.aliyun_oss_bucket) {
      return res.status(400).json({ code: 400, message: '未配置阿里云 OSS' });
    }

    // 动态 import OSS（避免 server 启动时加载未使用依赖）
    const OSS = (await import('ali-oss')).default;
    const client = new OSS({
      accessKeyId: cfg.aliyun_access_key,
      accessKeySecret: cfg.aliyun_access_secret,
      bucket: cfg.aliyun_oss_bucket,
      endpoint: cfg.aliyun_oss_endpoint || 'oss-cn-hangzhou.aliyuncs.com',
      secure: true,
    });

    const today = new Date().toISOString().slice(0, 10);
    const key = `publish-screenshots/${today}/record-${recordId}-${Date.now()}.png`;
    await client.put(key, req.file.buffer);

    const cdnBase = cfg.aliyun_oss_cdn ? cfg.aliyun_oss_cdn.replace(/\/$/, '') : '';
    const url = cdnBase
      ? `${cdnBase}/${key}`
      : `https://${cfg.aliyun_oss_bucket}.${(cfg.aliyun_oss_endpoint || 'oss-cn-hangzhou.aliyuncs.com').replace('https://', '')}/${key}`;

    res.json({ code: 200, data: { url } });
  } catch (err: any) {
    console.error('[Screenshot Upload] 失败:', err);
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 桌面端回写发布结果（单条 record）
router.post('/publish/records/:id/result', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { status, article_id_on_platform, platform_url, error_msg, error_type, account_health } = req.body;
    if (!['success', 'failed', 'login_expired', 'banned'].includes(status)) {
      return res.status(400).json({ code: 400, message: 'status 取值非法' });
    }

    // v1.9.0：兼容旧版桌面端 status 语义，映射到 error_type
    let finalErrorType = error_type;
    if (!finalErrorType) {
      if (status === 'banned') finalErrorType = 'account_banned';
      else if (status === 'login_expired') finalErrorType = 'account_login_expired';
      else if (status === 'failed') finalErrorType = 'unknown';
    }

    // 1. 更新 record 结果（v1.9.0 内部自动处理账号失败换号重试、配额回滚、健康状态）
    const { retry_queued } = await updatePublishRecordResult(id, {
      status,
      article_id_on_platform,
      platform_url,
      error_msg,
      error_type: finalErrorType,
    });

    // 2. 只有非重试排队时才更新 task 进度
    if (!retry_queued) {
      const recordResult = await query('SELECT task_id, platform_auth_id FROM publish_record WHERE id = $1', [id]);
      if (recordResult.rows.length === 0) {
        return res.status(404).json({ code: 404, message: 'record 不存在' });
      }
      const { task_id, platform_auth_id } = recordResult.rows[0];
      const completedDelta = status === 'success' ? 1 : 0;
      const failedDelta = status === 'success' ? 0 : 1;
      // v2.5.34：updatePublishTaskStatus 内部已自动判断终态（completed/failed/partial/processing），
      // 不再需要二次查询+设置终态（原逻辑有竞态条件）
      await updatePublishTaskStatus(task_id, 'processing', completedDelta, failedDelta);

      // 4. 兼容旧版 account_health 参数（新版已在 updatePublishRecordResult 内处理）
      if (platform_auth_id && account_health) {
        if (account_health === 'offline') {
          await updatePublishAccountStatus(platform_auth_id, 'expired', 'offline');
        } else if (account_health === 'banned') {
          await updatePublishAccountStatus(platform_auth_id, 'expired', 'banned');
        }
      }
    }

    res.json({ code: 200, data: { ok: true, retry_queued } });

    // v3.8 发布守护：重试结果回调（如果是守护触发的重试，通知守护进程）
    if (status === 'success' || status === 'failed') {
      void handleRetryResult({
        recordId: id,
        status: status === 'success' ? 'success' : 'failed',
        errorMsg: error_msg,
      }).catch((e) => {
        console.error('[Guardian] handleRetryResult 异常:', e.message);
      });
    }

    // v3.8.7 守护进程触发修复：失败时主动触发 handlePublishFailedEvent
    // 原设计仅依赖 Worker 上报 publish_failed 事件到 /flywheel/event-logs，
    // 但桌面端 publishWorker 走 /publish/records/:id/result 路径不上报事件，
    // 导致守护进程"运行中但不工作"。此处补齐触发链路。
    // 注意：retry_queued=true 表示账号失败已自动换号重试，不触发守护（避免重复介入）
    if (!retry_queued && (status === 'failed' || status === 'login_expired' || status === 'banned')) {
      try {
        const recRes = await query(
          'SELECT pr.task_id, pr.platform, pt.user_id FROM publish_record pr JOIN publish_task pt ON pt.id = pr.task_id WHERE pr.id = $1',
          [id]
        );
        if (recRes.rows.length > 0) {
          const { task_id: _tid, platform: recPlatform, user_id: userId } = recRes.rows[0];
          if (userId && userId > 0 && recPlatform) {
            void handlePublishFailedEvent({
              event_type: 'publish_failed',
              message: `[${recPlatform}] record #${id} 发布失败: ${error_msg || ''}`.slice(0, 500),
              data: {
                record_id: id,
                platform: recPlatform,
                error_msg: error_msg || '',
                error_type: finalErrorType || '',
              },
              user_id: userId,
            }).catch((e) => {
              console.error('[Guardian] handlePublishFailedEvent 触发异常:', e.message);
            });
            console.log(`[Guardian] 已从 /publish/records/:id/result 触发守护进程：record=${id} platform=${recPlatform} user=${userId}`);
          }
        }
      } catch (e: any) {
        console.error('[Guardian] 从 result 路由触发守护进程失败:', e.message);
      }
    }
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v1.8.0：按写作任务发布（平台专属文章自动匹配） ============

/**
 * 按写作任务发布：查询该任务下所有平台专属文章（target_platform IS NOT NULL），
 * 为每篇文章创建一个 publish_task（target_platforms = [该文章的平台]）。
 *
 * 适用场景：v1.8.0 平台专属写作引擎产出的文章，每篇已有平台归属。
 * 旧任务（无 target_platforms）走原有 POST /articles/batch-publish 流程。
 *
 * Body: { writing_task_id: number, scheduled_at?: string(ISO) }
 */
router.post('/publish/by-writing-task', async (req: Request, res: Response) => {
  try {
    const callerUserId = getUserId(req);
    const { writing_task_id, scheduled_at, auto_generated, user_id } = req.body;
    if (!writing_task_id) {
      return res.status(400).json({ code: 400, message: 'writing_task_id 必填' });
    }
    // v2.0.9：管理员可通过 user_id 字段为客户创建任务（飞轮守护进程场景）
    let userId = callerUserId;
    if (user_id != null) {
      const requested = Number(user_id);
      if (!Number.isNaN(requested) && requested > 0) {
        const caller = (req as any).user;
        if (caller && caller.level === '1') {
          userId = requested;
        }
      }
    }
    const taskId = Number(writing_task_id);
    const scheduledDate = scheduled_at ? new Date(scheduled_at) : undefined;
    const isAutoGenerated = auto_generated === true;

    // 1. 查询该写作任务下所有平台专属文章
    const articles = await getPlatformArticlesByTask(taskId);
    if (articles.length === 0) {
      return res.status(400).json({
        code: 400,
        message: `写作任务 ${taskId} 下无平台专属文章（target_platform IS NULL）。请用 v1.8.0+ 创建带 target_platforms 的写作任务，或使用 POST /articles/batch-publish 发布通用文章。`,
      });
    }

    // 2. 为每篇文章创建一个 publish_task（target_platforms = [该文章的平台]）
    //    每篇文章已是平台专属，publish_task 单平台发布
    //    v1.8.4：一次 by-writing-task 调用共享一个 batch_id，用于一级聚合视图按批次分组
    const batchId = crypto.randomUUID();
    const createdTasks: { article_id: number; platform: string; publish_task_id: number; title: string }[] = [];
    const skipped: { article_id: number; platform: string; reason: string }[] = [];
    for (const article of articles) {
      const platform = article.target_platform;
      if (!platform) {
        skipped.push({ article_id: article.id, platform: '', reason: 'target_platform 为空' });
        continue;
      }
      try {
        const { taskId: publishTaskId, skipped: taskSkipped } = await createPublishTask({
          user_id: userId,
          article_id: article.id,
          target_platforms: [platform],
          scheduled_at: scheduledDate,
          batch_id: batchId,
          auto_generated: isAutoGenerated,
        });
        for (const s of taskSkipped) {
          skipped.push({ article_id: article.id, platform, reason: s.reason });
        }
        createdTasks.push({ article_id: article.id, platform, publish_task_id: publishTaskId, title: article.title });
      } catch (err: any) {
        skipped.push({ article_id: article.id, platform, reason: err?.message || String(err) });
      }
    }

    // v2.4.0：推送发布任务创建事件
    if (createdTasks.length > 0) {
      wsBroadcast('publish_task_changed', {
        taskId,
        userId,
        action: 'created',
        count: createdTasks.length,
      }, userId);
    }
    res.json({
      code: 200,
      data: {
        writing_task_id: taskId,
        batch_id: batchId,
        total_articles: articles.length,
        created_publish_tasks: createdTasks.length,
        skipped,
        created_tasks: createdTasks,
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 自媒体账号管理 ============

router.get('/publish-accounts', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const userLevel = String((req as any).user?.level ?? '');
    const userRole = String((req as any).user?.role ?? '');
    // v2.5.36：数据隔离 - 代理账号（level != '1' 或 role='agent'）只能看自己的私有账号
    // v3.6：客户角色同样按代理逻辑做数据隔离
    // 管理端创建的公共池账号（user_id IS NULL）对代理不可见
    const isAgent = userLevel !== '1' && (userRole === 'agent' || userRole === 'customer');
    // v2.12.0 P4：小红书板块按「小红书客户」隔离账号池（与 GEO 的 user_id 池互不可见）
    const xhsCustomerId = req.query.xhs_customer_id ? Number(req.query.xhs_customer_id) : undefined;
    // v2.12.0 P4：可选按账号类型过滤（brand 蓝V官号 / creator 种草达人）
    const rawType = String(req.query.xhs_account_type || '');
    const xhsAccountType = ['brand', 'creator'].includes(rawType) ? (rawType as 'brand' | 'creator') : undefined;
    if (xhsCustomerId) {
      const customer = await getXhsCustomerById(xhsCustomerId);
      if (!customer || Number(customer.owner_user_id) !== userId) {
        return res.status(404).json({ code: 404, message: '客户不存在' });
      }
      const list = await getPublishAccounts(userId, 'all', undefined, xhsCustomerId, xhsAccountType);
      res.json({ code: 200, data: list });
      return;
    }
    let poolType = (req.query.pool_type as string) || 'all';
    let customerId = req.query.customer_id ? Number(req.query.customer_id) : undefined;
    if (isAgent) {
      // 强制只看自己的私有账号
      poolType = 'private';
      customerId = userId;
    }
    const list = await getPublishAccounts(
      userId,
      poolType as 'public' | 'private' | 'all',
      customerId,
    );
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// v1.5.6：健康巡检批量拉取（桌面端 healthCheckRunner 调用）
// 返回所有有 storage_state 的发布账号 + 各平台 step_list 的 login_check 配置 + 代理信息
// 桌面端用 Playwright 逐个检测登录态后，通过 POST /publish-accounts/:id/check-login 回传结果
router.get('/publish-accounts/health-check-batch', async (req: Request, res: Response) => {
  try {
    // 1. 查询所有有 storage_state 的发布账号
    const accountResult = await query(
      `SELECT pa.id, pa.platform, pa.account_name, pa.storage_state,
              pa.status, pa.health_status, pa.expires_at, pa.proxy_id
       FROM platform_auth pa
       WHERE pa.platform_type IN ('publish', 'both')
         AND pa.storage_state IS NOT NULL
       ORDER BY pa.platform ASC, pa.created_at DESC`
    );
    const accounts = accountResult.rows;
    if (accounts.length === 0) {
      res.json({ code: 200, data: [] });
      return;
    }

    // 2. 批量查询各平台 step_list 的 login_check 配置（按 platform 去重缓存，避免 N+1）
    const platformSet = new Set(accounts.map((a: any) => a.platform));
    const stepListMap = new Map<string, any>();
    for (const platform of platformSet) {
      try {
        const sl = await getStepListByPlatform(platform);
        if (sl && sl.step_list) {
          stepListMap.set(platform, {
            login_check_url: sl.step_list.login_check_url,
            login_check_selector: sl.step_list.login_check_selector,
            logout_keywords: sl.step_list.logout_keywords,
            is_placeholder: sl.step_list.is_placeholder || false,
          });
        }
      } catch (e: any) {
        console.warn(`[HealthCheck] 获取 ${platform} step_list 失败:`, e.message);
      }
    }

    // 3. 批量查询代理信息（解密密码）
    const proxyIds = [...new Set(accounts.map((a: any) => a.proxy_id).filter(Boolean))];
    const proxyMap = new Map<number, any>();
    if (proxyIds.length > 0) {
      const proxyResult = await query(
        `SELECT id, name, endpoint, username, password, region, proxy_type
         FROM proxy_pool WHERE id = ANY($1::int[])`,
        [proxyIds]
      );
      for (const row of proxyResult.rows) {
        let password = row.password;
        try { if (password) password = decrypt(password); } catch {}
        proxyMap.set(row.id, {
          id: row.id,
          name: row.name,
          endpoint: row.endpoint,
          username: row.username,
          password,
          region: row.region,
          proxy_type: row.proxy_type,
        });
      }
    }

    // 4. 组装返回数据（过滤掉无 login_check_url 的账号，无法检测）
    const batch = accounts
      .map((a: any) => {
        const stepListInfo = stepListMap.get(a.platform);
        if (!stepListInfo || !stepListInfo.login_check_url) return null;
        return {
          id: a.id,
          platform: a.platform,
          account_name: a.account_name,
          storage_state: a.storage_state,
          status: a.status,
          health_status: a.health_status,
          expires_at: a.expires_at,
          login_check: stepListInfo,
          proxy: a.proxy_id ? proxyMap.get(a.proxy_id) || null : null,
        };
      })
      .filter(Boolean);

    console.log(`[HealthCheck] 批量拉取: ${accounts.length} 个账号，${batch.length} 个可检测（有 login_check_url）`);
    res.json({ code: 200, data: batch });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/publish-accounts', async (req: Request, res: Response) => {
  try {
    const { platform, account_name, storage_state, avatar_url, expires_at, pool_type, customer_id, proxy_id,
            xhs_customer_id, xhs_account_type } = req.body;
    if (!platform || !account_name || !storage_state) {
      return res.status(400).json({ code: 400, message: 'platform, account_name, storage_state 必填' });
    }
    // v2.5.36：数据隔离 - 代理账号（role='agent'）只能创建私有账号，强制 user_id = 自己
    // v3.6：客户角色同样按代理逻辑做数据隔离
    const callerUserId = getUserId(req);
    const userLevel = String((req as any).user?.level ?? '');
    const userRole = String((req as any).user?.role ?? '');
    const isAgent = userLevel !== '1' && (userRole === 'agent' || userRole === 'customer');
    // v2.12.0 P4：小红书账号归属「小红书客户」，user_id 留空（避免与 GEO 的 user_id 池混用）
    if (xhs_customer_id) {
      const xhsCustomer = await getXhsCustomerById(Number(xhs_customer_id));
      if (!xhsCustomer || Number(xhsCustomer.owner_user_id) !== callerUserId) {
        return res.status(404).json({ code: 404, message: '客户不存在' });
      }
      // v2.12.0 P4：账号类型（蓝V官号 / 种草达人），一个客户可同时拥有两种账号池
      const type = String(xhs_account_type || '');
      if (!['brand', 'creator'].includes(type)) {
        return res.status(400).json({ code: 400, message: 'xhs_account_type 仅支持 brand（蓝V官号）/ creator（种草达人）' });
      }
      const xhsAccountId = await createPublishAccount({
        user_id: null,
        platform,
        account_name,
        storage_state,
        avatar_url,
        expires_at,
        xhs_customer_id: Number(xhs_customer_id),
        xhs_account_type: type as 'brand' | 'creator',
      });
      if (proxy_id) {
        await query('UPDATE platform_auth SET proxy_id = $1 WHERE id = $2', [proxy_id, xhsAccountId]);
      }
      return res.json({ code: 200, data: { id: xhsAccountId } });
    }
    let userId: number | null;
    if (isAgent) {
      // 代理创建的账号强制归属自己，不允许创建公共池账号
      userId = callerUserId;
    } else {
      // 管理员：公共池 user_id=null；私有池 user_id=customer_id
      userId = pool_type === 'public' ? null : (customer_id ? Number(customer_id) : callerUserId);
    }
    const id = await createPublishAccount({
      user_id: userId,
      platform,
      account_name,
      storage_state,
      avatar_url,
      expires_at,
    });
    // 绑定代理（可选）
    if (proxy_id) {
      await query('UPDATE platform_auth SET proxy_id = $1 WHERE id = $2', [proxy_id, id]);
    }
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/publish-accounts/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { storage_state, status, health_status, proxy_id, account_name, avatar_url, expires_at, publish_daily_limit, publish_mode, publish_interval_sec, publish_retry_max, xhs_account_type } = req.body;
    if (storage_state) {
      await updatePublishAccountStorageState(id, storage_state, expires_at);
    } else if (expires_at !== undefined) {
      // 单独更新 expires_at（健康巡检回传）
      await query('UPDATE platform_auth SET expires_at = $1 WHERE id = $2', [expires_at || null, id]);
    }
    if (status && health_status) {
      await updatePublishAccountStatus(id, status, health_status);
    }
    // 更新代理绑定（支持 null 解绑）
    if (proxy_id !== undefined) {
      await query('UPDATE platform_auth SET proxy_id = $1 WHERE id = $2', [proxy_id || null, id]);
    }
    // v1.5.5：支持双击编辑账号名和头像
    if (account_name !== undefined) {
      await query('UPDATE platform_auth SET account_name = $1 WHERE id = $2', [account_name, id]);
    }
    if (avatar_url !== undefined) {
      await query('UPDATE platform_auth SET avatar_url = $1 WHERE id = $2', [avatar_url || null, id]);
    }
    // v1.9.0：支持设置发布日限额和发布模式（publish=不通知粉丝，mass=群发）
    if (publish_daily_limit !== undefined) {
      const limit = Number(publish_daily_limit);
      if (!Number.isFinite(limit) || limit < 1 || limit > 9999) {
        return res.status(400).json({ code: 400, message: 'publish_daily_limit 必须是 1-9999 之间的整数' });
      }
      await query('UPDATE platform_auth SET publish_daily_limit = $1 WHERE id = $2', [limit, id]);
    }
    if (publish_mode !== undefined) {
      const mode = String(publish_mode).toLowerCase();
      if (!['publish', 'mass'].includes(mode)) {
        return res.status(400).json({ code: 400, message: 'publish_mode 必须是 publish 或 mass' });
      }
      await query('UPDATE platform_auth SET publish_mode = $1 WHERE id = $2', [mode, id]);
    }
    // v1.10：账号级发布间隔与重试上限
    if (publish_interval_sec !== undefined) {
      const sec = Number(publish_interval_sec);
      if (!Number.isFinite(sec) || sec < 0 || sec > 86400) {
        return res.status(400).json({ code: 400, message: 'publish_interval_sec 必须是 0-86400 之间的整数' });
      }
      await query('UPDATE platform_auth SET publish_interval_sec = $1 WHERE id = $2', [Math.round(sec), id]);
    }
    if (publish_retry_max !== undefined) {
      const retry = Number(publish_retry_max);
      if (!Number.isFinite(retry) || retry < 0 || retry > 10) {
        return res.status(400).json({ code: 400, message: 'publish_retry_max 必须是 0-10 之间的整数' });
      }
      await query('UPDATE platform_auth SET publish_retry_max = $1 WHERE id = $2', [Math.round(retry), id]);
    }
    // v2.12.0 P4：小红书账号类型（蓝V官号 / 种草达人），用于给历史账号补标记
    if (xhs_account_type !== undefined) {
      const type = String(xhs_account_type || '');
      if (type && !['brand', 'creator'].includes(type)) {
        return res.status(400).json({ code: 400, message: 'xhs_account_type 仅支持 brand / creator' });
      }
      await query('UPDATE platform_auth SET xhs_account_type = $1 WHERE id = $2', [type || null, id]);
    }
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.delete('/publish-accounts/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    // v2.5.36：数据隔离 - 代理账号只能删除自己的账号
    // v3.6：客户角色同样按代理逻辑做数据隔离
    const callerUserId = getUserId(req);
    const userLevel = String((req as any).user?.level ?? '');
    const userRole = String((req as any).user?.role ?? '');
    const isAgent = userLevel !== '1' && (userRole === 'agent' || userRole === 'customer');
    if (isAgent) {
      // 校验该账号是否属于当前代理
      const acct = await query('SELECT user_id FROM platform_auth WHERE id = $1', [id]);
      if (!acct.rows[0] || String(acct.rows[0].user_id) !== String(callerUserId)) {
        return res.status(403).json({ code: 403, message: '无权删除此账号' });
      }
    }
    await deletePublishAccount(id);
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/publish-accounts/:id/health', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const account = await getPublishAccountById(id);
    if (!account) {
      return res.status(404).json({ code: 404, message: '账号不存在' });
    }
    // 最近 7 天发布成功率统计
    const statsResult = await query(
      `SELECT
         COUNT(*) FILTER (WHERE pr.status = 'success') as success_count,
         COUNT(*) FILTER (WHERE pr.status = 'failed') as failed_count,
         COUNT(*) FILTER (WHERE pr.status IN ('success', 'failed')) as total_count,
         MAX(pr.published_at) as last_publish_time
       FROM publish_record pr
       WHERE pr.platform_auth_id = $1
         AND pr.create_time >= NOW() - INTERVAL '7 days'`,
      [id]
    );
    const stats = statsResult.rows[0];
    const total = Number(stats.total_count);
    const successRate = total > 0 ? Number(stats.success_count) / total : null;
    res.json({
      code: 200,
      data: {
        account_id: id,
        status: account.status,
        health_status: account.health_status,
        success_rate_7d: successRate,
        total_count_7d: total,
        last_publish_time: stats.last_publish_time,
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 桌面端检测登录态后回传结果（不直接检测，由桌面端用 Playwright 执行）
router.post('/publish-accounts/:id/check-login', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { is_logged_in, storage_state } = req.body;
    if (typeof is_logged_in !== 'boolean') {
      return res.status(400).json({ code: 400, message: 'is_logged_in 必填（boolean）' });
    }
    if (is_logged_in) {
      // 登录态有效，刷新 storage_state 并恢复
      if (storage_state) {
        await updatePublishAccountStorageState(id, storage_state);
      } else {
        await updatePublishAccountStatus(id, 'active', 'normal');
      }
    } else {
      // 登录态失效，标记 offline
      await updatePublishAccountStatus(id, 'expired', 'offline');
    }
    res.json({ code: 200, data: { ok: true } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * v3.7.10：云端 Worker 主动刷新登录态后回写 storageState
 *
 * 由 auto-publish-worker 在发布前预检发现登录态失效、但用当前 context 重新访问后
 * cookie 仍有效时调用。回写最新的 storageState + expires_at，并重置 health_status=normal。
 *
 * 认证：X-Worker-Secret（云端 worker 专用，非 JWT）
 */
router.post('/publish-accounts/:id/refresh-storage-state', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const { storage_state, expires_at } = req.body;
    if (!storage_state) {
      return res.status(400).json({ code: 400, message: 'storage_state 必填' });
    }
    // 校验 storage_state 是合法 JSON
    try {
      JSON.parse(typeof storage_state === 'string' ? storage_state : JSON.stringify(storage_state));
    } catch {
      return res.status(400).json({ code: 400, message: 'storage_state 不是合法 JSON' });
    }
    // 更新 storageState + expires_at（updatePublishAccountStorageState 已内置重置 health_status=normal）
    const storageStateStr = typeof storage_state === 'string' ? storage_state : JSON.stringify(storage_state);
    await updatePublishAccountStorageState(id, storageStateStr, expires_at);
    res.json({ code: 200, message: 'storageState 已刷新，账号健康状态已重置为 normal' });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * v3.8.8：云端 Worker 登录态失效时拉取账号最新 storageState
 *
 * 由 auto-publish-worker 在发布前预检发现登录态失效、且 adapter.recoverLogin +
 * 主动刷新均失败后调用。拉取数据库中最新的 storageState（用户可能已通过桌面端 UI
 * 重新登录），让 Worker 重新注入尝试恢复，避免直接报 login_expired 换号。
 *
 * 认证：X-Worker-Secret（云端 worker 专用，非 JWT）
 *
 * 返回：{ code: 200, data: { storage_state, expires_at, health_status } }
 *       账号不存在或无 storage_state 时返回 404/409
 */
router.get('/publish-accounts/:id/storage-state', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const account = await getPublishAccountById(id);
    if (!account) {
      return res.status(404).json({ code: 404, message: '账号不存在' });
    }
    if (!account.storage_state) {
      return res.status(409).json({ code: 409, message: '账号无 storage_state，请先登录' });
    }
    res.json({
      code: 200,
      data: {
        storage_state: account.storage_state,
        expires_at: account.expires_at,
        health_status: account.health_status,
      },
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.0.9：飞轮事件日志（flywheel_event_log） ============
//
// 由桌面端 flywheelDaemon 上报关键事件（tick/AEO完成/自动创建写作任务/
// 自动创建发布任务/错误等），持久化到云端，供前端展示飞轮云端工作日志。
// 与桌面端内存日志不同：云端日志重启不丢失、可跨设备查看。

/**
 * v2.5.29：飞轮"创建"按钮——基于建议来源类型触发自动写作
 *
 * 与飞轮守护进程自动触发不同，此路由复用最新一份周期报告（不重新生成），
 * 按 cloud_api_config.suggestion_source_period_type 配置读取对应类型报告，
 * 调用 autoCreateWritingTasksFromPeriod 走完整 AEO 自动写作链路：
 *   - 任务名按 effectiveSourceType 命名（如"周报驱动写作任务"）
 *   - 消费独立建议池未消费建议
 *   - 按 AeoQuotaConfig 配额创建
 *
 * Body: { user_id: number }  // 客户 ID（管理员为客户触发）
 */
router.post('/flywheel/auto-create-writing', async (req: Request, res: Response) => {
  try {
    const customerId = req.body?.user_id ?? req.query?.customer_id;
    const userId = customerId ? Number(customerId) : getUserId(req);
    if (!userId || userId <= 0) {
      return res.status(400).json({ code: 400, message: 'user_id 必填（客户 ID）' });
    }
    const result = await autoCreateWritingFromLatestPeriod(userId);
    // 广播 writing_task_changed 让前端立即刷新
    wsBroadcast('writing_task_changed', {
      userId,
      action: 'created',
      count: result.createdCount,
      sourceType: result.sourceType,
    }, userId);
    res.json({
      code: 200,
      data: result,
      message: `已基于 ${result.sourceType} 周期报告 #${result.periodReportId} 创建 ${result.createdCount}/${result.quota} 篇写作任务`,
    });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 查询飞轮事件日志
 * Query: user_id? / event_type? / limit? (默认100，上限500) / offset?
 *
 * 管理员可传 user_id 查看指定客户；普通用户只能看自己的日志。
 */
router.get('/flywheel/event-logs', async (req: Request, res: Response) => {
  try {
    const callerUserId = getUserId(req);
    // v2.0.9：管理员可传 user_id 查看指定客户；非管理员强制只看自己
    // v2.1.0：同时支持 customer_id 参数名（与其他内容中枢路由统一）
    let targetUserId: number | null = callerUserId;
    const requestedIdRaw = req.query.user_id ?? req.query.customer_id;
    if (requestedIdRaw != null) {
      const requested = Number(requestedIdRaw);
      if (!Number.isNaN(requested)) {
        // 仅当请求的 userId 等于自己，或自己是管理员时允许
        if (requested === callerUserId) {
          targetUserId = requested;
        } else {
          // 检查是否管理员
          const caller = (req as any).user;
          if (caller && caller.level === '1') {
            targetUserId = requested;
          } else {
            return res.status(403).json({ code: 403, message: '无权查看其他用户的飞轮日志' });
          }
        }
      }
    }
    const eventType = req.query.event_type as string | undefined;
    // v2.5.33：支持多事件类型过滤（逗号分隔），用于自动发布日志窗口
    const eventTypesRaw = req.query.event_types as string | undefined;
    const eventTypes = eventTypesRaw
      ? eventTypesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    // v2.5.33：支持按天数过滤（最近 N 天），用于自动发布日志窗口持久显示一周
    const daysRaw = req.query.days as string | undefined;
    const days = daysRaw ? Number(daysRaw) : undefined;
    const limit = Number(req.query.limit) || 100;
    const offset = Number(req.query.offset) || 0;
    const data = await getFlywheelEventLogs({
      userId: targetUserId,
      eventType: eventType || undefined,
      eventTypes: eventTypes && eventTypes.length > 0 ? eventTypes : undefined,
      days: days && days > 0 ? days : undefined,
      limit,
      offset,
    });
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 上报飞轮事件日志
 *
 * Body: { event_type: string, message: string, data?: any, user_id?: number }
 * user_id 可选，未传则用登录用户 ID（飞轮守护进程已带登录态）。
 */
router.post('/flywheel/event-logs', async (req: Request, res: Response) => {
  try {
    const callerUserId = getUserId(req);
    const { event_type, message, data, user_id } = req.body;
    if (!event_type || !message) {
      return res.status(400).json({ code: 400, message: 'event_type 和 message 必填' });
    }
    let targetUserId: number | null = callerUserId;
    if (user_id != null) {
      const requested = Number(user_id);
      if (!Number.isNaN(requested)) {
        if (requested === callerUserId) {
          targetUserId = requested;
        } else {
          const caller = (req as any).user;
          if (caller && caller.level === '1') {
            targetUserId = requested;
          } else {
            return res.status(403).json({ code: 403, message: '无权为其他用户上报飞轮日志' });
          }
        }
      }
    }
    const id = await createFlywheelEventLog({
      user_id: targetUserId,
      event_type,
      message,
      data,
    });
    res.json({ code: 200, data: { id } });

    // v3.8 发布守护：publish_failed 事件触发后异步分析（不阻塞响应）
    // v3.8.2：仅管理员触发守护（publish_step_list 为全局共享表，代理/客户无权修改）
    if (event_type === 'publish_failed' && targetUserId && targetUserId > 0 && !isAgent(req)) {
      void handlePublishFailedEvent({
        event_type,
        message,
        data,
        user_id: targetUserId,
      }).catch((e) => {
        console.error('[Guardian] handlePublishFailedEvent 异常:', e.message);
      });
    }
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * 清理旧飞轮事件日志（管理员）
 * Query: days? (默认30)
 */
router.delete('/flywheel/event-logs', async (req: Request, res: Response) => {
  try {
    const caller = (req as any).user;
    if (!caller || caller.level !== '1') {
      return res.status(403).json({ code: 403, message: '仅管理员可清理飞轮日志' });
    }
    const days = Math.max(1, Number(req.query.days) || 30);
    const deleted = await cleanOldFlywheelEventLogs(days);
    res.json({ code: 200, data: { deleted } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v3.8 发布守护进程 API ============

// v3.8.2：守护进程 API 仅限管理员访问
// 原因：publish_step_list 为全局共享表（无 user_id 字段），修改会影响所有用户
// 代理/客户不可启用守护，避免越权修改全局发布配置
const requireAdminForGuardian = (req: Request, res: Response, next: any): void => {
  if (isAgent(req)) {
    res.status(403).json({ code: 403, message: '此功能仅限管理员使用' });
    return;
  }
  next();
};

/** 获取守护配置 */
router.get('/guardian/config', requireAdminForGuardian, async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const config = await getGuardianConfig(userId);
    res.json({ code: 200, data: config });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 更新守护配置 */
router.put('/guardian/config', requireAdminForGuardian, async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { enabled, platforms, auto_fix, auto_retry, max_retry_per_record, report_strategy } = req.body;
    await updateGuardianConfig(userId, {
      enabled, platforms, auto_fix, auto_retry, max_retry_per_record, report_strategy,
    });
    const config = await getGuardianConfig(userId);
    res.json({ code: 200, data: config });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 查询守护日志列表 */
router.get('/guardian/logs', requireAdminForGuardian, async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { platform, limit, offset } = req.query;
    const result = await getGuardianLogs({
      userId,
      platform: platform as string | undefined,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
    });
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 查询单条守护日志详情 */
router.get('/guardian/logs/:id', requireAdminForGuardian, async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    const log = await getGuardianLogById(id);
    if (!log) {
      return res.status(404).json({ code: 404, message: '日志不存在' });
    }
    res.json({ code: 200, data: log });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/** 查询某平台 step-list 历史版本（用于回滚） */
router.get('/publish/step-lists/:platform/history', async (req: Request, res: Response) => {
  try {
    const history = await getStepListHistory(req.params.platform, 10);
    res.json({ code: 200, data: history });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 客户列表 ============
// v2.5.36：代理账号只能看自己，管理员可看全部 level='0' 客户
// v3.6：客户角色返回自己（作为单元素列表），前端据此隐藏客户切换 UI
router.get('/customers', authMiddleware, async (req: Request, res: Response) => {
  try {
    // v3.6 客户角色：仅返回自己（客户无客户管理功能，只能服务自己）
    if (isCustomer(req)) {
      const me = getUserId(req);
      const result = await query(
        `SELECT id, username, phone, email, level, create_time
         FROM users
         WHERE id = $1
         ORDER BY id ASC`,
        [me]
      );
      return res.json({ code: 200, data: result.rows });
    }
    // v2.5.37：数据隔离 - 代理返回自己名下的客户（parent_admin_id = 代理 id）
    //   之前错误地返回代理自己（WHERE id = $1），导致飞轮页面 filter level='0' 后为空
    if (isAgent(req)) {
      const me = getUserId(req);
      const result = await query(
        `SELECT id, username, phone, email, level, create_time
         FROM users
         WHERE parent_admin_id = $1 AND level = '2'
         ORDER BY id ASC`,
        [me]
      );
      return res.json({ code: 200, data: result.rows });
    }
    // v2.0.5：过滤 level='1' 的管理员，只返回 level='0' 的真实客户
    const result = await query(
      `SELECT id, username, phone, email, level, create_time
       FROM users
       WHERE level = '0'
       ORDER BY id ASC`,
    );
    res.json({ code: 200, data: result.rows });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 关键词库（按客户过滤） ============

// 蒸馏关键词库（zlgjc 表，userid 字段关联客户）
router.get('/keywords/distilled', async (req: Request, res: Response) => {
  try {
    const customerId = getCustomerId(req);
    const result = await query(
      `SELECT id, value, hxgjc, create_time
       FROM zlgjc
       WHERE userid = $1
       ORDER BY create_time DESC`,
      [String(customerId)]
    );
    res.json({ code: 200, data: result.rows });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 品牌关键词库（pp 表，user_id 字段关联客户）
router.get('/keywords/brand', async (req: Request, res: Response) => {
  try {
    const customerId = getCustomerId(req);
    const result = await query(
      `SELECT id, pp
       FROM pp
       WHERE user_id = $1
       ORDER BY id ASC`,
      [String(customerId)]
    );
    res.json({ code: 200, data: result.rows });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 云接口配置（cloud_api_config） ============
// 单行配置：GET 获取当前用户配置；PUT 创建/更新配置

router.get('/cloud-api', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const config = await getCloudApiConfig(userId);
    res.json({ code: 200, data: config || {} });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

router.put('/cloud-api', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    await upsertCloudApiConfig(userId, req.body || {});
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 云接口配置：测试 OSS 连通性 ============

router.post('/cloud-api/test-oss', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    // 优先用 body 传入的临时配置（未保存时也能测试），否则用已保存的配置
    const body = req.body || {};
    let cfg = await getCloudApiConfig(userId);
    const accessKey = body.aliyun_access_key || cfg?.aliyun_access_key;
    const accessSecret = body.aliyun_access_secret || cfg?.aliyun_access_secret;
    const bucket = body.aliyun_oss_bucket || cfg?.aliyun_oss_bucket;
    const endpoint = (body.aliyun_oss_endpoint || cfg?.aliyun_oss_endpoint || 'oss-cn-hangzhou.aliyuncs.com')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');

    if (!accessKey || !accessSecret) {
      return res.json({ code: 400, success: false, message: '缺少 AccessKey ID 或 AccessKey Secret' });
    }
    if (!bucket) {
      return res.json({ code: 400, success: false, message: '缺少 Bucket 名称' });
    }

    const OSS = (await import('ali-oss')).default;
    const client = new OSS({
      accessKeyId: accessKey,
      accessKeySecret: accessSecret,
      bucket,
      endpoint,
      secure: true,
    });

    // 用 list 列出前 5 个对象验证凭证 + bucket 可访问
    const startTs = Date.now();
    const listResult = await client.list({ 'max-keys': 5 }, {});
    const elapsedMs = Date.now() - startTs;
    const objectCount = listResult.objects?.length || 0;
    res.json({
      code: 200,
      success: true,
      message: `OSS 连接成功（Bucket: ${bucket}, Endpoint: ${endpoint}, ${objectCount} 个对象, 耗时 ${elapsedMs}ms）`,
      data: { bucket, endpoint, objectCount, elapsedMs },
    });
  } catch (err: any) {
    // 解析常见错误，给出友好提示
    let friendly = err.message || '未知错误';
    if (err.code === 'NoSuchBucket' || /NoSuchBucket/i.test(friendly)) {
      friendly = `Bucket 不存在：${err.bucketName || ''}（请确认 Bucket 名称和 Endpoint 地域是否匹配）`;
    } else if (err.code === 'SignatureDoesNotMatch' || /SignatureDoesNotMatch/i.test(friendly)) {
      friendly = 'AccessKey Secret 错误（签名不匹配）';
    } else if (err.code === 'InvalidAccessKeyId' || /InvalidAccessKeyId/i.test(friendly)) {
      friendly = 'AccessKey ID 不存在或已被禁用';
    } else if (err.code === 'AccessDenied' || /AccessDenied/i.test(friendly)) {
      friendly = '访问被拒绝（请检查 RAM 子账号权限，需授予 oss:ListObjects 权限）';
    } else if (err.code === 'ENOTFOUND' || /ENOTFOUND/i.test(friendly)) {
      friendly = `Endpoint 域名无法解析：${err.host || ''}（请检查 Endpoint 是否正确）`;
    } else if (err.code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(friendly)) {
      friendly = '连接被拒绝（请检查 Endpoint 是否正确）';
    }
    res.json({ code: 200, success: false, message: friendly, error: err.code || err.name });
  }
});

// ============ v2.0.0: AEO闭环配额配置 ============

// 获取 AEO 配额配置（支持 ?customer_id=N 管理员模式）
router.get('/aeo-quota', async (req: Request, res: Response) => {
  try {
    const customerId = getCustomerId(req);
    const config = await getAeoQuotaConfig(customerId);
    res.json({ code: 200, data: config || {} });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 更新 AEO 配额配置（支持 ?customer_id=N 管理员模式）
router.put('/aeo-quota', async (req: Request, res: Response) => {
  try {
    const customerId = getCustomerId(req);
    await upsertAeoQuotaConfig(customerId, req.body || {});
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.0.0: 分片级 AEO 报告查询 ============

// 获取分片级 AEO 报告列表（分页）
router.get('/aeo-shard-reports', async (req: Request, res: Response) => {
  try {
    const taskId = req.query.task_id ? Number(req.query.task_id) : undefined;
    // v2.5.36：代理强制按自己的 userId 过滤，忽略 customer_id 和 all 参数
    // 管理员可传 customer_id 看指定客户，或 all=1 看全部
    let userId: string | number | undefined;
    if (isAgent(req)) {
      userId = String(getUserId(req));
    } else if (req.query.customer_id) {
      userId = String(req.query.customer_id);
    } else if (req.query.all === '1' && (req as any).user?.level === '1') {
      userId = undefined;
    } else {
      userId = getCustomerId(req);
    }
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 200) : 50;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const result = await getAeoShardReports(taskId as number | undefined, userId, limit, offset);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取单个分片级 AEO 报告详情
router.get('/aeo-shard-reports/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ code: 400, message: '非法的 ID' });
    }
    const report = await getAeoShardReportById(id);
    if (!report) {
      return res.status(404).json({ code: 404, message: '报告不存在' });
    }
    res.json({ code: 200, data: report });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.0.0: 时间维度报告（周/月报）查询 ============

// 获取周期报告列表（分页，可按 period_type 过滤）
// v2.2.25：支持 start_date/end_date/customer_id 查询参数
//   - customer_id：管理员视角按客户过滤（与 user_id 互斥，优先 customer_id）
//   - start_date/end_date：按 period_start/period_end 日期范围过滤
//     用于日报详情弹窗按 report_date 关联查询同日的 daily 周期报告写作建议
router.get('/aeo-period-reports', async (req: Request, res: Response) => {
  try {
    // v2.5.36：代理强制用自己 userId，管理员可传 customer_id 看指定客户
    const customerId = req.query.customer_id as string | undefined;
    const userId = isAgent(req) ? String(getUserId(req)) : (customerId || String(getUserId(req)));
    const periodType = req.query.period_type as string | undefined;
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 200) : 50;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const startDate = req.query.start_date as string | undefined;
    const endDate = req.query.end_date as string | undefined;
    const result = await getAeoPeriodReports(userId, periodType, limit, offset, startDate, endDate);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取单个周期报告详情
router.get('/aeo-period-reports/:id', async (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ code: 400, message: '非法的 ID' });
    }
    const report = await getAeoPeriodReportById(id);
    if (!report) {
      return res.status(404).json({ code: 404, message: '报告不存在' });
    }
    res.json({ code: 200, data: report });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.3.0: 写作建议池 ============

// 获取写作建议列表（支持按 consumed/source_type 筛选）
router.get('/writing-suggestions', async (req: Request, res: Response) => {
  try {
    // v2.5.36：代理强制用自己 userId，管理员可传 customer_id
    const customerId = req.query.customer_id as string | undefined;
    const userId = isAgent(req) ? getUserId(req) : (customerId ? Number(customerId) : getUserId(req));
    const consumed = req.query.consumed === 'true' ? true : req.query.consumed === 'false' ? false : undefined;
    const sourceType = req.query.source_type as string | undefined;
    const limit = req.query.limit ? Math.min(Number(req.query.limit), 200) : 50;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const result = await getWritingSuggestions(userId, { consumed, sourceType, limit, offset });
    res.json({ code: 200, data: result });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取当前客户建议来源配置（daily/weekly/monthly）
router.get('/aeo-pool-source-type', async (req: Request, res: Response) => {
  try {
    // v2.5.36：代理强制用自己 userId
    const customerId = req.query.customer_id as string | undefined;
    const userId = isAgent(req) ? getUserId(req) : (customerId ? Number(customerId) : getUserId(req));
    const sourceType = await getSuggestionPoolSourceType(userId);
    res.json({ code: 200, data: { suggestion_source_period_type: sourceType } });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 更新建议来源配置
router.put('/aeo-pool-source-type', async (req: Request, res: Response) => {
  try {
    // v2.5.36：代理强制用自己 userId（写越权防护）
    const customerId = req.query.customer_id as string | undefined;
    const userId = isAgent(req) ? getUserId(req) : (customerId ? Number(customerId) : getUserId(req));
    const sourceType = req.body?.suggestion_source_period_type;
    if (!['daily', 'weekly', 'monthly'].includes(sourceType)) {
      return res.status(400).json({ code: 400, message: 'source_type 必须是 daily/weekly/monthly' });
    }
    await setSuggestionPoolSourceType(userId, sourceType);
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ v2.0.1: AEO 数据大屏（按客户聚合） ============

// 获取 AEO 数据大屏数据（一次加载所有图表数据）
router.get('/aeo-dashboard', async (req: Request, res: Response) => {
  try {
    const customerId = getCustomerId(req);
    const days = req.query.days ? Math.min(Math.max(Number(req.query.days), 1), 90) : 30;
    // v2.0.6：是否纳入品牌词任务数据，默认 true
    const includeBrand = req.query.includeBrand !== 'false';
    const data = await getAeoDashboardData(String(customerId), days, includeBrand);
    res.json({ code: 200, data });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// ============ 企业图库（image_library） ============
// 桌面端直传 OSS 后，把图片 URL 记录到云端 image_library 表

// 查询图库（支持按 knowledge_id + image_type 筛选）
router.get('/images', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const knowledgeId = req.query.knowledge_id ? Number(req.query.knowledge_id) : undefined;
    const imageType = req.query.image_type as string | undefined;
    const list = await getImageLibrary(userId, knowledgeId, imageType);
    res.json({ code: 200, data: list });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 获取单张图片
router.get('/images/:id', async (req: Request, res: Response) => {
  try {
    const image = await getImageById(Number(req.params.id));
    if (!image) return res.status(404).json({ code: 404, message: '图片不存在' });
    res.json({ code: 200, data: image });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 创建图片记录（桌面端直传 OSS 成功后调用，记录 URL 等元数据）
router.post('/images', async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { knowledge_id, image_type, url, original_name, file_size, mime_type, width, height, description, tags, sort_order } = req.body;
    if (!url || !image_type) {
      return res.status(400).json({ code: 400, message: 'url 和 image_type 必填' });
    }
    if (!['cover', 'illustration'].includes(image_type)) {
      return res.status(400).json({ code: 400, message: 'image_type 必须是 cover 或 illustration' });
    }
    const id = await createImage({
      user_id: userId, knowledge_id: knowledge_id || null, image_type, url,
      original_name, file_size, mime_type, width, height, description, tags, sort_order,
    });
    res.json({ code: 200, data: { id } });
  } catch (err: any) {
    console.error('[content/images] 创建图片记录失败:', err.message, err.stack);
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 更新图片记录（描述、标签、排序）
router.put('/images/:id', async (req: Request, res: Response) => {
  try {
    await updateImage(Number(req.params.id), req.body || {});
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

// 删除图片记录（只删数据库记录，不删 OSS 文件）
router.delete('/images/:id', async (req: Request, res: Response) => {
  try {
    await deleteImage(Number(req.params.id));
    res.json({ code: 200 });
  } catch (err: any) {
    res.status(500).json({ code: 500, message: err.message });
  }
});

/**
 * v1.8.4：获取文章的兜底封面图
 *
 * 当文章自身 cover_image_url 为空时，从企业图库 image_library 取该文章对应客户的第一张封面图。
 * 关联链路：article.task_id → ai_writing_task.knowledge_id → image_library.knowledge_id
 */
async function getFallbackCoverImage(articleId: number): Promise<string | null> {
  try {
    const result = await query(
      `SELECT il.url
       FROM image_library il
       WHERE il.knowledge_id = (
         SELECT wt.knowledge_id
         FROM article a
         JOIN ai_writing_task wt ON wt.id = a.task_id
         WHERE a.id = $1
       )
       AND il.image_type = 'cover'
       AND il.url IS NOT NULL
       ORDER BY il.id ASC
       LIMIT 1`,
      [articleId]
    );
    return result.rows[0]?.url || null;
  } catch {
    return null;
  }
}

export default router;
