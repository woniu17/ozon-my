# Ozon 卖家后台域名切换 lotmi.cn — 适配说明

> 2026-12，Ozon 卖家后台访问域名切换为 **https://seller.lotmi.cn/**。
> 旧域 `seller.ozonru.cn`、`seller.ozon.ru` 继续兼容，但登录态（`sc_company_id` 等 cookie）
> 按站点隔离，多域之间不共享。
> 买家域 `www.ozon.ru` 不受影响。
> 2026-12 实测旧中国区 API 域 `api-seller.ozonru.cn` 已 TCP 连接超时，
> 卖家开放 API 同步切到新域 `api-seller.lotmi.cn`（旧域 `api-seller.ozon.ru` 仍可用）。

## 一、项目适配策略

统一采用 **多域兼容**：新域 `seller.lotmi.cn` 作为默认首选，代码在需要时按域取 cookie /
按当前标签页 origin 发请求，旧域 tab 仍可正常工作。

## 二、改动清单

### 1. qx-ozon 扩展

| 文件 | 改动 |
|---|---|
| `manifest.json` | host_permissions 与 content_scripts matches 增加 `https://seller.lotmi.cn/*`；版本 0.13.31.2 |
| `background/service-worker.js` | 新增 `SELLER_ORIGINS`（lotmi → ozonru → ozon）、`querySellerTabs()`、`findSellerCompany()`、`collectSellerCookies()`；默认 `OZON_SELLER_ORIGIN` 改为 lotmi；所有 seller tab 查询 / cookie 读取改为多域合并 |
| `collect/background/collect-tab.js` | `ensureSellerTab` 多域查询；门户请求按目标 tab 的 origin 同源发送；跨域快路仅在该 origin 有登录态时启用 |
| `content/ozon-seller-bridge.js` | bridge fetch 改为 `location.origin`，注入在哪个卖家域就用哪个域 |
| `content/shared-utils.js` | 默认卖家后台地址改为 lotmi |
| `batch-upload/index.js` | 卖家 tab 检测改为多域 |
| `collect/agent/collect-actions.js` | `ozon.seller_collect` 能力位改为按 cookie 名跨域检测 |

### 2. miaoshou-helper 扩展

- `manifest.json`：`ozon-seller-nick.js` content_scripts matches 增加 `https://seller.lotmi.cn/*`；版本 1.5.2。
- JS 逻辑无需改：昵称徽章用 `document.cookie`，cookie 名不变。

### 3. qxqx 采集脚本

| 文件 | 改动 |
|---|---|
| `deep-collect.js` | `OZON_SELLER_BASE_URL` 默认 `https://seller.lotmi.cn` |
| `maintain-profile.js` | 默认主域 lotmi；`SELLER_DOMAINS` 同时维护 lotmi / ozonru.cn / ozon.ru |
| `load-extension.js` | 默认打开 lotmi |
| `loop-collect.mjs` | 登录态缺失提示文案同步 |
| `.env.example` | 示例默认改为 lotmi |

> 注意：`.ozon-profile` 中的登录态按域隔离，切换到 lotmi 后需重新人工扫码登录一次；
> `node maintain-profile.js` 会依次打开三个卖家域供登录。

### 4. erp-backend-lite

- `src/services/order-image-cache.js`：图片域名白名单追加 `lotmi.cn`（卖家域图片/CDN 兜底）。
- `src/config/index.js` / `.env.example` / `.env`：`OZON_OPI_BASE_URL` 默认改为
  `https://api-seller.lotmi.cn`（旧 `api-seller.ozonru.cn` 已连接超时）。
- `scripts/check-upload-quota.mjs`：默认 API 域同步改为 lotmi。

### 5. android-erp

- `app/build.gradle`：`OZON_SELLER_BASE_URL` 默认改为 `https://seller.lotmi.cn`；
  版本 6.61（versionCode 203）。
- 仅影响「订单详情 → 打开卖家后台查单」链接；App 其他接口仍走后端。

### 6. 不需要改动

- `www.ozon.ru` 买家域（浅采、价格监控、商品/店铺页）保持原样。
- qx-ozon 扩展的 OPI 直连仍使用 `api-seller.ozon.ru`（可用，不受影响）。

### 7. ozon-tasks（Go）

- 默认 `DefaultAPIBaseURL` 仍指向旧的 `api-seller.ozonru.cn`，需要重新编译；
  运行中的服务可先通过 `OZON_API_BASE_URL=https://api-seller.lotmi.cn` 环境变量覆盖。

## 三、回归验证

1. qx-ozon：登录 `seller.lotmi.cn` 后，/search、bundle、marketStats 正常；旧 ozonru.cn tab 仍可用。
2. miaoshou-helper：lotmi 后台店铺切换器出现昵称徽章。
3. qxqx：`.ozon-profile` 登录 lotmi 后深采不再 AUTH_REQUIRED；浅采不受影响。
4. 安卓：订单详情「卖家后台查单」跳转 lotmi 正常。
5. ERP 图片缓存：卖家域图片可正常下载/缓存。

## 四、回滚

- qx-ozon / qxqx 默认域均可通过常量或 `OZON_SELLER_BASE_URL` 回退；
- 旧域代码路径全部保留，无需回滚代码即可继续使用旧域登录态。
