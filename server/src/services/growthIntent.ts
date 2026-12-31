/**
 * 评论意向语义判别引擎（v2.18.0）
 *
 * 目标：解决「单纯命中价格/团购等需求词导致把陈述句、夸赞、吐槽误判为问价」的问题。
 * 三层能力：
 *   1. 行业定制意向例句库（内置多行业模板 + 用户自定义高意向/非意向例句补充）
 *   2. 近义语句识别（同义词/语气词归一 + 字符 n-gram Sørensen-Dice 相似度 + 意图动作短语族）
 *   3. 语气句式判别（区分疑问/祈使行动 vs 陈述体验/价格吐槽/纯夸赞/同行广告）
 *
 * 分级口径（与自动私信配额分配强绑定）：
 *   A 级（80~100）：明确交易/合作/具体业务行动咨询，如「怎么合作？」「怎么卖？」「我想买。」「想咨询一下xx怎么做。」「xx能做吗？」
 *   B 级（45~74） ：有兴趣了解产品效果/质量/参数/地址等，但尚未表达购买或合作动作（默认不抢自动私信配额）
 *   C 级（0~44）  ：纯夸赞、陈述句、价格吐槽、已购买经历分享、同行广告、无关内容
 */
import type { GrowthCommentScore } from './growthRepository';

export interface IntentExamples {
  high: string[];
  mid: string[];
  negative: string[];
}

export interface IntentEngineOptions {
  industry?: string;
  needs?: string;
  customHigh?: string[];
  customNegative?: string[];
}

export interface IntentAnalysisResult extends GrowthCommentScore {
  intentTag: string;
  reason: string;
  highSimilarity: number;
  midSimilarity: number;
}

/* ---------------- 内置行业意向例句库 ---------------- */

const COMMON_HIGH = [
  '怎么合作', '如何合作', '怎么卖', '怎么买', '我想买', '我要买', '想买一套', '想咨询一下怎么做',
  '这个能做吗', '可以做吗', '多少钱', '怎么收费', '什么价格', '报价多少', '求报价', '怎么下单',
  '在哪里买', '哪里可以买到', '求链接', '购买链接', '怎么加盟', '怎么代理', '加盟费多少', '代理政策',
  '接不接单', '支持定制吗', '怎么联系你们', '联系方式多少', '电话多少', '怎么预约', '发一份报价给我',
  '发资料给我看看', '需要一份资料', '帮我算一下价格', '批量采购什么价', '能批发吗', '合作流程是什么',
  '想咨询一下价格', '想做这个生意怎么弄', '怎么订', '怎么拍', '求购', '可以做批发吗', '能开发票吗多少钱',
];

const COMMON_MID = [
  '效果怎么样', '好用吗', '质量怎么样', '耐用吗', '是什么原理', '适合什么人用', '适合家用吗',
  '在哪里有店', '地址在哪里', '怎么去店里', '营业时间几点', '怎么使用的', '有什么型号', '有哪些规格',
  '和别的比哪个好', '售后怎么样', '保修多久', '保质期多久', '成分安全吗', '是什么材质的', '耗电量大吗',
  '声音大不大', '占地面积多大', '一天产量多少', '操作流程复杂吗', '需要几个人操作',
];

const COMMON_NEGATIVE = [
  '这价格太贵了吧', '价格好贵', '真心不便宜', '太贵了买不起', '这么贵谁买啊', '价格挺实惠的',
  '性价比真高', '价格很良心', '我之前买过挺好的', '已经买过了不错', '用过了感觉很好', '太好看了吧',
  '看着真不错', '支持主播', '哈哈哈哈哈笑死', '学到了涨知识了', '我家就是卖这个的', '厂家直销找我',
  '需要货源的可以找我', '专业批发源头工厂', '纯路过看看', '前排打卡', '给主播点个赞', '这个价格还可以接受吗',
];

