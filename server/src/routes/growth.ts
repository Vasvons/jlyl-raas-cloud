/**
 * 聚量AI获客 · 浏览器闭环 API（v1）
 *
 * 所有接口均需登录；桌面端 Growth Worker 通过本地代理（/jlyl/growth/worker/*）调用。
 */
import { Router, Request, Response } from 'express';
import express from 'express';
import { authMiddleware } from '../auth';
import { query } from '../db';
import {
  listGrowthAccounts,
  getGrowthAccountStorageState,
  getGrowthTestMode,
  setGrowthTestMode,
  requestGrowthAiRefineNow,
  getGrowthIntentRuleConfig,
  evaluateLeadReplySafety,
  saveGrowthIntentRuleConfig,
  testGrowthIntentRules,
  clearGrowthTestData,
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
  getGrowthLeadDailyStats,
  createDmTask,
  createDirectDmTask,
  listDmTasks,
  approveDmTask,
  cancelDmTask,
  retryDmTask,
  dequeueDmTask,
  completeDmTask,
  getDmStats,
  listGrowthLeads,
  getLeadMessages,
  updateGrowthLead,
  createLeadReplyTask,
  listWatchStates,
  updateWatchState,
  dequeueWatchAccount,
  reportWatchInbound,
  completeWatch,
  listGrowthAgents,
  createGrowthAgent,
  updateGrowthAgent,
  deleteGrowthAgent,
  bindAgentAccounts,
  getGrowthAgentForAccount,
  runCommentTaskBatch,
  cancelCommentTaskBatch,
  claimCommentTask,
  listCommentClaims,
  cancelCommentClaim,
  getCommentNodeStats,
  listLeadPool,
  bindLeadWecom,
  syncLeadWecomStatus,
  deletePoolCommentTask,
  getGrowthOverview,
  ensureGrowthDevice,
  listGrowthDevices,
  updateGrowthDevice,
  bindAccountDevice,
  listGrowthActionPolicies,
  updateGrowthActionPolicy,
  getGrowthActionControl,
  resumeGrowthAccountGuard,
  listGrowthLeadTags,
  previewGrowthActivation,
  createGrowthActivationTask,
  runGrowthActivationTask,
  listGrowthActivationTasks,
  getGrowthActivationTaskDetail,
  approveGrowthActivationDms,
  pauseGrowthActivationTask,
  createGrowthExposureTask,
  listGrowthExposureTasks,
  getGrowthExposureTaskDetail,
  pauseGrowthExposureTask,
  resumeGrowthExposureTask,
  deleteGrowthExposureTask,
  dequeueExposureTask,
  claimGrowthExposureAction,
  completeGrowthExposureTask,
} from '../services/growthRepository';
import {
  listComprehensiveTasks,
  getComprehensiveTask,
  saveComprehensiveTask,
  deleteComprehensiveTask,
  setComprehensiveStatus,
  runComprehensiveNode,
  listComprehensiveRuns,
  listComprehensiveOptions,
  listGrowthContentTasks,
  syncGrowthContentTasks,
} from '../services/growthComprehensive';
import { chatCompletion } from '../services/content/aiClient';
import {
  listBusinessCards,
  createBusinessCard,
  updateBusinessCard,
  deleteBusinessCard,
  getBusinessCard,
  getCompanyProfile,
  saveCompanyProfile,
  listPlanCards,
  createPlanCard,
  ensurePresetPlanCards,
  savePlanCardQuickConfig,
  updatePlanCardMeta,
  claimTaskCardsForAgents,
  cancelTaskCardClaim,
  buildBusinessCardDigest,
} from '../services/growthBusinessCards';
import { getDefaultModelConfig, getEnterpriseKnowledges, isUserAgent } from '../repository';
import { decrypt } from '../utils/crypto';
import {
  getWecomConfigRow,
  getWecomConfigPublic,
  saveWecomConfig,
  testWecomConnection,
  syncWecomCustomers,
  listWecomCustomers,
  getWecomCustomerDetail,
  listWecomTags,
  listWelcomeRules,
  saveWelcomeRule,
  deleteWelcomeRule,
  listGroupTasks,
  createGroupTask,
  sendGroupTask,
  listMomentTasks,
  createMomentTask,
  refreshMomentTask,
  getWecomOverview,
  wecomSignature,
  decryptWecomMessage,
  handleWecomCallback,
} from '../services/growthWecom';

import {
  getWecomDealConfig,
  saveWecomDealConfig,
  listWecomConversations,
  getWecomConversationDetail,
  updateWecomCustomerDeal,
  appendWecomMessage,
  createQuoteForCustomer,
  getWecomQuoteDetail,
  createContractForCustomer,
  createMeetingInvite,
  createWecomDirectMessage,
  createAddContactTask,
  listWecomActions,
  getWecomOverviewStats,
  reviewWecomAction,
  cancelWecomAction,
  dequeueApprovedWecomActions,
  completeWecomAction,
  suggestWecomFollowUp,
  createWecomContactWay,
  listWecomOpsRules,
  saveWecomOpsRule,
  deleteWecomOpsRule,
  runSingleWecomOpsRuleNow,
  ingestWecomInboundMessages,
  deleteWecomConversationFull,
  deleteWecomActionRecord,
  listWecomFollowUsers,
} from '../services/growthWecomDeal';
import {
  listBlacklist,
  addBlacklist,
  deleteBlacklist,
  listAuditLogs,
  exportAuditCsv,
  searchGrowthMessages,
  getTakeoverQueue,
  generateGrowthPlan,
  listGrowthPlans,
  getGrowthPlanDetail,
  deleteGrowthPlan,
  runGrowthPlan,
  refreshGrowthPlan,
  listWarmupPlans,
  createWarmupPlan,
  deleteWarmupPlan,
  materializeWarmup,
  getGrowthRoi,
  suggestTitles,
} from '../services/growthAdvanced';

const router = Router();

/* ---------------- 企业微信回调（无登录态，靠 Token 签名校验） ---------------- */

function xmlTag(xml: string, tag: string): string {
  const m = String(xml || '').match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  if (!m) return '';
  return m[1].replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
}

function wecomAesKey(row: any): string {
  if (!row?.aes_key_encrypted) return '';
  try {
    return decrypt(row.aes_key_encrypted);
  } catch {
    return '';
  }
}

router.get('/wecom/callback/:uid', async (req, res) => {
  try {
    const uid = Number(req.params.uid);
    const cfg = await getWecomConfigRow(uid);
    const token = String(cfg?.token || '');
    const aesKey = wecomAesKey(cfg);
    if (!cfg || !token || !aesKey) return res.status(404).send('wecom config not ready');
    const msgSignature = String(req.query.msg_signature || '');
    const timestamp = String(req.query.timestamp || '');
    const nonce = String(req.query.nonce || '');
    const echostr = String(req.query.echostr || '');
    if (!msgSignature || !timestamp || !nonce || !echostr) return res.status(400).send('missing params');
    if (wecomSignature(token, timestamp, nonce, echostr) !== msgSignature) {
      return res.status(401).send('invalid signature');
    }
    res.type('text/plain').send(decryptWecomMessage(aesKey, echostr));
  } catch (err: any) {
    res.status(500).send(err.message || 'callback verify failed');
  }
});

router.post(
  '/wecom/callback/:uid',
  express.text({ type: ['text/xml', 'application/xml', '*/xml'] }),
  async (req, res) => {
    try {
      const uid = Number(req.params.uid);
      const cfg = await getWecomConfigRow(uid);
      const token = String(cfg?.token || '');
      const aesKey = wecomAesKey(cfg);
      if (!cfg || !token || !aesKey) return res.status(404).send('wecom config not ready');
      const msgSignature = String(req.query.msg_signature || '');
      const timestamp = String(req.query.timestamp || '');
      const nonce = String(req.query.nonce || '');
      const rawXml = typeof req.body === 'string' ? req.body : '';
      const encrypted = xmlTag(rawXml, 'Encrypt');
      if (!encrypted) return res.status(400).send('missing encrypt');
      if (wecomSignature(token, timestamp, nonce, encrypted) !== msgSignature) {
        return res.status(401).send('invalid signature');
      }
      const plain = decryptWecomMessage(aesKey, encrypted);
      await handleWecomCallback(uid, plain);
      res.type('text/plain').send('success');
    } catch (err: any) {
      // 回调必须快速返回，失败也返回 200 避免企微重试风暴
      res.type('text/plain').send('success');
    }
  },
);

router.use(authMiddleware);

function getUserId(req: Request): number {
  const user = (req as any).user;
  return Number(user?.id ?? user?.userId ?? 0);
}

function fail(res: Response, message: string, status = 400) {
  res.status(status).json({ code: status, message });
}

