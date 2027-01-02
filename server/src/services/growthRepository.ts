/**
 * 聚量AI获客 · 浏览器闭环数据层（v1）
 *
 * 覆盖：评论监控任务 → 评论采集 → 规则评分 → 私信任务 → 桌面端浏览器发送
 * 说明：v1 只做「浏览器闭环」，不依赖抖音开放平台任何 API。
 */
import { query, pool } from '../db';
import { decrypt } from '../utils/crypto';
import crypto from 'crypto';
import { extractContactInfo, loadBlacklistSet, auditGrowth } from './growthAdvanced';
import { chatCompletion } from './content/aiClient';
import { getEnterpriseKnowledges } from '../repository';
import { getModuleModelConfigCompat } from './moduleApiProfile';
import { analyzeSemanticIntent, resolveIntentLibrary } from './growthIntent';

/* ---------------- 类型 ---------------- */

export interface GrowthCommentInput {
  comment_key?: string;
  author_name?: string;
  author_avatar?: string;
  author_profile_url?: string;
  content: string;
  like_count?: number;
  reply_count?: number;
  region?: string;
  comment_time?: string;
  video_url?: string;
  video_title?: string;
  source_keyword?: string;
}

export interface GrowthCommentScore {
  score: number;
  level: 'A' | 'B' | 'C';
  matched: string[];
  summary: string;
  opening: string;
}

/* ---------------- 规则评分（v1，后续可替换为 LLM） ---------------- */

/** 单账号每日私信上限（含自动私信与线索回复） */
const DM_DAILY_CAP = 20;

const RISK_PATTERN = /频繁|验证码|安全验证|操作过于频繁|访问异常|请求异常|限制|风控/;

/** 动作级配额定义：同一账号在不同动作上分别限额，可按用户覆盖 */
export type GrowthActionKey =
  | 'comment_collect'
  | 'dm_send'
  | 'watch_scan'
  | 'expose_like'
  | 'expose_follow'
  | 'expose_comment';

interface GrowthActionDef {
  action: GrowthActionKey;
  label: string;
  enabled: boolean;
  daily_limit: number;
  min_interval_sec: number;
  max_interval_sec: number;
  active_start: string;
  active_end: string;
  failure_threshold: number;
  cooldown_minutes: number;
}

export const GROWTH_ACTION_DEFS: GrowthActionDef[] = [
  {
    action: 'comment_collect',
    label: '评论采集',
    enabled: true,
    daily_limit: 20,
    min_interval_sec: 0,
    max_interval_sec: 0,
    active_start: '08:00',
    active_end: '23:00',
    failure_threshold: 3,
    cooldown_minutes: 60,
  },
  {
    action: 'dm_send',
    label: '私信发送',
    enabled: true,
    daily_limit: DM_DAILY_CAP,
    min_interval_sec: 25,
    max_interval_sec: 70,
    active_start: '09:00',
    active_end: '22:00',
    failure_threshold: 3,
    cooldown_minutes: 120,
  },
  {
    action: 'watch_scan',
    label: '值守扫描',
    enabled: true,
    daily_limit: 144,
    min_interval_sec: 0,
    max_interval_sec: 0,
    active_start: '08:00',
    active_end: '23:00',
    failure_threshold: 3,
    cooldown_minutes: 60,
  },
  {
    action: 'expose_like',
    label: '点赞留痕',
    enabled: true,
    daily_limit: 30,
    min_interval_sec: 8,
    max_interval_sec: 20,
    active_start: '09:00',
    active_end: '22:00',
    failure_threshold: 5,
    cooldown_minutes: 60,
  },
  {
    action: 'expose_follow',
    label: '关注留痕',
    enabled: true,
    daily_limit: 10,
    min_interval_sec: 15,
    max_interval_sec: 35,
    active_start: '09:00',
    active_end: '22:00',
    failure_threshold: 5,
    cooldown_minutes: 60,
  },
  {
    action: 'expose_comment',
    label: '评论区曝光',
    enabled: true,
    daily_limit: 10,
    min_interval_sec: 30,
    max_interval_sec: 80,
    active_start: '09:00',
    active_end: '22:00',
    failure_threshold: 3,
    cooldown_minutes: 120,
  },
];

const INTENT_RULES: Array<{ tag: string; words: string[]; weight: number }> = [
  { tag: '价格', words: ['多少钱', '价格', '报价', '费用', '怎么卖', '贵不贵', '多少米', '咋卖'], weight: 30 },
  { tag: '购买/团购', words: ['怎么买', '求链接', '购买', '下单', '在哪买', '哪里买', '团购', '套餐', '券儿', '代金券', '优惠券'], weight: 30 },
  { tag: '联系方式', words: ['微信', '电话', '联系', '私信', '加你', '怎么联系'], weight: 20 },
  { tag: '位置/预约', words: ['地址', '怎么去', '营业时间', '预约', '排队'], weight: 15 },
  { tag: '上门', words: ['上门', '到店', '看现场', '勘测', '安装', '来厂'], weight: 20 },
  { tag: '企业场景', words: ['工厂', '厂区', '车间', '公司', '企业', '批量', '两套', '几套', '工程'], weight: 15 },
  { tag: '对比/售后', words: ['对比', '哪个好', '耐用', '售后', '质保', '维护', '滤芯', '更换'], weight: 10 },
];

/** 评论截流范围条件：行业 / 地区 / 需求描述（只做加分加权，不做硬过滤丢弃） */
export interface GrowthScopeContext {
  industry?: string;
  region?: string;
  needs?: string;
  /** 评论 IP 属地（省级，如「四川」） */
  ipRegion?: string;
  /** 视频标题上下文（不拼搜索词，避免搜索词本身含地区/行业词造成自证命中） */
  extraContext?: string;
}

const SCOPE_REGION_IGNORE = new Set(['', '全国', '其他', '不限', '全国范围']);
const SCOPE_INDUSTRY_IGNORE = new Set(['', '其他', '不限', '通用']);

/** 省份常见地级市别名：评论与视频标题常写「成都/绵阳」而不写省名「四川」 */
const SCOPE_REGION_CITY_ALIASES: Record<string, string[]> = {
  四川: ['成都', '绵阳', '德阳', '宜宾', '南充', '泸州', '乐山', '达州', '自贡'],
  广东: ['广州', '深圳', '东莞', '佛山', '中山', '珠海', '惠州', '汕头'],
  江苏: ['南京', '苏州', '无锡', '常州', '南通', '徐州', '扬州'],
  浙江: ['杭州', '宁波', '温州', '嘉兴', '绍兴', '金华', '台州'],
  山东: ['济南', '青岛', '烟台', '潍坊', '临沂', '淄博'],
  河南: ['郑州', '洛阳', '开封', '新乡', '南阳', '许昌'],
  湖北: ['武汉', '宜昌', '襄阳', '荆州', '十堰'],
  湖南: ['长沙', '株洲', '湘潭', '衡阳', '岳阳', '常德'],
  河北: ['石家庄', '唐山', '保定', '邯郸', '廊坊', '沧州'],
  福建: ['福州', '厦门', '泉州', '漳州', '莆田'],
  安徽: ['合肥', '芜湖', '蚌埠', '阜阳', '安庆'],
};

/** 常见需求词库：把「团购套餐」「加盟代理」这类连写描述拆成能命中评论的短词 */
const NEED_LEXICON = [
  '团购', '套餐', '价格', '报价', '多少钱', '费用', '优惠', '加盟', '代理', '批发', '定制',
  '厂家', '工厂', '直销', '直供', '采购', '进货', '设备', '安装', '维修', '售后', '上门', '预约',
  '地址', '电话', '微信', '联系方式', '链接', '购买', '下单', '预订', '包间', '外卖', '配送',
  '招商', '合作', '代工', '贴牌', '预算', '案例', '样品', '试用', '效果图', '尺寸', '型号', '规格',
];

/** 从需求描述提取有效需求关键词（去虚词 + 词库拆词，最多 8 个） */
export function extractScopeNeedWords(needs: string): string[] {
  const raw = String(needs || '').trim();
  if (!raw) return [];
  const result: string[] = [];
  const push = (w: string) => {
    const clean = w.trim();
    if (clean.length < 2 || clean.length > 12 || result.includes(clean)) return;
    result.push(clean);
  };
  for (const w of NEED_LEXICON) {
    if (raw.includes(w)) push(w);
  }
  const cleaned = raw.replace(
    /想要了解|想要|需要|想了解|了解|咨询一下|咨询|请问|有没有|一下|相关|方面|怎么|如何/g,
    ' ',
  );
  for (const seg of cleaned.split(/[\s,，、;；。！？!?/|·:：()（）\[\]【】"'“”‘’]+/)) {
    const w = seg.replace(/^(想找|想|求购|求|找|的)+/, '').replace(/(的|了|吗|呢|吧|人群|客户|用户|需求)+$/, '');
    if (/[一-龥a-zA-Z0-9]/.test(w)) push(w);
    if (result.length >= 8) break;
  }
  return result.slice(0, 8);
}

/** 最长词优先、字符区间不重叠匹配：避免「团购套餐」被「团购」「套餐」「团购套餐」重复计三次分 */
function matchNonOverlappingWords(text: string, words: string[]): string[] {
  const sorted = [...words].filter((w) => w && w.length >= 2).sort((a, b) => b.length - a.length);
  const used = new Uint8Array(text.length);
  const hitSet = new Set<string>();
  for (const w of sorted) {
    let idx = text.indexOf(w);
    while (idx !== -1) {
      let overlap = false;
      for (let i = idx; i < idx + w.length; i += 1) {
        if (used[i]) { overlap = true; break; }
      }
      if (!overlap) {
        for (let i = idx; i < idx + w.length; i += 1) used[i] = 1;
        hitSet.add(w);
        break;
      }
      idx = text.indexOf(w, idx + 1);
    }
  }
  return words.filter((w) => hitSet.has(w));
}

export interface IntentCustomExamples {
  customHigh?: string[];
  customNegative?: string[];
}

/**
 * 评论意向打分（v2.18.0 语义版）：使用行业例句库 + 近义识别 + 语气句式语义判别（growthIntent.ts），
 * 不再单纯按关键词累加分数，避免「陈述句/价格吐槽/夸赞」误判 A 级抢占私信配额。
 */
export function scoreGrowthComment(
  content: string,
  scope?: GrowthScopeContext,
  custom?: IntentCustomExamples,
): GrowthCommentScore {
  const r = analyzeSemanticIntent(content, {
    industry: scope?.industry,
    needs: scope?.needs,
    customHigh: custom?.customHigh,
    customNegative: custom?.customNegative,
  });
  // 挑出正文中真实出现的命中片段供前端高亮（不把「询价问价」这类标签词放进正文高亮）
  const text = String(content || '');
  const textHits = (r.matched || []).filter((m) => m && text.includes(m)).slice(0, 4);
  const tagKeywords: Record<string, string[]> = {
    '询价问价': ['多少钱', '价格', '报价', '怎么卖', '费用', '便宜', '优惠'],
    '合作加盟意向': ['合作', '加盟', '代理'],
    '合作加盟': ['合作', '加盟', '代理'],
    '直接购买/咨询意向': ['我想买', '我要买', '想买', '求链接', '求购'],
    '业务可行性': ['能做吗', '可以做吗', '怎么做', '定制', '接单'],
    '具体业务咨询': ['咨询', '怎么做'],
  };
  const kwHits = (tagKeywords[r.matched?.[0] || ''] || []).filter((w) => text.includes(w));
  const matched = Array.from(new Set([...kwHits, ...textHits])).slice(0, 5);
  return {
    score: r.score,
    level: r.level,
    matched: matched.length ? matched : [],
    summary: `${r.level} 级（${r.score}分）· ${r.intentTag}：${r.reason}`,
    opening: r.opening,
  };
}

/** 读取用户自定义意向例句库与自动私信最低意向等级 */
export function normalizeAutoChatDailyLimit(raw: any): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 8;
  return Math.min(50, Math.floor(n));
}

/**
 * 安全留资版出站拦截（只拦「我方主动发联系方式/导流外链」，放开「请对方留手机号/电话」）：
 * - 拦截：11位手机号数字、微信号ID（如 vx:xxx / 微信：xxx）、加微信/扫码/二维码引导、URL链接、转账/银行卡
 * - 放行：「手机号」「电话」「联系方式」「留个电话」「留个手机号」等邀请对方留资词汇
 */
export function evaluateLeadReplySafety(rawText: string): { safe: boolean; reason: string } {
  const text = String(rawText || '').trim();
  if (!text) return { safe: false, reason: '回复为空' };
  if (/1[3-9]\d{9}/.test(text)) return { safe: false, reason: '回复中直接包含手机号数字（疑似我方号码外发）' };
  if (/(?:微信|微\s*信|vx|wx|wechat)\s*(?:号|账号|：|:)?\s*[a-zA-Z][a-zA-Z0-9_-]{4,}/i.test(text)) {
    return { safe: false, reason: '回复中直接给出了微信号ID' };
  }
  if (/加微|加我微信|加微信|加个微|扫码|二维码|群聊|公众号/i.test(text)) {
    return { safe: false, reason: '回复含主动引导加微信/扫码等站外导流词' };
  }
  if (/https?:\/\/|www\./i.test(text)) return { safe: false, reason: '回复含外部链接' };
  if (/转账|支付宝|银行卡|付款码|红包/i.test(text)) return { safe: false, reason: '回复含转账收款敏感词' };
  return { safe: true, reason: '' };
}

export async function getGrowthIntentRuleConfig(userId: number) {
  const r = await query(`SELECT auto_dm_min_level, custom_high_examples, custom_negative_examples, lead_retention_months, auto_chat_daily_limit FROM growth_user_setting WHERE user_id = $1`, [userId]);
  const row = r.rows[0] || {};
  const customHigh = Array.isArray(row.custom_high_examples) ? row.custom_high_examples : [];
  const customNegative = Array.isArray(row.custom_negative_examples) ? row.custom_negative_examples : [];
  const generalLib = resolveIntentLibrary({});
  return {
    auto_dm_min_level: row.auto_dm_min_level === 'B' ? 'B' : 'A',
    custom_high_examples: customHigh,
    custom_negative_examples: customNegative,
    lead_retention_months: normalizeLeadRetentionMonths(row.lead_retention_months),
    auto_chat_daily_limit: normalizeAutoChatDailyLimit(row.auto_chat_daily_limit),
    preview_high: generalLib.high.slice(0, 36),
    preview_negative: generalLib.negative.slice(0, 24),
  };
}

export function normalizeLeadRetentionMonths(raw: any): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 3;
  if (n === 0) return 0;
  if (n <= 1) return 1;
  if (n <= 3) return 3;
  return 6;
}

/** 保存用户意向规则配置（UPSERT 只更新意向与线索保留期限字段，绝不触碰 test_mode / ai_intent_enabled） */
export async function saveGrowthIntentRuleConfig(
  userId: number,
  input: {
    auto_dm_min_level?: string;
    custom_high_examples?: string[];
    custom_negative_examples?: string[];
    lead_retention_months?: number;
    auto_chat_daily_limit?: number;
  },
) {
  const cur = await getGrowthIntentRuleConfig(userId);
  const minLevel = input.auto_dm_min_level !== undefined ? (input.auto_dm_min_level === 'B' ? 'B' : 'A') : cur.auto_dm_min_level;
  const cleanList = (arr: any, old: string[]) => {
    if (!Array.isArray(arr)) return old;
    return Array.from(new Set(arr.map((x: any) => String(x || '').trim()).filter((s) => s.length >= 2 && s.length <= 80))).slice(0, 80);
  };
  const high = cleanList(input.custom_high_examples, cur.custom_high_examples);
  const neg = cleanList(input.custom_negative_examples, cur.custom_negative_examples);
  const retention = input.lead_retention_months !== undefined ? normalizeLeadRetentionMonths(input.lead_retention_months) : cur.lead_retention_months;
  const chatLimit = input.auto_chat_daily_limit !== undefined ? normalizeAutoChatDailyLimit(input.auto_chat_daily_limit) : cur.auto_chat_daily_limit;
  await query(
    `INSERT INTO growth_user_setting (user_id, auto_dm_min_level, custom_high_examples, custom_negative_examples, lead_retention_months, auto_chat_daily_limit, updated_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       auto_dm_min_level = EXCLUDED.auto_dm_min_level,
       custom_high_examples = EXCLUDED.custom_high_examples,
       custom_negative_examples = EXCLUDED.custom_negative_examples,
       lead_retention_months = EXCLUDED.lead_retention_months,
       auto_chat_daily_limit = EXCLUDED.auto_chat_daily_limit,
       updated_at = NOW()`,
    [userId, minLevel, JSON.stringify(high), JSON.stringify(neg), retention, chatLimit],
  );
  // 保存期限设置后立即异步执行一次该用户的过期清理（不阻塞接口返回）
  if (retention > 0) {
    setImmediate(() => {
      cleanupExpiredLeadsForUser(userId).catch((e) => console.warn('[LeadRetention] 即时清理失败:', e?.message || e));
    });
  }
  return getGrowthIntentRuleConfig(userId);
}

/* ---------------- 线索时间解析与保留期限清理（v2.19.0） ---------------- */

