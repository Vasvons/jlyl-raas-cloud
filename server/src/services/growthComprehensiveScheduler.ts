/**
 * v3.0 综合任务调度器
 *
 * 每 60 秒扫描 active 综合任务：
 *  - 循环节点按 next_run_at 到期执行
 *  - 触发节点按条件评估（好友通过 / 线索回信 / 新评论线索）
 */
import { runDueComprehensiveNodes } from './growthComprehensive';
import { runAllUsersLeadRetentionCleanup, rescheduleAccountMonitorClaims } from './growthRepository';
import { runWecomOpsTick } from './growthWecomDeal';

let timer: NodeJS.Timeout | null = null;
let running = false;
let lastRetentionRunAt = 0;

async function tick() {
  if (running) return;
  running = true;
  try {
    await runDueComprehensiveNodes();
    // 指定账号监控任务：每 60 秒检查一次是否有到达自动巡检周期（默认 24h）的已完成领取记录，重新入队
    try {
      const requeued = await rescheduleAccountMonitorClaims();
      if (requeued > 0) console.log(`[AccountMonitor] ${requeued} 个指定账号巡检任务已按周期重新加入采集队列`);
    } catch (e: any) {
      console.warn('[AccountMonitor] 周期重排异常:', e?.message || e);
    }
    try {
      const r = await runWecomOpsTick();
      if (r.triggered > 0) console.log(`[WecomOps] 本次生成 ${r.triggered} 条微信运营动作`);
    } catch (e: any) {
      console.warn('[WecomOps] 调度异常:', e?.message || e);
    }
    // 线索保留期限自动清理：首次启动延迟约 2 分钟后执行一次，之后每 6 小时执行一次
    const now = Date.now();
    if (lastRetentionRunAt === 0) lastRetentionRunAt = now - 5 * 60 * 1000;
    if (now - lastRetentionRunAt >= 6 * 60 * 60 * 1000) {
      lastRetentionRunAt = now;
      try {
        await runAllUsersLeadRetentionCleanup();
        console.log('[LeadRetention] 周期线索保留期限清理完成');
      } catch (e: any) {
        console.warn('[LeadRetention] 周期清理异常:', e?.message || e);
      }
    }
  } catch (err: any) {
    console.error('[GrowthComprehensive] 调度异常:', err?.message || err);
  } finally {
    running = false;
  }
}

export function startGrowthComprehensiveScheduler() {
  if (timer) return;
  timer = setInterval(() => void tick(), 60_000);
  void tick();
  console.log('[GrowthComprehensive] 综合任务调度器已启动（60s）');
}

export function stopGrowthComprehensiveScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
