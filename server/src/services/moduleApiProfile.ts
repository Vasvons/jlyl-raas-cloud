/**
 * 模块独立 API Key 配置（v2.25.0）
 *
 * 铁律：每个模块只读取自己 (user_id, module_code, profile_type) 下的配置，绝不隐式 fallback 其他模块或全局默认模型 KEY。
 * 用户若希望复用同一个 KEY，可在门户「API 管理」里手动点击「从其他模块/默认模型复制」（一次性显式拷贝后各自独立保存）。
 */
import { query } from '../db';
import { decrypt, encrypt } from '../utils/crypto';
import { chatCompletion } from './content/aiClient';
import { getDefaultModelConfig } from '../repository';

export interface ModuleProfileSlot {
  profile_type: string;
  label: string;
  hint: string;
  required_fields: string[];
}

export interface ModuleApiRegistryItem {
  module_code: string;
  module_name: string;
  slots: ModuleProfileSlot[];
}

export const MODULE_API_REGISTRY: ModuleApiRegistryItem[] = [
  {
    module_code: 'growth',
    module_name: '聚量AI获客',
    slots: [
      {
        profile_type: 'llm',
        label: '获客专用文本大模型',
        hint: '供聚量AI获客的评论意向精判、AI 私信话术小圆钮、自动聊天回复、标题/话题推荐、视频分镜脚本与图文创作统一使用（与外部写作模块互不干扰）。',
        required_fields: ['base_url', 'model_name', 'api_key'],
      },
      {
        profile_type: 'tts',
        label: '语音合成 TTS（选配）',
        hint: '用于数字人/口播配音。填入支持 OpenAI 兼容 /audio/speech 接口的服务地址、Key 与默认音色 model/voice；未配置时数字人口播不启用。',
        required_fields: [],
      },
    ],
  },
  {
    module_code: 'geo',
    module_name: '聚量GEO中枢',
    slots: [
      {
        profile_type: 'llm',
        label: 'GEO 专用文本大模型',
        hint: '供 GEO 分析与报告相关模型调用使用（独立配置，不影响获客模块）。',
        required_fields: ['base_url', 'model_name', 'api_key'],
      },
    ],
  },
  {
    module_code: 'content',
    module_name: '内容中枢',
    slots: [
      {
        profile_type: 'llm',
        label: '写作/发布专用大模型',
        hint: '供内容中枢 AI 写作任务使用的模型配置。',
        required_fields: ['base_url', 'model_name', 'api_key'],
      },
    ],
  },
  {
    module_code: 'xhs',
    module_name: '小红书运营大师',
    slots: [
      {
        profile_type: 'llm',
        label: '小红书专用大模型',
        hint: '供小红书笔记文案生成、选题与互动文案使用。',
        required_fields: ['base_url', 'model_name', 'api_key'],
      },
    ],
  },
  {
    module_code: 'pet',
    module_name: '桌面精灵',
    slots: [
      {
        profile_type: 'llm',
        label: '精灵对话专用大模型',
        hint: '供桌面精灵日常对话与工具规划使用。',
        required_fields: ['base_url', 'model_name', 'api_key'],
      },
    ],
  },
];

/** 仅聚量AI获客等已接入模块强制的校验；对外只返回脱敏信息 */
export async function listModuleProfiles(userId: number, moduleCode?: string) {
  const params: any[] = [userId];
  let where = 'user_id = $1';
  if (moduleCode) {
    params.push(moduleCode);
    where += ` AND module_code = $${params.length}`;
  }
  const r = await query(`SELECT * FROM module_api_profile WHERE ${where} ORDER BY module_code, profile_type`, params);
  return r.rows.map(sanitizeProfile);
}

function sanitizeProfile(row: any) {
  let masked = '';
  if (row?.api_key_encrypted) {
    try {
      const plain = decrypt(row.api_key_encrypted);
      masked = plain.length > 10 ? `${plain.slice(0, 4)}****${plain.slice(-4)}` : '已配置';
    } catch {
      masked = '已配置（需重新保存）';
    }
  }
  return {
    id: row.id,
    module_code: row.module_code,
    profile_type: row.profile_type,
    provider: row.provider || '',
    base_url: row.base_url || '',
    model_name: row.model_name || '',
    has_key: Boolean(row.api_key_encrypted),
    api_key_masked: masked,
    extra: row.extra || {},
    enabled: Boolean(row.enabled),
    verified_at: row.verified_at || null,
    update_time: row.update_time,
  };
}

