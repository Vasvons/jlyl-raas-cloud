import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || 'jlyl-raas-cloud-secret-key-2024';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
// v2.0.0 P6：云端发布 Worker 内部认证密钥（Docker 内部网络通信，不走 JWT）
const WORKER_SECRET = process.env.WORKER_SECRET || '';

export function generateToken(payload: any): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN as any });
}

export function verifyToken(token: string): any {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return null;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// Express 中间件：验证JWT
// v2.0.0 P6：支持云端 Worker 通过 X-Worker-Secret 头认证（内部服务间通信）
export function authMiddleware(req: any, res: any, next: any) {
  // Worker 内部认证：X-Worker-Secret 匹配时跳过 JWT
  if (WORKER_SECRET && req.headers['x-worker-secret'] === WORKER_SECRET) {
    req.user = { id: 0, level: '1', isWorker: true, username: 'cloud-worker' };
    return next();
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ code: 401, message: '未登录' });
  }

  const token = authHeader.substring(7);
  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(401).json({ code: 401, message: '登录已过期' });
  }

  req.user = decoded;
  next();
}

// 管理员中间件
// v2.2.15：仅用于"用户管理"这类系统级管理操作（如 auth 路由的 /list /create /update /delete）。
// 业务数据接口（AEO 报告、写作任务、客户列表等）只需 authMiddleware，因为登录的永远是管理员，
// level='0' 的"客户"是管理员管理的数据对象，不是登录用户，不存在"普通用户越权"的威胁模型。
export function adminMiddleware(req: any, res: any, next: any) {
  if (req.user?.level !== '1') {
    return res.status(403).json({ code: 403, message: '需要管理员权限' });
  }
  next();
}

/**
 * 模块订阅/授权强制校验中间件（v2.25.0）
 *
 * 用于实现「模块单独付费解锁」：除了 JWT 登录校验外，非管理员用户必须持有对应 module_code 的有效 agent_module_grant
 * （包含：在线购买支付开通、管理员手动授权、免费试用写入——三种来源统一落在 agent_module_grant）。
 * opts.exemptPrefixes 用于豁免企微回调等无需 JWT 的公开回调路径。
 */
export function requireModuleAccess(moduleCode: string, opts?: { exemptPrefixes?: string[] }) {
  return async (req: any, res: any, next: any) => {
    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    if (opts?.exemptPrefixes?.some((p) => fullPath.includes(p) || (req.path || '').startsWith(p))) {
      return next();
    }

    return authMiddleware(req, res, async () => {
      try {
        const u = req.user || {};
        if (u.isWorker || u.level === '1' || u.role === 'admin' || u.role === 'super_admin') {
          return next();
        }
        const uid = Number(u.id || 0);
        if (!uid) return res.status(401).json({ code: 401, message: '登录状态无效' });

        // 延迟 require 避免 auth.ts 与 db.ts 顶层循环依赖
        const { query } = require('./db');
        const r = await query(
          `SELECT id, expire_at FROM agent_module_grant
           WHERE agent_user_id = $1 AND module_code = $2 AND status = 'active'
           ORDER BY (expire_at IS NULL) DESC, expire_at DESC NULLS LAST
           LIMIT 1`,
          [uid, moduleCode],
        );
        const row = r.rows[0];
        if (!row) {
          return res.status(403).json({
            code: 403,
            reason: 'MODULE_NOT_SUBSCRIBED',
            module_code: moduleCode,
            message: '当前模块尚未订阅解锁，请前往「模块订阅」页购买或领取试用',
          });
        }
        if (row.expire_at && new Date(row.expire_at).getTime() <= Date.now()) {
          return res.status(403).json({
            code: 403,
            reason: 'MODULE_SUBSCRIPTION_EXPIRED',
            module_code: moduleCode,
            message: '当前模块订阅已到期，请前往「模块订阅」页续费',
          });
        }
        return next();
      } catch (e: any) {
        return res.status(500).json({ code: 500, message: e?.message || '模块授权校验异常' });
      }
    });
  };
}
