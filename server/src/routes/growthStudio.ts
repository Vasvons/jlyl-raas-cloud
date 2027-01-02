/**
 * 聚量AI获客 — 内容生产 + 矩阵发布 + 专属代理池 路由（v2.25.0 独立模块内闭环）
 * 挂载于 routes/growth.ts 的 authMiddleware 之后，共享模块订阅校验中间件。
 */
import { Router, Request, Response } from 'express';
import net from 'net';
import { query } from '../db';
import { encrypt, decrypt } from '../utils/crypto';
import {
  listGrowthMaterials,
  upsertGrowthMaterial,
  updateGrowthMaterial,
  deleteGrowthMaterial,
  generateGrowthStoryboard,
  generateGrowthArticleTask,
  reportGrowthContentTask,
  createOrUpdateVideoTask,
  updateGrowthContentArticle,
  listGrowthPublishBatches,
  getGrowthPublishBatchDetail,
  createGrowthPublishBatch,
  updateGrowthPublishBatchAction,
  retryGrowthPublishItem,
  transferGrowthPublishItem,
  dequeueGrowthPublishItem,
  completeGrowthPublishItem,
} from '../services/growthStudio';

const router = Router();

function uid(req: Request): number {
  return Number((req as any).user?.id || 0);
}
function mid(req: Request): string {
  const q = req.query?.machine_id || req.body?.machine_id || (req.headers['x-device-id'] as string);
  return q ? String(q).slice(0, 128) : '';
}
function ok(res: Response, data: any) {
  res.json({ code: 200, data });
}
function bad(res: Response, err: any, status = 400) {
  res.status(status).json({ code: status, message: err?.message || String(err) });
}

/* ==================== 聚量AI获客专属代理池（owner_module = 'growth'） ==================== */