export const INDUSTRY_PRESETS: Array<{ key: string; matchWords: string[]; label: string; high: string[]; mid: string[]; negative: string[] }> = [
  {
    key: 'general',
    matchWords: [],
    label: '通用全行业',
    high: COMMON_HIGH,
    mid: COMMON_MID,
    negative: COMMON_NEGATIVE,
  },
  {
    key: 'food',
    matchWords: ['餐饮', '美食', '团购', '奶茶', '火锅', '烘焙', '糕点', '小吃', '烧烤', '中餐', '连锁', '门店', '食品'],
    label: '餐饮 / 本地生活 / 食品',
    high: ['团购券怎么买', '套餐多少钱', '怎么预订包间', '门店地址在哪里怎么去', '可以外送吗', '外卖怎么点', '有代金券吗怎么领', '加盟一家店多少钱', '开店加盟条件', '想订一桌怎么订', '批发糕点怎么拿货', '可以定制礼盒吗'],
    mid: ['几点开门', '营业到几点', '停车方便吗', '人均消费多少', '辣不辣', '分量足不足', '有没有儿童餐', '可以自带酒水吗'],
    negative: ['看起来好好吃馋死了', '上次去吃过味道不错', '价格很亲民', '太远了去不了', '我家楼下就有'],
  },
  {
    key: 'machinery',
    matchWords: ['机械', '设备', '烘干', '工业', '机器', '生产', '加工', '制造', '机电', '自动化', '包装'],
    label: '机械 / 工业设备 / 加工制造',
    high: ['设备多少钱一台', '这台机器怎么卖', '一天能处理多少斤', '厂家直销电话多少', '支持定制尺寸吗', '上门安装调试吗', '能寄样品试机吗', '最小起订量多少台', '怎么代理你们设备', '发一份设备参数和报价', '想做烘干房怎么配置'],
    mid: ['耗电量一小时多少度', '用什么材质的钢材', '机器质保几年', '售后维修方便吗', '占地面积要多少平方', '操作要不要专人'],
    negative: ['电费肯定很贵', '这机器看着就贵', '我们厂以前买过', '设备价格水分大'],
  },
  {
    key: 'bizservice',
    matchWords: ['商标', '财税', '注册', '法律', '知识产权', '工商', '记账', '代办', '专利', '版权', '资质', '认证', '企业服务'],
    label: '企业服务 / 财税 / 商标知产',
    high: ['注册商标多少钱', '商标注册怎么办理', '多久能下证', '代办需要什么资料', '你们能代办吗', '代理记账怎么收费', '注销公司多少钱', '怎么办营业执照', '能做加急吗', '怎么联系你们顾问'],
    mid: ['办理流程复杂吗', '需要法人到场吗', '通过率大概多少', '后续还有什么费用', '异地可以办理吗'],
    negative: ['自己办不花钱', '我之前找别家办过', '太贵了网上才几十块'],
  },
  {
    key: 'building',
    matchWords: ['装修', '建材', '家具', '定制', '门窗', '瓷砖', '地板', '卫浴', '灯饰', '全屋'],
    label: '装修 / 建材 / 家居定制',
    high: ['全屋定制多少钱一平', '上门量尺收费吗', '怎么预约看样', '包工包料什么价', '能做效果图吗', '怎么联系设计师报价', '门窗怎么计价', '支持异地发货安装吗'],
    mid: ['用的什么板材环保吗', '工期大概多少天', '有几种颜色可选', '五金件是什么牌子'],
    negative: ['装修水太深了', '我家去年装完花了二十万', '这个风格不好看'],
  },
  {
    key: 'edu',
    matchWords: ['教育', '培训', '课程', '招生', '学校', '技能', '考证'],
    label: '教育 / 培训 / 课程',
    high: ['课程怎么报名', '学费多少钱', '怎么预约试听课', '零基础可以学吗', '学完包就业吗', '怎么咨询课程安排', '现在报名有优惠吗'],
    mid: ['一期学多久', '上课时间怎么安排', '线上还是线下上课', '考试难不难'],
    negative: ['学费太贵了', '学过感觉一般', '免费的教程大把'],
  },
  {
    key: 'beauty',
    matchWords: ['美业', '美容', '医美', '护肤', '养生', '美甲', '美发', '皮肤'],
    label: '美业 / 护肤 / 养生',
    high: ['这个项目怎么收费', '怎么预约到店', '做一次多少钱', '办卡多少钱', '怎么加盟开店', '产品怎么拿货代理'],
    mid: ['效果维持多久', '有没有恢复期', '敏感肌能做吗', '用的什么品牌产品'],
    negative: ['做一次太贵了吧', '我做过没什么效果', '智商税罢了'],
  },
];

export function normalizeIntentText(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // 常见口语同义归一，提升近义匹配鲁棒性
    .replace(/咋卖/g, '怎么卖').replace(/咋买/g, '怎么买').replace(/咋样/g, '怎么样').replace(/咋合作/g, '怎么合作')
    .replace(/啥价/g, '什么价格').replace(/啥钱/g, '多少钱').replace(/啥子/g, '什么')
    .replace(/[多少]*米/g, (m) => (m.includes('米') ? '钱' : m)) // 「多少米」「几米」→ 多少钱语境
    .replace(/[吧呢啊呀嘛啦哦哟~～\s]/g, '')
    .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
}

