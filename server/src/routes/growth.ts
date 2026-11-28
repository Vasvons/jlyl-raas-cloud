/**
 * 聚量AI获客 · 浏览器闭环 API（v1）
 *
 * 所有接口均需登录；桌面端 Growth Worker 通过本地代理（/jlyl/growth/worker/*）调用。
 */
import { Router, Request, Response } from 'express';
import { authMiddleware } from '../auth';
import {
  listGrowthAccounts,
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
    const { name, target_type, target_url, keyword, account_id, max_comments } = req.body || {};
    if (!name || !String(name).trim()) return fail(res, '请填写任务名称');
    if ((target_type || 'video') === 'video' && !target_url) return fail(res, '请填写目标视频链接');
    if (target_type === 'keyword' && !keyword) return fail(res, '请填写监控关键词');
    const task = await createCommentTask(userId, {
      name: String(name).trim(),
      target_type,
      target_url,
      keyword,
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