router.get('/proxies', async (req, res) => {
  try {
    const r = await query(
      `SELECT id, name, provider, proxy_type, region, endpoint, username, is_active, last_check_ok, last_check_latency, last_check_at, remark, created_at
       FROM proxy_pool
       WHERE user_id = $1 AND owner_module = 'growth'
       ORDER BY id DESC`,
      [String(uid(req))],
    );
    ok(res, r.rows);
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/proxies', async (req, res) => {
  try {
    const { name, endpoint, username, password, provider, proxy_type, region, remark } = req.body || {};
    if (!name || !endpoint) return bad(res, '代理名称与地址（host:port）必填');
    const r = await query(
      `INSERT INTO proxy_pool
         (user_id, name, provider, proxy_type, region, endpoint, username, password, is_active, remark, owner_module)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,'growth')
       RETURNING id, name, endpoint`,
      [
        String(uid(req)),
        String(name).slice(0, 100),
        String(provider || 'custom'),
        String(proxy_type || 'static'),
        String(region || ''),
        String(endpoint).trim(),
        String(username || ''),
        password ? encrypt(String(password)) : '',
        String(remark || ''),
      ],
    );
    ok(res, r.rows[0]);
  } catch (e: any) { bad(res, e, 500); }
});

router.put('/proxies/:id', async (req, res) => {
  try {
    const userId = String(uid(req));
    const pid = Number(req.params.id);
    const cur = await query(`SELECT id FROM proxy_pool WHERE id=$1 AND user_id=$2 AND owner_module='growth'`, [pid, userId]);
    if (!cur.rows[0]) return bad(res, '代理不存在', 404);
    const b = req.body || {};
    const pwd = b.password ? encrypt(String(b.password)) : null;
    await query(
      `UPDATE proxy_pool
       SET name = COALESCE($3, name),
           endpoint = COALESCE($4, endpoint),
           username = COALESCE($5, username),
           password = COALESCE($6, password),
           is_active = COALESCE($7, is_active),
           remark = COALESCE($8, remark)
       WHERE id=$1 AND user_id=$2`,
      [pid, userId, b.name ?? null, b.endpoint ?? null, b.username ?? null, pwd, b.is_active ?? null, b.remark ?? null],
    );
    ok(res, { updated: true });
  } catch (e: any) { bad(res, e, 500); }
});

router.delete('/proxies/:id', async (req, res) => {
  try {
    const pid = Number(req.params.id);
    const userId = String(uid(req));
    const cur = await query(`SELECT id FROM proxy_pool WHERE id=$1 AND user_id=$2 AND owner_module='growth'`, [pid, userId]);
    if (!cur.rows[0]) return bad(res, '代理不存在', 404);
    await query(`UPDATE platform_auth SET proxy_id = NULL WHERE proxy_id = $1 AND user_id = $2::text`, [pid, userId]).catch(() => {});
    await query(`DELETE FROM proxy_pool WHERE id=$1 AND user_id=$2 AND owner_module='growth'`, [pid, userId]);
    ok(res, { deleted: true });
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/proxies/:id/check', async (req, res) => {
  try {
    const r = await query(
      `SELECT endpoint, username, password FROM proxy_pool WHERE id=$1 AND user_id=$2 AND owner_module='growth'`,
      [Number(req.params.id), String(uid(req))],
    );
    if (!r.rows[0]) return bad(res, '代理不存在', 404);
    let pwd = r.rows[0].password || '';
    try { if (pwd) pwd = decrypt(pwd); } catch { /* ignore */ }
    const start = Date.now();
    const reachable = await new Promise<boolean>((resolve) => {
      try {
        const sock = new net.Socket();
        sock.setTimeout(5000);
        const host = String(r.rows[0].endpoint).split(':')[0];
        const port = Number(String(r.rows[0].endpoint).split(':')[1] || 80);
        sock.connect(port, host, () => { sock.destroy(); resolve(true); });
        sock.on('error', () => { sock.destroy(); resolve(false); });
        sock.on('timeout', () => { sock.destroy(); resolve(false); });
      } catch { resolve(false); }
    });
    const latency = Date.now() - start;
    await query(`UPDATE proxy_pool SET last_check_ok=$1, last_check_latency=$2, last_check_at=NOW() WHERE id=$3`, [reachable, latency, Number(req.params.id)]).catch(() => {});
    ok(res, { ok: reachable, latency_ms: latency });
  } catch (e: any) { bad(res, e, 500); }
});

/** 获客账号绑定/解绑代理（严格校验账号属于 growth 池且代理属于本用户 growth 池） */
router.put('/accounts/:id/proxy', async (req, res) => {
  try {
    const accountId = Number(req.params.id);
    const userId = uid(req);
    const proxyId = req.body?.proxy_id ? Number(req.body.proxy_id) : null;
    const acc = await query(
      `SELECT id FROM platform_auth WHERE id=$1 AND user_id=$2::text AND platform_type='growth'`,
      [accountId, String(userId)],
    );
    if (!acc.rows[0]) return bad(res, '获客账号不存在', 404);
    if (proxyId) {
      const p = await query(
        `SELECT id FROM proxy_pool WHERE id=$1 AND user_id=$2 AND owner_module='growth'`,
        [proxyId, String(userId)],
      );
      if (!p.rows[0]) return bad(res, '所选代理不在聚量AI获客专属代理池中', 400);
    }
    await query(`UPDATE platform_auth SET proxy_id=$1 WHERE id=$2`, [proxyId, accountId]);
    ok(res, { account_id: accountId, proxy_id: proxyId });
  } catch (e: any) { bad(res, e, 500); }
});

/* ==================== 素材库元数据 ==================== */

router.get('/materials', async (req, res) => {
  try {
    ok(res, await listGrowthMaterials(uid(req), req.query.tag ? String(req.query.tag) : undefined));
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/materials', async (req, res) => {
  try {
    if (Array.isArray(req.body?.items)) {
      const saved = [];
      for (const item of req.body.items) saved.push(await upsertGrowthMaterial(uid(req), item));
      return ok(res, saved);
    }
    ok(res, await upsertGrowthMaterial(uid(req), req.body || {}));
  } catch (e: any) { bad(res, e); }
});

router.put('/materials/:id', async (req, res) => {
  try {
    const row = await updateGrowthMaterial(uid(req), Number(req.params.id), req.body || {});
    if (!row) return bad(res, '素材不存在', 404);
    ok(res, row);
  } catch (e: any) { bad(res, e); }
});

router.delete('/materials/:id', async (req, res) => {
  try {
    const done = await deleteGrowthMaterial(uid(req), Number(req.params.id));
    if (!done) return bad(res, '素材不存在', 404);
    ok(res, { deleted: true });
  } catch (e: any) { bad(res, e); }
});

/* ==================== 内容生产（AI 脚本 / 渲染回写 / 图文生成） ==================== */

router.post('/content-tasks/video', async (req, res) => {
  try {
    ok(res, await createOrUpdateVideoTask(uid(req), req.body || {}));
  } catch (e: any) { bad(res, e); }
});

router.post('/content-tasks/generate-storyboard', async (req, res) => {
  try {
    ok(res, await generateGrowthStoryboard(uid(req), req.body || {}));
  } catch (e: any) { bad(res, e, 502); }
});

router.post('/content-tasks/generate-article', async (req, res) => {
  try {
    ok(res, await generateGrowthArticleTask(uid(req), req.body || {}));
  } catch (e: any) { bad(res, e, 502); }
});

router.put('/content-tasks/:id', async (req, res) => {
  try {
    const row = await updateGrowthContentArticle(uid(req), Number(req.params.id), req.body || {});
    if (!row) return bad(res, '内容任务不存在', 404);
    ok(res, row);
  } catch (e: any) { bad(res, e); }
});

router.post('/content-tasks/:id/report', async (req, res) => {
  try {
    const row = await reportGrowthContentTask(uid(req), Number(req.params.id), req.body || {});
    if (!row) return bad(res, '内容任务不存在', 404);
    ok(res, row);
  } catch (e: any) { bad(res, e); }
});

/* ==================== 矩阵发布批次与明细 ==================== */

router.get('/publish-tasks', async (req, res) => {
  try {
    ok(res, await listGrowthPublishBatches(uid(req), req.query.status ? String(req.query.status) : undefined));
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/publish-tasks', async (req, res) => {
  try {
    ok(res, await createGrowthPublishBatch(uid(req), req.body || {}));
  } catch (e: any) { bad(res, e); }
});

router.get('/publish-tasks/:id', async (req, res) => {
  try {
    const detail = await getGrowthPublishBatchDetail(uid(req), Number(req.params.id));
    if (!detail) return bad(res, '发布批次不存在', 404);
    ok(res, detail);
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/publish-tasks/:id/action', async (req, res) => {
  try {
    ok(res, await updateGrowthPublishBatchAction(uid(req), Number(req.params.id), String(req.body?.action || '')));
  } catch (e: any) { bad(res, e); }
});

router.post('/publish-items/:itemId/retry', async (req, res) => {
  try {
    ok(res, await retryGrowthPublishItem(uid(req), Number(req.params.itemId)));
  } catch (e: any) { bad(res, e); }
});

router.post('/publish-items/:itemId/transfer', async (req, res) => {
  try {
    await transferGrowthPublishItem(uid(req), Number(req.params.itemId), Number(req.body?.account_id || 0));
    ok(res, { transferred: true });
  } catch (e: any) { bad(res, e); }
});

/* ==================== 桌面 Worker 出队与结果回写 ==================== */

router.get('/worker/publish-task', async (req, res) => {
  try {
    ok(res, await dequeueGrowthPublishItem(uid(req), mid(req)));
  } catch (e: any) { bad(res, e, 500); }
});

router.post('/worker/publish-item/:itemId/result', async (req, res) => {
  try {
    ok(res, { updated: await completeGrowthPublishItem(uid(req), Number(req.params.itemId), req.body || {}) });
  } catch (e: any) { bad(res, e, 500); }
});

export default router;