function bigramDice(a: string, b: string): number {
  const sa = normalizeIntentText(a);
  const sb = normalizeIntentText(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sa.length === 1 || sb.length === 1) return sa === sb ? 1 : (sa.includes(sb) || sb.includes(sa) ? 0.5 : 0);
  // 子串包含加权（短句被长句完整包含且长度差不大时视为强近义）
  if (sa.length >= 3 && sb.includes(sa)) return Math.max(0.72, (sa.length + 2) / (sb.length + 2));
  if (sb.length >= 3 && sa.includes(sb)) return Math.max(0.72, (sb.length + 2) / (sa.length + 2));

  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ga = grams(sa), gb = grams(sb);
  let inter = 0;
  for (const [g, c] of ga.entries()) inter += Math.min(c, gb.get(g) || 0);
  const denom = (sa.length - 1) + (sb.length - 1);
  const dice = denom > 0 ? (2 * inter) / denom : 0;
  // 融合部分字符集合重合率，兼顾语序颠倒的近义问句（如「多少钱一台」vs「一台多少钱」）
  const setA = new Set(sa.split('')), setB = new Set(sb.split(''));
  let charInter = 0;
  setA.forEach((ch) => { if (setB.has(ch)) charInter++; });
  const charJaccard = charInter / (new Set([...setA, ...setB]).size || 1);
  return dice * 0.75 + charJaccard * 0.25;
}

function maxSimilarity(text: string, examples: string[]): { score: number; best: string } {
  let best = 0, bestEx = '';
  for (const ex of examples) {
    const s = bigramDice(text, ex);
    if (s > best) { best = s; bestEx = ex; }
  }
  return { score: best, best: bestEx };
}

/** 根据任务行业与需求描述合并「通用 + 行业专用 + 用户自定义」有效例句库 */
export function resolveIntentLibrary(opts?: IntentEngineOptions): { label: string; high: string[]; mid: string[]; negative: string[] } {
  const ind = String(opts?.industry || '').trim();
  const needs = String(opts?.needs || '').trim();
  const ctx = ind + ' ' + needs;
  const high = [...COMMON_HIGH];
  const mid = [...COMMON_MID];
  const negative = [...COMMON_NEGATIVE];
  let label = '通用全行业';
  for (const p of INDUSTRY_PRESETS) {
    if (p.key === 'general') continue;
    if (p.matchWords.some((w) => w && ctx.includes(w))) {
      label = label === '通用全行业' ? p.label : label;
      for (const x of p.high) if (!high.includes(x)) high.push(x);
      for (const x of p.mid) if (!mid.includes(x)) mid.push(x);
      for (const x of p.negative) if (!negative.includes(x)) negative.push(x);
    }
  }
  // 若明确行业未匹配到内置行业，但自定义了高意向词，归入通用+自定义
  for (const c of opts?.customHigh || []) {
    const t = String(c || '').trim();
    if (t && t.length >= 2 && !high.includes(t)) high.unshift(t);
  }
  for (const c of opts?.customNegative || []) {
    const t = String(c || '').trim();
    if (t && t.length >= 2 && !negative.includes(t)) negative.unshift(t);
  }
  return { label, high: high.slice(0, 120), mid: mid.slice(0, 80), negative: negative.slice(0, 80) };
}

/* ---------------- 语义特征词族 ---------------- */

// 第一人称行动 / 祈使请求（无需问号也是强意向，如「我想买」「求链接」「发报价给我」）
const DIRECT_ACTION_RE = /我想买|我要买|想买|我要订|想订|求购|想加盟|想代理|想合作|想咨询|求.{0,4}链接|求.{0,3}报价|发.{0,4}(给我|一下).{0,8}(报价|资料|链接|价格|样品|案例|方案)|给我.{0,4}(报价|资料|链接|价格)|帮我.{0,4}(报价|算|介绍|安排|推荐|留)|我要.{0,4}(报价|资料|样品|一套|一台|一份)|怎么合作|怎么加盟|怎么代理/;

