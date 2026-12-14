// 价格管理(2026-09):商品维度定价基准,docs/价格管理-概要设计.md
import { request } from './request.js';

// 手动同步 Ozon 价格(v5 prices + v3 反查 sku)
export function syncPrices(storeId) {
  return request('/admin/api/price-manage/prices/sync', { method: 'POST', body: { storeId } });
}

// 缓存内店铺分布(页面店铺 tab)
export function getPriceStores() {
  return request('/admin/api/price-manage/stores');
}

// 商品列表(筛选/排序/分页)
export function getPriceList(params) {
  return request('/admin/api/price-manage/list' + buildQueryStr(params));
}

// 顶部统计条(params: { vat: 1 })
export function getPriceSummary(params) {
  return request('/admin/api/price-manage/summary' + buildQueryStr(params));
}

// 维护采购价/重量
export function setSkuCustoms(sku, body) {
  return request(`/admin/api/price-manage/sku/${encodeURIComponent(sku)}`, { method: 'PUT', body });
}

// SKU 历史订单(展开行)
export function getSkuOrders(sku, limit = 20) {
  return request(`/admin/api/price-manage/sku/${encodeURIComponent(sku)}/orders?limit=${limit}`);
}

// 跟卖列表信息(价格管理展开行):最新快照 + 近 days 天历史
export function getSkuPriceWatch(sku, days = 30) {
  return request(`/admin/api/price-manage/price-watch/${encodeURIComponent(sku)}?days=${days}`);
}

// 按需采集单个 SKU 的跟卖列表 → 入队异步处理(后台 worker 串行采集,轮询 tasks 查看进度)
export function enqueueSkuPriceWatch(sku) {
  return request('/admin/api/price-manage/price-watch/fetch', { method: 'POST', body: { sku } });
}

// 采集队列任务状态(pending/running/ok/failed + 失败原因)
export function getSkuPriceWatchTasks() {
  return request('/admin/api/price-manage/price-watch/tasks');
}

// 单品改价(body: { sku, newPrice, targetRate? })
export function updatePrice(body) {
  return request('/admin/api/price-manage/price-update', { method: 'POST', body });
}

// 批量 SKU 定价信息(订单处理页采购弹窗:利润预估 + 一键调价)
// skus: number[]/string[] → [{ sku, inCache, price, oldPrice, minPrice, storeId, hasProductId, weightG, customPurchasePrice }]
export function getSkusInfo(skus) {
  return request('/admin/api/price-manage/skus-info' + buildQueryStr({ skus: skus.join(',') }));
}

// 统一价格/利润预览(唯一公式源:后端 pricing-preview → profit-estimator)
// body: { items:[{sku?,amountCny?,purchaseCny?,qty?,weightG?,targetRate?,listingPrice?}],
//         deliveryMethodName?, tplIntegrationType? }
export function previewPricing(body) {
  return request('/admin/api/price-manage/preview', { method: 'POST', body });
}

// 筛选批量改价(dryRun=true 仅预览;执行需 dryRun=false + confirm=true)
export function batchPriceChange(body) {
  return request('/admin/api/price-manage/batch-price-change', { method: 'POST', body });
}

// query string(跳过空值,与 request.js buildQuery 同规则)
function buildQueryStr(params) {
  if (!params || typeof params !== 'object') return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.append(k, v);
  }
  const s = sp.toString();
  return s ? '?' + s : '';
}
