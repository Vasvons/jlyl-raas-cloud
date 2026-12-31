/**
 * 任务计划卡片共享类型与节点白名单（纯常量，无依赖，避免模块循环引用）
 *
 * 所有计划统一使用综合任务的节点模式（growth_comprehensive_node）配置与执行：
 *  - comprehensive 综合任务：全部节点类型
 *  - warmup 养号计划：内容生产、矩阵发布、公域曝光（刷视频与评论点赞互动）
 *  - content 内容运营：内容生产、矩阵发布、评论维护（评论截流/评论互动）、引流动作（公域曝光）
 *  - customer 获客计划：评论截流、公域曝光、私信值守、微信承接完整链路
 */

export type PlanType = 'comprehensive' | 'warmup' | 'content' | 'customer';

export type NodeStage =
  | 'content_produce'
  | 'publish'
  | 'comment'
  | 'exposure'
  | 'dm_watch'
  | 'wecom_reception'
  | 'wecom_ops';

export const PLAN_TYPE_LABELS: Record<PlanType, string> = {
  comprehensive: '综合任务',
  warmup: '养号计划',
  content: '内容运营',
  customer: '获客计划',
};

export const PLAN_TYPE_DEFAULT_CATEGORY: Record<PlanType, string> = {
  comprehensive: '综合计划',
  warmup: '养号计划',
  content: '内容运营',
  customer: '获客计划',
};

export const PLAN_TYPE_ALLOWED_STAGES: Record<PlanType, NodeStage[]> = {
  comprehensive: ['content_produce', 'publish', 'comment', 'exposure', 'dm_watch', 'wecom_reception', 'wecom_ops'],
  warmup: ['content_produce', 'publish', 'exposure'],
  content: ['content_produce', 'publish', 'comment', 'exposure'],
  customer: ['comment', 'exposure', 'dm_watch', 'wecom_reception'],
};

export const NODE_STAGE_LABELS: Record<NodeStage, string> = {
  content_produce: '内容生产',
  publish: '矩阵发布',
  comment: '评论截流',
  exposure: '公域曝光',
  dm_watch: '私信值守',
  wecom_reception: '微信承接',
  wecom_ops: '微信日常运营',
};

export function normalizePlanType(raw: any): PlanType {
  const s = String(raw || '').trim();
  if (s === 'warmup' || s === 'content' || s === 'customer') return s;
  return 'comprehensive';
}