// 商业直接意向短语族（必须出现在疑问句或非陈述语境才算 A 级）
const TRADE_INTENT_PATTERNS: Array<{ tag: string; re: RegExp; base: number; hint: string }> = [
  { tag: '询价问价', re: /多少钱|什么价|啥价|什么价格|怎么收费|如何收费|报价|价位|价格是多少|费用多少|怎么算钱|贵不贵|怎么卖|怎么买|如何购买|怎么订购|怎么订|怎么拍|在哪买|哪里买|哪里可以买到|购买渠道|能便宜|便宜点|便宜些|优惠点|能少点|能少吗|打折吗|有折扣吗|优惠吗/, base: 91, hint: '看到您咨询价格，方便说下具体需求或规格吗？我给您算一份准确的报价～' },
  { tag: '合作加盟', re: /怎么合作|如何合作|合作方式|怎么加盟|如何加盟|加盟费|怎么代理|如何代理|代理政策|拿货政策|招商政策|合作流程|怎么代理你们/, base: 92, hint: '看到您想了解合作方式，方便说下您的合作方向吗？我给您介绍下合作政策～' },
  { tag: '购买行动', re: /怎么下单|下单方式|购买方式|求链接|要链接|链接发|团购怎么买|怎么买券|怎么团购|预订|订位|订房/, base: 90, hint: '看到您想下单购买，方便说下需要的规格或数量吗？我给您指引最优惠的方式～' },
  { tag: '业务可行性', re: /能做吗|可以做吗|能不能做|能做.{1,10}吗|可以.{1,8}吗|接不接|接.{0,6}(?:单|活|业务|订单)|承接吗|做不做|卖不卖|外[地省].{0,6}(?:做|接|发|送|卖)|(?:做|接|发)外[地省]|支持定制吗|能定制吗|怎么弄|怎么做|如何操作|怎么办理|怎么办|有没有.{0,10}(?:做|卖|出|生产|供应)|有.{0,6}(?:做|卖)(?:这|这个)?的|谁家.{0,4}(?:卖|做|有)/, base: 87, hint: '看到您问能不能做/怎么操作，方便说下您的具体情况吗？我帮您看下是否适合～' },
  { tag: '联系咨询', re: /怎么联系|联系方式|电话多少|微信号|加个?微|留个?(?:微|v|联系方式|电话)|留一下?(?:微信|联系方式|电话)|发私信|私信你|咨询一下|咨询下|了解.*(?:合作|价格|加盟|代理|费用)/, base: 89, hint: '看到您想进一步咨询，您主要想了解哪方面呢？我直接在这里给您详细解答～' },
];

const QUESTION_RE = /[?？]|怎么|怎样|如何|多少|几钱|几块|什么价|啥价|哪里|哪儿|哪家|哪个|啥|咋|吗|能否|能不能|可不可以|有没有|行不行|接不接|做不做|卖不卖|靠不靠谱|好不好|值不值|要不要|正不正规|管不管用|耐不耐用|环不环保|发不发货|送不送货|包不包|可不可靠|可不可靠|可否|呢$/;
const PRICE_TALK_RE = /太贵|好贵|真贵|贼贵|贵了|价格贵|价格偏高|不便宜|太便宜|实惠|划算|性价比|良心价|白菜价|价格美丽|价格亲民|智商税|很便宜/;
const EXPERIENCE_RE = /买过|已买|入手|用过|体验过|吃过了|做过了|在他家|找过他家|之前买|上个月买|去年买/;
const PRAISE_CHAT_RE = /哈哈|笑死|666|支持|真不错|好看|漂亮|点赞|收藏|学到了|涨知识|路过|前排|沙发|yyds|牛啊|厉害|不错哦|看着.*不错|馋/;
const AD_PROMO_RE = /(?:厂家直销|源头工厂|一手货源|专业承接).*(?:找我|联系|加)|需要.{1,8}(?:货源|设备|服务).*(?:找我|私信)|我家就是.*|我是做.{1,8}的.*(?:联系|优惠)/;