/** Worker 设备标识：优先 query.machine_id，其次 X-Device-Id 头 */
function getMachineId(req: Request): string {
  const fromQuery = req.query.machine_id;
  const fromHeader = req.headers['x-device-id'];
  return String(Array.isArray(fromQuery) ? fromQuery[0] : fromQuery || fromHeader || '').slice(0, 128);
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

router.get('/accounts/:id/storage-state', async (req, res) => {
  try {
    const data = await getGrowthAccountStorageState(getUserId(req), Number(req.params.id));
    if (!data) return fail(res, '账号不存在', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/test-mode', async (req, res) => {
  try {
    res.json({ code: 200, data: await getGrowthTestMode(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/test-mode', async (req, res) => {
  try {
    const { test_mode, test_max_comments, ai_intent_enabled } = req.body || {};
    const data = await setGrowthTestMode(getUserId(req), { test_mode, test_max_comments, ai_intent_enabled });
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/intent-rules', async (req, res) => {
  try {
    res.json({ code: 200, data: await getGrowthIntentRuleConfig(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/intent-rules', async (req, res) => {
  try {
    res.json({ code: 200, data: await saveGrowthIntentRuleConfig(getUserId(req), req.body || {}) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/intent-rules/test', async (req, res) => {
  try {
    res.json({ code: 200, data: await testGrowthIntentRules(getUserId(req), req.body || {}) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 业务卡片库（多业务身份）与统一任务计划卡片 ---------------- */

router.get('/business-cards', async (req, res) => {
  try { res.json({ code: 200, data: await listBusinessCards(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/business-cards', async (req, res) => {
  try {
    const r = await createBusinessCard(getUserId(req), req.body || {});
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r.card });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.put('/business-cards/:id', async (req, res) => {
  try {
    const r = await updateBusinessCard(getUserId(req), Number(req.params.id), req.body || {});
    if (!r) return fail(res, '业务卡片不存在', 404);
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r.card });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.delete('/business-cards/:id', async (req, res) => {
  try {
    const ok = await deleteBusinessCard(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '业务卡片不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.get('/company-profile', async (req, res) => {
  try { res.json({ code: 200, data: await getCompanyProfile(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});

router.put('/company-profile', async (req, res) => {
  try {
    const data = await saveCompanyProfile(getUserId(req), req.body || {});
    res.json({ code: 200, data });
  } catch (e: any) {
    fail(res, e.message, 500);
  }
});

router.get('/plan-cards', async (req, res) => {
  try { res.json({ code: 200, data: await listPlanCards(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/plan-cards', async (req, res) => {
  try {
    const b = req.body || {};
    const r = await createPlanCard(getUserId(req), {
      planType: b.planType || b.plan_type,
      name: b.name,
      goal: b.goal,
      category: b.category,
      businessCardId: b.businessCardId || b.business_card_id,
      keyConfig: b.keyConfig || b.key_config || {},
    });
    if ('error' in r) return fail(res, String(r.error));
    const cards = await listPlanCards(getUserId(req));
    res.json({ code: 200, data: { taskId: r.taskId, cards } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/plan-cards/presets', async (req, res) => {
  try {
    const r = await ensurePresetPlanCards(getUserId(req), Boolean(req.body?.force));
    res.json({ code: 200, data: { ...r, cards: await listPlanCards(getUserId(req)) } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/plan-cards/quick-save', async (req, res) => {
  try {
    const b = req.body || {};
    const taskId = Number(b.taskId || b.id);
    if (!taskId) return fail(res, '缺少任务卡片 ID');
    const r = await savePlanCardQuickConfig(getUserId(req), taskId, {
      name: b.name,
      keyConfig: b.keyConfig || b.key_config || {},
      businessCardId: b.businessCardId !== undefined ? b.businessCardId : (b.business_card_id !== undefined ? b.business_card_id : undefined),
      category: b.category,
    });
    if ('error' in r) return fail(res, String(r.error), 404);
    res.json({ code: 200, data: { ok: true, cards: await listPlanCards(getUserId(req)) } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.put('/plan-cards/:id', async (req, res) => {
  try {
    const r = await updatePlanCardMeta(getUserId(req), Number(req.params.id), req.body || {});
    if (!r) return fail(res, '任务计划卡片不存在', 404);
    res.json({ code: 200, data: { ok: true, cards: await listPlanCards(getUserId(req)) } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.get('/task-card-claims', async (req, res) => {
  try { res.json({ code: 200, data: await listPlanCards(getUserId(req)).then((cards) => cards.flatMap((c: any) => c.claims.map((x: any) => ({ ...x, task_id: c.id, task_name: c.name })))) }); } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/task-card-claims', async (req, res) => {
  try {
    const b = req.body || {};
    const r = await claimTaskCardsForAgents(getUserId(req), {
      taskIds: Array.isArray(b.taskIds) ? b.taskIds : (Array.isArray(b.task_ids) ? b.task_ids : []),
      businessCardId: Number(b.businessCardId || b.business_card_id) || 0,
      agentIds: Array.isArray(b.agentIds) ? b.agentIds : (Array.isArray(b.agent_ids) ? b.agent_ids : []),
    });
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: { ...r, cards: await listPlanCards(getUserId(req)) } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/task-card-claims/:id/cancel', async (req, res) => {
  try {
    const r = await cancelTaskCardClaim(getUserId(req), Number(req.params.id));
    if (!r) return fail(res, '领取记录不存在', 404);
    res.json({ code: 200, data: { ok: true, cards: await listPlanCards(getUserId(req)) } });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/test-data/clear', async (req, res) => {
  try {
    const data = await clearGrowthTestData(getUserId(req));
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/accounts', async (req, res) => {
  try {
    const { account_name, storage_state, avatar_url, expires_at, platform, machine_id } = req.body || {};
    if (!storage_state) return fail(res, '缺少登录态 storage_state');
    const platformKey = platform === 'xhs' ? 'xhs' : platform === 'sph' ? 'sph' : 'dy';
    const defaultName = platformKey === 'xhs' ? '小红书账号' : platformKey === 'sph' ? '视频号账号' : '抖音账号';
    const result = await createGrowthAccount(getUserId(req), {
      platform: platformKey,
      account_name: account_name || defaultName,
      storage_state,
      avatar_url,
      expires_at,
      machine_id: machine_id ? String(machine_id).slice(0, 128) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result.account });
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
    const result = await deleteGrowthAccount(getUserId(req), Number(req.params.id));
    if (!result.found) return fail(res, '账号不存在', 404);
    res.json({ code: 200, data: { deleted: true, downgraded: result.downgraded } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 运行设备（每台电脑的账号上限） ---------------- */

router.get('/devices', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthDevices(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/devices/register', async (req, res) => {
  try {
    const { machine_id, device_name, machine_info } = req.body || {};
    const machineId = String(machine_id || '').slice(0, 128);
    if (!machineId) return fail(res, '缺少 machine_id');
    const device = await ensureGrowthDevice(getUserId(req), machineId, device_name, machine_info);
    res.json({ code: 200, data: device });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/devices/heartbeat', async (req, res) => {
  try {
    const { machine_id, machine_info } = req.body || {};
    const machineId = String(machine_id || '').slice(0, 128);
    if (!machineId) return fail(res, '缺少 machine_id');
    const device = await ensureGrowthDevice(getUserId(req), machineId, undefined, machine_info);
    res.json({ code: 200, data: { id: device.id, last_heartbeat_at: device.last_heartbeat_at } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/devices/:id', async (req, res) => {
  try {
    const result = await updateGrowthDevice(getUserId(req), Number(req.params.id), req.body || {});
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result.device });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/accounts/:id/device', async (req, res) => {
  try {
    const machineId = req.body?.machine_id ? String(req.body.machine_id).slice(0, 128) : null;
    const result = await bindAccountDevice(getUserId(req), Number(req.params.id), machineId);
    if ('error' in result) return fail(res, String(result.error || '绑定失败'));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 业务员智能体 ---------------- */

router.get('/agents', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthAgents(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/agents', async (req, res) => {
  try {
    const { name } = req.body || {};
    if (!name || !String(name).trim()) return fail(res, '请填写业务员名称');
    const agent = await createGrowthAgent(getUserId(req), { ...req.body, name: String(name).trim() });
    res.json({ code: 200, data: agent });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/agents/:id', async (req, res) => {
  try {
    const agent = await updateGrowthAgent(getUserId(req), Number(req.params.id), req.body || {});
    if (!agent) return fail(res, '业务员不存在', 404);
    res.json({ code: 200, data: agent });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/agents/:id', async (req, res) => {
  try {
    const ok = await deleteGrowthAgent(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '业务员不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/agents/:id/accounts', async (req, res) => {
  try {
    const { account_ids } = req.body || {};
    const result = await bindAgentAccounts(getUserId(req), Number(req.params.id), account_ids || []);
    if ('error' in result) return fail(res, String(result.error || '保存失败'), 404);
    res.json({ code: 200, data: result });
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
      comments_per_video, ai_profile, account_id, agent_id, max_comments, auto_dm,
      filters, require_confirm,
    } = req.body || {};
    if (!name || !String(name).trim()) return fail(res, '请填写任务名称');
    const type = target_type || 'search';
    if (type === 'video' && !target_url) return fail(res, '请填写目标视频链接');
    if (type === 'account') {
      const bm = Array.isArray(benchmarks) ? benchmarks.filter((x: any) => String(x || '').trim()) : [];
      if (bm.length === 0) return fail(res, '请至少填写一个监控账号（主页链接、昵称或抖音号）');
    }
    if (type === 'search') {
      const kw = Array.isArray(keywords) ? keywords.filter(Boolean) : [];
      const bm = Array.isArray(benchmarks) ? benchmarks.filter(Boolean) : [];
      if (kw.length === 0 && bm.length === 0) return fail(res, '请至少填写一个关键词或对标账号');
    }
    const result = await createCommentTask(userId, {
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
      agent_id: agent_id ? Number(agent_id) : undefined,
      max_comments: max_comments ? Number(max_comments) : undefined,
      auto_dm: auto_dm !== false,
      filters: filters && typeof filters === 'object' ? filters : undefined,
      require_confirm: require_confirm === true,
    });
    if ('error' in result) return fail(res, String(result.error || '创建失败'));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* 业务员批量任务：整体启动 / 取消 */
router.post('/comment-tasks/batch/:batchId/run', async (req, res) => {
  try {
    const tasks = await runCommentTaskBatch(getUserId(req), String(req.params.batchId));
    if (tasks.length === 0) return fail(res, '该批次没有可启动的任务');
    res.json({ code: 200, data: tasks });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comment-tasks/batch/:batchId/cancel', async (req, res) => {
  try {
    const tasks = await cancelCommentTaskBatch(getUserId(req), String(req.params.batchId));
    if (tasks.length === 0) return fail(res, '该批次没有可取消的任务');
    res.json({ code: 200, data: tasks });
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

/** v3.0 领取任务模板：模板可复用，同一模板可被多个业务员/账号分别领取 */
router.post('/comment-tasks/:id/claim', async (req, res) => {
  try {
    const { agent_id, account_ids, max_comments, intent_levels, comment_days } = req.body || {};
    if (!agent_id) return fail(res, '请选择业务员');
    const result = await claimCommentTask(
      getUserId(req),
      Number(req.params.id),
      Number(agent_id),
      Array.isArray(account_ids) ? account_ids.map(Number).filter(Boolean) : undefined,
      {
        max_comments: max_comments !== undefined ? Number(max_comments) : undefined,
        intent_levels: Array.isArray(intent_levels) ? intent_levels.map(String) : undefined,
        comment_days: comment_days !== undefined ? Number(comment_days) : undefined,
      },
    );
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/** 删除评论任务模板：存在未完成领取时禁止删除 */
router.delete('/comment-tasks/:id', async (req, res) => {
  try {
    const ok = await deletePoolCommentTask(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '任务不存在或仍被业务员执行中，无法删除');
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 评论领取记录 / 节点统计 ---------------- */

router.get('/comment-claims', async (req, res) => {
  try {
    const list = await listCommentClaims(getUserId(req), {
      machineId: req.query.machine_id ? String(req.query.machine_id) : undefined,
      agentId: req.query.agent_id ? Number(req.query.agent_id) : undefined,
      taskId: req.query.task_id ? Number(req.query.task_id) : undefined,
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comment-claims/:id/cancel', async (req, res) => {
  try {
    const claim = await cancelCommentClaim(getUserId(req), Number(req.params.id));
    if (!claim) return fail(res, '领取记录不存在或已完成', 404);
    res.json({ code: 200, data: claim });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/comment-node-stats', async (req, res) => {
  try {
    res.json({
      code: 200,
      data: await getCommentNodeStats(
        getUserId(req),
        String(req.query.machine_id || ''),
        req.query.scope === 'all' ? 'all' : 'local',
      ),
    });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 运行看板 ---------------- */

router.get('/overview', async (req, res) => {
  try {
    res.json({ code: 200, data: await getGrowthOverview(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 评论 ---------------- */

router.get('/comments', async (req, res) => {
  try {
    const list = await listComments(getUserId(req), {
      taskId: req.query.taskId ? Number(req.query.taskId) : undefined,
      accountId: req.query.accountId ? Number(req.query.accountId) : undefined,
      agentId: req.query.agentId ? Number(req.query.agentId) : undefined,
      level: req.query.level ? String(req.query.level) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      date: req.query.date ? String(req.query.date) : undefined,
      groupByLead: req.query.groupByLead === 'true' || req.query.groupByLead === '1',
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/lead-daily-stats', async (req, res) => {
  try {
    const data = await getGrowthLeadDailyStats(getUserId(req), req.query.month ? String(req.query.month) : undefined);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comments/ai-refine', async (req, res) => {
  try {
    const { ids, limit, force } = req.body || {};
    const data = await requestGrowthAiRefineNow(getUserId(req), { ids, limit, force });
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

// v2.24.2 业务员人设 AI 话术生成（首次私信草稿 / 已有会话回复，纯生成不入队）
router.post('/ai/dm-draft', async (req, res) => {
  try {
    const userId = getUserId(req);
    const commentId = Number(req.body?.comment_id || 0) || 0;
    const leadId = Number(req.body?.lead_id || 0) || 0;
    let lead: any = null;
    let comment: any = null;

    if (leadId) {
      const r = await query('SELECT * FROM growth_lead WHERE id = $1 AND user_id = $2', [leadId, userId]);
      lead = r.rows[0] || null;
      if (!lead) return fail(res, '线索不存在', 404);
      if (lead.comment_id) {
        const cr = await query('SELECT id, author_name, content, demand_summary, source_keyword FROM growth_comment WHERE id = $1 AND user_id = $2', [lead.comment_id, userId]);
        comment = cr.rows[0] || null;
      }
    } else if (commentId) {
      const cr = await query(
        'SELECT id, account_id, author_name, author_profile_url, content, demand_summary, matched_keywords, source_keyword FROM growth_comment WHERE id = $1 AND user_id = $2',
        [commentId, userId],
      );
      comment = cr.rows[0] || null;
      if (!comment) return fail(res, '评论不存在', 404);
      const lr = await query(
        `SELECT * FROM growth_lead
         WHERE user_id = $2 AND (
           comment_id = $1
           OR ($3::text <> '' AND profile_url = $3)
         )
         ORDER BY (comment_id = $1) DESC, updated_at DESC NULLS LAST, id DESC
         LIMIT 1`,
        [commentId, userId, String(comment.author_profile_url || '')],
      );
      lead = lr.rows[0] || null;
    } else {
      return fail(res, '请提供 comment_id 或 lead_id', 400);
    }

    const accountId = Number(lead?.account_id || comment?.account_id || req.body?.account_id || 0) || 0;
    const [defaultCfg, agentIsAgent, companyProfile, agent] = await Promise.all([
      getDefaultModelConfig(userId),
      isUserAgent(userId),
      getCompanyProfile(userId),
      accountId ? getGrowthAgentForAccount(userId, accountId) : Promise.resolve(null),
    ]);
    // 代理严格只用自有模型；非代理（管理员/客户）默认模型本身已用共享池时，允许回退其它启用的共享模型
    const allowSharedPool = !agentIsAgent;
    const extraModels = await query(
      `SELECT id, model_name, api_key_encrypted, base_url
       FROM ai_model_config
       WHERE is_active = true
         AND (user_id = $1 OR ($2::boolean = true AND user_id IS NULL))
         AND api_key_encrypted IS NOT NULL AND api_key_encrypted != ''
         AND base_url IS NOT NULL AND base_url != ''
         AND base_url LIKE '%/chat/completions%'
       ORDER BY (user_id = $1) DESC NULLS LAST, use_for_collect DESC NULLS LAST, update_time DESC NULLS LAST, id DESC
       LIMIT 12`,
      [userId, allowSharedPool],
    );

    // 严格只用当前用户自有模型（不跨代理共享 KEY）：默认模型优先，欠费/失败时回退同账号其它已配置模型
    const candidates: Array<{ model_name: string; base_url: string; apiKey: string }> = [];
    const seenModelKey = new Set<string>();
    const pushCandidate = (row: any) => {
      if (!row?.api_key_encrypted || !row?.base_url || !row?.model_name) return;
      let apiKey = '';
      try { apiKey = decrypt(row.api_key_encrypted); } catch { apiKey = ''; }
      if (!apiKey) return;
      const sig = `${row.base_url}|${row.model_name}|${apiKey.slice(-6)}`;
      if (seenModelKey.has(sig)) return;
      seenModelKey.add(sig);
      candidates.push({ model_name: row.model_name, base_url: row.base_url, apiKey });
    };
    pushCandidate(defaultCfg);
    for (const row of extraModels.rows) pushCandidate(row);
    if (candidates.length === 0) {
      return fail(res, '未配置可用 AI 模型，请先在模型配置中添加有效 KEY', 400);
    }

    let bizCard: any = null;
    if (agent?.business_card_id) {
      try { bizCard = await getBusinessCard(userId, Number(agent.business_card_id)); } catch { bizCard = null; }
    }
    let legacyKnowledge: any[] = [];
    if (!bizCard && agent?.bind_knowledge !== false) {
      try { legacyKnowledge = await getEnterpriseKnowledges(userId); } catch { legacyKnowledge = []; }
    }
    const bizDigest = buildBusinessCardDigest(bizCard, companyProfile);
    const legacyDigest = !bizCard && legacyKnowledge.length ? buildKnowledgeDigest(legacyKnowledge) : '';
    const digest = [bizDigest, legacyDigest].filter(Boolean).join('\n\n') || '（暂未绑定业务卡片，保持通用礼貌，不编造具体参数或价格）';

    const agentStyles = Array.isArray(agent?.style) ? agent.style.filter(Boolean).join('、') : '';
    const agentPersona = [
      agent ? `你扮演的业务员：${agent.name}${agent.role ? `（${agent.role}）` : ''}` : '你扮演一名经验丰富、真诚亲切的企业业务员',
      agentStyles ? `说话风格：${agentStyles}` : '说话风格：自然、真诚、接地气、像真人聊天',
      agent?.limits ? `能力边界与红线：${agent.limits}` : '',
    ].filter(Boolean).join('\n');

    let recentMessages: Array<{ direction: string; content: string }> = [];
    if (lead?.id) {
      const mr = await query(
        'SELECT direction, content FROM growth_message WHERE lead_id = $1 AND user_id = $2 ORDER BY sent_at DESC, id DESC LIMIT 12',
        [lead.id, userId],
      );
      recentMessages = mr.rows.reverse();
    }
    const dialogText = recentMessages.map((m) => `${m.direction === 'out' ? '我方' : '对方'}：${m.content}`).join('\n');
    const isLeadReply = Boolean(lead && (dialogText || req.body?.mode === 'lead_reply'));

    const system = [
      agentPersona,
      isLeadReply
        ? '任务：根据对方评论和最近的私信聊天记录，以该业务员的口吻写下一句自然的私信回复话术。'
        : '任务：对方刚在视频下留了评论，以该业务员的口吻写第一条主动私信触达的开场白，要像刷到评论后真人随手发出的私信，不像群发广告。',
      '要求：',
      '1. 先接住对方评论/上句话里的具体关注点或需求，再自然带出你能提供的帮助，不要上来就硬推产品。',
      '2. 口语化、简短精炼（45~90字），最多带1个轻量问题或邀请对方说需求/留手机号详聊；不要每句都机械索要电话。',
      '3. 安全红线：绝不主动发我方微信号、手机号、二维码、链接；绝不说“加微信/加V/扫码”；绝不索要对方微信号（如需深入沟通可自然邀请留“手机号/电话”）。',
      '4. 不编造精确报价、不承诺无法兑现的效果。',
      `5. 业务资料参考：\n${digest}`,
      '只输出这一条话术正文本身，不要引号、不要“话术：”等任何前缀、不要任何解释说明。',
    ].join('\n');

    const userPrompt = [
      `对方昵称：${lead?.user_name || comment?.author_name || '抖音用户'}`,
      (lead?.comment_content || comment?.content) ? `对方评论：${lead?.comment_content || comment?.content}` : '',
      (lead?.demand_summary || comment?.demand_summary) ? `意向/需求摘要：${lead?.demand_summary || comment?.demand_summary}` : '',
      (comment?.source_keyword || lead?.source_keyword) ? `业务方向参考：${comment?.source_keyword || lead?.source_keyword}` : '',
      dialogText ? `最近私信对话：\n${dialogText}` : '',
      isLeadReply ? '请写出下一句回复话术正文：' : '请写出第一条私信开场白话术正文：',
    ].filter(Boolean).join('\n\n');

    const cleanDraft = (raw: string) => String(raw || '')
      .trim()
      .replace(/^(话术|回复|私信话术|开场白)\s*[:：]\s*/i, '')
      .replace(/^["「『]+|["」』]+$/g, '')
      .trim();

    let draft = '';
    const errs: string[] = [];
    const startedAt = Date.now();
    const tryList = candidates.slice(0, 4);
    for (const cand of tryList) {
      if (Date.now() - startedAt > 80000) break;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (Date.now() - startedAt > 80000) break;
        try {
          const result = await chatCompletion({
            baseUrl: cand.base_url,
            apiKey: cand.apiKey,
            model: cand.model_name,
            messages: [
              { role: 'system', content: attempt === 0 ? system : `${system}\n注意：上一版触发了联系方式安全红线，请严格重写，去掉任何微信/链接/加V表达。` },
              { role: 'user', content: userPrompt },
            ],
            temperature: 0.65,
            maxTokens: 260,
            timeout: 18000,
          });
          const txt = cleanDraft(result.content || '').slice(0, 240);
          if (txt && evaluateLeadReplySafety(txt).safe) {
            draft = txt;
            break;
          }
          if (!txt) errs.push(`${cand.model_name}: 返回内容为空`);
        } catch (err: any) {
          const status = err?.response?.status || err?.status || '';
          const detail = err?.response?.data?.error?.message || err?.message || '模型调用异常';
          const brief = String(detail).replace(/\(request_id:[^)]*\)?/gi, '').trim().slice(0, 50);
          errs.push(`${cand.model_name}: ${status ? status + ' ' : ''}${brief}`);
          break;
        }
      }
      if (draft) break;
    }
    const lastError = errs.slice(0, 3).join('；');
    if (!draft) {
      return fail(res, `AI 话术生成失败：${lastError || '模型未返回有效内容'}。请检查模型 KEY 余额（当前默认模型若提示 402 即为账户欠费）或在模型配置中更换可用模型`, 502);
    }
    res.json({ code: 200, data: { draft, agent_name: agent?.name || null, mode: isLeadReply ? 'lead_reply' : 'dm_first' } });
  } catch (err: any) {
    fail(res, err?.message || 'AI 话术生成异常', 500);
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

router.post('/dm-tasks', async (req, res) => {
  try {
    const { content, account_id, lead_profile_url, lead_name } = req.body || {};
    if (!account_id) return fail(res, '请选择发送账号');
    const result = await createDirectDmTask(getUserId(req), {
      content: String(content || ''),
      account_id: Number(account_id),
      lead_profile_url: String(lead_profile_url || ''),
      lead_name: lead_name ? String(lead_name) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error || '创建私信任务失败'));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/dm-tasks/:id/approve', async (req, res) => {
  try {
    const result = await approveDmTask(
      getUserId(req),
      Number(req.params.id),
      typeof req.body?.content === 'string' ? req.body.content : undefined,
    );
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

router.post('/dm-tasks/:id/retry', async (req, res) => {
  try {
    const result = await retryDmTask(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error || '重试失败'));
    res.json({ code: 200, data: result.task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- Worker 领取 / 回写 ---------------- */

router.get('/worker/comment-task', async (req, res) => {
  try {
    const task = await dequeueCommentTask(getUserId(req), getMachineId(req));
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/comment-task/:id/result', async (req, res) => {
  try {
    const { status, error_msg, comments, claim_id } = req.body || {};
    if (!['done', 'failed'].includes(status)) return fail(res, 'status 必须为 done/failed');
    const result = await completeCommentTask(
      getUserId(req),
      Number(req.params.id),
      {
        status,
        error_msg,
        comments,
      },
      claim_id ? Number(claim_id) : undefined,
    );
    if (!result) return fail(res, '任务不存在', 404);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/worker/dm-task', async (req, res) => {
  try {
    const task = await dequeueDmTask(getUserId(req), getMachineId(req));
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

/* ---------------- 可控运营：动作配额 / 账号熔断 ---------------- */

router.get('/action-control', async (req, res) => {
  try {
    res.json({ code: 200, data: await getGrowthActionControl(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/action-policies', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthActionPolicies(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/action-policies/:action', async (req, res) => {
  try {
    const body = req.body || {};
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (body.active_start && !timePattern.test(String(body.active_start))) {
      return fail(res, '生效开始时间格式应为 HH:MM');
    }
    if (body.active_end && !timePattern.test(String(body.active_end))) {
      return fail(res, '生效结束时间格式应为 HH:MM');
    }
    const policy = await updateGrowthActionPolicy(getUserId(req), String(req.params.action), {
      enabled: body.enabled === undefined ? undefined : Boolean(body.enabled),
      daily_limit: body.daily_limit === undefined ? undefined : Number(body.daily_limit),
      weekly_limit: body.weekly_limit === undefined ? undefined : Number(body.weekly_limit),
      min_interval_sec: body.min_interval_sec === undefined ? undefined : Number(body.min_interval_sec),
      max_interval_sec: body.max_interval_sec === undefined ? undefined : Number(body.max_interval_sec),
      active_start: body.active_start ? String(body.active_start) : undefined,
      active_end: body.active_end ? String(body.active_end) : undefined,
      failure_threshold: body.failure_threshold === undefined ? undefined : Number(body.failure_threshold),
      cooldown_minutes: body.cooldown_minutes === undefined ? undefined : Number(body.cooldown_minutes),
    });
    if (!policy) return fail(res, '动作类型不支持', 404);
    res.json({ code: 200, data: policy });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/accounts/:id/guard/resume', async (req, res) => {
  try {
    const guard = await resumeGrowthAccountGuard(getUserId(req), Number(req.params.id));
    if (!guard) return fail(res, '该账号没有熔断记录', 404);
    res.json({ code: 200, data: guard });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 值守：线索 / 聊天记录 ---------------- */

router.get('/leads', async (req, res) => {
  try {
    const tagsRaw = req.query.tags ? String(req.query.tags) : '';
    const list = await listGrowthLeads(getUserId(req), {
      accountId: req.query.accountId ? Number(req.query.accountId) : undefined,
      agentId: req.query.agentId ? Number(req.query.agentId) : undefined,
      stage: req.query.stage ? String(req.query.stage) : undefined,
      tags: tagsRaw ? tagsRaw.split(',').map((t) => t.trim()).filter(Boolean) : undefined,
      sourceType: req.query.sourceType ? String(req.query.sourceType) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/** v3.0 微信承接线索池：评论截流沉积线索 + 企微好友通过状态 */
router.get('/lead-pool', async (req, res) => {
  try {
    const list = await listLeadPool(getUserId(req), {
      sourceType: req.query.sourceType ? String(req.query.sourceType) : undefined,
      friendStatus: req.query.friendStatus ? String(req.query.friendStatus) : undefined,
      stage: req.query.stage ? String(req.query.stage) : undefined,
      keyword: req.query.keyword ? String(req.query.keyword) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/leads/:id/wecom', async (req, res) => {
  try {
    const { external_userid } = req.body || {};
    const result = await bindLeadWecom(getUserId(req), Number(req.params.id), String(external_userid || ''));
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/leads/wecom-sync', async (req, res) => {
  try {
    res.json({ code: 200, data: await syncLeadWecomStatus(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/lead-tags', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthLeadTags(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/leads/:id/messages', async (req, res) => {
  try {
    const result = await getLeadMessages(getUserId(req), Number(req.params.id));
    if (!result) return fail(res, '线索不存在', 404);
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/leads/:id', async (req, res) => {
  try {
    const { auto_reply, stage, tags, next_follow_at } = req.body || {};
    const lead = await updateGrowthLead(getUserId(req), Number(req.params.id), {
      auto_reply: auto_reply === undefined ? undefined : Boolean(auto_reply),
      stage: stage ? String(stage) : undefined,
      tags: Array.isArray(tags) ? tags.map((t: any) => String(t)) : undefined,
      next_follow_at: next_follow_at === undefined ? undefined : (next_follow_at || null),
    });
    if (!lead) return fail(res, '线索不存在或没有可更新字段', 404);
    res.json({ code: 200, data: lead });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/leads/:id/reply', async (req, res) => {
  try {
    const { content } = req.body || {};
    const result = await createLeadReplyTask(getUserId(req), Number(req.params.id), String(content || ''));
    if ('error' in result) return fail(res, String(result.error || '回复失败'));
    res.json({ code: 200, data: result.task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 线索激活任务 ---------------- */

router.post('/activation-tasks/preview', async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.account_id) return fail(res, '请选择执行账号');
    const data = await previewGrowthActivation(getUserId(req), {
      account_id: Number(body.account_id),
      stages: Array.isArray(body.stages) ? body.stages.map((s: any) => String(s)) : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map((t: any) => String(t)) : undefined,
      inactive_days: body.inactive_days === undefined ? undefined : Number(body.inactive_days),
    });
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/activation-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthActivationTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/activation-tasks', async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.account_id) return fail(res, '请选择执行账号');
    const result = await createGrowthActivationTask(getUserId(req), {
      account_id: Number(body.account_id),
      name: String(body.name || ''),
      content_template: String(body.content_template || ''),
      stages: Array.isArray(body.stages) ? body.stages.map((s: any) => String(s)) : undefined,
      tags: Array.isArray(body.tags) ? body.tags.map((t: any) => String(t)) : undefined,
      inactive_days: body.inactive_days === undefined ? undefined : Number(body.inactive_days),
    });
    if ('error' in result) return fail(res, String(result.error || '创建失败'));
    res.json({ code: 200, data: result.task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/activation-tasks/:id', async (req, res) => {
  try {
    const data = await getGrowthActivationTaskDetail(getUserId(req), Number(req.params.id));
    if (!data) return fail(res, '激活任务不存在', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/activation-tasks/:id/run', async (req, res) => {
  try {
    const result = await runGrowthActivationTask(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error || '执行失败'));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/activation-tasks/:id/approve', async (req, res) => {
  try {
    const result = await approveGrowthActivationDms(getUserId(req), Number(req.params.id));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/activation-tasks/:id/pause', async (req, res) => {
  try {
    const task = await pauseGrowthActivationTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '激活任务不存在', 404);
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 公域曝光：点赞 / 关注 / 评论 ---------------- */

router.get('/exposure-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthExposureTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/exposure-tasks', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await createGrowthExposureTask(getUserId(req), {
      name: String(body.name || ''),
      action: String(body.action || ''),
      target_type: String(body.target_type || ''),
      account_id: Number(body.account_id || 0),
      keyword: body.keyword ? String(body.keyword) : undefined,
      keywords: Array.isArray(body.keywords) ? body.keywords.map((v: any) => String(v)) : undefined,
      benchmarks: Array.isArray(body.benchmarks) ? body.benchmarks.map((v: any) => String(v)) : undefined,
      video_urls: Array.isArray(body.video_urls) ? body.video_urls.map((v: any) => String(v)) : undefined,
      content: body.content ? String(body.content) : undefined,
      max_actions: body.max_actions === undefined ? undefined : Number(body.max_actions),
    });
    if ('error' in result) return fail(res, String(result.error || '创建失败'));
    res.json({ code: 200, data: result.task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/exposure-tasks/:id', async (req, res) => {
  try {
    const data = await getGrowthExposureTaskDetail(getUserId(req), Number(req.params.id));
    if (!data) return fail(res, '曝光任务不存在', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/exposure-tasks/:id/pause', async (req, res) => {
  try {
    const task = await pauseGrowthExposureTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '任务不存在或当前状态不可暂停', 404);
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/exposure-tasks/:id/resume', async (req, res) => {
  try {
    const task = await resumeGrowthExposureTask(getUserId(req), Number(req.params.id));
    if (!task) return fail(res, '任务不存在或当前状态不可继续', 404);
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/exposure-tasks/:id', async (req, res) => {
  try {
    const ok = await deleteGrowthExposureTask(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '任务不存在或执行中不可删除', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/worker/exposure-task', async (req, res) => {
  try {
    const task = await dequeueExposureTask(getUserId(req), getMachineId(req));
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/exposure-task/:id/action', async (req, res) => {
  try {
    const result = await claimGrowthExposureAction(
      getUserId(req),
      Number(req.params.id),
      req.body?.action ? String(req.body.action) : undefined,
    );
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/exposure-task/:id/result', async (req, res) => {
  try {
    const body = req.body || {};
    const task = await completeGrowthExposureTask(getUserId(req), Number(req.params.id), {
      status:
        body.status === 'failed'
          ? 'failed'
          : body.status === 'paused'
            ? 'paused'
            : body.status === 'partial'
              ? 'partial'
              : 'done',
      error_msg: body.error_msg ? String(body.error_msg) : undefined,
      results: Array.isArray(body.results) ? body.results : undefined,
    });
    if (!task) return fail(res, '曝光任务不存在', 404);
    res.json({ code: 200, data: task });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 值守：账号轮询设置 ---------------- */

router.get('/watch-states', async (req, res) => {
  try {
    res.json({ code: 200, data: await listWatchStates(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/watch-states/:accountId', async (req, res) => {
  try {
    const { enabled, interval_minutes } = req.body || {};
    const state = await updateWatchState(getUserId(req), Number(req.params.accountId), {
      enabled: enabled === undefined ? undefined : Boolean(enabled),
      interval_minutes: interval_minutes === undefined ? undefined : Number(interval_minutes),
    });
    if (!state) return fail(res, '值守配置不存在', 404);
    res.json({ code: 200, data: state });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 值守：AI 简单问题自动回复 ---------------- */

interface LeadReplyDecision {
  mode: 'reply' | 'skip' | 'error';
  reply: string;
  reason: string;
}

const SAFE_FALLBACK_REPLY = '收到您的咨询了，具体细节我让我们专业顾问给您细讲更准确，您方便留个手机号吗？稍后给您回电详细介绍～';

async function decideLeadReply(
  userId: number,
  lead: any,
  recentMessages: Array<{ direction: string; content: string }>,
): Promise<LeadReplyDecision> {
  // 0) 客户最新消息已主动发来手机号：0 Token 本地即时确认，不再索要、不转人工锁定
  const lastInbound = [...recentMessages].reverse().find((m) => m.direction !== 'out');
  const lastText = String(lastInbound?.content || '');
  const phoneInMsg = lastText.match(/1[3-9]\d{9}/);
  if (phoneInMsg) {
    return {
      mode: 'reply',
      reply: '收到您的手机号了！我这就转给我们专业顾问，稍后给您回电发送详细方案和报价，请留意接听～',
      reason: '客户已主动留手机号，本地即时确认收讫',
    };
  }

  const [config, companyProfile, intentCfg] = await Promise.all([
    getDefaultModelConfig(userId),
    getCompanyProfile(userId),
    getGrowthIntentRuleConfig(userId),
  ]);
  if (Number(intentCfg.auto_chat_daily_limit) === 0) {
    return { mode: 'skip', reply: '', reason: '安全留资自动聊天已被配置关闭（上限为0）' };
  }

  if (!config?.api_key_encrypted || !config?.base_url || !config?.model_name) {
    return { mode: 'error', reply: '', reason: '未配置可用 AI 模型（跳过本轮自动回复，不锁人工）' };
  }
  let apiKey = '';
  try { apiKey = decrypt(config.api_key_encrypted); } catch { apiKey = ''; }
  if (!apiKey) return { mode: 'error', reply: '', reason: 'AI KEY 无效（跳过本轮自动回复，不锁人工）' };

  const agent = lead.account_id ? await getGrowthAgentForAccount(userId, lead.account_id) : null;
  let bizCard: any = null;
  if (agent?.business_card_id) {
    try { bizCard = await getBusinessCard(userId, Number(agent.business_card_id)); } catch { bizCard = null; }
  }
  const bindKnowledge = agent?.bind_knowledge !== false;
  let legacyKnowledge: any[] = [];
  if (bindKnowledge && !bizCard) {
    try { legacyKnowledge = await getEnterpriseKnowledges(userId); } catch { legacyKnowledge = []; }
  }
  const agentStyles = Array.isArray(agent?.style) ? agent.style.filter(Boolean).join('、') : '';
  const agentPersona = agent
    ? [
        `业务员人设：${agent.name}${agent.role ? `（${agent.role}）` : ''}`,
        agentStyles ? `沟通风格：${agentStyles}` : '',
        agent?.limits ? `能力边界与红线：${agent.limits}` : '',
        '回复必须符合以上人设与风格，不要冒充其他人。',
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const bizDigest = buildBusinessCardDigest(bizCard, companyProfile);
  const legacyDigest = !bizCard && legacyKnowledge.length ? buildKnowledgeDigest(legacyKnowledge) : '';
  const digest = [bizDigest, legacyDigest ? `补充企业通用资料（仅作背景参考）：\n${legacyDigest}` : ''].filter(Boolean).join('\n\n') || '（尚未配置业务卡片知识，回答时保持通用礼貌，不编造具体参数）';
  const system = [
    '你是企业抖音私信客服，当前采用「安全留资版全自动聊天」模式：由你持续自主聊天跟进，目标是把有意向的客户引导到「留下手机号」，后续由专业顾问电话跟进成交。',
    '核心规则：',
    '1. 简单问题（产品有无、规格型号、价格区间、案例资料、发货安装、售后政策、合作方式等）直接简短回答，并在合适时机自然邀请客户留下手机号（例如：“您方便留个手机号吗？我让专业顾问把详细方案和报价单发给您”）。',
    '2. 复杂问题（砍价议价、定制方案、合同发票、上门看现场、要求加微信/留电话以外渠道等）**绝不直接终止或拒绝回答**：先用一句话得体解释/安抚（如“具体定制方案要结合现场情况核算才准”），再顺势邀请对方留手机号让顾问详谈。',
    '3. 联系方式安全红线：绝不主动发送我方微信号、手机号、二维码或任何链接；绝不说“加我微信/加V/扫码”；绝不向对方索要微信号（平台判导流），只邀请对方留「手机号 / 电话」。注意：可以说“手机号”“电话”“留个手机号吗”这些词，这是允许的！',
    '4. 不编造精确报价（可参考业务资料中的区间）、不承诺无法兑现的效果；回复口语化、简短（60~95字以内），最多反问1个问题，不要每句话都机械重复同一句要电话话术。',
    '5. 仅当对方是纯广告推销、同行拉客、恶意辱骂刷屏等与业务完全无关的信息时，返回 mode="skip"（即便 skip 也不会把客户锁成人工）。',
    agentPersona,
    '只输出 JSON，不要解释：{"mode":"reply|skip","reply":"","reason":""}',
  ]
    .filter(Boolean)
    .join('\n');
  const dialog = recentMessages
    .slice(-10)
    .map((m) => `${m.direction === 'out' ? '我方' : '对方'}：${m.content}`)
    .join('\n');
  const user = [
    `业务知识与产品资料：\n${digest}`,
    `对方昵称：${lead.user_name || '抖音用户'}`,
    lead.comment_content ? `对方原评论：${lead.comment_content}` : '',
    lead.demand_summary ? `意向摘要：${lead.demand_summary}` : '',
    `最近对话：\n${dialog}`,
    '请输出 JSON。',
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const result = await chatCompletion({
      baseUrl: config.base_url,
      apiKey,
      model: config.model_name,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.45,
      maxTokens: 500,
      timeout: 20000,
    });
    const parsed = extractJson(result.content || '');
    if (!parsed) return { mode: 'error', reply: '', reason: 'AI 输出无法解析（跳过本轮，不锁人工）' };
    if (parsed.mode === 'skip') {
      return { mode: 'skip', reply: '', reason: `AI 判断非业务有效信息（跳过，不锁人工）：${String(parsed.reason || '').slice(0, 80)}` };
    }
    let reply = String(parsed.reply || '').trim();
    if (!reply) {
      return { mode: 'reply', reply: SAFE_FALLBACK_REPLY, reason: 'AI 回复为空，已使用安全留资兜底话术' };
    }
    const safety = evaluateLeadReplySafety(reply);
    if (!safety.safe) {
      return { mode: 'reply', reply: SAFE_FALLBACK_REPLY, reason: `原AI回复命中安全红线（${safety.reason}），已自动替换为安全留资话术` };
    }
    return { mode: 'reply', reply: reply.slice(0, 140), reason: String(parsed.reason || '安全留资自动回复').slice(0, 120) };
  } catch (err: any) {
    return { mode: 'error', reply: '', reason: `AI 调用失败：${err.message}（跳过本轮，不锁人工）` };
  }
}

/* ---------------- 值守：Worker 接口 ---------------- */

router.get('/worker/watch-account', async (req, res) => {
  try {
    res.json({ code: 200, data: await dequeueWatchAccount(getUserId(req), getMachineId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/watch/:accountId/inbound', async (req, res) => {
  try {
    const userId = getUserId(req);
    const accountId = Number(req.params.accountId);
    const { conversations } = req.body || {};
    const result = await reportWatchInbound(userId, accountId, conversations || []);
    if ('error' in result) return fail(res, String(result.error || '上报失败'), 404);

    // 安全留资版全自动聊天：不再要求 newInbound>0（防积压漏回），候选按最近来信优先，并发判定
    const intentCfg = await getGrowthIntentRuleConfig(userId);
    const chatDailyLimit = Number(intentCfg.auto_chat_daily_limit ?? 8);
    const candidates = (result.leads || [])
      .filter((i) => i.needsReply && i.lead?.auto_reply !== false && i.lead.stage !== 'human')
      .sort((a, b) => new Date(b.lead.last_inbound_at || 0).getTime() - new Date(a.lead.last_inbound_at || 0).getTime())
      .slice(0, 8);
    const judged = chatDailyLimit > 0
      ? await Promise.all(candidates.map((i) => decideLeadReply(userId, i.lead, i.recentMessages || [])))
      : candidates.map(() => ({ mode: 'skip' as const, reply: '', reason: '安全留资自动聊天已关闭' }));
    let autoReplied = 0;
    const decisions: Array<{ leadId: number; mode: string; reason: string }> = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const lead = candidates[i].lead;
      const decision = judged[i];
      if (decision.mode === 'skip') {
        decisions.push({ leadId: lead.id, mode: 'skip', reason: decision.reason });
        continue;
      }
      if (decision.mode === 'error') {
        decisions.push({ leadId: lead.id, mode: 'error', reason: decision.reason });
        continue;
      }
      // 单客户24小时自动聊天上限（防骚扰刷屏）：达上限本轮暂停，绝不锁死 stage='human'
      if (chatDailyLimit > 0) {
        const cnt = await query(
          `SELECT COUNT(*)::int AS c FROM growth_dm_task
           WHERE user_id = $1 AND lead_id = $2 AND source = 'reply'
             AND status IN ('pending_approval', 'approved', 'sending', 'sent')
             AND created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '24 hours'`,
          [userId, lead.id],
        );
        if (Number(cnt.rows[0]?.c || 0) >= chatDailyLimit) {
          decisions.push({ leadId: lead.id, mode: 'skip', reason: `已达该客户近24小时自动聊天上限（${chatDailyLimit}条），暂停打扰（不锁人工）` });
          continue;
        }
      }
      const created = await createLeadReplyTask(userId, lead.id, decision.reply);
      if ('task' in created && created.task) {
        decisions.push({ leadId: lead.id, mode: 'reply', reason: `${decision.reason}${(created as any).existed ? '（合并更新未发任务）' : ''}` });
        if (!(created as any).existed || created.task.status === 'approved') autoReplied += 1;
      } else {
        decisions.push({ leadId: lead.id, mode: 'error', reason: `创建回复任务失败：${(created as any).error || '未知原因'}` });
      }
      // 任何 AI 判定（含 skip / error / 复杂问题）均不再自动写入 stage='human'，保留老板手动接管入口
    }
    res.json({
      code: 200,
      data: {
        leads: (result.leads || []).map((i) => ({ leadId: i.lead.id, userName: i.lead.user_name, newInbound: i.newInbound })),
        decisions,
        autoReplied,
      },
    });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/worker/watch/:accountId/result', async (req, res) => {
  try {
    const { status, error_msg } = req.body || {};
    if (!['done', 'failed'].includes(status)) return fail(res, 'status 必须为 done/failed');
    const state = await completeWatch(getUserId(req), Number(req.params.accountId), { status, error_msg });
    if (!state) return fail(res, '值守配置不存在', 404);
    res.json({ code: 200, data: state });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 内容生产 → 矩阵发布 ---------------- */

router.get('/content-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthContentTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/content-tasks/sync', async (req, res) => {
  try {
    const tasks = Array.isArray(req.body?.tasks) ? req.body.tasks : [];
    if (tasks.length > 100) return fail(res, '一次最多同步 100 条内容任务');
    res.json({ code: 200, data: await syncGrowthContentTasks(getUserId(req), tasks) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 综合任务：节点图 / 循环 / 触发 ---------------- */

router.get('/comprehensive/options', async (req, res) => {
  try {
    res.json({ code: 200, data: await listComprehensiveOptions(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/comprehensive-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listComprehensiveTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comprehensive-tasks', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await saveComprehensiveTask(getUserId(req), null, {
      name: body.name,
      goal: body.goal,
      graph: body.graph,
      nodes: Array.isArray(body.nodes) ? body.nodes : [],
    });
    if (!result || 'error' in result) return fail(res, result && 'error' in result ? String(result.error) : '创建失败');
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/comprehensive-tasks/:id', async (req, res) => {
  try {
    const detail = await getComprehensiveTask(getUserId(req), Number(req.params.id));
    if (!detail) return fail(res, '综合任务不存在', 404);
    res.json({ code: 200, data: detail });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/comprehensive-tasks/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const detail = await saveComprehensiveTask(getUserId(req), Number(req.params.id), {
      name: body.name,
      goal: body.goal,
      graph: body.graph,
      nodes: Array.isArray(body.nodes) ? body.nodes : undefined,
    });
    if (!detail || 'error' in detail) return fail(res, detail && 'error' in detail ? String(detail.error) : '保存失败');
    res.json({ code: 200, data: detail });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/comprehensive-tasks/:id', async (req, res) => {
  try {
    const ok = await deleteComprehensiveTask(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '综合任务不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comprehensive-tasks/:id/activate', async (req, res) => {
  try {
    const userId = getUserId(req);
    const taskId = Number(req.params.id);
    const result = await setComprehensiveStatus(userId, taskId, 'active');
    if (!result || 'error' in result) return fail(res, result && 'error' in result ? String(result.error) : '启动失败');
    // 单次节点启动即执行；循环 / 触发节点交给调度器
    const singles = result.nodes.filter((n: any) => n.node_type === 'single' && n.status === 'pending');
    const runs: any[] = [];
    for (const node of singles) {
      const run = await runComprehensiveNode(userId, taskId, Number(node.id), 'manual');
      runs.push({ node_id: node.id, title: node.title, ...run });
    }
    const refreshed = await getComprehensiveTask(userId, taskId);
    res.json({ code: 200, data: { ...(refreshed || result), runs } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comprehensive-tasks/:id/pause', async (req, res) => {
  try {
    const result = await setComprehensiveStatus(getUserId(req), Number(req.params.id), 'paused');
    if (!result || 'error' in result) return fail(res, result && 'error' in result ? String(result.error) : '暂停失败');
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/comprehensive-tasks/:id/run', async (req, res) => {
  try {
    const userId = getUserId(req);
    const taskId = Number(req.params.id);
    const nodeId = req.body?.node_id ? Number(req.body.node_id) : 0;
    const detail = await getComprehensiveTask(userId, taskId);
    if (!detail) return fail(res, '综合任务不存在', 404);
    const targets = nodeId
      ? detail.nodes.filter((n: any) => Number(n.id) === nodeId)
      : detail.nodes;
    if (targets.length === 0) return fail(res, '没有可运行的节点');
    const results: any[] = [];
    for (const node of targets) {
      const result = await runComprehensiveNode(userId, taskId, Number(node.id), 'manual');
      results.push({ node_id: node.id, title: node.title, ...result });
    }
    res.json({ code: 200, data: results });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/comprehensive-tasks/:id/runs', async (req, res) => {
  try {
    res.json({
      code: 200,
      data: await listComprehensiveRuns(getUserId(req), Number(req.params.id)),
    });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 高级运营：名单 / 审计 / 消息 / 接管 / 计划 / 养号 / ROI ---------------- */

router.get('/blacklist', async (req, res) => {
  try {
    res.json({ code: 200, data: await listBlacklist(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/blacklist', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await addBlacklist(getUserId(req), {
      kind: String(body.kind || ''),
      value: String(body.value || ''),
      note: body.note ? String(body.note) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result.entry });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/blacklist/:id', async (req, res) => {
  try {
    const ok = await deleteBlacklist(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '名单不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/audit', async (req, res) => {
  try {
    const data = await listAuditLogs(getUserId(req), {
      action: req.query.action ? String(req.query.action) : undefined,
      targetType: req.query.target_type ? String(req.query.target_type) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/audit/export', async (req, res) => {
  try {
    const csv = await exportAuditCsv(getUserId(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="growth-audit.csv"');
    res.send('\uFEFF' + csv);
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/messages/search', async (req, res) => {
  try {
    const data = await searchGrowthMessages(getUserId(req), {
      q: req.query.q ? String(req.query.q) : undefined,
      leadId: req.query.lead_id ? Number(req.query.lead_id) : undefined,
      accountId: req.query.account_id ? Number(req.query.account_id) : undefined,
      days: req.query.days ? Number(req.query.days) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/takeover-queue', async (req, res) => {
  try {
    res.json({ code: 200, data: await getTakeoverQueue(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/plans/generate', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await generateGrowthPlan(getUserId(req), {
      goal: String(body.goal || ''),
      industry: body.industry ? String(body.industry) : undefined,
      region: body.region ? String(body.region) : undefined,
      name: body.name ? String(body.name) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/plans', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGrowthPlans(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/plans/:id', async (req, res) => {
  try {
    const data = await getGrowthPlanDetail(getUserId(req), Number(req.params.id));
    if (!data) return fail(res, '计划不存在', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/plans/:id', async (req, res) => {
  try {
    const ok = await deleteGrowthPlan(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '计划不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/plans/:id/run', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await runGrowthPlan(
      getUserId(req),
      Number(req.params.id),
      body.account_id ? Number(body.account_id) : undefined,
    );
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/plans/:id/refresh', async (req, res) => {
  try {
    const data = await refreshGrowthPlan(getUserId(req), Number(req.params.id));
    if (!data) return fail(res, '计划不存在', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/warmup-plans', async (req, res) => {
  try {
    res.json({ code: 200, data: await listWarmupPlans(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/warmup-plans', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await createWarmupPlan(getUserId(req), {
      account_id: Number(body.account_id || 0),
      name: body.name ? String(body.name) : undefined,
      days: body.days ? Number(body.days) : undefined,
      daily_like: body.daily_like ? Number(body.daily_like) : undefined,
      daily_follow: body.daily_follow === undefined ? undefined : Number(body.daily_follow),
      keywords: Array.isArray(body.keywords) ? body.keywords : undefined,
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result.plan });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/warmup-plans/:id', async (req, res) => {
  try {
    const ok = await deleteWarmupPlan(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '养号计划不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/warmup-plans/:id/materialize', async (req, res) => {
  try {
    const result = await materializeWarmup(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/roi', async (req, res) => {
  try {
    const days = req.query.days ? Number(req.query.days) : 30;
    res.json({ code: 200, data: await getGrowthRoi(getUserId(req), days) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/titles/suggest', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await suggestTitles(getUserId(req), {
      topic: String(body.topic || ''),
      platform: body.platform ? String(body.platform) : undefined,
      count: body.count ? Number(body.count) : undefined,
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

/* ---------------- 企业微信接入 ---------------- */

function buildWecomCallbackUrl(req: Request, uid: number): string {
  const envBase = process.env.PUBLIC_BASE_URL || process.env.CLOUD_PUBLIC_URL || '';
  const base = envBase
    ? envBase.replace(/\/+$/, '')
    : `${String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0]}://${
        req.headers['x-forwarded-host'] || req.get('host') || ''
      }`;
  return `${base}/api/growth/wecom/callback/${uid}`;
}

/* ---------------- v2.23.0 微信承接：谈单成交 / 审核中心 / PC 托管 / 运营自动化 ---------------- */

router.get('/wecom/follow-users', async (req, res) => {
  try { res.json({ code: 200, data: await listWecomFollowUsers(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.get('/wecom/deal/config', async (req, res) => {
  try { res.json({ code: 200, data: await getWecomDealConfig(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.put('/wecom/deal/config', async (req, res) => {
  try { res.json({ code: 200, data: await saveWecomDealConfig(getUserId(req), req.body || {}) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.get('/wecom/deal/stats', async (req, res) => {
  try { res.json({ code: 200, data: await getWecomOverviewStats(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.get('/wecom/deal/conversations', async (req, res) => {
  try {
    const list = await listWecomConversations(getUserId(req), { stage: String(req.query.stage || 'all'), keyword: String(req.query.keyword || ''), limit: Number(req.query.limit) || 200, agentId: req.query.agentId ? Number(req.query.agentId) : undefined });
    res.json({ code: 200, data: list });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.get('/wecom/deal/conversations/:externalUserid', async (req, res) => {
  try {
    const d = await getWecomConversationDetail(getUserId(req), String(req.params.externalUserid));
    if (!d) return fail(res, '客户不存在', 404);
    res.json({ code: 200, data: d });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.delete('/wecom/deal/conversations/:externalUserid', async (req, res) => {
  try { res.json({ code: 200, data: await deleteWecomConversationFull(getUserId(req), String(req.params.externalUserid)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.put('/wecom/deal/conversations/:externalUserid', async (req, res) => {
  try {
    const d = await updateWecomCustomerDeal(getUserId(req), String(req.params.externalUserid), req.body || {});
    if (!d) return fail(res, '更新失败（请检查阶段取值或客户是否存在）');
    res.json({ code: 200, data: d });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/messages', async (req, res) => {
  try {
    const { direction = 'in', content = '' } = req.body || {};
    await appendWecomMessage(getUserId(req), String(req.params.externalUserid), direction === 'out' ? 'out' : 'in', String(content || ''), 'text');
    res.json({ code: 200, data: { ok: true } });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/messages/send', async (req, res) => {
  try {
    const r = await createWecomDirectMessage(getUserId(req), String(req.params.externalUserid), String(req.body?.content || ''));
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/quote', async (req, res) => {
  try {
    const r = await createQuoteForCustomer(getUserId(req), String(req.params.externalUserid), req.body || {});
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.get('/wecom/deal/quotes/:id', async (req, res) => {
  try {
    const q = await getWecomQuoteDetail(getUserId(req), Number(req.params.id));
    if (!q) return fail(res, '报价单不存在', 404);
    res.json({ code: 200, data: q });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/contract', async (req, res) => {
  try {
    const r = await createContractForCustomer(getUserId(req), String(req.params.externalUserid), req.body || {});
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/meeting', async (req, res) => {
  try {
    const r = await createMeetingInvite(getUserId(req), String(req.params.externalUserid), req.body || {});
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/conversations/:externalUserid/suggest', async (req, res) => {
  try {
    const r = await suggestWecomFollowUp(getUserId(req), String(req.params.externalUserid), String(req.body?.instruction || ''));
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.get('/wecom/deal/actions', async (req, res) => {
  try {
    const list = await listWecomActions(getUserId(req), { stage: String(req.query.stage || 'all'), kind: String(req.query.kind || 'all'), limit: Number(req.query.limit) || 100 });
    res.json({ code: 200, data: list });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/actions/:id/review', async (req, res) => {
  try {
    const r = await reviewWecomAction(getUserId(req), Number(req.params.id), req.body || {});
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.delete('/wecom/deal/actions/:id', async (req, res) => {
  try { res.json({ code: 200, data: await deleteWecomActionRecord(getUserId(req), Number(req.params.id)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/actions/:id/cancel', async (req, res) => {
  try { res.json({ code: 200, data: await cancelWecomAction(getUserId(req), Number(req.params.id)) }); } catch (e: any) { fail(res, e.message, 500); }
});

router.post('/wecom/deal/add-contact', async (req, res) => {
  try {
    const r = await createAddContactTask(getUserId(req), String(req.body?.phone || ''), req.body?.remark, req.body?.leadId ? Number(req.body.leadId) : undefined);
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/contact-ways', async (req, res) => {
  try {
    const r = await createWecomContactWay(getUserId(req), { leadId: req.body?.leadId ? Number(req.body.leadId) : undefined, remark: req.body?.remark });
    if ('error' in r) return fail(res, String(r.error));
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});

// 桌面 PC 窗口托管与 MCP 执行器接口
router.post('/wecom/deal/host/dequeue', async (req, res) => {
  try { res.json({ code: 200, data: await dequeueApprovedWecomActions(getUserId(req), Number(req.body?.limit) || 4) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/host/complete', async (req, res) => {
  try {
    const { actionId, ok, result, error, sync_out_message } = req.body || {};
    const r = await completeWecomAction(getUserId(req), Number(actionId), { ok: Boolean(ok), result, error, sync_out_message });
    if (!r) return fail(res, '动作不存在', 404);
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/host/ingest-messages', async (req, res) => {
  try {
    const r = await ingestWecomInboundMessages(getUserId(req), String(req.body?.externalUserid || ''), Array.isArray(req.body?.messages) ? req.body.messages : []);
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});

// 运营自动化规则（问候/回访/节日/朋友圈/刷圈互动）
router.get('/wecom/deal/ops-rules', async (req, res) => {
  try { res.json({ code: 200, data: await listWecomOpsRules(getUserId(req)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/ops-rules', async (req, res) => {
  try { res.json({ code: 200, data: await saveWecomOpsRule(getUserId(req), req.body || {}, req.body?.id ? Number(req.body.id) : null) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.put('/wecom/deal/ops-rules/:id', async (req, res) => {
  try {
    const r = await saveWecomOpsRule(getUserId(req), req.body || {}, Number(req.params.id));
    if (!r) return fail(res, '规则不存在', 404);
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});
router.delete('/wecom/deal/ops-rules/:id', async (req, res) => {
  try { res.json({ code: 200, data: await deleteWecomOpsRule(getUserId(req), Number(req.params.id)) }); } catch (e: any) { fail(res, e.message, 500); }
});
router.post('/wecom/deal/ops-rules/:id/run-now', async (req, res) => {
  try {
    const r = await runSingleWecomOpsRuleNow(getUserId(req), Number(req.params.id));
    if (r && 'error' in r) return fail(res, String(r.error), 404);
    res.json({ code: 200, data: r });
  } catch (e: any) { fail(res, e.message, 500); }
});

router.get('/wecom/config', async (req, res) => {
  try {
    const uid = getUserId(req);
    const config = await getWecomConfigPublic(uid);
    res.json({ code: 200, data: { ...config, callback_url: buildWecomCallbackUrl(req, uid) } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/wecom/config', async (req, res) => {
  try {
    const uid = getUserId(req);
    const result = await saveWecomConfig(uid, req.body || {});
    if ('error' in result) return fail(res, String(result.error));
    res.json({
      code: 200,
      data: { ...result.config, callback_url: buildWecomCallbackUrl(req, uid) },
    });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/test', async (req, res) => {
  try {
    const data = await testWecomConnection(getUserId(req), req.body || {});
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/overview', async (req, res) => {
  try {
    res.json({ code: 200, data: await getWecomOverview(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/sync', async (req, res) => {
  try {
    res.json({ code: 200, data: await syncWecomCustomers(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/customers', async (req, res) => {
  try {
    const list = await listWecomCustomers(getUserId(req), {
      keyword: req.query.keyword ? String(req.query.keyword) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ code: 200, data: list });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/customers/:externalUserid', async (req, res) => {
  try {
    const data = await getWecomCustomerDetail(getUserId(req), String(req.params.externalUserid));
    if (!data) return fail(res, '客户不存在，请先同步客户', 404);
    res.json({ code: 200, data });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/tags', async (req, res) => {
  try {
    res.json({ code: 200, data: await listWecomTags(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/welcome-rules', async (req, res) => {
  try {
    res.json({ code: 200, data: await listWelcomeRules(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/welcome-rules', async (req, res) => {
  try {
    const result = await saveWelcomeRule(getUserId(req), req.body || {});
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result.rule });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.put('/wecom/welcome-rules/:id', async (req, res) => {
  try {
    const result = await saveWelcomeRule(getUserId(req), {
      ...(req.body || {}),
      id: Number(req.params.id),
    });
    if ('error' in result) return fail(res, String(result.error), 404);
    res.json({ code: 200, data: result.rule });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.delete('/wecom/welcome-rules/:id', async (req, res) => {
  try {
    const ok = await deleteWelcomeRule(getUserId(req), Number(req.params.id));
    if (!ok) return fail(res, '欢迎语规则不存在', 404);
    res.json({ code: 200, data: { deleted: true } });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/group-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listGroupTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/group-tasks', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await createGroupTask(getUserId(req), {
      name: body.name,
      content: body.content,
      tag_filter: Array.isArray(body.tag_filter) ? body.tag_filter : [],
      send_now: Boolean(body.send_now),
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/group-tasks/:id/send', async (req, res) => {
  try {
    const result = await sendGroupTask(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.get('/wecom/moment-tasks', async (req, res) => {
  try {
    res.json({ code: 200, data: await listMomentTasks(getUserId(req)) });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/moment-tasks', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await createMomentTask(getUserId(req), {
      name: body.name,
      content: body.content,
      tag_filter: Array.isArray(body.tag_filter) ? body.tag_filter : [],
      tag_ids: Array.isArray(body.tag_ids) ? body.tag_ids : [],
    });
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

router.post('/wecom/moment-tasks/:id/refresh', async (req, res) => {
  try {
    const result = await refreshMomentTask(getUserId(req), Number(req.params.id));
    if ('error' in result) return fail(res, String(result.error));
    res.json({ code: 200, data: result });
  } catch (err: any) {
    fail(res, err.message, 500);
  }
});

export default router;
