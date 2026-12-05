// 配置加载:环境变量 + JSON 静态配置
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import os from 'node:os';

dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = __dirname;

function loadJson(name) {
  try {
    return JSON.parse(readFileSync(join(CONFIG_DIR, name), 'utf-8'));
  } catch (e) {
    console.warn(`[config] ${name} 加载失败,使用默认空配置:`, e.message);
    return {};
  }
}

// 热加载配置文件(每次请求读最新,便于运行时修改 stores.json 后立即生效)
function loadStores() {
  return loadJson('stores.json');
}

const membershipConfig = loadJson('membership.json');
const featureFlagsConfig = loadJson('feature-flags.json');

const config = {
  port: Number(process.env.PORT) || 3001,
  jwtSecret: process.env.JWT_SECRET || 'default-insecure-secret-change-me',
  userPhone: process.env.USER_PHONE || '13800138000',
  userPassword: process.env.USER_PASSWORD || '', // bcrypt hash
  // 2026-12:旧中国区 API 域 api-seller.ozonru.cn 已连接超时,默认切新域 api-seller.lotmi.cn
  ozonOpiBaseUrl: process.env.OZON_OPI_BASE_URL || 'https://api-seller.lotmi.cn',
  // 服务身份(webhook PING 响应/飞书通知署名用,2026-09-17 随 ozon-webhook 并入)
  appName: process.env.APP_NAME || 'ozon-erp',
  // 机器名(飞书/安卓通知后缀,2026-10-16 多机部署区分来源;可用 MACHINE_NAME 覆盖默认主机名)
  machineName: process.env.MACHINE_NAME || os.hostname(),
  appVersion: process.env.APP_VERSION || '2.0.0',
  logLevel: process.env.LOG_LEVEL || 'info',
  jwtExpiresIn: '7d',
  // 滑动续期:剩余有效期小于总有效期的 50% 时重签
  refreshThresholdRatio: 0.5,
  // 商品数据缓存 TTL(ms)
  productDataCacheTtlMs: 60 * 60 * 1000,
  // 静态配置
  membership: membershipConfig,
  featureFlags: featureFlagsConfig,
  loadStores,
  imageHostBaseUrl: process.env.IMAGE_HOST_BASE_URL || '',
  // 图片处理代理(2026-07):local=本地处理,remote=转发远程 ERP
  imageHostMode: process.env.IMAGE_HOST_MODE || 'local',
  remoteImageHostUrl: (process.env.REMOTE_IMAGE_HOST_URL || '').replace(/\/$/, ''),
  remoteImageHostToken: process.env.REMOTE_IMAGE_HOST_TOKEN || '',
  // 服务间 API Key(2026-08):无头采集脚本(deep-collect.js)等服务调用方
  // 经 x-api-key 头鉴权(非 JWT,永久有效);未配置时不启用该通道
  serviceApiKey: process.env.SERVICE_API_KEY || '',
  // RUB→CNY 汇率兜底(2026-09,应计利润换算);app_config.rub_cny_rate 优先
  rubCnyRateFallback: Number(process.env.RUB_CNY_RATE) || 0,
  // 平台订单获取(2026-09,采购弹框三平台订单迁后端):cloakbrowser 生命周期配置
  // 多账号(2026-09-13):账号别名→profile 目录映射 + 平台→账号列表(第一个为主账号)
  // profile 与 scripts/persistent.js(手动登录)共用,经 Chromium 单实例互斥
  platformProfiles: (() => {
    const m = { linqx: process.env.PLATFORM_PROFILE_LINQX || process.env.PLATFORM_PROFILE_DIR || join(__dirname, '../../cloakbrowser/linqx-profile') };
    if (process.env.PLATFORM_PROFILE_CHENLIN) m.chenlin = process.env.PLATFORM_PROFILE_CHENLIN;
    return m;
  })(),
  platformAccounts: (() => {
    const parse = (v, fallback) => String(v || fallback).split(',').map((s) => s.trim()).filter(Boolean);
    return {
      pdd: parse(process.env.PLATFORM_ACCOUNTS_PDD, 'linqx'),
      ali1688: parse(process.env.PLATFORM_ACCOUNTS_ALI1688, process.env.PLATFORM_PROFILE_CHENLIN ? 'linqx,chenlin' : 'linqx'),
      taobao: parse(process.env.PLATFORM_ACCOUNTS_TAOBAO, 'linqx'),
      xianyu: parse(process.env.PLATFORM_ACCOUNTS_XIANYU, 'linqx'),
    };
  })(),
  platformBrowserHeadless: process.env.PLATFORM_BROWSER_HEADLESS !== '0',
  platformBrowserIdleMs: Number(process.env.PLATFORM_BROWSER_IDLE_MS) || 10 * 60 * 1000,
  platformOrderTimeoutMs: Number(process.env.PLATFORM_ORDER_TIMEOUT_MS) || 60 * 1000,
  // 价格管理页跟卖列表按需采集(2026-10-26):复用 linqx-profile 的 Ozon 访问 cookie
  // (与 platform-orders 共用 profile,采集时若被占用会返回 profile_locked)
  ozonFollowSellProfileDir: process.env.OZON_FOLLOW_SELL_PROFILE_DIR || join(__dirname, '../../cloakbrowser/linqx-profile'),
  // 1688 官方开放平台 API(2026-09-13,替换 cloakbrowser mtop 链路)
  // 已配 token 的账号走官方 API(无风控),未配的回落浏览器 mtop 适配器;
  // token 来自 OAuth 授权,过期(401)需重新授权更新 .env 后重启
  ali1688OpenApi: {
    appKey: process.env.ALI1688_APP_KEY || '',
    appSecret: process.env.ALI1688_APP_SECRET || '',
    // 账号名 = env 变量后缀小写:ALI1688_TOKEN_LINQX → tokens.linqx
    tokens: Object.fromEntries(
      Object.entries(process.env)
        .filter(([k]) => k.startsWith('ALI1688_TOKEN_') && k.length > 'ALI1688_TOKEN_'.length)
        .map(([k, v]) => [k.slice('ALI1688_TOKEN_'.length).toLowerCase(), v])
    ),
  },
  // Ozon Webhook 推送(2026-09-17 自 ozon-webhook 服务并入)
  // env 变量名沿用原 ozon-webhook 约定,服务器 .env 平移即可
  webhook: {
    ipWhitelistEnabled: String(process.env.IP_WHITELIST_ENABLED ?? 'true') === 'true',
    // Ozon 官方推送源 3 段 CIDR
    ozonPushCidrs: ['195.34.21.0/24', '185.73.192.0/22', '91.223.93.0/24'],
    // 与 ozon-webhook-proxy 的共享密钥(2026-10-01 第二阶段)
    // 设置后 POST /webhook/ozon 只认 X-Webhook-Proxy 头,不再看源 IP:
    // CIDR 判定基于 X-Forwarded-For,任何能连到本服务的人都能伪造它冒充 Ozon 网段。
    // 留空=维持只按 CIDR 的老行为(Ozon 回调 URL 还没切到代理时必须留空)
    proxyToken: process.env.PROXY_TOKEN || '',
    // 事件消费 poller 节奏
    poller: {
      intervalMs: Number(process.env.POLLER_INTERVAL_MS) || 2000,
      concurrency: Number(process.env.POLLER_CONCURRENCY) || 1,
      maxRetry: Number(process.env.POLLER_MAX_RETRY) || 5,
      // processing 卡死回收窗口(2026-10-01):进程在 handler 中途崩溃时,
      // 事件会永久停在 processing(poller 只捞 pending),超过这个窗口就放回 pending
      staleReclaimMs: Number(process.env.POLLER_STALE_RECLAIM_MS) || 10 * 60 * 1000,
    },
  },
  // 飞书通知(决策⑤:本地不配 URL=不通知;服务器实例配置后启用)
  feishu: {
    webhookUrlDefault: process.env.FEISHU_WEBHOOK_URL_DEFAULT || '',
    webhookUrlCancel: process.env.FEISHU_WEBHOOK_URL_CANCEL || '',
    webhookUrlNew: process.env.FEISHU_WEBHOOK_URL_NEW || '',
    webhookUrlPickup: process.env.FEISHU_WEBHOOK_URL_PICKUP || '',
    // 状态变更分机器人(2026-09-18):签收/待取件/入库,未配 URL 回退 default 机器人
    webhookUrlReceived: process.env.FEISHU_WEBHOOK_URL_RECEIVED || '',
    webhookUrlPickupPoint: process.env.FEISHU_WEBHOOK_URL_PICKUP_POINT || '',
    webhookUrlStocking: process.env.FEISHU_WEBHOOK_URL_STOCKING || '',
  },
};

export default config;