export async function upsertModuleProfile(
  userId: number,
  moduleCode: string,
  profileType: string,
  body: any,
) {
  const mc = String(moduleCode || '').trim().slice(0, 64);
  const pt = String(profileType || 'llm').trim().slice(0, 32);
  if (!mc) throw new Error('module_code 不能为空');

  const provider = String(body?.provider || '').slice(0, 64);
  const baseUrl = String(body?.base_url || '').trim().slice(0, 500);
  const modelName = String(body?.model_name || '').trim().slice(0, 128);
  const enabled = body?.enabled === undefined ? true : Boolean(body.enabled);
  const extra = body?.extra && typeof body.extra === 'object' ? body.extra : {};

  const prev = await query(
    `SELECT api_key_encrypted, enabled FROM module_api_profile WHERE user_id=$1 AND module_code=$2 AND profile_type=$3`,
    [userId, mc, pt],
  );
  const prevKey = prev.rows[0]?.api_key_encrypted || '';

  let apiKeyEncrypted = prevKey;
  const newPlainKey = body?.api_key !== undefined ? String(body.api_key || '').trim() : '';
  if (newPlainKey) {
    if (newPlainKey.includes('*') && newPlainKey === prevKey) {
      // 误传掩码时保持原值
    } else {
      apiKeyEncrypted = encrypt(newPlainKey);
    }
  }
  if (body?.clear_key === true) apiKeyEncrypted = '';

  await query(
    `INSERT INTO module_api_profile
       (user_id, module_code, profile_type, provider, base_url, model_name, api_key_encrypted, extra, enabled, update_time)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,NOW())
     ON CONFLICT (user_id, module_code, profile_type)
     DO UPDATE SET provider = EXCLUDED.provider,
                   base_url = EXCLUDED.base_url,
                   model_name = EXCLUDED.model_name,
                   api_key_encrypted = EXCLUDED.api_key_encrypted,
                   extra = EXCLUDED.extra,
                   enabled = EXCLUDED.enabled,
                   verified_at = CASE WHEN module_api_profile.base_url IS DISTINCT FROM EXCLUDED.base_url
                                       OR module_api_profile.model_name IS DISTINCT FROM EXCLUDED.model_name
                                       OR module_api_profile.api_key_encrypted IS DISTINCT FROM EXCLUDED.api_key_encrypted
                                      THEN NULL ELSE module_api_profile.verified_at END,
                   update_time = NOW()`,
    [userId, mc, pt, provider, baseUrl, modelName, apiKeyEncrypted, JSON.stringify(extra), enabled],
  );
  const saved = await query(
    `SELECT * FROM module_api_profile WHERE user_id=$1 AND module_code=$2 AND profile_type=$3`,
    [userId, mc, pt],
  );
  return sanitizeProfile(saved.rows[0]);
}

/** 获取模块专用模型配置（强隔离，不回退任何外部配置） */
export async function getModuleModelConfig(
  userId: number,
  moduleCode: string,
  profileType = 'llm',
): Promise<{ baseUrl: string; apiKey: string; model: string } | null> {
  const r = await query(
    `SELECT base_url, model_name, api_key_encrypted
     FROM module_api_profile
     WHERE user_id = $1 AND module_code = $2 AND profile_type = $3 AND enabled = TRUE
     LIMIT 1`,
    [userId, moduleCode, profileType],
  );
  const row = r.rows[0];
  if (!row?.api_key_encrypted || !row?.base_url || !row?.model_name) return null;
  let apiKey = '';
  try { apiKey = decrypt(row.api_key_encrypted); } catch { apiKey = ''; }
  if (!apiKey) return null;
  return { baseUrl: row.base_url, apiKey, model: row.model_name };
}

