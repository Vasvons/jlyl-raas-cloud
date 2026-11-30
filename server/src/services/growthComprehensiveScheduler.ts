/**
 * v3.0 综合任务调度器
 *
 * 每 60 秒扫描 active 综合任务：
 *  - 循环节点按 next_run_at 到期执行
 *  - 触发节点按条件评估（好友通过 / 线索回信 / 新评论线索）
 */
import { runDueComprehensiveNodes } from './growthComprehensive';

let timer: NodeJS.Timeout | null = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    await runDueComprehensiveNodes();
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