export function analyzeSemanticIntent(content: string, opts?: IntentEngineOptions): IntentAnalysisResult {
  const raw = String(content || '').trim();
  const norm = normalizeIntentText(raw);
  const lib = resolveIntentLibrary(opts);
  const needsWords = extractNeedTokens(opts?.needs || '');
  const needHit = needsWords.filter((w) => norm.includes(normalizeIntentText(w)));

  const make = (score: number, level: 'A' | 'B' | 'C', intentTag: string, reason: string, openingHint: string, matchedExtra: string[] = []): IntentAnalysisResult => {
    const opening = buildOpeningByTag(intentTag, openingHint, raw);
    return {
      score: Math.max(0, Math.min(100, Math.round(score))),
      level,
      matched: Array.from(new Set([intentTag, ...matchedExtra])).slice(0, 8),
      summary: `${intentTag}｜${reason}`,
      opening,
      intentTag,
      reason,
      highSimilarity: 0,
      midSimilarity: 0,
    };
  };

  if (!norm) {
    return make(5, 'C', '无效内容', '内容为空或仅含符号表情', '');
  }

  // 0) 同行广告/自我推销最优先排除
  if (AD_PROMO_RE.test(raw) && !/怎么|多少|吗|？/.test(raw)) {
    return make(12, 'C', '同行推销/广告', '句子主语为自我推销或招商广告而非客户提问', '');
  }

  // 1) 语气形态识别：疑问/祈使 vs 陈述感叹
  const hasQ = QUESTION_RE.test(raw) || QUESTION_RE.test(norm);
  const hasDirect = DIRECT_ACTION_RE.test(norm) || DIRECT_ACTION_RE.test(raw);

  // 2) 负向语义陷阱判别（陈述/吐槽/体验/夸赞）：即便含价格词也不能判 A
  const explicitAskPrice = /怎么卖|怎么收费|什么价|多少(钱|米)|报价(多少|怎么)|询价|贵不贵|便宜点|便宜些|能便宜|便宜吗|优惠点|优惠吗|折扣|价位.*(?:多少|怎样)|(?:价格|费用|价钱).*(?:多少|怎么|如何|吗|？|\?)/.test(norm) || (/多少钱|怎么卖|报价/.test(raw) && /[?？]|吗/.test(raw));

  if (PRICE_TALK_RE.test(raw) && !explicitAskPrice && !/我想买|我要买|怎么买/.test(raw)) {
    return make(18, 'C', '价格吐槽/陈述', '虽含价格相关词，但整句是嫌贵或评价性价比的陈述/感叹句，并非询价', '');
  }
  if (EXPERIENCE_RE.test(raw) && !hasQ && !hasDirect) {
    return make(20, 'C', '已购体验陈述', '评论在陈述自己已购买/使用过的经历，不是当前询盘意向', '');
  }
  if (PRAISE_CHAT_RE.test(raw) && !hasDirect && !explicitAskPrice && !/能做吗|怎么合作|怎么做/.test(raw)) {
    // 纯夸赞/聊天灌水：只有未带商业疑问时才判 C
    if (!hasQ) return make(15, 'C', '纯夸赞/互动闲聊', '语义为夸赞或互动感叹，无购买或合作咨询意图', '');
  }

  // 3) 自定义/库反例近义判定（防止语义高度贴近非意向句）
  const negSim = maxSimilarity(raw, opts?.customNegative?.length ? opts.customNegative : lib.negative);
  const libNegSim = opts?.customNegative?.length ? maxSimilarity(raw, lib.negative) : negSim;
  const finalNegSim = Math.max(negSim.score, libNegSim.score);
  if (finalNegSim >= 0.72 && !hasDirect) {
    return make(22, 'C', '近义非意向句', `与反例库「${(negSim.best || '')}」高度相似（${Math.round(finalNegSim * 100)}%），语义非直接需求`, '');
  }

  // 4) A 级：第一人称明确行动/祈使（如「我想买」「想咨询一下怎么做」无需问号）
  if (hasDirect) {
    const strong = /我想买|我要买|求购|求链接|怎么合作/.test(raw);
    const score = (strong ? 95 : 89) + (needHit.length ? 3 : 0);
    const tag = /合作|加盟|代理/.test(raw) ? '合作加盟意向' : /怎么做|怎么弄|做吗|可行性/.test(raw) ? '具体业务咨询' : '直接购买/咨询意向';
    return make(score, 'A', tag, '含明确第一人称需求或行动指令，语义为直接咨询/购买意向', '方便说下您的具体需求吗？我给您详细介绍一下～', needHit.slice(0, 2));
  }

  // 5) A 级：疑问句 + 商业意向短语族（语义判定是「在问」而不是「在说」）
  const qMatch = maxSimilarity(raw, lib.high);
  const mMatch = maxSimilarity(raw, lib.mid);
  let bestTrade: { tag: string; base: number; hint: string } | null = null;
  for (const p of TRADE_INTENT_PATTERNS) {
    if (p.re.test(raw) || p.re.test(norm)) {
      if (!bestTrade || p.base > bestTrade.base) bestTrade = p;
    }
  }

  if (bestTrade && (hasQ || hasDirect || /怎么|如何|多少|哪里|能否|吗|求|呗$|吧$/.test(raw))) {
    // 若同时高度贴近非意向例句（如「这个价格还可以接受吗」本身偏犹豫询问，但仍属于问价可留 A 下限）
    let score = bestTrade.base + (qMatch.score >= 0.55 ? 4 : 0) + (needHit.length ? 2 : 0);
    score = Math.min(99, Math.max(82, score));
    const r = make(score, 'A', bestTrade.tag, `疑问句式「${bestTrade.tag}」${qMatch.score >= 0.5 ? `，近义匹配高意向例句（${Math.round(qMatch.score * 100)}%）` : ''}，表达明确咨询/交易意向`, bestTrade.hint, needHit.slice(0, 2));
    r.highSimilarity = qMatch.score;
    r.midSimilarity = mMatch.score;
    return r;
  }

  // 6) 行业/需求高度近义但语气稍弱（如只发了 3 个字「多少钱」已被上面覆盖；这里处理与 high 例句相似度极高的短句）
  if (qMatch.score >= 0.62 && hasQ) {
    const score = Math.min(90, Math.round(80 + qMatch.score * 10));
    const r = make(score, 'A', '高意向近义句', `与行业高意向例句「${qMatch.best}」近义相似度 ${Math.round(qMatch.score * 100)}%`, '看到您的留言，方便说下具体想了解的内容吗？我详细给您介绍下～', needHit.slice(0, 2));
    r.highSimilarity = qMatch.score;
    return r;
  }

  // 7) B 级：兴趣了解类疑问（效果/质量/参数/地址等），不抢自动私信配额
  if (hasQ && (mMatch.score >= 0.42 || /地址|在哪|怎么去|营业|几点|效果|质量|好用|耐用|怎么样|哪个好|区别|型号|尺寸|材料|保质期|原理|成分|耗电|功率|产量|质保|售后|靠谱|口碑|反馈/.test(raw))) {
    const score = Math.min(74, Math.max(50, Math.round(50 + mMatch.score * 20)));
    const r = make(score, 'B', '了解期兴趣咨询', '用户在咨询效果、参数或使用细节，有兴趣但尚未表达购买/合作动作', '您问的这点我可以给您详细说说，方便讲下您主要在什么场景用吗？');
    r.midSimilarity = mMatch.score;
    r.highSimilarity = qMatch.score;
    return r;
  }

  // 8) C 级兜底：含有行业/需求词但属陈述句（如「这个价格不错」「我们厂有台烘干机」）
  if (needHit.length > 0 || mMatch.score >= 0.35 || /价格|团购|设备|安装|定制/.test(raw)) {
    if (hasQ) return make(35, 'C', '泛疑问未明确求购', '虽带疑问语气，但未明确指向购买、合作或具体业务动作，暂不占用私信配额', '');
    return make(28, 'C', '陈述/弱相关提及', '虽提及相关词汇，但整句为陈述语气而非提问或求购行动', '');
  }

  return make(12, 'C', '低相关/无明确意向', '未识别到与目标业务相关的明确咨询或购买意向', '');
}

