/**
 * 微信承接 · 私域谈单成交与运营自动化服务（v2.23.0）
 *
 * 架构：云端负责客户/业务卡/报价合同草稿/老板审核流/动作队列/运营规则调度；
 * 桌面端（PC 企微/微信窗口托管 + 本地 MCP Client）轮询拉取「已审核通过(approved)」动作执行并回写结果。
 * 绝不伪造签署链接或聊天内容：所有动作执行结果由桌面真实执行后回写。
 */
import { query, pool } from '../db';
import { chatCompletion } from './content/aiClient';
import { getEnterpriseKnowledges } from '../repository';
import { getModuleModelConfigCompat } from './moduleApiProfile';
import { decrypt } from '../utils/crypto';
import { getBusinessCard, buildBusinessCardDigest, getCompanyProfile } from './growthBusinessCards';
import { createMomentTask } from './growthWecom';
import axios from 'axios';
import { getWecomAccessToken } from './growthWecom';

export const DEAL_STAGES = ['new', 'following', 'quoting', 'contracting', 'meeting', 'won', 'lost'] as const;
export const DEAL_STAGE_LABELS: Record<string, string> = {
  new: '新客户',
  following: '需求跟进',
  quoting: '报价洽谈',
  contracting: '合同签署',
  meeting: '邀约面谈',
  won: '已成单',
  lost: '已流失',
};

export interface WecomDealConfig {
  auto_generate_quote: boolean;
  quote_require_approval: boolean;
  quote_auto_send: boolean;
  auto_generate_contract: boolean;
  contract_require_approval: boolean;
  contract_auto_send: boolean;
  meeting_require_approval: boolean;
  min_discount: number;
  min_total_amount: number;
  contact_add_auto: boolean;
  pc_host: {
    auto_poll_enabled: boolean;
    preferred_process: 'WXWork' | 'WeChat';
    poll_interval_sec: number;
  };
  contract_mcp: {
    enabled: boolean;
    transport: 'streamable-http' | 'sse' | 'stdio';
    url: string;
    command: string;
    argsText: string;
    envText: string;
    create_tool: string;
    query_tool: string;
  };
}

export const DEFAULT_WECOM_DEAL_CONFIG: WecomDealConfig = {
  auto_generate_quote: true,
  quote_require_approval: true,
  quote_auto_send: false,
  auto_generate_contract: false,
  contract_require_approval: true,
  contract_auto_send: false,
  meeting_require_approval: true,
  min_discount: 0.85,
  min_total_amount: 0,
  contact_add_auto: false,
  pc_host: { auto_poll_enabled: true, preferred_process: 'WXWork', poll_interval_sec: 20 },
  contract_mcp: {
    enabled: false,
    transport: 'streamable-http',
    url: '',
    command: '',
    argsText: '',
    envText: '',
    create_tool: '',
    query_tool: '',
  },
};

export async function getWecomDealConfig(userId: number): Promise<WecomDealConfig> {
  const r = await query(`SELECT wecom_deal_config FROM growth_user_setting WHERE user_id = $1`, [userId]);
  const raw = r.rows[0]?.wecom_deal_config && typeof r.rows[0].wecom_deal_config === 'object' ? r.rows[0].wecom_deal_config : {};
  return {
    ...DEFAULT_WECOM_DEAL_CONFIG,
    ...raw,
    min_discount: raw.min_discount !== undefined ? Number(raw.min_discount) : DEFAULT_WECOM_DEAL_CONFIG.min_discount,
    min_total_amount: raw.min_total_amount !== undefined ? Number(raw.min_total_amount) : 0,
    pc_host: { ...DEFAULT_WECOM_DEAL_CONFIG.pc_host, ...(raw.pc_host || {}) },
    contract_mcp: { ...DEFAULT_WECOM_DEAL_CONFIG.contract_mcp, ...(raw.contract_mcp || {}) },
  };
}

export async function saveWecomDealConfig(userId: number, input: Partial<WecomDealConfig>) {
  const merged = { ...DEFAULT_WECOM_DEAL_CONFIG, ...(await getWecomDealConfig(userId)), ...(input || {}) };
  merged.min_discount = Math.max(0.1, Math.min(1.5, Number(merged.min_discount) || 0.85));
  merged.min_total_amount = Math.max(0, Number(merged.min_total_amount) || 0);
  merged.pc_host = { ...DEFAULT_WECOM_DEAL_CONFIG.pc_host, ...(merged.pc_host || {}) };
  merged.contract_mcp = { ...DEFAULT_WECOM_DEAL_CONFIG.contract_mcp, ...(merged.contract_mcp || {}) };
  await query(
    `INSERT INTO growth_user_setting (user_id, wecom_deal_config, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE SET wecom_deal_config = EXCLUDED.wecom_deal_config, updated_at = NOW()`,
    [userId, JSON.stringify(merged)],
  );
  return getWecomDealConfig(userId);
}

/* ---------------- 工具函数 ---------------- */

function beijingDateStr(offsetDays = 0): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}
function beijingHM(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(11, 16);
}
function beijingMD(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(5, 10);
}

export function amountToChinese(n: number): string {
  const nums = '零壹贰叁肆伍陆柒捌玖';
  const units = ['', '拾', '佰', '仟'];
  const bigUnits = ['', '万', '亿'];
  let num = Math.round((Number(n) || 0) * 100);
  if (num === 0) return '零元整';
  const jiao = Math.floor(num / 10) % 10;
  const fen = num % 10;
  const integer = Math.floor(num / 100);
  let intStr = '';
  if (integer > 0) {
    let i = integer;
    let group = 0;
    const parts: string[] = [];
    while (i > 0) {
      let seg = i % 10000;
      let segStr = '';
      let zero = false;
      for (let u = 0; u < 4 && seg > 0; u++) {
        const d = seg % 10;
        if (d === 0) {
          if (segStr && !zero) { segStr = '零' + segStr; zero = true; }
        } else {
          segStr = nums[d] + units[u] + segStr;
          zero = false;
        }
        seg = Math.floor(seg / 10);
      }
      if (segStr) parts.unshift(segStr + bigUnits[group]);
      i = Math.floor(i / 10000);
      group++;
    }
    intStr = parts.join('') + '元';
  }
  if (jiao === 0 && fen === 0) return intStr + '整';
  const jStr = jiao > 0 ? nums[jiao] + '角' : (fen > 0 && integer > 0 ? '零' : '');
  const fStr = fen > 0 ? nums[fen] + '分' : '';
  return intStr + jStr + fStr;
}