/** 测试连通（真实发一次最小请求） */
export async function testModuleProfile(
  userId: number,
  moduleCode: string,
  profileType: string,
  body: any,
) {
  const pt = String(profileType || 'llm');
  if (pt !== 'llm') {
    return { ok: false, message: '当前仅文本大模型槽位支持一键连通测试，其他服务请在对应业务里联调' };
  }
  const existing = await getModuleModelConfig(userId, moduleCode, pt);
  const baseUrl = String(body?.base_url || existing?.baseUrl || '').trim();
  const model = String(body?.model_name || existing?.model || '').trim();
  let apiKey = String(body?.api_key || '').trim();
  if (!apiKey) apiKey = existing?.apiKey || '';
  if (!baseUrl || !model || !apiKey) {
    return { ok: false, message: '请先填写完整的 Base URL、模型名称和 API Key' };
  }

  const started = Date.now();
  try {
    const result = await chatCompletion({
      baseUrl,
      apiKey,
      model,
      messages: [
        { role: 'system', content: '你是连通性测试助手，只回复 OK。' },
        { role: 'user', content: 'ping' },
      ],
      temperature: 0,
      maxTokens: 10,
      timeout: 20000,
    });
    const latencyMs = Date.now() - started;
    await query(
      `UPDATE module_api_profile SET verified_at = NOW(), update_time = NOW() WHERE user_id=$1 AND module_code=$2 AND profile_type=$3`,
      [userId, moduleCode, pt],
    );
    return { ok: true, latency_ms: latencyMs, reply: String(result.content || '').slice(0, 60), model };
  } catch (err: any) {
    const status = err?.response?.status || err?.status || '';
    const detail = err?.response?.data?.error?.message || err?.message || '连接失败';
    const brief = String(detail).replace(/\(request_id:[^)]*\)?/gi, '').trim().slice(0, 120);
    return { ok: false, message: `${status ? status + ' ' : ''}${brief}` };
  }
}

/** 一次性显式复制配置（从其他模块或平台默认模型复制到目标模块，拷贝后完全独立） */
export async function copyModuleProfile(
  userId: number,
  toModuleCode: string,
  body: any,
) {
  const fromModule = String(body?.from_module_code || '').trim();
  const profileType = String(body?.profile_type || 'llm').trim();
  if (!fromModule) throw new Error('请选择复制来源模块');
  let baseUrl = '';
  let model = '';
  let apiKey = '';

  if (fromModule === '__platform_default__') {
    const cfg = await getDefaultModelConfig(userId);
    if (!cfg) throw new Error('当前平台默认模型为空（代理账号未配置私有写作模型时无默认模型可复制）');
    baseUrl = String(cfg.base_url || '');
    model = String(cfg.model_name || '');
    try { apiKey = decrypt(cfg.api_key_encrypted); } catch { apiKey = ''; }
  } else {
    const r = await query(
      `SELECT base_url, model_name, api_key_encrypted FROM module_api_profile WHERE user_id=$1 AND module_code=$2 AND profile_type=$3`,
      [userId, fromModule, profileType],
    );
    const row = r.rows[0];
    if (!row) throw new Error('来源模块尚未配置该项 API');
    baseUrl = String(row.base_url || '');
    model = String(row.model_name || '');
    try { apiKey = decrypt(row.api_key_encrypted); } catch { apiKey = ''; }
  }

  return upsertModuleProfile(userId, toModuleCode, profileType, {
    base_url: baseUrl,
    model_name: model,
    api_key: apiKey,
    enabled: true,
  });
}

/** 返回与原 ai_model_config 相同的字段结构（base_url/model_name/api_key_encrypted），但严格只查模块独立表，绝不跨模块回退 */
export async function getModuleModelConfigCompat(
  userId: number,
  moduleCode: string,
  profileType = 'llm',
): Promise<{ base_url: string; model_name: string; api_key_encrypted: string } | null> {
  const r = await query(
    `SELECT base_url, model_name, api_key_encrypted
     FROM module_api_profile
     WHERE user_id = $1 AND module_code = $2 AND profile_type = $3 AND enabled = TRUE
     LIMIT 1`,
    [userId, moduleCode, profileType],
  );
  return r.rows[0] || null;
}
