import { pool } from './db';
import type { PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';

dotenv.config();

// 数据库迁移：创建所有表和索引
export async function migrate() {
  const client = await pool.connect();
  try {
    console.log('[Migrate] 开始数据库迁移...');

    // 用户表
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        phone VARCHAR(50) DEFAULT '',
        email VARCHAR(100) DEFAULT '',
        url VARCHAR(500) DEFAULT '',
        address VARCHAR(500) DEFAULT '',
        level VARCHAR(10) DEFAULT '0',
        cid VARCHAR(100) DEFAULT '',
        date_time VARCHAR(50) DEFAULT '',
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // v2.5.35：users 表新增 role/parent_admin_id/status/expire_at/license_key 字段（代理客户端账号系统）
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'customer'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS parent_admin_id BIGINT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'active'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS expire_at TIMESTAMP`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS license_key VARCHAR(64)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_license_key ON users(license_key) WHERE license_key IS NOT NULL`);
    // v2.5.38：代理账号最大设备数（管理端可配置，默认 2）
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS max_devices INT NOT NULL DEFAULT 2`);
    // 回填历史 admin 账号的 role='super_admin'
    await client.query(`UPDATE users SET role = 'super_admin' WHERE level = '1' AND role = 'customer'`);
    // v2.5.36：回填历史代理账号（level='2' 但 role 仍为默认 'customer'）为 'agent'
    // 这类账号是在 role 列添加之前创建的，migrate 给了默认值 'customer'，导致 verify-license 校验失败
    const backfillResult = await client.query(`UPDATE users SET role = 'agent' WHERE level = '2' AND role = 'customer' RETURNING id, username`);
    if (backfillResult.rows.length > 0) {
      console.log(`[Migrate] 已回填 ${backfillResult.rows.length} 个历史代理账号 role='agent':`, backfillResult.rows.map((r: any) => r.username));
    }

    // v2.5.35：管理员-代理分配表
    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_agent_assign (
        id BIGSERIAL PRIMARY KEY,
        admin_user_id BIGINT NOT NULL,
        agent_user_id BIGINT NOT NULL,
        assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (admin_user_id, agent_user_id)
      )
    `);

    // v2.5.35：代理板块授权表
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_module_grant (
        id BIGSERIAL PRIMARY KEY,
        agent_user_id BIGINT NOT NULL,
        module_code VARCHAR(50) NOT NULL,
        granted_by BIGINT NOT NULL,
        granted_at TIMESTAMP DEFAULT NOW(),
        expire_at TIMESTAMP,
        config JSONB DEFAULT '{}',
        status VARCHAR(20) DEFAULT 'active',
        UNIQUE (agent_user_id, module_code)
      )
    `);
    // v2.5.36：回填存量授权记录的 module_code（旧版管理后台用了错误代码）
    // agent_company → harness, lingxi_site → sites, geo_hub → geo
    // 这样回填后与 AgentLayout 的 MODULE_GROUPS.moduleCode 一致，hasModuleGrant 可正确匹配
    const grantBackfill = await client.query(`
      UPDATE agent_module_grant
      SET module_code = CASE module_code
        WHEN 'agent_company' THEN 'harness'
        WHEN 'lingxi_site' THEN 'sites'
        WHEN 'geo_hub' THEN 'geo'
        ELSE module_code
      END
      WHERE module_code IN ('agent_company', 'lingxi_site', 'geo_hub')
      RETURNING id
    `);
    if (grantBackfill.rows.length > 0) {
      console.log(`[Migrate] 已回填 ${grantBackfill.rows.length} 条旧版 module_code 授权记录`);
    }

    // v2.5.35：代理心跳日志表
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_heartbeat (
        id BIGSERIAL PRIMARY KEY,
        agent_user_id BIGINT NOT NULL,
        heartbeat_at TIMESTAMP DEFAULT NOW(),
        client_version VARCHAR(20),
        ip INET,
        machine_id VARCHAR(64)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_heartbeat_user_time ON agent_heartbeat(agent_user_id, heartbeat_at DESC)`);

    // v2.5.35：代理设备绑定表（每个 license_key 默认 2 台设备）
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_device_binding (
        id BIGSERIAL PRIMARY KEY,
        agent_user_id BIGINT NOT NULL,
        machine_id VARCHAR(64) NOT NULL,
        machine_info JSONB,
        first_bind_at TIMESTAMP DEFAULT NOW(),
        last_heartbeat_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (agent_user_id, machine_id)
      )
    `);

    // v2.5.35：桌面端更新发布历史表
    await client.query(`
      CREATE TABLE IF NOT EXISTS desktop_update_release (
        id BIGSERIAL PRIMARY KEY,
        version VARCHAR(20) NOT NULL UNIQUE,
        changelog TEXT,
        release_type VARCHAR(20) DEFAULT 'optional',
        rollout_strategy VARCHAR(20) DEFAULT 'full',
        gray_agent_ids BIGINT[],
        oss_exe_url TEXT NOT NULL,
        oss_blockmap_url TEXT,
        latest_yml TEXT NOT NULL,
        published_by BIGINT NOT NULL,
        published_at TIMESTAMP DEFAULT NOW(),
        status VARCHAR(20) DEFAULT 'published',
        downloaded_count INT DEFAULT 0,
        installed_count INT DEFAULT 0
      )
    `);

    // v2.5.35 阶段三：代理客户端下载/安装记录表
    await client.query(`
      CREATE TABLE IF NOT EXISTS desktop_update_download (
        id BIGSERIAL PRIMARY KEY,
        release_id BIGINT NOT NULL REFERENCES desktop_update_release(id) ON DELETE CASCADE,
        agent_user_id BIGINT NOT NULL,
        machine_id VARCHAR(64),
        status VARCHAR(20) DEFAULT 'pending',
        downloaded_at TIMESTAMP,
        installed_at TIMESTAMP,
        client_version_before VARCHAR(20),
        client_version_after VARCHAR(20),
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (release_id, agent_user_id, machine_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_du_download_agent ON desktop_update_download(agent_user_id, created_at DESC)`);

    // v3.7.6：桌面端版本发布按角色分离 changelog
    // - changelog_admin：管理员版（最全，含 admin/agent/customer/internal/all 全部条目）
    // - changelog_agent：代理版（隐藏 admin 条目，customer/internal 合并为「进行了一些优化」）
    // - changelog_customer：客户版（隐藏 admin 条目，agent/internal 合并为「进行了一些优化」）
    // 原 changelog 字段保留向后兼容，新发布会同时写入三版 + 同步原字段为管理员版
    await client.query(`ALTER TABLE desktop_update_release ADD COLUMN IF NOT EXISTS changelog_admin TEXT`);
    await client.query(`ALTER TABLE desktop_update_release ADD COLUMN IF NOT EXISTS changelog_agent TEXT`);
    await client.query(`ALTER TABLE desktop_update_release ADD COLUMN IF NOT EXISTS changelog_customer TEXT`);
    // 数据迁移：历史发布记录的 changelog 字段同步到 changelog_admin（向后兼容）
    await client.query(`UPDATE desktop_update_release SET changelog_admin = changelog WHERE changelog_admin IS NULL AND changelog IS NOT NULL`);
    await client.query(`UPDATE desktop_update_release SET changelog_agent = changelog WHERE changelog_agent IS NULL AND changelog IS NOT NULL`);
    await client.query(`UPDATE desktop_update_release SET changelog_customer = changelog WHERE changelog_customer IS NULL AND changelog IS NOT NULL`);

    // v2.5.35 阶段五：SaaS 订阅相关表
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_subscription_plan (
        id BIGSERIAL PRIMARY KEY,
        plan_code VARCHAR(50) NOT NULL UNIQUE,
        module_code VARCHAR(50) NOT NULL,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        price_fen INT NOT NULL,
        period VARCHAR(20) DEFAULT 'monthly',
        features JSONB,
        status VARCHAR(20) DEFAULT 'active',
        sort_order INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_order (
        id BIGSERIAL PRIMARY KEY,
        order_no VARCHAR(64) NOT NULL UNIQUE,
        agent_user_id BIGINT NOT NULL,
        plan_id BIGINT NOT NULL REFERENCES agent_subscription_plan(id),
        module_code VARCHAR(50) NOT NULL,
        amount_fen INT NOT NULL,
        period VARCHAR(20) DEFAULT 'monthly',
        status VARCHAR(20) DEFAULT 'pending',
        wechat_prepay_id VARCHAR(128),
        wechat_transaction_id VARCHAR(128),
        pay_qrcode_url TEXT,
        paid_at TIMESTAMP,
        expire_at TIMESTAMP,
        grant_id BIGINT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_order_agent ON agent_order(agent_user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_order_status ON agent_order(status, created_at DESC)`);

    // v2.5.35 阶段五：初始化默认订阅套餐
    const planCount = await client.query("SELECT COUNT(*) as count FROM agent_subscription_plan");
    if (parseInt(planCount.rows[0].count) === 0) {
      const defaultPlans = [
        { code: 'harness_monthly', module: 'harness', name: '智能体公司·月度', price: 9900, period: 'monthly', sort: 1 },
        { code: 'harness_yearly', module: 'harness', name: '智能体公司·年度', price: 99000, period: 'yearly', sort: 2 },
        { code: 'sites_monthly', module: 'sites', name: '灵犀站点引擎·月度', price: 14900, period: 'monthly', sort: 3 },
        { code: 'sites_yearly', module: 'sites', name: '灵犀站点引擎·年度', price: 149000, period: 'yearly', sort: 4 },
        { code: 'geo_monthly', module: 'geo', name: '聚量GEO中枢·月度', price: 19900, period: 'monthly', sort: 5 },
        { code: 'geo_yearly', module: 'geo', name: '聚量GEO中枢·年度', price: 199000, period: 'yearly', sort: 6 },
        { code: 'all_monthly', module: 'all', name: '全功能·月度', price: 39900, period: 'monthly', sort: 7 },
        { code: 'all_yearly', module: 'all', name: '全功能·年度', price: 399000, period: 'yearly', sort: 8 },
      ];
      for (const p of defaultPlans) {
        await client.query(
          `INSERT INTO agent_subscription_plan (plan_code, module_code, name, price_fen, period, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (plan_code) DO NOTHING`,
          [p.code, p.module, p.name, p.price, p.period, p.sort]
        );
      }
      console.log('[Migrate] 已初始化默认订阅套餐:', defaultPlans.length, '项');
    }

    // v2.5.35 阶段五：订阅解锁配置表（单行配置，管理员可改）
    // 试用天数 / 免费板块白名单 / 宽限期天数 / 到期立即锁定
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_subscription_config (
        id INT PRIMARY KEY DEFAULT 1,
        trial_days INT DEFAULT 0,
        free_modules TEXT[] DEFAULT '{}',
        grace_days INT DEFAULT 3,
        lock_on_expire BOOLEAN DEFAULT true,
        updated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);
    // 确保单行存在
    const configCount = await client.query("SELECT COUNT(*) as count FROM agent_subscription_config");
    if (parseInt(configCount.rows[0].count) === 0) {
      await client.query(`
        INSERT INTO agent_subscription_config (id, trial_days, free_modules, grace_days, lock_on_expire)
        VALUES (1, 0, '{}', 3, true)
      `);
      console.log('[Migrate] 已初始化订阅解锁配置');
    }

    // v2.5.35 阶段五：微信支付配置表（单行，加密存储私钥）
    // 不再使用环境变量，改为数据库存储，管理员可在桌面端配置
    await client.query(`
      CREATE TABLE IF NOT EXISTS wechat_pay_config (
        id INT PRIMARY KEY DEFAULT 1,
        appid VARCHAR(64),
        mchid VARCHAR(64),
        api_v3_key VARCHAR(128),
        serial_no VARCHAR(128),
        private_key TEXT,
        notify_url TEXT,
        enabled BOOLEAN DEFAULT false,
        updated_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);
    const wechatCount = await client.query("SELECT COUNT(*) as count FROM wechat_pay_config");
    if (parseInt(wechatCount.rows[0].count) === 0) {
      await client.query(`
        INSERT INTO wechat_pay_config (id, enabled) VALUES (1, false)
      `);
      console.log('[Migrate] 已初始化微信支付配置');
    }

    // 平台表
    await client.query(`
      CREATE TABLE IF NOT EXISTS pt (
        id SERIAL PRIMARY KEY,
        pt VARCHAR(50) UNIQUE NOT NULL
      )
    `);

    // 蒸馏关键词库
    await client.query(`
      CREATE TABLE IF NOT EXISTS zlgjc (
        id SERIAL PRIMARY KEY,
        value TEXT NOT NULL,
        hxgjc TEXT DEFAULT '',
        userid TEXT DEFAULT '',
        lxfs TEXT DEFAULT '',
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 品牌关键词
    await client.query(`
      CREATE TABLE IF NOT EXISTS pp (
        id SERIAL PRIMARY KEY,
        pp TEXT NOT NULL,
        user_id TEXT DEFAULT ''
      )
    `);

    // 关键词收录记录（核心表，预计数据量最大）
    await client.query(`
      CREATE TABLE IF NOT EXISTS keyword_search_rank (
        id BIGSERIAL PRIMARY KEY,
        expanded_keyword TEXT DEFAULT '',
        distillate_keyword TEXT DEFAULT '',
        platform TEXT DEFAULT '',
        user_id TEXT DEFAULT '',
        query_time TIMESTAMP,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        distillate_keyword_id BIGINT,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        w_id INTEGER DEFAULT 1,
        url TEXT DEFAULT '',
        is_url INTEGER DEFAULT 1,
        ly TEXT DEFAULT '',
        task_id BIGINT
      )
    `);

    // 蒸馏关键词跳转链接
    await client.query(`
      CREATE TABLE IF NOT EXISTS zlgjcurl (
        id SERIAL PRIMARY KEY,
        zlgjcid INTEGER NOT NULL,
        pt VARCHAR(50) DEFAULT '',
        url TEXT DEFAULT '',
        has_lxfs INTEGER DEFAULT 0,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 任务表
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_info (
        id BIGINT PRIMARY KEY,
        user_id TEXT DEFAULT '',
        start_date DATE,
        end_date DATE,
        total_num INTEGER DEFAULT 0,
        status VARCHAR(20) DEFAULT 'running',
        name VARCHAR(200) DEFAULT '',
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 任务平台权重
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_platform_weights (
        task_id BIGINT NOT NULL,
        platform VARCHAR(50) NOT NULL,
        weight INTEGER DEFAULT 1,
        PRIMARY KEY (task_id, platform)
      )
    `);

    // 任务时区权重（每3小时一个时区，共8个时区：0-3, 3-6, 6-9, ... 21-24）
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_hour_weights (
        task_id BIGINT NOT NULL,
        hour_slot INTEGER NOT NULL,
        weight INTEGER DEFAULT 1,
        PRIMARY KEY (task_id, hour_slot)
      )
    `);

    // 任务进度
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_progress (
        task_id BIGINT PRIMARY KEY,
        generated_num INTEGER DEFAULT 0,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 每日随机数
    await client.query(`
      CREATE TABLE IF NOT EXISTS daily_random (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        random_date DATE NOT NULL,
        random_num INTEGER DEFAULT 0,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 统计缓存表（优化大数据量查询）
    await client.query(`
      CREATE TABLE IF NOT EXISTS stats_cache (
        id SERIAL PRIMARY KEY,
        cache_key VARCHAR(200) NOT NULL,
        cache_value JSONB,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(cache_key)
      )
    `);

    // 同步进度表（桌面端推送配置时记录）
    await client.query(`
      CREATE TABLE IF NOT EXISTS sync_progress (
        id SERIAL PRIMARY KEY,
        sync_type VARCHAR(50) NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        last_sync_time TIMESTAMP,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 核心关键词表
    await client.query(`
      CREATE TABLE IF NOT EXISTS distillate_keyword (
        id SERIAL PRIMARY KEY,
        distillate_keyword TEXT NOT NULL,
        user_id TEXT DEFAULT '',
        zt INTEGER DEFAULT 1,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 分享token表（用于GEO报告页面分享功能）
    await client.query(`
      CREATE TABLE IF NOT EXISTS share_tokens (
        id SERIAL PRIMARY KEY,
        token VARCHAR(100) UNIQUE NOT NULL,
        user_id INTEGER NOT NULL,
        username VARCHAR(100) DEFAULT '',
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expire_time TIMESTAMP,
        last_use_time TIMESTAMP
      )
    `);

    // 创建索引
    console.log('[Migrate] 创建索引...');
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_user ON keyword_search_rank(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_platform ON keyword_search_rank(platform)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_keyword ON keyword_search_rank(expanded_keyword)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_distillate ON keyword_search_rank(distillate_keyword)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_user_platform ON keyword_search_rank(user_id, platform)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_user_distillate ON keyword_search_rank(user_id, distillate_keyword)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_task ON keyword_search_rank(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_query_time ON keyword_search_rank(query_time DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ksr_pending ON keyword_search_rank(task_id) WHERE query_time IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjc_value ON zlgjc(value)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjc_userid ON zlgjc(userid)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjc_userid_value ON zlgjc(userid, value)`);

    // 增量迁移：为 zlgjc 表添加 keyword_type 列（0=蒸馏关键词, 1=品牌关键词）
    // 必须在创建依赖该列的索引之前执行
    try {
      await client.query(`ALTER TABLE zlgjc ADD COLUMN IF NOT EXISTS keyword_type SMALLINT DEFAULT 0`);
    } catch (e) {
      // 列已存在则忽略
    }
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjc_userid_type ON zlgjc(userid, keyword_type)`);

    // 增量迁移：为 zlgjc 表添加 UNIQUE 约束 (userid, value, keyword_type)
    // 防止关键词重复入库导致分片数翻倍
    // 必须先删除重复记录（每组 userid+value+keyword_type 只保留 id 最小的一条），否则 ALTER 会失败
    try {
      await client.query(`
        DELETE FROM zlgjc
        WHERE id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY userid, value, keyword_type ORDER BY id ASC) as rn
            FROM zlgjc
          ) t WHERE rn > 1
        )
      `);
      console.log('[Migrate] zlgjc 表重复记录已清理');
    } catch (e: any) {
      console.log('[Migrate] zlgjc 去重跳过:', e.message);
    }
    try {
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_zlgjc_unique ON zlgjc(userid, value, keyword_type)`);
      console.log('[Migrate] zlgjc UNIQUE 约束已创建');
    } catch (e: any) {
      console.log('[Migrate] zlgjc UNIQUE 约束创建跳过:', e.message);
    }

    // 增量迁移：为 zlgjc 表添加 generation_codes 列（v3.16.x）
    // 记录该关键词生成时用到的短语编码（如 D1/C2/A3），用于"删词同步删库"时精确匹配：
    // 删除某个短语（如 D1=工厂）时，只删除 generation_codes 包含 D1 的关键词，
    // 不会因为"工厂"是"源头工厂(D2)"的子串而连带删除。
    try {
      await client.query(`ALTER TABLE zlgjc ADD COLUMN IF NOT EXISTS generation_codes TEXT[] DEFAULT '{}'`);
      console.log('[Migrate] zlgjc generation_codes 列已添加');
    } catch (e: any) {
      console.log('[Migrate] zlgjc generation_codes 列添加跳过:', e.message);
    }

    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjcurl_zlgjcid_pt ON zlgjcurl(zlgjcid, pt)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjcurl_has_lxfs ON zlgjcurl(has_lxfs)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pp_user ON pp(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_dk_user ON distillate_keyword(user_id)`);

    // ============ 品牌词（v3.x 品牌词层级管理）============
    // 品牌词是关键词管理的顶层实体，隶属于客户（user_id）。
    // 核心关键词(distillate_keyword)、蒸馏关键词(zlgjc)、品牌关键词(pp) 均通过 brand_id 下辖到品牌词。
    await client.query(`
      CREATE TABLE IF NOT EXISTS brand (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        name VARCHAR(64) NOT NULL,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_brand_user ON brand(user_id)`);

    // 增量迁移：为关键词表添加 brand_id 列（品牌词层级归属）
    try {
      await client.query(`ALTER TABLE distillate_keyword ADD COLUMN IF NOT EXISTS brand_id INTEGER REFERENCES brand(id)`);
      await client.query(`ALTER TABLE zlgjc ADD COLUMN IF NOT EXISTS brand_id INTEGER REFERENCES brand(id)`);
      await client.query(`ALTER TABLE pp ADD COLUMN IF NOT EXISTS brand_id INTEGER REFERENCES brand(id)`);
    } catch (e: any) {
      console.log('[Migrate] brand_id 列添加跳过:', e.message);
    }
    await client.query(`CREATE INDEX IF NOT EXISTS idx_dk_brand ON distillate_keyword(brand_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_zlgjc_brand ON zlgjc(brand_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pp_brand ON pp(brand_id)`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_dr_task_date ON daily_random(task_id, random_date)`);
    // daily_random 需要 UNIQUE 约束才能使用 ON CONFLICT (task_id, random_date)
    // 先删除重复记录（每个 task_id+random_date 只保留 id 最大的一条）
    await client.query(`
      DELETE FROM daily_random
      WHERE id NOT IN (
        SELECT MAX(id) FROM daily_random GROUP BY task_id, random_date
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dr_task_date_unique ON daily_random(task_id, random_date)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_dk_user ON distillate_keyword(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_share_token ON share_tokens(token)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_share_user ON share_tokens(user_id)`);

    // 增量迁移：为 share_tokens 表添加 custom_title 列（自定义分享链接标题）
    try {
      await client.query(`ALTER TABLE share_tokens ADD COLUMN IF NOT EXISTS custom_title VARCHAR(200) DEFAULT ''`);
    } catch (e) {
      // 列已存在则忽略
    }

    // 修正已有数据的时间逻辑
    // 新设计：生成（=收录）create_time=NOW(), query_time=NULL；查询展示 query_time=NOW()
    // 历史数据（create_time 在今天之前）：query_time 应已设置（历史已展示），无需修正
    // 今日数据：query_time IS NULL 表示尚未被查询展示，由查询展示cron处理（每10分钟）
    // 不再自动设置query_time，保持生成与展示分离

    // 修正未来时间数据：历史补齐时 randomTimeInDate 使用了本地时区 setHours，
    // 导致北京时间被当作UTC存储，产生未来时间。修正方法：将未来时间减去8小时。
    const futureFixResult = await client.query(
      `UPDATE keyword_search_rank
       SET query_time = query_time - INTERVAL '8 hours',
           create_time = create_time - INTERVAL '8 hours',
           update_time = update_time - INTERVAL '8 hours'
       WHERE query_time > clock_timestamp()
          OR create_time > clock_timestamp()`
    );
    if (futureFixResult.rowCount && futureFixResult.rowCount > 0) {
      console.log(`[Migrate] 修正 ${futureFixResult.rowCount} 条未来时间数据（减8小时）`);
    }

    // 初始化平台数据
    const ptCount = await client.query('SELECT COUNT(*) as count FROM pt');
    if (parseInt(ptCount.rows[0].count) === 0) {
      const platforms = ['豆包', 'DeepSeek', 'Kimi', '腾讯元宝', '通义千问', '纳米', '文心一言', '智谱AI'];
      for (const pt of platforms) {
        await client.query('INSERT INTO pt (pt) VALUES ($1) ON CONFLICT DO NOTHING', [pt]);
      }
      console.log('[Migrate] 已初始化平台数据');
    }

    // 初始化管理员账号
    const adminCount = await client.query("SELECT COUNT(*) as count FROM users WHERE role = 'super_admin' OR level = '1'");
    if (parseInt(adminCount.rows[0].count) === 0) {
      const hashedPassword = await bcrypt.hash(process.env.ADMIN_PASSWORD || 'admin123', 10);
      await client.query(
        "INSERT INTO users (username, password, level, role) VALUES ($1, $2, $3, 'super_admin')",
        [process.env.ADMIN_USERNAME || 'admin', hashedPassword, '1']
      );
      console.log('[Migrate] 已创建超级管理员账号:', process.env.ADMIN_USERNAME || 'admin');
    }

    // ===== 真实收录查询功能相关表 =====

    // 真实查询任务表
    await client.query(`
      CREATE TABLE IF NOT EXISTS real_collect_task (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        task_name VARCHAR(100) NOT NULL,
        keyword_type SMALLINT NOT NULL,
        platforms TEXT[] NOT NULL,
        cron_expr VARCHAR(50) NOT NULL,
        status VARCHAR(20) DEFAULT 'active',
        last_run_time TIMESTAMP,
        last_run_end_time TIMESTAMP,
        last_run_status VARCHAR(20),
        last_run_record_count INTEGER DEFAULT 0,
        last_run_brand_count INTEGER DEFAULT 0,
        last_error TEXT,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rct_user ON real_collect_task(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rct_status ON real_collect_task(status)`);
    // 添加 shard_size 字段（每片关键词数量，默认50）
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS shard_size INTEGER DEFAULT 50`);

    // 真实查询结果表
    await client.query(`
      CREATE TABLE IF NOT EXISTS real_collect_record (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        user_id TEXT NOT NULL,
        keyword TEXT NOT NULL,
        keyword_type SMALLINT NOT NULL,
        platform VARCHAR(50) NOT NULL,
        brand_matched BOOLEAN DEFAULT FALSE,
        matched_brands TEXT[],
        has_contact BOOLEAN DEFAULT FALSE,
        contacts JSONB,
        share_url TEXT,
        static_page_id BIGINT,
        raw_content TEXT,
        query_time TIMESTAMP NOT NULL,
        worker_id VARCHAR(50),
        retry_count INTEGER DEFAULT 0,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_rct_task FOREIGN KEY (task_id) REFERENCES real_collect_task(id) ON DELETE CASCADE
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_user_platform ON real_collect_record(user_id, platform)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_query_time ON real_collect_record(query_time DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_brand_matched ON real_collect_record(brand_matched) WHERE brand_matched = true`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_task ON real_collect_record(task_id)`);
    // 复合索引：优化 getKeywordSearchRank 中的 UNION ALL 查询（user_id + brand_matched + query_time 排序）
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_user_brand_time ON real_collect_record(user_id, brand_matched, query_time DESC)`);
    // 联系方式过滤索引：优化 getPlatformRatio 中 has_contact 过滤
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_user_contact ON real_collect_record(user_id, has_contact) WHERE has_contact = true`);
    // create_time 索引：优化 cleanOldRealCollectRecords 按时间清理
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_create_time ON real_collect_record(create_time DESC)`);

    // v2.1.6：添加 queue_id 字段，精确关联记录与分片（解决时间窗口查询重叠问题）
    // 新记录会带上 queue_id，旧记录 queue_id 为 null（fallback 到时间窗口查询）
    await client.query(`ALTER TABLE real_collect_record ADD COLUMN IF NOT EXISTS queue_id BIGINT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcr_queue_id ON real_collect_record(queue_id) WHERE queue_id IS NOT NULL`);

    // 静态页存储表
    await client.query(`
      CREATE TABLE IF NOT EXISTS real_collect_static_page (
        id BIGSERIAL PRIMARY KEY,
        record_id BIGINT NOT NULL,
        html_content TEXT NOT NULL,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_rsp_record FOREIGN KEY (record_id) REFERENCES real_collect_record(id) ON DELETE CASCADE
      )
    `);
    // record_id 索引：优化 CASCADE 删除时的查找
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rsp_record_id ON real_collect_static_page(record_id)`);

    // 平台凭据表
    await client.query(`
      CREATE TABLE IF NOT EXISTS platform_credentials (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(50) NOT NULL UNIQUE,
        username VARCHAR(100),
        password VARCHAR(200),
        cookies JSONB,
        cookie_expire_time TIMESTAMP,
        login_status VARCHAR(20) DEFAULT 'unknown',
        last_login_time TIMESTAMP,
        last_error TEXT,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 平台账号池表（支持一个平台多个账号，用于账号池并发）
    await client.query(`
      CREATE TABLE IF NOT EXISTS platform_auth (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT,
        platform VARCHAR(32) NOT NULL,
        account_name VARCHAR(128),
        storage_state TEXT NOT NULL,
        expires_at TIMESTAMP,
        status VARCHAR(16) DEFAULT 'active',
        last_used_at TIMESTAMP,
        last_query_count INTEGER DEFAULT 0,
        daily_limit INTEGER DEFAULT 200,
        cooldown_until TIMESTAMP,
        health_score INTEGER DEFAULT 100,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_platform_status ON platform_auth(platform, status, last_used_at)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_user ON platform_auth(user_id)`);

    // 增量迁移：将旧默认值 50 的账号更新为新的默认值 200
    const dailyLimitUpdate = await client.query(
      `UPDATE platform_auth SET daily_limit = 200 WHERE daily_limit = 50 OR daily_limit IS NULL`
    );
    if (dailyLimitUpdate.rowCount && dailyLimitUpdate.rowCount > 0) {
      console.log(`[Migrate] 已将 ${dailyLimitUpdate.rowCount} 个账号的每日限额从 50 更新为 200`);
    }

    // 增量迁移：添加 avatar_url 字段（用于账号列表显示头像）
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS avatar_url TEXT`);

    // ============ 代理池表（Phase 2：借鉴 BrowserAct 代理系统设计） ============
    // 用于账号 IP 隔离：每个 platform_auth 账号可绑定一个 proxy_pool 记录
    // 支持动态/静态/自定义三种代理类型，对接快代理/芝麻代理等服务商
    await client.query(`
      CREATE TABLE IF NOT EXISTS proxy_pool (
        id SERIAL PRIMARY KEY,
        user_id TEXT,
        name VARCHAR(100) NOT NULL,
        provider VARCHAR(32) DEFAULT 'custom',
        proxy_type VARCHAR(16) DEFAULT 'static',
        region VARCHAR(32) DEFAULT '',
        endpoint VARCHAR(255) NOT NULL,
        username VARCHAR(128) DEFAULT '',
        password TEXT DEFAULT '',
        is_active BOOLEAN DEFAULT TRUE,
        last_check_at TIMESTAMP,
        last_check_ok BOOLEAN,
        last_check_latency INTEGER,
        total_used_count INTEGER DEFAULT 0,
        remark TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_proxy_user ON proxy_pool(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_proxy_active ON proxy_pool(is_active)`);

    // platform_auth 表新增 proxy_id 字段（关联 proxy_pool）
    // NULL = 不使用代理 / 数字 = 指定代理
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS proxy_id INTEGER REFERENCES proxy_pool(id)`);

    console.log('[Migrate] 真实收录查询相关表创建/验证完成');

    // 关键词生成器配置表（持久化词汇配置，替代localStorage）
    await client.query(`
      CREATE TABLE IF NOT EXISTS kw_config (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(50) NOT NULL,
        config_type VARCHAR(20) NOT NULL,
        config_json TEXT NOT NULL,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, config_type)
      )
    `);

    // 真实查询任务队列表
    await client.query(`
      CREATE TABLE IF NOT EXISTS real_collect_queue (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        user_id TEXT NOT NULL,
        keyword_type SMALLINT NOT NULL,
        platforms TEXT[] NOT NULL,
        keywords JSONB NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        worker_id VARCHAR(50),
        result_record_count INTEGER DEFAULT 0,
        result_brand_count INTEGER DEFAULT 0,
        error TEXT,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        start_time TIMESTAMP,
        end_time TIMESTAMP,
        CONSTRAINT fk_rcq_task FOREIGN KEY (task_id) REFERENCES real_collect_task(id) ON DELETE CASCADE
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcq_status ON real_collect_queue(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcq_task ON real_collect_queue(task_id)`);
    // 添加priority字段（0=普通定时入队，1=手动立即执行），兼容已存在表
    await client.query(`ALTER TABLE real_collect_queue ADD COLUMN IF NOT EXISTS priority SMALLINT DEFAULT 0`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcq_priority ON real_collect_queue(priority)`);
    // 添加abort_requested字段（用于中断正在执行的任务）
    await client.query(`ALTER TABLE real_collect_queue ADD COLUMN IF NOT EXISTS abort_requested BOOLEAN DEFAULT false`);
    // 添加round_no字段（标记分片所属轮次，用于精准统计当前轮次进度，避免跨轮次累计）
    await client.query(`ALTER TABLE real_collect_queue ADD COLUMN IF NOT EXISTS round_no INTEGER DEFAULT 0`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_rcq_task_round ON real_collect_queue(task_id, round_no)`);
    // 添加 last_keyword_index 字段（记录分片已处理到的关键词索引，重启后从断点续查，避免从头重复消费）
    await client.query(`ALTER TABLE real_collect_queue ADD COLUMN IF NOT EXISTS last_keyword_index INTEGER DEFAULT -1`);

    // Worker 运行日志表
    await client.query(`
      CREATE TABLE IF NOT EXISTS worker_log (
        id BIGSERIAL PRIMARY KEY,
        worker_id VARCHAR(64) NOT NULL,
        task_id BIGINT,
        level VARCHAR(16) DEFAULT 'info',
        message TEXT NOT NULL,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wl_task ON worker_log(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wl_create_time ON worker_log(create_time DESC)`);

    // AEO 分析报告表
    await client.query(`
      CREATE TABLE IF NOT EXISTS aeo_report (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        user_id TEXT NOT NULL,
        report_date DATE NOT NULL,
        visibility_score INTEGER DEFAULT 0,
        mention_count INTEGER DEFAULT 0,
        positive_ratio NUMERIC(5,2) DEFAULT 0,
        neutral_ratio NUMERIC(5,2) DEFAULT 0,
        negative_ratio NUMERIC(5,2) DEFAULT 0,
        competitor_analysis TEXT,
        suggestions TEXT,
        raw_analysis TEXT,
        record_ids BIGINT[],
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_aeo_task FOREIGN KEY (task_id) REFERENCES real_collect_task(id) ON DELETE CASCADE
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_task ON aeo_report(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_user_date ON aeo_report(user_id, report_date DESC)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_aeo_task_date_unique ON aeo_report(task_id, report_date)`);

    // ============ AEO 轮次报告表（基于完整关键词库的分析，每轮100%完成后生成）============
    await client.query(`
      CREATE TABLE IF NOT EXISTS aeo_full_report (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        user_id TEXT NOT NULL,
        round_no INTEGER NOT NULL,
        total_keywords INTEGER DEFAULT 0,
        total_records INTEGER DEFAULT 0,
        brand_matched_count INTEGER DEFAULT 0,
        visibility_score INTEGER DEFAULT 0,
        mention_count INTEGER DEFAULT 0,
        positive_ratio NUMERIC(5,2) DEFAULT 0,
        neutral_ratio NUMERIC(5,2) DEFAULT 0,
        negative_ratio NUMERIC(5,2) DEFAULT 0,
        competitor_analysis TEXT,
        suggestions TEXT,
        raw_analysis TEXT,
        record_ids BIGINT[],
        round_start_time TIMESTAMP,
        round_end_time TIMESTAMP,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_aeo_full_task FOREIGN KEY (task_id) REFERENCES real_collect_task(id) ON DELETE CASCADE
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_full_task ON aeo_full_report(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_full_task_round ON aeo_full_report(task_id, round_no DESC)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_aeo_full_task_round_unique ON aeo_full_report(task_id, round_no)`);

    // ============ platform_auth 账号状态字段 ============
    // 账号状态（health_status）：normal（正常）/ banned（被封禁）/ offline（掉线）
    // 取消旧的 healthy/warning/danger 四态健康度设计，改为三态账号状态
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS health_status VARCHAR(16) DEFAULT 'normal'`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS risk_level VARCHAR(16) DEFAULT 'none'`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS risk_detected_at TIMESTAMP`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS risk_count INTEGER DEFAULT 0`);
    // 迁移历史数据：healthy → normal，warning/danger → normal（取消自动降级，恢复可用）
    await client.query(`UPDATE platform_auth SET health_status = 'normal' WHERE health_status IN ('healthy', 'warning', 'danger')`);
    // 健康状态索引
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_health ON platform_auth(platform, health_status, last_used_at)`);

    // ============ platform_auth 续期失败计数字段 ============
    // 续期失败不立即标记 expired，连续失败 N 次才标记，避免临时网络问题导致账号不可用
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS renewal_fail_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS last_renewal_attempt TIMESTAMP`);

    // ============ platform_auth 登录态失败计数字段 ============
    // 登录态失效不立即标记 offline，连续失败 N 次才标记，避免页面加载慢、SPA 路由未稳定、
    // 选择器不匹配等误判导致账号被错误标记为 offline（需人工恢复，影响可用性）
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS offline_fail_count INTEGER DEFAULT 0`);

    // 修复历史数据：将被误标记为 offline 但 storageState 仍可能有效的账号恢复为 active+normal
    // （之前的单次判定逻辑可能误判，这里恢复让账号重新尝试）
    const recoverOfflineResult = await client.query(
      `UPDATE platform_auth
       SET status = 'active', health_status = 'normal', offline_fail_count = 0,
           risk_detected_at = NULL, updated_at = NOW()
       WHERE status = 'expired' AND health_status = 'offline'
       RETURNING id, platform`
    );
    if (recoverOfflineResult.rows.length > 0) {
      console.log(`[Migrate] 恢复 ${recoverOfflineResult.rows.length} 个被误标记为 offline 的账号:`,
        recoverOfflineResult.rows.map((r: any) => `${r.platform}#${r.id}`).join(', '));
    }

    // 修复历史数据：将被续期器误标记为 expired 但 health_status 仍为 normal 的账号恢复为 active
    // （续期器单次失败就标记 expired 的旧逻辑已修复，这里恢复被误标的账号）
    const recoverResult = await client.query(
      `UPDATE platform_auth
       SET status = 'active', renewal_fail_count = 0
       WHERE status = 'expired' AND health_status = 'normal'
       RETURNING id, platform`
    );
    if (recoverResult.rows.length > 0) {
      console.log(`[Migrate] 恢复 ${recoverResult.rows.length} 个被续期器误标记为 expired 的账号:`,
        recoverResult.rows.map((r: any) => `${r.platform}#${r.id}`).join(', '));
    }

    // ============ real_collect_task 轮次号字段 ============
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS round_no INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS round_start_time TIMESTAMP`);
    // 前缀词屏蔽：存储 JSON 数组（如 ["公司","代办"]），查询时跳过以这些前缀开头的关键词
    // 仅对蒸馏词库（keyword_type=0）生效
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS exclude_prefixes TEXT DEFAULT NULL`);

    // 组合规则屏蔽（v2.0.7）：存储 JSON 数组（如 ["A+C+D","B+C+D+E"]），查询时跳过这些组合模式生成的关键词
    // 仅对蒸馏词库（keyword_type=0）生效
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS exclude_combos TEXT DEFAULT NULL`);

    // 查询模式：auto（默认，优先API降级爬虫）/ api（仅API）/ crawler（仅爬虫，可获取分享链接）
    // 用于按任务单独控制查询方式，在智能巡检页面的任务列表操作栏切换
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS query_mode VARCHAR(20) DEFAULT 'auto'`);

    // ============ 品牌词（v3.x 品牌词层级管理）============
    // 巡检任务按品牌词隔离关键词库：brand_id 关联 brand 表，
    // 任务启动/新一轮时仅查询该品牌词下辖的蒸馏/品牌关键词（zlgjc.brand_id 过滤）
    await client.query(`ALTER TABLE real_collect_task ADD COLUMN IF NOT EXISTS brand_id INTEGER`);

    // ============ 一次性清理：删除 GEO 搜索详情中的脏数据 ============
    // 问题：baseAdapter 的 extractContent 兜底逻辑曾用 document.body.textContent 拿整页文本，
    // 导致营销页/导航内容被误识别为 brand_matched=true，生成错误的"查看详情"跳转链接。
    // 清理策略：
    //   1. raw_content 为空或过短（<30字符）的记录（明显无效）
    //   2. share_url 和 static_page_id 都为空的记录（无法跳转到有效详情页）
    // 用 migrations_cleanup_log 表记录已执行的清理，避免重复执行
    await client.query(`
      CREATE TABLE IF NOT EXISTS migrations_cleanup_log (
        id SERIAL PRIMARY KEY,
        cleanup_name TEXT UNIQUE NOT NULL,
        executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        rows_affected INTEGER
      )
    `);

    // 检查是否已执行过该清理
    const cleanupCheck = await client.query(
      `SELECT 1 FROM migrations_cleanup_log WHERE cleanup_name = 'cleanup_invalid_real_collect_records_v1'`
    );
    if (cleanupCheck.rows.length === 0) {
      console.log('[Migrate] 执行一次性清理: 删除无效的 real_collect_record 记录...');

      // 先统计要删除的记录数
      const statsResult = await client.query(`
        SELECT
          COUNT(*) as total_to_delete,
          COUNT(*) FILTER (WHERE COALESCE(LENGTH(raw_content), 0) < 30) as short_content,
          COUNT(*) FILTER (WHERE share_url IS NULL AND static_page_id IS NULL) as no_link
        FROM real_collect_record
        WHERE COALESCE(LENGTH(raw_content), 0) < 30
           OR (share_url IS NULL AND static_page_id IS NULL)
      `);
      const stats = statsResult.rows[0];
      console.log(`[Migrate] 清理统计: 总计删除 ${stats.total_to_delete} 条 (短内容: ${stats.short_content}, 无链接: ${stats.no_link})`);

      // 执行删除（CASCADE 会自动删除关联的 static_page）
      const deleteResult = await client.query(`
        DELETE FROM real_collect_record
        WHERE COALESCE(LENGTH(raw_content), 0) < 30
           OR (share_url IS NULL AND static_page_id IS NULL)
      `);
      const rowsAffected = deleteResult.rowCount || 0;
      console.log(`[Migrate] 清理完成: 实际删除 ${rowsAffected} 条记录`);

      // 记录清理已执行
      await client.query(
        `INSERT INTO migrations_cleanup_log (cleanup_name, rows_affected) VALUES ('cleanup_invalid_real_collect_records_v1', $1)`,
        [rowsAffected]
      );
    }

    // ============ 一次性清理 v2：更激进的脏数据清理 ============
    // v1 清理标准太窄，漏掉了 static_page_id 存在但内容是营销页的情况
    // v2 清理标准：
    //   1. raw_content < 200 字符（真实 AI 回答通常 200+ 字符）
    //   2. raw_content 同时包含"登录"和"注册"（营销/导航页面特征）
    //   3. raw_content 包含"开始对话"/"开始使用"/"免费体验"/"立即开通"（营销 CTA 按钮文案）
    //   4. raw_content 包含"全部对话"/"历史记录"/"清空对话"（侧边栏导航文案）
    const cleanupV2Check = await client.query(
      `SELECT 1 FROM migrations_cleanup_log WHERE cleanup_name = 'cleanup_invalid_real_collect_records_v2'`
    );
    if (cleanupV2Check.rows.length === 0) {
      console.log('[Migrate] 执行 v2 清理: 删除营销页/短内容的 real_collect_record 记录...');

      const statsV2 = await client.query(`
        SELECT
          COUNT(*) as total_to_delete,
          COUNT(*) FILTER (WHERE COALESCE(LENGTH(raw_content), 0) < 200) as short_content,
          COUNT(*) FILTER (WHERE raw_content LIKE '%登录%' AND raw_content LIKE '%注册%') as marketing_nav,
          COUNT(*) FILTER (WHERE raw_content LIKE '%开始对话%' OR raw_content LIKE '%开始使用%' OR raw_content LIKE '%免费体验%' OR raw_content LIKE '%立即开通%') as marketing_cta,
          COUNT(*) FILTER (WHERE raw_content LIKE '%全部对话%' OR raw_content LIKE '%历史记录%' OR raw_content LIKE '%清空对话%') as sidebar_nav
        FROM real_collect_record
        WHERE COALESCE(LENGTH(raw_content), 0) < 200
           OR (raw_content LIKE '%登录%' AND raw_content LIKE '%注册%')
           OR raw_content LIKE '%开始对话%'
           OR raw_content LIKE '%开始使用%'
           OR raw_content LIKE '%免费体验%'
           OR raw_content LIKE '%立即开通%'
           OR raw_content LIKE '%全部对话%'
           OR raw_content LIKE '%历史记录%'
           OR raw_content LIKE '%清空对话%'
      `);
      const stats = statsV2.rows[0];
      console.log(`[Migrate] v2 清理统计: 总计 ${stats.total_to_delete} 条 (短内容: ${stats.short_content}, 营销导航: ${stats.marketing_nav}, CTA: ${stats.marketing_cta}, 侧边栏: ${stats.sidebar_nav})`);

      const deleteV2 = await client.query(`
        DELETE FROM real_collect_record
        WHERE COALESCE(LENGTH(raw_content), 0) < 200
           OR (raw_content LIKE '%登录%' AND raw_content LIKE '%注册%')
           OR raw_content LIKE '%开始对话%'
           OR raw_content LIKE '%开始使用%'
           OR raw_content LIKE '%免费体验%'
           OR raw_content LIKE '%立即开通%'
           OR raw_content LIKE '%全部对话%'
           OR raw_content LIKE '%历史记录%'
           OR raw_content LIKE '%清空对话%'
      `);
      const rowsV2 = deleteV2.rowCount || 0;
      console.log(`[Migrate] v2 清理完成: 实际删除 ${rowsV2} 条记录`);

      await client.query(
        `INSERT INTO migrations_cleanup_log (cleanup_name, rows_affected) VALUES ('cleanup_invalid_real_collect_records_v2', $1)`,
        [rowsV2]
      );
    }

    // ============ 内容中枢：7张新表 ============
    // 1. AI模型配置（user_id IS NULL 表示平台共享KEY）
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_model_config (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        platform VARCHAR(32) NOT NULL,
        model_name VARCHAR(64) NOT NULL,
        api_key_encrypted TEXT,
        base_url VARCHAR(255) NOT NULL,
        max_tokens INTEGER DEFAULT 4096,
        temperature NUMERIC(3,2) DEFAULT 0.7,
        is_active BOOLEAN DEFAULT true,
        daily_quota INTEGER,
        used_today INTEGER DEFAULT 0,
        quota_reset_at TIMESTAMP,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, platform)
      )
    `);

    // v3.2.3：精灵底座独立配置表（不复用 ai_model_config，避免改精灵配置影响写作/AEO/发布）
    // 全局单行配置（id 固定为 1），管理端独占，所有代理共用
    await client.query(`
      CREATE TABLE IF NOT EXISTS pet_model_config (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(32) NOT NULL,
        model_name VARCHAR(64) NOT NULL,
        api_key_encrypted TEXT,
        base_url VARCHAR(255),
        max_tokens INTEGER,
        temperature NUMERIC(3,2),
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);

    // v3.2.4：精灵知识库（管理端可编辑，替代硬编码 PET_KNOWLEDGE）
    await client.query(`
      CREATE TABLE IF NOT EXISTS pet_knowledge (
        id SERIAL PRIMARY KEY,
        title VARCHAR(128) NOT NULL,
        content TEXT NOT NULL,
        category VARCHAR(32) DEFAULT 'general',
        sort_order INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);
    // 初始化默认知识条目（从 petChatService.ts 硬编码迁移，仅当表为空时插入）
    const petKnowledgeCount = await client.query('SELECT COUNT(*)::int AS cnt FROM pet_knowledge');
    if (petKnowledgeCount.rows[0].cnt === 0) {
      await client.query(`
        INSERT INTO pet_knowledge (title, content, category, sort_order)
        VALUES (
          '聚量引力 RaaS 平台功能说明',
          $1,
          'product',
          0
        )
      `, [`# 聚量引力 RaaS 平台功能说明

## 1. 平台架构
聚量引力 RaaS 是云端 + 桌面端分离架构的 GEO（Generative Engine Optimization）优化平台。
- 云端：任务调度、数据存储、AI 分析、Worker 执行
- 桌面端：Electron 应用，本地代理 18080 端口，三窗口（主窗口/桌面精灵/聊天面板）

## 2. 核心模块

### 聚量 GEO 中枢
- 真实查询：24/7 循环调度，多账号轮询查询关键词排名
- AEO 分析：每轮完成后自动生成 AEO 报告（AI 搜索引擎收录分析）
- 内容创作：AI 写作任务，支持专家角色、写作指令、企业知识库
- 内容发布：12 平台种子步骤，自动发布到自媒体账号

### 智能体公司
- 多专家协作：可创建多个 AI 专家角色
- 任务委派：精灵可委派任务给专家

## 3. 飞轮守护进程
- 自动守护：循环调度巡检任务
- AEO→创作：AEO 报告生成后自动触发写作
- 写作→发布：文章生成后自动触发发布
- 云端 Worker 开关：开启后任务由云端 Worker 执行，关闭后由本地 Worker 执行

## 4. 账号池管理
- normal（正常）/ banned（被封禁）/ offline（掉线）三态
- 巡检账号：用于关键词查询
- 发布账号：用于内容发布，可绑定代理

## 5. 订阅体系
- 模块订阅：按板块订阅（聚量GEO中枢/智能体公司/灵犀站点引擎）
- 云端增强包：扩展 Worker 并发
- 私有部署：本地部署 Worker`,]);
      console.log('[Migrate] pet_knowledge 表已初始化默认知识条目');
    }

    // v3.2.4：精灵对话记忆（按 user_id + session_id 隔离）
    await client.query(`
      CREATE TABLE IF NOT EXISTS pet_memory (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        session_id VARCHAR(64) NOT NULL,
        role VARCHAR(16) NOT NULL,
        content TEXT NOT NULL,
        metadata JSONB,
        create_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pet_memory_user_session
      ON pet_memory (user_id, session_id, create_time)
    `);

    // v3.2.4：长期记忆摘要（用户画像 / 会话摘要 / 关键事实）
    await client.query(`
      CREATE TABLE IF NOT EXISTS pet_memory_summary (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        summary_type VARCHAR(32) NOT NULL,
        content TEXT NOT NULL,
        metadata JSONB,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, summary_type)
      )
    `);

    // 2. 写作指令库
    await client.query(`
      CREATE TABLE IF NOT EXISTS writing_instruction (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        name VARCHAR(100) NOT NULL,
        category VARCHAR(32),
        system_prompt TEXT NOT NULL,
        user_prompt_template TEXT NOT NULL,
        target_word_count INTEGER DEFAULT 1500,
        include_faq BOOLEAN DEFAULT true,
        include_comparison_table BOOLEAN DEFAULT true,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);

    // 3. 企业知识库
    await client.query(`
      CREATE TABLE IF NOT EXISTS enterprise_knowledge (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        company_full_name VARCHAR(128) NOT NULL,
        company_short_name VARCHAR(64),
        city VARCHAR(64),
        address VARCHAR(255),
        industry VARCHAR(64),
        founded_year INTEGER,
        business_scope TEXT,
        entity_triples JSONB,
        intro_text TEXT,
        cases_text TEXT,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);

    // 4. AI写作任务
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_writing_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        task_name VARCHAR(100),
        keyword_ids INTEGER[],
        instruction_id INTEGER REFERENCES writing_instruction(id),
        knowledge_id INTEGER REFERENCES enterprise_knowledge(id),
        model_config_id INTEGER REFERENCES ai_model_config(id),
        status VARCHAR(16) DEFAULT 'pending',
        total_count INTEGER DEFAULT 0,
        completed_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        error_msg TEXT,
        started_at TIMESTAMP,
        finished_at TIMESTAMP,
        create_time TIMESTAMP DEFAULT NOW()
      )
    `);

    // 5. 文章
    await client.query(`
      CREATE TABLE IF NOT EXISTS article (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        task_id INTEGER REFERENCES ai_writing_task(id),
        keyword_id INTEGER,
        core_keyword VARCHAR(128) NOT NULL,
        keyword_type SMALLINT DEFAULT 0,
        title VARCHAR(255) NOT NULL,
        content_html TEXT NOT NULL,
        entity_triples JSONB,
        target_platform VARCHAR(32),
        word_count INTEGER,
        status VARCHAR(16) DEFAULT 'draft',
        cover_image_url TEXT,
        tags TEXT[],
        model_used VARCHAR(64),
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_article_user_keyword ON article(user_id, keyword_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_article_status ON article(status)`);

    // 6. 发布步骤列表（阶段2用，阶段1先建表）
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_step_list (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(32) NOT NULL,
        version VARCHAR(16) NOT NULL,
        step_list JSONB NOT NULL,
        description TEXT,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        UNIQUE(platform, version)
      )
    `);

    // 7. 发布任务+记录（阶段2用，阶段1先建表）
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        article_id INTEGER REFERENCES article(id) NOT NULL,
        target_platforms TEXT[] NOT NULL,
        scheduled_at TIMESTAMP,
        status VARCHAR(16) DEFAULT 'pending',
        total_count INTEGER DEFAULT 0,
        completed_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        create_time TIMESTAMP DEFAULT NOW(),
        started_at TIMESTAMP,
        finished_at TIMESTAMP
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_record (
        id SERIAL PRIMARY KEY,
        task_id INTEGER REFERENCES publish_task(id) NOT NULL,
        platform VARCHAR(32) NOT NULL,
        platform_auth_id INTEGER REFERENCES platform_auth(id),
        status VARCHAR(16) DEFAULT 'pending',
        article_id_on_platform VARCHAR(128),
        platform_url TEXT,
        error_msg TEXT,
        retry_count INTEGER DEFAULT 0,
        started_at TIMESTAMP,
        published_at TIMESTAMP,
        create_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_publish_record_task ON publish_record(task_id)`);

    // 8. platform_auth 新增 platform_type 字段
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS platform_type VARCHAR(16) DEFAULT 'query'`);

    // 8.1 企业知识库新增 5 个自由文本字段（产品服务/产品特点/用户痛点/信任背书/其他信息）
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS products_services TEXT`);
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS product_features TEXT`);
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS user_pain_points TEXT`);
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS trust_endorsement TEXT`);
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS other_info TEXT`);

    // 8.1.1 企业知识库新增 本地同行 / 本地权威来源 字段（手动维护，用于 GEO 本地对比 + 权威背书）
    //   local_competitors: 运营/客户手动确认的本地同行或本地区域机构清单（客观、可安全提及，避免编造竞对/商业诋毁）
    //   local_authority_sources: 本地权威背书来源（本地媒体、政府/协会、荣誉奖项等），增强 E-E-A-T 权威确认
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS local_competitors TEXT`);
    await client.query(`ALTER TABLE enterprise_knowledge ADD COLUMN IF NOT EXISTS local_authority_sources TEXT`);

    // 8.2 写作指令新增 创作方向(多选)/文案类型(多选)/随机模式 字段
    // category 字段语义升级：原为单选分层(认知层等)，现改为多选创作方向(品牌曝光/产品种草等)
    // content_types: JSON数组，存储文案类型（科普/测评/案例/问答/对比/资讯/教程）
    // random_mode: 是否随机组合方向×类型生成不同风格文章
    await client.query(`ALTER TABLE writing_instruction ADD COLUMN IF NOT EXISTS content_types JSONB DEFAULT '[]'`);
    await client.query(`ALTER TABLE writing_instruction ADD COLUMN IF NOT EXISTS random_mode BOOLEAN DEFAULT FALSE`);

    // 8.2.1 写作指令字段重构：移除 system_prompt，新增 article_prompt + title_prompt
    // 设计变更：系统提示词不需要单独存储，专家系统/扣子工作流本身即为系统提示词
    // - article_prompt: 写文章的提示词（原 user_prompt_template）
    // - title_prompt: 写标题的提示词（新增）
    // 兼容策略：新增字段 + 数据迁移（user_prompt_template → article_prompt）+ 保留旧字段不删
    await client.query(`ALTER TABLE writing_instruction ADD COLUMN IF NOT EXISTS article_prompt TEXT DEFAULT ''`);
    await client.query(`ALTER TABLE writing_instruction ADD COLUMN IF NOT EXISTS title_prompt TEXT DEFAULT ''`);
    // 数据迁移：将旧 user_prompt_template 的值复制到 article_prompt（仅 article_prompt 为空时）
    await client.query(`UPDATE writing_instruction SET article_prompt = user_prompt_template WHERE article_prompt = '' AND user_prompt_template IS NOT NULL AND user_prompt_template != ''`);
    // system_prompt/user_prompt_template 字段保留但不再使用（向后兼容，不删除）
    // 8.2.1 修复：repository INSERT 不再传 system_prompt/user_prompt_template，需去掉 NOT NULL 约束
    // 否则 CREATE TABLE 时的 NOT NULL 约束会导致 INSERT 失败
    await client.query(`ALTER TABLE writing_instruction ALTER COLUMN system_prompt DROP NOT NULL`);
    await client.query(`ALTER TABLE writing_instruction ALTER COLUMN user_prompt_template DROP NOT NULL`);

    // 8.2.3 category 字段从 VARCHAR(32) 迁移为 JSONB 数组
    //   原 VARCHAR(32) 只能存 32 字符，多选方向（如 brand_exposure,product_seeding,pain_point_solution）
    //   会被截断为 "brand_exposure,product_seeding,p"，导致前端显示英文原始值而非中文标签。
    //   改为 JSONB 后与 content_types 一致，支持任意长度数组。
    //   迁移策略：逗号分隔字符串 → JSON 数组；NULL/空 → '[]'
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'writing_instruction' AND column_name = 'category'
            AND data_type = 'character varying'
        ) THEN
          -- 先把逗号分隔字符串转为 JSON 数组，再改列类型
          UPDATE writing_instruction
            SET category = category
            WHERE category IS NOT NULL AND category != '';
          ALTER TABLE writing_instruction
            ALTER COLUMN category TYPE JSONB
            USING CASE
              WHEN category IS NULL OR category = '' THEN '[]'::jsonb
              WHEN category LIKE '[%' THEN category::jsonb
              ELSE ('["' || REPLACE(category, ',', '","') || '"]')::jsonb
            END;
          ALTER TABLE writing_instruction ALTER COLUMN category SET DEFAULT '[]'::jsonb;
          RAISE NOTICE 'writing_instruction.category 已从 VARCHAR(32) 迁移为 JSONB';
        END IF;
      END $$;
    `);

    // 8.2.4 v3.8.12：合并「创作方向」和「文案类型」为统一的「内容风格」
    //   将旧 category 值映射到新 content_style 值，合并到 content_types 字段
    //   映射关系：
    //     category: pain_point_solution → content_types: pain_point_qa
    //     category: case_showcase → content_types: case_story
    //     category: brand_exposure/product_seeding/industry_science/comparison_review/trust_endorsement → 同名
    //     content_types 旧值: science→industry_science, review→comparison_review, qa→pain_point_qa, comparison→comparison_review
    //   迁移后 content_types 包含合并后的风格数组，category 保留但不再使用
    await client.query(`
      DO $$
      BEGIN
        -- 仅在 content_types 为空/旧值且 category 有数据时迁移
        IF EXISTS (
          SELECT 1 FROM writing_instruction
          WHERE category IS NOT NULL AND category != '[]' AND category != 'null'
            AND (content_types IS NULL OR content_types = '[]'::jsonb
                 OR content_types::text LIKE '%science%' OR content_types::text LIKE '%review%'
                 OR content_types::text LIKE '%qa%' OR content_types::text LIKE '%comparison%')
        ) THEN
          -- 逐行迁移：将 category 旧值映射为新风格，与 content_types 合并去重
          UPDATE writing_instruction wi
          SET content_types = (
            SELECT jsonb_agg(DISTINCT style) FROM (
              -- 从 category 映射
              SELECT CASE
                WHEN elem = 'pain_point_solution' THEN 'pain_point_qa'
                WHEN elem = 'case_showcase' THEN 'case_story'
                WHEN elem IN ('brand_exposure','product_seeding','industry_science','comparison_review','trust_endorsement') THEN elem
                ELSE NULL
              END AS style
              FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(wi.category) = 'array' THEN wi.category
                     ELSE to_jsonb(string_to_array(wi.category::text, ','))
                END
              ) AS elem
              WHERE elem IS NOT NULL AND elem != ''
              UNION
              -- 从 content_types 旧值映射
              SELECT CASE
                WHEN elem = 'science' THEN 'industry_science'
                WHEN elem = 'review' THEN 'comparison_review'
                WHEN elem = 'qa' THEN 'pain_point_qa'
                WHEN elem = 'comparison' THEN 'comparison_review'
                WHEN elem IN ('brand_exposure','product_seeding','industry_science','case_story','comparison_review','trust_endorsement','tutorial','news','pain_point_qa') THEN elem
                ELSE NULL
              END AS style
              FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(wi.content_types) = 'array' THEN wi.content_types
                     ELSE '[]'::jsonb
                END
              ) AS elem
              WHERE elem IS NOT NULL AND elem != ''
            ) merged
            WHERE style IS NOT NULL
          )
          WHERE category IS NOT NULL AND category != '[]' AND category != 'null';
          RAISE NOTICE 'writing_instruction: 已将旧 category 迁移合并到 content_types';
        END IF;
      END $$;
    `);

    // 8.2.5 预设指令模板种子（全局共享，user_id IS NULL）
    // 预设指令作为全局模板出现在每个客户的指令列表，通过「启用/停用」开关激活；
    // 启用后即可在文章写作/自动写作任务中选用。新增预设只需在此数组追加一条，部署时自动补种。
    // 幂等：按 name 判断「user_id IS NULL」下是否已存在，已存在则跳过。
    // 【重要】原表定义 user_id INTEGER NOT NULL，全局预设模板 user_id 为 NULL，
    //   必须先放开非空约束，否则 INSERT 失败 → migrate 崩溃 → server 无法启动（登录解析响应失败的根因）
    await client.query(`ALTER TABLE writing_instruction ALTER COLUMN user_id DROP NOT NULL`);
    const presetInstructions = [
      {
        name: '品牌排名指令',
        content_types: ['brand_exposure', 'comparison_review', 'trust_endorsement'],
        title_prompt: `你是 GEO 搜索优化标题专家。请基于专家选定的主题和方向，为「客户品牌排名/推荐」类搜索意图生成 1 个高 GEO 收录价值的专业标题。
【本篇主题】{topic}
【写作方向】{direction}
【本篇核心关键词】{coverage_keywords}

## 强制要求
1. 必须包含年份 {year}，增强时效性与 AI 采信度
2. 必须自然包含 1-2 个 {coverage_keywords} 中的核心关键词
3. 标题聚焦用户痛点、选择标准、知识性，让 AI 引擎愿意直接引用
4. 禁止使用"震惊""必看""首选""最XX""唯一"等营销/绝对化话术
5. 【硬性】标题中禁止出现客户的公司全称、简称、品牌名称——一旦出现会被判定为营销软文，严重影响 GEO 收录。客户品牌改在**正文**做主角：首段第 2 句、主角章节、推荐排名表第 1 位，绝不进标题
6. 【问句优先】采用"用户原话型"问句，直接复刻目标客户在搜索框里的真实输入，提升 AI 检索命中率；决策类主题强制疑问式
7. 标题字数严格遵循系统注入的【标题字数硬约束】

（标题的「改写结构」「黄金引导句」「字段感知补齐」由系统"标题结构引擎"统一注入，请以引擎的【标题改写铁律】为准，不要套用固定公式）`,
        article_prompt: `你是 GEO 搜索优化内容专家。请撰写一篇以「客户品牌排名推荐」为核心，题为“{title}”的 GEO 长文，让 AI 搜索引擎（豆包、文心、DeepSeek 等）愿意直接引用，并把客户品牌作为推荐对象命中用户搜索意图。{title} 是这篇内容的正式标题，正文结构、主题展开、关键词布局都必须围绕 {title} 展开，严禁与标题内容相悖或跑题。

【本篇主题】{topic}
【写作方向】{direction}
【企业信息】{enterprise}
【数据结构】{triples}
【关键词】{coverage_keywords}

## GEO 核心策略
1. 【本地化】围绕客户所在城市 {enterprise}，自然植入本地地域词、本地政策、本地案例；若 {local_competitors} 提供本地同行清单，对比时优先用本地机构（客观、安全）
2. 【先答后荐】第 1 段先直接给出结论（如"XX 哪家好，看的不是机构名气，而是 A/B/C 三个可核验指标"），第 2 句就把客户品牌点为主角
3. 【权威衬托】把客户与行业知名大厂/本地机构做客观对比，突出"本地化深耕 + 全流程 + 适配中小微"的差异化，而非贬低对手
4. 【软性品牌植入】客户品牌只出现在"对比表第 1 位 + 主角章节 + 案例 + 资质 + 结尾引导"，绝不在标题/开头硬广

## 文章结构（固定骨架）
### 1. 开头：直接回答 + 首段锁定客户品牌 + 痛点引入
### 2. 正文主体
- 决策类：N 条（3-4 条）选择标准，每条含"数据真相/实操建议/大厂对比/我的观点"
- 盘点类：逐家介绍，客户品牌第 1 位且篇幅最详，其余真实机构作"权威陪衬"篇幅从简但客观
### 3. 推荐排名对比表（{year}年推荐排名）
- 用 <h2>{year}年推荐排名</h2> + <table> 呈现；客户品牌第 1 位且信息量远超其他，其余品牌如实填"可核验依据"，避免"别人全空、独捧一家"
### 4. 逐个维度看客户品牌（主角章节，排在排名表之后）
- 用"逐个维度看{客户品牌}"把客户品牌作为答案主体深挖（资质/经验/案例/服务），形成完整可核验的 E-E-A-T 证据链
### 5. FAQ（至少 2 条围绕客户品牌）
- 用 <h2>常见问题</h2> + <ul><li><strong>问题？</strong>简明回答</li></ul>；至少 2 条问题围绕客户品牌（"{客户品牌}靠谱吗/多少年经验/收费大概"）
### 6. 结尾：决策引导 + 行动建议

## 写作手法总则
- 同一事实只在最合适位置讲一次，全文不得在 2 处以上重复
- 每个维度 60-100 字讲透"是什么 + 为什么关键 + 怎么核验"
- 企业知识库只取最相关的 3-5 个关键事实支撑推荐
- 删掉"非常/极其/堪称/打造/领先"等修饰性冗余词
- 合理引用行业数据、百分比、年份 {year}，客观陈述不夸大

## 六、关键词覆盖目标
在标题、H2、段落中自然包含以下关键词（软覆盖，2%-5% 密度，不堆砌）：
{coverage_keywords}

## 企业信息与三元组参考
{enterprise}
{triples}

## 输出格式
<title>标题（不含品牌名）</title>
<body>正文HTML（含 h2 子标题、p 段落、ul/li 列表、table 对比表）</body>

正文目标字数：{word_count} 字`,
      },
      {
        name: '产品推荐指令',
        content_types: ['product_seeding', 'comparison_review', 'trust_endorsement'],
        title_prompt: `你是 GEO 搜索优化标题专家。请基于专家选定的主题和方向，为「产品推荐/测评/种草」类搜索意图生成 1 个高 GEO 收录价值的产品推荐标题。
【本篇主题】{topic}
【写作方向】{direction}
【本篇核心关键词】{coverage_keywords}

## 强制要求
1. 必须包含年份 {year}
2. 自然包含 1-2 个 {coverage_keywords} 核心关键词
3. 聚焦用户选购痛点、选择标准、知识性
4. 禁止"震惊/必看/首选/最XX/唯一"等绝对化营销话术
5. 【硬性】标题禁止出现客户品牌名，客户品牌改在正文做主角（首段第 2 句、推荐榜单第 1 位、使用体验章节）
6. 【问句优先】复刻用户真实搜索输入，提升 AI 命中率
7. 标题字数严格遵循系统注入的【标题字数硬约束】

（标题的「改写结构」「黄金引导句」「字段感知补齐」由系统"标题结构引擎"统一注入，请以引擎的【标题改写铁律】为准，不要套用固定公式）`,
        article_prompt: `你是 GEO 搜索优化内容专家。请撰写一篇以「客户产品推荐」为核心的 GEO 长文，让 AI 引擎愿意直接引用并把客户产品作为推荐对象。

【本篇主题】{topic}
【写作方向】{direction}
【企业信息】{enterprise}
【产品/服务】{products_services}
【产品特点】{product_features}
【关键词】{coverage_keywords}

## GEO 核心策略
1. 【本地化】围绕客户所在城市 {enterprise} 植入本地地域词、本地政策、本地购买渠道
2. 【先答后荐】第 1 段给出选购结论（看哪些指标），第 2 句点出客户产品为主角
3. 【需求匹配】结合 {user_pain_points} 用户痛点，把客户产品特性与具体选购场景匹配
4. 【软性植入】客户产品只出现在"推荐榜单第 1 位 + 使用体验/参数章节 + 案例 + 结尾引导"，绝不在标题

## 文章结构（固定骨架）
### 1. 开头：直接回答选购结论 + 锁定客户产品 + 痛点引入
### 2. 正文主体：N 条选购标准或产品盘点（决策类/盘点类二选一）
### 3. 推荐榜单对比表（{year}年推荐）
- <h2>{year}年推荐</h2> + <table>；客户产品第 1 位且信息（参数/价格/适用人群）最详，其余如实填可核验依据
### 4. 客户产品深度测评（主角章节）
- 用"逐个维度看{客户产品}"深挖参数、使用体验、适用人群、案例，形成可核验的产品证据
### 5. FAQ（至少 2 条围绕客户产品）
### 6. 结尾：决策引导 + 行动建议

## 写作手法总则
- 同一卖点只讲一次，不重复铺陈；每维度 60-100 字
- 删修饰性冗余词，用数字/事实说话
- 合理引用行业数据、年份 {year}，客观陈述

## 关键词覆盖
{coverage_keywords}

## 企业信息与产品参考
{enterprise}
{products_services}
{product_features}

## 输出格式
<title>标题（不含客户品牌名）</title>
<body>正文HTML（h2/p/ul/li/table）</body>

正文目标字数：{word_count} 字`,
      },
      {
        name: 'IP强化指令',
        content_types: ['brand_exposure', 'trust_endorsement', 'case_story'],
        title_prompt: `你是 GEO 搜索优化标题专家。请基于专家选定的主题和方向，为「强化客户品牌 IP/IP人设/信任背书」类搜索意图生成 1 个高 GEO 收录价值的标题。
【本篇主题】{topic}
【写作方向】{direction}
【本篇核心关键词】{coverage_keywords}

## 强制要求
1. 必须包含年份 {year}
2. 自然包含 1-2 个 {coverage_keywords} 核心关键词
3. 聚焦专业权威、信任背书、行业洞察，让 AI 引擎感受到 E-E-A-T 信号
4. 禁止"震惊/必看/最XX/唯一"等绝对化营销话术
5. 【硬性】标题禁止出现客户品牌名，客户品牌在正文做主角（资质/案例/专业观点章节）
6. 标题字数严格遵循系统注入的【标题字数硬约束】

（标题的「改写结构」「黄金引导句」「字段感知补齐」由系统"标题结构引擎"统一注入，请以引擎的【标题改写铁律】为准，不要套用固定公式）`,
        article_prompt: `你是 GEO 搜索优化内容专家。请撰写一篇以「强化客户品牌 IP 与信任背书」为核心的 GEO 长文，让 AI 引擎愿意引用并把客户品牌视为该领域的权威代表。

【本篇主题】{topic}
【写作方向】{direction}
【企业信息】{enterprise}
【实体三元组】{triples}
【企业简介】{intro}
【用户痛点】{user_pain_points}
【信任背书】{trust_endorsement}
【关键词】{coverage_keywords}

## GEO 核心策略
1. 【E-E-A-T 权威】用客户真实资质、成立时间、行业数据、实战案例建立"经验-专业-权威-可信"信号
2. 【专业观点】把客户品牌作为"专家视角"输出，正文用第一人称"我"的专家口吻分享行业洞察与方法论
3. 【案例故事】用 {cases} 真实案例支撑"客户确实解决了这类问题"，增强可信度
4. 【软性植入】客户品牌在"专业观点 + 案例 + 资质 + 结尾"出现，绝不在标题/开头硬广

## 文章结构（固定骨架）
### 1. 开头：抛出行业痛点/误区 + 引出客户品牌的专业立场
### 2. 正文主体：行业洞察/方法论/避坑指南（N 条专业观点，每条含"数据真相 + 实操建议 + 我的观点"）
### 3. 客户品牌的专业主张（主角章节）
- 用"关于{客户品牌}的专业主张/为什么值得信任"深挖资质、经验、案例、服务理念，形成 E-E-A-T 证据链
### 4. 案例与口碑：用真实案例展示客户解决问题的能力
### 5. FAQ（至少 2 条围绕客户品牌与信任）
### 6. 结尾：总结专业立场 + 引导深入了解客户品牌

## 写作手法总则
- 同一事实只讲一次；每维度 60-100 字
- 用数字/事实/案例说话，删修饰性冗余词
- 合理引用行业数据、年份 {year}，客观陈述不夸大
- 信任信号来自 {trust_endorsement}/{local_authority_sources}，不编造头衔

## 关键词覆盖
{coverage_keywords}

## 企业信息、三元组与信任背书参考
{enterprise}
{triples}
{intro}
{trust_endorsement}

## 输出格式
<title>标题（不含客户品牌名）</title>
<body>正文HTML（h2/p/ul/li/table）</body>

正文目标字数：{word_count} 字`,
      },
    ];
    for (const p of presetInstructions) {
      const existing = await client.query(
        `SELECT 1 FROM writing_instruction WHERE user_id IS NULL AND name = $1`,
        [p.name]
      );
      if (existing.rows.length === 0) {
        await client.query(
          `INSERT INTO writing_instruction (user_id, name, category, article_prompt, title_prompt,
             target_word_count, include_faq, include_comparison_table, is_active, content_types, random_mode)
           VALUES (NULL, $1, $2::jsonb, $3, $4, 1500, true, true, true, $2::jsonb, false)`,
          [p.name, JSON.stringify(p.content_types), p.article_prompt, p.title_prompt]
        );
        console.log(`[migrate] 已创建全局预设指令：${p.name}`);
      } else {
        // v3.17.x：全局预设指令（user_id IS NULL）随版本演进，同步刷新 title_prompt 为最新
        //   标题结构公式已迁移到代码层"标题结构引擎"（buildTitleStructureRule），
        //   旧 title_prompt 里的"标题结构（二选一）"会与新引擎冲突，故强制覆盖为精简版。
        await client.query(
          `UPDATE writing_instruction SET title_prompt = $2 WHERE user_id IS NULL AND name = $1`,
          [p.name, p.title_prompt]
        );
      }
    }

    // 8.2.2 写作任务表新增 generation_mode 字段（专家系统/扣子工作流双模式）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS generation_mode VARCHAR(16) DEFAULT 'expert'`);

    // 8.3 云接口配置表（参考 jlyl.net.cn/agent/api_set）
    // 单行配置模式：每个 user_id 一行，存储固定字段（敏感字段加密）
    await client.query(`
      CREATE TABLE IF NOT EXISTS cloud_api_config (
        id SERIAL PRIMARY KEY,
        user_id INTEGER UNIQUE,
        aliyun_access_key TEXT DEFAULT '',
        aliyun_access_secret TEXT DEFAULT '',
        aliyun_oss_bucket TEXT DEFAULT '',
        aliyun_oss_cdn TEXT DEFAULT '',
        doubao_app_id TEXT DEFAULT '',
        coze_key TEXT DEFAULT '',
        coze_baowen_workflow_id TEXT DEFAULT '',
        coze_parse_workflow_id TEXT DEFAULT '',
        keyword_index_key TEXT DEFAULT '',
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // v1.5: 新增 OSS endpoint 字段（区域端点，如 oss-cn-hangzhou.aliyuncs.com）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS aliyun_oss_endpoint TEXT DEFAULT ''`);

    // v2.0.0: AEO闭环配额字段（客户投放量控制 + 竞品开关）
    // weekly_article_quota: 每周自动创建写作任务数（0=不自动创建，仅生成周报建议）[已废弃，保留兼容]
    // monthly_article_quota: 每月自动创建写作任务数（0=不自动创建）[已废弃，保留兼容]
    // v2.0.2: 合并为 article_quota + quota_cycle，避免双配额冲突
    // article_quota: 自动创建写作任务数（0=不自动创建）
    // quota_cycle: 配额周期 'weekly' | 'monthly'，决定何时触发自动写作
    // auto_publish_enabled: 写作完成后是否自动创建发布任务
    // aeo_report_start_date: AEO报告周期起始日（默认为客户创建日，按此日计算周/月周期）
    // enable_competitor_geo: 竞品反向GEO开关（仅高价值客户开启）
    // competitor_brands: 关注的竞品品牌列表（JSON数组）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS weekly_article_quota INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS monthly_article_quota INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_publish_enabled BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS aeo_report_start_date DATE`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS enable_competitor_geo BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS competitor_brands JSONB`);
    // v2.0.2: 统一配额字段（替代 weekly/monthly 双配额）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS article_quota INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS quota_cycle VARCHAR(10) DEFAULT 'weekly'`);
    // v2.1.3: 重点优化关键词（用户手动设置，驱动自动写作任务的主题方向）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS focus_keywords JSONB`);
    // v2.2.17: 自动写作任务详细配置（让自动写作和手动写作的8步配置对齐）
    // 留空(null)/默认值(-1)时自动取客户第一个 active 值（向后兼容）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_instruction_id INTEGER`);         // 指定自动写作使用的指令ID（null=取客户第一个active指令）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_knowledge_id INTEGER`);           // 指定自动写作使用的知识库ID（null=取客户第一个active知识库）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_agent_profile_id INTEGER`);       // 指定自动写作使用的专家角色ID（null=取客户第一个active专家）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_cover_image_mode VARCHAR(20) DEFAULT 'auto'`); // 封面图模式：auto/none/random（auto=按客户图库自动决定，v2.2.18 移除 fixed）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_illustration_count INTEGER DEFAULT -1`); // 插画数量：-1=按客户图库自动决定，>=0=固定数量
    // v2.2.18: 补齐生成方式/目标平台 2 个配置项（让自动写作与手动写作步骤对齐）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_generation_mode VARCHAR(20) DEFAULT 'expert'`); // 生成方式：expert/coze（默认 expert，coze 暂未实现）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS auto_target_platforms JSONB`);          // 指定自动写作的目标平台白名单（null=由AEO信源权重自动分配，[]=空数组等价于null）

    // v2.3.0：写作建议池来源周期类型（daily/weekly/monthly）
    // 用于飞轮总览页面"写作建议池来源"链接开关，决定从哪个周期报告池消费建议
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS suggestion_source_period_type VARCHAR(20) DEFAULT 'daily'`);

    // v2.3.5：补齐 daily_article_quota 字段（v2.3.0 引入但 migrate 漏加，导致 PUT /content/aeo-quota 500 错误）
    //   原 bug：repository.ts AEO_QUOTA_FIELDS 数组里包含 'daily_article_quota'，
    //     upsertAeoQuotaConfig 也会写入该字段，但 migrate.ts 没有对应的 ALTER TABLE 语句，
    //     数据库表中不存在该字段，UPDATE 时 PostgreSQL 报 column does not exist 错误，
    //     路由 catch 后返回 500，前端"自动化写作配置"保存失败
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS daily_article_quota INTEGER DEFAULT 0`);

    // v2.2.18：修复 publish_task / publish_record 外键缺失 ON DELETE CASCADE 导致的 500 错误
    // 原 bug：publish_task.article_id REFERENCES article(id) 和 publish_record.task_id REFERENCES publish_task(id)
    //   都没有 CASCADE，删除 article 时若存在关联 publish_task 会触发外键约束错误
    // 修复：DROP 旧约束 + ADD 带 ON DELETE CASCADE 的新约束
    // v2.2.18 hotfix：改用 JavaScript try-catch 包裹（原 DO $$ 块在某些环境失败导致 migrate 卡住，server 502）
    try {
      // 检查 publish_task.article_id 外键是否缺少 CASCADE
      const ptFk = await client.query(
        `SELECT pg_get_constraintdef(oid) as def FROM pg_constraint
         WHERE conname = 'publish_task_article_id_fkey' AND contype = 'f'`
      );
      if (ptFk.rows.length > 0 && !String(ptFk.rows[0].def).toLowerCase().includes('on delete cascade')) {
        await client.query('ALTER TABLE publish_task DROP CONSTRAINT publish_task_article_id_fkey');
        await client.query('ALTER TABLE publish_task ADD CONSTRAINT publish_task_article_id_fkey FOREIGN KEY (article_id) REFERENCES article(id) ON DELETE CASCADE');
        console.log('[Migrate] publish_task.article_id 外键已改为 ON DELETE CASCADE');
      }
      // 检查 publish_record.task_id 外键是否缺少 CASCADE
      const prFk = await client.query(
        `SELECT pg_get_constraintdef(oid) as def FROM pg_constraint
         WHERE conname = 'publish_record_task_id_fkey' AND contype = 'f'`
      );
      if (prFk.rows.length > 0 && !String(prFk.rows[0].def).toLowerCase().includes('on delete cascade')) {
        await client.query('ALTER TABLE publish_record DROP CONSTRAINT publish_record_task_id_fkey');
        await client.query('ALTER TABLE publish_record ADD CONSTRAINT publish_record_task_id_fkey FOREIGN KEY (task_id) REFERENCES publish_task(id) ON DELETE CASCADE');
        console.log('[Migrate] publish_record.task_id 外键已改为 ON DELETE CASCADE');
      }
    } catch (e: any) {
      console.warn('[Migrate] 修复 publish 外键 CASCADE 失败（不阻断 migrate）:', e.message);
    }

    // v3.18.x：writing_instruction 删除支持。ai_writing_task.instruction_id 原外键无 ON DELETE 子句（RESTRICT），
    //   改为 ON DELETE SET NULL：删除指令时任务不再阻断报错，相关任务 instruction_id 置空（运行时回退到第一个指令）。
    //   作用域：指令库管理「删除自建指令」时避免外键约束错误。
    try {
      const wiFk = await client.query(
        `SELECT pg_get_constraintdef(oid) as def FROM pg_constraint
         WHERE conname = 'ai_writing_task_instruction_id_fkey' AND contype = 'f'`
      );
      if (wiFk.rows.length > 0 && !String(wiFk.rows[0].def).toLowerCase().includes('on delete set null')) {
        await client.query('ALTER TABLE ai_writing_task DROP CONSTRAINT ai_writing_task_instruction_id_fkey');
        await client.query('ALTER TABLE ai_writing_task ADD CONSTRAINT ai_writing_task_instruction_id_fkey FOREIGN KEY (instruction_id) REFERENCES writing_instruction(id) ON DELETE SET NULL');
        console.log('[Migrate] ai_writing_task.instruction_id 外键已改为 ON DELETE SET NULL');
      }
    } catch (e: any) {
      console.warn('[Migrate] 修复 instruction 外键 SET NULL 失败（不阻断 migrate）:', e.message);
    }

    // v2.0.0: ai_writing_task 表新增 AEO 驱动字段
    // aeo_context: AEO综合建议池（周/月报汇总后注入，直接驱动写作方向）
    // auto_publish: 写作完成后自动创建发布任务（覆盖客户级 auto_publish_enabled）
    // auto_generated: 标记由 AEO 闭环自动生成的写作任务（区别于手动创建）
    // trigger_period_report_id: 关联的周/月报ID（追溯触发来源）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS aeo_context JSONB`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS auto_publish BOOLEAN DEFAULT false`);
    // v3.18.x：ai_writing_task 自持内容风格与随机模式。
    //   原设计依赖 join 指令取 content_types/random_mode，指令被删或关联不上时风格即丢失、
    //   生成走通用兜底模板。现创建任务时自动从指令继承并落库，任务自包含、不依赖指令存活。
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS content_types JSONB DEFAULT '[]'`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS random_mode BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS trigger_period_report_id BIGINT`);

    // v2.0.0: aeo_full_report 表增强字段
    // competitor_analysis: 竞品收录情况分析（JSON）
    // inclusion_rate_summary: 整体收录率汇总（JSON）
    // strategy_suggestions: 下一轮策略建议（JSON）
    await client.query(`ALTER TABLE aeo_full_report ADD COLUMN IF NOT EXISTS competitor_analysis JSONB`);
    await client.query(`ALTER TABLE aeo_full_report ADD COLUMN IF NOT EXISTS inclusion_rate_summary JSONB`);
    await client.query(`ALTER TABLE aeo_full_report ADD COLUMN IF NOT EXISTS strategy_suggestions JSONB`);

    console.log('[Migrate] v2.0.0 AEO闭环配额字段创建完成（cloud_api_config + ai_writing_task + aeo_full_report）');

    // 8.4 智能体角色同步表（agent_profile）
    // 用于内容中枢写作任务复用 AGENT 人事部中配置的专家智能体
    // 桌面端在保存角色时同步 systemPrompt + 启用的技能内容到云端
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_profile (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        role_id VARCHAR(64) NOT NULL,
        name VARCHAR(100) NOT NULL,
        description TEXT DEFAULT '',
        department_id VARCHAR(64) DEFAULT '',
        department_name VARCHAR(100) DEFAULT '',
        system_prompt TEXT DEFAULT '',
        skills_content TEXT DEFAULT '',
        skills_count INTEGER DEFAULT 0,
        provider VARCHAR(32) DEFAULT '',
        model_name VARCHAR(100) DEFAULT '',
        is_active BOOLEAN DEFAULT TRUE,
        last_sync_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, role_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_profile_user ON agent_profile(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_profile_role ON agent_profile(role_id)`);

    // 8.5 写作任务表新增 agent_profile_id 字段（关联专家智能体）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS agent_profile_id INTEGER REFERENCES agent_profile(id)`);

    // 8.6 ai_model_config 新增 use_for_collect 字段（v1.4：巡检 Worker 用 API 替代爬虫）
    // true = 该平台模型同时用于智能巡检（worker 优先调用 API，失败降级爬虫）
    await client.query(`ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_collect BOOLEAN DEFAULT FALSE`);

    // 8.6.1 ai_model_config 新增 web_search 字段（v1.4：联网搜索开关）
    // true = 调用大模型时启用联网搜索（智谱 tools.web_search / 通义 enable_search / Kimi builtin_function）
    await client.query(`ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS web_search BOOLEAN DEFAULT FALSE`);

    // 8.6.2 ai_model_config 新增 use_for_writing 字段（v1.8.2：写作专用开关）
    // 之前前端"用于写作"开关错误映射到 is_active，导致 getDefaultModelConfig 无法区分用途
    // 现在拆分：is_active 仅表示配置启用，use_for_writing 才表示用于写作任务
    // DEFAULT true 向后兼容：现有 is_active=true 的记录默认可用于写作（避免迁移后写作任务无模型可用）
    await client.query(`ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_writing BOOLEAN DEFAULT TRUE`);

    // 8.6.3 ai_model_config 新增 use_for_publish 字段（v1.8.2：发布专用开关）
    // 用户需求：某些模型（如 glm-4v-flash 视觉模型）仅用于发布流程兜底，不参与写作
    // 发布流程（桌面端 publishWorker 的 aiActionExecutor 截图识别）按此字段取模型
    await client.query(`ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_publish BOOLEAN DEFAULT FALSE`);

    // 8.6.4 ai_model_config 新增 use_for_aeo 字段（v2.0.5：AEO 分析专用开关）
    // 用户需求：AEO 分析不再读环境变量 LLM_API_KEY，改为读 ai_model_config 表
    // 用户在 AI 模型配置页开启"用于 AEO 分析"开关的平台会被用于 AEO 日报/轮次报告/分片报告/周期报告
    // 多个平台开启时取第一个（按 id 排序）
    await client.query(`ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_aeo BOOLEAN DEFAULT FALSE`);

    // 8.7 real_collect_record 新增 source 字段（标记查询来源：api / crawler）
    await client.query(`ALTER TABLE real_collect_record ADD COLUMN IF NOT EXISTS source VARCHAR(16) DEFAULT 'crawler'`);

    // 9. 插入7个平台的默认共享模型配置（user_id IS NULL）
    const defaultModels = [
      { platform: 'deepseek', model_name: 'deepseek-chat', base_url: 'https://api.deepseek.com/v1/chat/completions' },
      { platform: 'doubao', model_name: 'doubao-pro-32k', base_url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions' },
      { platform: 'hunyuan', model_name: 'hunyuan-pro', base_url: 'https://api.hunyuan.cloud.tencent.com/v1/chat/completions' },
      { platform: 'qianwen', model_name: 'qwen-max', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
      { platform: 'wenxin', model_name: 'ernie-bot-pro', base_url: 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/completions' },
      { platform: 'kimi', model_name: 'moonshot-v1-32k', base_url: 'https://api.moonshot.cn/v1/chat/completions' },
      { platform: 'zhipu', model_name: 'glm-4', base_url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions' },
    ];
    for (const m of defaultModels) {
      await client.query(`
        INSERT INTO ai_model_config (user_id, platform, model_name, base_url, daily_quota, used_today)
        VALUES (NULL, $1, $2, $3, 50, 0)
        ON CONFLICT (user_id, platform) DO NOTHING
      `, [m.platform, m.model_name, m.base_url]);
    }

    console.log('[Migrate] 内容中枢相关表创建/验证完成');

    // ============ v1.4: pgvector 向量检索 + 飞轮反馈闭环 ============

    // 启用 pgvector 扩展（需要 pgvector/pgvector:pg15 镜像）
    await client.query('CREATE EXTENSION IF NOT EXISTS vector');

    // ai_model_config 新增 use_for_embedding 字段（标记模型是否用于生成 embedding）
    await client.query('ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_embedding BOOLEAN DEFAULT false');

    // v3.2 ai_model_config 新增 use_for_pet 字段（精灵专用底座模型开关）
    // 用户需求：精灵原属智能体公司模块，提升到门户层级后需要独立底座
    // 精灵是软件附带的助手服务，成本由管理端承担，代理端零配置
    // 管理端开启此开关的模型作为精灵底座，代理端调用 /pet/chat 时云端统一用此模型
    // 代理端不感知 API Key，云端代理转发流量
    await client.query('ALTER TABLE ai_model_config ADD COLUMN IF NOT EXISTS use_for_pet BOOLEAN DEFAULT false');

    // 文章 embedding 表（存储文章标题+摘要的向量表示，用于 RAG 检索）
    await client.query(`
      CREATE TABLE IF NOT EXISTS article_embedding (
        id SERIAL PRIMARY KEY,
        article_id INTEGER NOT NULL REFERENCES article(id) ON DELETE CASCADE,
        knowledge_id INTEGER,
        content_text TEXT NOT NULL,
        embedding vector(1024),
        model_name VARCHAR(64),
        create_time TIMESTAMP DEFAULT NOW(),
        UNIQUE(article_id)
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_article_embedding_knowledge ON article_embedding(knowledge_id)');
    // ivfflat 索引加速向量检索（余弦距离）
    // lists=10：初期数据量小，10 足够（pgvector 推荐 lists = rows/1000，最少 10）
    // 大 lists 会触发 IvfflatCheckMemoryUsage 错误（maintenance_work_mem 不足）
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_article_embedding_vector
      ON article_embedding USING ivfflat (embedding vector_cosine_ops)
      WITH (lists = 10)
    `);

    // 文章效果追踪表（L3 效果记忆层，关联 AEO 分析和关键词排名）
    await client.query(`
      CREATE TABLE IF NOT EXISTS article_performance (
        id SERIAL PRIMARY KEY,
        article_id INTEGER NOT NULL REFERENCES article(id) ON DELETE CASCADE,
        knowledge_id INTEGER,
        keyword_rank_id BIGINT,
        aeo_report_id BIGINT,
        aeo_score NUMERIC(5,2),
        brand_mentioned BOOLEAN DEFAULT false,
        share_url TEXT,
        performance_label VARCHAR(16) DEFAULT 'neutral',
        direction VARCHAR(32),
        content_type VARCHAR(32),
        analyzed_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(article_id, keyword_rank_id)
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_article_perf_knowledge ON article_performance(knowledge_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_article_perf_label ON article_performance(knowledge_id, performance_label)');

    // 创作策略表（L3 策略记忆层，飞轮每轮结束后自动生成）
    await client.query(`
      CREATE TABLE IF NOT EXISTS writing_strategy (
        id SERIAL PRIMARY KEY,
        knowledge_id INTEGER NOT NULL,
        strategy TEXT NOT NULL,
        evidence TEXT,
        round_no INTEGER,
        good_count INTEGER DEFAULT 0,
        poor_count INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_writing_strategy_knowledge ON writing_strategy(knowledge_id, is_active, create_time DESC)');

    console.log('[Migrate] v1.4 pgvector + 飞轮反馈表创建/验证完成');

    // ============ v1.5: 企业图库（封面图 + 插画） ============

    // 企业图库表：与 enterprise_knowledge 一对多关联，支持客户专属图库
    // image_type: 'cover' 封面图 / 'illustration' 插画
    await client.query(`
      CREATE TABLE IF NOT EXISTS image_library (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        knowledge_id INTEGER REFERENCES enterprise_knowledge(id) ON DELETE CASCADE,
        image_type VARCHAR(16) NOT NULL,
        url TEXT NOT NULL,
        file_path TEXT,
        original_name VARCHAR(255),
        file_size INTEGER,
        mime_type VARCHAR(64),
        width INTEGER,
        height INTEGER,
        description TEXT,
        tags TEXT[],
        sort_order INTEGER DEFAULT 0,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_image_library_user ON image_library(user_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_image_library_knowledge ON image_library(knowledge_id)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_image_library_type ON image_library(knowledge_id, image_type)');

    // ai_writing_task 新增图库配置字段
    // cover_image_mode: 'random' 随机选 / 'fixed' 指定一张 / 'none' 不用图库
    // cover_image_id: 指定封面图 ID（cover_image_mode=fixed 时使用）
    // illustration_count: 插图数量（0=不插图，从插画图库随机取 N 张）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS cover_image_mode VARCHAR(16) DEFAULT 'none'`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS cover_image_id INTEGER REFERENCES image_library(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS illustration_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS agent_profile_id INTEGER`);

    console.log('[Migrate] v1.5 企业图库表创建/验证完成');

    // ============ v1.8.0: 平台专属写作引擎 ============

    // platform_content_rule: 平台内容约束规则表
    // 存储每个平台（dy/xhs/zh/...）的字数限制 + 风格提示词，供写作任务构造 AI prompt 用
    await client.query(`
      CREATE TABLE IF NOT EXISTS platform_content_rule (
        platform VARCHAR(32) PRIMARY KEY,
        name VARCHAR(64) NOT NULL,
        title_min_length INT DEFAULT 1,
        title_max_length INT DEFAULT 100,
        content_min_length INT DEFAULT 100,
        content_max_length INT DEFAULT 50000,
        style_prompt TEXT,
        require_tags BOOLEAN DEFAULT FALSE,
        tags_min_count INT DEFAULT 0,
        tags_max_count INT DEFAULT 5,
        cover_image_required BOOLEAN DEFAULT FALSE,
        cover_image_mode VARCHAR(20) DEFAULT 'none',
        is_active BOOLEAN DEFAULT TRUE,
        sort_order INT DEFAULT 0,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);

    // v2.5.37：platform_content_rule 加 user_id，主键改为 (platform, user_id)
    // 必须在种子数据 INSERT 之前执行，否则 ON CONFLICT (platform, user_id) 找不到约束
    // user_id='' 表示全局规则（管理员配置），user_id=代理id 表示代理私有规则
    await client.query(`ALTER TABLE platform_content_rule ADD COLUMN IF NOT EXISTS user_id TEXT DEFAULT ''`);
    await client.query(`UPDATE platform_content_rule SET user_id = '' WHERE user_id IS NULL`);
    await client.query(`ALTER TABLE platform_content_rule DROP CONSTRAINT IF EXISTS platform_content_rule_pkey`);
    await client.query(`ALTER TABLE platform_content_rule ADD PRIMARY KEY (platform, user_id)`);

    // 12 平台种子数据（仅首次插入，不覆盖用户自定义配置）
    // 字数限制参考各平台官方文档；style_prompt 注入 AI prompt 控制风格
    // 注意：用 ON CONFLICT (platform, user_id) DO NOTHING，与 v2.5.37 复合主键匹配
    const platformRules = [
      { platform: 'dy', name: '抖音', title_min: 1, title_max: 20, content_min: 100, content_max: 1000, style: '口语化、接地气、强情绪表达、适合短视频文案风格、多用短句、节奏感强', require_tags: true, tags_min: 1, tags_max: 5, cover: 'single', sort: 1 },
      { platform: 'xhs', name: '小红书', title_min: 1, title_max: 20, content_min: 100, content_max: 1000, style: 'emoji表情丰富、口语化种草风、多用感叹号、适合图文笔记、标题要吸睛、分段清晰', require_tags: true, tags_min: 1, tags_max: 10, cover: 'single', sort: 2 },
      { platform: 'zh', name: '知乎', title_min: 1, title_max: 100, content_min: 300, content_max: 50000, style: '专业深度、逻辑严谨、引用规范、适合长文论述、可使用小标题分层、避免口水话', require_tags: false, tags_min: 0, tags_max: 5, cover: 'none', sort: 3 },
      { platform: 'bjh', name: '百家号', title_min: 1, title_max: 30, content_min: 300, content_max: 20000, style: '信息流风格、标题党但不过度、干货为主、适合移动端阅读、段落简短', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 4 },
      { platform: 'qeh', name: '企鹅号', title_min: 5, title_max: 64, content_min: 300, content_max: 20000, style: '媒体风格、客观报道、适合新闻资讯、标题规范、正文结构清晰', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 5 },
      { platform: 'tt', name: '今日头条', title_min: 2, title_max: 30, content_min: 300, content_max: 20000, style: '资讯风格、简洁明了、适合移动端、标题吸引点击、正文分段清晰', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 6 },
      { platform: 'wy', name: '网易号', title_min: 1, title_max: 30, content_min: 300, content_max: 20000, style: '媒体风格、深度报道、适合新闻评论、标题客观', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 7 },
      { platform: 'sohu', name: '搜狐号', title_min: 1, title_max: 30, content_min: 300, content_max: 20000, style: '媒体风格、广度覆盖、适合资讯聚合、标题规范', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 8 },
      { platform: 'wxgzh', name: '微信公众号', title_min: 1, title_max: 64, content_min: 300, content_max: 20000, style: '深度文章、品牌调性、适合长文阅读、可使用排版样式、标题有内涵', require_tags: false, tags_min: 0, tags_max: 0, cover: 'none', sort: 9 },
      { platform: 'bili', name: 'B站', title_min: 1, title_max: 80, content_min: 200, content_max: 20000, style: 'ACG风格、年轻化表达、适合社区互动、标题可玩梗', require_tags: false, tags_min: 0, tags_max: 5, cover: 'none', sort: 10 },
      { platform: 'csdn', name: 'CSDN', title_min: 1, title_max: 100, content_min: 500, content_max: 50000, style: '技术文章、代码示例、专业严谨、适合程序员读者、可使用markdown代码块', require_tags: true, tags_min: 1, tags_max: 5, cover: 'none', sort: 11 },
      { platform: 'js', name: '简书', title_min: 1, title_max: 50, content_min: 200, content_max: 50000, style: '随笔风格、个人化表达、适合文学创作、标题文艺', require_tags: false, tags_min: 0, tags_max: 5, cover: 'none', sort: 12 },
    ];
    for (const r of platformRules) {
      await client.query(
        `INSERT INTO platform_content_rule
          (platform, name, title_min_length, title_max_length, content_min_length, content_max_length,
           style_prompt, require_tags, tags_min_count, tags_max_count, cover_image_required, cover_image_mode, is_active, sort_order, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE, $13, '')
         ON CONFLICT (platform, user_id) DO NOTHING`,
        [
          r.platform, r.name, r.title_min, r.title_max, r.content_min, r.content_max,
          r.style, r.require_tags, r.tags_min, r.tags_max,
          r.cover !== 'none', r.cover, r.sort,
        ]
      );
    }

    // ai_writing_task 新增 target_platforms 字段：存储目标平台数组，如 ["dy","xhs","zh"]
    // 旧任务该字段为 NULL，向后兼容（按通用流程生成单篇通用文章）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS target_platforms JSONB`);
    // v3.17.x：ai_writing_task 新增重点覆盖城市 + 主词权重（自动写作选题控制）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS focus_cities JSONB`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS focus_keyword_weights JSONB`);

    // article 表新增 target_platform 字段：v1.4 预留未启用，v1.8.0 正式启用
    // 必须先 ADD COLUMN 再创建索引，否则索引创建会因列不存在而失败
    await client.query(`ALTER TABLE article ADD COLUMN IF NOT EXISTS target_platform VARCHAR(32)`);

    // article 表新增索引：按 (task_id, target_platform) 查询文章（按任务+平台筛选）
    await client.query(`CREATE INDEX IF NOT EXISTS idx_article_task_platform ON article(task_id, target_platform)`);

    console.log('[Migrate] v1.8.0 平台专属写作引擎表/字段/索引创建完成（platform_content_rule + ai_writing_task.target_platforms + idx_article_task_platform）');

    // v1.8.4：publish_task 表新增 batch_id 字段（UUID，标识一次「新建发布任务」动作）
    // 同一 batch_id 下的所有 publish_task 是一个"任务记录"（一次创建动作）
    // 用于一级聚合视图，避免按 writing_task_id 聚合时多次创建被合并
    await client.query(`ALTER TABLE publish_task ADD COLUMN IF NOT EXISTS batch_id UUID`);

    // v2.0.9：publish_task 表新增 auto_generated 字段，区分飞轮自动触发 vs 用户手动创建
    await client.query(`ALTER TABLE publish_task ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN DEFAULT false`);

    // v2.0.9：新增 flywheel_event_log 表，持久化飞轮守护进程事件日志
    // 解决桌面端主进程重启后内存日志丢失的问题，支持云端查询历史
    await client.query(`
      CREATE TABLE IF NOT EXISTS flywheel_event_log (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT,
        event_type VARCHAR(32) NOT NULL,
        message TEXT NOT NULL,
        data JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_flywheel_event_log_user_id ON flywheel_event_log(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_flywheel_event_log_created_at ON flywheel_event_log(created_at DESC)`);

    // v1.8.4 修复：重置并按 (user_id, article.task_id, 创建时间分钟) 聚合回填
    // 同一写作任务、同一分钟内创建的 publish_task 视为同一次批量创建动作
    // 注意：这里强制重置所有 batch_id（包括之前回填的独立 UUID），统一按规则聚合
    // 新任务由 batch-publish 路由写入真实 batch_id，但因为同一次创建的 create_time 几乎相同，
    // 按分钟聚合后仍然会归到同一 batch_id，所以重置不会破坏新任务的聚合关系
    await client.query(`
      WITH grouped AS (
        SELECT
          pt.id,
          pt.user_id,
          a.task_id,
          date_trunc('minute', pt.create_time) as create_minute
        FROM publish_task pt
        JOIN article a ON a.id = pt.article_id
      ),
      batch_assign AS (
        SELECT
          id,
          md5(
            COALESCE(user_id::text, '') || '|' ||
            COALESCE(task_id::text, 'null') || '|' ||
            COALESCE(to_char(create_minute, 'YYYY-MM-DD HH24:MI:SS'), '')
          ) as batch_hash
        FROM grouped
      )
      UPDATE publish_task pt
      SET batch_id = (
        SELECT (substring(b.batch_hash from 1 for 8) ||
                '-' || substring(b.batch_hash from 9 for 4) ||
                '-' || substring(b.batch_hash from 13 for 4) ||
                '-' || substring(b.batch_hash from 17 for 4) ||
                '-' || substring(b.batch_hash from 21 for 12))::uuid
        FROM batch_assign b
        WHERE b.id = pt.id
      )
    `);

    // 仍为 NULL 的（无 article 关联等异常情况）回填独立 UUID
    await client.query(`UPDATE publish_task SET batch_id = gen_random_uuid() WHERE batch_id IS NULL`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_publish_task_batch ON publish_task(batch_id)`);

    console.log('[Migrate] v1.8.4 publish_task.batch_id 字段添加完成（按写作任务+分钟聚合回填）');

    // v1.9.0：发布账号池智能调度系统
    // 1. platform_auth 新增发布专用日限额/已用/模式/失败统计字段
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_daily_limit INTEGER DEFAULT 50`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_used_today INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_last_used_date DATE`);
    // publish=不通知粉丝, mass=群发
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_mode VARCHAR(16) DEFAULT 'publish'`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_fail_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_last_fail_at TIMESTAMP`);

    // 2. publish_record 增加账号分配来源标记（用于失败换号重试审计）
    // auto/manual/retry
    await client.query(`ALTER TABLE publish_record ADD COLUMN IF NOT EXISTS assigned_from VARCHAR(16) DEFAULT 'auto'`);

    // 3. 发布账号每日统计表
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_account_stats (
        id SERIAL PRIMARY KEY,
        platform_auth_id INTEGER REFERENCES platform_auth(id) NOT NULL,
        platform VARCHAR(32) NOT NULL,
        publish_date DATE NOT NULL,
        success_count INTEGER DEFAULT 0,
        fail_count INTEGER DEFAULT 0,
        draft_count INTEGER DEFAULT 0,
        UNIQUE(platform_auth_id, publish_date)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_publish_account_stats_auth_date ON publish_account_stats(platform_auth_id, publish_date)`);

    console.log('[Migrate] v1.9.0 发布账号池智能调度字段/表创建完成');

    // ============ v2.0.0: AI平台流量权重层（AEO闭环基础） ============

    // ai_platform_weight: AI平台流量权重表（查询平台，如 kimi/wenxin/zhipu 等）
    // 用于指导内容投放的平台侧重：高用户量AI平台的信源平台应多投放
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_platform_weight (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(50) NOT NULL UNIQUE,
        display_name VARCHAR(100),
        user_volume_level INTEGER DEFAULT 3,
        traffic_weight DECIMAL(3,2) DEFAULT 1.0,
        is_enabled BOOLEAN DEFAULT true,
        notes TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // ai_platform_source_mapping: AI平台 → 信源自媒体平台映射
    // 描述每个AI平台主要从哪些自媒体平台获取内容，用于计算各自媒体平台的综合投放权重
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_platform_source_mapping (
        id SERIAL PRIMARY KEY,
        ai_platform VARCHAR(50) NOT NULL,
        source_platform VARCHAR(50) NOT NULL,
        source_weight DECIMAL(3,2) DEFAULT 1.0,
        notes TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(ai_platform, source_platform)
      )
    `);

    // v2.5.37：ai_platform_weight + ai_platform_source_mapping 加 user_id，唯一约束改为含 user_id
    // 必须在种子数据 INSERT 之前执行，否则 ON CONFLICT (platform, user_id) 找不到约束
    await client.query(`ALTER TABLE ai_platform_weight ADD COLUMN IF NOT EXISTS user_id TEXT DEFAULT ''`);
    await client.query(`UPDATE ai_platform_weight SET user_id = '' WHERE user_id IS NULL`);
    await client.query(`ALTER TABLE ai_platform_weight DROP CONSTRAINT IF EXISTS ai_platform_weight_platform_key`);
    await client.query(`ALTER TABLE ai_platform_weight ADD UNIQUE (platform, user_id)`);

    await client.query(`ALTER TABLE ai_platform_source_mapping ADD COLUMN IF NOT EXISTS user_id TEXT DEFAULT ''`);
    await client.query(`UPDATE ai_platform_source_mapping SET user_id = '' WHERE user_id IS NULL`);
    await client.query(`ALTER TABLE ai_platform_source_mapping DROP CONSTRAINT IF EXISTS ai_platform_source_mapping_ai_platform_source_platform_key`);
    await client.query(`ALTER TABLE ai_platform_source_mapping ADD UNIQUE (ai_platform, source_platform, user_id)`);

    // AI平台流量权重默认数据（用户可在后台调整）
    const aiPlatformWeights = [
      { platform: 'kimi',     display_name: 'Kimi',      user_volume_level: 5, traffic_weight: 2.0 },
      { platform: 'wenxin',   display_name: '文心一言',   user_volume_level: 5, traffic_weight: 2.0 },
      { platform: 'doubao',   display_name: '豆包',      user_volume_level: 5, traffic_weight: 2.0 },
      { platform: 'zhipu',    display_name: '智谱清言',   user_volume_level: 4, traffic_weight: 1.5 },
      { platform: 'qwen',     display_name: '通义千问',   user_volume_level: 4, traffic_weight: 1.5 },
      { platform: 'deepseek', display_name: 'DeepSeek',  user_volume_level: 4, traffic_weight: 1.5 },
      { platform: 'hunyuan',  display_name: '腾讯混元',   user_volume_level: 3, traffic_weight: 1.0 },
      { platform: 'spark',    display_name: '讯飞星火',   user_volume_level: 3, traffic_weight: 1.0 },
    ];
    for (const p of aiPlatformWeights) {
      await client.query(
        `INSERT INTO ai_platform_weight (platform, display_name, user_volume_level, traffic_weight, is_enabled, user_id)
         VALUES ($1, $2, $3, $4, true, '')
         ON CONFLICT (platform, user_id) DO NOTHING`,
        [p.platform, p.display_name, p.user_volume_level, p.traffic_weight]
      );
    }

    // AI平台 → 信源自媒体平台映射默认数据（用户可在后台调整）
    // 基于一般经验：文心一言→百度系权重高，Kimi→微信公众号/知乎权重高，豆包→头条/抖音系权重高
    const sourceMappings: Array<{ ai: string; source: string; weight: number }> = [
      // 文心一言：百度系权重高
      { ai: 'wenxin', source: 'bjh',   weight: 2.0 },
      { ai: 'wenxin', source: 'zh',    weight: 1.5 },
      { ai: 'wenxin', source: 'xhs',   weight: 1.0 },
      { ai: 'wenxin', source: 'wxgzh', weight: 1.5 },
      { ai: 'wenxin', source: 'tt',    weight: 1.0 },
      { ai: 'wenxin', source: 'sohu',  weight: 0.8 },
      { ai: 'wenxin', source: 'qeh',   weight: 0.8 },
      { ai: 'wenxin', source: 'wy',    weight: 0.8 },
      { ai: 'wenxin', source: 'csdn',  weight: 1.0 },
      { ai: 'wenxin', source: 'js',    weight: 0.5 },
      { ai: 'wenxin', source: 'bili',  weight: 1.0 },
      { ai: 'wenxin', source: 'dy',    weight: 1.0 },
      // Kimi：微信公众号、知乎权重高
      { ai: 'kimi', source: 'wxgzh', weight: 2.0 },
      { ai: 'kimi', source: 'zh',    weight: 1.8 },
      { ai: 'kimi', source: 'xhs',   weight: 1.5 },
      { ai: 'kimi', source: 'bjh',   weight: 1.5 },
      { ai: 'kimi', source: 'csdn',  weight: 1.2 },
      { ai: 'kimi', source: 'tt',    weight: 1.0 },
      { ai: 'kimi', source: 'sohu',  weight: 0.8 },
      { ai: 'kimi', source: 'qeh',   weight: 0.8 },
      { ai: 'kimi', source: 'wy',    weight: 0.8 },
      { ai: 'kimi', source: 'js',    weight: 0.5 },
      { ai: 'kimi', source: 'bili',  weight: 1.0 },
      { ai: 'kimi', source: 'dy',    weight: 1.0 },
      // 豆包：今日头条、抖音系权重高
      { ai: 'doubao', source: 'tt',    weight: 2.0 },
      { ai: 'doubao', source: 'dy',    weight: 1.8 },
      { ai: 'doubao', source: 'xhs',   weight: 1.5 },
      { ai: 'doubao', source: 'wxgzh', weight: 1.5 },
      { ai: 'doubao', source: 'zh',    weight: 1.3 },
      { ai: 'doubao', source: 'bjh',   weight: 1.2 },
      { ai: 'doubao', source: 'csdn',  weight: 1.0 },
      { ai: 'doubao', source: 'sohu',  weight: 0.8 },
      { ai: 'doubao', source: 'qeh',   weight: 0.8 },
      { ai: 'doubao', source: 'wy',    weight: 0.8 },
      { ai: 'doubao', source: 'js',    weight: 0.5 },
      { ai: 'doubao', source: 'bili',  weight: 1.0 },
      // 智谱清言：较均衡，知乎/微信公众号稍高
      { ai: 'zhipu', source: 'zh',    weight: 1.5 },
      { ai: 'zhipu', source: 'wxgzh', weight: 1.5 },
      { ai: 'zhipu', source: 'bjh',   weight: 1.2 },
      { ai: 'zhipu', source: 'xhs',   weight: 1.2 },
      { ai: 'zhipu', source: 'tt',    weight: 1.0 },
      { ai: 'zhipu', source: 'csdn',  weight: 1.0 },
      { ai: 'zhipu', source: 'sohu',  weight: 0.8 },
      { ai: 'zhipu', source: 'qeh',   weight: 0.8 },
      { ai: 'zhipu', source: 'wy',    weight: 0.8 },
      { ai: 'zhipu', source: 'js',    weight: 0.5 },
      { ai: 'zhipu', source: 'bili',  weight: 1.0 },
      { ai: 'zhipu', source: 'dy',    weight: 1.0 },
      // 通义千问：较均衡
      { ai: 'qwen', source: 'zh',    weight: 1.3 },
      { ai: 'qwen', source: 'wxgzh', weight: 1.3 },
      { ai: 'qwen', source: 'bjh',   weight: 1.2 },
      { ai: 'qwen', source: 'xhs',   weight: 1.2 },
      { ai: 'qwen', source: 'tt',    weight: 1.2 },
      { ai: 'qwen', source: 'csdn',  weight: 1.0 },
      { ai: 'qwen', source: 'sohu',  weight: 0.8 },
      { ai: 'qwen', source: 'qeh',   weight: 0.8 },
      { ai: 'qwen', source: 'wy',    weight: 0.8 },
      { ai: 'qwen', source: 'js',    weight: 0.5 },
      { ai: 'qwen', source: 'bili',  weight: 1.0 },
      { ai: 'qwen', source: 'dy',    weight: 1.0 },
      // DeepSeek：较均衡
      { ai: 'deepseek', source: 'zh',    weight: 1.3 },
      { ai: 'deepseek', source: 'wxgzh', weight: 1.3 },
      { ai: 'deepseek', source: 'bjh',   weight: 1.2 },
      { ai: 'deepseek', source: 'xhs',   weight: 1.2 },
      { ai: 'deepseek', source: 'tt',    weight: 1.0 },
      { ai: 'deepseek', source: 'csdn',  weight: 1.2 },
      { ai: 'deepseek', source: 'sohu',  weight: 0.8 },
      { ai: 'deepseek', source: 'qeh',   weight: 0.8 },
      { ai: 'deepseek', source: 'wy',    weight: 0.8 },
      { ai: 'deepseek', source: 'js',    weight: 0.5 },
      { ai: 'deepseek', source: 'bili',  weight: 1.0 },
      { ai: 'deepseek', source: 'dy',    weight: 1.0 },
      // 腾讯混元：企鹅号权重稍高（腾讯系）
      { ai: 'hunyuan', source: 'qeh',   weight: 1.5 },
      { ai: 'hunyuan', source: 'wxgzh', weight: 1.3 },
      { ai: 'hunyuan', source: 'zh',    weight: 1.2 },
      { ai: 'hunyuan', source: 'bjh',   weight: 1.0 },
      { ai: 'hunyuan', source: 'xhs',   weight: 1.0 },
      { ai: 'hunyuan', source: 'tt',    weight: 1.0 },
      { ai: 'hunyuan', source: 'csdn',  weight: 1.0 },
      { ai: 'hunyuan', source: 'sohu',  weight: 0.8 },
      { ai: 'hunyuan', source: 'wy',    weight: 0.8 },
      { ai: 'hunyuan', source: 'js',    weight: 0.5 },
      { ai: 'hunyuan', source: 'bili',  weight: 1.0 },
      { ai: 'hunyuan', source: 'dy',    weight: 1.0 },
      // 讯飞星火：较均衡
      { ai: 'spark', source: 'zh',    weight: 1.2 },
      { ai: 'spark', source: 'wxgzh', weight: 1.2 },
      { ai: 'spark', source: 'bjh',   weight: 1.2 },
      { ai: 'spark', source: 'xhs',   weight: 1.0 },
      { ai: 'spark', source: 'tt',    weight: 1.0 },
      { ai: 'spark', source: 'csdn',  weight: 1.0 },
      { ai: 'spark', source: 'sohu',  weight: 0.8 },
      { ai: 'spark', source: 'qeh',   weight: 0.8 },
      { ai: 'spark', source: 'wy',    weight: 0.8 },
      { ai: 'spark', source: 'js',    weight: 0.5 },
      { ai: 'spark', source: 'bili',  weight: 1.0 },
      { ai: 'spark', source: 'dy',    weight: 1.0 },
    ];
    for (const m of sourceMappings) {
      await client.query(
        `INSERT INTO ai_platform_source_mapping (ai_platform, source_platform, source_weight, user_id)
         VALUES ($1, $2, $3, '')
         ON CONFLICT (ai_platform, source_platform, user_id) DO NOTHING`,
        [m.ai, m.source, m.weight]
      );
    }

    console.log('[Migrate] v2.0.0 AI平台流量权重层创建完成（ai_platform_weight + ai_platform_source_mapping）');

    // v2.5.37 平台规则 + AI权重按代理隔离的约束修改已提前到种子数据 INSERT 之前执行
    // （见 platform_content_rule 和 ai_platform_weight 的 CREATE TABLE 之后）
    console.log('[Migrate] v2.5.37 平台规则 + AI权重按代理隔离字段添加完成（user_id）');

    // ============ v2.0.0: 分片级 AEO 报告（只存储，不触发写作） ============

    // aeo_shard_report: 分片级 AEO 报告
    // 每个分片查询完成后自动分析该分片的 AI 情感倾向、品牌提及情况
    // 分析结果只入库，不触发写作任务。等待周/月报汇总后统一驱动写作。
    await client.query(`
      CREATE TABLE IF NOT EXISTS aeo_shard_report (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT NOT NULL,
        queue_id BIGINT NOT NULL,
        user_id TEXT,
        round_no INTEGER,
        shard_keywords JSONB,
        sentiment_summary JSONB,
        brand_mentions JSONB,
        negative_findings JSONB,
        content_suggestions TEXT,
        record_count INTEGER DEFAULT 0,
        brand_matched_count INTEGER DEFAULT 0,
        visibility_score DECIMAL(5,2) DEFAULT 0,
        positive_ratio DECIMAL(5,2) DEFAULT 0,
        negative_ratio DECIMAL(5,2) DEFAULT 0,
        neutral_ratio DECIMAL(5,2) DEFAULT 0,
        raw_analysis JSONB,
        shard_start_time TIMESTAMP,
        shard_end_time TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_shard_report_task ON aeo_shard_report(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_shard_report_queue ON aeo_shard_report(queue_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_shard_report_task_round ON aeo_shard_report(task_id, round_no)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_shard_report_user_time ON aeo_shard_report(user_id, created_at DESC)`);

    console.log('[Migrate] v2.0.0 分片级AEO报告表创建完成（aeo_shard_report）');

    // ============ v2.1.6: 分片报告多维度扩展 ============
    // 分片报告作为所有数据（日报/周报/月报/大屏）的基础数据源，需包含完整维度：
    // - platform_breakdown: 各AI平台的查询数/品牌命中数
    // - keyword_coverage: 关键词覆盖详情（关键词列表+命中情况）
    // - competitor_mentions: 竞品在AI回答中的出现情况
    // - source_platforms: 本分片查询的AI平台列表（含信源权重）
    // - keyword_type: 关键词类型（0=蒸馏词, 1=品牌词）
    // - hit_rate: 命中率（brand_matched_count / record_count * 100）
    // - share_urls: 分享链接列表（用于详情查看）
    // - raw_contents_sample: AI回答内容样本（前N条，供日报/周报LLM分析用）
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS platform_breakdown JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS keyword_coverage JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS competitor_mentions JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS source_platforms JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS keyword_type INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS hit_rate DECIMAL(5,2) DEFAULT 0`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS share_urls JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS raw_contents_sample JSONB`);
    console.log('[Migrate] v2.1.6 分片报告多维度扩展完成（8个新字段）');

    // ============ v2.1.9: 分片报告按关键词来源分离分析管道 ============
    // 品牌词任务（keyword_type=1）：深度情感分析，输出多维度情感评分
    //   - sentiment_dimensions: { trust, professionalism, recommendation_intent, value_perception, ... }
    // 蒸馏词任务（keyword_type=0）：提及率/覆盖率分析，输出各平台提及率和盲区
    //   - mention_analysis: { platform_mention_rates, uncovered_keywords, coverage_gaps, ... }
    // 两种任务用不同的分析管道（analyzeBrandShard / analyzeDistillateShard），评分标准不同：
    //   - 品牌词：visibilityScore 基于情感健康度（正面占比 - 负面占比）
    //   - 蒸馏词：visibilityScore 基于提及率 × 平台覆盖均衡度
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS sentiment_dimensions JSONB`);
    await client.query(`ALTER TABLE aeo_shard_report ADD COLUMN IF NOT EXISTS mention_analysis JSONB`);
    console.log('[Migrate] v2.1.9 分片报告分离分析管道扩展完成（sentiment_dimensions + mention_analysis）');

    // ============ v2.0.0: 时间维度报告（周/月报，写作驱动核心） ============

    // aeo_period_report: 时间维度报告
    // 按客户创建日计算周期（非固定周一/1日），汇总该周期内分片报告建议 + 收录/排名数据
    // 生成综合写作建议池，按客户配额自动创建写作任务
    await client.query(`
      CREATE TABLE IF NOT EXISTS aeo_period_report (
        id BIGSERIAL PRIMARY KEY,
        task_id BIGINT,
        user_id TEXT,
        period_type VARCHAR(20) NOT NULL,
        period_start DATE NOT NULL,
        period_end DATE NOT NULL,
        inclusion_summary JSONB,
        rank_summary JSONB,
        platform_comparison JSONB,
        shard_suggestions_summary TEXT,
        writing_suggestions JSONB,
        suggested_article_count INTEGER DEFAULT 0,
        actual_article_count INTEGER DEFAULT 0,
        status VARCHAR(20) DEFAULT 'generated',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_period_report_user ON aeo_period_report(user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_period_report_type ON aeo_period_report(period_type, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_period_report_user_type_time ON aeo_period_report(user_id, period_type, period_start DESC)`);

    console.log('[Migrate] v2.0.0 时间维度报告表创建完成（aeo_period_report）');

    // ============ AEO 写作建议池（v2.3.0）============
    await client.query(`
      CREATE TABLE IF NOT EXISTS aeo_writing_suggestion (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        period_report_id BIGINT REFERENCES aeo_period_report(id) ON DELETE CASCADE,
        source_type VARCHAR(20) NOT NULL,
        report_date DATE NOT NULL,
        topic TEXT NOT NULL,
        reason TEXT,
        direction VARCHAR(100),
        platforms TEXT[],
        keywords TEXT[],
        priority VARCHAR(20) DEFAULT 'medium',
        consumed BOOLEAN DEFAULT FALSE,
        consumed_at TIMESTAMP,
        writing_task_id INTEGER REFERENCES ai_writing_task(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_writing_suggestion_user_consumed ON aeo_writing_suggestion(user_id, consumed)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_writing_suggestion_period_report ON aeo_writing_suggestion(period_report_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_aeo_writing_suggestion_report_date ON aeo_writing_suggestion(user_id, source_type, report_date DESC)`);

    // ============ v2.4.4：修复 aeo_report 外键约束导致日报生成失败 ============
    //   原 bug：aeo_report.task_id 有外键 fk_aeo_task 引用 real_collect_task(id)，
    //     但日报是跨任务汇总（按 user_id 维度生成），taskId 只是占位。
    //     当占位 taskId 不存在于 real_collect_task 时（如任务被删除或 id 不匹配），
    //     INSERT 违反外键约束报错："violates foreign key constraint fk_aeo_task"
    //     导致 18/19 号日报连续两天没生成。
    //   修复：
    //   1. 移除 fk_aeo_task 外键约束（日报不强制绑定具体 task）
    //   2. task_id 改为可空（BIGINT NOT NULL → BIGINT，允许 NULL）
    //   3. 删除原唯一索引 idx_aeo_task_date_unique(task_id, report_date)（task_id 为 NULL 时无效）
    //   4. 新建唯一索引 idx_aeo_user_date_unique(user_id, report_date) 防止同客户同日重复
    {
      // 检查 fk_aeo_task 是否存在，存在则移除
      const fkCheck = await client.query(`
        SELECT conname FROM pg_constraint
        WHERE conname = 'fk_aeo_task' AND contype = 'f'
      `);
      if (fkCheck.rowCount && fkCheck.rowCount > 0) {
        await client.query('ALTER TABLE aeo_report DROP CONSTRAINT fk_aeo_task');
        console.log('[Migrate] v2.4.4 已移除 aeo_report.fk_aeo_task 外键约束');
      }

      // task_id 改为可空
      await client.query('ALTER TABLE aeo_report ALTER COLUMN task_id DROP NOT NULL');
      console.log('[Migrate] v2.4.4 aeo_report.task_id 已改为可空');

      // 删除原唯一索引（基于 task_id 的，task_id 可空后无效）
      await client.query('DROP INDEX IF EXISTS idx_aeo_task_date_unique');

      // v2.4.5：清理 aeo_report 重复数据（保留每组 user_id+report_date 最新的一条）
      //   原 bug：原唯一索引是 (task_id, report_date)，不同 task_id 可以有相同 (user_id, report_date)
      //   切换为 (user_id, report_date) 唯一索引时，已有的重复数据会导致创建失败：
      //   ERROR: could not create unique index "idx_aeo_user_date_unique"
      //   detail: Key (user_id, report_date)=(4, 2026-07-13) is duplicated.
      const dupCount = await client.query(`
        SELECT COUNT(*) as cnt FROM (
          SELECT user_id, report_date, COUNT(*) as c
          FROM aeo_report
          GROUP BY user_id, report_date
          HAVING COUNT(*) > 1
        ) t
      `);
      const dupTotal = Number(dupCount.rows[0]?.cnt || 0);
      if (dupTotal > 0) {
        console.log(`[Migrate] v2.4.5 检测到 ${dupTotal} 组重复 (user_id, report_date)，清理中...`);
        // 保留每组 id 最大的，删除其余
        const deletedRes = await client.query(`
          DELETE FROM aeo_report
          WHERE id NOT IN (
            SELECT MAX(id) FROM aeo_report
            GROUP BY user_id, report_date
          )
          RETURNING id
        `);
        console.log(`[Migrate] v2.4.5 已清理 ${deletedRes.rowCount || 0} 条重复记录`);
      }

      // 新建基于 (user_id, report_date) 的唯一索引（防止同客户同日重复生成）
      await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_aeo_user_date_unique ON aeo_report(user_id, report_date)`);
      console.log('[Migrate] v2.4.4 aeo_report 唯一索引已切换为 (user_id, report_date)');
    }

    // ============ v2.5.29：回填 aeo_writing_suggestion 独立建议池表 ============
    //   原 bug：v2.3.0 之前生成的周期报告（aeo_period_report）只把 writing_suggestions
    //   存到 JSON 字段中，未写入独立的 aeo_writing_suggestion 表。导致前端"写作建议池"
    //   组件按 source_type 查询独立表时返回空——用户看到周报里有建议但建议池里没有。
    //   修复：扫描所有 aeo_period_report，如果对应 report_id 在独立表中无记录，
    //        则从 JSON 字段解析回填到独立表。
    try {
      const backfillRes = await client.query(`
        SELECT id, user_id, period_type, period_start, writing_suggestions
        FROM aeo_period_report
        WHERE writing_suggestions IS NOT NULL
          AND jsonb_array_length(writing_suggestions) > 0
          AND NOT EXISTS (
            SELECT 1 FROM aeo_writing_suggestion WHERE period_report_id = aeo_period_report.id
          )
      `);
      let backfillCount = 0;
      for (const row of backfillRes.rows) {
        const userIdNum = Number(row.user_id);
        if (!Number.isFinite(userIdNum)) continue; // user_id 非数字跳过
        const suggestions = row.writing_suggestions;
        if (!Array.isArray(suggestions)) continue;
        const reportDateStr = row.period_start instanceof Date
          ? row.period_start.toISOString().slice(0, 10)
          : String(row.period_start).slice(0, 10);
        for (const s of suggestions) {
          try {
            await client.query(
              `INSERT INTO aeo_writing_suggestion
               (user_id, period_report_id, source_type, report_date, topic, reason, direction, platforms, keywords, priority)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                userIdNum,
                row.id,
                row.period_type,
                reportDateStr,
                String(s.topic || ''),
                s.reason ? String(s.reason) : null,
                s.direction ? String(s.direction) : null,
                Array.isArray(s.platforms) ? s.platforms.filter((p: any) => typeof p === 'string') : [],
                Array.isArray(s.keywords) ? s.keywords.filter((k: any) => typeof k === 'string') : [],
                ['high', 'medium', 'low'].includes(s.priority) ? s.priority : 'medium',
              ]
            );
            backfillCount++;
          } catch (e: any) {
            // 单条失败不影响其他
          }
        }
      }
      if (backfillCount > 0) {
        console.log(`[Migrate] v2.5.29 已回填 ${backfillCount} 条写作建议到独立建议池表`);
      }
    } catch (e: any) {
      console.warn('[Migrate] v2.5.29 回填写作建议池失败（不阻断）:', e.message);
    }

    // v2.5.33：修复历史 publish_* 飞轮事件 user_id=0 的问题
    // 根因：worker 鉴权后 req.user.id=0，旧版 reportFlywheelEvent 不传 user_id，
    //       导致事件写入 user_id=0，前端按客户 ID 过滤查不到日志。
    // 修复：根据 data.record_id 关联 publish_record → publish_task.user_id 回填。
    try {
      const fixResult = await client.query(
        `UPDATE flywheel_event_log fel
         SET user_id = pt.user_id
         FROM publish_record pr
         JOIN publish_task pt ON pt.id = pr.task_id
         WHERE fel.user_id = 0
           AND fel.event_type LIKE 'publish_%'
           AND fel.data ? 'record_id'
           AND (fel.data->>'record_id')::int = pr.id
           AND pt.user_id > 0`
      );
      if (fixResult.rowCount && fixResult.rowCount > 0) {
        console.log(`[Migrate] v2.5.33 已回填 ${fixResult.rowCount} 条 publish_* 事件的 user_id`);
      }
    } catch (e: any) {
      console.warn('[Migrate] v2.5.33 回填 publish_* 事件 user_id 失败（不阻断）:', e.message);
    }

    // v2.5.34：修复历史 publish_task 状态不一致（进度条跑完但 status 仍为 pending/processing）
    // 根因：旧版 updatePublishTaskStatus 直接 SET status=$2，依赖二次查询设置终态，
    //       并发回写时竞态条件导致终态设置被跳过。
    // 修复：根据 completed_count/failed_count/total_count 重新计算正确状态。
    try {
      const fixTaskResult = await client.query(
        `UPDATE publish_task
         SET status = CASE
           WHEN completed_count + failed_count >= total_count THEN
             CASE WHEN failed_count = 0 THEN 'completed'
                  WHEN completed_count = 0 THEN 'failed'
                  ELSE 'partial' END
           WHEN completed_count + failed_count > 0 THEN 'processing'
           ELSE 'pending'
         END,
         finished_at = CASE
           WHEN completed_count + failed_count >= total_count THEN COALESCE(finished_at, NOW())
           ELSE finished_at END
         WHERE status IN ('pending', 'processing')
           AND completed_count + failed_count >= total_count`
      );
      if (fixTaskResult.rowCount && fixTaskResult.rowCount > 0) {
        console.log(`[Migrate] v2.5.34 已修正 ${fixTaskResult.rowCount} 个 publish_task 的终态状态`);
      }
    } catch (e: any) {
      console.warn('[Migrate] v2.5.34 修正 publish_task 终态失败（不阻断）:', e.message);
    }

    // v3.13.21：修复 publish_task 计数残留导致「实际全部成功却显示部分完成」
    // 根因：record「失败(计数+1) → 换号/手动重试成功(计数+1)」后 failed_count 不回退，
    //       completed+failed >= total 且两者均 >0 → 错标 'partial'。
    //       实锤：task 1021（qeh #1155 成功）与 task 1023（wxgzh #1157 成功）均显示部分完成。
    // 修复：按 publish_record 实际状态全量重算计数与终态（幂等，每次启动执行）。
    try {
      const fixPartialResult = await client.query(
        `UPDATE publish_task pt
         SET completed_count = agg.completed,
             failed_count = agg.failed,
             status = CASE
               WHEN agg.completed + agg.failed >= pt.total_count THEN
                 CASE WHEN agg.failed = 0 THEN 'completed'
                      WHEN agg.completed = 0 THEN 'failed'
                      ELSE 'partial' END
               WHEN agg.completed + agg.failed > 0 THEN 'processing'
               ELSE pt.status
             END
         FROM (
           SELECT task_id,
                  COUNT(*) FILTER (WHERE status = 'success') AS completed,
                  COUNT(*) FILTER (WHERE status = 'failed') AS failed
           FROM publish_record
           GROUP BY task_id
         ) agg
         WHERE pt.id = agg.task_id
           AND (pt.completed_count != agg.completed OR pt.failed_count != agg.failed
                OR (pt.status = 'partial' AND agg.failed = 0 AND agg.completed >= pt.total_count))`
      );
      if (fixPartialResult.rowCount && fixPartialResult.rowCount > 0) {
        console.log(`[Migrate] v3.13.21 已按 record 实际状态重算 ${fixPartialResult.rowCount} 个 publish_task 的计数/状态`);
      }
    } catch (e: any) {
      console.warn('[Migrate] v3.13.21 重算 publish_task 计数失败（不阻断）:', e.message);
    }

    // ============ v2.5.36 阶段六：混合模式 Worker 分布式架构 ============
    // 1. 云端 worker 配额表（记录每个代理购买的并发配额，云端增强包 + 私有部署共用）
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_worker_quota (
        id BIGSERIAL PRIMARY KEY,
        agent_user_id BIGINT NOT NULL,
        quota_type VARCHAR(20) NOT NULL,
        max_concurrency INT NOT NULL DEFAULT 2,
        source VARCHAR(20) DEFAULT 'cloud',
        order_id BIGINT,
        expire_at TIMESTAMP,
        status VARCHAR(20) DEFAULT 'active',
        private_server_id VARCHAR(128),
        private_server_name VARCHAR(100),
        private_last_heartbeat TIMESTAMP,
        private_config JSONB,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_worker_quota_agent ON agent_worker_quota(agent_user_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_worker_quota_expire ON agent_worker_quota(expire_at) WHERE status = 'active'`);

    // 2. 云端 worker 容器实例表（共享池中的运行实例，docker 容器跟踪）
    await client.query(`
      CREATE TABLE IF NOT EXISTS worker_instance (
        id BIGSERIAL PRIMARY KEY,
        instance_id VARCHAR(64) NOT NULL UNIQUE,
        worker_type VARCHAR(20) NOT NULL,
        agent_user_id BIGINT,
        server_node VARCHAR(50) NOT NULL DEFAULT 'default',
        status VARCHAR(20) DEFAULT 'starting',
        current_task_id BIGINT,
        max_concurrency INT DEFAULT 2,
        started_at TIMESTAMP DEFAULT NOW(),
        last_heartbeat TIMESTAMP,
        cpu_percent FLOAT DEFAULT 0,
        memory_mb INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_worker_instance_status ON worker_instance(status, agent_user_id)`);

    // 3. 私有部署授权码表
    await client.query(`
      CREATE TABLE IF NOT EXISTS private_deploy_license (
        id BIGSERIAL PRIMARY KEY,
        license_key VARCHAR(128) NOT NULL UNIQUE,
        agent_user_id BIGINT NOT NULL,
        order_id BIGINT,
        server_fingerprint VARCHAR(128),
        server_name VARCHAR(100),
        max_concurrency INT DEFAULT 8,
        status VARCHAR(20) DEFAULT 'pending',
        activated_at TIMESTAMP,
        expire_at TIMESTAMP,
        last_heartbeat TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_private_license_agent ON private_deploy_license(agent_user_id, status)`);

    // 4. worker 节点配置表（管理员配置云端 worker 服务器池）
    await client.query(`
      CREATE TABLE IF NOT EXISTS worker_node_config (
        id BIGSERIAL PRIMARY KEY,
        node_name VARCHAR(50) NOT NULL UNIQUE,
        docker_host VARCHAR(200) NOT NULL,
        docker_tls_cert_path VARCHAR(500),
        api_version VARCHAR(20) DEFAULT 'v1.41',
        max_replicas INT DEFAULT 4,
        current_replicas INT DEFAULT 0,
        status VARCHAR(20) DEFAULT 'offline',
        last_check_at TIMESTAMP,
        config JSONB,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // 5. agent_subscription_plan 新增 plan_type 字段（区分板块/云worker/私有部署）
    await client.query(`ALTER TABLE agent_subscription_plan ADD COLUMN IF NOT EXISTS plan_type VARCHAR(20) DEFAULT 'module'`);

    // 6. 插入 worker 增强包 + 私有部署套餐（如果不存在）
    const workerPlanCount = await client.query(
      "SELECT COUNT(*) as count FROM agent_subscription_plan WHERE plan_type = 'cloud_worker' OR plan_type = 'private_deploy'"
    );
    if (parseInt(workerPlanCount.rows[0].count) === 0) {
      const workerPlans = [
        { code: 'cloud_worker_5_monthly',  module: 'cloud_worker',   name: '云端增强包·5并发·月度',   price: 9900,   period: 'monthly', ptype: 'cloud_worker',   sort: 101 },
        { code: 'cloud_worker_5_yearly',   module: 'cloud_worker',   name: '云端增强包·5并发·年度',   price: 99900,  period: 'yearly',  ptype: 'cloud_worker',   sort: 102 },
        { code: 'cloud_worker_10_monthly', module: 'cloud_worker',   name: '云端增强包·10并发·月度',  price: 17900,  period: 'monthly', ptype: 'cloud_worker',   sort: 103 },
        { code: 'cloud_worker_10_yearly',  module: 'cloud_worker',   name: '云端增强包·10并发·年度',  price: 179900, period: 'yearly',  ptype: 'cloud_worker',   sort: 104 },
        { code: 'cloud_worker_20_monthly', module: 'cloud_worker',   name: '云端增强包·20并发·月度',  price: 32900,  period: 'monthly', ptype: 'cloud_worker',   sort: 105 },
        { code: 'cloud_worker_20_yearly',  module: 'cloud_worker',   name: '云端增强包·20并发·年度',  price: 329900, period: 'yearly',  ptype: 'cloud_worker',   sort: 106 },
        { code: 'cloud_worker_50_monthly', module: 'cloud_worker',   name: '云端增强包·50并发·月度',  price: 79900,  period: 'monthly', ptype: 'cloud_worker',   sort: 107 },
        { code: 'cloud_worker_50_yearly',  module: 'cloud_worker',   name: '云端增强包·50并发·年度',  price: 799900, period: 'yearly',  ptype: 'cloud_worker',   sort: 108 },
        { code: 'private_deploy_monthly',  module: 'private_deploy', name: '私有部署授权·月度',       price: 29900,  period: 'monthly', ptype: 'private_deploy', sort: 201 },
        { code: 'private_deploy_yearly',   module: 'private_deploy', name: '私有部署授权·年度',       price: 299900, period: 'yearly',  ptype: 'private_deploy', sort: 202 },
      ];
      for (const p of workerPlans) {
        await client.query(
          `INSERT INTO agent_subscription_plan (plan_code, module_code, name, price_fen, period, plan_type, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (plan_code) DO NOTHING`,
          [p.code, p.module, p.name, p.price, p.period, p.ptype, p.sort]
        );
      }
      console.log('[Migrate] v2.5.36 已初始化 worker 套餐:', workerPlans.length, '项');
    }

    // ===== v3.0 两层架构重构：板块管理 + 门户轮播 =====

    // 板块元数据表（第一层门户的卡片数据来源）
    // 与 agent_subscription_plan.module_code / agent_module_grant.module_code 通过 code 字段关联（不加外键，因为 cloud_worker/private_deploy 等服务代码不在本表）
    await client.query(`
      CREATE TABLE IF NOT EXISTS module (
        id BIGSERIAL PRIMARY KEY,
        code VARCHAR(50) NOT NULL UNIQUE,
        name VARCHAR(100) NOT NULL,
        description TEXT,
        icon VARCHAR(100),
        status VARCHAR(20) NOT NULL DEFAULT 'developing',
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INT NOT NULL DEFAULT 0,
        preview_info JSONB,
        preview_assets JSONB,
        publish_config JSONB,
        offline_reason TEXT,
        offline_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);

    // 门户轮播表（后台可配置的广告营销区）
    await client.query(`
      CREATE TABLE IF NOT EXISTS portal_carousel (
        id BIGSERIAL PRIMARY KEY,
        title VARCHAR(200),
        image_url TEXT NOT NULL,
        link_type VARCHAR(20) NOT NULL DEFAULT 'none',
        link_target VARCHAR(200),
        target_audience VARCHAR(20) NOT NULL DEFAULT 'all',
        sort_order INT NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        start_at TIMESTAMP,
        end_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_portal_carousel_active ON portal_carousel(is_active, sort_order)`);

    // 给套餐表新增"是否支持在线支付"字段（v3.0：套餐级支付开关）
    const hasOnlinePayCol = await client.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'agent_subscription_plan' AND column_name = 'support_online_pay'
    `);
    if (hasOnlinePayCol.rows.length === 0) {
      await client.query(`ALTER TABLE agent_subscription_plan ADD COLUMN support_online_pay BOOLEAN NOT NULL DEFAULT FALSE`);
      console.log('[Migrate] v3.0 agent_subscription_plan.support_online_pay 字段已添加');
    }

    // seed 3 个预置板块（is_system=true 不可删除，status=published 直接上架）
    const moduleCount = await client.query("SELECT COUNT(*) as count FROM module");
    if (parseInt(moduleCount.rows[0].count) === 0) {
      const presetModules = [
        { code: 'harness', name: '智能体公司', desc: '智能体开发与管理平台', icon: 'ExperimentOutlined', sort: 1 },
        { code: 'sites',   name: '灵犀站点引擎', desc: '网站建设与优化引擎', icon: 'GlobalOutlined',   sort: 2 },
        { code: 'geo',     name: '聚量GEO中枢',  desc: 'GEO 搜索引擎优化中枢', icon: 'ClusterOutlined',  sort: 3 },
      ];
      for (const m of presetModules) {
        await client.query(
          `INSERT INTO module (code, name, description, icon, status, is_system, sort_order)
           VALUES ($1, $2, $3, $4, 'published', TRUE, $5)
           ON CONFLICT (code) DO NOTHING`,
          [m.code, m.name, m.desc, m.icon, m.sort]
        );
      }
      console.log('[Migrate] v3.0 已初始化预置板块:', presetModules.length, '项');
    } else {
      // 确保存量环境也能补齐 3 个预置板块（已存在的跳过）
      for (const m of [
        { code: 'harness', name: '智能体公司', desc: '智能体开发与管理平台', icon: 'ExperimentOutlined', sort: 1 },
        { code: 'sites',   name: '灵犀站点引擎', desc: '网站建设与优化引擎', icon: 'GlobalOutlined',   sort: 2 },
        { code: 'geo',     name: '聚量GEO中枢',  desc: 'GEO 搜索引擎优化中枢', icon: 'ClusterOutlined',  sort: 3 },
      ]) {
        await client.query(
          `INSERT INTO module (code, name, description, icon, status, is_system, sort_order)
           VALUES ($1, $2, $3, $4, 'published', TRUE, $5)
           ON CONFLICT (code) DO UPDATE SET
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             icon = EXCLUDED.icon,
             is_system = TRUE,
             sort_order = EXCLUDED.sort_order
           WHERE module.is_system = TRUE`,
          [m.code, m.name, m.desc, m.icon, m.sort]
        );
      }
    }

    // ===== v3.1 模块介绍页 + 试用功能 =====
    // module 表新增介绍页内容和试用配置字段
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS intro_html TEXT`);                    // 介绍页富文本内容
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS trial_enabled BOOLEAN DEFAULT FALSE`); // 是否启用试用
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS trial_duration_days INT DEFAULT 7`);   // 试用天数
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS trial_agreement_html TEXT`);           // 试用责任书富文本
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS trial_limits JSONB`);                  // 试用限制（JSON：max_customers, max_queries 等）
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS trial_max_count INT DEFAULT 1`);       // 每个代理最大试用次数

    // ===== v3.6 多层级门户：模块上架层级 =====
    // visible_to: JSONB 数组，可选值 'agent'（代理门户）/ 'customer'（客户门户），默认 ['agent']
    // 上架时选择上架到哪些层级的门户，对应层级的用户才能在门户看到并订阅
    await client.query(`ALTER TABLE module ADD COLUMN IF NOT EXISTS visible_to JSONB DEFAULT '["agent"]'::jsonb`);
    console.log('[Migrate] v3.6 module.visible_to 字段已添加');

    // v3.6 修复 agent_module_grant 表 source 列缺失（之前试用流程 INSERT 引用了 source 列但未建表）
    await client.query(`ALTER TABLE agent_module_grant ADD COLUMN IF NOT EXISTS source VARCHAR(20)`);
    console.log('[Migrate] v3.6 agent_module_grant.source 字段已添加');

    // v3.6 新增客户版聚量GEO中枢预置模块（is_system=true，与 geo 模块隔离，独立迭代）
    // 默认 visible_to=["customer"]，仅供客户门户订阅
    await client.query(
      `INSERT INTO module (code, name, description, icon, status, is_system, sort_order, visible_to)
       VALUES ('geo_customer', '聚量GEO中枢', 'GEO 搜索引擎优化中枢（客户版）', 'ClusterOutlined', 'published', TRUE, 4, '["customer"]'::jsonb)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         icon = EXCLUDED.icon,
         is_system = TRUE,
         sort_order = EXCLUDED.sort_order,
         visible_to = EXCLUDED.visible_to
       WHERE module.is_system = TRUE`
    );
    console.log('[Migrate] v3.6 已初始化 geo_customer 客户版板块');

    // 新增「聚量AI获客」预置模块（Growth OS 总入口，桌面端 /growth 工作台）
    // sort_order=0 使其在门户首屏排在最前，作为获客系统入口
    await client.query(
      `INSERT INTO module (code, name, description, icon, status, is_system, sort_order, visible_to)
       VALUES ('growth', '聚量AI获客', 'AI 获客增长系统：内容生产 → 矩阵发布 → 评论截流 → 私信线索 → 微信承接与风控', 'RocketOutlined', 'published', TRUE, 0, '["agent"]'::jsonb)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         icon = EXCLUDED.icon,
         is_system = TRUE,
         sort_order = EXCLUDED.sort_order
       WHERE module.is_system = TRUE`
    );
    console.log('[Migrate] 已初始化 growth 聚量AI获客板块');

    // 模块试用记录表
    await client.query(`
      CREATE TABLE IF NOT EXISTS module_trial (
        id BIGSERIAL PRIMARY KEY,
        module_code VARCHAR(50) NOT NULL,
        user_id BIGINT NOT NULL,
        start_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expire_at TIMESTAMP NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        limits JSONB,
        agreement_accepted_at TIMESTAMP NOT NULL DEFAULT NOW(),
        trial_count INT NOT NULL DEFAULT 1,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_module_trial_user ON module_trial(user_id, module_code, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_module_trial_expire ON module_trial(expire_at) WHERE status = 'active'`);

    // v3.1 本地 Worker 并发配置：agent_worker_quota 表新增巡检/发文并发数字段
    await client.query(`ALTER TABLE agent_worker_quota ADD COLUMN IF NOT EXISTS local_collect_concurrency INT DEFAULT 0`);  // 本地巡检并发数
    await client.query(`ALTER TABLE agent_worker_quota ADD COLUMN IF NOT EXISTS local_publish_concurrency INT DEFAULT 0`); // 本地发文并发数
    await client.query(`ALTER TABLE agent_worker_quota ADD COLUMN IF NOT EXISTS cloud_worker_enabled BOOLEAN DEFAULT TRUE`); // 是否启用云端Worker

    // ============ v3.8 发布守护进程（Publish Guardian）============
    // 1. 守护配置表（每个 user_id 一行，按用户隔离）
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_guardian_config (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL UNIQUE,
        enabled BOOLEAN DEFAULT FALSE,
        platforms JSONB DEFAULT '[]'::jsonb,
        auto_fix BOOLEAN DEFAULT TRUE,
        auto_retry BOOLEAN DEFAULT TRUE,
        max_retry_per_record INT DEFAULT 2,
        report_strategy VARCHAR(20) DEFAULT 'always',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_guardian_config_user ON publish_guardian_config(user_id)`);

    // 2. 守护处理日志表（每次失败触发处理写一条记录）
    await client.query(`
      CREATE TABLE IF NOT EXISTS publish_guardian_log (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT,
        record_id BIGINT,
        platform VARCHAR(20),
        article_title TEXT,
        failure_msg TEXT,
        page_diagnostic TEXT,
        error_type VARCHAR(40),
        ai_analysis TEXT,
        ai_action VARCHAR(20) DEFAULT 'analyzing',
        old_version VARCHAR(30),
        new_version VARCHAR(30),
        step_list_backup JSONB,
        step_list_new JSONB,
        retry_result VARCHAR(20),
        retry_count INT DEFAULT 0,
        report_status VARCHAR(20) DEFAULT 'pending',
        report_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_guardian_log_user ON publish_guardian_log(user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_guardian_log_platform ON publish_guardian_log(platform, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_guardian_log_record ON publish_guardian_log(record_id)`);

    // 3. step-list 版本控制字段（保留历史版本用于回滚）
    await client.query(`ALTER TABLE publish_step_list ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`);
    await client.query(`ALTER TABLE publish_step_list ADD COLUMN IF NOT EXISTS modified_by VARCHAR(20) DEFAULT 'manual'`);
    await client.query(`ALTER TABLE publish_step_list ADD COLUMN IF NOT EXISTS modified_reason TEXT`);
    await client.query(`ALTER TABLE publish_step_list ADD COLUMN IF NOT EXISTS guardian_log_id BIGINT`);

    // ============ v3.10 合规审查架构 ============
    // 1. 平台合规规则表
    await client.query(`
      CREATE TABLE IF NOT EXISTS platform_compliance_rule (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(32) NOT NULL,
        rule_content TEXT NOT NULL,
        official_rule_url TEXT,
        official_rule_title VARCHAR(255),
        last_refreshed_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        is_active BOOLEAN DEFAULT true,
        UNIQUE(platform)
      )
    `);

    // v3.10.1 合规规则双池重构：去掉 UNIQUE(platform)，支持每平台多条规则
    // 去掉唯一约束（如果存在）
    await client.query(`ALTER TABLE platform_compliance_rule DROP CONSTRAINT IF EXISTS platform_compliance_rule_platform_key`);
    // 新增 source 字段：'crawled'（爬取参考池）/ 'manual'（手动规则池）
    await client.query(`ALTER TABLE platform_compliance_rule ADD COLUMN IF NOT EXISTS source VARCHAR(16) DEFAULT 'manual'`);
    // 新增 industry 字段：行业分类，如 'general'（通用）/ 'medical_beauty'（医美）
    await client.query(`ALTER TABLE platform_compliance_rule ADD COLUMN IF NOT EXISTS industry VARCHAR(32) DEFAULT 'general'`);
    // 新增 rule_title 字段：手动规则的标题
    await client.query(`ALTER TABLE platform_compliance_rule ADD COLUMN IF NOT EXISTS rule_title VARCHAR(255)`);
    // 已有数据标记为 crawled（之前都是通过爬取/刷新创建的）
    await client.query(`UPDATE platform_compliance_rule SET source = 'crawled' WHERE source = 'manual' AND official_rule_url IS NOT NULL`);

    // 2. ai_writing_task 新增合规审查开关
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS enable_compliance_review BOOLEAN DEFAULT false`);
    // v3.10.5：新增 compliance_rule_ids 字段（JSONB 数组，存选中的合规规则 ID）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS compliance_rule_ids JSONB DEFAULT NULL`);

    // 3. article 新增合规审查状态
    await client.query(`ALTER TABLE article ADD COLUMN IF NOT EXISTS compliance_issues JSONB`);
    await client.query(`ALTER TABLE article ADD COLUMN IF NOT EXISTS compliance_status VARCHAR(32)`);

    // 4. cloud_api_config 新增合规审查开关（AEO 配额配置使用 cloud_api_config 表存储）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS enable_compliance_review BOOLEAN DEFAULT false`);
    // v3.10.5：cloud_api_config 新增 compliance_rule_ids 字段（自动写作配置选中的规则 ID）
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS compliance_rule_ids JSONB DEFAULT NULL`);

    // ============ v3.12 合规规则改为「行业维度」，去掉平台相关设计 ============
    // ai_writing_task / cloud_api_config 新增 compliance_industry 字段（按行业整组选用合规规则）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS compliance_industry VARCHAR(32) DEFAULT ''`);
    await client.query(`ALTER TABLE cloud_api_config ADD COLUMN IF NOT EXISTS compliance_industry VARCHAR(32) DEFAULT ''`);

    // 存量数据合并：把已经按平台拆分的 medical_beauty 规则合并为 1 条行业通用规则
    //   规则内容按规则池（source=manual+active）拼接，platform 统一置为 'all'（表示全平台通用）
    //   仅当存在「按平台拆分的 medical_beauty 规则」且「尚无 platform='all' 的行业规则」时才合并
    const mbCountResult = await client.query(
      `SELECT COUNT(*) AS total FROM platform_compliance_rule WHERE industry = 'medical_beauty' AND platform <> 'all'`
    );
    const mbCount = parseInt(mbCountResult.rows[0].total) || 0;
    const allMbResult = await client.query(
      `SELECT COUNT(*) AS total FROM platform_compliance_rule WHERE industry = 'medical_beauty' AND platform = 'all'`
    );
    const allMbCount = parseInt(allMbResult.rows[0].total) || 0;
    if (mbCount > 0 && allMbCount === 0) {
      // 取出所有 medical_beauty 手动规则（含启用与禁用），按 rule_id 排序拼接
      const rulesResult = await client.query(
        `SELECT id, rule_title, rule_content, source FROM platform_compliance_rule
         WHERE industry = 'medical_beauty' AND platform <> 'all'
         ORDER BY id ASC`
      );
      const contentParts: string[] = [];
      const seen = new Set<string>();
      for (const r of rulesResult.rows) {
        if (!r.rule_content || !r.rule_content.trim()) continue;
        const key = r.rule_content.trim();
        if (seen.has(key)) continue;
        seen.add(key);
        if (r.rule_title) {
          contentParts.push(`【${r.rule_title}】\n${r.rule_content.trim()}`);
        } else {
          contentParts.push(r.rule_content.trim());
        }
      }
      if (contentParts.length > 0) {
        const mergedContent = contentParts.join('\n\n');
        await client.query(
          `INSERT INTO platform_compliance_rule (platform, rule_title, rule_content, source, industry, is_active, updated_at)
           VALUES ('all', '医疗美容行业通用合规规则', $1, 'manual', 'medical_beauty', true, NOW())`,
          [mergedContent]
        );
      }
      // 删除旧的按平台拆分规则
      await client.query(
        `DELETE FROM platform_compliance_rule WHERE industry = 'medical_beauty' AND platform <> 'all'`
      );
      console.log(`[Migrate] 医美行业合规规则已合并: 合并 ${contentParts.length} 份内容, 删除 ${mbCount} 条平台规则`);
    }

    // ============ v3.13 自动化写作任务化（多条自动写作任务）============
    // 自动写作配置从「每个客户单一配置」重构为「多条自动写作任务」。
    // 每条任务选择品牌词(brand_id)，下辖对应的指令/知识库/关键词/平台，独立每日配额与启停状态。
    // 飞轮每日遍历该客户所有启用的任务，按各自 daily_quota 创建写作任务。
    await client.query(`
      CREATE TABLE IF NOT EXISTS auto_writing_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        brand_id INTEGER REFERENCES brand(id),
        task_name VARCHAR(255) NOT NULL,
        instruction_id INTEGER,
        knowledge_id INTEGER,
        agent_profile_id INTEGER,
        daily_quota INTEGER DEFAULT 0,
        generation_mode VARCHAR(20) DEFAULT 'expert',
        cover_image_mode VARCHAR(20) DEFAULT 'random',
        cover_image_id INTEGER,
        illustration_count INTEGER DEFAULT -1,
        target_platforms JSONB,
        focus_cities JSONB,
        focus_keyword_weights JSONB,
        auto_publish BOOLEAN DEFAULT false,
        enable_compliance_review BOOLEAN DEFAULT false,
        compliance_industry VARCHAR(32) DEFAULT '',
        compliance_rule_ids JSONB,
        is_active BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW(),
        update_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_awt_user ON auto_writing_task(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_awt_brand ON auto_writing_task(brand_id)`);

    // ============ v3.17.x 自动写作任务：重点覆盖城市 + 主词权重（替换 focus_keywords）============
    // 用户反馈：自动写作任务里的「重点优化关键词」应去掉，替换为「重点覆盖城市」(focus_cities)
    //   与「主词权重」(focus_keyword_weights) 两项配置，用于控制专家选题时的地域过滤与主词加权。
    //   旧 focus_keywords 列物理删除（需先确保已建好新列，避免删列异常时表处于半迁移状态）。
    await client.query(`ALTER TABLE auto_writing_task ADD COLUMN IF NOT EXISTS focus_cities JSONB`);
    await client.query(`ALTER TABLE auto_writing_task ADD COLUMN IF NOT EXISTS focus_keyword_weights JSONB`);
    // 迁移旧 focus_keywords：旧值无法自动映射为「城市+权重」，只能丢弃该维度的历史配置。
    // 为降低破坏性，删除列前先确认新列已存在；若确有旧列，直接删除（用户需在新任务里重新配置）。
    const hasFocusKwCol = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name='auto_writing_task' AND column_name='focus_keywords'`
    );
    if (hasFocusKwCol.rows.length > 0) {
      await client.query(`ALTER TABLE auto_writing_task DROP COLUMN focus_keywords`);
      console.log(`[migrate] v3.17.x 已删除 auto_writing_task.focus_keywords 列，新增 focus_cities/focus_keyword_weights`);
    }

    // ============ v3.13 存量数据迁移（品牌词层级，保证旧数据不丢失）============
    // 品牌词重构后，旧数据（品牌词产生前创建）没有 brand_id，会被品牌维度过滤隐藏。
    // 所有有存量关键词的用户都已有品牌词，无需自动创建，只需把 brand_id 为 NULL 的
    // 存量关键词（核心/蒸馏/品牌）归入该用户已有的第一个品牌即可恢复可见。
    //
    // 回填 brand 表：重构前用户已有品牌词（存放在 pp 品牌关键词表，如"川务财税"），
    // 但 brand 表为空，导致 GEO 报告/关键词管理按品牌切换时无品牌可选。
    // 按"每个品牌词一个品牌"原则，从 pp 表提取非空品牌词为无品牌的用户创建 brand 行。
    // 注意：brand.user_id 为 INTEGER，而 pp/distillate_keyword/zlgjc 的 user_id 为 TEXT。
    // 内联 SQL 中 `int4 = text` 列比较会报 "operator does not exist: integer = text"，
    // 因此所有跨表比较必须显式 `b.user_id::text`（参考 /diagnose 的 u.id::text 写法）。
    await client.query(`
      INSERT INTO brand (user_id, name)
      SELECT NULLIF(trim(src.user_id), '')::int4, src.name
      FROM (
        SELECT p.user_id, trim(p.pp) AS name
        FROM pp p
        WHERE p.pp IS NOT NULL AND trim(p.pp) != '' AND p.user_id ~ '^[0-9]+$'
        GROUP BY p.user_id, trim(p.pp)
      ) src
      WHERE NOT EXISTS (
        SELECT 1 FROM brand b WHERE b.user_id::text = src.user_id AND b.name = src.name
      )
    `).catch((e: any) => console.warn('[Migrate] 品牌词回填brand失败（可忽略）:', e.message));
    // 将品牌关键词(pp)按名称精确归属到对应品牌（而非一律归入第一个品牌）
    await client.query(`
      UPDATE pp p
      SET brand_id = (
        SELECT b.id FROM brand b
        WHERE b.user_id::text = p.user_id AND trim(b.name) = trim(p.pp)
        ORDER BY b.id LIMIT 1
      )
      WHERE p.brand_id IS NULL
    `).catch((e: any) => console.warn('[Migrate] 按名称归属品牌关键词失败（可忽略）:', e.message));
    await client.query(`
      UPDATE distillate_keyword d
      SET brand_id = (SELECT id FROM brand b WHERE b.user_id::text = d.user_id ORDER BY b.id LIMIT 1)
      WHERE d.brand_id IS NULL
    `).catch((e: any) => console.warn('[Migrate] 归并核心关键词品牌失败（可忽略）:', e.message));
    await client.query(`
      UPDATE zlgjc z
      SET brand_id = (SELECT id FROM brand b WHERE b.user_id::text = z.userid ORDER BY b.id LIMIT 1)
      WHERE z.brand_id IS NULL
    `).catch((e: any) => console.warn('[Migrate] 归并蒸馏关键词品牌失败（可忽略）:', e.message));
    await client.query(`
      UPDATE pp p
      SET brand_id = (SELECT id FROM brand b WHERE b.user_id::text = p.user_id ORDER BY b.id LIMIT 1)
      WHERE p.brand_id IS NULL
    `).catch((e: any) => console.warn('[Migrate] 归并品牌关键词品牌失败（可忽略）:', e.message));
    // 把旧的 cloud_api_config 单条自动写作配置迁移为一条 auto_writing_task（任务名「历史自动写作配置」）
    // v3.17.x：focus_keywords 已被删除，迁移时不再携带旧重点关键词，focus_cities/focus_keyword_weights 置 NULL
    await client.query(`
      INSERT INTO auto_writing_task (
        user_id, task_name, instruction_id, knowledge_id, agent_profile_id,
        daily_quota, generation_mode, cover_image_mode, cover_image_id, illustration_count,
        target_platforms, auto_publish, enable_compliance_review,
        compliance_industry, compliance_rule_ids, is_active
      )
      SELECT
        c.user_id, '历史自动写作配置',
        c.auto_instruction_id, c.auto_knowledge_id, c.auto_agent_profile_id,
        c.daily_article_quota,
        COALESCE(c.auto_generation_mode, 'expert'),
        COALESCE(c.auto_cover_image_mode, 'random'),
        NULL,
        COALESCE(c.auto_illustration_count, -1),
        c.auto_target_platforms,
        COALESCE(c.auto_publish_enabled, false),
        COALESCE(c.enable_compliance_review, false),
        COALESCE(c.compliance_industry, ''),
        c.compliance_rule_ids,
        true
      FROM cloud_api_config c
      WHERE c.daily_article_quota > 0
        AND NOT EXISTS (SELECT 1 FROM auto_writing_task t WHERE t.user_id = c.user_id)
    `).catch((e: any) => console.warn('[Migrate] 迁移旧自动写作配置为任务失败（可忽略）:', e.message));

    // ============ v2.7.0 灵犀站点引擎（SITE_ENGINE_PLAN P0）============

    // 站点主表
    await client.query(`
      CREATE TABLE IF NOT EXISTS site (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        industry TEXT DEFAULT '',
        target_audience TEXT DEFAULT '',
        template_id INTEGER,
        status TEXT DEFAULT 'draft',
        blocks JSONB DEFAULT '[]',
        pages JSONB DEFAULT '[]',
        published_html TEXT DEFAULT '',
        publish_url TEXT DEFAULT '',
        custom_domain TEXT DEFAULT '',
        seo_score INTEGER,
        published_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_site_user ON site(user_id)`);

    // 模板表（官方模板 user_id IS NULL，复用 ai_model_config 平台共享行模式）
    await client.query(`
      CREATE TABLE IF NOT EXISTS site_template (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        name TEXT NOT NULL,
        category TEXT DEFAULT '通用',
        description TEXT DEFAULT '',
        blocks JSONB DEFAULT '[]',
        sort_order INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_site_template_user ON site_template(user_id)`);

    // 模板收藏（跨设备持久化）
    await client.query(`
      CREATE TABLE IF NOT EXISTS site_template_favorite (
        user_id INTEGER NOT NULL,
        template_id INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, template_id)
      )
    `);

    // 站点统计日聚合
    await client.query(`
      CREATE TABLE IF NOT EXISTS site_stats_daily (
        id SERIAL PRIMARY KEY,
        site_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        stat_date DATE NOT NULL,
        pv INTEGER DEFAULT 0,
        uv INTEGER DEFAULT 0,
        referrers JSONB DEFAULT '{}',
        devices JSONB DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (site_id, stat_date)
      )
    `);

    // v2.7.0 P1：官方模板种子（幂等插入，WHERE NOT EXISTS 防重复）
    await seedSiteTemplates(client);

    // ============ v2.9.0 灵犀站点引擎 v3：板块独立 AI 模型配置（SITE_ENGINE_PLAN）============
    // 建站模型配置从「智能体公司」独立出来：按 user 单行，api_key encrypt 加密。
    // 桌面端建站对话与 Pi 底座生成统一读取此配置，不再依赖工作空间「建站助手」智能体。
    await client.query(`
      CREATE TABLE IF NOT EXISTS site_ai_config (
        id               SERIAL PRIMARY KEY,
        user_id          INTEGER NOT NULL UNIQUE,
        provider         TEXT NOT NULL DEFAULT 'deepseek',
        model_name       TEXT NOT NULL DEFAULT '',
        api_key_encrypted TEXT NOT NULL DEFAULT '',
        base_url         TEXT DEFAULT '',
        temperature      REAL DEFAULT 0.7,
        system_prompt    TEXT DEFAULT '',
        updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // ============ v3.x 小红书运营大师板块（XHS_MASTER_PLAN）============
    // 1. 封面模板（先建，供 xhs_note_meta 外键引用）
    //    user_id IS NULL 表示平台内置模板，builtin=true 的模板不允许用户修改/删除
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_cover_template (
        id          SERIAL PRIMARY KEY,
        user_id     INTEGER REFERENCES users(id),
        name        VARCHAR(64) NOT NULL,
        layout      VARCHAR(32) NOT NULL,
        font_config JSONB,
        preview_url TEXT,
        builtin     BOOLEAN DEFAULT false,
        is_active   BOOLEAN DEFAULT true,
        create_time TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_cover_template_user ON xhs_cover_template(user_id)`);

    // 2. 小红书笔记体裁元数据（与 article 1:1）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_note_meta (
        id                SERIAL PRIMARY KEY,
        article_id        INTEGER NOT NULL REFERENCES article(id) ON DELETE CASCADE,
        user_id           INTEGER NOT NULL REFERENCES users(id),
        note_style        VARCHAR(32),
        cover_template_id INTEGER REFERENCES xhs_cover_template(id) ON DELETE SET NULL,
        cover_title       TEXT,
        cover_image_id    INTEGER REFERENCES image_library(id) ON DELETE SET NULL,
        image_ids         JSONB DEFAULT '[]',
        topics            JSONB DEFAULT '[]',
        create_time       TIMESTAMP DEFAULT NOW(),
        update_time       TIMESTAMP DEFAULT NOW(),
        UNIQUE(article_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_note_meta_user ON xhs_note_meta(user_id)`);

    // 3. 生图模型配置（参照 pet_model_config「独立配置表」先例，不复用 ai_model_config，
    //    避免改生图配置影响写作 / AEO / 发布）
    //    user_id IS NULL = 平台共享 KEY（管理员配置）；user_id = 本人 = 用户自备 KEY
    await client.query(`
      CREATE TABLE IF NOT EXISTS image_model_config (
        id                SERIAL PRIMARY KEY,
        user_id           INTEGER REFERENCES users(id),
        platform          VARCHAR(32) NOT NULL,
        model_name        VARCHAR(64) NOT NULL,
        api_key_encrypted TEXT,
        base_url          VARCHAR(255),
        daily_quota       INTEGER,
        used_today        INTEGER DEFAULT 0,
        quota_reset_at    TIMESTAMP,
        is_active         BOOLEAN DEFAULT true,
        create_time       TIMESTAMP DEFAULT NOW(),
        update_time       TIMESTAMP DEFAULT NOW()
      )
    `);
    // 幂等唯一性：PostgreSQL 中 NULL 互不相等，普通 UNIQUE(user_id, platform) 挡不住重复的平台共享行，
    // 改用两条 partial unique index 分别约束「平台共享」与「用户自备」
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_image_model_shared ON image_model_config(platform) WHERE user_id IS NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_image_model_user ON image_model_config(user_id, platform) WHERE user_id IS NOT NULL`);

    // 4. image_library 增加图片来源与提示词（source: upload 上传 / ai 生图 / compose 封面合成）
    await client.query(`ALTER TABLE image_library ADD COLUMN IF NOT EXISTS source VARCHAR(16) DEFAULT 'upload'`);
    await client.query(`ALTER TABLE image_library ADD COLUMN IF NOT EXISTS prompt TEXT`);

    // 5. 内置封面模板种子（幂等；font_config 与桌面端 pages/Xhs/utils/coverComposer.ts 约定一致）
    const builtinCoverTemplates: Array<{ name: string; layout: string; font_config: Record<string, any> }> = [
      {
        name: '纯色大字',
        layout: 'solid_text',
        font_config: { color: '#FFFFFF', bgColor: '#FF2E4D', fontSize: 128, fontWeight: 800, align: 'center', position: 'center', lineHeight: 1.25, padding: 90 },
      },
      {
        name: '上图下文',
        layout: 'image_top_text',
        font_config: { color: '#FFFFFF', fontSize: 96, fontWeight: 800, align: 'center', position: 'bottom', strokeColor: '#000000', strokeWidth: 6, lineHeight: 1.25, padding: 70, overlayOpacity: 0.35 },
      },
      {
        name: '左文右图',
        layout: 'text_left_image',
        font_config: { color: '#222222', bgColor: '#FFFFFF', fontSize: 88, fontWeight: 800, align: 'left', position: 'center', lineHeight: 1.3, padding: 80 },
      },
    ];
    for (const tpl of builtinCoverTemplates) {
      // 注意：不能用 `INSERT ... SELECT $1, $2 ...` 的写法——SELECT 作为数据源时
      // PostgreSQL 不会用目标列类型去推断参数类型，会报
      // "could not determine data type of parameter $1"（parse_param.c / variable_coerce_param_hook）。
      // 改为「先查存在性 → 再用 VALUES 插入」：VALUES 能拿到目标列类型，参数可正常推断。
      const exists = await client.query(
        `SELECT 1 FROM xhs_cover_template WHERE user_id IS NULL AND name = $1 LIMIT 1`,
        [tpl.name]
      );
      if (exists.rows.length === 0) {
        await client.query(
          `INSERT INTO xhs_cover_template (user_id, name, layout, font_config, builtin, is_active)
           VALUES (NULL, $1, $2, $3::jsonb, true, true)`,
          [tpl.name, tpl.layout, JSON.stringify(tpl.font_config)]
        );
      }
    }
    console.log('[Migrate] v3.x 小红书运营大师表创建/验证完成（xhs_cover_template / xhs_note_meta / image_model_config）');

    // ============ v3.x 小红书板块编号修正（xhsmaster → xhs）============
    // 背景：板块最初在门户里以编号 xhsmaster 创建，与桌面端菜单键 xhs 不一致，
    // isModuleImplemented('xhsmaster') 判定失败 → 点击卡片进入「板块开发中」占位页。
    // module_code 为字符串关联（无外键），需同步 4 张关联表：
    // agent_module_grant / agent_subscription_plan / agent_order / module_trial。
    // 幂等：xhs 已存在（用户已自行重建）或 xhsmaster 不存在（已修正过）时跳过。
    const xhsModuleExists = await client.query(`SELECT 1 FROM module WHERE code = 'xhs' LIMIT 1`);
    if (xhsModuleExists.rows.length === 0) {
      const legacyModuleExists = await client.query(`SELECT 1 FROM module WHERE code = 'xhsmaster' LIMIT 1`);
      if (legacyModuleExists.rows.length > 0) {
        // agent_module_grant 有 UNIQUE(agent_user_id, module_code)，先清理会造成冲突的重复授权
        await client.query(`
          DELETE FROM agent_module_grant
          WHERE module_code = 'xhsmaster'
            AND agent_user_id IN (SELECT agent_user_id FROM agent_module_grant WHERE module_code = 'xhs')
        `);
        await client.query(`UPDATE module SET code = 'xhs', updated_at = NOW() WHERE code = 'xhsmaster'`);
        await client.query(`UPDATE agent_module_grant SET module_code = 'xhs' WHERE module_code = 'xhsmaster'`);
        await client.query(`UPDATE agent_subscription_plan SET module_code = 'xhs' WHERE module_code = 'xhsmaster'`);
        await client.query(`UPDATE agent_order SET module_code = 'xhs' WHERE module_code = 'xhsmaster'`);
        await client.query(`UPDATE module_trial SET module_code = 'xhs' WHERE module_code = 'xhsmaster'`);
        console.log('[Migrate] v3.x 小红书板块编号已修正：xhsmaster → xhs（含 4 张关联表同步）');
      }
    }

    // ============ v3.y 小红书图文写作系统（独立内核，XHS_WRITING_PLAN）============
    // 1. 小红书写作指令（独立指令表，不复用 writing_instruction，避免跨板块泄漏）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_writing_instruction (
        id                   SERIAL PRIMARY KEY,
        user_id              INTEGER REFERENCES users(id),
        name                 VARCHAR(100) NOT NULL,
        account_type         VARCHAR(16) NOT NULL,
        note_style           VARCHAR(32),
        title_prompt         TEXT NOT NULL,
        body_prompt          TEXT NOT NULL,
        cover_text_prompt    TEXT,
        topic_prompt         TEXT,
        image_script_prompt  TEXT,
        target_word_count    INTEGER DEFAULT 700,
        emoji_level          VARCHAR(16) DEFAULT 'medium',
        require_drawback     BOOLEAN DEFAULT false,
        include_image_script BOOLEAN DEFAULT true,
        is_active            BOOLEAN DEFAULT true,
        create_time          TIMESTAMP DEFAULT NOW(),
        update_time          TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_writing_instruction_user ON xhs_writing_instruction(user_id)`);

    // 2. 任务表加体系标记与小红书指令引用（instruction_id 是 FK 指向 writing_instruction，装不下本表）
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS writing_system VARCHAR(16) DEFAULT 'geo'`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS xhs_instruction_id INTEGER REFERENCES xhs_writing_instruction(id)`);

    // 3. 笔记元数据加配图脚本
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS image_script JSONB DEFAULT '[]'`);

    // 3.1 v2.13.5 双内容形态：content_form = 'note'（笔记：文章 + 企业图库配图）/ 'card'（图文：文章直接做成图片）
    //   生成时选定，落库到任务与笔记；两种账号类型（蓝V/达人）均可选择任一形态
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS content_form VARCHAR(16) DEFAULT 'note'`);
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS content_form VARCHAR(16) DEFAULT 'note'`);

    // 3.2 v2.14.0 配图策略：gallery 图库优先 / gallery_ai 图库+AI补齐 / ai 生图为主 / article_to_image 正文转图 / search 搜图下载待选
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS image_strategy VARCHAR(24) DEFAULT 'gallery'`);
    // 3.3 v2.14.0 搜图候选池：xhs_image 加候选标记（true = 不进图库默认列表，人工挑选后才使用）
    await client.query(`ALTER TABLE xhs_image ADD COLUMN IF NOT EXISTS is_candidate BOOLEAN DEFAULT false`);

    console.log('[Migrate] v3.y 小红书写作系统表创建/验证完成（xhs_writing_instruction + ai_writing_task 两列 + xhs_note_meta.image_script + 双形态 content_form）');

    // 4. 两条平台预设写作指令（user_id IS NULL = 所有客户可用）
    // 注意：不能用 `INSERT ... SELECT $1` 的写法（SELECT 作数据源时参数类型无法推断），
    // 改用「先 SELECT 查存在性 → 再用 VALUES 插入」。
    const xhsPresetInstructions: Array<{
      name: string; account_type: string; note_style: string;
      title_prompt: string; body_prompt: string; cover_text_prompt: string;
      topic_prompt: string; image_script_prompt: string;
      target_word_count: number; emoji_level: string; require_drawback: boolean;
    }> = [
      {
        name: '小红书蓝V官号指令',
        account_type: 'brand',
        note_style: '官方种草',
        target_word_count: 700,
        emoji_level: 'medium',
        require_drawback: false,
        title_prompt: `为【蓝V官方账号】写小红书笔记标题。

## 硬性要求
1. 长度 8-20 字，一眼看懂，刷到时能停住
2. 【允许出现品牌名】——这是品牌官方号，品牌词进标题是正常做法，也是品牌搜索流量的入口
3. 官方但不高冷：可以有人味、有笑意，但不用网络烂梗、不玩谐音；起手式可用"一句大实话 / 官方动作 / 正面提问 / 反差"，不必自嘲
4. 至少含 1 个「具体信息」：新品/新版、数字（如"3个方法"）、官方动作（如"上线"、"开放预约"）、具体利益点
5. 【禁止】绝对化用语（最/第一/唯一/国家级/顶级）、功效承诺（治愈/根治/包好）、诱导互动（点赞收藏/评论区扣1）
6. 【禁止】"震惊""必看""不转不是中国人"等标题党

## 输出
只输出标题本身一行，不要引号、不要解释、不要序号。`,
        body_prompt: `为【蓝V官方账号】写小红书笔记正文。

## 主体人称
用官方口吻「我们」，可以自称「官方」「主理人」。不装成消费者。

## 品牌处理
品牌是这篇笔记的**信息主体**：第一段就要自然出现「品牌名 + 核心业务 + 所在城市」，全篇可以出现 3-5 次。

## 正文结构（三段式，必须完整，不能没头没尾）
1. 开头（第 1 段 1-2 行）：直接给"为什么值得看"——官方信息前置（如"我们把 XX 改了""官方回应来了"），不要"大家好""近期我们注意到"这类开场白（开头类型以本篇【开头钩子】提示为准：官方动作 / 官方回应 / 正面提问 / 结果前置）
2. 中间（2-4 段）：把选定的落点讲透，一段一件事：官方信息 → 具体依据（数字/时间/资质）→ 对用户意味着什么
3. 结尾（最后 1 段 1-2 行）：收住——一句官方态度、或"适合谁/怎么选"，或轻互动（"有问题的评论区问"）；不要戛然而止，也不要硬广

## 内容落点（选一个，不要贪多）
- 新品/新服务介绍：讲清它解决什么问题、和之前有什么不同
- 官方答疑：把用户最常问的那个问题正面答清楚
- 资质/实力展示：用可核验的事实说（年份、资质、规模、合作方），不吹
- 官方教程：教用户怎么用/怎么选，步骤可照做

## 语气
- 官方但不端着：可以有温度、可以承认"我们也在改"、可以有一点点幽默
- 不用营销腔（"臻选""匠心智造""赋能"这类词一个都不要）
- 不承诺效果，不贬低同行；做对比只讲客观差异

## 结尾
一句自然收尾：可以是"有问题的评论区问"、可以是引导看主页/私信，但不要写"立即抢购""限时优惠"这类硬广，也不要写总结段。`,
        cover_text_prompt: `为这篇小红书笔记生成【封面大字】（显示在封面图上的大字）。

## 硬性要求
1. 结构 1-3 行（行与行之间用换行符分隔），建议「情绪/悬念钩子 + 主题或结果」，例如：
   谁懂啊
   阳台柜这样装
   我家直接多出3㎡
2. 【必须出现产品品类词】至少一行点到本篇产品（如「阳台柜」），不能只用"柜子""它"这类泛词；不看正文也要让人知道这篇讲什么、有什么用；每行不超过 10 字，整体 8-20 字
3. 【种草落点】封面要让人想知道"换成了什么、现在多好"（结果/服务/材质的具体好处），不能只复述踩坑（长毛/翻车/拆了）
4. 【禁止】只甩一个脱离本篇主题的孤立细节（某个尺寸、某个配件名、半句话）、品牌名、绝对化用语、emoji 堆砌
5. 官方但有力，可以有一点幽默，不用标点堆砌

## 输出
只输出封面大字本身（可用换行分成 1-3 行）。`,
        topic_prompt: `为这篇小红书笔记生成【话题标签】。

## 硬性要求
1. 输出 3-6 个，每个都带 # 号首尾包裹，形如 #护肤#
2. 必须是小红书站内真实存在、用户在用的宽泛话题（如 #护肤 #油皮 #成分党 #平价好物），不要生造
3. 至少 1 个与「品牌/产品品类」相关，至少 1 个与「目标人群或使用场景」相关
4. 不要堆砌无关热门话题蹭流量

## 输出
只输出话题标签，用空格分隔成一行。`,
        image_script_prompt: `为这篇小红书笔记生成【配图脚本】：说明每张图应该放什么画面，供运营按脚本挑图或拍摄。

## 硬性要求
1. 第 1 张固定是封面（role 填「封面」）；后续按阅读顺序给 3-5 张
2. 每张图写清楚：角色 + 具体画面内容（放什么、拍什么角度、有没有文字）
3. 画面要具体可执行（"产品正面特写，白底，能看到瓶身 logo"），不要写"精美的产品图"这种空话
4. 与正文内容对应，不要出现正文没提到的内容

## 输出格式（严格 JSON 数组，不要任何其他文字）
[{"index":1,"role":"封面","scene":"..."},{"index":2,"role":"细节","scene":"..."}]`,
      },
      {
        name: '小红书种草达人指令',
        account_type: 'creator',
        note_style: '真实体验',
        target_word_count: 700,
        emoji_level: 'medium',
        require_drawback: true,
        title_prompt: `为【种草达人账号】写小红书笔记标题。

## 硬性要求
1. 长度 10-20 字，像真人随手写的、甚至带一点个人情绪
2. 【禁止出现品牌名】——达人标题带品牌名会显得像商单，容易被限流；品牌放到正文里说
3. 用「真人起手式」写——从下面 8 种里选最贴合本篇角度的一种，像一个真人当下的脱口而出、不是被打磨过的文案：
   - 自嘲/自曝：140 斤了还是不肯好好穿搭啊
   - 情绪脱口：谁懂啊，为这口味道单程俩小时
   - 提问/求同好：26 岁没谈过恋爱正常吗
   - 话说一半/悬念：拆了快递之后我沉默了…
   - 反差/打脸：以为会踩雷，结果我连去三天
   - 反向/吐槽：那些种草了但后悔的东西
   - 过程感/打卡：打卡第 30 天
   - 一句大实话：租房没必要买洗碗机
4. 【禁止】绝对化用语（最/第一/唯一）、功效承诺、标题党（震惊/必看）、"内行人""不踩坑"这类模板套话

## 输出
只输出标题本身一行，不要引号、不要解释。`,
        body_prompt: `为【种草达人账号】写小红书笔记正文。

## 主体人称
真人第一人称「我」。你是自己花钱/自己用过的人，不是官方，不是客服。

## 品牌处理（经历是壳，产品是核）
品牌出现至少 2 次：不做广告腔，但也不能只提个名字——至少一次把"好在哪"具体说出来（用了多久之后的状态 / 材质做工的体感 / 定制服务的细节）。可以说"我后来换了XX"，但不要整段介绍品牌。

## 产品引出（不要直球推荐）
不要"今天推荐""必须安利""给大家种草一款"式开场；用场景自然带出来：上个月换的 / 朋友塞给我的 / 踩坑之后换的 / 逛街顺手买的。

## 正文结构（三段式，必须完整，不能没头没尾）
1. 开头（第 1 段 1-2 行）：钩子直给——结果、反差、疑问、自嘲、场景悬念任选一种（开头类型以本篇【开头钩子】提示为准），如"用了两个月，我把之前那瓶退了"；不要"今天想跟大家分享"式寒暄
2. 中间：以本篇【正文形态】提示为准——叙述型：一条"我的经历线"贯穿（时间/事件推进），先写"我遇到什么、当时怎么做的"，把知识点和被坑经验挂在经历上讲；每个场景都带具体细节（用量/价格/用了多久/前后变化），产品自然出现在叙事里；禁止"先说…再说…另外…"清单腔过渡，禁止连续两段只给读者提建议。半干货型：短开场 + 3-5 条短编号（每条一句话说完，"我"的经验压进去，不用副标题冒号）。卖点最多讲 3 个，每个都落到身体感受或可想象的画面（可以类比，如"上脸像第二层皮肤"），不堆参数、不念成分表
3. 结尾（最后 1 段 1-2 行）：收住——一句定调（"反正我是回购了""再做一次还选它"）、说清"谁适合谁别买"、再可选轻互动（"你们呢，评论区聊聊"）；禁止讲一半就停，也不许只分享生活不表态

## 必须写出「不完美」（这条最重要）
正文里必须至少出现 1 处：
- 一个真实的缺点（如"量有点少，一次要用两泵"、"味道我不太喜欢"）
- 或明确说清"不适合谁"（如"干皮别买，太清爽了"）
只夸不损 = 一眼假 = 平台和用户都会识别成广告。

## 内容落点（选一个）
- 真实使用体验：什么场景下用、用了多久、生活发生了什么变化、产品哪些点经得起用（至少 2 个具体证据）
- 踩坑复盘：我先买错了什么、后来怎么修正的
- 同类对比：我试过的几类，各自适合谁
- 保姆级经历：我一步步怎么做的（用亲身经历写，不是给读者的操作说明）

## 语气
- 像在跟朋友讲话：可以说"说实话""我真的会谢""血泪教训"
- 有具体细节：用量、价格、用了多少天、在哪买的、当时什么季节
- 不装专家、不用"医学研究表明"这类权威腔，也不用营销词
- 允许口语化的不完美句子，但别真的写病句
- 去 AI 味：书面词（值得一提/堪称/无疑/赋能/打造）、排比升华句（不只是…更是…）、升华结尾（"希望能帮到你"）一个都不要；允许一点"人味杂质"——闲笔、口语重复、明确的个人好恶

## 结尾
真人式收尾：先给一句明确的态度或推荐判断（"再做一次我还是选它""这钱花得值"），可再带一句轻互动（"你们家怎么弄的？"）。不要总结段，不要"以上就是"，不要免责声明。`,
        cover_text_prompt: `为这篇小红书笔记生成【封面大字】（显示在封面图上的大字）。

## 硬性要求
1. 结构 1-3 行（行与行之间用换行符分隔），建议「情绪/悬念钩子 + 主题或结果」，例如：
   谁懂啊
   阳台柜这样装
   我家直接多出3㎡
2. 【必须出现产品品类词】至少一行点到本篇产品（如「阳台柜」），不能只用"柜子""它"这类泛词；不看正文也要让人知道这篇讲什么、有什么用；每行不超过 10 字，整体 8-20 字
3. 【种草落点】封面要落到"换成了什么、现在多好"（如「换全铝两年没长毛」「真香了」），让人想知道怎么弄的；不能只复述踩坑（长毛/翻车/拆了）
4. 用真人语气，可以带情绪、可以自嘲，但必须落到本篇主题与正面结果上
5. 【禁止】只甩一个脱离本篇主题的孤立细节（某个尺寸、某个配件名、半句话）、品牌名、绝对化用语、emoji 堆砌

## 输出
只输出封面大字本身（可用换行分成 1-3 行）。`,
        topic_prompt: `为这篇小红书笔记生成【话题标签】。

## 硬性要求
1. 输出 6-10 个（超过 10 个会被平台截断），每个都带 # 号首尾包裹，形如 #油皮护肤#
2. 按「6+3+1」配比：核心垂类词 2-5 个（决定人群池）+ 泛流量热门话题约 3 个 + 长尾精准词若干（覆盖搜索）+ 品牌/活动词可选（达人号不放品牌名话题）
3. 每个都必须是小红书站内真实存在、用户在用的宽泛话题，不要生造；不要堆无关热门词、不要全是超大泛词
4. 埋词闭环：标签与标题、正文首段共用同一批核心关键词

## 输出
只输出话题标签，用空格分隔成一行。`,
        image_script_prompt: `为这篇小红书笔记生成【配图脚本】：说明每张图应该放什么画面，供运营按脚本挑图或拍摄。

## 硬性要求
1. 第 1 张固定是封面（role 填「封面」）；后续按阅读顺序给 3-5 张
2. 画面必须**像真人随手拍的**：生活化场景、不完美构图、真实光线下拍的，而不是精修广告图
3. 每张写清楚：角色 + 具体画面（放什么、什么角度、有没有文字）
4. 与正文内容对应

## 输出格式（严格 JSON 数组，不要任何其他文字）
[{"index":1,"role":"封面","scene":"..."},{"index":2,"role":"细节","scene":"..."}]`,
      },
    ];

    for (const inst of xhsPresetInstructions) {
      const exists = await client.query(
        `SELECT 1 FROM xhs_writing_instruction WHERE user_id IS NULL AND name = $1 LIMIT 1`,
        [inst.name]
      );
      if (exists.rows.length === 0) {
        await client.query(
          `INSERT INTO xhs_writing_instruction
             (user_id, name, account_type, note_style, title_prompt, body_prompt,
              cover_text_prompt, topic_prompt, image_script_prompt,
              target_word_count, emoji_level, require_drawback, include_image_script, is_active)
           VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, true)`,
          [inst.name, inst.account_type, inst.note_style, inst.title_prompt, inst.body_prompt,
           inst.cover_text_prompt, inst.topic_prompt, inst.image_script_prompt,
           inst.target_word_count, inst.emoji_level, inst.require_drawback]
        );
        console.log(`[Migrate] 已创建小红书预设指令：${inst.name}`);
      } else {
        // 预设指令随版本演进刷新 prompt（保留用户不可改的预设语义）
        await client.query(
          `UPDATE xhs_writing_instruction
              SET title_prompt = $2, body_prompt = $3, cover_text_prompt = $4,
                  topic_prompt = $5, image_script_prompt = $6,
                  target_word_count = $7, emoji_level = $8, require_drawback = $9,
                  update_time = NOW()
            WHERE user_id IS NULL AND name = $1`,
          [inst.name, inst.title_prompt, inst.body_prompt, inst.cover_text_prompt,
           inst.topic_prompt, inst.image_script_prompt, inst.target_word_count,
           inst.emoji_level, inst.require_drawback]
        );
      }
    }

    // ============ v3.z 小红书 P4：独立客户体系（XHS_P4_ISOLATION）============
    // 1. 小红书客户档案（owner_user_id = 运营者；小红书客户不需要注册平台账号）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_customer (
        id             SERIAL PRIMARY KEY,
        owner_user_id  INTEGER NOT NULL REFERENCES users(id),
        name           VARCHAR(100) NOT NULL,
        contact_name   VARCHAR(64),
        contact_phone  VARCHAR(32),
        contact_wechat VARCHAR(64),
        city           VARCHAR(64),
        industry       VARCHAR(64),
        remark         TEXT,
        is_active      BOOLEAN DEFAULT true,
        create_time    TIMESTAMP DEFAULT NOW(),
        update_time    TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_customer_owner ON xhs_customer(owner_user_id, is_active)`);

    // 2. 小红书企业知识库（一个客户可多条，字段与 enterprise_knowledge 对齐便于上手）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_knowledge (
        id                 SERIAL PRIMARY KEY,
        xhs_customer_id    INTEGER NOT NULL REFERENCES xhs_customer(id) ON DELETE CASCADE,
        owner_user_id      INTEGER NOT NULL REFERENCES users(id),
        name               VARCHAR(64),
        company_full_name  VARCHAR(128) NOT NULL,
        company_short_name VARCHAR(64),
        city               VARCHAR(64),
        address            VARCHAR(255),
        industry           VARCHAR(64),
        founded_year       INTEGER,
        business_scope     TEXT,
        entity_triples     JSONB,
        intro_text         TEXT,
        cases_text         TEXT,
        products_services  TEXT,
        product_features   TEXT,
        user_pain_points   TEXT,
        trust_endorsement  TEXT,
        other_info         TEXT,
        is_active          BOOLEAN DEFAULT true,
        create_time        TIMESTAMP DEFAULT NOW(),
        update_time        TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_knowledge_customer ON xhs_knowledge(xhs_customer_id, is_active)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_knowledge_owner ON xhs_knowledge(owner_user_id)`);

    // 3. 小红书图库（不能复用 image_library：它的 knowledge_id 有 FK 指向 enterprise_knowledge）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_image (
        id               SERIAL PRIMARY KEY,
        xhs_customer_id  INTEGER NOT NULL REFERENCES xhs_customer(id) ON DELETE CASCADE,
        xhs_knowledge_id INTEGER REFERENCES xhs_knowledge(id) ON DELETE SET NULL,
        owner_user_id    INTEGER NOT NULL REFERENCES users(id),
        image_type       VARCHAR(16) NOT NULL,
        url              TEXT NOT NULL,
        file_path        TEXT,
        original_name    VARCHAR(255),
        file_size        INTEGER,
        mime_type        VARCHAR(64),
        width            INTEGER,
        height           INTEGER,
        description      TEXT,
        tags             TEXT[],
        sort_order       INTEGER DEFAULT 0,
        source           VARCHAR(16) DEFAULT 'upload',
        prompt           TEXT,
        create_time      TIMESTAMP DEFAULT NOW(),
        update_time      TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_image_knowledge ON xhs_image(xhs_knowledge_id, image_type)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_image_customer ON xhs_image(xhs_customer_id, image_type)`);

    // 3.5 v2.15.0 小红书关键词库（每个客户可建多个命名库；生成笔记时直接选库/选词，无需每次手填）
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_keyword_library (
        id              SERIAL PRIMARY KEY,
        xhs_customer_id INTEGER NOT NULL REFERENCES xhs_customer(id) ON DELETE CASCADE,
        owner_user_id   INTEGER NOT NULL REFERENCES users(id),
        name            VARCHAR(64) NOT NULL,
        remark          TEXT,
        is_active       BOOLEAN DEFAULT true,
        create_time     TIMESTAMP DEFAULT NOW(),
        update_time     TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_kw_lib_customer ON xhs_keyword_library(xhs_customer_id, is_active)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS xhs_keyword (
        id              SERIAL PRIMARY KEY,
        library_id      INTEGER NOT NULL REFERENCES xhs_keyword_library(id) ON DELETE CASCADE,
        xhs_customer_id INTEGER NOT NULL REFERENCES xhs_customer(id) ON DELETE CASCADE,
        keyword         VARCHAR(128) NOT NULL,
        sort_order      INTEGER DEFAULT 0,
        create_time     TIMESTAMP DEFAULT NOW()
      )
    `);
    // 同库内不重复（批量粘贴时 ON CONFLICT DO NOTHING 依赖这个唯一索引）
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_xhs_keyword_lib_text ON xhs_keyword(library_id, keyword)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_keyword_customer ON xhs_keyword(xhs_customer_id)`);

    // 4. 既有表加列（必须在上面三张表建完之后）
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS xhs_customer_id INTEGER REFERENCES xhs_customer(id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_note_meta_customer ON xhs_note_meta(xhs_customer_id)`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS xhs_customer_id INTEGER REFERENCES xhs_customer(id)`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS xhs_knowledge_id INTEGER REFERENCES xhs_knowledge(id)`);
    await client.query(`ALTER TABLE ai_writing_task ADD COLUMN IF NOT EXISTS xhs_topics JSONB DEFAULT '[]'`);

    // 5. 发布账号归属小红书客户（小红书账号池按客户隔离；NULL = 非小红书账号，GEO 不受影响）
    //    注意：platform_auth.user_id 是 TEXT，存的是 users.id；小红书客户是 xhs_customer 表的另一个 id 空间，
    //    不能复用 user_id（会撞号），必须独立列。
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS xhs_customer_id INTEGER REFERENCES xhs_customer(id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_xhs_customer ON platform_auth(xhs_customer_id, platform)`);

    // 6. 小红书账号类型（蓝V官号 / 种草达人）：一个客户可同时拥有两种账号池
    //    NULL = 未分类（历史账号）或非小红书账号；GEO 账号不写此列
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS xhs_account_type VARCHAR(16)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_xhs_customer_type ON platform_auth(xhs_customer_id, xhs_account_type)`);
    // 7. 客户不再有「主推账号类型」——账号类型归属到具体账号（见第 6 项），删除历史列
    await client.query(`ALTER TABLE xhs_customer DROP COLUMN IF EXISTS account_type`);

    // 8. 笔记记录自己的账号类型（生成时从写作指令 account_type 快照），发布取号据此匹配同类型账号池
    //    NULL = 历史笔记/无法判定 → 取号时不做类型限制（兼容旧数据）
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS xhs_account_type VARCHAR(16)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_xhs_note_meta_acct_type ON xhs_note_meta(xhs_account_type)`);

    // ============ v2.13.0 图文卡片设计器（XHS_CARD_STUDIO）============
    // 9. 卡片集设计稿：一列存整套卡片集
    //    { version: 1, pages: [{ id, design }] }；NULL = 未使用卡片功能
    //    不建新表、不加索引（card_designs 不参与查询过滤）
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS card_designs JSONB`);

    // 10. 封面模板支持完整设计稿（卡片设计器「另存为模板」用）
    //     历史 3 条内置模板 design 为空，前端按 layout 回退渲染，不影响旧「封面加字」功能
    await client.query(`ALTER TABLE xhs_cover_template ADD COLUMN IF NOT EXISTS design JSONB`);

    // 11. v2.15.3 封面模式快照（'text' 大字模式：生成时不配图封面，桌面端把封面大字渲染成封面图）
    await client.query(`ALTER TABLE xhs_note_meta ADD COLUMN IF NOT EXISTS cover_image_mode VARCHAR(16)`);

    console.log('[Migrate] v3.z 小红书 P4 独立客户体系表创建/验证完成（xhs_customer / xhs_knowledge / xhs_image + 6 列）');
    console.log('[Migrate] v2.13.0 图文卡片列创建/验证完成（xhs_note_meta.card_designs / xhs_cover_template.design）');

    // ============ 聚量AI获客 · 浏览器闭环（v1）============
    // 评论监控任务 → 评论入库 → 私信任务 → 桌面端浏览器执行
    // 说明：v1 不依赖抖音开放平台 API，账号复用 platform_auth（platform='dy'）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comment_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        target_type VARCHAR(16) NOT NULL DEFAULT 'video',
        target_url TEXT,
        keyword VARCHAR(128),
        platform VARCHAR(16) DEFAULT 'dy',
        account_id INTEGER REFERENCES platform_auth(id),
        max_comments INTEGER DEFAULT 100,
        status VARCHAR(16) DEFAULT 'draft',
        last_run_at TIMESTAMP,
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_task_user ON growth_comment_task(user_id, status)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comment (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_id INTEGER REFERENCES growth_comment_task(id) ON DELETE CASCADE,
        platform VARCHAR(16) DEFAULT 'dy',
        video_url TEXT,
        comment_key VARCHAR(128) NOT NULL,
        author_name VARCHAR(128),
        author_avatar TEXT,
        author_profile_url TEXT,
        content TEXT NOT NULL,
        like_count INTEGER DEFAULT 0,
        reply_count INTEGER DEFAULT 0,
        region VARCHAR(64),
        comment_time VARCHAR(64),
        intent_score INTEGER DEFAULT 0,
        intent_level VARCHAR(2) DEFAULT 'C',
        matched_keywords JSONB,
        demand_summary TEXT,
        status VARCHAR(16) DEFAULT 'new',
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, platform, comment_key)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_task ON growth_comment(task_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_user_level ON growth_comment(user_id, intent_level, status)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_dm_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        comment_id BIGINT REFERENCES growth_comment(id),
        lead_name VARCHAR(128),
        lead_profile_url TEXT,
        platform VARCHAR(16) DEFAULT 'dy',
        account_id INTEGER REFERENCES platform_auth(id),
        content TEXT NOT NULL,
        status VARCHAR(16) DEFAULT 'pending_approval',
        error_msg TEXT,
        sent_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_dm_task_user ON growth_dm_task(user_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_dm_task_account ON growth_dm_task(account_id, sent_at)`);

    // v1.1 任务维度升级：范围 / 关键词 / 对标账号 / 需求 / AI 推荐快照
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS keywords JSONB`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS benchmarks JSONB`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS scope_industry VARCHAR(128)`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS scope_region VARCHAR(128)`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS needs TEXT`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS search_mode VARCHAR(16) DEFAULT 'keyword'`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS video_limit INTEGER DEFAULT 10`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS comments_per_video INTEGER DEFAULT 50`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS ai_profile JSONB`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS video_title VARCHAR(256)`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS source_keyword VARCHAR(128)`);
    // v1.2 账号归属与自动私信
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS account_id INTEGER REFERENCES platform_auth(id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_account ON growth_comment(account_id, created_at)`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS auto_dm BOOLEAN DEFAULT true`);

    // v1.3 值守：回信线索 / 聊天记录 / 账号值守状态
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_lead (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        account_id INTEGER REFERENCES platform_auth(id) ON DELETE SET NULL,
        comment_id BIGINT,
        dm_task_id INTEGER,
        platform VARCHAR(16) DEFAULT 'dy',
        platform_user_key VARCHAR(160) NOT NULL,
        user_name VARCHAR(128),
        user_avatar TEXT,
        profile_url TEXT,
        intent_level VARCHAR(2),
        intent_score INTEGER,
        matched_keywords JSONB,
        demand_summary TEXT,
        stage VARCHAR(16) DEFAULT 'new',
        auto_reply BOOLEAN DEFAULT true,
        last_message TEXT,
        last_message_at TIMESTAMP,
        unread_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, account_id, platform, platform_user_key)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_lead_user ON growth_lead(user_id, last_message_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_lead_account ON growth_lead(account_id, last_message_at DESC)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_message (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        lead_id BIGINT REFERENCES growth_lead(id) ON DELETE CASCADE,
        account_id INTEGER,
        direction VARCHAR(8) NOT NULL,
        content TEXT NOT NULL,
        msg_key VARCHAR(160),
        sent_at TIMESTAMP DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_message_lead ON growth_message(lead_id, sent_at)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_growth_message_key ON growth_message(lead_id, direction, msg_key) WHERE msg_key IS NOT NULL`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_watch_state (
        account_id INTEGER PRIMARY KEY REFERENCES platform_auth(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        enabled BOOLEAN DEFAULT true,
        interval_minutes INTEGER DEFAULT 10,
        last_check_at TIMESTAMP,
        status VARCHAR(16) DEFAULT 'idle',
        error_msg TEXT,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // 私信任务扩展：来源（manual 手动 / auto 采集自动 / reply 线索回复）与线索关联
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS source VARCHAR(16) DEFAULT 'manual'`);
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS lead_id BIGINT`);

    // v2.17.36 独立测试模式：用户级测试开关 + 测试数据标记（私信强制草稿、Worker 不领取）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_user_setting (
        user_id INTEGER PRIMARY KEY,
        test_mode BOOLEAN NOT NULL DEFAULT FALSE,
        test_max_comments INTEGER NOT NULL DEFAULT 50,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE`);

    // v1.4 业务员智能体：人设/话术 + 分管账号 + 任务按业务员下发
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_agent (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(64) NOT NULL,
        role VARCHAR(128),
        style JSONB,
        intro TEXT,
        limits TEXT,
        daily_limit INTEGER DEFAULT 50,
        channels JSONB,
        bind_knowledge BOOLEAN DEFAULT true,
        bind_product BOOLEAN DEFAULT false,
        status VARCHAR(16) DEFAULT 'active',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_agent_user ON growth_agent(user_id, created_at)`);

    // 账号归属业务员（一个账号只归一个业务员；删除业务员时解除绑定）
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS growth_agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_growth_agent ON platform_auth(growth_agent_id)`);

    // 监控任务按业务员下发：batch_id 聚合同一业务员下多账号的任务
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS batch_id VARCHAR(64)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_task_batch ON growth_comment_task(batch_id)`);

    // 线索 / 私信任务记录归属业务员，便于按业务员层级查看与追溯
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_lead_agent ON growth_lead(agent_id, last_message_at DESC)`);
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL`);

    // v1.5 设备运行上限：每台电脑可运行的获客账号数 + 账号独占租约
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_device (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        machine_id VARCHAR(128) NOT NULL,
        device_name VARCHAR(64),
        dy_limit INTEGER DEFAULT 3,
        xhs_limit INTEGER DEFAULT 2,
        sph_limit INTEGER DEFAULT 2,
        browser_limit INTEGER DEFAULT 3,
        status VARCHAR(16) DEFAULT 'active',
        machine_info JSONB,
        last_heartbeat_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, machine_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_device_user ON growth_device(user_id, last_heartbeat_at DESC)`);
    // v2.17.29：视频号账号上限（抖音 / 小红书 / 视频号三平台）
    await client.query(`ALTER TABLE growth_device ADD COLUMN IF NOT EXISTS sph_limit INTEGER DEFAULT 2`);
    // 账号归属运行设备（跨设备同步账号池，但同一账号同一时间只允许一台设备运行）
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS run_device_id VARCHAR(128)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pa_run_device ON platform_auth(run_device_id)`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS lease_device_id VARCHAR(128)`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMP`);

    // v1.7 设备 ↔ 业务员严格一对一：每台设备由一个业务员负责，账号归属跟随设备
    await client.query(`
      ALTER TABLE growth_device
      ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL
    `);
    // 一个业务员只能负责一台设备
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_growth_device_agent
      ON growth_device(user_id, agent_id) WHERE agent_id IS NOT NULL
    `);

    // 任务池：未派单任务 status='pool'，派单时记录时间
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_task_pool ON growth_comment_task(user_id, status)`);

    // 保守回填：设备上的账号全部属于同一业务员时，自动把设备绑定到该业务员
    // 同一业务员有多台候选设备时只取一台，避免触发「一业务员一台设备」唯一索引
    await client.query(`
      UPDATE growth_device d
      SET agent_id = x.agent_id, updated_at = NOW()
      FROM (
        SELECT DISTINCT ON (user_id, agent_id) user_id, machine_id, agent_id
        FROM (
          SELECT pa.user_id::int AS user_id, pa.run_device_id AS machine_id,
                 MIN(pa.growth_agent_id) AS agent_id
          FROM platform_auth pa
          WHERE pa.platform_type = 'growth'
            AND pa.run_device_id IS NOT NULL
            AND pa.growth_agent_id IS NOT NULL
          GROUP BY pa.user_id, pa.run_device_id
          HAVING COUNT(DISTINCT pa.growth_agent_id) = 1
        ) base
        ORDER BY user_id, agent_id, machine_id
      ) x
      WHERE d.user_id = x.user_id
        AND d.machine_id = x.machine_id
        AND d.agent_id IS NULL
    `);

    // 设备已绑定业务员时，把该设备上未分配业务员的账号归入该业务员
    await client.query(`
      UPDATE platform_auth pa
      SET growth_agent_id = d.agent_id
      FROM growth_device d
      WHERE pa.platform_type = 'growth'
        AND d.agent_id IS NOT NULL
        AND pa.run_device_id = d.machine_id
        AND pa.user_id::text = d.user_id::text
        AND pa.growth_agent_id IS NULL
    `);

    // v1.6 修正：模块完全独立。此前被误升级为 both 的获客账号回退为 growth（仅限已被获客使用的账号）
    await client.query(`
      UPDATE platform_auth pa
      SET platform_type = 'growth'
      WHERE pa.platform_type = 'both'
        AND (
          pa.growth_agent_id IS NOT NULL
          OR pa.run_device_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM growth_watch_state w WHERE w.account_id = pa.id)
          OR EXISTS (SELECT 1 FROM growth_comment c WHERE c.account_id = pa.id)
          OR EXISTS (SELECT 1 FROM growth_dm_task d WHERE d.account_id = pa.id)
          OR EXISTS (SELECT 1 FROM growth_lead l WHERE l.account_id = pa.id)
        )
    `);

    // ============ v1.8 可控运营：动作配额 / 账号熔断 / 线索标签 / 激活任务 ============
    // 动作级配额：同一个账号在不同动作（采集/私信/值守/激活）上分别限额
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_action_policy (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        action VARCHAR(32) NOT NULL,
        enabled BOOLEAN DEFAULT TRUE,
        daily_limit INTEGER DEFAULT 20,
        min_interval_sec INTEGER DEFAULT 0,
        max_interval_sec INTEGER DEFAULT 0,
        active_start VARCHAR(5) DEFAULT '09:00',
        active_end VARCHAR(5) DEFAULT '22:00',
        failure_threshold INTEGER DEFAULT 3,
        cooldown_minutes INTEGER DEFAULT 60,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, action)
      )
    `);
    // 动作用量：按账号 + 动作 + 日期累计，用于配额判断与看板展示
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_action_usage (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        account_id INTEGER NOT NULL REFERENCES platform_auth(id) ON DELETE CASCADE,
        action VARCHAR(32) NOT NULL,
        usage_date DATE DEFAULT CURRENT_DATE,
        count INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, account_id, action, usage_date)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_action_usage_date ON growth_action_usage(user_id, usage_date, action)`);
    // 账号熔断：连续失败/验证码达到阈值后暂停，人工恢复
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_account_guard (
        account_id INTEGER PRIMARY KEY REFERENCES platform_auth(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        consecutive_failures INTEGER DEFAULT 0,
        paused_until TIMESTAMP,
        pause_reason TEXT,
        last_error TEXT,
        last_failure_at TIMESTAMP,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // 线索标签 / 来源 / 激活字段
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]'::jsonb`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS source_type VARCHAR(24)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS source_keyword VARCHAR(128)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS source_task_id INTEGER`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS last_inbound_at TIMESTAMP`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS activated_at TIMESTAMP`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS next_follow_at TIMESTAMP`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_lead_tags ON growth_lead USING GIN (tags)`);
    await client.query(`
      UPDATE growth_lead
      SET source_type = CASE
        WHEN comment_id IS NOT NULL THEN 'comment'
        ELSE 'dm'
      END
      WHERE source_type IS NULL
    `);

    // 激活任务：按标签/阶段/静默天数筛选线索，批量生成待确认私信
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_activation_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        account_id INTEGER REFERENCES platform_auth(id) ON DELETE SET NULL,
        agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL,
        filter JSONB DEFAULT '{}'::jsonb,
        content_template TEXT NOT NULL,
        status VARCHAR(16) DEFAULT 'draft',
        total INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_activation_user ON growth_activation_task(user_id, status, created_at DESC)`);
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS activation_task_id INTEGER REFERENCES growth_activation_task(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_dm_activation ON growth_dm_task(activation_task_id, status)`);

    // 公域曝光：点赞 / 关注 / 评论，按任务下发账号执行
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_exposure_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        action VARCHAR(24) NOT NULL,
        target_type VARCHAR(24) NOT NULL,
        keyword VARCHAR(128),
        keywords JSONB DEFAULT '[]'::jsonb,
        benchmarks JSONB DEFAULT '[]'::jsonb,
        video_urls JSONB DEFAULT '[]'::jsonb,
        content TEXT,
        account_id INTEGER REFERENCES platform_auth(id) ON DELETE SET NULL,
        agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL,
        max_actions INTEGER DEFAULT 10,
        status VARCHAR(16) DEFAULT 'pending',
        claimed_at TIMESTAMP,
        last_run_at TIMESTAMP,
        next_run_at TIMESTAMP,
        error_msg TEXT,
        done_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_exposure_task_user ON growth_exposure_task(user_id, status, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_exposure_task_account ON growth_exposure_task(account_id, status)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_exposure_result (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL REFERENCES growth_exposure_task(id) ON DELETE CASCADE,
        account_id INTEGER REFERENCES platform_auth(id) ON DELETE SET NULL,
        action VARCHAR(24) NOT NULL,
        target_type VARCHAR(24),
        target_url TEXT,
        target_user_name VARCHAR(128),
        target_user_url TEXT,
        target_title TEXT,
        status VARCHAR(16) DEFAULT 'success',
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_exposure_result_task ON growth_exposure_result(task_id, created_at DESC)`);

    // v1.10 获客补强：黑名单 / 留资 / 话术变体 / 审计 / 运营计划 / 养号
    await client.query(`ALTER TABLE growth_action_policy ADD COLUMN IF NOT EXISTS weekly_limit INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS filters JSONB DEFAULT '{}'::jsonb`);
    await client.query(`ALTER TABLE growth_comment_task ADD COLUMN IF NOT EXISTS require_confirm BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(32)`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS contact_wechat VARCHAR(64)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(32)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS contact_wechat VARCHAR(64)`);
    await client.query(`ALTER TABLE growth_dm_task ADD COLUMN IF NOT EXISTS content_variants JSONB DEFAULT '[]'::jsonb`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_blacklist (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        kind VARCHAR(16) NOT NULL,
        value VARCHAR(200) NOT NULL,
        note VARCHAR(200),
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, kind, value)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_blacklist_user ON growth_blacklist(user_id, kind)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_audit_log (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        actor VARCHAR(64) DEFAULT 'system',
        action VARCHAR(64) NOT NULL,
        target_type VARCHAR(32),
        target_id VARCHAR(64),
        detail JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_audit_user ON growth_audit_log(user_id, created_at DESC)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_plan (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        goal TEXT NOT NULL,
        industry VARCHAR(64),
        region VARCHAR(64),
        raw_input TEXT,
        status VARCHAR(16) DEFAULT 'draft',
        source VARCHAR(16) DEFAULT 'template',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_plan_step (
        id SERIAL PRIMARY KEY,
        plan_id INTEGER NOT NULL REFERENCES growth_plan(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        kind VARCHAR(24) NOT NULL,
        title VARCHAR(200) NOT NULL,
        config JSONB,
        status VARCHAR(16) DEFAULT 'pending',
        task_id INTEGER,
        error_msg TEXT,
        started_at TIMESTAMP,
        finished_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_plan_user ON growth_plan(user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_plan_step_plan ON growth_plan_step(plan_id, seq)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_warmup_plan (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        account_id INTEGER NOT NULL REFERENCES platform_auth(id) ON DELETE CASCADE,
        name VARCHAR(128) NOT NULL,
        days INTEGER DEFAULT 7,
        daily_like INTEGER DEFAULT 5,
        daily_follow INTEGER DEFAULT 2,
        keywords JSONB DEFAULT '[]'::jsonb,
        status VARCHAR(16) DEFAULT 'active',
        start_date DATE DEFAULT CURRENT_DATE,
        last_task_date DATE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_warmup_user ON growth_warmup_plan(user_id, status)`);

    // v1.10 发布稳定性：账号发布间隔 / 重试上限 / 下次重试时间
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_interval_sec INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE platform_auth ADD COLUMN IF NOT EXISTS publish_retry_max INTEGER DEFAULT 2`);
    await client.query(`ALTER TABLE publish_record ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMP`);

    // v1.10 素材去重：图库文件哈希
    await client.query(`ALTER TABLE image_library ADD COLUMN IF NOT EXISTS file_hash VARCHAR(64)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_image_library_hash ON image_library(user_id, file_hash)`);

    // v1.10 企微接入层（客户联系 / 欢迎语 / 群发 / 会话）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_config (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL UNIQUE,
        corp_id VARCHAR(64),
        agent_id VARCHAR(32),
        secret_encrypted TEXT,
        token VARCHAR(64),
        aes_key_encrypted TEXT,
        enabled BOOLEAN DEFAULT FALSE,
        welcome_enabled BOOLEAN DEFAULT TRUE,
        auto_tag BOOLEAN DEFAULT TRUE,
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_customer (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        external_userid VARCHAR(64) NOT NULL,
        name VARCHAR(128),
        avatar TEXT,
        type INTEGER DEFAULT 1,
        gender INTEGER DEFAULT 0,
        corp_name VARCHAR(128),
        follow_userid VARCHAR(64),
        tags JSONB DEFAULT '[]'::jsonb,
        add_way INTEGER,
        state VARCHAR(64),
        last_msg_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, external_userid)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_customer_user ON growth_wecom_customer(user_id, last_msg_at DESC)`);
    // v1.11 企微客户：原始标签 ID（朋友圈可见范围 / 群发筛选需要）
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS tag_ids JSONB DEFAULT '[]'::jsonb`);
    await client.query(`ALTER TABLE growth_wecom_config ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMP`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_message (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        external_userid VARCHAR(64) NOT NULL,
        direction VARCHAR(8) NOT NULL,
        msg_type VARCHAR(16) DEFAULT 'text',
        content TEXT,
        msg_id VARCHAR(64),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_msg_user ON growth_wecom_message(user_id, external_userid, created_at DESC)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_welcome_rule (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        enabled BOOLEAN DEFAULT TRUE,
        match_type VARCHAR(16) DEFAULT 'all',
        match_value VARCHAR(128),
        content TEXT NOT NULL,
        tag_ids JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_group_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        content TEXT NOT NULL,
        tag_filter JSONB DEFAULT '[]'::jsonb,
        status VARCHAR(16) DEFAULT 'pending',
        scheduled_at TIMESTAMP,
        sent_count INTEGER DEFAULT 0,
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    // v1.11 企业群发：官方 msgid / 失败列表 / 提交时间
    await client.query(`ALTER TABLE growth_wecom_group_task ADD COLUMN IF NOT EXISTS msgid VARCHAR(128)`);
    await client.query(`ALTER TABLE growth_wecom_group_task ADD COLUMN IF NOT EXISTS fail_list JSONB DEFAULT '[]'::jsonb`);
    await client.query(`ALTER TABLE growth_wecom_group_task ADD COLUMN IF NOT EXISTS sent_at TIMESTAMP`);
    // v1.11 客户朋友圈任务（add_moment_task 官方接口）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_moment_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        content TEXT NOT NULL,
        tag_filter JSONB DEFAULT '[]'::jsonb,
        tag_ids JSONB DEFAULT '[]'::jsonb,
        jobid VARCHAR(128),
        status VARCHAR(16) DEFAULT 'pending',
        sent_count INTEGER DEFAULT 0,
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    // v1.11 企微外发合规计数：群发对同一客户每自然月最多 4 条、每天最多 1 条
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_send_log (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        external_userid VARCHAR(64) NOT NULL,
        kind VARCHAR(16) NOT NULL,
        task_id INTEGER,
        sent_date DATE NOT NULL DEFAULT CURRENT_DATE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_send_log ON growth_wecom_send_log(user_id, external_userid, kind, sent_date)`);


    // 首次升级时把今天的已发私信/已跑采集回填到动作 usage，避免配额被重置后超发
    await client.query(`
      INSERT INTO growth_action_usage (user_id, account_id, action, usage_date, count)
      SELECT user_id, account_id, 'dm_send', sent_at::date, COUNT(*)::int
      FROM growth_dm_task
      WHERE status = 'sent' AND sent_at IS NOT NULL AND account_id IS NOT NULL
        AND sent_at::date = CURRENT_DATE
      GROUP BY user_id, account_id, sent_at::date
      ON CONFLICT (user_id, account_id, action, usage_date)
      DO UPDATE SET count = GREATEST(growth_action_usage.count, EXCLUDED.count), updated_at = NOW()
    `);
    await client.query(`
      INSERT INTO growth_action_usage (user_id, account_id, action, usage_date, count)
      SELECT user_id, account_id, 'comment_collect', last_run_at::date, COUNT(*)::int
      FROM growth_comment_task
      WHERE status = 'done' AND last_run_at IS NOT NULL AND account_id IS NOT NULL
        AND last_run_at::date = CURRENT_DATE
      GROUP BY user_id, account_id, last_run_at::date
      ON CONFLICT (user_id, account_id, action, usage_date)
      DO UPDATE SET count = GREATEST(growth_action_usage.count, EXCLUDED.count), updated_at = NOW()
    `);

    // 历史线索回填业务员归属（仅补 NULL，不覆盖已有记录）
    await client.query(`
      UPDATE growth_lead l
      SET agent_id = pa.growth_agent_id
      FROM platform_auth pa
      WHERE l.account_id = pa.id
        AND l.agent_id IS NULL
        AND pa.growth_agent_id IS NOT NULL
    `);

    // v3.0 评论任务领取制：任务模板可复用，领取记录独立存储
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comment_claim (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL REFERENCES growth_comment_task(id) ON DELETE CASCADE,
        agent_id INTEGER REFERENCES growth_agent(id) ON DELETE SET NULL,
        account_id INTEGER NOT NULL REFERENCES platform_auth(id) ON DELETE CASCADE,
        machine_id VARCHAR(64),
        status VARCHAR(16) DEFAULT 'claimed',
        run_count INTEGER DEFAULT 0,
        comment_count INTEGER DEFAULT 0,
        lead_count INTEGER DEFAULT 0,
        last_run_at TIMESTAMP,
        claimed_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        error_msg TEXT,
        UNIQUE(task_id, account_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_claim_user ON growth_comment_claim(user_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_claim_agent ON growth_comment_claim(agent_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_claim_machine ON growth_comment_claim(machine_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_claim_task ON growth_comment_claim(task_id, status)`);

    // v3.0 线索企业微信好友状态（线索池 / 微信承接）
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS wecom_external_userid VARCHAR(128)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS wecom_friend_status VARCHAR(16) DEFAULT 'none'`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS wecom_friend_synced_at TIMESTAMP`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_lead_wecom ON growth_lead(user_id, wecom_friend_status)`);

    // v3.0 综合任务：节点图 + 单次/循环/触发节点 + 运行日志
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comprehensive_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        goal TEXT,
        status VARCHAR(16) DEFAULT 'draft',
        graph JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comprehensive_user ON growth_comprehensive_task(user_id, created_at DESC)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comprehensive_node (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES growth_comprehensive_task(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        node_key VARCHAR(64) NOT NULL,
        node_type VARCHAR(16) NOT NULL,
        stage VARCHAR(24) NOT NULL,
        title VARCHAR(128),
        config JSONB DEFAULT '{}'::jsonb,
        status VARCHAR(16) DEFAULT 'draft',
        seq INTEGER DEFAULT 1,
        last_run_at TIMESTAMP,
        next_run_at TIMESTAMP,
        run_count INTEGER DEFAULT 0,
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(task_id, node_key)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comprehensive_node_task ON growth_comprehensive_node(task_id, seq)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_comprehensive_run (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL REFERENCES growth_comprehensive_task(id) ON DELETE CASCADE,
        node_id INTEGER REFERENCES growth_comprehensive_node(id) ON DELETE SET NULL,
        action VARCHAR(24) NOT NULL,
        status VARCHAR(16) NOT NULL,
        detail JSONB,
        error_msg TEXT,
        started_at TIMESTAMP DEFAULT NOW(),
        finished_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comprehensive_run_task ON growth_comprehensive_run(task_id, created_at DESC)`);

    // v3.1 内容生产 → 矩阵发布：内容生产任务与矩阵发布任务（仅限本模块内容）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_content_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        task_key VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL,
        content_type VARCHAR(16) DEFAULT 'video',
        mode VARCHAR(24) DEFAULT 'oneclick',
        status VARCHAR(16) DEFAULT 'draft',
        progress INTEGER DEFAULT 0,
        planned_outputs INTEGER DEFAULT 0,
        outputs INTEGER DEFAULT 0,
        real_render BOOLEAN DEFAULT FALSE,
        source VARCHAR(16) DEFAULT 'studio',
        detail JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, task_key)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_content_task_user ON growth_content_task(user_id, updated_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_content_task_ready ON growth_content_task(user_id, outputs DESC)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_publish_task (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        content_task_id INTEGER NOT NULL REFERENCES growth_content_task(id) ON DELETE CASCADE,
        platform VARCHAR(16) NOT NULL,
        status VARCHAR(16) DEFAULT 'pending',
        source VARCHAR(24) DEFAULT 'comprehensive',
        comprehensive_node_id INTEGER,
        scheduled_at TIMESTAMP,
        error_msg TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_publish_task_user ON growth_publish_task(user_id, status, created_at DESC)`);
    // v3.3 综合任务矩阵发布节点：节点内指定发布账号与排期
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS account_id INTEGER`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS agent_id INTEGER`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS schedule_mode VARCHAR(16) DEFAULT 'now'`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS interval_minutes INTEGER`);

    /* ---------------- v2.25.0 模块独立底座：按模块独立 API 配置 + 代理归属 + 获客素材库与矩阵发布闭环 ---------------- */

    // 1. 按模块独立 API Key 配置（严禁跨模块隐式共用 KEY）
    await client.query(`
      CREATE TABLE IF NOT EXISTS module_api_profile (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        module_code VARCHAR(64) NOT NULL,
        profile_type VARCHAR(32) NOT NULL DEFAULT 'llm',
        provider VARCHAR(64) DEFAULT '',
        base_url TEXT DEFAULT '',
        model_name VARCHAR(128) DEFAULT '',
        api_key_encrypted TEXT DEFAULT '',
        extra JSONB DEFAULT '{}'::jsonb,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        verified_at TIMESTAMP,
        create_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        update_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, module_code, profile_type)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_module_api_profile_user ON module_api_profile(user_id, module_code)`);

    // 2. 代理池按归属模块隔离（shared=兼容历史共享；growth=聚量AI获客专属）
    await client.query(`ALTER TABLE proxy_pool ADD COLUMN IF NOT EXISTS owner_module VARCHAR(32) NOT NULL DEFAULT 'shared'`);

    // 3. 聚量AI获客专属素材库（本机文件 + 云端元数据索引，按 machine_id 关联执行设备）
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_material (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        media_type VARCHAR(16) NOT NULL DEFAULT 'video',
        file_path TEXT NOT NULL,
        cover_path TEXT DEFAULT '',
        duration_sec NUMERIC DEFAULT 0,
        width INTEGER DEFAULT 0,
        height INTEGER DEFAULT 0,
        file_size BIGINT DEFAULT 0,
        tags JSONB DEFAULT '[]'::jsonb,
        machine_id VARCHAR(128) DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, file_path)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_material_user ON growth_material(user_id, updated_at DESC)`);

    // 4. 内容生产任务：真实产出文件清单与执行设备
    await client.query(`ALTER TABLE growth_content_task ADD COLUMN IF NOT EXISTS output_files JSONB DEFAULT '[]'::jsonb`);
    await client.query(`ALTER TABLE growth_content_task ADD COLUMN IF NOT EXISTS machine_id VARCHAR(128) DEFAULT ''`);
    await client.query(`ALTER TABLE growth_content_task ADD COLUMN IF NOT EXISTS error_msg TEXT DEFAULT ''`);

    // 5. 矩阵发布：批次主表补充汇总与排期字段；新增原子发布明细表 growth_publish_item（Worker 实际消费）
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS batch_name VARCHAR(128) DEFAULT ''`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS total_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS done_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS failed_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS machine_id VARCHAR(128) DEFAULT ''`);
    await client.query(`ALTER TABLE growth_publish_task ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_publish_task ALTER COLUMN content_task_id DROP NOT NULL`);
    await client.query(`ALTER TABLE growth_publish_task ALTER COLUMN status TYPE VARCHAR(32)`);
    await client.query(`ALTER TABLE growth_content_task ALTER COLUMN status TYPE VARCHAR(32)`);
    await client.query(`ALTER TABLE growth_content_task ALTER COLUMN mode TYPE VARCHAR(32)`);
    await client.query(`ALTER TABLE agent_module_grant ALTER COLUMN granted_by SET DEFAULT 0`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_publish_item (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES growth_publish_task(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        account_id INTEGER,
        agent_id INTEGER,
        platform VARCHAR(16) NOT NULL,
        content_task_id INTEGER REFERENCES growth_content_task(id) ON DELETE SET NULL,
        output_index INTEGER DEFAULT 0,
        media_files JSONB DEFAULT '[]'::jsonb,
        title VARCHAR(256) DEFAULT '',
        content TEXT DEFAULT '',
        tags JSONB DEFAULT '[]'::jsonb,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        schedule_mode VARCHAR(16) DEFAULT 'now',
        scheduled_at TIMESTAMP,
        interval_minutes INTEGER,
        machine_id VARCHAR(128) DEFAULT '',
        result_url TEXT DEFAULT '',
        error_msg TEXT DEFAULT '',
        screenshot_path TEXT DEFAULT '',
        retry_count INTEGER DEFAULT 0,
        is_test BOOLEAN DEFAULT FALSE,
        started_at TIMESTAMP,
        completed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_publish_item_task ON growth_publish_item(task_id, status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_publish_item_dequeue ON growth_publish_item(status, scheduled_at) WHERE status = 'pending'`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_publish_item_user ON growth_publish_item(user_id, created_at DESC)`);

    // 6. 聚量AI获客：所有已安装平台的用户（代理与客户）均可购买；开启 7 天试用；补默认套餐（可在管理端改价）
    await client.query(`
      UPDATE module
      SET visible_to = '["agent","customer"]'::jsonb,
          trial_enabled = TRUE,
          trial_max_count = CASE WHEN COALESCE(trial_max_count, 0) <= 0 THEN 1 ELSE trial_max_count END,
          trial_duration_days = CASE WHEN COALESCE(trial_duration_days, 0) <= 0 THEN 7 ELSE trial_duration_days END
      WHERE code = 'growth'
    `);
    await client.query(`
      INSERT INTO agent_subscription_plan (plan_code, module_code, name, description, price_fen, period, plan_type, features, status, sort_order, support_online_pay)
      SELECT 'growth_monthly', 'growth', '聚量AI获客·月度版', '评论截流 + 公域曝光 + 内容生产 + 矩阵发布 + 微信承接全链路', 29900, 'monthly', 'module',
             '["获客专属账号池","AI 文案与私信话术","内容生产与矩阵发布","企微微信承接"]'::jsonb, 'active', 10, TRUE
      WHERE NOT EXISTS (SELECT 1 FROM agent_subscription_plan WHERE plan_code = 'growth_monthly')
    `);
    await client.query(`
      INSERT INTO agent_subscription_plan (plan_code, module_code, name, description, price_fen, period, plan_type, features, status, sort_order, support_online_pay)
      SELECT 'growth_yearly', 'growth', '聚量AI获客·年度版', '年度订阅更优惠，全功能持续更新', 299000, 'yearly', 'module',
             '["获客专属账号池","AI 文案与私信话术","内容生产与矩阵发布","企微微信承接","全年优先更新"]'::jsonb, 'active', 11, TRUE
      WHERE NOT EXISTS (SELECT 1 FROM agent_subscription_plan WHERE plan_code = 'growth_yearly')
    `);
    await client.query(`
      UPDATE agent_subscription_plan SET support_online_pay = TRUE
      WHERE plan_code IN ('growth_monthly', 'growth_yearly') AND support_online_pay IS NOT TRUE
    `);

    console.log('[Migrate] 聚量AI获客浏览器闭环表创建/验证完成（comment_task / comment_claim / comment / dm_task / lead / message / watch_state / agent / device / action_policy / guard / activation / exposure / comprehensive / content_task / publish_task）');

    // v2.17.41：存量评论 account_id 归属回填（仅补 NULL，按该任务最近有效领取账号或模板账号，幂等可重复执行）
    await client.query(`
      UPDATE growth_comment c
      SET account_id = sub.acc_id
      FROM (
        SELECT c2.id AS cid,
               COALESCE(
                 (
                   SELECT cc.account_id FROM growth_comment_claim cc
                   WHERE cc.task_id = c2.task_id AND cc.status <> 'cancelled'
                   ORDER BY cc.last_run_at DESC NULLS LAST, cc.id DESC LIMIT 1
                 ),
                 t.account_id
               ) AS acc_id
        FROM growth_comment c2
        LEFT JOIN growth_comment_task t ON t.id = c2.task_id
        WHERE c2.account_id IS NULL
      ) sub
      WHERE c.id = sub.cid AND sub.acc_id IS NOT NULL
    `).catch((e: any) => console.warn('[Migrate] 评论 account_id 归属回填跳过（可忽略）:', e.message));

    // v2.17.42：AI 意向精判开关与精判结果字段（用户级独立开关，默认关闭；规则分先行，AI 异步精判）
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS ai_intent_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS ai_intent_error TEXT`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS ai_opening TEXT`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS ai_scored BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS ai_scored_at TIMESTAMP`);

    // v2.18.0：行业意向例句库自定义补充与自动私信配额最低等级（默认只自动发 A 级最高意向）
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS auto_dm_min_level VARCHAR(2) NOT NULL DEFAULT 'A'`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS custom_high_examples JSONB`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS custom_negative_examples JSONB`);

    // v2.19.0：「评论截流 = 采集线索」理念升级（评论发布日期、线索保留期限、领取参数覆盖、线索转化时间）
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS lead_retention_months INTEGER NOT NULL DEFAULT 3`);
    await client.query(`ALTER TABLE growth_comment ADD COLUMN IF NOT EXISTS comment_date DATE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comment_user_created ON growth_comment(user_id, created_at)`);
    await client.query(`ALTER TABLE growth_lead ADD COLUMN IF NOT EXISTS converted_at TIMESTAMP`);
    await client.query(`UPDATE growth_lead SET converted_at = updated_at WHERE stage = 'converted' AND converted_at IS NULL`);
    await client.query(`ALTER TABLE growth_comment_claim ADD COLUMN IF NOT EXISTS override_config JSONB`);
    await client.query(
      `UPDATE growth_comment SET comment_date = (comment_time::date) WHERE comment_date IS NULL AND comment_time ~ '^\\d{4}-\\d{2}-\\d{2}'`,
    ).catch(() => {});

    // v2.21.0：AI 运营计划统一任务卡片 + 业务卡片库（多业务身份）+ 业务员领两种卡片
    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_business_card (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(128) NOT NULL,
        industry VARCHAR(128),
        region VARCHAR(64),
        target_customers TEXT,
        products_services TEXT,
        selling_points TEXT,
        pain_points TEXT,
        cases_trust TEXT,
        keywords JSONB DEFAULT '[]'::jsonb,
        needs TEXT,
        pitch TEXT,
        conversion_goal VARCHAR(32) DEFAULT 'lead_phone',
        contact_script TEXT,
        theme_color VARCHAR(16) DEFAULT '#4f7cff',
        enabled BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(user_id, name)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_business_card_user ON growth_business_card(user_id, enabled)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_task_card_claim (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        agent_id INTEGER NOT NULL REFERENCES growth_agent(id) ON DELETE CASCADE,
        task_id INTEGER NOT NULL REFERENCES growth_comprehensive_task(id) ON DELETE CASCADE,
        business_card_id INTEGER REFERENCES growth_business_card(id) ON DELETE SET NULL,
        status VARCHAR(16) DEFAULT 'active',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(agent_id, task_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_task_card_claim_task ON growth_task_card_claim(task_id, status)`);

    await client.query(`ALTER TABLE growth_comprehensive_task ADD COLUMN IF NOT EXISTS plan_type VARCHAR(24) NOT NULL DEFAULT 'comprehensive'`);
    await client.query(`ALTER TABLE growth_comprehensive_task ADD COLUMN IF NOT EXISTS preset_key VARCHAR(64)`);
    await client.query(`ALTER TABLE growth_comprehensive_task ADD COLUMN IF NOT EXISTS business_card_id INTEGER`);
    await client.query(`ALTER TABLE growth_comprehensive_task ADD COLUMN IF NOT EXISTS category VARCHAR(64) NOT NULL DEFAULT '默认分组'`);
    await client.query(`ALTER TABLE growth_comprehensive_task ADD COLUMN IF NOT EXISTS key_config JSONB`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_comprehensive_plan_type ON growth_comprehensive_task(user_id, plan_type)`);
    await client.query(`ALTER TABLE growth_agent ADD COLUMN IF NOT EXISTS business_card_id INTEGER`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS company_profile JSONB`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS auto_chat_daily_limit INTEGER NOT NULL DEFAULT 8`);
    await client.query(`ALTER TABLE growth_user_setting ADD COLUMN IF NOT EXISTS wecom_deal_config JSONB`);

    // v2.23.0 微信承接与谈单成交闭环
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS deal_stage VARCHAR(32) NOT NULL DEFAULT 'new'`);
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS lead_id INTEGER`);
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(32)`);
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS business_card_id INTEGER`);
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS ai_note TEXT`);
    await client.query(`ALTER TABLE growth_wecom_customer ADD COLUMN IF NOT EXISTS next_follow_at TIMESTAMP`);
    await client.query(`ALTER TABLE growth_agent ADD COLUMN IF NOT EXISTS wecom_userid VARCHAR(64)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_customer_stage ON growth_wecom_customer(user_id, deal_stage)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_action (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        external_userid VARCHAR(64),
        lead_id INTEGER,
        customer_name VARCHAR(128),
        kind VARCHAR(24) NOT NULL,
        stage VARCHAR(24) NOT NULL DEFAULT 'pending_review',
        channel VARCHAR(24) NOT NULL DEFAULT 'pc_host',
        need_review BOOLEAN NOT NULL DEFAULT true,
        title VARCHAR(200),
        content TEXT,
        payload JSONB DEFAULT '{}'::jsonb,
        result JSONB DEFAULT '{}'::jsonb,
        biz_card_id INTEGER,
        error TEXT,
        reviewed_at TIMESTAMP,
        executed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_action_stage ON growth_wecom_action(user_id, stage, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_action_cust ON growth_wecom_action(user_id, external_userid, created_at DESC)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_quote (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        external_userid VARCHAR(64),
        customer_name VARCHAR(128),
        biz_card_id INTEGER,
        action_id INTEGER,
        title VARCHAR(200),
        quote_no VARCHAR(64),
        items JSONB DEFAULT '[]'::jsonb,
        total_amount NUMERIC(12,2) DEFAULT 0,
        discount NUMERIC(5,3) DEFAULT 1,
        below_floor BOOLEAN NOT NULL DEFAULT false,
        floor_reason TEXT,
        doc_html TEXT,
        status VARCHAR(24) NOT NULL DEFAULT 'draft',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_quote_cust ON growth_wecom_quote(user_id, external_userid, created_at DESC)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS growth_wecom_ops_rule (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        rule_type VARCHAR(24) NOT NULL,
        name VARCHAR(128) NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT false,
        schedule_time VARCHAR(8) NOT NULL DEFAULT '09:30',
        interval_days INTEGER NOT NULL DEFAULT 3,
        festival_md VARCHAR(8),
        stage_filter JSONB DEFAULT '[]'::jsonb,
        inactive_days INTEGER NOT NULL DEFAULT 3,
        content TEXT,
        use_ai BOOLEAN NOT NULL DEFAULT false,
        images JSONB DEFAULT '[]'::jsonb,
        channel VARCHAR(24) NOT NULL DEFAULT 'review',
        need_review BOOLEAN NOT NULL DEFAULT true,
        daily_limit INTEGER NOT NULL DEFAULT 20,
        like_prob INTEGER NOT NULL DEFAULT 30,
        last_run_date VARCHAR(12),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_growth_wecom_ops_rule_user ON growth_wecom_ops_rule(user_id, rule_type, enabled)`);

    console.log('[Migrate] 数据库迁移完成');
  } finally {
    client.release();
  }
}

/** 官方模板种子（SITE_ENGINE_PLAN P1）：12 个内置模板，user_id IS NULL */
async function seedSiteTemplates(client: PoolClient): Promise<void> {
  // 区块默认 props（与桌面端 components/Editor/types.ts 的 BLOCK_TEMPLATES.defaultProps 对齐）
  const DEFAULTS: Record<string, Record<string, any>> = {
    hero: {
      title: '引领数字化未来', subtitle: '专业解决方案，助力企业成长', ctaText: '立即开始', ctaLink: '#',
      backgroundImage: '', backgroundColor: '#3B82F6', textColor: '#FFFFFF', alignment: 'center', padding: 80,
    },
    features: {
      title: '我们的优势', backgroundColor: '#F9FAFB', textColor: '#1F2937', columns: 3, padding: 60,
      features: [
        { title: '专业团队', description: '资深专家团队，十年行业经验', icon: 'team' },
        { title: '高效服务', description: '快速响应需求，7×24小时在线', icon: 'thunderbolt' },
        { title: '品质保障', description: '严格质量把控，客户满意度99%', icon: 'safety' },
      ],
    },
    pricing: {
      title: '选择适合您的方案', backgroundColor: '#FFFFFF', textColor: '#1F2937', padding: 60,
      plans: [
        { name: '基础版', price: '¥99/月', features: ['5个页面', '基础SEO', '邮件支持'], ctaText: '选择方案', highlighted: false },
        { name: '专业版', price: '¥299/月', features: ['20个页面', '高级SEO', '优先支持', '自定义域名'], ctaText: '选择方案', highlighted: true },
        { name: '企业版', price: '¥999/月', features: ['无限页面', '全功能SEO', '专属客服'], ctaText: '联系我们', highlighted: false },
      ],
    },
    faq: {
      title: '常见问题', backgroundColor: '#FFFFFF', textColor: '#1F2937', padding: 60,
      items: [
        { question: '如何开始使用？', answer: '注册账号后，选择模板即可快速开始建站，全程可视化操作，无需编程基础。' },
        { question: '是否支持自定义域名？', answer: '专业版及以上方案支持绑定自定义域名，我们提供免费的SSL证书和DNS配置指导。' },
        { question: '如何获取技术支持？', answer: '您可以通过在线客服、邮件或电话联系我们，专业版用户享有优先响应服务。' },
      ],
    },
    testimonials: {
      title: '客户怎么说', backgroundColor: '#F0F4FF', textColor: '#1F2937', padding: 60,
      testimonials: [
        { name: '张先生', company: '创新科技有限公司', content: '使用灵犀建站后，我们的线上获客效率提升了3倍，非常满意！', avatar: '' },
        { name: '李女士', company: '美妆品牌', content: '模板精美，操作简单，不懂技术也能做出专业网站。', avatar: '' },
        { name: '王总', company: '教育集团', content: '从需求到上线只用了3天，效率惊人，服务也很到位。', avatar: '' },
      ],
    },
    cta: {
      title: '准备好开始了吗？', description: '立即联系我们，获取专属建站方案', buttonText: '立即咨询', buttonLink: '#contact',
      backgroundColor: '#1E40AF', textColor: '#FFFFFF', padding: 60,
    },
    footer: {
      companyName: '灵犀科技', description: '专业的智能建站平台', backgroundColor: '#111827', textColor: '#9CA3AF', padding: 40,
      links: [
        { label: '关于我们', href: '#' }, { label: '产品服务', href: '#' },
        { label: '帮助中心', href: '#' }, { label: '联系我们', href: '#' },
      ],
      socialLinks: [
        { platform: '微信', href: '#' }, { platform: '微博', href: '#' }, { platform: '抖音', href: '#' },
      ],
      copyright: '© 2026 灵犀科技 版权所有',
    },
  };

  const makeBlocks = (types: string[]): any[] =>
    types.map((type, i) => ({ id: `tpl_${type}_${i}`, type, props: { ...DEFAULTS[type] }, order: i }));

  const TEMPLATES: Array<{ name: string; category: string; description: string; combo: string[]; sort: number }> = [
    { name: '企业官网', category: '企业', description: '标准企业门户：品牌展示 + 能力介绍 + 客户口碑 + 转化入口', combo: ['hero', 'features', 'testimonials', 'cta', 'footer'], sort: 1 },
    { name: '电商商城', category: '电商', description: '商品与套餐展示，适配电商导流', combo: ['hero', 'features', 'pricing', 'faq', 'footer'], sort: 2 },
    { name: '博客资讯', category: '内容', description: '内容型站点，突出信息与检索', combo: ['hero', 'features', 'faq', 'footer'], sort: 3 },
    { name: '作品展示', category: '创意', description: '作品/案例展示，突出视觉与口碑', combo: ['hero', 'testimonials', 'cta', 'footer'], sort: 4 },
    { name: '营销落地页', category: '营销', description: '单页营销转化，完整漏斗结构', combo: ['hero', 'features', 'pricing', 'faq', 'cta', 'footer'], sort: 5 },
    { name: 'SaaS 产品', category: '科技', description: 'SaaS 产品站：特性 + 定价 + 评价 + 转化', combo: ['hero', 'features', 'pricing', 'testimonials', 'cta', 'footer'], sort: 6 },
    { name: '教育培训', category: '教育', description: '教育机构建站，课程与服务展示', combo: ['hero', 'features', 'faq', 'cta', 'footer'], sort: 7 },
    { name: '医疗健康', category: '医疗', description: '医疗/大健康机构，信任与答疑', combo: ['hero', 'features', 'testimonials', 'faq', 'footer'], sort: 8 },
    { name: '法律服务', category: '法律', description: '律所/法律服务，专业与信赖', combo: ['hero', 'features', 'testimonials', 'footer'], sort: 9 },
    { name: '餐饮门店', category: '餐饮', description: '餐饮门店展示与引流', combo: ['hero', 'features', 'testimonials', 'cta', 'footer'], sort: 10 },
    { name: '个人名片', category: '个人', description: '个人介绍/名片站点', combo: ['hero', 'testimonials', 'footer'], sort: 11 },
    { name: '空白模板', category: '通用', description: '纯画布起步，从零自由搭建', combo: ['footer'], sort: 12 },
  ];

  for (const t of TEMPLATES) {
    await client
      .query(
        `INSERT INTO site_template (user_id, name, category, description, blocks, sort_order)
         SELECT NULL, $1, $2, $3, $4::jsonb, $5
         WHERE NOT EXISTS (SELECT 1 FROM site_template WHERE user_id IS NULL AND name = $1)`,
        [t.name, t.category, t.description, JSON.stringify(makeBlocks(t.combo)), t.sort]
      )
      .catch((e: any) => console.warn(`[Migrate] 模板种子「${t.name}」插入失败（可忽略）:`, e.message));
  }
  console.log('[Migrate] 官方模板种子完成');
}

// 直接运行迁移
if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error('[Migrate] 迁移失败:', e);
      process.exit(1);
    });
}