function escHtml(s: any): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildQuoteHtml(opts: {
  quoteNo: string;
  customerName: string;
  companyName: string;
  companyShort: string;
  city?: string;
  items: Array<{ name: string; spec?: string; qty: number; unit?: string; list_price: number; unit_price: number }>;
  belowFloor: boolean;
  floorReason?: string;
}): { html: string; total: number } {
  const today = beijingDateStr();
  const validUntil = beijingDateStr(7);
  const rows = opts.items.map((it, i) => {
    const amount = Math.round(Number(it.qty || 1) * Number(it.unit_price || 0) * 100) / 100;
    return `<tr>
      <td style="padding:10px;border:1px solid #e2e8f0;text-align:center">${i + 1}</td>
      <td style="padding:10px;border:1px solid #e2e8f0"><b>${escHtml(it.name)}</b>${it.spec ? `<div style="color:#64748b;font-size:12px;margin-top:3px">${escHtml(it.spec)}</div>` : ''}</td>
      <td style="padding:10px;border:1px solid #e2e8f0;text-align:center">${escHtml(it.qty)} ${escHtml(it.unit || '台')}</td>
      <td style="padding:10px;border:1px solid #e2e8f0;text-align:right">¥${Number(it.unit_price || 0).toFixed(2)}</td>
      <td style="padding:10px;border:1px solid #e2e8f0;text-align:right">¥${amount.toFixed(2)}</td>
    </tr>`;
  }).join('');
  const total = Math.round(opts.items.reduce((s, it) => s + Number(it.qty || 1) * Number(it.unit_price || 0), 0) * 100) / 100;
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>报价单 ${escHtml(opts.quoteNo)}</title></head>
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:'Microsoft YaHei',sans-serif;color:#1e293b">
<div style="max-width:760px;margin:0 auto;background:#fff;padding:34px 38px;border-radius:12px;box-shadow:0 6px 24px rgba(15,23,42,.08)">
  <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #2563eb;padding-bottom:18px">
    <div>
      <div style="font-size:26px;font-weight:800;letter-spacing:2px;color:#0f172a">产品与服务报价单</div>
      <div style="font-size:13px;color:#64748b;margin-top:6px">${escHtml(opts.companyName || opts.companyShort || '')}</div>
    </div>
    <div style="text-align:right;font-size:12px;color:#475569;line-height:1.9">
      <div>报价编号：<b>${escHtml(opts.quoteNo)}</b></div>
      <div>报价日期：${today}</div>
      <div>有效期至：${validUntil}</div>
    </div>
  </div>
  <div style="margin:18px 0;padding:12px 14px;background:#f8fafc;border-radius:8px;font-size:13.5px;line-height:1.8">
    <div><b>致（客户）：</b>${escHtml(opts.customerName || '尊敬的客户')}</div>
    ${opts.city ? `<div><b>服务区域：</b>${escHtml(opts.city)}</div>` : ''}
    <div><b>报价方：</b>${escHtml(opts.companyName || opts.companyShort || '')}</div>
  </div>
  <table style="width:100%;border-collapse:collapse;font-size:13.5px">
    <thead>
      <tr style="background:#eff6ff;color:#1d4ed8">
        <th style="padding:11px;border:1px solid #e2e8f0;width:48px">序号</th>
        <th style="padding:11px;border:1px solid #e2e8f0;text-align:left">产品/服务名称与规格</th>
        <th style="padding:11px;border:1px solid #e2e8f0;width:90px">数量</th>
        <th style="padding:11px;border:1px solid #e2e8f0;width:120px;text-align:right">单价</th>
        <th style="padding:11px;border:1px solid #e2e8f0;width:130px;text-align:right">小计</th>
      </tr>
    </thead>
    <tbody>${rows || '<tr><td colspan="5" style="padding:18px;text-align:center;color:#94a3b8">明细待补充</td></tr>'}</tbody>
  </table>
  <div style="margin-top:16px;padding:14px 16px;background:#f0f7ff;border-radius:8px;display:flex;justify-content:space-between;align-items:center">
    <div style="font-size:13px;color:#334155">合计金额（人民币大写）：<b>${amountToChinese(total)}</b></div>
    <div style="font-size:21px;font-weight:800;color:#1d4ed8">¥${total.toFixed(2)}</div>
  </div>
  <div style="margin-top:20px;font-size:12px;color:#64748b;line-height:1.9">
    <div>说明：1. 本报价为参考方案报价，最终价格与交付周期以双方确认的合同为准；2. 本报价自出具之日起 7 天内有效。</div>
  </div>
  <div style="margin-top:34px;display:flex;justify-content:space-between;font-size:13px;color:#334155">
    <div>客户确认（签字/盖章）：______________</div>
    <div>${escHtml(opts.companyName || opts.companyShort || '')}（盖章）</div>
  </div>
</div>
</body></html>`;
  return { html, total };
}

function buildQuoteText(quoteNo: string, items: any[], total: number, companyName: string): string {
  const lines = items.map((it, i) => `${i + 1}. ${it.name}${it.spec ? `（${it.spec}）` : ''}：${it.qty}${it.unit || '台'} × ¥${Number(it.unit_price).toFixed(2)} = ¥${(Number(it.qty) * Number(it.unit_price)).toFixed(2)}`);
  return `您好，这是为您整理的报价方案（单号 ${quoteNo}）：\n${lines.join('\n')}\n合计：¥${total.toFixed(2)}（${amountToChinese(total)}）\n报价有效期 7 天。如需调整配置或了解安装交付细节，随时跟我说～\n${companyName || ''}`;
}

/* ---------------- 客户会话与聊天预览 ---------------- */

export async function listWecomConversations(
  userId: number,
  filters: { stage?: string; keyword?: string; limit?: number; agentId?: number } = {},
) {
  const where: string[] = ['c.user_id = $1'];
  const params: any[] = [userId];
  if (filters.stage && filters.stage !== 'all' && (DEAL_STAGES as readonly string[]).includes(filters.stage)) {
    params.push(filters.stage);
    where.push(`c.deal_stage = $${params.length}`);
  }
  if (filters.keyword && filters.keyword.trim()) {
    params.push(`%${filters.keyword.trim()}%`);
    where.push(`(c.name ILIKE $${params.length} OR COALESCE(c.corp_name,'') ILIKE $${params.length})`);
  }
  if (filters.agentId && Number(filters.agentId) > 0) {
    params.push(Number(filters.agentId));
    const idx = params.length;
    where.push(`(gl.agent_id = $${idx} OR c.follow_userid = (SELECT wecom_userid FROM growth_agent WHERE id = $${idx} AND user_id = $1))`);
  }
  params.push(Math.min(500, Math.max(1, Number(filters.limit) || 200)));
  const r = await query(
    `SELECT c.*, bc.name AS business_card_name, bc.theme_color AS business_card_color,
       COALESCE(gl.agent_id, (SELECT a2.id FROM growth_agent a2 WHERE a2.user_id = c.user_id AND a2.wecom_userid = c.follow_userid LIMIT 1)) AS owner_agent_id,
       COALESCE(gl_agent.name, (SELECT a3.name FROM growth_agent a3 WHERE a3.user_id = c.user_id AND a3.wecom_userid = c.follow_userid LIMIT 1)) AS owner_agent_name,
       (SELECT content FROM growth_wecom_message m WHERE m.user_id = c.user_id AND m.external_userid = c.external_userid
          AND COALESCE(m.msg_type, 'text') NOT IN ('event', 'system') ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_preview,
       (SELECT created_at FROM growth_wecom_message m WHERE m.user_id = c.user_id AND m.external_userid = c.external_userid
          AND COALESCE(m.msg_type, 'text') NOT IN ('event', 'system') ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_real_msg_at,
       (SELECT COUNT(*)::int FROM growth_wecom_action a WHERE a.user_id = c.user_id AND a.external_userid = c.external_userid AND a.stage = 'pending_review') AS pending_count
     FROM growth_wecom_customer c
     LEFT JOIN growth_business_card bc ON bc.id = c.business_card_id
     LEFT JOIN growth_lead gl ON gl.id = c.lead_id AND gl.user_id = c.user_id
     LEFT JOIN growth_agent gl_agent ON gl_agent.id = gl.agent_id AND gl_agent.user_id = c.user_id
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(c.last_msg_at, c.updated_at, c.created_at) DESC
     LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}

export async function getWecomConversationDetail(userId: number, externalUserid: string) {
  const c = await query(
    `SELECT c.*, bc.name AS business_card_name, bc.theme_color AS business_card_color
     FROM growth_wecom_customer c LEFT JOIN growth_business_card bc ON bc.id = c.business_card_id
     WHERE c.user_id = $1 AND c.external_userid = $2`,
    [userId, externalUserid],
  );
  if (!c.rows[0]) return null;
  const [msgRes, qRes, aRes] = await Promise.all([
    query(
      `SELECT id, direction, msg_type, content, created_at FROM growth_wecom_message
       WHERE user_id = $1 AND external_userid = $2 ORDER BY created_at DESC, id DESC LIMIT 80`,
      [userId, externalUserid],
    ),
    query(`SELECT id, title, quote_no, items, total_amount, below_floor, floor_reason, status, created_at FROM growth_wecom_quote WHERE user_id = $1 AND external_userid = $2 ORDER BY id DESC LIMIT 10`, [userId, externalUserid]),
    query(`SELECT id, kind, stage, title, content, result, error, created_at, updated_at FROM growth_wecom_action WHERE user_id = $1 AND external_userid = $2 ORDER BY id DESC LIMIT 30`, [userId, externalUserid]),
  ]);
  return { customer: c.rows[0], messages: msgRes.rows.reverse().map(normalizeHistoryMessage), quotes: qRes.rows, actions: aRes.rows };
}

export async function updateWecomCustomerDeal(
  userId: number,
  externalUserid: string,
  patch: { deal_stage?: string; business_card_id?: number | null; lead_id?: number | null; contact_phone?: string; ai_note?: string },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [userId, externalUserid];
  const push = (col: string, val: any) => { params.push(val); sets.push(`${col} = $${params.length}`); };
  if (patch.deal_stage !== undefined) {
    if (!(DEAL_STAGES as readonly string[]).includes(patch.deal_stage)) return null;
    push('deal_stage', patch.deal_stage);
  }
  if (patch.business_card_id !== undefined) push('business_card_id', patch.business_card_id ? Number(patch.business_card_id) : null);
  if (patch.lead_id !== undefined) push('lead_id', patch.lead_id ? Number(patch.lead_id) : null);
  if (patch.contact_phone !== undefined) push('contact_phone', String(patch.contact_phone || '').trim() || null);
  if (patch.ai_note !== undefined) push('ai_note', String(patch.ai_note || '').slice(0, 2000) || null);
  await query(`UPDATE growth_wecom_customer SET ${sets.join(', ')} WHERE user_id = $1 AND external_userid = $2`, params);
  return getWecomConversationDetail(userId, externalUserid);
}

/** 写一条消息/时间线事件（event 仅作系统进度，不冒充客户聊天气泡） */
export async function appendWecomMessage(
  userId: number,
  externalUserid: string,
  direction: 'in' | 'out' | 'event',
  content: string,
  msgType = 'text',
) {
  const text = String(content || '').trim().slice(0, 4000);
  if (!text || !externalUserid) return;
  await query(
    `INSERT INTO growth_wecom_message (user_id, external_userid, direction, msg_type, content)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, externalUserid, direction === 'event' ? 'out' : direction, direction === 'event' ? 'event' : msgType, text],
  );
  await query(
    `UPDATE growth_wecom_customer SET last_msg_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND external_userid = $2`,
    [userId, externalUserid],
  );
}

/** 把历史写入的 event 日志在返回时保持 msg_type='event' 标记（兼容老数据：direction='in' 但内容像系统事件） */
export function normalizeHistoryMessage(m: any) {
  const isEvent = m.msg_type === 'event' || m.msg_type === 'welcome_log' ||
    (m.msg_type === 'welcome' && m.direction !== 'in') ||
    /^(客户已添加成员|成员已删除客户|客户已删除成员|自动欢迎语|已关联线索|客户已添加，但未配置)/.test(String(m.content || ''));
  if (isEvent) return { ...m, msg_type: 'event', is_system: true };
  return { ...m, is_system: false };
}

/* ---------------- 上下文辅助：业务卡与 AI 调用 ---------------- */

async function resolveCustomerBizCard(userId: number, cust: any) {
  if (cust.business_card_id) {
    const bc = await getBusinessCard(userId, Number(cust.business_card_id));
    if (bc) return bc;
  }
  if (cust.follow_userid) {
    const ag = await query(
      `SELECT a.business_card_id FROM growth_agent a WHERE a.user_id = $1 AND a.name = $2 LIMIT 1`,
      [userId, cust.follow_userid],
    );
    if (ag.rows[0]?.business_card_id) {
      const bc = await getBusinessCard(userId, Number(ag.rows[0].business_card_id));
      if (bc) return bc;
    }
  }
  const first = await query(`SELECT id FROM growth_business_card WHERE user_id = $1 AND enabled = true ORDER BY id DESC LIMIT 1`, [userId]);
  return first.rows[0]?.id ? getBusinessCard(userId, first.rows[0].id) : null;
}

async function callAiJsonOrText(userId: number, system: string, prompt: string, maxTokens = 1000): Promise<string> {
  const config = await getModuleModelConfigCompat(userId, 'growth');
  if (!config?.api_key_encrypted || !config?.base_url || !config?.model_name) {
    throw new Error('未配置聚量AI获客专用 AI 模型（请前往门户「API 管理」为聚量AI获客配置大模型 API Key）');
  }
  const apiKey = decrypt(config.api_key_encrypted);
  if (!apiKey) throw new Error('AI KEY 解密失败');
  const r = await chatCompletion({
    baseUrl: config.base_url,
    apiKey,
    model: config.model_name,
    messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    temperature: 0.3,
    maxTokens,
    timeout: 35000,
  });
  return String(r.content || '').trim();
}

function parseJsonFromText(text: string): any {
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* try extract */ }
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/* ---------------- 报价引擎 ---------------- */

export function validateQuoteFloor(items: any[], cfg: WecomDealConfig): { belowFloor: boolean; reason: string; discount: number; total: number } {
  const total = Math.round(items.reduce((s, it) => s + Number(it.qty || 1) * Number(it.unit_price || 0), 0) * 100) / 100;
  const origTotal = items.reduce((s, it) => s + Number(it.qty || 1) * Number(it.list_price ?? it.unit_price ?? 0), 0);
  const discount = origTotal > 0 ? Math.round((total / origTotal) * 1000) / 1000 : 1;
  const reasons: string[] = [];
  if (items.length === 0 || total <= 0) reasons.push('报价明细为空或合计金额为 0，需老板补充确认价格');
  if (discount < Number(cfg.min_discount)) reasons.push(`成交折扣 ${(discount * 100).toFixed(1)}% 低于底线折扣 ${(Number(cfg.min_discount) * 100).toFixed(0)}%`);
  if (cfg.min_total_amount > 0 && total < Number(cfg.min_total_amount)) reasons.push(`合计 ¥${total} 低于最低总价底线 ¥${cfg.min_total_amount}`);
  for (const it of items) {
    if (it.list_price > 0 && Number(it.unit_price) / Number(it.list_price) < Number(cfg.min_discount)) {
      it.below_floor_item = true;
    } else {
      it.below_floor_item = false;
    }
  }
  return { belowFloor: reasons.length > 0, reason: reasons.join('；'), discount, total };
}

export async function createQuoteForCustomer(
  userId: number,
  externalUserid: string,
  opts: { items?: any[]; note?: string; title?: string } = {},
) {
  const detail = await getWecomConversationDetail(userId, externalUserid);
  if (!detail) return { error: '未找到该企业微信客户，请先在列表同步或确认 external_userid' as const };
  const cust = detail.customer;
  const cfg = await getWecomDealConfig(userId);
  const bizCard = await resolveCustomerBizCard(userId, cust);
  const company = await getCompanyProfile(userId);

  let items: any[] = [];
  if (Array.isArray(opts.items) && opts.items.length > 0) {
    items = opts.items.slice(0, 30).map((it: any) => ({
      name: String(it.name || '').slice(0, 120),
      spec: String(it.spec || '').slice(0, 160),
      unit: String(it.unit || '台').slice(0, 16),
      qty: Math.max(0.01, Number(it.qty) || 1),
      list_price: Math.max(0, Number(it.list_price ?? it.unit_price ?? 0)),
      unit_price: Math.max(0, Number(it.unit_price ?? it.list_price ?? 0)),
    })).filter((x: any) => x.name);
  } else {
    const chatCtx = detail.messages
      .filter((m) => m.msg_type !== 'event')
      .slice(-20)
      .map((m) => `${m.direction === 'in' ? '客户' : '我方'}：${m.content}`)
      .join('\n');
    const sys = '你是专业报价助理。根据业务卡片的产品/服务价格信息与客户对话需求，提取结构化报价明细 JSON。只能从业务资料或客户明确提到的规格与价格推导，业务卡未给出明确单价时把 list_price 和 unit_price 填 0（让老板在审核时填价），绝不凭空编造高价或低价。只输出 JSON：{"title":"方案简称","items":[{"name":"名称","spec":"规格","unit":"台/套/项","qty":1,"list_price":原价数字,"unit_price":折后单价数字}]}';
    const usr = `业务资料：\n${bizCard ? buildBusinessCardDigest(bizCard, company) : '未配置业务卡'}\n\n客户：${cust.name || externalUserid}\n客户补充要求：${opts.note || '无'}\n最近对话：\n${chatCtx}\n请输出报价明细 JSON。`;
    try {
      const raw = await callAiJsonOrText(userId, sys, usr, 1200);
      const j = parseJsonFromText(raw);
      if (j && Array.isArray(j.items)) {
        items = j.items.slice(0, 30).map((it: any) => ({
          name: String(it.name || '').slice(0, 120),
          spec: String(it.spec || '').slice(0, 160),
          unit: String(it.unit || '台').slice(0, 16),
          qty: Math.max(0.01, Number(it.qty) || 1),
          list_price: Math.max(0, Number(it.list_price) || 0),
          unit_price: Math.max(0, Number(it.unit_price) || 0),
        })).filter((x: any) => x.name);
      }
    } catch {
      items = [];
    }
  }

  const check = validateQuoteFloor(items, cfg);
  const quoteNo = `Q-${beijingDateStr().replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const title = String(opts.title || (bizCard ? `${bizCard.name}报价方案` : '产品与服务报价方案')).slice(0, 150);
  const { html } = buildQuoteHtml({
    quoteNo,
    customerName: cust.name || externalUserid,
    companyName: company?.company_name || '',
    companyShort: company?.company_short_name || company?.company_name || '',
    city: bizCard?.region || company?.city || '',
    items,
    belowFloor: check.belowFloor,
    floorReason: check.reason,
  });
  const companyName = company?.company_short_name || company?.company_name || '';
  const quoteText = items.length > 0
    ? buildQuoteText(quoteNo, items, check.total, companyName)
    : `您好，关于您咨询的方案，具体报价我们需要结合您的配置需求核算。您可以把需要的数量或预算告诉我，我整理一份准确报价单发给您！${companyName}`;

  const needReview = cfg.quote_require_approval !== false || check.belowFloor || items.length === 0 || check.total <= 0;
  const approvedNow = !needReview && cfg.quote_auto_send === true;

  const qRes = await query(
    `INSERT INTO growth_wecom_quote
       (user_id, external_userid, customer_name, biz_card_id, title, quote_no, items, total_amount, discount, below_floor, floor_reason, doc_html, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [userId, externalUserid, cust.name || '', bizCard?.id || null, title, quoteNo, JSON.stringify(items), check.total, check.discount, check.belowFloor, check.reason, html, approvedNow ? 'approved' : 'pending_review'],
  );
  const quote = qRes.rows[0];

  const aRes = await query(
    `INSERT INTO growth_wecom_action
       (user_id, external_userid, lead_id, customer_name, kind, stage, channel, need_review, title, content, payload, biz_card_id)
     VALUES ($1,$2,$3,$4,'quote',$5,'pc_host',$6,$7,$8,$9::jsonb,$10) RETURNING *`,
    [userId, externalUserid, cust.lead_id || null, cust.name || '', approvedNow ? 'approved' : 'pending_review', needReview, title, quoteText, JSON.stringify({ quote_id: quote.id, quote_no: quoteNo, items, below_floor: check.belowFloor, floor_reason: check.reason }), bizCard?.id || null],
  );
  await query(`UPDATE growth_wecom_quote SET action_id = $2 WHERE id = $1`, [quote.id, aRes.rows[0].id]);
  await appendWecomMessage(userId, externalUserid, 'event', `已生成报价方案 ${quoteNo}（合计 ¥${check.total.toFixed(2)}），${approvedNow ? '已进入发送队列' : '待老板审核'}${check.belowFloor ? '（触发底价警示：' + check.reason + '）' : ''}`);
  return { quote: { ...quote, doc_html: html }, action: aRes.rows[0] };
}

export async function getWecomQuoteDetail(userId: number, quoteId: number) {
  const r = await query(`SELECT * FROM growth_wecom_quote WHERE id = $1 AND user_id = $2`, [quoteId, userId]);
  return r.rows[0] || null;
}

/* ---------------- 合同与面谈与代发 ---------------- */

export async function createContractForCustomer(
  userId: number,
  externalUserid: string,
  opts: { content?: string; title?: string } = {},
) {
  const detail = await getWecomConversationDetail(userId, externalUserid);
  if (!detail) return { error: '客户不存在' as const };
  const cust = detail.customer;
  const cfg = await getWecomDealConfig(userId);
  const bizCard = await resolveCustomerBizCard(userId, cust);
  const company = await getCompanyProfile(userId);
  const companyName = company?.company_name || company?.company_short_name || '我司';
  const latestQuote = detail.quotes[0];

  let content = String(opts.content || '').trim();
  if (!content) {
    const amountStr = latestQuote ? `¥${Number(latestQuote.total_amount).toFixed(2)}` : '以双方最终确认为准';
    const itemsText = latestQuote && Array.isArray(latestQuote.items) && latestQuote.items.length
      ? latestQuote.items.map((it: any, i: number) => `${i + 1}. ${it.name}${it.spec ? `（${it.spec}）` : ''} ${it.qty}${it.unit || '台'} × ¥${it.unit_price}`).join('\n')
      : (bizCard?.products_services || '以双方确认的产品与服务清单为准');
    content = [
      `《产品与服务购销合同（草案）》`,
      `合同编号：HT-${beijingDateStr().replace(/-/g, '')}-${Math.floor(Math.random() * 900 + 100)}`,
      `甲方（卖方）：${companyName}`,
      `乙方（买方/客户）：${cust.name || '客户（待填写全称）'}`,
      ``,
      `一、合同标的与金额`,
      itemsText,
      `合同总金额：${amountStr}`,
      `二、交付与安装：双方确认订单后按约定工期交付并完成安装调试（具体交付日期以书面确认为准）。`,
      `三、付款方式：合同签订后按约定比例支付预付款，验收合格后结清尾款（可对公转账或开具发票）。`,
      `四、质量保证与售后：产品按国家三包及厂家质保政策执行，提供售后技术支持。`,
      `五、违约责任与争议解决：双方友好协商解决争议，协商不成可向甲方所在地人民法院提起诉讼。`,
      `（本合同为 AI 根据当前业务资料整理的草案，经老板审核确认后方可对外发起签署）`,
    ].join('\n');
  }

  const needReview = cfg.contract_require_approval !== false;
  const approvedNow = !needReview && cfg.contract_auto_send === true;
  const title = String(opts.title || `合同签署 · ${cust.name || externalUserid}`).slice(0, 150);
  const mcpReady = !!(cfg.contract_mcp.enabled && cfg.contract_mcp.create_tool);
  const aRes = await query(
    `INSERT INTO growth_wecom_action
       (user_id, external_userid, lead_id, customer_name, kind, stage, channel, need_review, title, content, payload, biz_card_id)
     VALUES ($1,$2,$3,$4,'contract',$5,'mcp_contract',$6,$7,$8,$9::jsonb,$10) RETURNING *`,
    [userId, externalUserid, cust.lead_id || null, cust.name || '', approvedNow ? 'approved' : 'pending_review', needReview, title, content, JSON.stringify({ contract_text: content, mcp_ready: mcpReady, sign_tool: cfg.contract_mcp.create_tool || '' }), bizCard?.id || null],
  );
  await appendWecomMessage(userId, externalUserid, 'event', `已生成合同草案「${title}」，${approvedNow ? '已进入 MCP 签署执行队列' : '待老板审核'}${mcpReady ? '' : '（提示：尚未绑定电子合同 MCP 工具，执行前需先配置或导出合同文本发送）'}`);
  return { action: aRes.rows[0] };
}

export async function createMeetingInvite(
  userId: number,
  externalUserid: string,
  opts: { time_text?: string; location?: string; content?: string } = {},
) {
  const detail = await getWecomConversationDetail(userId, externalUserid);
  if (!detail) return { error: '客户不存在' as const };
  const cust = detail.customer;
  const cfg = await getWecomDealConfig(userId);
  const content = String(opts.content || '').trim() || [
    `${cust.name || '您好'}您好，关于咱们刚才聊的方案细节，想约您做个简短的当面/视频沟通，把配置和落地细节一次给您讲透。`,
    `建议时间：${opts.time_text || '明天上午 10:00（也可按您的空档调整）'}`,
    `沟通地点/方式：${opts.location || '可到贵司现场拜访，或视频会议均可'}`,
    `您看这个时间方便吗？`,
  ].join('\n');
  const needReview = cfg.meeting_require_approval !== false;
  const aRes = await query(
    `INSERT INTO growth_wecom_action
       (user_id, external_userid, lead_id, customer_name, kind, stage, channel, need_review, title, content, payload)
     VALUES ($1,$2,$3,$4,'meeting',$5,'pc_host',$6,$7,$8,$9::jsonb) RETURNING *`,
    [userId, externalUserid, cust.lead_id || null, cust.name || '', needReview ? 'pending_review' : 'approved', needReview, `邀约面谈 · ${cust.name || ''}`, content, JSON.stringify({ time_text: opts.time_text || '', location: opts.location || '' })],
  );
  await appendWecomMessage(userId, externalUserid, 'event', `已生成面谈邀约${needReview ? '，待老板审核后发送' : '，已进入发送队列'}`);
  return { action: aRes.rows[0] };
}

export async function createWecomDirectMessage(
  userId: number,
  externalUserid: string,
  content: string,
) {
  const detail = await getWecomConversationDetail(userId, externalUserid);
  if (!detail) return { error: '客户不存在' as const };
  const text = String(content || '').trim().slice(0, 3000);
  if (!text) return { error: '消息内容不能为空' as const };
  const cust = detail.customer;
  // 老板在输入框确认点击发送：属于已确认动作，直接进入 approved 队列由桌面窗口托管代发
  const aRes = await query(
    `INSERT INTO growth_wecom_action
       (user_id, external_userid, lead_id, customer_name, kind, stage, channel, need_review, title, content)
     VALUES ($1,$2,$3,$4,'message','approved','pc_host',false,$5,$6) RETURNING *`,
    [userId, externalUserid, cust.lead_id || null, cust.name || '', `回复客户 · ${String(text).slice(0, 24)}`, text],
  );
  return { action: aRes.rows[0] };
}

/** 创建「按手机号自动加微」动作（PC 窗口托管执行） */
export async function createAddContactTask(userId: number, phone: string, remark?: string, leadId?: number) {
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!/^1[3-9]\d{9}$/.test(cleanPhone)) return { error: '请填写有效的 11 位手机号' as const };
  const cfg = await getWecomDealConfig(userId);
  const approvedNow = cfg.contact_add_auto === true;
  const aRes = await query(
    `INSERT INTO growth_wecom_action
       (user_id, lead_id, customer_name, kind, stage, channel, need_review, title, content, payload)
     VALUES ($1,$2,$3,'add_contact',$4,'pc_host',$5,$6,$7,$8::jsonb) RETURNING *`,
    [userId, leadId || null, remark || cleanPhone, approvedNow ? 'approved' : 'pending_review', !approvedNow, `添加微信客户 ${remark || cleanPhone}`, `您好，我是刚才和您沟通的顾问，给您发一下方案资料～`, JSON.stringify({ phone: cleanPhone, remark: remark || '', greeting: `您好，我是刚才和您沟通的顾问，给您发一下方案资料～` })],
  );
  return { action: aRes.rows[0] };
}

/* ---------------- 审核与执行队列 ---------------- */

export async function listWecomActions(userId: number, filters: { stage?: string; kind?: string; limit?: number } = {}) {
  const where: string[] = ['user_id = $1'];
  const params: any[] = [userId];
  if (filters.stage && filters.stage !== 'all') { params.push(filters.stage); where.push(`stage = $${params.length}`); }
  if (filters.kind && filters.kind !== 'all') { params.push(filters.kind); where.push(`kind = $${params.length}`); }
  params.push(Math.min(300, Math.max(1, Number(filters.limit) || 100)));
  const r = await query(`SELECT * FROM growth_wecom_action WHERE ${where.join(' AND ')} ORDER BY CASE WHEN stage='pending_review' THEN 0 ELSE 1 END, id DESC LIMIT $${params.length}`, params);
  return r.rows;
}

export async function getWecomOverviewStats(userId: number) {
  const r = await query(
    `SELECT
       (SELECT COUNT(*)::int FROM growth_wecom_customer WHERE user_id = $1 AND deal_stage NOT IN ('won','lost')) AS active_customers,
       (SELECT COUNT(*)::int FROM growth_wecom_customer WHERE user_id = $1 AND deal_stage = 'won') AS won_customers,
       (SELECT COUNT(*)::int FROM growth_wecom_action WHERE user_id = $1 AND stage = 'pending_review') AS pending_review,
       (SELECT COUNT(*)::int FROM growth_wecom_action WHERE user_id = $1 AND stage IN ('approved','executing')) AS in_queue,
       (SELECT COUNT(*)::int FROM growth_lead WHERE user_id = $1 AND (contact_phone IS NOT NULL OR contact_wechat IS NOT NULL) AND (wecom_friend_status IS NULL OR wecom_friend_status <> 'passed')) AS leads_with_contact_unadded`,
    [userId],
  );
  return r.rows[0];
}

export async function reviewWecomAction(
  userId: number,
  actionId: number,
  input: { decision: 'approve' | 'reject'; content?: string; items?: any[] },
) {
  const r = await query(`SELECT * FROM growth_wecom_action WHERE id = $1 AND user_id = $2`, [actionId, userId]);
  const action = r.rows[0];
  if (!action) return { error: '动作单不存在' as const };

  if (input.decision === 'reject') {
    await query(`UPDATE growth_wecom_action SET stage = 'rejected', reviewed_at = NOW(), updated_at = NOW() WHERE id = $1`, [actionId]);
    if (action.kind === 'quote' && action.payload?.quote_id) {
      await query(`UPDATE growth_wecom_quote SET status = 'rejected', updated_at = NOW() WHERE id = $1`, [Number(action.payload.quote_id)]);
    }
    if (action.external_userid) await appendWecomMessage(userId, action.external_userid, 'event', `老板驳回了「${action.title || action.kind}」`);
    return { ok: true, stage: 'rejected' };
  }

  let content = input.content !== undefined ? String(input.content || '').trim() : action.content;
  const payload = { ...(action.payload || {}) };
  if (action.kind === 'quote' && Array.isArray(input.items)) {
    const cfg = await getWecomDealConfig(userId);
    const items = input.items.slice(0, 30).map((it: any) => ({
      name: String(it.name || '').slice(0, 120),
      spec: String(it.spec || '').slice(0, 160),
      unit: String(it.unit || '台').slice(0, 16),
      qty: Math.max(0.01, Number(it.qty) || 1),
      list_price: Math.max(0, Number(it.list_price ?? it.unit_price ?? 0)),
      unit_price: Math.max(0, Number(it.unit_price ?? it.list_price ?? 0)),
    })).filter((x: any) => x.name);
    const check = validateQuoteFloor(items, cfg);
    payload.items = items;
    payload.below_floor = check.belowFloor;
    payload.floor_reason = check.reason;
    content = buildQuoteText(String(payload.quote_no || ''), items, check.total, '');
    if (payload.quote_id) {
      const company = await getCompanyProfile(userId);
      const { html } = buildQuoteHtml({
        quoteNo: String(payload.quote_no || ''),
        customerName: action.customer_name || '',
        companyName: company?.company_name || '',
        companyShort: company?.company_short_name || company?.company_name || '',
        items,
        belowFloor: check.belowFloor,
        floorReason: check.reason,
      });
      await query(
        `UPDATE growth_wecom_quote SET items = $2::jsonb, total_amount = $3, discount = $4, below_floor = $5, floor_reason = $6, doc_html = $7, status = 'approved', updated_at = NOW() WHERE id = $1`,
        [Number(payload.quote_id), JSON.stringify(items), check.total, check.discount, check.belowFloor, check.reason, html],
      );
    }
  }
  if (action.kind === 'quote' && content && payload.quote_id && !Array.isArray(input.items)) {
    await query(`UPDATE growth_wecom_quote SET status = 'approved', updated_at = NOW() WHERE id = $1`, [Number(payload.quote_id)]);
  }

  await query(
    `UPDATE growth_wecom_action SET stage = 'approved', content = $2, payload = $3::jsonb, reviewed_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [actionId, content, JSON.stringify(payload)],
  );
  if (action.external_userid) await appendWecomMessage(userId, action.external_userid, 'event', `老板已审核通过「${action.title || action.kind}」，已加入执行发送队列`);
  return { ok: true, stage: 'approved' };
}

export async function cancelWecomAction(userId: number, actionId: number) {
  await query(
    `UPDATE growth_wecom_action SET stage = 'rejected', updated_at = NOW() WHERE id = $1 AND user_id = $2 AND stage IN ('pending_review', 'approved')`,
    [actionId, userId],
  );
  return { ok: true };
}

/** 桌面执行器原子领取 approved 任务（FOR UPDATE SKIP LOCKED 防重复执行） */
export async function dequeueApprovedWecomActions(userId: number, limit = 4) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT * FROM growth_wecom_action
       WHERE user_id = $1 AND stage = 'approved'
       ORDER BY CASE WHEN kind = 'message' THEN 0 ELSE 1 END, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [userId, Math.min(10, Math.max(1, limit))],
    );
    const ids = r.rows.map((x: any) => Number(x.id));
    if (ids.length > 0) {
      await client.query(`UPDATE growth_wecom_action SET stage = 'executing', updated_at = NOW() WHERE id = ANY($1::int[])`, [ids]);
    }
    await client.query('COMMIT');
    return r.rows.map((x: any) => ({ ...x, stage: 'executing' }));
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export async function completeWecomAction(
  userId: number,
  actionId: number,
  input: { ok: boolean; result?: any; error?: string; sync_out_message?: boolean },
) {
  const r = await query(`SELECT * FROM growth_wecom_action WHERE id = $1 AND user_id = $2`, [actionId, userId]);
  const action = r.rows[0];
  if (!action) return null;
  const nextStage = input.ok ? 'done' : 'failed';
  await query(
    `UPDATE growth_wecom_action SET stage = $3, result = COALESCE($4::jsonb, result), error = $5, executed_at = NOW(), updated_at = NOW() WHERE id = $1 AND user_id = $2`,
    [actionId, userId, nextStage, JSON.stringify(input.result || {}), input.error || null],
  );

  if (input.ok) {
    if (action.kind === 'quote') {
      const qid = Number(action.payload?.quote_id || 0);
      if (qid) await query(`UPDATE growth_wecom_quote SET status = 'sent', updated_at = NOW() WHERE id = $1`, [qid]);
      if (action.external_userid) {
        await query(`UPDATE growth_wecom_customer SET deal_stage = CASE WHEN deal_stage IN ('new','following') THEN 'quoting' ELSE deal_stage END, updated_at = NOW() WHERE user_id = $1 AND external_userid = $2`, [userId, action.external_userid]);
      }
      if (action.external_userid && action.content) {
        await appendWecomMessage(userId, action.external_userid, 'out', action.content, 'text');
      }
    } else if (action.kind === 'contract') {
      if (action.external_userid) {
        await query(`UPDATE growth_wecom_customer SET deal_stage = CASE WHEN deal_stage <> 'won' THEN 'contracting' ELSE deal_stage END, updated_at = NOW() WHERE user_id = $1 AND external_userid = $2`, [userId, action.external_userid]);
      }
      const signUrl = input.result?.sign_url || input.result?.url || input.result?.signUrl || '';
      const summary = signUrl
        ? `已为您生成电子合同，点击链接完成签署：${signUrl}`
        : `电子合同已通过签署工具提交（返回：${JSON.stringify(input.result || {}).slice(0, 300)}）`;
      if (action.external_userid) {
        await appendWecomMessage(userId, action.external_userid, input.result?.sent_to_client ? 'out' : 'event', summary, input.result?.sent_to_client ? 'text' : 'event');
      }
    } else if (action.kind === 'meeting' || action.kind === 'message') {
      if (action.external_userid && input.sync_out_message !== false) {
        await appendWecomMessage(userId, action.external_userid, 'out', action.content, 'text');
      }
    }
  } else if (action.external_userid) {
    await appendWecomMessage(userId, action.external_userid, 'event', `「${action.title || action.kind}」执行未完成：${String(input.error || '').slice(0, 200)}`);
  }
  return { ok: true, stage: nextStage };
}

/* ---------------- AI 跟进话术建议 ---------------- */

export async function suggestWecomFollowUp(userId: number, externalUserid: string, instruction?: string) {
  const detail = await getWecomConversationDetail(userId, externalUserid);
  if (!detail) return { error: '客户不存在' as const };
  const cust = detail.customer;
  const bizCard = await resolveCustomerBizCard(userId, cust);
  const company = await getCompanyProfile(userId);
  const chatCtx = detail.messages
    .filter((m) => m.msg_type !== 'event')
    .slice(-20)
    .map((m) => `${m.direction === 'in' ? '客户' : '我方'}：${m.content}`)
    .join('\n');
  const sys = [
    `你是资深微信成交顾问，正在代表【${bizCard?.name || '本公司业务'}】与客户微信沟通，当前阶段：${DEAL_STAGE_LABELS[cust.deal_stage] || cust.deal_stage}。`,
    '任务：根据聊天上下文写一条可直接发给客户的微信回复话术，推进成单（了解需求、解答顾虑、邀约报价确认、合同推进或约面谈，自然选择最适合下一步的动作）。',
    '要求：自然微信口语，像真人销售，不要官方腔；1~3 句话、控制在 120 字内；只围绕这一项业务，不编造资料里没有的报价数字；不承诺无法兑现条款。',
    bizCard ? buildBusinessCardDigest(bizCard, company) : '',
    '只输出话术正文本身，不要带引号或解释。',
  ].filter(Boolean).join('\n');
  const text = await callAiJsonOrText(userId, sys, `客户：${cust.name || ''}\n最近对话：\n${chatCtx || '（暂无历史聊天文字记录）'}\n老板补充指令：${instruction || '根据上下文给出最佳下一步跟进话术'}`, 400);
  return { reply: text.replace(/^["「]|["」]$/g, '').trim() };
}

/* ---------------- 企微官方「联系我」渠道活码 ---------------- */

export async function createWecomContactWay(userId: number, input: { leadId?: number; remark?: string } = {}) {
  const { token } = await getWecomAccessToken(userId);
  const state = input.leadId ? `lead_${Number(input.leadId)}` : undefined;
  // 企微 add_contact_way 要求指定使用该活码的成员 user（或部门 party），自动取客户联系成员列表首位成员
  let followUser: string = '';
  try {
    const fr = await axios.get(`https://qyapi.weixin.qq.com/cgi-bin/externalcontact/get_follow_user_list?access_token=${token}`, { timeout: 12000 });
    const users: string[] = Array.isArray((fr.data as any)?.follow_user) ? (fr.data as any).follow_user : [];
    followUser = users[0] || '';
  } catch { /* ignore */ }
  if (!followUser) {
    const cu = await query(`SELECT follow_userid FROM growth_wecom_customer WHERE user_id = $1 AND follow_userid IS NOT NULL LIMIT 1`, [userId]);
    followUser = cu.rows[0]?.follow_userid || '';
  }
  if (!followUser) return { error: '未查询到企业微信「客户联系」使用成员，请先在企微后台为客户联系应用配置可使用成员' };
  const body: any = { type: 1, scene: 2, style: 1, user: [followUser], remark: String(input.remark || '抖音留资客户自动承接').slice(0, 100), skip_verify: true };
  if (state) body.state = state;
  try {
    const resp = await axios.post(`https://qyapi.weixin.qq.com/cgi-bin/externalcontact/add_contact_way?access_token=${token}`, body, { timeout: 15000 });
    const d: any = resp.data || {};
    if (d.errcode !== 0) return { error: `企微接口返回错误 ${d.errcode}：${d.errmsg}` };
    return { config_id: d.config_id, qr_code: d.qr_code, state, remark: body.remark };
  } catch (e: any) {
    return { error: `调用企微活码接口失败：${e.message}` };
  }
}

/* ---------------- 运营自动化规则 CRUD 与定时调度 ---------------- */

export const OPS_RULE_TYPES = ['greeting', 'follow_up', 'festival', 'moment_post', 'moment_engage'];
export const OPS_RULE_LABELS: Record<string, string> = {
  greeting: '日常问候',
  follow_up: '定期回访',
  festival: '节日祝福',
  moment_post: '朋友圈定时发表',
  moment_engage: '朋友圈互动（刷圈点赞评论）',
};

export async function listWecomOpsRules(userId: number) {
  const r = await query(`SELECT * FROM growth_wecom_ops_rule WHERE user_id = $1 ORDER BY id DESC`, [userId]);
  return r.rows;
}

export async function saveWecomOpsRule(userId: number, input: any, id?: number | null) {
  const ruleType = OPS_RULE_TYPES.includes(String(input.rule_type)) ? String(input.rule_type) : 'follow_up';
  const name = String(input.name || OPS_RULE_LABELS[ruleType]).trim().slice(0, 128);
  const vals = {
    rule_type: ruleType,
    name,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : false,
    schedule_time: /^\d{2}:\d{2}$/.test(String(input.schedule_time || '')) ? String(input.schedule_time) : '09:30',
    interval_days: Math.max(1, Math.min(365, Number(input.interval_days) || (ruleType === 'greeting' ? 1 : 3))),
    festival_md: input.festival_md ? String(input.festival_md).slice(0, 5) : null,
    stage_filter: JSON.stringify(Array.isArray(input.stage_filter) ? input.stage_filter : []),
    inactive_days: Math.max(1, Math.min(90, Number(input.inactive_days) || 3)),
    content: String(input.content || '').slice(0, 2000) || null,
    use_ai: Boolean(input.use_ai),
    images: JSON.stringify(Array.isArray(input.images) ? input.images.slice(0, 9) : []),
    channel: ['review', 'approved', 'moment_task'].includes(String(input.channel)) ? String(input.channel) : 'review',
    need_review: input.need_review !== undefined ? Boolean(input.need_review) : true,
    daily_limit: Math.max(1, Math.min(200, Number(input.daily_limit) || 20)),
    like_prob: Math.max(0, Math.min(100, Number(input.like_prob ?? 30))),
  };
  if (id) {
    const r = await query(
      `UPDATE growth_wecom_ops_rule SET rule_type=$3, name=$4, enabled=$5, schedule_time=$6, interval_days=$7, festival_md=$8,
       stage_filter=$9::jsonb, inactive_days=$10, content=$11, use_ai=$12, images=$13::jsonb, channel=$14, need_review=$15, daily_limit=$16, like_prob=$17, updated_at=NOW()
       WHERE id=$1 AND user_id=$2 RETURNING *`,
      [id, userId, vals.rule_type, vals.name, vals.enabled, vals.schedule_time, vals.interval_days, vals.festival_md, vals.stage_filter, vals.inactive_days, vals.content, vals.use_ai, vals.images, vals.channel, vals.need_review, vals.daily_limit, vals.like_prob],
    );
    return r.rows[0] || null;
  }
  const r = await query(
    `INSERT INTO growth_wecom_ops_rule
       (user_id, rule_type, name, enabled, schedule_time, interval_days, festival_md, stage_filter, inactive_days, content, use_ai, images, channel, need_review, daily_limit, like_prob)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12::jsonb,$13,$14,$15,$16) RETURNING *`,
    [userId, vals.rule_type, vals.name, vals.enabled, vals.schedule_time, vals.interval_days, vals.festival_md, vals.stage_filter, vals.inactive_days, vals.content, vals.use_ai, vals.images, vals.channel, vals.need_review, vals.daily_limit, vals.like_prob],
  );
  return r.rows[0];
}

export async function deleteWecomOpsRule(userId: number, id: number) {
  await query(`DELETE FROM growth_wecom_ops_rule WHERE id = $1 AND user_id = $2`, [id, userId]);
  return { ok: true };
}

function renderTemplate(tpl: string, name: string, companyShort: string): string {
  const today = beijingDateStr();
  const greet = Number(today.slice(11, 13) || 10) < 12 ? '早上好' : '您好';
  return String(tpl || '')
    .replace(/\{昵称\}/g, name || '您好')
    .replace(/\{公司\}/g, companyShort || '')
    .replace(/\{问候\}/g, greet)
    .replace(/\{日期\}/g, today)
    .trim();
}

/** 每 60 秒由云端调度器调用：到点的运营规则生成审核任务或入队执行动作 */
export async function runWecomOpsTick() {
  const rulesRes = await query(`SELECT * FROM growth_wecom_ops_rule WHERE enabled = true`);
  if (rulesRes.rows.length === 0) return { triggered: 0 };
  const today = beijingDateStr();
  const md = beijingMD();
  const hm = beijingHM();
  let triggered = 0;

  for (const rule of rulesRes.rows) {
    try {
      const last = String(rule.last_run_date || '');
      if (rule.rule_type === 'festival') {
        if (String(rule.festival_md || '') !== md || last === today || hm < String(rule.schedule_time)) continue;
      } else {
        if (hm < String(rule.schedule_time)) continue;
        if (last) {
          const daysDiff = Math.floor((new Date(today + 'T00:00:00Z').getTime() - new Date(last + 'T00:00:00Z').getTime()) / 86400000);
          if (daysDiff < Number(rule.interval_days || 1)) continue;
        }
      }

      const userId = Number(rule.user_id);
      const company = await getCompanyProfile(userId);
      if (rule.rule_type === 'moment_engage') {
        // 刷朋友圈点赞评论：官方 API 不支持，统一走 PC 窗口托管队列（默认先生成待老板审核）
        const needReview = rule.channel === 'review' || rule.need_review !== false;
        await query(
          `INSERT INTO growth_wecom_action (user_id, customer_name, kind, stage, channel, need_review, title, content, payload)
           VALUES ($1, '朋友圈互动', 'moment_engage', $2, 'pc_host', $3, $4, $5, $6::jsonb)`,
          [userId, needReview ? 'pending_review' : 'approved', needReview, `自动刷朋友圈互动（点赞概率 ${rule.like_prob}%）`, rule.content || '', JSON.stringify({ like_prob: Number(rule.like_prob || 30), comment_text: rule.content || '' })],
        );
        triggered += 1;
      } else if (rule.rule_type === 'moment_post') {
        const needReview = rule.channel === 'review' || rule.need_review !== false;
        if (!needReview && rule.channel === 'moment_task') {
          await createMomentTask(userId, { name: rule.name, content: rule.content || '', tag_filter: [] });
        } else {
          await query(
            `INSERT INTO growth_wecom_action (user_id, customer_name, kind, stage, channel, need_review, title, content, payload)
             VALUES ($1, '朋友圈发表', 'moment_post', $2, 'pc_host', $3, $4, $5, $6::jsonb)`,
            [userId, needReview ? 'pending_review' : 'approved', needReview, rule.name, rule.content || '', JSON.stringify({ images: rule.images || [] })],
          );
        }
        triggered += 1;
      } else {
        // 问候 / 节日 / 回访：筛选目标客户批量生成
        const where: string[] = [`user_id = $1`, `deal_stage NOT IN ('won', 'lost')`];
        const params: any[] = [userId];
        const stFilter = Array.isArray(rule.stage_filter) ? rule.stage_filter : [];
        if (stFilter.length > 0) { params.push(stFilter); where.push(`deal_stage = ANY($${params.length}::text[])`); }
        if (rule.rule_type === 'follow_up') {
          params.push(Number(rule.inactive_days || 3));
          where.push(`COALESCE(last_msg_at, created_at) <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ($${params.length} || ' days')::interval`);
        }
        params.push(Math.min(100, Number(rule.daily_limit) || 20));
        const custs = await query(`SELECT * FROM growth_wecom_customer WHERE ${where.join(' AND ')} ORDER BY last_msg_at ASC NULLS FIRST LIMIT $${params.length}`, params);

        const needReview = rule.channel === 'review' || rule.need_review !== false;
        for (const c of custs.rows) {
          let content = renderTemplate(rule.content || '{昵称}{问候}！最近使用还顺利吗？有任何需要随时找我～', c.name || '', company?.company_short_name || '');
          if (rule.use_ai && rule.content) {
            try {
              content = await callAiJsonOrText(userId, `你是客户关系运营助手，请结合客户名称与给定模板意图，改写一条自然真诚的微信${OPS_RULE_LABELS[rule.rule_type] || '问候'}文案（50字内，不带营销骚扰感，不要伪造事实）。只输出文案。`, `客户：${c.name || ''}\n模板意图：${rule.content}`, 200);
            } catch { /* 保留模板文案兜底 */ }
          }
          if (!content) continue;
          await query(
            `INSERT INTO growth_wecom_action (user_id, external_userid, lead_id, customer_name, kind, stage, channel, need_review, title, content, payload)
             VALUES ($1,$2,$3,$4,'message',$5,'pc_host',$6,$7,$8,$9::jsonb)`,
            [userId, c.external_userid, c.lead_id || null, c.name || '', needReview ? 'pending_review' : 'approved', needReview, `${OPS_RULE_LABELS[rule.rule_type]} · ${c.name || ''}`, content, JSON.stringify({ ops_rule_id: rule.id, rule_type: rule.rule_type })],
          );
          triggered += 1;
        }
      }

      await query(`UPDATE growth_wecom_ops_rule SET last_run_date = $2, updated_at = NOW() WHERE id = $1`, [Number(rule.id), today]);
    } catch (e: any) {
      console.warn(`[WecomOps] 规则 #${rule.id} 执行异常:`, e?.message || e);
    }
  }
  return { triggered };
}

/** 桌面窗口托管识别到的真实聊天消息回写（近2分钟同方向同文本去重防重复刷入） */
export async function ingestWecomInboundMessages(
  userId: number,
  externalUserid: string,
  items: Array<{ direction?: string; content?: string }>,
) {
  const uid = String(externalUserid || '').trim();
  if (!uid || !Array.isArray(items) || items.length === 0) return { inserted: 0 };
  await query(
    `INSERT INTO growth_wecom_customer (user_id, external_userid, name)
     VALUES ($1, $2, $2) ON CONFLICT (user_id, external_userid) DO NOTHING`,
    [userId, uid],
  );
  let inserted = 0;
  const slice = items.slice(-40);
  for (const it of slice) {
    const content = String(it?.content || '').trim().slice(0, 2000);
    if (!content) continue;
    const direction = it?.direction === 'out' ? 'out' : 'in';
    const dup = await query(
      `SELECT id FROM growth_wecom_message
       WHERE user_id = $1 AND external_userid = $2 AND direction = $3 AND content = $4
         AND COALESCE(msg_type, 'text') = 'text'
         AND created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '3 minutes'
       LIMIT 1`,
      [userId, uid, direction, content],
    );
    if (dup.rows[0]) continue;
    await query(
      `INSERT INTO growth_wecom_message (user_id, external_userid, direction, msg_type, content)
       VALUES ($1, $2, $3, 'text', $4)`,
      [userId, uid, direction, content],
    );
    inserted += 1;
  }
  if (inserted > 0) {
    await query(`UPDATE growth_wecom_customer SET last_msg_at = NOW(), updated_at = NOW() WHERE user_id = $1 AND external_userid = $2`, [userId, uid]);
  }
  return { inserted };
}

/** 立即执行一条运营规则（忽略时间与 last_run_date 限制，用于老板测试验证） */
export async function runSingleWecomOpsRuleNow(userId: number, ruleId: number) {
  await query(`UPDATE growth_wecom_ops_rule SET last_run_date = '', schedule_time = '00:00' WHERE id = $1 AND user_id = $2`, [ruleId, userId]);
  const cur = await getWecomOpsRuleRow(userId, ruleId);
  if (!cur) return { error: '规则不存在' };
  // 临时启用以通过 enabled=true 过滤，跑完恢复原 enabled 状态
  const origEnabled = Boolean(cur.enabled);
  if (!origEnabled) await query(`UPDATE growth_wecom_ops_rule SET enabled = true WHERE id = $1`, [ruleId]);
  try {
    await runWecomOpsTick();
  } finally {
    if (!origEnabled) await query(`UPDATE growth_wecom_ops_rule SET enabled = false WHERE id = $1`, [ruleId]);
  }
  const list = await listWecomActions(userId, { limit: 20 });
  return { ok: true, recent_actions: list.slice(0, 10) };
}

async function getWecomOpsRuleRow(userId: number, id: number) {
  const r = await query(`SELECT * FROM growth_wecom_ops_rule WHERE user_id = $1 AND id = $2`, [userId, id]);
  return r.rows[0] || null;
}

export async function deleteWecomConversationFull(userId: number, externalUserid: string) {
  const uid = String(externalUserid || '');
  if (!uid) return { ok: false };
  await query(`DELETE FROM growth_wecom_message WHERE user_id = $1 AND external_userid = $2`, [userId, uid]);
  await query(`DELETE FROM growth_wecom_action WHERE user_id = $1 AND external_userid = $2`, [userId, uid]);
  await query(`DELETE FROM growth_wecom_quote WHERE user_id = $1 AND external_userid = $2`, [userId, uid]);
  await query(`DELETE FROM growth_wecom_customer WHERE user_id = $1 AND external_userid = $2`, [userId, uid]);
  return { ok: true };
}

export async function deleteWecomActionRecord(userId: number, actionId: number) {
  const r = await query(`SELECT payload FROM growth_wecom_action WHERE id = $1 AND user_id = $2`, [actionId, userId]);
  const qid = Number(r.rows[0]?.payload?.quote_id || 0);
  if (qid) await query(`DELETE FROM growth_wecom_quote WHERE id = $1 AND user_id = $2`, [qid, userId]);
  await query(`DELETE FROM growth_wecom_action WHERE id = $1 AND user_id = $2`, [actionId, userId]);
  return { ok: true };
}

/** 获取企微客户联系成员列表（供业务员绑定企微身份下拉选择） */
export async function listWecomFollowUsers(userId: number): Promise<{ ok: boolean; userids: string[]; error?: string }> {
  try {
    const { token } = await getWecomAccessToken(userId);
    const resp = await axios.get(`https://qyapi.weixin.qq.com/cgi-bin/externalcontact/get_follow_user_list?access_token=${token}`, { timeout: 12000 });
    const d: any = resp.data || {};
    if (d.errcode !== 0) return { ok: false, userids: [], error: `企微返回错误 ${d.errcode}：${d.errmsg}` };
    const set = new Set<string>((Array.isArray(d.follow_user) ? d.follow_user : []).map(String));
    const bound = await query(`SELECT wecom_userid FROM growth_agent WHERE user_id = $1 AND wecom_userid IS NOT NULL`, [userId]);
    bound.rows.forEach((r: any) => { if (r.wecom_userid) set.add(String(r.wecom_userid)); });
    return { ok: true, userids: Array.from(set) };
  } catch (e: any) {
    const rows = await query(`SELECT DISTINCT follow_userid FROM growth_wecom_customer WHERE user_id = $1 AND follow_userid IS NOT NULL`, [userId]);
    return { ok: rows.rows.length > 0, userids: rows.rows.map((r: any) => String(r.follow_userid)), error: e.message };
  }
}
