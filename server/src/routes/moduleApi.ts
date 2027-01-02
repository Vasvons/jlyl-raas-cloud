/**
 * 门户「API 管理」接口（按模块独立配置 API Key）
 */
import { Router, Request, Response } from 'express';
import { authMiddleware } from '../auth';
import {
  MODULE_API_REGISTRY,
  copyModuleProfile,
  listModuleProfiles,
  testModuleProfile,
  upsertModuleProfile,
} from '../services/moduleApiProfile';

const router = Router();
router.use(authMiddleware);

function getUserId(req: Request): number {
  const user = (req as any).user || {};
  return Number(user.id || 0);
}
function isAdmin(req: Request): boolean {
  const u = (req as any).user || {};
  return u.level === '1' || u.role === 'admin' || u.role === 'super_admin' || Boolean(u.isWorker);
}

router.get('/registry', (_req: Request, res: Response) => {
  res.json({ code: 200, data: MODULE_API_REGISTRY });
});

router.get('/profiles', async (req: Request, res: Response) => {
  try {
    // 默认只返回当前用户自己的配置；管理员可通过 ?user_id= 查询某客户/代理的配置
    let uid = getUserId(req);
    const queryUid = Number(req.query.user_id || 0);
    if (queryUid && queryUid !== uid) {
      if (!isAdmin(req)) return res.status(403).json({ code: 403, message: '仅管理员可查看其他用户的配置' });
      uid = queryUid;
    }
    const moduleCode = req.query.module_code ? String(req.query.module_code) : undefined;
    const data = await listModuleProfiles(uid, moduleCode);
    res.json({ code: 200, data });
  } catch (e: any) {
    res.status(500).json({ code: 500, message: e.message });
  }
});

router.put('/profiles/:moduleCode/:profileType', async (req: Request, res: Response) => {
  try {
    const data = await upsertModuleProfile(getUserId(req), req.params.moduleCode, req.params.profileType, req.body || {});
    res.json({ code: 200, data });
  } catch (e: any) {
    res.status(500).json({ code: 500, message: e.message });
  }
});

router.post('/profiles/:moduleCode/:profileType/test', async (req: Request, res: Response) => {
  try {
    const result = await testModuleProfile(getUserId(req), req.params.moduleCode, req.params.profileType, req.body || {});
    res.json({ code: 200, data: result });
  } catch (e: any) {
    res.status(500).json({ code: 200, data: { ok: false, message: e.message || '测试异常' } });
  }
});

router.post('/profiles/copy', async (req: Request, res: Response) => {
  try {
    const toModule = String(req.body?.to_module_code || '').trim();
    if (!toModule) return res.status(400).json({ code: 400, message: '缺少 to_module_code' });
    const data = await copyModuleProfile(getUserId(req), toModule, req.body || {});
    res.json({ code: 200, data });
  } catch (e: any) {
    res.status(400).json({ code: 400, message: e.message || '复制失败' });
  }
});

export default router;