function bjNowParts(): { y: number; m: number; d: number } {
  const t = new Date(Date.now() + 8 * 3600 * 1000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function fmtYmd(y: number, m: number, d: number): string {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** 把抖音评论时间文案（刚刚 / 3小时前 / 昨天 / 3天前 / 2周前 / 2个月前 / 2025-11-02 / 11-02 / 11月2日）解析为 YYYY-MM-DD；无法识别返回 null */
export function parseCommentDateText(input: string): string | null {
  const s = String(input || '').trim().replace(/[·\s].*$/, '');
  if (!s) return null;
  const { y, m, d } = bjNowParts();
  const baseUtc = Date.UTC(y, m - 1, d);
  const dayMs = 86400000;
  const shift = (daysAgo: number) => {
    const t = new Date(baseUtc - daysAgo * dayMs);
    return fmtYmd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  };
  if (/刚刚|^now$/i.test(s)) return shift(0);
  if (/^\d+\s*秒前$/.test(s) || /^\d+\s*分钟前$/.test(s) || /^\d+\s*小时前$/.test(s)) return shift(0);
  if (/^昨天/.test(s)) return shift(1);
  if (/^前天/.test(s)) return shift(2);
  const dayM = s.match(/^(\d+)\s*天前$/);
  if (dayM) return shift(Number(dayM[1]));
  const weekM = s.match(/^(\d+)\s*(?:周|星期)前$/);
  if (weekM) return shift(Number(weekM[1]) * 7);
  const monM = s.match(/^(\d+)\s*个?月前$/);
  if (monM) return shift(Math.round(Number(monM[1]) * 30));
  const yrM = s.match(/^(\d+)\s*年前$/);
  if (yrM) return shift(Number(yrM[1]) * 365);
  const fullM = s.match(/^(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})/);
  if (fullM) {
    const yy = Number(fullM[1]), mm = Number(fullM[2]), dd = Number(fullM[3]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) return fmtYmd(yy, mm, dd);
  }
  const mdM = s.match(/^(\d{1,2})[-月/.](\d{1,2})/);
  if (mdM) {
    const mm = Number(mdM[1]), dd = Number(mdM[2]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      // 月日大于今天（未来日期）说明是去年发布的评论
      const yy = mm > m || (mm === m && dd > d) ? y - 1 : y;
      return fmtYmd(yy, mm, dd);
    }
  }
  return null;
}

function normalizeIntentLevels(raw: any): string[] | null {
  if (!Array.isArray(raw)) return null;
  const list = Array.from(new Set(raw.map((x) => String(x || '').trim().toUpperCase()).filter((x) => ['A', 'B', 'C'].includes(x))));
  if (list.length === 0 || list.length >= 3) return null;
  return list;
}

function commentFreshnessCutoff(commentDays: number): string | null {
  if (!(commentDays > 0)) return null;
  const { y, m, d } = bjNowParts();
  const t = new Date(Date.UTC(y, m - 1, d) - commentDays * 86400000);
  return fmtYmd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** 清理指定用户超过保留期限的未保护线索评论快照（保护已转化、已留资、待办私信与企微好友，保护外键不破坏私信记录） */
export async function cleanupExpiredLeadsForUser(userId: number): Promise<{ deleted: number }> {
  const cfg = await getGrowthIntentRuleConfig(userId);
  const months = normalizeLeadRetentionMonths(cfg.lead_retention_months);
  if (!months) return { deleted: 0 };
  const client = await pool.connect();
  let totalDeleted = 0;
  try {
    await client.query('BEGIN');
    // 单批最多 2000 条，防止超长事务锁表
    for (let batch = 0; batch < 10; batch++) {
      const res = await client.query(
        `SELECT c.id
         FROM growth_comment c
         WHERE c.user_id = $1
           AND c.created_at < ((CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ($2::int * INTERVAL '1 month'))
           AND c.contact_phone IS NULL
           AND c.contact_wechat IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM growth_lead l
             WHERE l.user_id = c.user_id
               AND (l.comment_id = c.id OR (COALESCE(c.author_profile_url, '') <> '' AND l.profile_url = c.author_profile_url))
               AND (l.stage = 'converted' OR l.wecom_friend_status = 'passed')
           )
           AND NOT EXISTS (
             SELECT 1 FROM growth_dm_task d
             WHERE d.comment_id = c.id AND d.status IN ('pending_approval', 'approved', 'sending')
           )
         LIMIT 2000`,
        [userId, months],
      );
      const ids = res.rows.map((r: any) => Number(r.id)).filter(Boolean);
      if (!ids.length) break;
      await client.query(`UPDATE growth_dm_task SET comment_id = NULL WHERE user_id = $1 AND comment_id = ANY($2::int[])`, [userId, ids]);
      await client.query(`UPDATE growth_lead SET comment_id = NULL WHERE user_id = $1 AND comment_id = ANY($2::int[])`, [userId, ids]);
      const del = await client.query(`DELETE FROM growth_comment WHERE user_id = $1 AND id = ANY($2::int[])`, [userId, ids]);
      totalDeleted += Number(del.rowCount) || 0;
      if (ids.length < 2000) break;
    }
    await client.query('COMMIT');
    if (totalDeleted > 0) {
      await auditGrowth(userId, 'lead.retention_cleanup', 'user_setting', userId, { retention_months: months, deleted: totalDeleted }).catch(() => {});
    }
    return { deleted: totalDeleted };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function runAllUsersLeadRetentionCleanup(): Promise<void> {
  const r = await query(`SELECT user_id FROM growth_user_setting WHERE COALESCE(lead_retention_months, 3) > 0`);
  for (const row of r.rows) {
    try {
      await cleanupExpiredLeadsForUser(Number(row.user_id));
    } catch (e: any) {
      console.warn(`[LeadRetention] 用户 ${row.user_id} 定期清理失败:`, e?.message || e);
    }
  }
}

/** 月度每日战报统计（供评论截流最左侧竖向日期轨）：私信条数、回复率（当天发出私信的线索中已有回复占比）、转化数 */
export async function getGrowthLeadDailyStats(userId: number, month?: string) {
  const { y: curY, m: curM } = bjNowParts();
  let yy = curY, mm = curM;
  const mmMatch = String(month || '').match(/^(\d{4})-(\d{2})$/);
  if (mmMatch) {
    const ty = Number(mmMatch[1]), tm = Number(mmMatch[2]);
    if (ty >= 2020 && ty <= 2100 && tm >= 1 && tm <= 12) { yy = ty; mm = tm; }
  }
  const monthStartLocal = new Date(Date.UTC(yy, mm - 1, 1));
  const nextMonthLocal = new Date(Date.UTC(yy, mm, 1));
  const daysInMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  // 数据库时间列存的是 UTC 时钟值（TIMESTAMP WITHOUT TIME ZONE），减 8h 得到北京时间当天边界
  const startUtc = new Date(monthStartLocal.getTime() - 8 * 3600 * 1000);
  const endUtc = new Date(nextMonthLocal.getTime() - 8 * 3600 * 1000);
  // 注意：db.ts 只自定义了 1114(TIMESTAMP) 解析器；date(1082) 会被 pg 按容器本地时区解析成 Date，
  // 因此这里统一用 TO_CHAR 直接返回 YYYY-MM-DD 纯字符串，时间边界传无时区 UTC 字符串，彻底避免时区二次偏移。
  const startStr = startUtc.toISOString().slice(0, 19).replace('T', ' ');
  const endStr = endUtc.toISOString().slice(0, 19).replace('T', ' ');

  const [dmRows, convRows, newLeadRows] = await Promise.all([
    query(
      `SELECT TO_CHAR(d.sent_at + INTERVAL '8 hours', 'YYYY-MM-DD') AS day_key,
              COUNT(DISTINCT COALESCE(NULLIF(d.lead_profile_url, ''), 'dm:' || d.id::text))::int AS sent_leads,
              COUNT(DISTINCT CASE WHEN l.last_inbound_at IS NOT NULL AND l.last_inbound_at >= d.sent_at
                                  THEN COALESCE(NULLIF(d.lead_profile_url, ''), 'dm:' || d.id::text) END)::int AS replied_leads
       FROM growth_dm_task d
       LEFT JOIN growth_lead l ON l.user_id = d.user_id AND l.profile_url = d.lead_profile_url AND d.lead_profile_url <> ''
       WHERE d.user_id = $1 AND d.status = 'sent' AND d.sent_at >= $2::timestamp AND d.sent_at < $3::timestamp
       GROUP BY 1`,
      [userId, startStr, endStr],
    ),
    query(
      `SELECT TO_CHAR(COALESCE(converted_at, wecom_friend_synced_at) + INTERVAL '8 hours', 'YYYY-MM-DD') AS day_key,
              COUNT(*)::int AS conv_count
       FROM growth_lead
       WHERE user_id = $1
         AND (stage = 'converted' OR wecom_friend_status = 'passed')
         AND COALESCE(converted_at, wecom_friend_synced_at) IS NOT NULL
         AND COALESCE(converted_at, wecom_friend_synced_at) >= $2::timestamp
         AND COALESCE(converted_at, wecom_friend_synced_at) < $3::timestamp
       GROUP BY 1`,
      [userId, startStr, endStr],
    ),
    query(
      `SELECT TO_CHAR(c.created_at + INTERVAL '8 hours', 'YYYY-MM-DD') AS day_key,
              COUNT(DISTINCT COALESCE(NULLIF(c.author_profile_url, ''), 'ck:' || c.comment_key))::int AS new_leads
       FROM growth_comment c
       WHERE c.user_id = $1 AND c.created_at >= $2::timestamp AND c.created_at < $3::timestamp
       GROUP BY 1`,
      [userId, startStr, endStr],
    ),
  ]);

  const toKey = (v: any): string => String(v || '').slice(0, 10);
  const dmMap = new Map<string, { sent_leads: number; replied_leads: number }>();
  for (const r of dmRows.rows) dmMap.set(toKey(r.day_key), { sent_leads: Number(r.sent_leads) || 0, replied_leads: Number(r.replied_leads) || 0 });
  const convMap = new Map<string, number>();
  for (const r of convRows.rows) convMap.set(toKey(r.day_key), Number(r.conv_count) || 0);
  const newMap = new Map<string, number>();
  for (const r of newLeadRows.rows) newMap.set(toKey(r.day_key), Number(r.new_leads) || 0);

  const days = [];
  for (let day = 1; day <= daysInMonth; day++) {
    const key = `${yy}-${String(mm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dm = dmMap.get(key) || { sent_leads: 0, replied_leads: 0 };
    const conv = convMap.get(key) || 0;
    const nw = newMap.get(key) || 0;
    days.push({
      date: key,
      new_leads: nw,
      dm_count: dm.sent_leads,
      reply_count: dm.replied_leads,
      reply_rate: dm.sent_leads > 0 ? Math.min(100, Math.round((dm.replied_leads / dm.sent_leads) * 100)) : 0,
      conv_count: conv,
    });
  }
  return { month: `${yy}-${String(mm).padStart(2, '0')}`, days };
}

/** 本地语义规则试算（零 LLM 消耗，用于界面验证陈述句/夸赞/问价近义是否分得准） */
export async function testGrowthIntentRules(userId: number, input: { samples?: string[]; industry?: string; needs?: string }) {
  const cfg = await getGrowthIntentRuleConfig(userId);
  const list = (Array.isArray(input.samples) ? input.samples : []).map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40);
  const results = list.map((text) => {
    const s = scoreGrowthComment(text, { industry: input.industry || '', needs: input.needs || '' }, { customHigh: cfg.custom_high_examples, customNegative: cfg.custom_negative_examples });
    return { content: text, level: s.level, score: s.score, summary: s.summary };
  });
  return { results, auto_dm_min_level: cfg.auto_dm_min_level };
}

async function getUserIntentCustom(userId: number): Promise<IntentCustomExamples & { minLevel: 'A' | 'B' }> {
  try {
    const r = await query(`SELECT auto_dm_min_level, custom_high_examples, custom_negative_examples FROM growth_user_setting WHERE user_id = $1`, [userId]);
    const row = r.rows[0] || {};
    return {
      customHigh: Array.isArray(row.custom_high_examples) ? row.custom_high_examples : [],
      customNegative: Array.isArray(row.custom_negative_examples) ? row.custom_negative_examples : [],
      minLevel: row.auto_dm_min_level === 'B' ? 'B' : 'A',
    };
  } catch {
    return { customHigh: [], customNegative: [], minLevel: 'A' };
  }
}

function makeCommentKey(input: GrowthCommentInput): string {
  if (input.comment_key) return String(input.comment_key).slice(0, 120);
  return crypto
    .createHash('sha1')
    .update(`${input.author_name || ''}|${input.content || ''}`)
    .digest('hex')
    .slice(0, 32);
}

/* ---------------- 账号 ---------------- */

/**
 * 自愈：设备已绑定业务员时，设备上的获客账号统一归属该业务员。
 * 兼容历史数据：早期账号只绑定了运行设备、未写 growth_agent_id，或设备改绑后账号未同步。
 */
async function repairGrowthAccountAgents(userId: number) {
  await query(
    `UPDATE platform_auth pa
     SET growth_agent_id = d.agent_id
     FROM growth_device d
     WHERE pa.user_id = $1::text
       AND pa.platform_type = 'growth'
       AND pa.run_device_id = d.machine_id
       AND d.user_id = $1::int
       AND d.agent_id IS NOT NULL
       AND (pa.growth_agent_id IS NULL OR pa.growth_agent_id <> d.agent_id)`,
    [userId],
  );
}

export async function listGrowthAccounts(userId: number) {
  await repairGrowthAccountAgents(userId);
  const result = await query(
    `SELECT pa.id, pa.platform, pa.account_name, pa.avatar_url, pa.status, pa.health_status,
            pa.daily_limit, pa.last_query_count, pa.last_used_at, pa.created_at,
            pa.growth_agent_id, ga.name AS agent_name, pa.platform_type, pa.proxy_id,
            pp.name AS proxy_name,
            pa.run_device_id, gd.device_name AS run_device_name,
            pa.lease_device_id, pa.lease_expires_at,
            w.enabled AS watch_enabled, w.interval_minutes AS watch_interval,
            w.last_check_at AS watch_last_check_at, w.status AS watch_status
     FROM platform_auth pa
     LEFT JOIN growth_watch_state w ON w.account_id = pa.id
     LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
     LEFT JOIN growth_device gd ON gd.machine_id = pa.run_device_id AND gd.user_id = $1::int
     LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
     WHERE pa.platform IN ('dy', 'xhs', 'sph', 'wxgzh')
       AND pa.platform_type = 'growth'
       AND pa.user_id = $1::text
     ORDER BY pa.created_at DESC`,
    [String(userId)],
  );
  return result.rows;
}

/** 读取获客账号登录态（含绑定代理，供桌面端登录态自检使用，只读不占用租约） */
export async function getGrowthAccountStorageState(userId: number, accountId: number) {
  const result = await query(
    `SELECT pa.id, pa.platform, pa.account_name, pa.avatar_url, pa.storage_state,
            pa.expires_at, pa.health_status, pa.status,
            pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
     FROM platform_auth pa
     LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
     WHERE pa.id = $1 AND pa.user_id = $2::text AND pa.platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  const row = result.rows[0];
  if (!row) return null;
  let proxy = null;
  if (row.proxy_endpoint) {
    let password = row.proxy_password || '';
    try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
    proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
  }
  delete row.proxy_endpoint;
  delete row.proxy_username;
  delete row.proxy_password;
  return { ...row, account_proxy: proxy };
}

/* ---------------- 独立测试模式（私信硬隔离 + 小样本限量 + 测试数据标记） ---------------- */

export const GROWTH_TEST_DEFAULT_MAX_COMMENTS = 50;

export async function getGrowthTestMode(userId: number): Promise<{ test_mode: boolean; test_max_comments: number; ai_intent_enabled: boolean; ai_intent_error?: string | null }> {
  const result = await query(
    `SELECT * FROM growth_user_setting WHERE user_id = $1`,
    [userId],
  );
  const row = result.rows[0];
  return {
    test_mode: Boolean(row?.test_mode),
    test_max_comments: Math.max(
      1,
      Math.min(100, Number(row?.test_max_comments) || GROWTH_TEST_DEFAULT_MAX_COMMENTS),
    ),
    ai_intent_enabled: Boolean(row?.ai_intent_enabled),
    ai_intent_error: row?.ai_intent_error || null,
  };
}

export async function setGrowthTestMode(
  userId: number,
  input: { test_mode?: boolean; test_max_comments?: number; ai_intent_enabled?: boolean },
) {
  const current = await getGrowthTestMode(userId);
  const nextTest = input.test_mode !== undefined ? Boolean(input.test_mode) : current.test_mode;
  const nextMax = Math.max(
    1,
    Math.min(
      100,
      Number(input.test_max_comments !== undefined ? input.test_max_comments : current.test_max_comments) ||
        GROWTH_TEST_DEFAULT_MAX_COMMENTS,
    ),
  );
  const nextAiIntent = input.ai_intent_enabled !== undefined ? Boolean(input.ai_intent_enabled) : current.ai_intent_enabled;
  await query(
    `INSERT INTO growth_user_setting (user_id, test_mode, test_max_comments, ai_intent_enabled, ai_intent_error, updated_at)
     VALUES ($1, $2, $3, $4, NULL, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       test_mode = EXCLUDED.test_mode,
       test_max_comments = EXCLUDED.test_max_comments,
       ai_intent_enabled = EXCLUDED.ai_intent_enabled,
       ai_intent_error = CASE WHEN EXCLUDED.ai_intent_enabled THEN growth_user_setting.ai_intent_error ELSE NULL END,
       updated_at = NOW()`,
    [userId, nextTest, nextMax, nextAiIntent],
  );
  // 开启测试模式时把存量已批准但未发送的私信退回待确认草稿，防止开启前批准的任务被发出去
  if (nextTest) {
    await query(
      `UPDATE growth_dm_task SET status = 'pending_approval', updated_at = NOW()
       WHERE user_id = $1 AND status = 'approved'`,
      [userId],
    );
  }
  await auditGrowth(userId, 'test_mode.update', 'growth_user_setting', userId, {
    test_mode: nextTest,
    test_max_comments: nextMax,
    ai_intent_enabled: nextAiIntent,
  });
  return { test_mode: nextTest, test_max_comments: nextMax, ai_intent_enabled: nextAiIntent, ai_intent_error: nextAiIntent ? current.ai_intent_error || null : null };
}

/** 首条主动私信合规护栏：检测手机号 / 微信号引导 / 外部链接等易触发平台风控的元素（仅提示与拦截自动发出，不拦截人工审核批准） */
export function checkFirstDmCompliance(content: string): { risky: boolean; reasons: string[] } {
  const text = String(content || '');
  const reasons: string[] = [];
  if (/1[3-9]\d{9}/.test(text)) reasons.push('手机号');
  if (/(微信|威信|薇信|微❤|加微|加V|VX|vx|V信|v信)/i.test(text)) reasons.push('微信/导流词');
  if (/(https?:\/\/|www\.)/i.test(text)) reasons.push('外部链接');
  if (/(QQ|qq)[号：:\s]*\d{5,12}/.test(text)) reasons.push('QQ号');
  return { risky: reasons.length > 0, reasons };
}

/** 未开启 AI 精判时的自然兜底开场白：呼应评论原文 + 精简一句业务员亮点（绝不整段塞入长 intro）+ 低门槛互动钩子 */
export function buildFallbackOpening(commentContent: string, ruleOpening: string, agentIntro: string): string {
  const clean = (s: string) => String(s || '').replace(/[#＃@＠][^\s#＠@]*/g, '').replace(/\s+/g, ' ').trim();
  const rawComment = clean(commentContent).replace(/^["「『]+|["」』]+$/g, '');
  const shortComment = rawComment.slice(0, 16) + (rawComment.length > 16 ? '…' : '');
  // 取业务员介绍的第一句话并压缩至 30 字内作为亮点，避免整段广告腔
  const firstSentence = clean(agentIntro).split(/[。！!；;\n]/)[0] || '';
  const briefIntro = firstSentence.slice(0, 30) + (firstSentence.length > 30 ? '' : '');
  const ruleCore = clean(ruleOpening)
    .replace(/^看到你在评论区的?留言[，,]?/, '')
    .replace(/^看到你在评论区问「[^」]*」，?/, '')
    .trim();
  if (shortComment && ruleCore) {
    const body = briefIntro
      ? `看到您留言「${shortComment}」，我们这边${briefIntro.replace(/^我们/, '')}。`
      : `看到您留言「${shortComment}」，${ruleCore.slice(0, 36)}`;
    return `${body}方便说下您的具体需求吗？我先发些资料给您参考。`.slice(0, 92);
  }
  return String(ruleOpening || '看到您的留言，方便说下具体需求吗？我发些资料给您参考。').slice(0, 92);
}

/** 一键清空测试数据：只删 is_test=true 的评论与私信草稿，任务模板保留并恢复正常标记 */
export async function clearGrowthTestData(userId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dmDel = await client.query(
      `DELETE FROM growth_dm_task WHERE user_id = $1 AND is_test = TRUE`,
      [userId],
    );
    await client.query(
      `UPDATE growth_dm_task SET comment_id = NULL
       WHERE user_id = $1 AND comment_id IN (SELECT id FROM growth_comment WHERE user_id = $1 AND is_test = TRUE)`,
      [userId],
    );
    const commentDel = await client.query(
      `DELETE FROM growth_comment WHERE user_id = $1 AND is_test = TRUE`,
      [userId],
    );
    await client.query(
      `UPDATE growth_comment_task SET is_test = FALSE WHERE user_id = $1 AND is_test = TRUE`,
      [userId],
    );
    await client.query('COMMIT');
    await auditGrowth(userId, 'test_data.clear', 'growth', userId, {
      deleted_comments: commentDel.rowCount || 0,
      deleted_dm_tasks: dmDel.rowCount || 0,
    });
    return {
      deleted_comments: commentDel.rowCount || 0,
      deleted_dm_tasks: dmDel.rowCount || 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 运行设备（每台电脑的账号上限 / 独占租约） ---------------- */

/** 设备超过该时长无心跳即视为离线 */
export const DEVICE_ONLINE_MS = 2 * 60 * 1000;
/** 账号独占租约时长（分钟） */
export const ACCOUNT_LEASE_MINUTES = 3;

export const GROWTH_DEVICE_DEFAULTS = { dy_limit: 3, xhs_limit: 2, sph_limit: 2, browser_limit: 3 };

/** 注册设备 / 刷新心跳（幂等） */
export async function ensureGrowthDevice(
  userId: number,
  machineId: string,
  deviceName?: string,
  machineInfo?: any,
) {
  const result = await query(
    `INSERT INTO growth_device (user_id, machine_id, device_name, machine_info, last_heartbeat_at, updated_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (user_id, machine_id)
     DO UPDATE SET
       last_heartbeat_at = NOW(),
       updated_at = NOW(),
       device_name = COALESCE(EXCLUDED.device_name, growth_device.device_name),
       machine_info = COALESCE(EXCLUDED.machine_info, growth_device.machine_info)
     RETURNING *`,
    [userId, machineId, deviceName || null, machineInfo ? JSON.stringify(machineInfo) : null],
  );
  return result.rows[0];
}

/** 设备列表：含负责业务员、在线状态与各平台已分配账号数 */
export async function listGrowthDevices(userId: number) {
  const devices = await query(
    `SELECT d.*, ga.name AS agent_name
     FROM growth_device d
     LEFT JOIN growth_agent ga ON ga.id = d.agent_id
     WHERE d.user_id = $1
     ORDER BY d.created_at ASC`,
    [userId],
  );
  const counts = await query(
    `SELECT run_device_id, platform, COUNT(*)::int AS count
     FROM platform_auth
     WHERE user_id = $1::text AND platform_type = 'growth' AND run_device_id IS NOT NULL
     GROUP BY run_device_id, platform`,
    [String(userId)],
  );
  return devices.rows.map((d: any) => {
    const dy = counts.rows.find((c: any) => c.run_device_id === d.machine_id && c.platform === 'dy');
    const xhs = counts.rows.find((c: any) => c.run_device_id === d.machine_id && c.platform === 'xhs');
    const sph = counts.rows.find((c: any) => c.run_device_id === d.machine_id && c.platform === 'sph');
    const last = d.last_heartbeat_at ? new Date(d.last_heartbeat_at).getTime() : 0;
    return {
      ...d,
      sph_limit: Number(d.sph_limit ?? 2),
      dy_count: dy?.count || 0,
      xhs_count: xhs?.count || 0,
      sph_count: sph?.count || 0,
      online: Boolean(last && Date.now() - last < DEVICE_ONLINE_MS),
    };
  });
}

/** 更新设备名称 / 各平台上限 / 启停 / 负责业务员（严格一对一） */
export async function updateGrowthDevice(
  userId: number,
  deviceId: number,
  input: {
    device_name?: string;
    dy_limit?: number;
    xhs_limit?: number;
    sph_limit?: number;
    browser_limit?: number;
    status?: string;
    agent_id?: number | null;
  },
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const devRes = await client.query(
      `SELECT * FROM growth_device WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [deviceId, userId],
    );
    const device = devRes.rows[0];
    if (!device) {
      await client.query('ROLLBACK');
      return { error: '设备不存在' as const };
    }

    let nextAgentId: number | null | undefined = undefined;
    if (input.agent_id !== undefined) {
      nextAgentId = input.agent_id === null ? null : Number(input.agent_id);
      if (nextAgentId !== null) {
        const agentRes = await client.query(
          `SELECT id, name FROM growth_agent WHERE id = $1 AND user_id = $2`,
          [nextAgentId, userId],
        );
        if (!agentRes.rows[0]) {
          await client.query('ROLLBACK');
          return { error: '业务员不存在' as const };
        }
        if (device.agent_id && Number(device.agent_id) !== nextAgentId) {
          await client.query('ROLLBACK');
          return { error: '该设备已绑定给其他业务员，请换一台设备后再识别绑定' as const };
        }
        const otherRes = await client.query(
          `SELECT device_name, machine_id FROM growth_device
           WHERE user_id = $1 AND agent_id = $2 AND id <> $3`,
          [userId, nextAgentId, deviceId],
        );
        if (otherRes.rows[0]) {
          const other = otherRes.rows[0];
          await client.query('ROLLBACK');
          return {
            error: `该业务员已负责设备「${other.device_name || String(other.machine_id).slice(0, 10)}」，一位业务员只能负责一台设备` as const,
          };
        }
      } else {
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS count FROM platform_auth
           WHERE user_id = $1::text AND platform_type = 'growth' AND run_device_id = $2`,
          [String(userId), device.machine_id],
        );
        const count = Number(countRes.rows[0]?.count || 0);
        if (count > 0) {
          await client.query('ROLLBACK');
          return {
            error: `该设备还有 ${count} 个账号，请先在「业务员与账号」解绑这些账号，再解除业务员` as const,
          };
        }
      }
    }

    const sets: string[] = ['updated_at = NOW()'];
    const params: any[] = [];
    const push = (sql: string, value: any) => {
      params.push(value);
      sets.push(`${sql} = $${params.length}`);
    };
    if (input.device_name !== undefined) push('device_name', String(input.device_name).slice(0, 64));
    if (input.dy_limit !== undefined) push('dy_limit', Math.max(0, Math.min(50, Number(input.dy_limit) || 0)));
    if (input.xhs_limit !== undefined) push('xhs_limit', Math.max(0, Math.min(50, Number(input.xhs_limit) || 0)));
    if (input.sph_limit !== undefined) push('sph_limit', Math.max(0, Math.min(50, Number(input.sph_limit) || 0)));
    if (input.browser_limit !== undefined) {
      push('browser_limit', Math.max(1, Math.min(10, Number(input.browser_limit) || 1)));
    }
    if (input.status !== undefined) push('status', input.status === 'paused' ? 'paused' : 'active');
    if (nextAgentId !== undefined) push('agent_id', nextAgentId);
    params.push(deviceId, userId);
    const result = await client.query(
      `UPDATE growth_device SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND user_id = $${params.length}
       RETURNING *`,
      params,
    );

    // 设备换业务员时，设备上的账号同步归属新业务员；解除业务员时账号一并解绑
    if (nextAgentId !== undefined && nextAgentId !== device.agent_id) {
      await client.query(
        `UPDATE platform_auth
         SET growth_agent_id = $1, lease_device_id = NULL, lease_expires_at = NULL
         WHERE user_id = $2::text AND platform_type = 'growth' AND run_device_id = $3`,
        [nextAgentId, String(userId), device.machine_id],
      );
    }

    await client.query('COMMIT');
    return { device: result.rows[0] };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 手动指定账号的运行设备（null = 未分配，不执行任务）。
 * 账号归属业务员跟随设备：绑定设备即归属该设备的业务员。
 */
export async function bindAccountDevice(userId: number, accountId: number, machineId: string | null) {
  const accRes = await query(
    `SELECT id, platform, run_device_id, lease_device_id, lease_expires_at FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  const acc = accRes.rows[0];
  if (!acc) return { error: '账号不存在' as const };

  if (!machineId) {
    await query(
      `UPDATE platform_auth
       SET run_device_id = NULL, growth_agent_id = NULL,
           lease_device_id = NULL, lease_expires_at = NULL
       WHERE id = $1`,
      [accountId],
    );
    return { account: { id: acc.id, run_device_id: null, growth_agent_id: null } };
  }

  const devRes = await query(
    `SELECT * FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
    [userId, machineId],
  );
  const device = devRes.rows[0];
  if (!device) return { error: '设备不存在或已停用，请先在该电脑的「业务员与账号」里重新识别并绑定设备' as const };
  if (!device.agent_id) return { error: '该设备还未绑定业务员，请先在「业务员与账号」为设备指定业务员' as const };

  if (
    acc.lease_device_id &&
    acc.lease_device_id !== machineId &&
    acc.lease_expires_at &&
    new Date(acc.lease_expires_at).getTime() > Date.now()
  ) {
    return { error: '该账号正在其他设备执行任务，请等任务结束后再切换设备' as const };
  }

  if (acc.run_device_id !== machineId) {
    const countRes = await query(
      `SELECT COUNT(*)::int AS count FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND run_device_id = $2 AND platform = $3`,
      [String(userId), machineId, acc.platform],
    );
    const limit =
      acc.platform === 'xhs'
        ? Number(device.xhs_limit ?? 2)
        : acc.platform === 'sph'
          ? Number(device.sph_limit ?? 2)
          : Number(device.dy_limit ?? 3);
    if (Number(countRes.rows[0]?.count || 0) >= limit) {
      const label = acc.platform === 'xhs' ? '小红书' : acc.platform === 'sph' ? '视频号' : '抖音';
      return { error: `该设备${label}账号已达上限（${limit} 个），请换一台设备或调整该设备上限` as const };
    }
  }

  const result = await query(
    `UPDATE platform_auth
     SET run_device_id = $2, growth_agent_id = $3,
         lease_device_id = NULL, lease_expires_at = NULL
     WHERE id = $1
     RETURNING id, run_device_id, growth_agent_id`,
    [accountId, machineId, device.agent_id],
  );
  return { account: result.rows[0] };
}

/**
 * 领取账号的独占租约。
 * 严格模式：账号必须已绑定本设备，且账号归属本设备的业务员。
 */
async function claimAccountForDevice(
  client: any,
  userId: number,
  accountId: number,
  machineId: string,
): Promise<boolean> {
  if (!machineId) return true; // 旧版桌面端未上报设备标识，保持兼容
  const devRes = await client.query(
    `SELECT agent_id FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
    [userId, machineId],
  );
  const device = devRes.rows[0];
  if (!device?.agent_id) return false;

  const accRes = await client.query(
    `SELECT id, run_device_id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  const acc = accRes.rows[0];
  if (!acc) return false;
  if (acc.run_device_id !== machineId) return false;
  if (Number(acc.growth_agent_id) !== Number(device.agent_id)) return false;

  const claim = await client.query(
    `UPDATE platform_auth
     SET lease_device_id = $3,
         lease_expires_at = NOW() + ($4 || ' minutes')::interval
     WHERE id = $1 AND user_id = $2::text
       AND run_device_id = $3 AND growth_agent_id = $5
       AND (lease_device_id IS NULL OR lease_device_id = $3 OR lease_expires_at < NOW())
     RETURNING id`,
    [accountId, String(userId), machineId, ACCOUNT_LEASE_MINUTES, device.agent_id],
  );
  return claim.rowCount > 0;
}

/* ---------------- 业务员智能体 ---------------- */

export async function listGrowthAgents(userId: number) {
  await repairGrowthAccountAgents(userId);
  const agents = await query(
    `SELECT a.*,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth') AS account_count,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth' AND pa.platform = 'dy') AS dy_count,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth' AND pa.platform = 'xhs') AS xhs_count,
            (SELECT COUNT(*)::int FROM platform_auth pa
              WHERE pa.growth_agent_id = a.id AND pa.platform_type = 'growth' AND pa.platform = 'sph') AS sph_count,
            (SELECT COUNT(*)::int FROM growth_lead l WHERE l.agent_id = a.id AND l.user_id = a.user_id) AS lead_count,
            d.id AS device_id, d.machine_id AS device_machine_id, d.device_name,
            d.dy_limit, d.xhs_limit, d.sph_limit, d.last_heartbeat_at, d.status AS device_status
     FROM growth_agent a
     LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
     WHERE a.user_id = $1
     ORDER BY a.created_at ASC`,
    [userId],
  );
  const accounts = await query(
    `SELECT pa.id, pa.account_name, pa.avatar_url, pa.health_status, pa.growth_agent_id, pa.platform, pa.run_device_id,
            pa.proxy_id, pp.name AS proxy_name
     FROM platform_auth pa
     LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
     WHERE pa.platform IN ('dy', 'xhs', 'sph', 'wxgzh') AND pa.platform_type = 'growth' AND pa.user_id = $1::text
     ORDER BY pa.created_at DESC`,
    [String(userId)],
  );
  const now = Date.now();
  return agents.rows.map((agent: any) => {
    const last = agent.last_heartbeat_at ? new Date(agent.last_heartbeat_at).getTime() : 0;
    return {
      ...agent,
      device: agent.device_id
        ? {
            id: agent.device_id,
            machine_id: agent.device_machine_id,
            device_name: agent.device_name,
            dy_limit: Number(agent.dy_limit ?? 3),
            xhs_limit: Number(agent.xhs_limit ?? 2),
            sph_limit: Number(agent.sph_limit ?? 2),
            status: agent.device_status,
            last_heartbeat_at: agent.last_heartbeat_at,
            online: Boolean(last && now - last < DEVICE_ONLINE_MS),
          }
        : null,
      accounts: accounts.rows.filter((a: any) => a.growth_agent_id === agent.id),
    };
  });
}

export async function createGrowthAgent(
  userId: number,
  input: {
    name: string;
    role?: string;
    style?: string[];
    intro?: string;
    limits?: string;
    daily_limit?: number;
    channels?: string[];
    bind_knowledge?: boolean;
    bind_product?: boolean;
    status?: string;
  },
) {
  const result = await query(
    `INSERT INTO growth_agent
       (user_id, name, role, style, intro, limits, daily_limit, channels,
        bind_knowledge, bind_product, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING *`,
    [
      userId,
      String(input.name || '新业务员').slice(0, 64),
      input.role || '',
      JSON.stringify(input.style || []),
      input.intro || '',
      input.limits || '',
      Math.max(1, Math.min(1000, Number(input.daily_limit) || 50)),
      JSON.stringify(input.channels || ['抖音私信']),
      input.bind_knowledge !== false,
      input.bind_product === true,
      input.status === 'paused' ? 'paused' : 'active',
    ],
  );
  return result.rows[0];
}

export async function updateGrowthAgent(
  userId: number,
  agentId: number,
  input: {
    name?: string;
    role?: string;
    style?: string[];
    intro?: string;
    limits?: string;
    daily_limit?: number;
    channels?: string[];
    bind_knowledge?: boolean;
    bind_product?: boolean;
    status?: string;
    business_card_id?: number | null;
    wecom_userid?: string | null;
  },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.name !== undefined) push('name', String(input.name).slice(0, 64));
  if (input.role !== undefined) push('role', String(input.role).slice(0, 128));
  if (input.style !== undefined) push('style', JSON.stringify(input.style));
  if (input.intro !== undefined) push('intro', String(input.intro));
  if (input.limits !== undefined) push('limits', String(input.limits));
  if (input.daily_limit !== undefined) {
    push('daily_limit', Math.max(1, Math.min(1000, Number(input.daily_limit) || 50)));
  }
  if (input.channels !== undefined) push('channels', JSON.stringify(input.channels));
  if (input.bind_knowledge !== undefined) push('bind_knowledge', Boolean(input.bind_knowledge));
  if (input.bind_product !== undefined) push('bind_product', Boolean(input.bind_product));
  if (input.status !== undefined) push('status', input.status === 'paused' ? 'paused' : 'active');
  if (input.business_card_id !== undefined) push('business_card_id', input.business_card_id ? Number(input.business_card_id) : null);
  if (input.wecom_userid !== undefined) push('wecom_userid', String(input.wecom_userid || '').trim() || null);
  params.push(agentId, userId);
  const result = await query(
    `UPDATE growth_agent SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

export async function deleteGrowthAgent(userId: number, agentId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE platform_auth SET growth_agent_id = NULL
       WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
      [agentId, String(userId)],
    );
    const result = await client.query(
      `DELETE FROM growth_agent WHERE id = $1 AND user_id = $2 RETURNING id`,
      [agentId, userId],
    );
    await client.query('COMMIT');
    return Boolean(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 保存业务员分管账号（全量覆盖该业务员下的账号）。
 * 严格设备模式：账号必须绑定到该业务员负责的设备，账号上限即设备上限。
 * 取消勾选的账号会同时解除业务员与设备绑定（不再执行任务）。
 */
export async function bindAgentAccounts(userId: number, agentId: number, accountIds: number[]) {
  const agent = await query(`SELECT id FROM growth_agent WHERE id = $1 AND user_id = $2`, [agentId, userId]);
  if (!agent.rows[0]) return { error: '业务员不存在' as const };

  const deviceRes = await query(
    `SELECT * FROM growth_device WHERE user_id = $1 AND agent_id = $2`,
    [userId, agentId],
  );
  const device = deviceRes.rows[0];
  if (!device) {
    return { error: '该业务员还没有负责设备，请先在「业务员与账号」绑定设备' as const };
  }

  const ids = Array.from(new Set((Array.isArray(accountIds) ? accountIds : []).map(Number).filter(Boolean)));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (ids.length > 0) {
      const selectedRes = await client.query(
        `SELECT id, account_name, platform, run_device_id FROM platform_auth
         WHERE id = ANY($1::int[]) AND user_id = $2::text
           AND platform IN ('dy', 'xhs', 'sph', 'wxgzh') AND platform_type = 'growth'
         FOR UPDATE`,
        [ids, String(userId)],
      );
      if (selectedRes.rows.length !== ids.length) {
        await client.query('ROLLBACK');
        return { error: '部分账号不存在或不属于本模块账号' as const };
      }
      const conflict = selectedRes.rows.filter(
        (a: any) => a.run_device_id && a.run_device_id !== device.machine_id,
      );
      if (conflict.length > 0) {
        await client.query('ROLLBACK');
        return {
          error: `账号「${conflict.map((a: any) => a.account_name).join('、')}」正在其他设备上运行，请先在「业务员与账号」调整设备` as const,
        };
      }
      const dyCount = selectedRes.rows.filter((a: any) => a.platform === 'dy').length;
      const xhsCount = selectedRes.rows.filter((a: any) => a.platform === 'xhs').length;
      const sphCount = selectedRes.rows.filter((a: any) => a.platform === 'sph').length;
      if (dyCount > Number(device.dy_limit ?? 3)) {
        await client.query('ROLLBACK');
        return { error: `该设备抖音账号上限为 ${device.dy_limit ?? 3} 个，当前选择 ${dyCount} 个` as const };
      }
      if (xhsCount > Number(device.xhs_limit ?? 2)) {
        await client.query('ROLLBACK');
        return { error: `该设备小红书账号上限为 ${device.xhs_limit ?? 2} 个，当前选择 ${xhsCount} 个` as const };
      }
      if (sphCount > Number(device.sph_limit ?? 2)) {
        await client.query('ROLLBACK');
        return { error: `该设备视频号账号上限为 ${device.sph_limit ?? 2} 个，当前选择 ${sphCount} 个` as const };
      }
    }

    // 取消勾选的账号：解除业务员与设备（不再执行任务）
    await client.query(
      `UPDATE platform_auth
       SET growth_agent_id = NULL, run_device_id = NULL,
           lease_device_id = NULL, lease_expires_at = NULL
       WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'
         AND NOT (id = ANY($3::int[]))`,
      [agentId, String(userId), ids],
    );
    if (ids.length > 0) {
      await client.query(
        `UPDATE platform_auth
         SET growth_agent_id = $1, run_device_id = $2,
             lease_device_id = NULL, lease_expires_at = NULL
         WHERE id = ANY($3::int[]) AND user_id = $4::text
           AND platform IN ('dy', 'xhs', 'sph', 'wxgzh') AND platform_type = 'growth'`,
        [agentId, device.machine_id, ids, String(userId)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const accounts = await query(
    `SELECT id, account_name, avatar_url, health_status FROM platform_auth
     WHERE growth_agent_id = $1 AND user_id = $2::text AND platform_type = 'growth'
     ORDER BY created_at DESC`,
    [agentId, String(userId)],
  );
  return { accounts: accounts.rows };
}

/** 取账号归属的业务员（用于 AI 回复风格与开场白） */
export async function getGrowthAgentForAccount(userId: number, accountId: number) {
  const result = await query(
    `SELECT ga.* FROM growth_agent ga
     JOIN platform_auth pa ON pa.growth_agent_id = ga.id
     WHERE pa.id = $1 AND pa.user_id = $2::text AND pa.platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  return result.rows[0] || null;
}

/**
 * Growth 模块独立绑定平台账号（platform_type='growth'，其他模块不可见、不可接入）。
 * 严格设备模式：必须上报本机 machine_id，账号直接归属该设备的业务员，并受设备账号上限约束。
 */
export async function createGrowthAccount(
  userId: number,
  input: {
    platform?: string;
    account_name: string;
    storage_state: any;
    avatar_url?: string;
    expires_at?: string;
    machine_id?: string;
  },
) {
  let runDeviceId: string | null = null;
  let agentId: number | null = null;
  const platformKey = input.platform === 'xhs' ? 'xhs' : input.platform === 'sph' ? 'sph' : input.platform === 'wxgzh' ? 'wxgzh' : 'dy';
  const machineId = String(input.machine_id || '').slice(0, 128);

  if (machineId) {
    const devRes = await query(
      `SELECT * FROM growth_device WHERE user_id = $1 AND machine_id = $2 AND status = 'active'`,
      [userId, machineId],
    );
    const device = devRes.rows[0];
    if (!device) return { error: '本机尚未识别设备，请先在「业务员与账号」里为业务员点击「识别并绑定设备」，再绑定账号' as const };
    if (!device.agent_id) {
      return { error: '本机设备还未绑定业务员，请先到「业务员与账号」为该设备指定业务员' as const };
    }
    const countRes = await query(
      `SELECT COUNT(*)::int AS count FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND run_device_id = $2 AND platform = $3`,
      [String(userId), machineId, platformKey],
    );
    const limit =
      platformKey === 'xhs'
        ? Number(device.xhs_limit ?? 2)
        : platformKey === 'sph'
          ? Number(device.sph_limit ?? 2)
          : platformKey === 'wxgzh'
            ? Math.max(1, Number(device.sph_limit ?? 2))
            : Number(device.dy_limit ?? 3);
    if (Number(countRes.rows[0]?.count || 0) >= limit) {
      const label = platformKey === 'xhs' ? '小红书' : platformKey === 'sph' ? '视频号' : platformKey === 'wxgzh' ? '公众号' : '抖音';
      return { error: `本机${label}账号已达上限（${limit} 个），请调整设备上限或换一台电脑` as const };
    }
    runDeviceId = machineId;
    agentId = Number(device.agent_id);
  }

  const defaultName =
    platformKey === 'xhs' ? '小红书账号' : platformKey === 'sph' ? '视频号账号' : platformKey === 'wxgzh' ? '公众号' : '抖音账号';

  const result = await query(
    `INSERT INTO platform_auth
       (user_id, platform, account_name, storage_state, avatar_url, expires_at, platform_type, status,
        run_device_id, growth_agent_id)
     VALUES ($1::text, $2, $3, $4, $5, $6, 'growth', 'active', $7, $8)
     RETURNING id, platform, platform_type, account_name, avatar_url, status, health_status,
               run_device_id, growth_agent_id, created_at`,
    [
      String(userId),
      platformKey,
      input.account_name || defaultName,
      typeof input.storage_state === 'string' ? input.storage_state : JSON.stringify(input.storage_state),
      input.avatar_url || '',
      input.expires_at || null,
      runDeviceId,
      agentId,
    ],
  );
  const account = result.rows[0];
  if (account && account.platform === 'dy') {
    await query(
      `INSERT INTO growth_watch_state (account_id, user_id, enabled, interval_minutes)
       VALUES ($1, $2, true, 10)
       ON CONFLICT (account_id) DO NOTHING`,
      [account.id, userId],
    );
  }
  return { account };
}

export async function updateGrowthAccount(
  userId: number,
  accountId: number,
  input: {
    account_name?: string;
    storage_state?: any;
    avatar_url?: string;
    expires_at?: string;
    status?: string;
    health_status?: string;
  },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.account_name !== undefined) push('account_name', input.account_name);
  if (input.storage_state !== undefined) {
    push('storage_state', typeof input.storage_state === 'string' ? input.storage_state : JSON.stringify(input.storage_state));
  }
  if (input.avatar_url !== undefined) push('avatar_url', input.avatar_url);
  if (input.expires_at !== undefined) push('expires_at', input.expires_at || null);
  if (input.status !== undefined) push('status', input.status);
  if (input.health_status !== undefined) push('health_status', input.health_status);
  params.push(accountId, String(userId));
  const result = await query(
    `UPDATE platform_auth SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}::text AND platform_type = 'growth'
     RETURNING id, platform, platform_type, account_name, avatar_url, status, health_status, created_at`,
    params,
  );
  return result.rows[0] || null;
}

/**
 * 解绑获客账号（仅限本模块 platform_type='growth' 的账号）。
 * 模块之间完全独立，不会删除或影响其他模块的账号。
 */
export async function deleteGrowthAccount(userId: number, accountId: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const accRes = await client.query(
      `SELECT id FROM platform_auth
       WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'
       FOR UPDATE`,
      [accountId, String(userId)],
    );
    if (!accRes.rows[0]) {
      await client.query('ROLLBACK');
      return { found: false, downgraded: false };
    }
    // 任务保留，但解除账号引用，避免外键阻塞解绑
    await client.query(
      `UPDATE growth_comment_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(
      `UPDATE growth_dm_task SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(
      `UPDATE growth_comment SET account_id = NULL WHERE account_id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    await client.query(`DELETE FROM growth_watch_state WHERE account_id = $1`, [accountId]);
    await client.query(`DELETE FROM platform_auth WHERE id = $1`, [accountId]);
    await client.query('COMMIT');
    return { found: true, downgraded: false };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 评论监控任务 ---------------- */

/**
 * 创建评论监控任务。
 * - 不传 agent_id / account_id：进入任务池（status='pool'），等待派单
 * - 指定 agent_id：该业务员名下所有抖音账号各建一条任务，共享 batch_id（兼容旧接口）
 * - 指定 account_id：单账号草稿任务
 */
export async function createCommentTask(
  userId: number,
  input: {
    name: string;
    target_type?: string;
    target_url?: string;
    keyword?: string;
    keywords?: string[];
    benchmarks?: string[];
    scope_industry?: string;
    scope_region?: string;
    needs?: string;
    search_mode?: string;
    video_limit?: number;
    comments_per_video?: number;
    ai_profile?: any;
    account_id?: number;
    agent_id?: number;
    max_comments?: number;
    auto_dm?: boolean;
    filters?: any;
    require_confirm?: boolean;
  },
) {
  let accountIds: number[] = [];
  let agentId: number | null = null;
  let poolMode = false;

  if (input.agent_id) {
    agentId = Number(input.agent_id);
    const agent = await query(`SELECT id FROM growth_agent WHERE id = $1 AND user_id = $2`, [agentId, userId]);
    if (!agent.rows[0]) return { error: '业务员不存在' as const };
    const accounts = await query(
      `SELECT id FROM platform_auth
       WHERE growth_agent_id = $1 AND user_id = $2::text
         AND platform = 'dy' AND platform_type = 'growth'
       ORDER BY created_at ASC`,
      [agentId, String(userId)],
    );
    accountIds = accounts.rows.map((r: any) => Number(r.id));
    if (accountIds.length === 0) return { error: '该业务员名下还没有账号，请先在「业务员智能体」配置分管账号' as const };
  } else if (input.account_id) {
    accountIds = [Number(input.account_id)];
  } else {
    poolMode = true;
  }

  const testCfg = await getGrowthTestMode(userId);
  const batchId = poolMode ? null : crypto.randomUUID();
  const tasks: any[] = [];
  const insertTask = async (accountId: number | null) => {
    const videoLimit = testCfg.test_mode
      ? Math.min(Math.max(1, Number(input.video_limit) || 3), 3)
      : Math.max(1, Math.min(50, Number(input.video_limit) || 10));
    const perVideo = testCfg.test_mode
      ? Math.min(Math.max(5, Number(input.comments_per_video) || 20), 20)
      : Math.max(10, Math.min(200, Number(input.comments_per_video) || 50));
    const maxComments = testCfg.test_mode
      ? Math.min(Math.max(1, Number(input.max_comments) || testCfg.test_max_comments), testCfg.test_max_comments)
      : Math.max(1, Math.min(2000, Number(input.max_comments) || 300));
    const result = await query(
      `INSERT INTO growth_comment_task
         (user_id, name, target_type, target_url, keyword, keywords, benchmarks,
          scope_industry, scope_region, needs, search_mode, video_limit, comments_per_video,
          ai_profile, account_id, agent_id, batch_id, max_comments, auto_dm, status,
          filters, require_confirm, is_test)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       RETURNING *`,
      [
        userId,
        input.name,
        input.target_type || 'search',
        input.target_url || null,
        input.keyword || null,
        JSON.stringify(input.keywords || []),
        JSON.stringify(input.benchmarks || []),
        input.scope_industry || null,
        input.scope_region || null,
        input.needs || null,
        input.search_mode || 'keyword',
        videoLimit,
        perVideo,
        input.ai_profile ? JSON.stringify(input.ai_profile) : null,
        accountId,
        agentId,
        batchId,
        maxComments,
        input.auto_dm !== false,
        poolMode ? 'pool' : 'draft',
        JSON.stringify({
          ...(input.filters || {}),
          ...(normalizeIntentLevels(input.filters?.intent_levels) ? { intent_levels: normalizeIntentLevels(input.filters?.intent_levels) } : {}),
          comment_days:
            input.filters?.comment_days !== undefined
              ? Math.max(0, Math.min(365, Number(input.filters.comment_days) || 0))
              : input.target_type === 'account' ? 3 : 0,
          ...((input.target_type || 'search') === 'account'
            ? {
                account_video_count: Math.max(1, Math.min(15, Number(input.filters?.account_video_count) || 5)),
                recheck_hours: [0, 6, 12, 24].includes(Number(input.filters?.recheck_hours))
                  ? Number(input.filters?.recheck_hours)
                  : input.filters?.recheck_hours !== undefined ? Math.max(0, Math.min(168, Number(input.filters.recheck_hours) || 0)) : 24,
              }
            : {}),
        }),
        testCfg.test_mode ? true : input.require_confirm === true,
        testCfg.test_mode,
      ],
    );
    tasks.push(result.rows[0]);
  };

  if (poolMode) {
    await insertTask(null);
  } else {
    for (const accountId of accountIds) await insertTask(accountId);
  }
  await auditGrowth(userId, 'comment_task.create', 'comment_task', tasks[0]?.id, {
    name: input.name,
    pool: poolMode,
    count: tasks.length,
  });
  return { batch_id: batchId, tasks };
}

export async function listCommentTasks(userId: number) {
  const result = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id) AS comment_count,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id AND c.intent_level = 'A') AS a_count,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id AND c.intent_level = 'B') AS b_count,
            (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = t.id AND c.intent_level = 'C') AS c_count,
            (SELECT COUNT(*)::int FROM growth_comment_claim cc WHERE cc.task_id = t.id AND cc.status <> 'cancelled') AS claim_count,
            (SELECT COUNT(*)::int FROM growth_comment_claim cc WHERE cc.task_id = t.id AND cc.status IN ('claimed','running')) AS active_claim_count,
            (SELECT COUNT(DISTINCT cc.agent_id)::int FROM growth_comment_claim cc WHERE cc.task_id = t.id AND cc.status <> 'cancelled') AS claim_agent_count
     FROM growth_comment_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
     WHERE t.user_id = $1
       AND (t.account_id IS NULL OR EXISTS (
         SELECT 1 FROM growth_comment_claim cc WHERE cc.task_id = t.id
       ))
     ORDER BY t.created_at DESC
     LIMIT 100`,
    [userId],
  );
  return result.rows;
}

export async function runCommentTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'pending', error_msg = NULL, updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('draft', 'done', 'failed')
     RETURNING *`,
    [taskId, userId],
  );
  return result.rows[0] || null;
}

export async function cancelCommentTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'running')
     RETURNING *`,
    [taskId, userId],
  );
  return result.rows[0] || null;
}

/** 业务员批量任务：整体启动 */
export async function runCommentTaskBatch(userId: number, batchId: string) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'pending', error_msg = NULL, updated_at = NOW()
     WHERE user_id = $1 AND batch_id = $2 AND status IN ('draft', 'done', 'failed')
     RETURNING *`,
    [userId, batchId],
  );
  return result.rows;
}

/** 业务员批量任务：整体取消 */
export async function cancelCommentTaskBatch(userId: number, batchId: string) {
  const result = await query(
    `UPDATE growth_comment_task
     SET status = 'cancelled', updated_at = NOW()
     WHERE user_id = $1 AND batch_id = $2 AND status IN ('pending', 'running')
     RETURNING *`,
    [userId, batchId],
  );
  return result.rows;
}

/**
 * v3.0 领取任务：任务模板可被多个业务员/账号重复领取，模板本身不消耗。
 * - 业务员必须已绑定负责设备
 * - 默认使用该业务员名下全部抖音账号；accountIds 可指定子集
 * - 领取记录写入 growth_comment_claim，同一模板 + 账号重复领取时重置为 claimed
 */
export async function claimCommentTask(
  userId: number,
  taskId: number,
  agentId: number,
  accountIds?: number[],
  overrideConfig?: { max_comments?: number; intent_levels?: string[]; comment_days?: number },
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const taskRes = await client.query(
      `SELECT * FROM growth_comment_task
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [taskId, userId],
    );
    const task = taskRes.rows[0];
    if (!task) {
      await client.query('ROLLBACK');
      return { error: '任务模板不存在' as const };
    }

    const agentRes = await client.query(
      `SELECT id, name FROM growth_agent WHERE id = $1 AND user_id = $2`,
      [agentId, userId],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      await client.query('ROLLBACK');
      return { error: '业务员不存在' as const };
    }

    const devRes = await client.query(
      `SELECT * FROM growth_device WHERE user_id = $1 AND agent_id = $2 AND status = 'active'`,
      [userId, agentId],
    );
    const device = devRes.rows[0];
    if (!device) {
      await client.query('ROLLBACK');
      return { error: '该业务员还没有负责设备，请先在「业务员与账号」绑定设备' as const };
    }

    const accountsRes = await client.query(
      `SELECT id FROM platform_auth
       WHERE user_id = $1::text AND platform_type = 'growth'
         AND platform = 'dy' AND growth_agent_id = $2 AND run_device_id = $3
       ORDER BY created_at ASC`,
      [String(userId), agentId, device.machine_id],
    );
    let ids = accountsRes.rows.map((r: any) => Number(r.id));
    if (Array.isArray(accountIds) && accountIds.length > 0) {
      const wanted = new Set(accountIds.map(Number).filter(Boolean));
      ids = ids.filter((id) => wanted.has(id));
    }
    if (ids.length === 0) {
      await client.query('ROLLBACK');
      return { error: '该业务员名下没有可执行的抖音账号（需归属该设备）' as const };
    }

    // 领取级筛选覆盖：存到 claim 维度，同模板被不同业务员领取时各自筛选互不干扰（不改动模板本身）
    const taskFilters = typeof task.filters === 'string' ? JSON.parse(task.filters || '{}') : task.filters || {};
    const mergedFilters: Record<string, any> = { ...taskFilters };
    if (overrideConfig?.intent_levels !== undefined) {
      mergedFilters.intent_levels = normalizeIntentLevels(overrideConfig.intent_levels) || ['A', 'B', 'C'];
    }
    if (overrideConfig?.comment_days !== undefined) {
      mergedFilters.comment_days = Math.max(0, Math.min(365, Number(overrideConfig.comment_days) || 0));
    }
    const overrideMax = overrideConfig?.max_comments !== undefined && Number(overrideConfig.max_comments) > 0
      ? Math.max(1, Math.min(2000, Number(overrideConfig.max_comments)))
      : undefined;
    const overridePayload = JSON.stringify({ filters: mergedFilters, ...(overrideMax ? { max_comments: overrideMax } : {}) });

    const claims: any[] = [];
    for (const accountId of ids) {
      const upserted = await client.query(
        `INSERT INTO growth_comment_claim
           (user_id, task_id, agent_id, account_id, machine_id, status, claimed_at, updated_at, override_config)
         VALUES ($1, $2, $3, $4, $5, 'claimed', NOW(), NOW(), $6::jsonb)
         ON CONFLICT (task_id, account_id) DO UPDATE SET
           agent_id = EXCLUDED.agent_id,
           machine_id = EXCLUDED.machine_id,
           status = CASE WHEN growth_comment_claim.status = 'running' THEN 'running' ELSE 'claimed' END,
           error_msg = NULL,
           claimed_at = NOW(),
           updated_at = NOW(),
           override_config = EXCLUDED.override_config
         RETURNING *`,
        [userId, taskId, agentId, accountId, device.machine_id, overridePayload],
      );
      claims.push(upserted.rows[0]);
    }
    await client.query('COMMIT');
    await auditGrowth(userId, 'comment_task.claim', 'comment_task', task.id, {
      agent_id: agentId,
      account_ids: ids,
    });
    return { task, claims };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 指定账号监控任务（target_type='account'）自动循环调度：
 * 每 60 秒由调度器调用，把到达巡检间隔（默认每 24 小时，filters.recheck_hours 可配 0=仅执行一次）且已执行完毕的领取记录重新放回队列。
 * 实际是否执行仍由 dequeueCommentTask 的设备归属、账号健康度、活跃时段（默认 08:00~23:00）、最小间隔与每日次数上限共同把关。
 */
export async function rescheduleAccountMonitorClaims(): Promise<number> {
  const r = await query(
    `UPDATE growth_comment_claim c
     SET status = 'claimed', error_msg = NULL, updated_at = NOW()
     FROM growth_comment_task t
     WHERE t.id = c.task_id
       AND t.user_id = c.user_id
       AND t.target_type = 'account'
       AND c.status IN ('done', 'failed')
       AND COALESCE(NULLIF(t.filters->>'recheck_hours', '')::numeric, 24) > 0
       AND COALESCE(c.last_run_at, c.claimed_at)
           <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - (COALESCE(NULLIF(t.filters->>'recheck_hours', '')::numeric, 24) * INTERVAL '1 hour')`,
  );
  return Number(r.rowCount) || 0;
}

/** v3.0 领取记录列表（可按设备 / 业务员 / 模板筛选） */
export async function listCommentClaims(
  userId: number,
  filters: { machineId?: string; agentId?: number; taskId?: number } = {},
) {
  const params: any[] = [userId];
  const where: string[] = ['c.user_id = $1'];
  if (filters.machineId) {
    params.push(filters.machineId);
    where.push(`c.machine_id = $${params.length}`);
  }
  if (filters.agentId) {
    params.push(filters.agentId);
    where.push(`c.agent_id = $${params.length}`);
  }
  if (filters.taskId) {
    params.push(filters.taskId);
    where.push(`c.task_id = $${params.length}`);
  }
  const result = await query(
    `SELECT c.*, t.name AS task_name, t.keywords, t.target_type,
            ga.name AS agent_name, pa.account_name, pa.health_status, pa.avatar_url
     FROM growth_comment_claim c
     JOIN growth_comment_task t ON t.id = c.task_id
     LEFT JOIN growth_agent ga ON ga.id = c.agent_id
     LEFT JOIN platform_auth pa ON pa.id = c.account_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.updated_at DESC
     LIMIT 500`,
    params,
  );
  return result.rows;
}

/** v3.0 取消领取（仅未完成状态可取消） */
export async function cancelCommentClaim(userId: number, claimId: number) {
  const result = await query(
    `UPDATE growth_comment_claim
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('claimed','running')
     RETURNING *`,
    [claimId, userId],
  );
  return result.rows[0] || null;
}

/** 删除评论任务模板：存在未完成领取时禁止删除 */
export async function deletePoolCommentTask(userId: number, taskId: number) {
  const busy = await query(
    `SELECT 1 FROM growth_comment_claim
     WHERE task_id = $1 AND user_id = $2 AND status IN ('claimed','running') LIMIT 1`,
    [taskId, userId],
  );
  if (busy.rows[0]) return false;
  const result = await query(
    `DELETE FROM growth_comment_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  return (result.rowCount || 0) > 0;
}

/** v3.0 评论截流节点统计：只看本机设备上的业务员与账号，全部来自真实数据 */
export async function getCommentNodeStats(userId: number, machineId: string, scope: 'local' | 'all' = 'local') {
  const includeAll = scope === 'all';
  const emptyTotals = {
    agents: 0,
    accounts: 0,
    comments: 0,
    leads: 0,
    a_count: 0,
    b_count: 0,
    c_count: 0,
    replied_count: 0,
    reply_rate: 0,
    active_claims: 0,
    watch_running: 0,
  };
  if (!machineId && !includeAll) {
    return { agents: [], totals: emptyTotals, pool_count: 0 };
  }

  const [agentRows, accountRows, commentRows, leadRows, claimRows, watchRows, poolRes] = await Promise.all([
    query(
      `SELECT a.id, a.name, a.role, a.status,
              d.machine_id, d.device_name, d.last_heartbeat_at, d.status AS device_status
       FROM growth_agent a
       LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
       WHERE a.user_id = $1 AND ($3::boolean OR d.machine_id = $2)
       ORDER BY a.created_at ASC`,
      [userId, machineId || '', includeAll],
    ),
    query(
      `SELECT pa.id, pa.account_name, pa.avatar_url, pa.health_status, pa.growth_agent_id AS agent_id
       FROM platform_auth pa
       WHERE pa.user_id = $1::text AND pa.platform_type = 'growth' AND pa.platform = 'dy'
         AND pa.growth_agent_id IS NOT NULL AND ($3::boolean OR pa.run_device_id = $2)
       ORDER BY pa.created_at ASC`,
      [String(userId), machineId || '', includeAll],
    ),
    query(
      `SELECT c.account_id,
              COUNT(*)::int AS comment_count,
              COUNT(*) FILTER (WHERE c.intent_level = 'A')::int AS a_count,
              COUNT(*) FILTER (WHERE c.intent_level = 'B')::int AS b_count,
              COUNT(*) FILTER (WHERE c.intent_level = 'C')::int AS c_count
       FROM growth_comment c
       JOIN platform_auth pa ON pa.id = c.account_id
       WHERE c.user_id = $1 AND ($3::boolean OR pa.run_device_id = $2)
       GROUP BY c.account_id`,
      [userId, machineId || '', includeAll],
    ),
    query(
      `SELECT l.account_id,
              COUNT(*)::int AS lead_count,
              COUNT(*) FILTER (WHERE l.last_inbound_at IS NOT NULL)::int AS replied_count
       FROM growth_lead l
       JOIN platform_auth pa ON pa.id = l.account_id
       WHERE l.user_id = $1 AND ($3::boolean OR pa.run_device_id = $2)
         AND (l.source_type = 'comment' OR l.comment_id IS NOT NULL)
       GROUP BY l.account_id`,
      [userId, machineId || '', includeAll],
    ),
    query(
      `SELECT cc.*, t.name AS task_name
       FROM growth_comment_claim cc
       JOIN growth_comment_task t ON t.id = cc.task_id
       JOIN platform_auth pa ON pa.id = cc.account_id
       WHERE cc.user_id = $1 AND ($3::boolean OR pa.run_device_id = $2) AND cc.status <> 'cancelled'
       ORDER BY cc.updated_at DESC`,
      [userId, machineId || '', includeAll],
    ),
    query(
      `SELECT w.* FROM growth_watch_state w
       JOIN platform_auth pa ON pa.id = w.account_id
       WHERE w.user_id = $1 AND ($3::boolean OR pa.run_device_id = $2)`,
      [userId, machineId || '', includeAll],
    ),
    query(
      `SELECT COUNT(*)::int AS count FROM growth_comment_task WHERE user_id = $1 AND status = 'pool'`,
      [userId],
    ),
  ]);

  const commentMap = new Map<number, any>(commentRows.rows.map((r: any) => [Number(r.account_id), r]));
  const leadMap = new Map<number, any>(leadRows.rows.map((r: any) => [Number(r.account_id), r]));
  const watchMap = new Map<number, any>(watchRows.rows.map((r: any) => [Number(r.account_id), r]));
  const claimMap = new Map<number, any[]>();
  for (const row of claimRows.rows) {
    const accountId = Number(row.account_id);
    if (!claimMap.has(accountId)) claimMap.set(accountId, []);
    claimMap.get(accountId)!.push({
      id: row.id,
      task_id: row.task_id,
      task_name: row.task_name,
      status: row.status,
      run_count: Number(row.run_count || 0),
      comment_count: Number(row.comment_count || 0),
      lead_count: Number(row.lead_count || 0),
      last_run_at: row.last_run_at,
      error_msg: row.error_msg,
    });
  }

  const now = Date.now();
  const agents = agentRows.rows.map((a: any) => {
    const last = a.last_heartbeat_at ? new Date(a.last_heartbeat_at).getTime() : 0;
    const accounts = accountRows.rows
      .filter((r: any) => Number(r.agent_id) === Number(a.id))
      .map((r: any) => {
        const comments = commentMap.get(Number(r.id)) || {};
        const leads = leadMap.get(Number(r.id)) || {};
        const leadCount = Number(leads.lead_count || 0);
        const repliedCount = Number(leads.replied_count || 0);
        const watch = watchMap.get(Number(r.id)) || null;
        return {
          id: r.id,
          account_name: r.account_name,
          avatar_url: r.avatar_url,
          health_status: r.health_status || 'normal',
          watch: watch
            ? {
                enabled: watch.enabled !== false,
                status: watch.status || 'idle',
                interval_minutes: Number(watch.interval_minutes || 10),
                last_check_at: watch.last_check_at,
                error_msg: watch.error_msg,
              }
            : null,
          comment_count: Number(comments.comment_count || 0),
          a_count: Number(comments.a_count || 0),
          b_count: Number(comments.b_count || 0),
          c_count: Number(comments.c_count || 0),
          lead_count: leadCount,
          replied_count: repliedCount,
          reply_rate: leadCount > 0 ? Math.round((repliedCount / leadCount) * 1000) / 10 : 0,
          claims: claimMap.get(Number(r.id)) || [],
        };
      });
    const sum = (key: string) => accounts.reduce((acc: number, x: any) => acc + Number(x[key] || 0), 0);
    return {
      id: a.id,
      name: a.name,
      role: a.role,
      status: a.status,
      device: a.machine_id
        ? {
            machine_id: a.machine_id,
            device_name: a.device_name,
            status: a.device_status,
            last_heartbeat_at: a.last_heartbeat_at,
            online: Boolean(last && now - last < DEVICE_ONLINE_MS),
          }
        : null,
      accounts,
      comment_count: sum('comment_count'),
      a_count: sum('a_count'),
      b_count: sum('b_count'),
      c_count: sum('c_count'),
      lead_count: sum('lead_count'),
      replied_count: sum('replied_count'),
      reply_rate:
        sum('lead_count') > 0 ? Math.round((sum('replied_count') / sum('lead_count')) * 1000) / 10 : 0,
    };
  });

  const sumAgents = (key: string) => agents.reduce((acc, a: any) => acc + Number(a[key] || 0), 0);
  const accounts = agents.flatMap((a: any) => a.accounts);
  const totals = {
    agents: agents.length,
    accounts: accounts.length,
    comments: sumAgents('comment_count'),
    leads: sumAgents('lead_count'),
    a_count: sumAgents('a_count'),
    b_count: sumAgents('b_count'),
    c_count: sumAgents('c_count'),
    replied_count: sumAgents('replied_count'),
    reply_rate:
      sumAgents('lead_count') > 0
        ? Math.round((sumAgents('replied_count') / sumAgents('lead_count')) * 1000) / 10
        : 0,
    active_claims: claimRows.rows.filter((r: any) => ['claimed', 'running'].includes(r.status)).length,
    watch_running: watchRows.rows.filter((r: any) => r.enabled !== false).length,
  };
  return { agents, totals, pool_count: Number(poolRes.rows[0]?.count || 0) };
}

/* ---------------- 运行看板 ---------------- */

/** 所有业务员的设备、账号、任务与今日产出汇总（所有设备看到同一份数据） */
export async function getGrowthOverview(userId: number) {
  const [
    agentRows,
    accountRows,
    taskRows,
    doneRows,
    poolRes,
    commentRows,
    leadRows,
    dmRows,
    exposureTaskRows,
    exposureDoneRows,
  ] = await Promise.all([
      query(
        `SELECT a.id, a.name, a.role, a.status,
                d.id AS device_id, d.machine_id, d.device_name,
                d.dy_limit, d.xhs_limit, d.sph_limit, d.last_heartbeat_at, d.status AS device_status
         FROM growth_agent a
         LEFT JOIN growth_device d ON d.agent_id = a.id AND d.user_id = a.user_id
         WHERE a.user_id = $1
         ORDER BY a.created_at ASC`,
        [userId],
      ),
      query(
        `SELECT growth_agent_id AS agent_id, platform, COUNT(*)::int AS count
         FROM platform_auth
         WHERE user_id = $1::text AND platform_type = 'growth' AND growth_agent_id IS NOT NULL
         GROUP BY growth_agent_id, platform`,
        [String(userId)],
      ),
      query(
        `SELECT agent_id, status, COUNT(*)::int AS count
         FROM growth_comment_task
         WHERE user_id = $1 AND agent_id IS NOT NULL AND status IN ('pending', 'running')
         GROUP BY agent_id, status`,
        [userId],
      ),
      query(
        `SELECT agent_id, COUNT(*)::int AS count
         FROM growth_comment_task
         WHERE user_id = $1 AND agent_id IS NOT NULL AND status = 'done' AND updated_at::date = CURRENT_DATE
         GROUP BY agent_id`,
        [userId],
      ),
      query(
        `SELECT COUNT(*)::int AS count FROM growth_comment_task WHERE user_id = $1 AND status = 'pool'`,
        [userId],
      ),
      query(
        `SELECT pa.growth_agent_id AS agent_id, COUNT(*)::int AS count
         FROM growth_comment c
         JOIN platform_auth pa ON pa.id = c.account_id
         WHERE c.user_id = $1 AND c.created_at::date = CURRENT_DATE
         GROUP BY pa.growth_agent_id`,
        [userId],
      ),
      query(
        `SELECT COALESCE(l.agent_id, pa.growth_agent_id) AS agent_id, COUNT(*)::int AS count
         FROM growth_lead l
         LEFT JOIN platform_auth pa ON pa.id = l.account_id
         WHERE l.user_id = $1 AND l.created_at::date = CURRENT_DATE
         GROUP BY COALESCE(l.agent_id, pa.growth_agent_id)`,
        [userId],
      ),
      query(
        `SELECT agent_id, COUNT(*)::int AS count
         FROM growth_dm_task
         WHERE user_id = $1 AND status = 'sent' AND sent_at::date = CURRENT_DATE AND agent_id IS NOT NULL
         GROUP BY agent_id`,
        [userId],
      ),
      query(
        `SELECT agent_id, status, COUNT(*)::int AS count
         FROM growth_exposure_task
         WHERE user_id = $1 AND agent_id IS NOT NULL AND status IN ('pending', 'running')
         GROUP BY agent_id, status`,
        [userId],
      ),
      query(
        `SELECT t.agent_id, COUNT(*)::int AS count
         FROM growth_exposure_result r
         JOIN growth_exposure_task t ON t.id = r.task_id
         WHERE r.user_id = $1 AND r.status = 'success'
           AND r.created_at::date = CURRENT_DATE AND t.agent_id IS NOT NULL
         GROUP BY t.agent_id`,
        [userId],
      ),
    ]);

  const pickCount = (rows: any[], agentId: number, key = 'count') =>
    Number(rows.find((r: any) => Number(r.agent_id) === Number(agentId))?.[key] || 0);

  const now = Date.now();
  const agents = agentRows.rows.map((a: any) => {
    const last = a.last_heartbeat_at ? new Date(a.last_heartbeat_at).getTime() : 0;
    return {
      id: a.id,
      name: a.name,
      role: a.role,
      status: a.status,
      device: a.device_id
        ? {
            id: a.device_id,
            machine_id: a.machine_id,
            device_name: a.device_name,
            dy_limit: Number(a.dy_limit ?? 3),
            xhs_limit: Number(a.xhs_limit ?? 2),
            sph_limit: Number(a.sph_limit ?? 2),
            status: a.device_status,
            last_heartbeat_at: a.last_heartbeat_at,
            online: Boolean(last && now - last < DEVICE_ONLINE_MS),
          }
        : null,
      dy_count: pickCount(
        accountRows.rows.filter((r: any) => r.platform === 'dy'),
        a.id,
      ),
      xhs_count: pickCount(
        accountRows.rows.filter((r: any) => r.platform === 'xhs'),
        a.id,
      ),
      sph_count: pickCount(
        accountRows.rows.filter((r: any) => r.platform === 'sph'),
        a.id,
      ),
      pending_tasks: pickCount(
        taskRows.rows.filter((r: any) => r.status === 'pending'),
        a.id,
      ),
      running_tasks: pickCount(
        taskRows.rows.filter((r: any) => r.status === 'running'),
        a.id,
      ),
      done_today: pickCount(doneRows.rows, a.id),
      comments_today: pickCount(commentRows.rows, a.id),
      leads_today: pickCount(leadRows.rows, a.id),
      dm_sent_today: pickCount(dmRows.rows, a.id),
      exposure_pending: pickCount(
        exposureTaskRows.rows.filter((r: any) => r.status === 'pending'),
        a.id,
      ),
      exposure_running: pickCount(
        exposureTaskRows.rows.filter((r: any) => r.status === 'running'),
        a.id,
      ),
      exposure_today: pickCount(exposureDoneRows.rows, a.id),
    };
  });

  const sum = (key: string) => agents.reduce((acc, a: any) => acc + Number(a[key] || 0), 0);
  return {
    pool_count: Number(poolRes.rows[0]?.count || 0),
    agents,
    totals: {
      agents: agents.length,
      devices_online: agents.filter((a: any) => a.device?.online).length,
      devices: agents.filter((a: any) => a.device).length,
      dy_accounts: sum('dy_count'),
      xhs_accounts: sum('xhs_count'),
      sph_accounts: sum('sph_count'),
      pending_tasks: sum('pending_tasks') + sum('exposure_pending'),
      running_tasks: sum('running_tasks') + sum('exposure_running'),
      done_today: sum('done_today'),
      comments_today: sum('comments_today'),
      leads_today: sum('leads_today'),
      dm_sent_today: sum('dm_sent_today'),
      exposure_pending: sum('exposure_pending'),
      exposure_running: sum('exposure_running'),
      exposure_today: sum('exposure_today'),
    },
  };
}

/* ---------------- 可控运营：动作配额 / 熔断 / 线索资产 / 激活任务 ---------------- */

/** 补齐当前用户的动作策略默认行（幂等） */
async function ensureGrowthActionPolicies(userId: number): Promise<void> {
  for (const def of GROWTH_ACTION_DEFS) {
    await query(
      `INSERT INTO growth_action_policy
         (user_id, action, enabled, daily_limit, min_interval_sec, max_interval_sec,
          active_start, active_end, failure_threshold, cooldown_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (user_id, action) DO NOTHING`,
      [
        userId,
        def.action,
        def.enabled,
        def.daily_limit,
        def.min_interval_sec,
        def.max_interval_sec,
        def.active_start,
        def.active_end,
        def.failure_threshold,
        def.cooldown_minutes,
      ],
    );
  }
}

export async function listGrowthActionPolicies(userId: number) {
  await ensureGrowthActionPolicies(userId);
  const rows = await query(`SELECT * FROM growth_action_policy WHERE user_id = $1`, [userId]);
  const byAction = new Map(rows.rows.map((r: any) => [String(r.action), r]));
  return GROWTH_ACTION_DEFS.map((def) => ({
    ...def,
    ...(byAction.get(def.action) || {}),
    action: def.action,
    label: def.label,
  }));
}

const ACTION_KEYS = new Set(GROWTH_ACTION_DEFS.map((d) => d.action));

export async function updateGrowthActionPolicy(
  userId: number,
  action: string,
  input: {
    enabled?: boolean;
    daily_limit?: number;
    weekly_limit?: number;
    min_interval_sec?: number;
    max_interval_sec?: number;
    active_start?: string;
    active_end?: string;
    failure_threshold?: number;
    cooldown_minutes?: number;
  },
) {
  if (!ACTION_KEYS.has(action as GrowthActionKey)) return null;
  await ensureGrowthActionPolicies(userId);
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.enabled !== undefined) push('enabled', Boolean(input.enabled));
  if (input.daily_limit !== undefined) {
    push('daily_limit', Math.max(0, Math.min(1000, Number(input.daily_limit) || 0)));
  }
  if (input.weekly_limit !== undefined) {
    push('weekly_limit', Math.max(0, Math.min(7000, Number(input.weekly_limit) || 0)));
  }
  if (input.min_interval_sec !== undefined) {
    push('min_interval_sec', Math.max(0, Math.min(3600, Number(input.min_interval_sec) || 0)));
  }
  if (input.max_interval_sec !== undefined) {
    push('max_interval_sec', Math.max(0, Math.min(3600, Number(input.max_interval_sec) || 0)));
  }
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (input.active_start !== undefined && timePattern.test(input.active_start)) {
    push('active_start', input.active_start);
  }
  if (input.active_end !== undefined && timePattern.test(input.active_end)) {
    push('active_end', input.active_end);
  }
  if (input.failure_threshold !== undefined) {
    push('failure_threshold', Math.max(1, Math.min(20, Number(input.failure_threshold) || 3)));
  }
  if (input.cooldown_minutes !== undefined) {
    push('cooldown_minutes', Math.max(1, Math.min(1440, Number(input.cooldown_minutes) || 60)));
  }
  params.push(userId, action);
  const result = await query(
    `UPDATE growth_action_policy SET ${sets.join(', ')}
     WHERE user_id = $${params.length - 1} AND action = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

export async function getGrowthActionControl(userId: number) {
  const policies = await listGrowthActionPolicies(userId);
  const [usageRes, guardRes, humanRes, activationRes] = await Promise.all([
    query(
      `SELECT u.action, u.account_id, u.count, pa.account_name, pa.platform,
              pa.growth_agent_id, ga.name AS agent_name
       FROM growth_action_usage u
       JOIN platform_auth pa ON pa.id = u.account_id
       LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
       WHERE u.user_id = $1 AND u.usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
       ORDER BY u.action, u.count DESC`,
      [userId],
    ),
    query(
      `SELECT g.account_id, g.consecutive_failures, g.paused_until, g.pause_reason,
              g.last_error, g.last_failure_at, pa.account_name, pa.health_status,
              (g.paused_until IS NOT NULL AND g.paused_until > NOW()) AS paused
       FROM growth_account_guard g
       JOIN platform_auth pa ON pa.id = g.account_id
       WHERE g.user_id = $1
         AND (g.consecutive_failures > 0 OR g.paused_until IS NOT NULL)
       ORDER BY g.updated_at DESC`,
      [userId],
    ),
    query(
      `SELECT COUNT(*)::int AS count FROM growth_lead
       WHERE user_id = $1 AND stage = 'human'`,
      [userId],
    ),
    query(
      `SELECT COUNT(*)::int AS count FROM growth_activation_task
       WHERE user_id = $1 AND status = 'running'`,
      [userId],
    ),
  ]);

  const usageTotals: Record<string, number> = {};
  for (const row of usageRes.rows) {
    usageTotals[row.action] = (usageTotals[row.action] || 0) + Number(row.count || 0);
  }

  return {
    policies,
    usage: usageRes.rows,
    usage_totals: usageTotals,
    guards: guardRes.rows,
    paused_accounts: guardRes.rows.filter((r: any) => r.paused).length,
    human_leads: Number(humanRes.rows[0]?.count || 0),
    activation_running: Number(activationRes.rows[0]?.count || 0),
  };
}

/** 账号级熔断：成功后重置连续失败；失败按阈值/风控信号暂停，需人工恢复 */
export async function reportGrowthAccountGuard(
  userId: number,
  accountId: number,
  action: string,
  success: boolean,
  errorMsg = '',
) {
  if (!accountId) return null;
  const policyRes = await query(
    `SELECT failure_threshold, cooldown_minutes FROM growth_action_policy
     WHERE user_id = $1 AND action = $2`,
    [userId, action],
  );
  const threshold = Number(policyRes.rows[0]?.failure_threshold ?? 3);
  const cooldown = Number(policyRes.rows[0]?.cooldown_minutes ?? 60);
  if (success) {
    const result = await query(
      `INSERT INTO growth_account_guard (account_id, user_id, consecutive_failures, updated_at)
       VALUES ($1, $2, 0, NOW())
       ON CONFLICT (account_id) DO UPDATE
       SET consecutive_failures = 0, last_error = NULL, updated_at = NOW()
       RETURNING *`,
      [accountId, userId],
    );
    return result.rows[0] || null;
  }
  const risk = RISK_PATTERN.test(errorMsg);
  const result = await query(
    `INSERT INTO growth_account_guard
       (account_id, user_id, consecutive_failures, paused_until, pause_reason, last_error, last_failure_at, updated_at)
     VALUES
       ($1, $2, 1,
        CASE WHEN $3 THEN NOW() + ($4 || ' minutes')::interval ELSE NULL END,
        CASE WHEN $3 THEN $5 ELSE NULL END,
        $5, NOW(), NOW())
     ON CONFLICT (account_id) DO UPDATE SET
       consecutive_failures = growth_account_guard.consecutive_failures + 1,
       paused_until = CASE
         WHEN $3 OR growth_account_guard.consecutive_failures + 1 >= $6
         THEN NOW() + ($4 || ' minutes')::interval
         ELSE growth_account_guard.paused_until
       END,
       pause_reason = CASE
         WHEN $3 OR growth_account_guard.consecutive_failures + 1 >= $6 THEN $5
         ELSE growth_account_guard.pause_reason
       END,
       last_error = $5,
       last_failure_at = NOW(),
       updated_at = NOW()
     RETURNING *`,
    [accountId, userId, risk, cooldown, String(errorMsg || '执行失败').slice(0, 500), threshold],
  );
  return result.rows[0] || null;
}

export async function resumeGrowthAccountGuard(userId: number, accountId: number) {
  const owns = await query(
    `SELECT id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  if (!owns.rows[0]) return null;
  const result = await query(
    `INSERT INTO growth_account_guard (account_id, user_id, consecutive_failures, updated_at)
     VALUES ($1, $2, 0, NOW())
     ON CONFLICT (account_id) DO UPDATE
     SET consecutive_failures = 0, paused_until = NULL, pause_reason = NULL,
         last_error = NULL, updated_at = NOW()
     RETURNING *`,
    [accountId, userId],
  );
  // 风控熔断时账号会被置为 limited、值守被关闭，恢复时一并复位
  await query(
    `UPDATE platform_auth SET health_status = 'normal', updated_at = NOW()
     WHERE id = $1 AND user_id = $2::text AND health_status = 'limited'`,
    [accountId, String(userId)],
  );
  await query(
    `UPDATE growth_watch_state
     SET enabled = true, status = 'idle', error_msg = NULL, updated_at = NOW()
     WHERE account_id = $1 AND user_id = $2`,
    [accountId, userId],
  );
  return result.rows[0] || null;
}

/** 当前动作日限额（用于入队前的前置限制） */
async function getActionDailyLimit(userId: number, action: GrowthActionKey) {
  const res = await query(
    `SELECT daily_limit FROM growth_action_policy WHERE user_id = $1 AND action = $2`,
    [userId, action],
  );
  const fallback = GROWTH_ACTION_DEFS.find((d) => d.action === action)?.daily_limit ?? DM_DAILY_CAP;
  return Math.max(1, Number(res.rows[0]?.daily_limit ?? fallback));
}

async function bumpActionUsage(
  client: any,
  userId: number,
  accountId: number,
  action: GrowthActionKey,
) {
  await client.query(
    `INSERT INTO growth_action_usage (user_id, account_id, action, usage_date, count)
     VALUES ($1, $2, $3, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date, 1)
     ON CONFLICT (user_id, account_id, action, usage_date)
     DO UPDATE SET count = growth_action_usage.count + 1, updated_at = NOW()`,
    [userId, accountId, action],
  );
}

/* ---------------- 线索资产：标签 / 来源 / 激活任务 ---------------- */

function normalizeLeadTags(input: any): string[] {
  if (!Array.isArray(input)) return [];
  const tags = input
    .map((t) => String(t || '').trim().slice(0, 20))
    .filter(Boolean);
  return Array.from(new Set(tags)).slice(0, 20);
}

export async function listGrowthLeadTags(userId: number) {
  const result = await query(
    `SELECT DISTINCT jsonb_array_elements_text(tags) AS tag
     FROM growth_lead
     WHERE user_id = $1 AND jsonb_array_length(tags) > 0
     ORDER BY tag ASC`,
    [userId],
  );
  return result.rows.map((r: any) => r.tag).filter(Boolean);
}

interface ActivationFilterInput {
  account_id: number;
  stages?: string[];
  tags?: string[];
  inactive_days?: number;
}

function buildActivationFilter(userId: number, input: ActivationFilterInput) {
  const stages = Array.isArray(input.stages) && input.stages.length
    ? input.stages.filter((s) => ['new', 'chatting', 'human', 'converted', 'invalid'].includes(s))
    : ['new', 'chatting', 'human'];
  const tags = normalizeLeadTags(input.tags);
  const days = Math.max(0, Math.min(365, Number(input.inactive_days) || 30));
  const params: any[] = [userId, input.account_id];
  const where = [
    'l.user_id = $1',
    'l.account_id = $2',
    "l.profile_url IS NOT NULL",
    "l.profile_url <> ''",
  ];
  params.push(stages);
  where.push(`l.stage = ANY($${params.length}::text[])`);
  if (tags.length > 0) {
    params.push(tags);
    where.push(`l.tags ?| $${params.length}::text[]`);
  }
  params.push(days);
  where.push(`COALESCE(l.last_message_at, l.created_at) < NOW() - ($${params.length} || ' days')::interval`);
  where.push(`NOT EXISTS (
    SELECT 1 FROM growth_dm_task d
    WHERE d.user_id = l.user_id AND d.lead_id = l.id
      AND d.status IN ('pending_approval', 'approved', 'sending')
  )`);
  // 激活私信 30 天内不重复触达同一线索，避免多次运行造成骚扰
  where.push(`NOT EXISTS (
    SELECT 1 FROM growth_dm_task d
    WHERE d.user_id = l.user_id AND d.lead_id = l.id
      AND d.source = 'activate' AND d.status = 'sent'
      AND d.sent_at > NOW() - INTERVAL '30 days'
  )`);
  return { where, params, stages, tags, days };
}

export async function previewGrowthActivation(userId: number, input: ActivationFilterInput) {
  const { where, params } = buildActivationFilter(userId, input);
  const countRes = await query(
    `SELECT COUNT(*)::int AS count FROM growth_lead l WHERE ${where.join(' AND ')}`,
    params,
  );
  const sampleRes = await query(
    `SELECT l.id, l.user_name, l.stage, l.intent_level, l.last_message, l.last_message_at, l.tags
     FROM growth_lead l
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(l.last_message_at, l.created_at) ASC
     LIMIT 20`,
    params,
  );
  return { count: Number(countRes.rows[0]?.count || 0), sample: sampleRes.rows };
}

export async function createGrowthActivationTask(
  userId: number,
  input: ActivationFilterInput & { name: string; content_template: string },
) {
  const name = String(input.name || '').trim().slice(0, 128);
  const template = String(input.content_template || '').trim();
  if (!name) return { error: '请填写激活任务名称' as const };
  if (!template) return { error: '请填写激活话术模板' as const };
  const accountRes = await query(
    `SELECT id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [input.account_id, String(userId)],
  );
  if (!accountRes.rows[0]) return { error: '账号不存在或不属于获客模块' as const };
  const { where, params, stages, tags, days } = buildActivationFilter(userId, input);
  const countRes = await query(
    `SELECT COUNT(*)::int AS count FROM growth_lead l WHERE ${where.join(' AND ')}`,
    params,
  );
  const total = Number(countRes.rows[0]?.count || 0);
  const filter = { stages, tags, inactive_days: days };
  const result = await query(
    `INSERT INTO growth_activation_task
       (user_id, name, account_id, agent_id, filter, content_template, status, total)
     VALUES ($1,$2,$3,$4,$5,$6,'draft',$7)
     RETURNING *`,
    [
      userId,
      name,
      input.account_id,
      accountRes.rows[0].growth_agent_id || null,
      JSON.stringify(filter),
      template,
      total,
    ],
  );
  return { task: result.rows[0] };
}

function renderActivationContent(template: string, lead: any) {
  return String(template || '')
    .replace(/\{\{name\}\}/g, lead.user_name || '你好')
    .replace(/\{\{keyword\}\}/g, lead.source_keyword || '')
    .replace(/\{\{last_message\}\}/g, lead.last_message || '')
    .slice(0, 2000);
}

export async function runGrowthActivationTask(userId: number, taskId: number) {
  const taskRes = await query(
    `SELECT t.*, pa.platform
     FROM growth_activation_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     WHERE t.id = $1 AND t.user_id = $2`,
    [taskId, userId],
  );
  const task = taskRes.rows[0];
  if (!task) return { error: '激活任务不存在' as const };
  if (task.status === 'running') return { error: '激活任务正在执行中' as const };
  if (!task.account_id) return { error: '激活任务缺少执行账号' as const };
  const filter = typeof task.filter === 'string' ? JSON.parse(task.filter || '{}') : task.filter || {};
  const { where, params } = buildActivationFilter(userId, {
    account_id: Number(task.account_id),
    stages: filter.stages,
    tags: filter.tags,
    inactive_days: filter.inactive_days,
  });
  const leadsRes = await query(
    `SELECT l.* FROM growth_lead l
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(l.last_message_at, l.created_at) ASC
     LIMIT 500`,
    params,
  );
  let created = 0;
  for (const lead of leadsRes.rows) {
    const testModeOn = (await getGrowthTestMode(userId)).test_mode;
  const content = renderActivationContent(task.content_template, lead);
    if (!content) continue;
    await query(
      `INSERT INTO growth_dm_task
         (user_id, lead_id, lead_name, lead_profile_url, platform, account_id, content,
          status, source, agent_id, activation_task_id, is_test)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending_approval','activate',$8,$9,$10)`,
      [
        userId,
        lead.id,
        lead.user_name || '抖音用户',
        lead.profile_url,
        task.platform || 'dy',
        task.account_id,
        content,
        lead.agent_id || task.agent_id || null,
        task.id,
        testModeOn,
      ],
    );
    created += 1;
  }
  const updated = await query(
    `UPDATE growth_activation_task
     SET status = $3, total = $4, updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId, created > 0 ? 'running' : 'done', created],
  );
  return { task: updated.rows[0], created };
}

export async function listGrowthActivationTasks(userId: number) {
  const result = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name,
            COUNT(d.id)::int AS dm_total,
            COUNT(d.id) FILTER (WHERE d.status = 'pending_approval')::int AS pending,
            COUNT(d.id) FILTER (WHERE d.status = 'approved')::int AS approved,
            COUNT(d.id) FILTER (WHERE d.status = 'sent')::int AS sent,
            COUNT(d.id) FILTER (WHERE d.status = 'failed')::int AS failed,
            COUNT(DISTINCT d.lead_id) FILTER (
              WHERE d.status = 'sent' AND l.last_inbound_at IS NOT NULL AND l.last_inbound_at > d.sent_at
            )::int AS replied,
            COUNT(DISTINCT d.lead_id) FILTER (WHERE l.stage = 'converted')::int AS converted
     FROM growth_activation_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
     LEFT JOIN growth_dm_task d ON d.activation_task_id = t.id
     LEFT JOIN growth_lead l ON l.id = d.lead_id
     WHERE t.user_id = $1
     GROUP BY t.id, pa.account_name, ga.name
     ORDER BY t.created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function getGrowthActivationTaskDetail(userId: number, taskId: number) {
  const taskRes = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name,
            (SELECT COUNT(DISTINCT d.lead_id)::int
             FROM growth_dm_task d
             JOIN growth_lead l ON l.id = d.lead_id
             WHERE d.activation_task_id = t.id AND d.status = 'sent'
               AND l.last_inbound_at IS NOT NULL AND l.last_inbound_at > d.sent_at) AS replied,
            (SELECT COUNT(DISTINCT d.lead_id)::int
             FROM growth_dm_task d
             JOIN growth_lead l ON l.id = d.lead_id
             WHERE d.activation_task_id = t.id AND l.stage = 'converted') AS converted
     FROM growth_activation_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
     WHERE t.id = $1 AND t.user_id = $2`,
    [taskId, userId],
  );
  if (!taskRes.rows[0]) return null;
  const dms = await query(
    `SELECT id, lead_id, lead_name, content, status, source, error_msg, sent_at, created_at
     FROM growth_dm_task
     WHERE user_id = $1 AND activation_task_id = $2
     ORDER BY created_at ASC
     LIMIT 500`,
    [userId, taskId],
  );
  return { task: taskRes.rows[0], dm_tasks: dms.rows };
}

export async function approveGrowthActivationDms(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_dm_task
     SET status = 'approved', updated_at = NOW()
     WHERE user_id = $1 AND activation_task_id = $2 AND status = 'pending_approval'
     RETURNING id`,
    [userId, taskId],
  );
  return { approved: result.rowCount || 0 };
}

export async function pauseGrowthActivationTask(userId: number, taskId: number) {
  const task = await query(
    `UPDATE growth_activation_task
     SET status = 'paused', updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId],
  );
  if (!task.rows[0]) return null;
  await query(
    `UPDATE growth_dm_task
     SET status = 'cancelled', updated_at = NOW()
     WHERE user_id = $1 AND activation_task_id = $2
       AND status IN ('pending_approval', 'approved')`,
    [userId, taskId],
  );
  return task.rows[0];
}

/** 激活任务下所有私信都结束时，把执行中任务标记为已完成 */
async function refreshActivationTaskStatus(userId: number, activationTaskId: number) {
  if (!activationTaskId) return;
  const remain = await query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND activation_task_id = $2
       AND status IN ('pending_approval', 'approved', 'sending')
     LIMIT 1`,
    [userId, activationTaskId],
  );
  if (!remain.rows[0]) {
    await query(
      `UPDATE growth_activation_task SET status = 'done', updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status = 'running'`,
      [activationTaskId, userId],
    );
  }
}

export async function dequeueCommentTask(userId: number, machineId: string) {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  const testCfg = await getGrowthTestMode(userId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 回收超时领取（Worker 崩溃/断网）
    await client.query(
      `UPDATE growth_comment_claim
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'running' AND COALESCE(last_run_at, claimed_at) < NOW() - INTERVAL '20 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        // 设备未绑定业务员：不领取任何任务
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT t.*, c.id AS claim_id, c.account_id AS claim_account_id, c.agent_id AS claim_agent_id,
              c.claimed_at AS claim_claimed_at, c.override_config AS claim_override_config, pa.platform
       FROM growth_comment_claim c
       JOIN growth_comment_task t ON t.id = c.task_id
       JOIN platform_auth pa ON pa.id = c.account_id
       LEFT JOIN growth_action_policy p ON p.user_id = c.user_id AND p.action = 'comment_collect'
       LEFT JOIN growth_action_usage u ON u.user_id = c.user_id AND u.account_id = c.account_id
         AND u.action = 'comment_collect' AND u.usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
       LEFT JOIN growth_account_guard g ON g.account_id = c.account_id
       WHERE c.status = 'claimed' AND c.user_id = $1
         AND pa.platform_type = 'growth'
         AND COALESCE(pa.health_status, 'normal') = 'normal'
         AND COALESCE(p.enabled, TRUE)
         AND (
           p.active_start IS NULL OR p.active_end IS NULL OR
           CASE WHEN p.active_start <= p.active_end
             THEN (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time BETWEEN p.active_start::time AND p.active_end::time
             ELSE ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= p.active_start::time OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time <= p.active_end::time)
           END
         )
         AND COALESCE(u.count, 0) < COALESCE(p.daily_limit, 20)
         AND (
           COALESCE(p.min_interval_sec, 0) = 0 OR c.last_run_at IS NULL OR
           c.last_run_at < NOW() - (COALESCE(p.min_interval_sec, 0) || ' seconds')::interval
         )
         AND (g.paused_until IS NULL OR g.paused_until <= NOW())
         AND ($2 = '' OR (
           pa.run_device_id = $2
           AND pa.growth_agent_id = $3
           AND c.agent_id = $3
         ))
         AND ($2 = '' OR pa.lease_device_id IS NULL OR pa.lease_device_id = $2 OR pa.lease_expires_at < NOW())
       ORDER BY c.claimed_at ASC
       LIMIT 1
       FOR UPDATE OF c SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      cand.claim_account_id &&
      !(await claimAccountForDevice(client, userId, Number(cand.claim_account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_comment_claim
       SET status = 'running', last_run_at = NOW(), updated_at = NOW(), error_msg = NULL
       WHERE id = $1
       RETURNING *`,
      [cand.claim_id],
    );
    await bumpActionUsage(client, userId, Number(cand.claim_account_id), 'comment_collect');
    const accountInfo = await client.query(
      `SELECT pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.claim_account_id],
    );
    await client.query('COMMIT');
    const row: any = {
      ...cand,
      ...(accountInfo.rows[0] || {}),
      id: Number(cand.id),
      claim_id: Number(cand.claim_id),
      account_id: Number(cand.claim_account_id),
      agent_id: Number(cand.claim_agent_id),
    };
    delete row.claim_account_id;
    delete row.claim_agent_id;
    delete row.claim_claimed_at;
    if (!picked.rows[0]) return null;
    let proxy = null;
    if (row.proxy_endpoint) {
      let password = row.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
    }
    delete row.proxy_password;
    // 领取时指定的覆盖筛选参数（意向级别 / 评论新鲜度 / 抓取样本上限）优先于模板默认
    const claimOv = row.claim_override_config && typeof row.claim_override_config === 'object' ? row.claim_override_config : {};
    delete row.claim_override_config;
    const baseFilters = row.filters && typeof row.filters === 'object' ? row.filters : {};
    row.filters = { ...baseFilters, ...(claimOv.filters || {}) };
    if (Number(claimOv.max_comments) > 0) {
      row.max_comments = Math.max(1, Math.min(2000, Number(claimOv.max_comments)));
    }
    return {
      ...row,
      account_proxy: proxy,
      rhythm_min_sec: Number(cand.rhythm_min_sec) || 0,
      rhythm_max_sec: Number(cand.rhythm_max_sec) || 0,
      ...(testCfg.test_mode
        ? {
            is_test_runtime: true,
            max_comments: Math.min(
              Math.max(1, Number(row.max_comments) || testCfg.test_max_comments),
              testCfg.test_max_comments,
            ),
            video_limit: Math.min(Math.max(1, Number(row.video_limit) || 3), 3),
            comments_per_video: Math.min(Math.max(5, Number(row.comments_per_video) || 20), 20),
            require_confirm: true,
          }
        : {}),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 采集即私信：命中 A/B 级且任务开启 auto_dm 时，直接生成 approved 私信任务。
 * 去重维度：同一评论、同一用户主页（避免同一人在多条视频下被重复打扰）。
 */
async function maybeAutoQueueDm(
  client: any,
  userId: number,
  task: any,
  comment: any,
  scored: GrowthCommentScore,
  agentIntro: string,
  customOpening?: string,
  minLevel: 'A' | 'B' = 'A',
): Promise<void> {
  if (task.auto_dm === false) return;
  if (!task.account_id) return;
  // 配额保护：默认只自动私信 A 级最高意向，B 级不抢稀缺私信名额（可由用户设置 minLevel='B' 放开）
  if (comment.intent_level !== 'A' && !(minLevel === 'B' && comment.intent_level === 'B')) return;
  if (!comment.author_profile_url) return;
  if (comment.status && comment.status !== 'new') return;

  // 同评论去重：测试与正式任务隔离（测试草稿不阻塞正式触达）
  const existedSameComment = await client.query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND comment_id = $2
       AND status IN ('pending_approval','approved','sending','sent')
       AND COALESCE(is_test, FALSE) = $3
     LIMIT 1`,
    [userId, comment.id, Boolean(task.is_test)],
  );
  if (existedSameComment.rows[0]) return;

  // 同人防骚扰去重：只看「已批准待发 / 发送中 / 近 7 天已发送」，不再因一条未批准草稿永久锁死客户
  const existedSameUser = await client.query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND lead_profile_url = $2
       AND (status IN ('approved', 'sending') OR (status = 'sent' AND sent_at > NOW() - INTERVAL '7 days'))
       AND COALESCE(is_test, FALSE) = $3
     LIMIT 1`,
    [userId, comment.author_profile_url, Boolean(task.is_test)],
  );
  if (existedSameUser.rows[0]) return;

  // 待发 + 待确认 + 今日已发 合计不超过日上限，避免一次采集堆积上百条
  const cap = await client.query(
    `SELECT COUNT(*)::int AS pending FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2
       AND (status IN ('pending_approval', 'approved', 'sending')
            OR (status = 'sent' AND sent_at::date = CURRENT_DATE))`,
    [userId, task.account_id],
  );
  const policyRes = await client.query(
    `SELECT daily_limit FROM growth_action_policy WHERE user_id = $1 AND action = 'dm_send'`,
    [userId],
  );
  const dailyLimit = Math.max(1, Number(policyRes.rows[0]?.daily_limit ?? DM_DAILY_CAP));
  if ((cap.rows[0]?.pending || 0) >= dailyLimit) return;

  // 话术：优先 AI 个性化开场白；否则用「呼应评论 + 精简亮点」自然模板（不整段塞入业务员长 intro）
  const content = String(customOpening || '').trim() || buildFallbackOpening(comment.content || '', scored.opening, agentIntro);
  // 首条主动私信合规护栏：含手机号/微信引导/外链时强制落待审批，防止自动发出伤号
  const compliance = checkFirstDmCompliance(content);
  const isTest = Boolean(task.is_test);
  const nextStatus = isTest || compliance.risky || task.require_confirm === true ? 'pending_approval' : 'approved';
  const errorMsg = compliance.risky
    ? `首条私信含${compliance.reasons.join('、')}，已自动拦截发送；请在私信队列修改文案后批准`
    : null;
  await client.query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_name, lead_profile_url, platform, account_id, content, status, source, agent_id, is_test, error_msg)
     VALUES ($1,$2,$3,$4,'dy',$5,$6,$7,'auto',$8,$9,$10)`,
    [userId, comment.id, comment.author_name || '抖音用户', comment.author_profile_url, task.account_id, content, nextStatus, task.agent_id || null, isTest, errorMsg],
  );
  await client.query(
    `UPDATE growth_comment SET status = 'queued' WHERE id = $1 AND user_id = $2`,
    [comment.id, userId],
  );
}

/** Worker 回写采集结果 + 评论入库（含规则评分、去重） */
export async function completeCommentTask(
  userId: number,
  taskId: number,
  payload: { status: 'done' | 'failed'; error_msg?: string; comments?: GrowthCommentInput[] },
  claimId?: number,
) {
  const client = await pool.connect();
  let inserted = 0;
  let updated = 0;
  const touchedCommentIds: number[] = [];
  let aiIntentEnabled = false;
  try {
    await client.query('BEGIN');
    const taskRow = await client.query(
      `SELECT * FROM growth_comment_task WHERE id = $1 AND user_id = $2`,
      [taskId, userId],
    );
    if (!taskRow.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    const task = taskRow.rows[0];
    const testRes = await client.query(
      `SELECT * FROM growth_user_setting WHERE user_id = $1`,
      [userId],
    );
    aiIntentEnabled = Boolean(testRes.rows[0]?.ai_intent_enabled);
    const runIsTest = Boolean(task.is_test) || Boolean(testRes.rows[0]?.test_mode);
    task.is_test = runIsTest;
    const settingRow = testRes.rows[0] || {};
    const autoMinLevel: 'A' | 'B' = settingRow.auto_dm_min_level === 'B' ? 'B' : 'A';
    const intentCustom: IntentCustomExamples = {
      customHigh: Array.isArray(settingRow.custom_high_examples) ? settingRow.custom_high_examples : [],
      customNegative: Array.isArray(settingRow.custom_negative_examples) ? settingRow.custom_negative_examples : [],
    };

    // v3.0 领取制：优先按 claim_id 定位执行记录；兼容旧协议时取最近 running 的领取
    let claim: any = null;
    if (claimId) {
      const claimRes = await client.query(
        `SELECT * FROM growth_comment_claim WHERE id = $1 AND task_id = $2 AND user_id = $3 FOR UPDATE`,
        [claimId, taskId, userId],
      );
      claim = claimRes.rows[0] || null;
    }
    if (!claim) {
      const claimRes = await client.query(
        `SELECT * FROM growth_comment_claim
         WHERE task_id = $1 AND user_id = $2 AND status = 'running'
         ORDER BY last_run_at DESC NULLS LAST, id DESC LIMIT 1 FOR UPDATE`,
        [taskId, userId],
      );
      claim = claimRes.rows[0] || null;
    }
    if (claim) {
      // 用实际领取账号覆盖模板上的空账号，保证评论归属、自动私信、业务员介绍正确
      task.account_id = claim.account_id;
      task.agent_id = claim.agent_id;
    }
    if (!task.account_id) {
      // 兜底：历史池任务回写未命中 running 领取时，取该任务最近一次有效领取账号，避免评论 account_id 落 NULL
      const lastClaimRes = await client.query(
        `SELECT account_id, agent_id FROM growth_comment_claim
         WHERE task_id = $1 AND user_id = $2 AND status <> 'cancelled'
         ORDER BY last_run_at DESC NULLS LAST, id DESC LIMIT 1`,
        [taskId, userId],
      );
      if (lastClaimRes.rows[0]?.account_id) {
        task.account_id = lastClaimRes.rows[0].account_id;
        task.agent_id = task.agent_id || lastClaimRes.rows[0].agent_id;
      }
    }

    // 账号归属业务员时，开场白优先围绕业务员绑定的「业务卡片」展开，叠加业务员人设介绍
    let agentIntro = '';
    if (task.auto_dm !== false && task.account_id) {
      const agentRow = await client.query(
        `SELECT ga.intro, bc.pitch AS bc_pitch, bc.selling_points AS bc_sp
         FROM growth_agent ga
         JOIN platform_auth pa ON pa.growth_agent_id = ga.id
         LEFT JOIN growth_business_card bc ON bc.id = ga.business_card_id
         WHERE pa.id = $1`,
        [task.account_id],
      );
      const pitchLead = String(agentRow.rows[0]?.bc_pitch || agentRow.rows[0]?.bc_sp || '').trim();
      agentIntro = pitchLead
        ? `${pitchLead}。${agentRow.rows[0]?.intro || ''}`
        : agentRow.rows[0]?.intro || '';
    }

    if (payload.status === 'done' && Array.isArray(payload.comments)) {
      const filters = typeof task.filters === 'string' ? JSON.parse(task.filters || '{}') : task.filters || {};
      const minLike = Math.max(0, Number(filters.min_like) || 0);
      const minScore = Math.max(0, Math.min(100, Number(filters.min_score) || 0));
      const includeWords: string[] = Array.isArray(filters.include_words)
        ? filters.include_words.map((w: any) => String(w).trim()).filter(Boolean)
        : [];
      const excludeWords: string[] = Array.isArray(filters.exclude_words)
        ? filters.exclude_words.map((w: any) => String(w).trim()).filter(Boolean)
        : [];
      const allowLevels = normalizeIntentLevels(filters.intent_levels);
      const commentDays = Math.max(0, Math.min(365, Number(filters.comment_days) || 0));
      const freshnessCutoff = commentFreshnessCutoff(commentDays);
      const blacklist = await loadBlacklistSet(userId);
      for (const item of payload.comments) {
        const content = String(item.content || '').trim();
        if (!content) continue;
        if (Number(item.like_count) < minLike) continue;
        if (excludeWords.some((w) => content.includes(w))) continue;
        if (includeWords.length > 0 && !includeWords.some((w) => content.includes(w))) continue;
        if (blacklist.hit({ profileUrl: item.author_profile_url, name: item.author_name, text: content })) continue;
        const key = makeCommentKey(item);
        const scored = scoreGrowthComment(content, {
          industry: task.scope_industry,
          region: task.scope_region,
          needs: task.needs,
          ipRegion: item.region,
          extraContext: String(item.video_title || ''),
        }, intentCustom);
        if (scored.score < minScore) continue;
        // 线索入库筛选 1：意向级别门槛（任务/领取配置的 intent_levels 决定哪些线索有资格进线索库）
        if (allowLevels && !allowLevels.includes(scored.level)) continue;
        // 线索入库筛选 2：评论发布日期新鲜度（只把近 N 天发布的评论用户作为有效新线索，老评论不凑数）
        const parsedCDate = parseCommentDateText(item.comment_time || '');
        if (freshnessCutoff && item.comment_time && parsedCDate && parsedCDate < freshnessCutoff) continue;
        const commentDateVal = parsedCDate || commentFreshnessCutoff(0) || fmtYmd(bjNowParts().y, bjNowParts().m, bjNowParts().d);
        const contact = extractContactInfo(content);
        const result = await client.query(
          `INSERT INTO growth_comment
             (user_id, task_id, account_id, platform, video_url, video_title, source_keyword, comment_key,
              author_name, author_avatar, author_profile_url, content, like_count, reply_count,
              region, comment_time, comment_date, intent_score, intent_level, matched_keywords, demand_summary,
              contact_phone, contact_wechat, is_test)
           VALUES ($1,$2,$3,'dy',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::date,$17,$18,$19,$20,$21,$22,$23)
           ON CONFLICT (user_id, platform, comment_key)
           DO UPDATE SET
             task_id = EXCLUDED.task_id,
             account_id = COALESCE(growth_comment.account_id, EXCLUDED.account_id),
             author_name = CASE WHEN EXCLUDED.author_name <> '抖音用户' THEN EXCLUDED.author_name ELSE growth_comment.author_name END,
             video_url = EXCLUDED.video_url,
             video_title = EXCLUDED.video_title,
             source_keyword = EXCLUDED.source_keyword,
             like_count = EXCLUDED.like_count,
             reply_count = EXCLUDED.reply_count,
             content = EXCLUDED.content,
             comment_time = EXCLUDED.comment_time,
             comment_date = COALESCE(EXCLUDED.comment_date, growth_comment.comment_date),
             intent_score = EXCLUDED.intent_score,
             intent_level = EXCLUDED.intent_level,
             matched_keywords = EXCLUDED.matched_keywords,
             demand_summary = EXCLUDED.demand_summary,
             contact_phone = COALESCE(EXCLUDED.contact_phone, growth_comment.contact_phone),
             contact_wechat = COALESCE(EXCLUDED.contact_wechat, growth_comment.contact_wechat)
           RETURNING id, (xmax = 0) AS inserted, content, intent_level, author_name, author_profile_url, status`,
          [
            userId,
            taskId,
            task.account_id || null,
            item.video_url || task.target_url || null,
            item.video_title || '',
            item.source_keyword || '',
            key,
            item.author_name || '抖音用户',
            item.author_avatar || '',
            item.author_profile_url || '',
            content,
            Number(item.like_count) || 0,
            Number(item.reply_count) || 0,
            item.region || '',
            item.comment_time || '',
            commentDateVal,
            scored.score,
            scored.level,
            JSON.stringify(scored.matched),
            scored.summary,
            contact.phone || null,
            contact.wechat || null,
            runIsTest,
          ],
        );
        const row = result.rows[0];
        if (!row) continue;
        if (row.inserted) inserted += 1;
        else updated += 1;

        // 留资回填：同一用户主页的线索补手机号 / 微信号
        if ((contact.phone || contact.wechat) && item.author_profile_url) {
          await client.query(
            `UPDATE growth_lead
             SET contact_phone = COALESCE($3, contact_phone),
                 contact_wechat = COALESCE($4, contact_wechat),
                 updated_at = NOW()
             WHERE user_id = $1 AND profile_url = $2`,
            [userId, item.author_profile_url, contact.phone || null, contact.wechat || null],
          );
        }

        // 仅新入库的线索进入 AI 精判队列，避免指定账号每日巡检回写已存在评论时反复精判浪费模型额度
        if (row.inserted) touchedCommentIds.push(Number(row.id));
        // 配额优先策略：开启 AI 精判时先不入队，等 AI 精判出 A 级后再统一分配配额（杜绝规则虚高分抢占位置）；
        // 未开启 AI 时直接按本地行业语义评分入队（默认仅 A 级最高意向，B 级留作人工备选）。
        if (!aiIntentEnabled) {
          await maybeAutoQueueDm(client, userId, task, row, scored, agentIntro, undefined, autoMinLevel);
        }
      }
    }

    if (claim) {
      await client.query(
        `UPDATE growth_comment_claim
         SET status = $2, error_msg = $3,
             run_count = run_count + 1,
             last_run_at = NOW(),
             updated_at = NOW(),
             comment_count = (SELECT COUNT(*)::int FROM growth_comment c WHERE c.task_id = $4 AND c.account_id = $5),
             lead_count = (
               SELECT COUNT(DISTINCT l.id)::int FROM growth_lead l
               JOIN growth_comment c ON c.id = l.comment_id
               WHERE c.task_id = $4 AND c.account_id = $5
             )
         WHERE id = $1`,
        [claim.id, payload.status === 'done' ? 'done' : 'failed', payload.error_msg || null, taskId, claim.account_id],
      );
    } else {
      await client.query(
        `UPDATE growth_comment_task
         SET status = $3, error_msg = $4, updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [taskId, userId, payload.status, payload.error_msg || null],
      );
    }
    await client.query('COMMIT');
    await reportGrowthAccountGuard(
      userId,
      Number(task.account_id) || 0,
      'comment_collect',
      payload.status === 'done',
      payload.error_msg || '',
    ).catch(() => {});
    // 事务外异步触发 AI 语义精判（绝不放在 DB 事务内等待 LLM，避免长事务锁表）
    if (aiIntentEnabled && payload.status === 'done' && touchedCommentIds.length > 0) {
      setImmediate(() => {
        try {
          enqueueGrowthAiRefinement(userId, touchedCommentIds);
        } catch (e: any) {
          console.warn('[GrowthAI] 异步精判入队异常:', e?.message || e);
        }
      });
    }
    return { inserted, updated };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- 评论列表 ---------------- */

export async function listComments(
  userId: number,
  filters: {
    taskId?: number;
    accountId?: number;
    agentId?: number;
    level?: string;
    status?: string;
    limit?: number;
    date?: string;
    groupByLead?: boolean;
  },
) {
  const params: any[] = [userId];
  const where: string[] = ['c.user_id = $1'];
  if (filters.taskId) {
    params.push(filters.taskId);
    where.push(`c.task_id = $${params.length}`);
  }
  if (filters.accountId) {
    params.push(filters.accountId);
    where.push(`c.account_id = $${params.length}`);
  }
  if (filters.agentId) {
    params.push(filters.agentId);
    where.push(`pa.growth_agent_id = $${params.length}`);
  }
  if (filters.level && ['A', 'B', 'C'].includes(filters.level)) {
    params.push(filters.level);
    where.push(`c.intent_level = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    where.push(`c.status = $${params.length}`);
  }
  // 按日期筛选线索（日期为该线索被采集入库的北京日期，左闭右开区间避免时区歧义）
  if (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
    params.push(filters.date);
    where.push(`c.created_at >= ($${params.length}::date::timestamp - INTERVAL '8 hours')`);
    params.push(filters.date);
    where.push(`c.created_at < ((($${params.length}::date + 1)::timestamp) - INTERVAL '8 hours')`);
  }
  params.push(Math.max(1, Math.min(1000, Number(filters.limit) || 200)));
  const limitParam = `$${params.length}`;

  if (filters.groupByLead) {
    // 线索视角：同一个人在同一账号下多条评论合并为一条主线索（取意向分最高且优先已触达的那条作为代表证据），
    // 并关联会话线索阶段（是否已转化、企微好友通过、未读回信等）
    const result = await query(
      `WITH ranked AS (
         SELECT c.*, pa.account_name, ga.id AS agent_id, ga.name AS agent_name,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(c.account_id, 0), COALESCE(NULLIF(c.author_profile_url, ''), 'ck:' || c.comment_key)
                  ORDER BY c.intent_score DESC, c.created_at DESC
                ) AS rn,
                COUNT(*) OVER (
                  PARTITION BY COALESCE(c.account_id, 0), COALESCE(NULLIF(c.author_profile_url, ''), 'ck:' || c.comment_key)
                )::int AS author_comment_count
         FROM growth_comment c
         LEFT JOIN platform_auth pa ON pa.id = c.account_id
         LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
         WHERE ${where.join(' AND ')}
       )
       SELECT r.*,
              l.id AS lead_id, l.stage AS lead_stage, l.unread_count AS lead_unread_count,
              l.last_inbound_at, l.wecom_friend_status, l.last_message,
              CASE WHEN l.id IS NOT NULL THEN (
                SELECT COALESCE(json_agg(json_build_object('d', sub.direction, 'c', sub.content, 't', sub.sent_at) ORDER BY sub.sent_at ASC, sub.id ASC), '[]'::json)
                FROM (
                  SELECT gm.id, gm.direction, gm.content, gm.sent_at
                  FROM growth_message gm
                  WHERE gm.lead_id = l.id
                  ORDER BY gm.sent_at DESC, gm.id DESC
                  LIMIT 14
                ) sub
              ) ELSE '[]'::json END AS recent_msgs,
              COALESCE(l.contact_phone, r.contact_phone) AS lead_contact_phone,
              COALESCE(l.contact_wechat, r.contact_wechat) AS lead_contact_wechat
       FROM ranked r
       LEFT JOIN LATERAL (
         SELECT l2.id, l2.stage, l2.unread_count, l2.last_inbound_at, l2.wecom_friend_status, l2.last_message, l2.contact_phone, l2.contact_wechat
         FROM growth_lead l2
         WHERE l2.user_id = $1
           AND (
             l2.comment_id = r.id
             OR (COALESCE(r.author_profile_url, '') <> '' AND l2.profile_url = r.author_profile_url)
           )
         ORDER BY (l2.comment_id = r.id) DESC, l2.updated_at DESC NULLS LAST, l2.id DESC
         LIMIT 1
       ) l ON TRUE
       WHERE r.rn = 1
       ORDER BY r.intent_score DESC, r.created_at DESC
       LIMIT ${limitParam}`,
      params,
    );
    return result.rows;
  }

  const result = await query(
    `SELECT c.*, pa.account_name, ga.id AS agent_id, ga.name AS agent_name
     FROM growth_comment c
     LEFT JOIN platform_auth pa ON pa.id = c.account_id
     LEFT JOIN growth_agent ga ON ga.id = pa.growth_agent_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.intent_score DESC, c.created_at DESC
     LIMIT ${limitParam}`,
    params,
  );
  return result.rows;
}

/* ---------------- AI 意向语义精判（异步队列，用户私有模型配置） ---------------- */

const aiRefineQueues = new Map<number, number[]>();
const aiRefineRunning = new Set<number>();
let lastAiIntentErrorGlobal = '';

function parseJsonArrayLoose(text: string): any[] {
  const raw = String(text || '').trim();
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON 数组');
  const arr = JSON.parse(raw.slice(start, end + 1));
  return Array.isArray(arr) ? arr : [];
}

/** 解析获客专用模型配置（v2.25.0 模块独立：只读门户 API 管理「聚量AI获客」专属 LLM，不借用其他模块 KEY） */
async function resolveGrowthAiModel(userId: number): Promise<{ baseUrl: string; apiKey: string; model: string } | null> {
  const row = await getModuleModelConfigCompat(userId, 'growth');
  if (!row?.api_key_encrypted || !row?.base_url || !row?.model_name) return null;
  let apiKey = '';
  try { apiKey = decrypt(row.api_key_encrypted); } catch { apiKey = ''; }
  if (!apiKey) return null;
  return { baseUrl: row.base_url, apiKey, model: row.model_name };
}

/** 记录最近一次 AI 精判错误（供前端开关旁展示原因，便于用户发现模型欠费/KEY 失效，不阻断规则流程） */
async function recordGrowthAiError(userId: number, message: string | null) {
  const msg = message ? String(message).slice(0, 300) : null;
  lastAiIntentErrorGlobal = msg || '';
  try {
    await query(
      `INSERT INTO growth_user_setting (user_id, ai_intent_error, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET ai_intent_error = EXCLUDED.ai_intent_error, updated_at = NOW()`,
      [userId, msg],
    );
  } catch {}
}

export function enqueueGrowthAiRefinement(userId: number, commentIds: number[]) {
  const cleanIds = Array.from(new Set((commentIds || []).map((n) => Number(n)).filter((n) => n > 0)));
  if (!cleanIds.length) return;
  const q = aiRefineQueues.get(userId) || [];
  for (const id of cleanIds) if (!q.includes(id)) q.push(id);
  // 队列上限保护，防止堆积过多无效重试
  aiRefineQueues.set(userId, q.slice(-300));
  if (!aiRefineRunning.has(userId)) {
    aiRefineRunning.add(userId);
    setImmediate(() => {
      drainGrowthAiRefinement(userId)
        .catch((e: any) => console.warn('[GrowthAI] 精判队列执行异常:', e?.message || e))
        .finally(() => aiRefineRunning.delete(userId));
    });
  }
}

async function drainGrowthAiRefinement(userId: number) {
  // 单次连续最多处理 60 条，避免单用户持续刷屏独占 LLM 并发
  let budget = 60;
  while (budget > 0) {
    const q = aiRefineQueues.get(userId) || [];
    if (!q.length) break;
    const batchIds = q.splice(0, Math.min(8, budget));
    aiRefineQueues.set(userId, q);
    budget -= batchIds.length;
    try {
      await runGrowthAiRefinementBatch(userId, batchIds);
      await recordGrowthAiError(userId, null);
    } catch (err: any) {
      const msg = String(err?.message || err || 'AI 调用失败');
      console.warn(`[GrowthAI] user=${userId} 本批精判失败（保留规则评分结果）: ${msg}`);
      await recordGrowthAiError(userId, msg);
      // 模型报错/欠费时回退：本批入库时已用本地「行业例句+近义+语气」语义引擎打分，
      // 立即按本地语义分给 A 级最高意向补入队，确保配额不空转、业务不断流
      await fallbackAutoQueueByLocalSemantic(userId, batchIds).catch((e: any) => {
        console.warn('[GrowthAI] 本地语义兜底入队异常:', e?.message || e);
      });
      if (/402|401|403|quota|balance|insufficient|欠费|余额|auth/i.test(msg)) {
        // 模型欠费/鉴权失效时，对当前队列里剩余积压的评论也用本地语义结果做一次配额分配，再清空 LLM 队列防重试风暴
        const remain = aiRefineQueues.get(userId) || [];
        if (remain.length) {
          await fallbackAutoQueueByLocalSemantic(userId, remain).catch(() => {});
        }
        aiRefineQueues.set(userId, []);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 600));
  }
}

/** AI 不可用时的兜底：按入库时已算好的本地语义分，给 A 级（或用户设置的 A+B）按分数从高到低自动入队 */
async function fallbackAutoQueueByLocalSemantic(userId: number, commentIds: number[]) {
  if (!commentIds.length) return;
  const cfg = await getUserIntentCustom(userId);
  const rows = (await query(
    `SELECT c.id, c.content, c.author_name, c.author_profile_url, c.status, c.intent_score, c.intent_level, c.matched_keywords, c.demand_summary,
            COALESCE(c.account_id, t.account_id) AS eff_account_id, c.is_test, t.auto_dm, t.require_confirm, t.agent_id
     FROM growth_comment c
     LEFT JOIN growth_comment_task t ON t.id = c.task_id
     WHERE c.user_id = $1 AND c.id = ANY($2::bigint[]) AND c.status = 'new'
     ORDER BY c.intent_score DESC, c.id ASC`,
    [userId, commentIds],
  )).rows;
  for (const row of rows) {
    const client = await pool.connect();
    try {
      const agentIntro = row.eff_account_id
        ? (await query(`SELECT ga.intro FROM growth_agent ga JOIN platform_auth pa ON pa.growth_agent_id = ga.id WHERE pa.id = $1`, [row.eff_account_id])).rows[0]?.intro || ''
        : '';
      await maybeAutoQueueDm(
        client,
        userId,
        { auto_dm: row.auto_dm, account_id: row.eff_account_id, is_test: row.is_test, require_confirm: row.require_confirm, agent_id: row.agent_id },
        row,
        { score: row.intent_score, level: row.intent_level, matched: row.matched_keywords || [], summary: row.demand_summary || '', opening: '' },
        agentIntro,
        undefined,
        cfg.minLevel,
      );
    } finally {
      client.release();
    }
  }
}

async function runGrowthAiRefinementBatch(userId: number, commentIds: number[]) {
  const modelCfg = await resolveGrowthAiModel(userId);
  if (!modelCfg) {
    throw new Error('未配置可用模型 KEY（可在「AI模型配置」中为采集单独勾选可用模型）');
  }
  const cRes = await query(
    `SELECT c.id, c.content, c.author_name, c.source_keyword, c.video_title, c.matched_keywords, c.task_id,
            COALESCE(c.account_id, t.account_id) AS eff_account_id, c.is_test,
            t.auto_dm, t.require_confirm, t.needs, t.scope_industry, t.scope_region, t.agent_id
     FROM growth_comment c
     LEFT JOIN growth_comment_task t ON t.id = c.task_id
     WHERE c.user_id = $1 AND c.id = ANY($2::bigint[])`,
    [userId, commentIds],
  );
  if (!cRes.rows.length) return;
  const rows = cRes.rows;
  const ctxRow = rows[0];

  // 业务员人设 + 精准业务卡片知识（若业务员绑定了业务卡，只用该业务卡片，严禁多业务混拼串台）
  let agent: any = null;
  if (ctxRow.eff_account_id) {
    const agRes = await query(
      `SELECT ga.name, ga.role, ga.intro, ga.limits, ga.style, ga.business_card_id,
              bc.name AS bc_name, bc.pitch AS bc_pitch, bc.products_services AS bc_products, bc.selling_points AS bc_sp
       FROM growth_agent ga
       JOIN platform_auth pa ON pa.growth_agent_id = ga.id
       LEFT JOIN growth_business_card bc ON bc.id = ga.business_card_id
       WHERE pa.id = $1 LIMIT 1`,
      [ctxRow.eff_account_id],
    );
    agent = agRes.rows[0] || null;
  }
  let knowledgeDigest = '';
  if (agent?.bc_name) {
    knowledgeDigest = [
      `业务卡片：${agent.bc_name}`,
      agent.bc_products ? `主营产品服务：${String(agent.bc_products).slice(0, 200)}` : '',
      agent.bc_sp ? `核心卖点：${String(agent.bc_sp).slice(0, 160)}` : '',
      agent.bc_pitch ? `沟通要点：${String(agent.bc_pitch).slice(0, 160)}` : '',
    ].filter(Boolean).join('；');
  } else {
    try {
      const ks = await getEnterpriseKnowledges(userId);
      knowledgeDigest = (ks || []).slice(0, 2).map((k: any) => [
        k.company_short_name || k.company_full_name || '',
        k.industry || '',
        k.products_services || '',
        k.product_features || '',
      ].filter(Boolean).join(' ')).join('；').slice(0, 1000);
    } catch {
      knowledgeDigest = '';
    }
  }

  const libExamples = resolveIntentLibrary({
    industry: ctxRow.scope_industry || '',
    needs: ctxRow.needs || '',
    customHigh: await getUserIntentCustom(userId).then((c) => c.customHigh),
    customNegative: await getUserIntentCustom(userId).then((c) => c.customNegative),
  });

  const systemPrompt = [
    '你是抖音获客线索「精准意向等级判别」与私信话术专家。请理解整句话的【语气、句式与真实意图】，严禁只看是否出现「价格/团购/套餐」等关键词就判高意向！',
    '【A 级（score 80-100）最高意向——必须是明确的行动、交易或业务合作咨询】：',
    '标准正例：「怎么合作？」「怎么卖？」「我想买。」「想咨询一下xx怎么做。」「xx能做吗？」「多少钱」「怎么收费」「怎么加盟」「求链接」。',
    '近义表达（含口语变体）：如「咋卖的」「啥价」「接不接单」「能做xx吗」「能便宜点吗」「我要一套」等，同样属于 A 级，根据明确程度给 80~100 分（直接说想买/怎么合作给 92~100，一般问价/问做不做给 84~92）。',
    '【B 级（score 45-74）了解期兴趣——有兴趣但还没想买/合作】：问效果好不好、质量耐用吗、原理是什么、耗电大吗、地址在哪、几点开门、什么型号尺寸等。注意：B 级默认不会自动发私信，严禁把纯问价或纯买货误判为 B。',
    '【C 级（score 0-44）非直接意向——重点防误判】：',
    '1. 价格吐槽/性价比评价陈述句：「这个价格也太贵了吧」「价格挺实惠」「性价比真高」「这么贵谁买啊」——虽然出现价格词，但语义是感叹/吐槽，绝对判 C（0-30分）！',
    '2. 已购体验陈述：「我之前买过挺好的」「用过了感觉不错」「已经买过了」——陈述过去经历而非现在询价，判 C。',
    '3. 纯夸赞/闲聊玩梗/表情：「看着真不错」「支持主播」「哈哈哈」「牛」——没有具体购买或业务问题的判 C。',
    '4. 同行广告/自我推销：「厂家直销需要货源找我」——推销者而非买家，判 C。',
    '开场白（opening）撰写规则：',
    '1. 仅当 level 为 A 时给出 opening（B 和 C 级填空字符串 ""）。',
    '2. 40~80 字，像真人业务员刷到评论后顺手发的第一句话，口语化、有温度、不油腻。',
    '3. 必须自然呼应对方评论里的具体内容或痛点，再一句话说明能帮什么，最后给一个低门槛的小问题（如「您大概需要多少量？」）。',
    '4. 绝对不要出现手机号、微信号、「加微」「VX」「V信」、http/www 链接、绝对化广告词。可参考业务员人设语气但严禁整段照抄 intro。',
    '只输出纯 JSON 数组（不要 markdown 代码块、不要任何解释文字）：[{"id":评论id数字,"score":92,"level":"A","summary":"20字以内真实语义概括","opening":"..."}]',
  ].join('\n');

  const userPrompt = [
    `【目标行业】${ctxRow.scope_industry || '未限定'}`,
    `【目标地区】${ctxRow.scope_region || '未限定'}`,
    `【目标需求】${ctxRow.needs || '未填写'}`,
    knowledgeDigest ? `【商家业务知识库摘要】${knowledgeDigest}` : '',
    agent
      ? `【负责业务员人设】姓名:${agent.name || ''}；角色:${agent.role || ''}；风格:${JSON.stringify(agent.style || '')}；介绍参考:${String(agent.intro || '').slice(0, 200)}；禁忌:${String(agent.limits || '').slice(0, 120)}`
      : '',
    `【本行业高意向参考例句库（few-shot 语义锚点）】${libExamples.high.slice(0, 28).join(' / ')}`,
    `【本行业非意向反例参考库（含价格词但非询价的典型句）】${libExamples.negative.slice(0, 16).join(' / ')}`,
    '【待精判评论列表】',
    JSON.stringify(rows.map((r) => ({
      id: Number(r.id),
      author_name: String(r.author_name || '').slice(0, 40),
      content: String(r.content || '').slice(0, 300),
      source_keyword: r.source_keyword || '',
      video_title: String(r.video_title || '').slice(0, 60),
    }))),
  ].filter(Boolean).join('\n');

  const result = await chatCompletion({
    baseUrl: modelCfg.baseUrl,
    apiKey: modelCfg.apiKey,
    model: modelCfg.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.4,
    maxTokens: 1800,
    timeout: 45000,
  });

  const items = parseJsonArrayLoose(result.content);
  const byId = new Map<number, any>();
  for (const it of items) {
    const id = Number(it?.id);
    if (id > 0) byId.set(id, it);
  }

  // 先整理成统一结构，再按分数从高到低处理入队，确保同批内最高意向先占用配额
  const evaluated: Array<{ row: any; level: 'A' | 'B' | 'C'; score: number; summary: string; opening: string }> = [];
  for (const row of rows) {
    const it = byId.get(Number(row.id));
    if (!it) continue;
    const level: 'A' | 'B' | 'C' = it.level === 'A' ? 'A' : it.level === 'B' ? 'B' : it.level === 'C' ? 'C' : Number(it.score) >= 80 ? 'A' : Number(it.score) >= 45 ? 'B' : 'C';
    let score = Math.max(0, Math.min(100, Math.round(Number(it.score) || 0)));
    if (level === 'A') score = Math.max(80, score);
    if (level === 'B') score = Math.max(45, Math.min(74, score));
    if (level === 'C') score = Math.min(44, score);
    const summary = String(it.summary || '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'AI 语义精判';
    let opening = String(it.opening || '').replace(/^["'「]+|["'」]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (opening && checkFirstDmCompliance(opening).risky) opening = '';
    if (level !== 'A') opening = ''; // 非最高意向不自动生成私信话术
    evaluated.push({ row, level, score, summary, opening });
  }
  evaluated.sort((a, b) => b.score - a.score);

  for (const ev of evaluated) {
    const { row, level, score, summary } = ev;
    const opening = ev.opening;

    const oldMatched: string[] = Array.isArray(row.matched_keywords) ? row.matched_keywords : [];
    const matched = Array.from(new Set([...oldMatched.filter((m) => m !== 'AI精判'), 'AI精判'])).slice(0, 12);
    await query(
      `UPDATE growth_comment
       SET intent_score = $1, intent_level = $2, demand_summary = $3, ai_opening = $4,
           matched_keywords = $5::jsonb, ai_scored = TRUE, ai_scored_at = NOW()
       WHERE id = $6 AND user_id = $7`,
      [score, level, summary, opening || null, JSON.stringify(matched), row.id, userId],
    );

    // 联动未发出的自动私信草稿（不动 approved / sending / sent，绝不影响已批准或已发出消息）
    if (level === 'C') {
      const cancelled = await query(
        `UPDATE growth_dm_task
         SET status = 'cancelled', error_msg = 'AI 语义精判为低意向/非目标客户（C 级），已自动取消自动私信草稿', updated_at = NOW()
         WHERE user_id = $1 AND comment_id = $2 AND status = 'pending_approval' AND source = 'auto'
         RETURNING id`,
        [userId, row.id],
      );
      if (cancelled.rows.length) {
        await query(
          `UPDATE growth_comment c SET status = 'new'
           WHERE c.id = $1 AND c.user_id = $2 AND c.status = 'queued'
             AND NOT EXISTS (SELECT 1 FROM growth_dm_task d WHERE d.comment_id = c.id AND d.status IN ('pending_approval','approved','sending'))`,
          [row.id, userId],
        );
      }
    } else {
      const agentIntroRow = row.eff_account_id
        ? (await query(`SELECT ga.intro FROM growth_agent ga JOIN platform_auth pa ON pa.growth_agent_id = ga.id WHERE pa.id = $1`, [row.eff_account_id])).rows[0]
        : null;
      const contentToUse = opening || buildFallbackOpening(row.content, summary, agentIntroRow?.intro || '');
      const compliance = checkFirstDmCompliance(contentToUse);
      const errMsg = compliance.risky ? `首条私信含${compliance.reasons.join('、')}，已拦截自动发送；请修改文案后批准` : null;
      // 更新仍是 pending_approval 的自动草稿文案为 AI 精修版
      await query(
        `UPDATE growth_dm_task
         SET content = $1, error_msg = COALESCE($2, error_msg), updated_at = NOW()
         WHERE user_id = $3 AND comment_id = $4 AND status = 'pending_approval' AND source = 'auto'`,
        [contentToUse, errMsg, userId, row.id],
      );
      // 规则分原是 C 未入队、但 AI 捞回 A/B 的评论，补走自动入队（遵守去重与日限额）
      if (row.auto_dm !== false) {
        const freshComment = (await query(
          `SELECT id, author_name, author_profile_url, status, intent_level, content FROM growth_comment WHERE id = $1 AND user_id = $2`,
          [row.id, userId],
        )).rows[0];
        if (freshComment) {
          const client = await pool.connect();
          try {
            await maybeAutoQueueDm(
              client,
              userId,
              {
                auto_dm: row.auto_dm,
                account_id: row.eff_account_id,
                is_test: row.is_test,
                require_confirm: row.require_confirm,
                agent_id: row.agent_id,
              },
              freshComment,
              { score, level, matched, summary, opening: contentToUse },
              agentIntroRow?.intro || '',
              opening || undefined,
              'A',
            );
          } finally {
            client.release();
          }
        }
      }
    }
  }
}

/** 手动触发 AI 补精判（对最近未精判或指定的评论，立即入队后台执行） */
export async function requestGrowthAiRefineNow(userId: number, input: { ids?: number[]; limit?: number; force?: boolean }) {
  const modelCfg = await resolveGrowthAiModel(userId);
  let ids: number[] = [];
  if (Array.isArray(input.ids) && input.ids.length) {
    const r = await query(`SELECT id FROM growth_comment WHERE user_id = $1 AND id = ANY($2::bigint[])`, [userId, input.ids.slice(0, 60)]);
    ids = r.rows.map((x) => Number(x.id));
  } else {
    const limit = Math.max(1, Math.min(50, Number(input.limit) || 20));
    const r = await query(
      `SELECT id FROM growth_comment WHERE user_id = $1 ${input.force ? '' : 'AND COALESCE(ai_scored, FALSE) = FALSE'} ORDER BY id DESC LIMIT $2`,
      [userId, limit],
    );
    ids = r.rows.map((x) => Number(x.id));
  }
  if (ids.length) {
    await recordGrowthAiError(userId, null);
    enqueueGrowthAiRefinement(userId, ids);
  }
  return { queued: ids.length, model_configured: Boolean(modelCfg), model: modelCfg?.model || null };
}

/* ---------------- 私信任务 ---------------- */

export async function createDmTask(
  userId: number,
  commentId: number,
  input: { content?: string; account_id?: number },
) {
  const commentResult = await query(
    `SELECT c.*, COALESCE(c.account_id, t.account_id) AS task_account_id
     FROM growth_comment c
     LEFT JOIN growth_comment_task t ON t.id = c.task_id
     WHERE c.id = $1 AND c.user_id = $2`,
    [commentId, userId],
  );
  const comment = commentResult.rows[0];
  if (!comment) return { error: '评论不存在' as const };

  const testCfg = await getGrowthTestMode(userId);
  const isTest = testCfg.test_mode || Boolean(comment.is_test);

  const existing = await query(
    `SELECT * FROM growth_dm_task
     WHERE user_id = $1 AND comment_id = $2 AND status IN ('pending_approval','approved','sending','sent')
       AND COALESCE(is_test, FALSE) = $3
     ORDER BY created_at DESC LIMIT 1`,
    [userId, commentId, isTest],
  );
  if (existing.rows[0]) return { task: existing.rows[0], existed: true };

  const scored = scoreGrowthComment(comment.content);
  const accountId = input.account_id || comment.task_account_id || null;
  const agentRow = accountId
    ? (await query(`SELECT intro FROM growth_agent WHERE id = (SELECT growth_agent_id FROM platform_auth WHERE id = $1)`, [accountId])).rows[0]
    : null;
  const defaultOpening = comment.ai_opening || buildFallbackOpening(comment.content, scored.opening, agentRow?.intro || '');
  const content = String(input.content || defaultOpening).trim();
  const compliance = checkFirstDmCompliance(content);
  const errorMsg = compliance.risky
    ? `合规提醒：首条文案含${compliance.reasons.join('、')}，直接发送易触发平台风控，请修改后批准`
    : null;
  const result = await query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_name, lead_profile_url, platform, account_id, content, status, is_test, error_msg)
     VALUES ($1,$2,$3,$4,'dy',$5,$6,'pending_approval',$7,$8)
     RETURNING *`,
    [userId, commentId, comment.author_name || '抖音用户', comment.author_profile_url || '', accountId, content, isTest, errorMsg],
  );
  await query(
    `UPDATE growth_comment SET status = 'queued' WHERE id = $1 AND user_id = $2`,
    [commentId, userId],
  );
  return { task: result.rows[0], existed: false };
}

/** 评论若没有其他进行中私信任务，取消/失败后从「已入队」退回「可触达」 */
async function releaseCommentQueuedStatus(userId: number, commentId?: number | null) {
  if (!commentId) return;
  await query(
    `UPDATE growth_comment c SET status = 'new'
     WHERE c.id = $1 AND c.user_id = $2 AND c.status = 'queued'
       AND NOT EXISTS (
         SELECT 1 FROM growth_dm_task d
         WHERE d.comment_id = c.id AND d.status IN ('pending_approval', 'approved', 'sending')
       )`,
    [commentId, userId],
  );
}

/** 超过 24 小时未处理的正式待确认草稿自动过期取消，防止僵尸草稿永久卡死队列与客户 */
async function expireStalePendingDmTasks(userId: number) {
  const expired = await query(
    `UPDATE growth_dm_task SET status = 'cancelled',
        error_msg = COALESCE(error_msg, '待确认超过 24 小时未处理，已自动取消'), updated_at = NOW()
     WHERE user_id = $1 AND status = 'pending_approval' AND is_test IS NOT TRUE
       AND created_at < NOW() - INTERVAL '24 hours'
     RETURNING id, comment_id, activation_task_id`,
    [userId],
  );
  for (const row of expired.rows) {
    await releaseCommentQueuedStatus(userId, row.comment_id);
    if (row.activation_task_id) {
      await refreshActivationTaskStatus(userId, Number(row.activation_task_id));
    }
  }
}

export async function listDmTasks(userId: number) {
  await expireStalePendingDmTasks(userId);
  const result = await query(
    `SELECT d.*, c.content AS comment_content, c.intent_level, c.intent_score, pa.account_name
     FROM growth_dm_task d
     LEFT JOIN growth_comment c ON c.id = d.comment_id
     LEFT JOIN platform_auth pa ON pa.id = d.account_id
     WHERE d.user_id = $1
     ORDER BY CASE WHEN d.status = 'pending_approval' THEN 0
                   WHEN d.status IN ('approved', 'sending') THEN 1
                   ELSE 2 END,
              d.updated_at DESC, d.id DESC
     LIMIT 200`,
    [userId],
  );
  return result.rows;
}

export async function approveDmTask(userId: number, taskId: number, content?: string) {
  const taskResult = await query(
    `SELECT * FROM growth_dm_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  const task = taskResult.rows[0];
  if (!task) return { error: '任务不存在' as const };
  if (task.is_test) return { error: '测试模式生成的私信草稿不可批准发送（请先清空测试数据）' as const };
  if ((await getGrowthTestMode(userId)).test_mode) {
    return { error: '测试模式已开启，禁止批准发送私信；如需正式发送请先关闭测试模式' as const };
  }
  if (task.status !== 'pending_approval') return { error: `当前状态不可确认：${task.status}` as const };
  if (!task.account_id) return { error: '未绑定发送账号' as const };

  const capResult = await query(
    `SELECT COUNT(*)::int AS sent FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2 AND status = 'sent'
       AND sent_at::date = CURRENT_DATE`,
    [userId, task.account_id],
  );
  if ((capResult.rows[0]?.sent || 0) >= DM_DAILY_CAP) {
    return { error: `该账号今日私信已达上限（${DM_DAILY_CAP} 条），请明日再试或更换账号` as const };
  }

  const editedContent = String(content ?? '').trim();
  const result = await query(
    `UPDATE growth_dm_task
     SET status = 'approved', content = CASE WHEN $3 <> '' THEN $3 ELSE content END,
         updated_at = NOW(), error_msg = NULL
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [taskId, userId, editedContent],
  );
  return { task: result.rows[0] };
}

export async function cancelDmTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_dm_task SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('pending_approval', 'approved')
     RETURNING *`,
    [taskId, userId],
  );
  const task = result.rows[0];
  if (task?.comment_id) await releaseCommentQueuedStatus(userId, task.comment_id);
  if (task?.activation_task_id) {
    await refreshActivationTaskStatus(userId, Number(task.activation_task_id));
  }
  return task || null;
}

/** 失败 / 已取消私信任务重新排队（仅正式模式且非测试草稿，校验日限额） */
export async function retryDmTask(userId: number, taskId: number) {
  if ((await getGrowthTestMode(userId)).test_mode) {
    return { error: '测试模式已开启，不能将私信任务重新排队发送；请先关闭测试模式' as const };
  }
  const taskResult = await query(
    `SELECT * FROM growth_dm_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  const task = taskResult.rows[0];
  if (!task) return { error: '私信任务不存在' as const };
  if (task.is_test) return { error: '测试私信草稿不可重试发送，请使用「清空测试数据」清理' as const };
  if (!['failed', 'cancelled'].includes(task.status)) {
    return { error: `当前状态不可重试：${task.status}` as const };
  }
  if (!task.account_id) return { error: '未绑定发送账号' as const };
  const dailyLimit = await getActionDailyLimit(userId, 'dm_send');
  const capResult = await query(
    `SELECT COUNT(*)::int AS sent FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2 AND status = 'sent' AND sent_at::date = CURRENT_DATE`,
    [userId, task.account_id],
  );
  if ((capResult.rows[0]?.sent || 0) >= dailyLimit) {
    return { error: `该账号今日私信已达上限（${dailyLimit} 条），请明日再试` as const };
  }
  const result = await query(
    `UPDATE growth_dm_task SET status = 'approved', error_msg = NULL, updated_at = NOW()
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [taskId, userId],
  );
  if (task.comment_id) {
    await query(
      `UPDATE growth_comment SET status = 'queued' WHERE id = $1 AND user_id = $2 AND status = 'new'`,
      [task.comment_id, userId],
    );
  }
  return { task: result.rows[0] };
}

/** 桌面端领取私信任务（含账号登录态与代理） */
export async function dequeueDmTask(userId: number, machineId = '') {
  // 测试模式硬隔离：任何版本 Worker 都领不到私信任务
  if ((await getGrowthTestMode(userId)).test_mode) return null;
  await expireStalePendingDmTasks(userId);
  if (machineId) await ensureGrowthDevice(userId, machineId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE growth_dm_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'sending' AND updated_at < NOW() - INTERVAL '10 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT d.id, d.account_id, a.platform,
              p.min_interval_sec AS rhythm_min_sec, p.max_interval_sec AS rhythm_max_sec
       FROM growth_dm_task d
       JOIN platform_auth a ON a.id = d.account_id
       LEFT JOIN growth_action_policy p ON p.user_id = d.user_id AND p.action = 'dm_send'
       LEFT JOIN growth_action_usage u ON u.user_id = d.user_id AND u.account_id = d.account_id
         AND u.action = 'dm_send' AND u.usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
       LEFT JOIN growth_account_guard g ON g.account_id = d.account_id
       LEFT JOIN growth_comment gc ON gc.id = d.comment_id
       WHERE d.status = 'approved' AND d.is_test IS NOT TRUE AND d.user_id = $1
         AND d.account_id IS NOT NULL
         AND a.platform_type = 'growth'
         AND COALESCE(a.health_status, 'normal') = 'normal'
         AND COALESCE(p.enabled, TRUE)
         AND (
           p.active_start IS NULL OR p.active_end IS NULL OR
           CASE WHEN p.active_start <= p.active_end
             THEN (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time BETWEEN p.active_start::time AND p.active_end::time
             ELSE ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= p.active_start::time OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time <= p.active_end::time)
           END
         )
         AND COALESCE(u.count, 0) < COALESCE(p.daily_limit, ${DM_DAILY_CAP})
         AND (
           COALESCE(p.weekly_limit, 0) = 0 OR
           (SELECT COALESCE(SUM(uw.count), 0) FROM growth_action_usage uw
            WHERE uw.user_id = d.user_id AND uw.account_id = d.account_id AND uw.action = 'dm_send'
              AND uw.usage_date > (CURRENT_DATE - INTERVAL '7 days')) < p.weekly_limit
         )
         AND (g.paused_until IS NULL OR g.paused_until <= NOW())
         AND ($2 = '' OR (
           a.run_device_id = $2
           AND a.growth_agent_id = $3
           AND (d.agent_id = $3 OR d.agent_id IS NULL)
         ))
         AND ($2 = '' OR a.lease_device_id IS NULL OR a.lease_device_id = $2 OR a.lease_expires_at < NOW())
       ORDER BY CASE WHEN d.source = 'reply' THEN 0 WHEN COALESCE(gc.intent_level, 'A') = 'A' THEN 1 ELSE 2 END,
                COALESCE(gc.intent_score, 85) DESC, d.created_at ASC
       LIMIT 1
       FOR UPDATE OF d SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_dm_task
       SET status = 'sending', updated_at = NOW(), error_msg = NULL
       WHERE id = $1
       RETURNING *`,
      [cand.id],
    );
    await bumpActionUsage(client, userId, Number(cand.account_id), 'dm_send');

    // 黑名单：命中用户 / 手机号 / 微信号 / 关键词时直接跳过并标记失败，避免重复触达
    const pickedRow = picked.rows[0];
    const blacklist = await loadBlacklistSet(userId);
    let leadContact: any = null;
    if (pickedRow?.lead_id) {
      const leadRes = await client.query(
        `SELECT name, profile_url, contact_phone, contact_wechat FROM growth_lead WHERE id = $1 AND user_id = $2`,
        [pickedRow.lead_id, userId],
      );
      leadContact = leadRes.rows[0] || null;
    }
    const hitKind = blacklist.hit({
      profileUrl: pickedRow?.lead_profile_url || leadContact?.profile_url,
      name: pickedRow?.lead_name || leadContact?.name,
      text: pickedRow?.content,
      phone: leadContact?.contact_phone,
      wechat: leadContact?.contact_wechat,
    });
    if (hitKind) {
      await client.query(
        `UPDATE growth_dm_task SET status = 'failed', error_msg = $2, updated_at = NOW() WHERE id = $1`,
        [pickedRow.id, `命中黑名单（${hitKind}），已跳过`],
      );
      await client.query('COMMIT');
      return null;
    }

    // 话术变体：同一私信配置多个版本时随机选一条，避免完全重复
    const variants = Array.isArray(pickedRow?.content_variants)
      ? pickedRow.content_variants.map((v: any) => String(v || '').trim()).filter(Boolean)
      : [];
    if (variants.length > 0) {
      const chosen = variants[Math.floor(Math.random() * variants.length)];
      await client.query(`UPDATE growth_dm_task SET content = $2 WHERE id = $1`, [pickedRow.id, chosen]);
      pickedRow.content = chosen;
    }

    const accountInfo = await client.query(
      `SELECT pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    await client.query('COMMIT');
    const row = { ...picked.rows[0], ...(accountInfo.rows[0] || {}) };
    if (!row) return null;
    let proxy = null;
    if (row.proxy_endpoint) {
      let password = row.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
    }
    delete row.proxy_password;
    return {
      ...row,
      account_proxy: proxy,
      rhythm_min_sec: Number(cand.rhythm_min_sec) || 0,
      rhythm_max_sec: Number(cand.rhythm_max_sec) || 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function completeDmTask(
  userId: number,
  taskId: number,
  payload: { status: 'sent' | 'failed'; error_msg?: string },
) {
  const result = await query(
    `UPDATE growth_dm_task
     SET status = $3::varchar, error_msg = $4::text,
         sent_at = CASE WHEN $3::text = 'sent' THEN NOW() ELSE sent_at END, updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId, payload.status, payload.error_msg || null],
  );
  const task = result.rows[0];
  if (!task) return null;
  if (payload.status !== 'sent' && task.comment_id) {
    await releaseCommentQueuedStatus(userId, task.comment_id);
  }

  if (payload.status === 'sent') {
    if (task.comment_id) {
      await query(
        `UPDATE growth_comment SET status = 'dm_sent' WHERE id = $1 AND user_id = $2`,
        [task.comment_id, userId],
      );
    }
    if (task.lead_id) {
      const outKey = `out-${crypto.createHash('sha1').update(String(task.content)).digest('hex').slice(0, 32)}`;
      await query(
        `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key)
         VALUES ($1,$2,$3,'out',$4,$5)
         ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING`,
        [userId, task.lead_id, task.account_id || null, task.content, outKey],
      );
      await query(
        `UPDATE growth_lead
         SET last_message = $3, last_message_at = NOW(), unread_count = 0,
             stage = CASE WHEN stage IN ('new', 'chatting') THEN 'chatting' ELSE stage END,
             activated_at = CASE WHEN $4 THEN NOW() ELSE activated_at END,
             source_type = CASE WHEN $4 THEN 'activate' ELSE source_type END,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [task.lead_id, userId, task.content, task.source === 'activate'],
      );
    }
  } else if (payload.error_msg && RISK_PATTERN.test(payload.error_msg) && task.account_id) {
    // 验证码/频繁/安全验证 → 熔断该账号，停止继续私信与值守
    await query(
      `UPDATE platform_auth SET health_status = 'limited', updated_at = NOW() WHERE id = $1`,
      [task.account_id],
    );
    await query(
      `UPDATE growth_watch_state
       SET enabled = false, status = 'paused', error_msg = $2, updated_at = NOW()
       WHERE account_id = $1`,
      [task.account_id, `风控熔断：${payload.error_msg}`.slice(0, 500)],
    );
  }
  await reportGrowthAccountGuard(
    userId,
    Number(task.account_id) || 0,
    'dm_send',
    payload.status === 'sent',
    payload.error_msg || '',
  ).catch(() => {});
  if (task.activation_task_id) {
    await refreshActivationTaskStatus(userId, Number(task.activation_task_id)).catch(() => {});
  }
  await auditGrowth(
    userId,
    payload.status === 'sent' ? 'dm.sent' : 'dm.failed',
    'dm_task',
    taskId,
    { lead_id: task.lead_id || null, account_id: task.account_id || null, error: payload.error_msg || null },
  );
  return task;
}

export async function getDmStats(userId: number) {
  const result = await query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending,
       COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
       COUNT(*) FILTER (WHERE status = 'sending')::int AS sending,
       COUNT(*) FILTER (WHERE status = 'sent' AND sent_at::date = CURRENT_DATE)::int AS sent_today,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
     FROM growth_dm_task WHERE user_id = $1`,
    [userId],
  );
  return result.rows[0];
}

/* ---------------- 值守：线索 / 聊天记录 / 账号值守状态 ---------------- */

export async function listGrowthLeads(
  userId: number,
  filters: {
    accountId?: number;
    agentId?: number;
    stage?: string;
    tags?: string[];
    sourceType?: string;
    limit?: number;
  },
) {
  const params: any[] = [userId];
  const where: string[] = ['l.user_id = $1'];
  if (filters.accountId) {
    params.push(filters.accountId);
    where.push(`l.account_id = $${params.length}`);
  }
  if (filters.agentId) {
    params.push(filters.agentId);
    where.push(`l.agent_id = $${params.length}`);
  }
  if (filters.stage) {
    params.push(filters.stage);
    where.push(`l.stage = $${params.length}`);
  }
  if (Array.isArray(filters.tags) && filters.tags.length > 0) {
    params.push(normalizeLeadTags(filters.tags));
    where.push(`l.tags ?| $${params.length}::text[]`);
  }
  if (filters.sourceType) {
    params.push(filters.sourceType);
    where.push(`l.source_type = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(300, Number(filters.limit) || 200)));
  const result = await query(
    `SELECT l.*, pa.account_name, ga.name AS agent_name,
            c.content AS comment_content, c.video_url AS comment_video_url,
            (SELECT COUNT(*)::int FROM growth_message m WHERE m.lead_id = l.id) AS message_count
     FROM growth_lead l
     LEFT JOIN platform_auth pa ON pa.id = l.account_id
     LEFT JOIN growth_agent ga ON ga.id = l.agent_id
     LEFT JOIN growth_comment c ON c.id = l.comment_id
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(l.last_message_at, l.created_at) DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

export async function getLeadMessages(userId: number, leadId: number) {
  const lead = await query(
    `SELECT l.*, pa.account_name, ga.name AS agent_name FROM growth_lead l
     LEFT JOIN platform_auth pa ON pa.id = l.account_id
     LEFT JOIN growth_agent ga ON ga.id = l.agent_id
     WHERE l.id = $1 AND l.user_id = $2`,
    [leadId, userId],
  );
  if (!lead.rows[0]) return null;
  const messages = await query(
    `SELECT id, direction, content, sent_at, account_id
     FROM growth_message WHERE lead_id = $1 AND user_id = $2
     ORDER BY sent_at ASC, id ASC LIMIT 500`,
    [leadId, userId],
  );
  if (lead.rows[0].unread_count > 0) {
    await query(
      `UPDATE growth_lead SET unread_count = 0, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
      [leadId, userId],
    );
    lead.rows[0].unread_count = 0;
  }
  return { lead: lead.rows[0], messages: messages.rows };
}

/** v3.0 微信承接线索池：评论截流沉积线索 + 企微好友通过状态 */
export async function listLeadPool(
  userId: number,
  filters: {
    sourceType?: string;
    friendStatus?: string;
    stage?: string;
    keyword?: string;
    limit?: number;
  } = {},
) {
  const params: any[] = [userId];
  const where: string[] = ['l.user_id = $1'];
  if (filters.sourceType && filters.sourceType !== 'all') {
    params.push(filters.sourceType);
    where.push(
      `COALESCE(l.source_type, CASE WHEN l.comment_id IS NOT NULL THEN 'comment' ELSE 'dm' END) = $${params.length}`,
    );
  }
  if (filters.friendStatus && filters.friendStatus !== 'all') {
    params.push(filters.friendStatus);
    where.push(`COALESCE(l.wecom_friend_status, 'none') = $${params.length}`);
  }
  if (filters.stage && filters.stage !== 'all') {
    params.push(filters.stage);
    where.push(`l.stage = $${params.length}`);
  }
  if (filters.keyword) {
    params.push(`%${String(filters.keyword).trim()}%`);
    where.push(
      `(l.user_name ILIKE $${params.length} OR l.last_message ILIKE $${params.length}
        OR l.contact_phone ILIKE $${params.length} OR l.contact_wechat ILIKE $${params.length})`,
    );
  }
  params.push(Math.max(1, Math.min(500, Number(filters.limit) || 300)));
  const result = await query(
    `SELECT l.*,
            pa.account_name,
            ga.name AS agent_name,
            (SELECT COUNT(*)::int FROM growth_message m WHERE m.lead_id = l.id) AS message_count
     FROM growth_lead l
     LEFT JOIN platform_auth pa ON pa.id = l.account_id
     LEFT JOIN growth_agent ga ON ga.id = COALESCE(l.agent_id, pa.growth_agent_id)
     WHERE ${where.join(' AND ')}
     ORDER BY l.last_message_at DESC NULLS LAST, l.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return result.rows;
}

/** v3.0 手动绑定企微客户：客户表存在则视为已通过，否则待通过 */
export async function bindLeadWecom(userId: number, leadId: number, externalUserid: string) {
  const uid = String(externalUserid || '').trim();
  if (!uid) return { error: '请填写企微客户 external_userid' as const };
  const customer = await query(
    `SELECT id, COALESCE(state, '') AS state FROM growth_wecom_customer
     WHERE user_id = $1 AND external_userid = $2`,
    [userId, uid],
  );
  const passed = customer.rows.length > 0 && customer.rows[0].state !== 'deleted';
  const result = await query(
    `UPDATE growth_lead
     SET wecom_external_userid = $3, wecom_friend_status = $4,
         wecom_friend_synced_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [leadId, userId, uid, passed ? 'passed' : 'pending'],
  );
  if (!result.rows[0]) return { error: '线索不存在' as const };
  return { lead: result.rows[0], matched: passed };
}

/** v3.0 同步企微好友状态：已绑定按客户表校准，未绑定按 state=lead_<id> 自动关联 */
export async function syncLeadWecomStatus(userId: number) {
  const synced = await query(
    `UPDATE growth_lead l
     SET wecom_friend_status = CASE
           WHEN EXISTS (
             SELECT 1 FROM growth_wecom_customer c
             WHERE c.user_id = l.user_id AND c.external_userid = l.wecom_external_userid
               AND COALESCE(c.state, '') <> 'deleted'
           ) THEN 'passed' ELSE 'failed' END,
         wecom_friend_synced_at = NOW(), updated_at = NOW()
     WHERE l.user_id = $1 AND l.wecom_external_userid IS NOT NULL`,
    [userId],
  );
  const matched = await query(
    `UPDATE growth_lead l
     SET wecom_external_userid = c.external_userid,
         wecom_friend_status = 'passed',
         wecom_friend_synced_at = NOW(), updated_at = NOW()
     FROM growth_wecom_customer c
     WHERE l.user_id = $1 AND l.wecom_external_userid IS NULL
       AND c.user_id = l.user_id
       AND COALESCE(c.state, '') ~ '^lead[-_][0-9]+$'
       AND SUBSTRING(c.state FROM '^lead[-_]([0-9]+)$')::int = l.id`,
    [userId],
  );
  return { synced: synced.rowCount || 0, matched: matched.rowCount || 0 };
}

export async function updateGrowthLead(
  userId: number,
  leadId: number,
  input: {
    auto_reply?: boolean;
    stage?: string;
    tags?: string[];
    next_follow_at?: string | null;
  },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.auto_reply !== undefined) push('auto_reply', input.auto_reply);
  if (input.stage !== undefined) {
    push('stage', input.stage);
    if (input.stage === 'converted') {
      sets.push('converted_at = COALESCE(converted_at, NOW())');
    }
  }
  if (input.tags !== undefined) {
    params.push(JSON.stringify(normalizeLeadTags(input.tags)));
    sets.push(`tags = $${params.length}::jsonb`);
  }
  if (input.next_follow_at !== undefined) {
    push('next_follow_at', input.next_follow_at || null);
  }
  if (params.length === 0) return null;
  params.push(leadId, userId);
  const result = await query(
    `UPDATE growth_lead SET ${sets.join(', ')}
     WHERE id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

/**
 * 直接指定抖音用户主页链接新建首条私信任务（不依赖已有评论或对方先来信）
 * 严格隔离：校验账号归属当前用户；测试模式下强制生成 is_test=true 的待确认草稿；
 * 同人活动任务幂等更新内容（防重复建任务骚扰），首条联系方式/外链写入合规提醒。
 */
export async function createDirectDmTask(
  userId: number,
  input: { content: string; account_id: number; lead_profile_url: string; lead_name?: string },
) {
  const text = String(input.content || '').trim();
  if (!text) return { error: '私信内容不能为空' as const };
  const rawUrl = String(input.lead_profile_url || '').trim();
  let profileUrl = '';
  const m = rawUrl.match(/(?:https?:\/\/)?(?:www\.)?douyin\.com\/user\/([A-Za-z0-9_-]+)/);
  if (m) profileUrl = `https://www.douyin.com/user/${m[1]}`;
  else if (/^MS4w[A-Za-z0-9_-]+$/.test(rawUrl)) profileUrl = `https://www.douyin.com/user/${rawUrl}`;
  if (!profileUrl) {
    return { error: '请填写正确的对方抖音主页链接（形如 https://www.douyin.com/user/MS4w...）' as const };
  }
  const accId = Number(input.account_id);
  const accRes = await query(
    `SELECT id, account_name FROM platform_auth WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accId, String(userId)],
  );
  if (!accRes.rows[0]) return { error: '发送账号不存在或不属于当前账号体系' as const };

  const testCfg = await getGrowthTestMode(userId);
  const isTest = testCfg.test_mode;
  const compliance = checkFirstDmCompliance(text);
  const errMsg = compliance.risky
    ? `首条私信含${compliance.reasons.join('、')}，请修改文案确认无风控风险后再批准发送`
    : null;
  const nextStatus = isTest ? 'pending_approval' : 'pending_approval'; // 首条主动触达统一先经人工确认，审批通过后才进 Worker 队列

  // 同人同测试归属的未完成任务：更新文案复用，避免重复发起
  const existed = await query(
    `SELECT id FROM growth_dm_task
     WHERE user_id = $1 AND lead_profile_url = $2 AND status IN ('pending_approval', 'approved', 'sending')
       AND COALESCE(is_test, FALSE) = $3
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [userId, profileUrl, isTest],
  );
  if (existed.rows[0]) {
    const cur = existed.rows[0];
    // 已有未完成任务的原地更新内容与账号，避免堆积重复任务
    const row = await query(
      `UPDATE growth_dm_task
       SET content = $2, account_id = $3, error_msg = $4, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [cur.id, text, accId, errMsg],
    );
    return { task: row.rows[0], existed: true };
  }

  // 最近 3 天已给同一用户发过首条私信则拦截，防骚扰
  const recentSent = await query(
    `SELECT 1 FROM growth_dm_task
     WHERE user_id = $1 AND lead_profile_url = $2 AND status = 'sent'
       AND sent_at > NOW() - INTERVAL '3 days' LIMIT 1`,
    [userId, profileUrl],
  );
  if (recentSent.rows[0]) {
    return { error: '近 3 天内已向该用户发送过私信，为避免骚扰暂不重复发送（如需继续沟通请在会话中回复）' as const };
  }

  const agentRow = await query(`SELECT growth_agent_id FROM platform_auth WHERE id = $1`, [accId]);
  const res = await query(
    `INSERT INTO growth_dm_task
       (user_id, lead_name, lead_profile_url, platform, account_id, content, status, source, agent_id, is_test, error_msg)
     VALUES ($1,$2,$3,'dy',$4,$5,$6,'manual',$7,$8,$9)
     RETURNING *`,
    [
      userId, String(input.lead_name || '抖音用户').slice(0, 128), profileUrl, accId, text,
      nextStatus, agentRow.rows[0]?.growth_agent_id || null, isTest, errMsg,
    ],
  );
  return { task: res.rows[0], existed: false };
}

/** 人工在「私信与线索」里回复：生成 approved 私信任务，由 Worker 发送 */
export async function createLeadReplyTask(userId: number, leadId: number, content: string) {
  const text = String(content || '').trim();
  if (!text) return { error: '回复内容不能为空' as const };
  const leadResult = await query(
    `SELECT * FROM growth_lead WHERE id = $1 AND user_id = $2`,
    [leadId, userId],
  );
  const lead = leadResult.rows[0];
  if (!lead) return { error: '线索不存在' as const };
  if (!lead.account_id) return { error: '该线索未归属账号，无法回复' as const };
  if (!lead.profile_url) return { error: '缺少对方主页链接，无法发起私信' as const };

  const testCfg = await getGrowthTestMode(userId);
  // 避免同一批扫描重复建任务：只检查同一测试/正式归属的活动任务；不再拿旧草稿内容吞掉最新回复
  const existing = await query(
    `SELECT * FROM growth_dm_task
     WHERE user_id = $1 AND lead_id = $2 AND status IN ('pending_approval', 'approved', 'sending')
       AND COALESCE(is_test, FALSE) = $3
     ORDER BY CASE WHEN status = 'sending' THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT 1`,
    [userId, leadId, testCfg.test_mode],
  );
  if (existing.rows[0]) {
    const cur = existing.rows[0];
    if (cur.status === 'sending') return { task: cur, existed: true };
    // 尚未发送的草稿/待发任务：更新为最新回复内容；正式模式下人工/AI 回复直接放行 approved，不再卡 pending_approval
    const nextStatus = testCfg.test_mode ? 'pending_approval' : 'approved';
    const updated = await query(
      `UPDATE growth_dm_task
       SET content = $2, status = $3, error_msg = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [cur.id, text, nextStatus],
    );
    return { task: updated.rows[0], existed: true };
  }

  const capResult = await query(
    `SELECT COUNT(*)::int AS sent FROM growth_dm_task
     WHERE user_id = $1 AND account_id = $2 AND status = 'sent' AND sent_at::date = CURRENT_DATE`,
    [userId, lead.account_id],
  );
  const dailyLimit = await getActionDailyLimit(userId, 'dm_send');
  if ((capResult.rows[0]?.sent || 0) >= dailyLimit) {
    return { error: `该账号今日私信已达上限（${dailyLimit} 条）` as const };
  }

  const replyStatus = testCfg.test_mode ? 'pending_approval' : 'approved';
  const result = await query(
    `INSERT INTO growth_dm_task
       (user_id, comment_id, lead_id, lead_name, lead_profile_url, platform, account_id, content, status, source, agent_id, is_test)
     VALUES ($1,$2,$3,$4,$5,'dy',$6,$7,$8,'reply',$9,$10)
     RETURNING *`,
    [userId, lead.comment_id || null, lead.id, lead.user_name || '抖音用户', lead.profile_url, lead.account_id, text, replyStatus, lead.agent_id || null, testCfg.test_mode],
  );
  return { task: result.rows[0] };
}

/** 列出账号值守状态（缺失的行自动补齐） */
export async function listWatchStates(userId: number) {
  await query(
    `INSERT INTO growth_watch_state (account_id, user_id)
     SELECT pa.id, $1 FROM platform_auth pa
     WHERE pa.platform = 'dy' AND pa.platform_type = 'growth' AND pa.user_id = $2::text
     ON CONFLICT (account_id) DO NOTHING`,
    [userId, String(userId)],
  );
  const result = await query(
    `SELECT w.*, pa.account_name, pa.avatar_url, pa.health_status
     FROM growth_watch_state w
     JOIN platform_auth pa ON pa.id = w.account_id
     WHERE w.user_id = $1
     ORDER BY pa.created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function updateWatchState(
  userId: number,
  accountId: number,
  input: { enabled?: boolean; interval_minutes?: number },
) {
  const sets: string[] = ['updated_at = NOW()'];
  const params: any[] = [];
  const push = (sql: string, value: any) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
  };
  if (input.enabled !== undefined) {
    push('enabled', input.enabled);
    if (input.enabled) sets.push(`status = 'idle'`, `error_msg = NULL`);
  }
  if (input.interval_minutes !== undefined) {
    push('interval_minutes', Math.max(3, Math.min(180, Number(input.interval_minutes) || 10)));
  }
  params.push(accountId, userId);
  const result = await query(
    `UPDATE growth_watch_state SET ${sets.join(', ')}
     WHERE account_id = $${params.length - 1} AND user_id = $${params.length}
     RETURNING *`,
    params,
  );
  return result.rows[0] || null;
}

/** Worker 领取到期值守账号（含登录态与代理） */
export async function dequeueWatchAccount(userId: number, machineId = '') {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  // 兼容旧账号：补齐值守配置行
  await query(
    `INSERT INTO growth_watch_state (account_id, user_id)
     SELECT pa.id, $1 FROM platform_auth pa
     WHERE pa.platform = 'dy' AND pa.platform_type = 'growth' AND pa.user_id = $2::text
     ON CONFLICT (account_id) DO NOTHING`,
    [userId, String(userId)],
  );
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 回收异常中断的值守
    await client.query(
      `UPDATE growth_watch_state
       SET status = 'idle', updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '15 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT w.account_id, pa.platform
       FROM growth_watch_state w
       JOIN platform_auth pa ON pa.id = w.account_id
       LEFT JOIN growth_action_policy p ON p.user_id = w.user_id AND p.action = 'watch_scan'
       LEFT JOIN growth_action_usage u ON u.user_id = w.user_id AND u.account_id = w.account_id
         AND u.action = 'watch_scan' AND u.usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
       LEFT JOIN growth_account_guard g ON g.account_id = w.account_id
       WHERE w.user_id = $1
         AND w.enabled = true
         AND pa.platform_type = 'growth'
         AND pa.storage_state IS NOT NULL
         AND COALESCE(pa.health_status, 'normal') = 'normal'
         AND COALESCE(p.enabled, TRUE)
         AND (
           p.active_start IS NULL OR p.active_end IS NULL OR
           CASE WHEN p.active_start <= p.active_end
             THEN (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time BETWEEN p.active_start::time AND p.active_end::time
             ELSE ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= p.active_start::time OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time <= p.active_end::time)
           END
         )
         AND COALESCE(u.count, 0) < COALESCE(p.daily_limit, 144)
         AND (g.paused_until IS NULL OR g.paused_until <= NOW())
         AND (w.last_check_at IS NULL OR w.last_check_at < NOW() - (w.interval_minutes || ' minutes')::interval)
         AND (w.status <> 'running' OR w.updated_at < NOW() - INTERVAL '15 minutes')
         AND EXISTS (
           SELECT 1 FROM growth_dm_task d
           WHERE d.account_id = w.account_id AND d.status = 'sent'
         )
         AND ($2 = '' OR (pa.run_device_id = $2 AND pa.growth_agent_id = $3))
         AND ($2 = '' OR pa.lease_device_id IS NULL OR pa.lease_device_id = $2 OR pa.lease_expires_at < NOW())
       ORDER BY w.last_check_at NULLS FIRST
       LIMIT 1
       FOR UPDATE OF w SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_watch_state
       SET status = 'running', last_check_at = NOW(), updated_at = NOW(), error_msg = NULL
       WHERE account_id = $1
       RETURNING account_id, interval_minutes`,
      [cand.account_id],
    );
    await bumpActionUsage(client, userId, Number(cand.account_id), 'watch_scan');
    const detail = await client.query(
      `SELECT pa.id AS account_id, pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    await client.query('COMMIT');
    const row = picked.rows[0];
    if (!row) return null;
    const account = detail.rows[0];
    if (!account) return null;
    let proxy = null;
    if (account.proxy_endpoint) {
      let password = account.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: account.proxy_endpoint, username: account.proxy_username || '', password };
    }
    delete account.proxy_password;
    return { ...account, account_proxy: proxy, interval_minutes: row.interval_minutes };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface WatchConversationInput {
  user_key?: string;
  user_name?: string;
  user_avatar?: string;
  profile_url?: string;
  messages?: Array<{ direction?: string; content: string; msg_key?: string }>;
}

/**
 * 上报值守扫描到的会话与消息。
 * - 线索按「账号 + 用户」归属，回信才会出现在「私信与线索」
 * - 自动关联该账号此前发出的私信任务，回填开场白与评论意向
 * - 返回 newInbound > 0 的线索，供上层做 AI 判断是否自动回复
 */
export async function reportWatchInbound(
  userId: number,
  accountId: number,
  conversations: WatchConversationInput[],
) {
  const accountCheck = await query(
    `SELECT id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [accountId, String(userId)],
  );
  if (!accountCheck.rows[0]) return { error: '账号不存在' as const };
  const agentId = accountCheck.rows[0].growth_agent_id || null;

  const results: Array<{
    lead: any;
    newInbound: number;
    needsReply: boolean;
    recentMessages: Array<{ direction: string; content: string }>;
  }> = [];
  for (const conv of Array.isArray(conversations) ? conversations : []) {
    const messages = (Array.isArray(conv.messages) ? conv.messages : [])
      .map((m) => String(m?.content || '').trim())
      .filter(Boolean)
      .slice(-30);
    if (messages.length === 0) continue;

    const userKey = String(conv.user_key || conv.profile_url || conv.user_name || '').trim().slice(0, 160);
    if (!userKey) continue;
    const userName = String(conv.user_name || '抖音用户').slice(0, 128);
    const profileUrl = String(conv.profile_url || '').slice(0, 1000);
    const lastMessage = messages[messages.length - 1];

    // 1) upsert 线索（回信才创建）
    let leadResult = await query(
      `INSERT INTO growth_lead
         (user_id, account_id, agent_id, platform, platform_user_key, user_name, user_avatar, profile_url,
          last_message, last_message_at, unread_count)
       VALUES ($1,$2,$3,'dy',$4,$5,$6,$7,$8,NOW(),0)
       ON CONFLICT (user_id, account_id, platform, platform_user_key)
       DO UPDATE SET
         user_name = CASE WHEN EXCLUDED.user_name <> '抖音用户' THEN EXCLUDED.user_name ELSE growth_lead.user_name END,
         user_avatar = COALESCE(NULLIF(EXCLUDED.user_avatar, ''), growth_lead.user_avatar),
         profile_url = COALESCE(NULLIF(EXCLUDED.profile_url, ''), growth_lead.profile_url),
         agent_id = COALESCE(growth_lead.agent_id, EXCLUDED.agent_id),
         updated_at = NOW()
       RETURNING *`,
      [userId, accountId, agentId, userKey, userName, conv.user_avatar || '', profileUrl, lastMessage],
    );
    let lead = leadResult.rows[0];
    if (!lead) continue;

    // 2) 关联此前私信任务，回填评论意向与开场白
    if (!lead.comment_id) {
      const dmResult = await query(
        `SELECT d.id, d.comment_id, d.content, d.sent_at
         FROM growth_dm_task d
         WHERE d.user_id = $1 AND d.account_id = $2 AND d.status = 'sent'
           AND (d.lead_profile_url = $3 OR d.lead_name = $4)
         ORDER BY d.sent_at DESC
         LIMIT 1`,
        [userId, accountId, profileUrl, userName],
      );
      if (dmResult.rows[0]) {
        const dm = dmResult.rows[0];
        const comment = dm.comment_id
          ? (await query(
              `SELECT intent_level, intent_score, matched_keywords, demand_summary, content, task_id, source_keyword
               FROM growth_comment WHERE id = $1`,
              [dm.comment_id],
            )).rows[0]
          : null;
        leadResult = await query(
          `UPDATE growth_lead
           SET comment_id = COALESCE($3, comment_id),
               dm_task_id = $4,
               intent_level = COALESCE($5, intent_level),
               intent_score = COALESCE($6, intent_score),
               matched_keywords = COALESCE($7, matched_keywords),
               demand_summary = COALESCE($8, demand_summary),
               source_type = CASE WHEN $3 IS NOT NULL THEN 'comment' ELSE COALESCE(source_type, 'dm') END,
               source_keyword = COALESCE($9, source_keyword),
               source_task_id = COALESCE($10, source_task_id),
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2
           RETURNING *`,
          [
            lead.id, userId, dm.comment_id || null, dm.id,
            comment?.intent_level || null, comment?.intent_score || null,
            comment?.matched_keywords ? JSON.stringify(comment.matched_keywords) : null,
            comment?.demand_summary || null,
            comment?.source_keyword || null,
            comment?.task_id || null,
          ],
        );
        lead = leadResult.rows[0] || lead;
        if (comment?.content) lead.comment_content = comment.content;
        // 自动打标：把评论命中的需求词并入线索标签（与手动标签去重）
        if (Array.isArray(comment?.matched_keywords) && comment.matched_keywords.length > 0) {
          await query(
            `UPDATE growth_lead
             SET tags = (
               SELECT COALESCE(jsonb_agg(DISTINCT tag.value), '[]'::jsonb)
               FROM jsonb_array_elements_text(
                 COALESCE(growth_lead.tags, '[]'::jsonb) || $3::jsonb
               ) AS tag(value)
             ), updated_at = NOW()
             WHERE id = $1 AND user_id = $2`,
            [lead.id, userId, JSON.stringify(comment.matched_keywords.slice(0, 10))],
          );
        }
        // 回填我方的开场私信，聊天记录从第一条开始完整呈现
        const outKey = `out-${crypto.createHash('sha1').update(String(dm.content)).digest('hex').slice(0, 32)}`;
        await query(
          `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key, sent_at)
           VALUES ($1,$2,$3,'out',$4,$5,COALESCE($6, NOW()))
           ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING`,
          [userId, lead.id, accountId, dm.content, outKey, dm.sent_at],
        );
      }
    }

    // 没有关联到评论私信的任务，来源记为主动私信/值守
    if (!lead.source_type) {
      await query(
        `UPDATE growth_lead SET source_type = 'dm', updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND source_type IS NULL`,
        [lead.id, userId],
      );
      lead.source_type = 'dm';
    }

    // 3) 消息入库（按 msg_key 去重）
    let newInbound = 0;    for (const item of conv.messages || []) {
      const content = String(item?.content || '').trim();
      if (!content) continue;
      const direction = item?.direction === 'out' ? 'out' : 'in';
      const msgKey = String(item?.msg_key || '').trim()
        || `${direction}-${crypto.createHash('sha1').update(content).digest('hex').slice(0, 32)}`;
      const inserted = await query(
        `INSERT INTO growth_message (user_id, lead_id, account_id, direction, content, msg_key)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (lead_id, direction, msg_key) WHERE msg_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [userId, lead.id, accountId, direction, content, msgKey],
      );
      if (inserted.rows[0] && direction === 'in') newInbound += 1;
    }

    // 留资识别：从对方消息中提取手机号 / 微信号并回填线索
    const inboundText = (conv.messages || [])
      .filter((m) => m?.direction !== 'out')
      .map((m) => String(m?.content || ''))
      .join('\n');
    const contact = extractContactInfo(inboundText);
    if (contact.phone || contact.wechat) {
      const updated = await query(
        `UPDATE growth_lead
         SET contact_phone = COALESCE($3, contact_phone),
             contact_wechat = COALESCE($4, contact_wechat),
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *`,
        [lead.id, userId, contact.phone || null, contact.wechat || null],
      );
      lead = updated.rows[0] || lead;
    }

    if (newInbound > 0) {
      const updated = await query(
        `UPDATE growth_lead
         SET last_message = $3, last_message_at = NOW(), last_inbound_at = NOW(),
             unread_count = unread_count + $4,
             stage = CASE WHEN stage = 'new' THEN 'chatting' ELSE stage END,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *`,
        [lead.id, userId, lastMessage, newInbound],
      );
      lead = updated.rows[0] || lead;
    }

    // 最近对话 + 是否需要我方回复（最后一条是对方消息才回）
    const recent = await query(
      `SELECT direction, content FROM growth_message
       WHERE lead_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 12`,
      [lead.id],
    );
    const recentMessages = recent.rows.reverse();
    const gate = await query(
      `SELECT
         (SELECT MAX(sent_at) FROM growth_message WHERE lead_id = $1 AND direction = 'in') AS last_in,
         (SELECT MAX(sent_at) FROM growth_message WHERE lead_id = $1 AND direction = 'out') AS last_out,
         (SELECT COUNT(*)::int FROM growth_dm_task WHERE user_id = $2 AND lead_id = $1
            AND status IN ('pending_approval', 'approved', 'sending')) AS open_tasks,
         (SELECT COUNT(*)::int FROM growth_dm_task WHERE user_id = $2 AND lead_id = $1
            AND source = 'reply' AND status IN ('failed', 'cancelled')
            AND created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '5 minutes') AS recent_fail_cnt`,
      [lead.id, userId],
    );
    const lastIn = gate.rows[0]?.last_in ? new Date(gate.rows[0].last_in).getTime() : 0;
    const lastOut = gate.rows[0]?.last_out ? new Date(gate.rows[0].last_out).getTime() : 0;
    const openTasks = Number(gate.rows[0]?.open_tasks || 0);
    const hasUnrepliedInbound = lastIn > 0 && (lastOut === 0 || lastIn > lastOut);
    const inFailCooldown = Number(gate.rows[0]?.recent_fail_cnt || 0) > 0;
    const needsReply = hasUnrepliedInbound && openTasks === 0 && !inFailCooldown;

    // AI 判定需要原始评论作为上下文
    if (!lead.comment_content && lead.comment_id) {
      const c = await query(`SELECT content FROM growth_comment WHERE id = $1`, [lead.comment_id]);
      if (c.rows[0]?.content) lead.comment_content = c.rows[0].content;
    }

    results.push({ lead, newInbound, needsReply, recentMessages });
  }
  return { leads: results };
}

export async function completeWatch(
  userId: number,
  accountId: number,
  payload: { status: 'done' | 'failed'; error_msg?: string },
) {
  const result = await query(
    `UPDATE growth_watch_state
     SET status = $3, error_msg = $4, updated_at = NOW()
     WHERE account_id = $1 AND user_id = $2
     RETURNING *`,
    [accountId, userId, payload.status === 'done' ? 'idle' : 'error', payload.error_msg || null],
  );
  await reportGrowthAccountGuard(
    userId,
    accountId,
    'watch_scan',
    payload.status === 'done',
    payload.error_msg || '',
  ).catch(() => {});
  return result.rows[0] || null;
}

/* ---------------- 公域曝光：点赞 / 关注 / 评论 ---------------- */

export type GrowthExposureAction = 'like' | 'follow' | 'comment';

const EXPOSURE_ACTION_SET = new Set<string>(['like', 'follow', 'comment']);
const EXPOSURE_TARGET_SET = new Set<string>(['keyword', 'benchmark', 'video', 'live']);

const EXPOSURE_POLICY_KEY: Record<GrowthExposureAction, GrowthActionKey> = {
  like: 'expose_like',
  follow: 'expose_follow',
  comment: 'expose_comment',
};

const EXPOSURE_ACTION_LABEL: Record<GrowthExposureAction, string> = {
  like: '点赞',
  follow: '关注',
  comment: '评论',
};

function normalizeStringList(input: any, max = 20): string[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(input.map((v) => String(v || '').trim()).filter(Boolean)),
  ).slice(0, max);
}

function isWithinExposureWindow(start?: string, end?: string): boolean {
  if (!start || !end) return true;
  const toMinutes = (value: string) => {
    const [h, m] = value.split(':').map((v) => Number(v) || 0);
    return h * 60 + m;
  };
  const now = new Date();
  const shanghai = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const minutes = shanghai.getHours() * 60 + shanghai.getMinutes();
  const s = toMinutes(start);
  const e = toMinutes(end);
  return s <= e ? minutes >= s && minutes <= e : minutes >= s || minutes <= e;
}

export async function createGrowthExposureTask(
  userId: number,
  input: {
    name: string;
    action: string;
    target_type: string;
    account_id: number;
    keyword?: string;
    keywords?: string[];
    benchmarks?: string[];
    video_urls?: string[];
    content?: string;
    max_actions?: number;
  },
) {
  const name = String(input.name || '').trim().slice(0, 128);
  if (!name) return { error: '请填写曝光任务名称' as const };
  const action = String(input.action || '').trim();
  if (!EXPOSURE_ACTION_SET.has(action)) return { error: '曝光动作不支持' as const };
  const targetType = String(input.target_type || '').trim();
  if (!EXPOSURE_TARGET_SET.has(targetType)) return { error: '曝光目标类型不支持' as const };
  if (!input.account_id) return { error: '请选择执行账号' as const };

  const accountRes = await query(
    `SELECT id, growth_agent_id FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [input.account_id, String(userId)],
  );
  if (!accountRes.rows[0]) return { error: '账号不存在或不属于获客模块' as const };

  const keyword = String(input.keyword || '').trim().slice(0, 128);
  const keywords = normalizeStringList([
    ...(keyword ? [keyword] : []),
    ...(Array.isArray(input.keywords) ? input.keywords : []),
  ]);
  const benchmarks = normalizeStringList(input.benchmarks);
  const videoUrls = normalizeStringList(input.video_urls);
  if (targetType === 'keyword' && keywords.length === 0) return { error: '请填写曝光关键词' as const };
  if (targetType === 'benchmark' && benchmarks.length === 0) return { error: '请填写对标账号' as const };
  if (targetType === 'video' && videoUrls.length === 0) return { error: '请填写视频链接' as const };
  if (targetType === 'live' && keywords.length === 0) return { error: '请填写直播间关键词' as const };

  if (targetType === 'live' && action !== 'comment') {
    return { error: '直播间曝光目前仅支持评论动作' as const };
  }
  const content = String(input.content || '').trim().slice(0, 500);
  if (action === 'comment' && !content) return { error: '请填写评论内容' as const };
  const maxActions = Math.max(1, Math.min(200, Number(input.max_actions) || 10));

  const result = await query(
    `INSERT INTO growth_exposure_task
       (user_id, name, action, target_type, keyword, keywords, benchmarks, video_urls,
        content, account_id, agent_id, max_actions, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending')
     RETURNING *`,
    [
      userId,
      name,
      action,
      targetType,
      keywords[0] || null,
      JSON.stringify(keywords),
      JSON.stringify(benchmarks),
      JSON.stringify(videoUrls),
      content || null,
      input.account_id,
      accountRes.rows[0].growth_agent_id || null,
      maxActions,
    ],
  );
  await auditGrowth(userId, 'exposure.create', 'exposure_task', result.rows[0]?.id, {
    action,
    targetType,
    maxActions,
  });
  return { task: result.rows[0] };
}

export async function listGrowthExposureTasks(userId: number) {  const result = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name,
            COUNT(r.id) FILTER (WHERE r.status = 'success')::int AS success_total,
            COUNT(r.id) FILTER (WHERE r.status = 'success' AND r.created_at::date = CURRENT_DATE)::int AS success_today,
            COUNT(r.id) FILTER (WHERE r.status = 'failed' AND r.created_at::date = CURRENT_DATE)::int AS failed_today
     FROM growth_exposure_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
     LEFT JOIN growth_exposure_result r ON r.task_id = t.id
     WHERE t.user_id = $1
     GROUP BY t.id, pa.account_name, ga.name
     ORDER BY t.created_at DESC`,
    [userId],
  );
  return result.rows;
}

export async function getGrowthExposureTaskDetail(userId: number, taskId: number) {
  const taskRes = await query(
    `SELECT t.*, pa.account_name, ga.name AS agent_name
     FROM growth_exposure_task t
     LEFT JOIN platform_auth pa ON pa.id = t.account_id
     LEFT JOIN growth_agent ga ON ga.id = t.agent_id
     WHERE t.id = $1 AND t.user_id = $2`,
    [taskId, userId],
  );
  if (!taskRes.rows[0]) return null;
  const resultRes = await query(
    `SELECT id, action, target_type, target_url, target_user_name, target_user_url,
            target_title, status, error_msg, created_at
     FROM growth_exposure_result
     WHERE user_id = $1 AND task_id = $2
     ORDER BY created_at DESC
     LIMIT 200`,
    [userId, taskId],
  );
  return { task: taskRes.rows[0], results: resultRes.rows };
}

export async function pauseGrowthExposureTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_exposure_task
     SET status = 'paused', updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'running')
     RETURNING *`,
    [taskId, userId],
  );
  if (result.rows[0]) await auditGrowth(userId, 'exposure.pause', 'exposure_task', taskId);
  return result.rows[0] || null;
}

export async function resumeGrowthExposureTask(userId: number, taskId: number) {
  const result = await query(
    `UPDATE growth_exposure_task
     SET status = 'pending', error_msg = NULL, next_run_at = NULL, updated_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status IN ('paused', 'failed')
     RETURNING *`,
    [taskId, userId],
  );
  if (result.rows[0]) await auditGrowth(userId, 'exposure.resume', 'exposure_task', taskId);
  return result.rows[0] || null;
}

export async function deleteGrowthExposureTask(userId: number, taskId: number) {
  const result = await query(
    `DELETE FROM growth_exposure_task
     WHERE id = $1 AND user_id = $2 AND status <> 'running'
     RETURNING id`,
    [taskId, userId],
  );
  if (result.rows[0]) await auditGrowth(userId, 'exposure.delete', 'exposure_task', taskId);
  return Boolean(result.rows[0]);
}

/** 桌面端领取曝光任务（含账号登录态、代理与动作节奏） */
export async function dequeueExposureTask(userId: number, machineId = '') {
  if (machineId) await ensureGrowthDevice(userId, machineId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE growth_exposure_task
       SET status = 'failed', error_msg = COALESCE(error_msg, '执行超时，已自动回收'), updated_at = NOW()
       WHERE status = 'running' AND updated_at < NOW() - INTERVAL '30 minutes'`,
    );
    let deviceAgentId = 0;
    if (machineId) {
      const dev = await client.query(
        `SELECT id, agent_id FROM growth_device
         WHERE user_id = $1 AND machine_id = $2 AND status = 'active' FOR UPDATE`,
        [userId, machineId],
      );
      if (!dev.rows[0]?.agent_id) {
        await client.query('ROLLBACK');
        return null;
      }
      deviceAgentId = Number(dev.rows[0].agent_id);
    }
    const candidate = await client.query(
      `SELECT t.id, t.account_id, pa.platform,
              p.min_interval_sec AS rhythm_min_sec, p.max_interval_sec AS rhythm_max_sec
       FROM growth_exposure_task t
       JOIN platform_auth pa ON pa.id = t.account_id
       LEFT JOIN growth_action_policy p
         ON p.user_id = t.user_id
        AND p.action = CASE t.action
          WHEN 'like' THEN 'expose_like'
          WHEN 'follow' THEN 'expose_follow'
          ELSE 'expose_comment'
        END
       LEFT JOIN growth_action_usage u
         ON u.user_id = t.user_id AND u.account_id = t.account_id
        AND u.action = CASE t.action
          WHEN 'like' THEN 'expose_like'
          WHEN 'follow' THEN 'expose_follow'
          ELSE 'expose_comment'
        END
        AND u.usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
       LEFT JOIN growth_account_guard g ON g.account_id = t.account_id
       WHERE t.user_id = $1
         AND t.status = 'pending'
         AND (t.next_run_at IS NULL OR t.next_run_at <= NOW())
         AND pa.platform_type = 'growth'
         AND COALESCE(pa.health_status, 'normal') = 'normal'
         AND COALESCE(p.enabled, TRUE)
         AND (
           p.active_start IS NULL OR p.active_end IS NULL OR
           CASE WHEN p.active_start <= p.active_end
             THEN (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time BETWEEN p.active_start::time AND p.active_end::time
             ELSE ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time >= p.active_start::time OR (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::time <= p.active_end::time)
           END
         )
         AND COALESCE(u.count, 0) < COALESCE(p.daily_limit, 20)
         AND (g.paused_until IS NULL OR g.paused_until <= NOW())
         AND ($2 = '' OR (
           pa.run_device_id = $2
           AND pa.growth_agent_id = $3
           AND (t.agent_id = $3 OR t.agent_id IS NULL)
         ))
         AND ($2 = '' OR pa.lease_device_id IS NULL OR pa.lease_device_id = $2 OR pa.lease_expires_at < NOW())
       ORDER BY t.created_at ASC
       LIMIT 1
       FOR UPDATE OF t SKIP LOCKED`,
      [userId, machineId, deviceAgentId],
    );
    const cand = candidate.rows[0];
    if (!cand) {
      await client.query('COMMIT');
      return null;
    }
    if (
      cand.account_id &&
      !(await claimAccountForDevice(client, userId, Number(cand.account_id), machineId))
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    const picked = await client.query(
      `UPDATE growth_exposure_task
       SET status = 'running', claimed_at = NOW(), last_run_at = NOW(), error_msg = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [cand.id],
    );
    const accountInfo = await client.query(
      `SELECT pa.account_name, pa.storage_state,
              pp.endpoint AS proxy_endpoint, pp.username AS proxy_username, pp.password AS proxy_password
       FROM platform_auth pa
       LEFT JOIN proxy_pool pp ON pp.id = pa.proxy_id
       WHERE pa.id = $1`,
      [cand.account_id],
    );
    const doneRes = await client.query(
      `SELECT DISTINCT target_url FROM growth_exposure_result
       WHERE task_id = $1 AND status = 'success' AND target_url IS NOT NULL`,
      [cand.id],
    );
    await client.query('COMMIT');
    const row = { ...picked.rows[0], ...(accountInfo.rows[0] || {}) };
    if (!row) return null;
    let proxy = null;
    if (row.proxy_endpoint) {
      let password = row.proxy_password || '';
      try { password = decrypt(password); } catch { /* 兼容明文存量数据 */ }
      proxy = { endpoint: row.proxy_endpoint, username: row.proxy_username || '', password };
    }
    delete row.proxy_password;
    return {
      ...row,
      account_proxy: proxy,
      exclude_urls: doneRes.rows.map((r: any) => r.target_url).filter(Boolean),
      rhythm_min_sec: Number(cand.rhythm_min_sec) || 0,
      rhythm_max_sec: Number(cand.rhythm_max_sec) || 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** 每个曝光动作执行前向云端申请配额（通过后 usage +1） */
export async function claimGrowthExposureAction(userId: number, taskId: number, actionInput?: string) {
  const taskRes = await query(
    `SELECT * FROM growth_exposure_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  const task = taskRes.rows[0];
  if (!task) return { allowed: false as const, reason: '曝光任务不存在' };
  if (task.status !== 'running') return { allowed: false as const, reason: '任务未处于执行中' };
  if (!task.account_id) return { allowed: false as const, reason: '任务缺少执行账号' };
  if (actionInput && String(actionInput) !== String(task.action)) {
    return { allowed: false as const, reason: '动作与任务配置不一致' };
  }
  const action = String(task.action) as GrowthExposureAction;
  const policyKey = EXPOSURE_POLICY_KEY[action];
  if (!policyKey) return { allowed: false as const, reason: '曝光动作不支持' };

  const accountRes = await query(
    `SELECT health_status FROM platform_auth
     WHERE id = $1 AND user_id = $2::text AND platform_type = 'growth'`,
    [task.account_id, String(userId)],
  );
  if (!accountRes.rows[0]) return { allowed: false as const, reason: '执行账号不存在' };
  if ((accountRes.rows[0].health_status || 'normal') !== 'normal') {
    return { allowed: false as const, reason: '账号健康度异常，已停止执行' };
  }

  const guardRes = await query(
    `SELECT 1 FROM growth_account_guard
     WHERE account_id = $1 AND paused_until IS NOT NULL AND paused_until > NOW()
     LIMIT 1`,
    [task.account_id],
  );
  if (guardRes.rows[0]) return { allowed: false as const, reason: '账号风控暂停中，请先人工恢复' };

  const policyRes = await query(
    `SELECT * FROM growth_action_policy WHERE user_id = $1 AND action = $2`,
    [userId, policyKey],
  );
  const def = GROWTH_ACTION_DEFS.find((d) => d.action === policyKey);
  const policy = policyRes.rows[0];
  const enabled = policy ? policy.enabled !== false : def?.enabled !== false;
  if (!enabled) {
    return { allowed: false as const, reason: `「${EXPOSURE_ACTION_LABEL[action]}」动作未启用，请到模块设置启用` };
  }
  const start = policy?.active_start || def?.active_start;
  const end = policy?.active_end || def?.active_end;
  if (!isWithinExposureWindow(start, end)) {
    return { allowed: false as const, reason: '当前不在生效时段，任务将在时段内自动继续' };
  }
  const limit = Math.max(1, Number(policy?.daily_limit ?? def?.daily_limit ?? 20));
  const usageRes = await query(
    `SELECT count FROM growth_action_usage
     WHERE user_id = $1 AND account_id = $2 AND action = $3
       AND usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date`,
    [userId, task.account_id, policyKey],
  );
  const used = Number(usageRes.rows[0]?.count || 0);
  if (used >= limit) {
    return {
      allowed: false as const,
      reason: `今日「${EXPOSURE_ACTION_LABEL[action]}」额度已用完（${used}/${limit}）`,
      used,
      limit,
    };
  }
  await query(
    `INSERT INTO growth_action_usage (user_id, account_id, action, usage_date, count)
     VALUES ($1, $2, $3, (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date, 1)
     ON CONFLICT (user_id, account_id, action, usage_date)
     DO UPDATE SET count = growth_action_usage.count + 1, updated_at = NOW()`,
    [userId, task.account_id, policyKey],
  );
  return { allowed: true as const, used: used + 1, limit, remaining: Math.max(0, limit - used - 1) };
}

export async function completeGrowthExposureTask(
  userId: number,
  taskId: number,
  payload: {
    status?: 'done' | 'failed' | 'paused' | 'partial';
    error_msg?: string;
    results?: Array<{
      action?: string;
      target_url?: string;
      target_user_name?: string;
      target_user_url?: string;
      target_title?: string;
      status?: 'success' | 'failed' | 'skipped';
      error_msg?: string;
    }>;
  },
) {
  const taskRes = await query(
    `SELECT * FROM growth_exposure_task WHERE id = $1 AND user_id = $2`,
    [taskId, userId],
  );
  const task = taskRes.rows[0];
  if (!task) return null;

  const results = Array.isArray(payload.results) ? payload.results.slice(0, 300) : [];
  let successCount = 0;
  let failedCount = 0;
  for (const item of results) {
    const status = item.status === 'failed' ? 'failed' : item.status === 'skipped' ? 'skipped' : 'success';
    if (status === 'success') successCount += 1;
    if (status === 'failed') failedCount += 1;
    await query(
      `INSERT INTO growth_exposure_result
         (user_id, task_id, account_id, action, target_type, target_url,
          target_user_name, target_user_url, target_title, status, error_msg)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        userId,
        taskId,
        task.account_id,
        String(item.action || task.action),
        task.target_type,
        String(item.target_url || '').slice(0, 1000),
        String(item.target_user_name || '').slice(0, 128),
        String(item.target_user_url || '').slice(0, 1000),
        String(item.target_title || '').slice(0, 500),
        status,
        String(item.error_msg || '').slice(0, 500) || null,
      ],
    );
  }

  const requested =
    payload.status === 'failed'
      ? 'failed'
      : payload.status === 'paused'
        ? 'paused'
        : payload.status === 'partial'
          ? 'pending'
          : 'done';
  const errorMsg = String(payload.error_msg || '').slice(0, 500) || null;
  const updated = await query(
    `UPDATE growth_exposure_task
     SET done_count = done_count + $3,
         failed_count = failed_count + $4,
         status = CASE WHEN status = 'running' THEN $5 ELSE status END,
         error_msg = CASE WHEN status = 'running' THEN $6 ELSE error_msg END,
         next_run_at = CASE WHEN status = 'running' AND $5 = 'pending'
           THEN NOW() + INTERVAL '2 minutes' ELSE NULL END,
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [taskId, userId, successCount, failedCount, requested, errorMsg],
  );

  if (task.account_id) {
    const policyKey = EXPOSURE_POLICY_KEY[String(task.action) as GrowthExposureAction];
    if (policyKey) {
      if (successCount > 0) {
        await reportGrowthAccountGuard(userId, Number(task.account_id), policyKey, true).catch(() => {});
      }
      for (const item of results.filter((r) => r.status === 'failed')) {
        await reportGrowthAccountGuard(
          userId,
          Number(task.account_id),
          policyKey,
          false,
          String(item.error_msg || '曝光动作失败'),
        ).catch(() => {});
      }
    }
  }
  return updated.rows[0] || task;
}