function extractNeedTokens(needs: string): string[] {
  const words = ['价格', '团购', '套餐', '加盟', '代理', '批发', '定制', '厂家', '设备', '安装', '上门', '预约', '注册', '商标', '代办', '课程', '合作'];
  const r = words.filter((w) => needs.includes(w));
  for (const seg of needs.split(/[\s,，、;；]+/)) {
    const s = seg.trim();
    if (s.length >= 2 && s.length <= 6 && !r.includes(s)) r.push(s);
  }
  return r.slice(0, 5);
}

function buildOpeningByTag(tag: string, fallbackHint: string, comment: string): string {
  const short = comment.replace(/\s+/g, '').slice(0, 12);
  const hints: Record<string, string> = {
    '询价问价': `您好，看到您问「${short}」，方便说下您需要的具体规格或数量吗？我给您算个准价～`,
    '合作加盟': `您好，看到您想咨询合作，方便说下您所在的地区和合作方向吗？我给您发下合作政策～`,
    '购买行动': `您好，看到您想下单，请问需要几份/什么规格呢？我发您购买方式～`,
    '业务可行性': `您好，看到您问能不能做，您具体是要做什么场景/用途呢？我帮您确认下～`,
    '联系咨询': `您好，看到您留言咨询，您最想先了解价格还是方案细节呢？我直接给您讲清楚～`,
  };
  return (hints[tag] || fallbackHint || `您好，看到您留言「${short}」，方便说下具体需求吗？我给您详细解答～`).slice(0, 90);
}
