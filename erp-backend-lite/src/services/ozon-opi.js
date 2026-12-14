// Ozon OPI 客户端(2026-12 起默认 api-seller.lotmi.cn;旧中国区 api-seller.ozonru.cn 已不可用)
// 用于官方 API 跟卖(viaPortal=false):/v3/product/import、/v1/product/import/info 等
import { request } from 'undici';
import config from '../config/index.js';
import { ApiError, ErrorCode } from '../utils/error-codes.js';
import logger from '../middleware/log.js';
import * as metaDao from '../db/dao/sqlite/meta-dao.js';

const BASE = config.ozonOpiBaseUrl;
const DEFAULT_TIMEOUT_MS = 60_000;

async function call(store, path, body, { method = 'POST', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!store?.sync_credentials?.clientId || !store?.sync_credentials?.apiKey) {
    throw new ApiError(ErrorCode.AUTH_REQUIRED, `店铺 ${store?.id} 未配置 sync_credentials.clientId/apiKey`);
  }
  const url = `${BASE}${path}`;
  try {
    const res = await request(url, {
      method,
      headers: {
        'Client-Id': store.sync_credentials.clientId,
        'Api-Key': store.sync_credentials.apiKey,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    const text = await res.body.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
    if (res.statusCode >= 400) {
      logger.warn({ url, status: res.statusCode, body: parsed }, 'OPI non-2xx');
      throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI ${path} 返回 ${res.statusCode}: ${parsed?.message || text}`, {
        details: { httpStatus: res.statusCode, body: parsed },
      });
    }
    return parsed;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // 连接超时(TCP 握手阶段):请求未到达 Ozon,重试安全
    if (e.name === 'ConnectTimeoutError') {
      throw new ApiError(ErrorCode.TIMEOUT, `OPI ${path} 连接超时`, { details: { kind: 'connect_timeout' } });
    }
    if (e.name === 'HeadersTimeoutError' || e.name === 'BodyTimeoutError') {
      throw new ApiError(ErrorCode.TIMEOUT, `OPI ${path} 请求超时`);
    }
    logger.warn({ url, err: e?.message }, 'OPI network error');
    throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI ${path} 网络错: ${e?.message || e}`);
  }
}

// 二进制响应版 call:返回 { buffer, contentType }
// 供 /v2/posting/fbs/package-label(面单 PDF)等非 JSON 接口使用
// 认证/超时/错误映射与 call() 保持一致,差异:响应按 arrayBuffer 读取
async function callRaw(store, path, body, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!store?.sync_credentials?.clientId || !store?.sync_credentials?.apiKey) {
    throw new ApiError(ErrorCode.AUTH_REQUIRED, `店铺 ${store?.id} 未配置 sync_credentials.clientId/apiKey`);
  }
  const url = `${BASE}${path}`;
  try {
    const res = await request(url, {
      method: 'POST',
      headers: {
        'Client-Id': store.sync_credentials.clientId,
        'Api-Key': store.sync_credentials.apiKey,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    if (res.statusCode >= 400) {
      const text = await res.body.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
      logger.warn({ url, status: res.statusCode, body: parsed }, 'OPI non-2xx(raw)');
      throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI ${path} 返回 ${res.statusCode}: ${parsed?.message || text}`, {
        details: { httpStatus: res.statusCode, body: parsed },
      });
    }
    const contentType = res.headers['content-type'] || '';
    const buffer = Buffer.from(await res.body.arrayBuffer());
    // 防 CDN/网关拦截返回 HTML 错误页:校验响应确为二进制
    if (contentType && !/pdf|octet-stream/i.test(contentType) && buffer.length > 0 && buffer[0] !== 0x25 /* % */) {
      logger.warn({ url, contentType, size: buffer.length }, 'OPI raw 非预期 Content-Type');
      throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI ${path} 返回非 PDF 内容(Content-Type: ${contentType})`);
    }
    return { buffer, contentType };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.name === 'ConnectTimeoutError') {
      throw new ApiError(ErrorCode.TIMEOUT, `OPI ${path} 连接超时`, { details: { kind: 'connect_timeout' } });
    }
    if (e.name === 'HeadersTimeoutError' || e.name === 'BodyTimeoutError') {
      throw new ApiError(ErrorCode.TIMEOUT, `OPI ${path} 请求超时`);
    }
    logger.warn({ url, err: e?.message }, 'OPI network error(raw)');
    throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI ${path} 网络错: ${e?.message || e}`);
  }
}

// /v3/product/import —— 创建商品(官方 API 跟卖)
// OPI v3 proto 必填字段(参考 docs/ozon-api/01-商品管理.md):
//   - items[].type_id: integer > 0,商品类型 ID(可从 /v1/description-category/tree 获取)
//   - items[].description_category_id: integer > 0,类目 ID
//   - items[].images: string[](URL 数组),不是 [{file_name, default}]
//   - items[].attributes: [{complex_id, id, values:[{value}]}] 不是 sv 的 {key, value/collection}
//   - items[].weight/depth/width/height/weight_unit/dimension_unit 均必填
//   - 不可带 _sourceVariant 等内部字段
//
// 字段来源映射:
//   - sv.description_category_id(归一化时来自 /search 的 description_type_dict_value)
//     实际是 type_id(描述类型的字典值),用作 OPI type_id
//   - 真正的 description_category_id 从 sv.categories[] 最深一级 id 取
export function productImport(store, items) {
  return call(store, '/v3/product/import', {
    items: items.map(toOpiItem),
  });
}

/**
 * toOpiItem: 把单个 item 转换为 OPI v3 schema 格式(不发送)
 * 从 productImport 抽取,供预览接口(preview-opi)复用
 * 支持两种输入:
 *   1) 已经 transformItemForPortal 转换好的(isPreTransformed),直接透传
 *   2) 原始 message.items 格式(未转换),做兜底转换
 */
export function toOpiItem(it) {
  const sv = it._sourceVariant || null;
  const isPreTransformed =
    it.complex_attributes !== undefined ||
    it.primary_image !== undefined ||
    it.new_description_category_id !== undefined;

  if (isPreTransformed) {
    const opiItem = {
      name: String(it.name || ''),
      offer_id: String(it.offer_id || ''),
      price: it.price ? String(it.price) : '0',
      old_price: it.old_price ? String(it.old_price) : String(it.price || '0'),
      currency_code: it.currency_code || 'RUB',
      vat: it.vat || '0',
      weight: Number(it.weight) > 0 ? Math.round(Number(it.weight)) : 100,
      weight_unit: it.weight_unit || 'g',
      depth: Number(it.depth) > 0 ? Math.round(Number(it.depth)) : 100,
      width: Number(it.width) > 0 ? Math.round(Number(it.width)) : 100,
      height: Number(it.height) > 0 ? Math.round(Number(it.height)) : 100,
      dimension_unit: it.dimension_unit || 'mm',
    };
    if (it.primary_image) opiItem.primary_image = String(it.primary_image);
    if (it.color_image) opiItem.color_image = String(it.color_image);
    if (it.type_id != null && Number(it.type_id) > 0) opiItem.type_id = Number(it.type_id);
    if (it.description_category_id != null && Number(it.description_category_id) > 0)
      opiItem.description_category_id = Number(it.description_category_id);
    // if (it.new_description_category_id != null)
    //   opiItem.new_description_category_id = Number(it.new_description_category_id) || 0;
    // if (it.barcode) opiItem.barcode = String(it.barcode);
    if (it.video_url) opiItem.video_url = String(it.video_url);
    if (it.video_cover) opiItem.video_cover = String(it.video_cover);
    // 末尾按约定顺序追加:images → images360 → pdf_list → attributes → complex_attributes
    opiItem.images = Array.isArray(it.images) ? it.images : [];
    // if (Array.isArray(it.images360)) opiItem.images360 = it.images360;
    if (Array.isArray(it.pdf_list)) opiItem.pdf_list = it.pdf_list;
    opiItem.attributes = it.attributes || [];
    if (it.complex_attributes != null) opiItem.complex_attributes = it.complex_attributes;
    return opiItem;
  }

  // 兜底:原 message.items 格式(未经过 transformItemForPortal)
  const images = Array.isArray(it.images)
    ? it.images.map((img) => (typeof img === 'string' ? img : img?.file_name || '')).filter(Boolean)
    : [];

  const attributes = [];
  const svAttrs = sv?.attributes || it.attributes || [];
  if (Array.isArray(svAttrs)) {
    for (const a of svAttrs) {
      const key = String(a.key || a.attribute_id || a.id || '');
      if (!key) continue;
      const vals = Array.isArray(a.collection)
        ? a.collection.filter((v) => v != null && v !== '').map((v) => String(v))
        : a.value != null && a.value !== ''
          ? [String(a.value)]
          : [];
      if (vals.length === 0) continue;
      attributes.push({
        complex_id: Number(a.complex_id) || 0,
        id: Number(key),
        values: vals.map((v) => ({ value: v })),
      });
    }
  }

  const descText = String(it.scraped_description || it.description || '').trim();
  if (descText && !attributes.some((a) => Number(a.id) === 4191)) {
    attributes.push({ complex_id: 0, id: 4191, values: [{ value: descText }] });
  }

  const typeId = Number(sv?.description_category_id) || 0;
  const cats = Array.isArray(sv?.categories) ? sv.categories : [];
  const deepestCat = cats.filter((c) => c.id).sort((a, b) => Number(b.level || 0) - Number(a.level || 0))[0];
  const descriptionCategoryId = Number(deepestCat?.id) || 0;

  const opiItem = {
    name: String(it.name || ''),
    offer_id: String(it.offer_id || ''),
    price: it.price ? String(it.price) : '0',
    old_price: it.old_price ? String(it.old_price) : String(it.price || '0'),
    currency_code: it.currency_code || 'RUB',
    vat: it.vat || '0',
    weight: Number(it.weight) > 0 ? Math.round(Number(it.weight)) : 100,
    weight_unit: it.weight_unit || 'g',
    depth: Number(it.depth) > 0 ? Math.round(Number(it.depth)) : 100,
    width: Number(it.width) > 0 ? Math.round(Number(it.width)) : 100,
    height: Number(it.height) > 0 ? Math.round(Number(it.height)) : 100,
    dimension_unit: it.dimension_unit || 'mm',
  };
  if (typeId > 0) opiItem.type_id = typeId;
  if (descriptionCategoryId > 0) opiItem.description_category_id = descriptionCategoryId;

  // const barcode = sv?._searchMeta?.barcodes?.[0] || it.barcode || '';
  // if (barcode) opiItem.barcode = String(barcode);

  // 末尾按约定顺序追加:images → images360 → pdf_list → attributes → complex_attributes
  opiItem.images = images;
  opiItem.attributes = attributes;

  return opiItem;
}

// /v1/product/import/info —— 查询任务进度
// 响应: { items: [{offer_id, product_id, status: 'pending'|'imported'|'failed'|'skipped', errors: []}], total }
export function productImportInfo(store, taskId) {
  return call(store, '/v1/product/import/info', { task_id: Number(taskId) });
}

// /v3/product/info/list —— 根据 offer_id 查询商品最终状态(创建/审核/可售)
// 响应关键字段:
//   items[].statuses.is_created       — 商品是否创建正确
//   items[].statuses.status           — 商品状态(如 active)
//   items[].statuses.moderate_status  — 审核状态
//   items[].statuses.validation_status — 验证状态
//   items[].errors[]                  — 创建/验证错误(空=无错)
//   items[].availabilities[].availability — 可售状态
//   items[].id                        — Ozon product_id
export function productInfoList(store, offerIds) {
  const arr = Array.isArray(offerIds) ? offerIds : [offerIds];
  return call(store, '/v3/product/info/list', { offer_id: arr.filter(Boolean) });
}

// /v2/product/info —— 查询商品数据(product-data 用)
export function productInfo(store, sku) {
  return call(store, '/v2/product/info', { sku: String(sku), offer_id: undefined });
}

// /v3/product/info/list —— 批量查询(按 sku)
// 2026-10-18:原 /v2/product/info/list 已返回 404,改用 /v3/product/info/list 的 sku 参数
export function productInfoListBySku(store, skus) {
  return call(store, '/v3/product/info/list', { sku: skus.map(Number) });
}

// /v2/warehouse/list
export function warehouseList(store) {
  return call(store, '/v2/warehouse/list', {});
}

// /v2/products/stocks —— 批量更新库存
// OPI 限制:单请求 ≤100 组(商品-仓库),每分钟 ≤80 请求,每 30 秒同组只能更新一次
// 商品状态需变 price_sent 后才能设库存,故新 imported 商品可能返回 errors,需重试
// 请求: { stocks: [{ offer_id, product_id, stock, warehouse_id }] }
// 响应: { result: [{ warehouse_id, product_id, offer_id, updated: bool, errors: [] }] }
//  - items: [{ offerId, productId, stock }](warehouse_id 自动取 store.warehouse_id;
//    也可通过第三个参数 warehouseId 显式指定,如按筛选更新库存时用户选择目标仓库)
export function productStocks(store, items, warehouseId) {
  const wid = warehouseId ? Number(warehouseId) : Number(store.warehouse_id);
  if (!wid) {
    throw new Error('warehouse_id 未配置,无法设置库存');
  }
  return call(store, '/v2/products/stocks', {
    stocks: items.map((it) => ({
      offer_id: it.offerId,
      product_id: Number(it.productId),
      stock: Number(it.stock),
      warehouse_id: wid,
    })),
  });
}

// /v3/category/tree —— 不需要 Api-Key 但需走 OPI 域名
export function categoryTree(store, language = 'DEFAULT') {
  return call(store, '/v3/category/tree', { language }, { method: 'POST' });
}

// /v4/product/info/attributes —— 批量查询商品属性值
// filter 可为 { offer_id: [string] } 或 { product_id: [number] } 或 { sku: [number] }
// 响应: { items: [{product_id, offer_id, attributes:[{attribute_id, complex_id, values:[{value}]}]}] }
export function productInfoAttributes(store, filter) {
  return call(store, '/v4/product/info/attributes', { filter, limit: 100 });
}

// /v1/product/info/description —— 查询单个商品的描述(富文本)
// body 可为 { offer_id: string } 或 { product_id: number },直接透传
// 响应: { description: string }
export function productInfoDescription(store, body) {
  return call(store, '/v1/product/info/description', body);
}

// /v3/product/list —— 获取商品列表(游标分页)
// 用途: 拉取店铺全部商品标识符,通过 last_id 翻页直到返回 last_id 为空字符串
// 请求体: { filter, last_id, limit }
//   - filter: 可选,缺省 { visibility: 'ALL' }
//     · { visibility: 'ALL'|'VISIBLE'|'INVISIBLE'|'EMPTY_STOCK'|'NOT_MODERATED'|'MODERATED'|'DISABLED' }
//     · { offer_id: [string], product_id: [number] } —— 按标识符精确筛选
//   - last_id: 游标,首次传 ''(空字符串),后续取上次响应的 last_id
//   - limit: 每页条数,缺省 1000(最大 1000)
// 响应: { items: [{ product_id, offer_id }], last_id: string, total: number }
export function productList(store, { filter, lastId, limit } = {}) {
  return call(store, '/v3/product/list', {
    filter: filter || { visibility: 'ALL' },
    last_id: lastId || '',
    limit: limit || 1000,
  });
}

// /v3/product/list —— 按 visibility 查询商品总数(只取 result.total,无需翻页)
// 用途: 配额计算时统计归档商品数等,limit=1 减少数据传输
// visibility 枚举见 docs/ozon-seller-api-swagger-en.json:
//   ARCHIVED / AUTO_ARCHIVED / MANUAL_ARCHIVED / SEASONAL_AUTO_ARCHIVED 等
// 返回: number(失败时抛异常)
export async function productListTotalByVisibility(store, visibility) {
  const r = await call(store, '/v3/product/list', {
    filter: { visibility },
    last_id: '',
    limit: 1,
  });
  return Number(r?.result?.total) || 0;
}

// /v4/product/info/limit —— 获取账号上传配额
// 返回: { daily_create, daily_update, operation_limits, total }
//   - total.usage 含归档商品,实际可用额度需扣减归档数
//   - limit=-1 表示无限制
export function productInfoLimit(store) {
  return call(store, '/v4/product/info/limit');
}

// /v3/product/info/list —— 根据标识符批量获取商品完整信息(v3 升级版,支持 sku 过滤)
// 用途: 相比 v2 版本,新增 sku 维度过滤,可按 offer_id / product_id / sku 任意组合查询
// 请求体: 从 offerIds / productIds / skus 中取非 undefined 的字段构造
//   { offer_id: [string], product_id: [number], sku: [number] }(仅写入已提供的字段)
// 响应: { items: [<完整商品信息>], total: number }
export function productInfoListV3(store, { offerIds, productIds, skus } = {}) {
  const body = {};
  if (offerIds) body.offer_id = offerIds;
  if (productIds) body.product_id = productIds;
  if (skus) body.sku = skus;
  return call(store, '/v3/product/info/list', body);
}

// ── description-category 系列:属性名/类目名/字典值查询 ──
// 这三个端点用于把采集箱中的数字 ID(attribute_id / category_id / type_id /
// dictionary_value_id)翻译成人类可读的名称。
// 三层缓存(2026-07 改造,跨店铺共享):
//   L1: 进程内 Map(5 min,TTL)— 高频访问免查 SQLite
//   L2: SQLite(永久,仅管理员手动刷新失效)— 进程重启不丢失
//   L3: OPI /v1/description-category/* — miss 时拉取并写回 L2+L1
// cacheKey 不含 store.id(类目元数据是平台级数据,所有店铺共享)

const META_CACHE_TTL = 5 * 60 * 1000; // 5 min(L1)
const metaCache = new Map(); // key → { data, expiresAt }

function metaGet(key) {
  const hit = metaCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  metaCache.delete(key);
  return null;
}

function metaSet(key, data) {
  metaCache.set(key, { data, expiresAt: Date.now() + META_CACHE_TTL });
}

// 清空 L1 内存缓存(管理员刷新路由调用,下次访问触发 L2 查询或 OPI 拉取)
export function invalidateMetaCache() {
  metaCache.clear();
}

// /v1/description-category/tree —— 类目树(含 category_name + type_name)
// language: ZH_HANS(中文) / RU(俄语) / EN(英语) / DEFAULT(默认俄语)
// 响应: { result: [{ description_category_id, category_name, children: [..., { type_name, type_id }] }] }
export async function descriptionCategoryTree(store, language = 'ZH_HANS') {
  const cacheKey = `tree:${language}`;
  const cached = metaGet(cacheKey);
  if (cached) return cached;
  // L2: SQLite
  const l2 = metaDao.getCategoryTree(language);
  if (l2) {
    metaSet(cacheKey, l2);
    return l2;
  }
  // L3: OPI
  const r = await call(store, '/v1/description-category/tree', { language });
  const result = r?.result || r || [];
  metaDao.upsertCategoryTree(language, result);
  metaSet(cacheKey, result);
  return result;
}

// /v1/description-category/attribute —— 查类目+类型下所有属性描述(名/描述/类型/字典)
// language: ZH_HANS(中文) / RU(俄语) / EN(英语) / DEFAULT(默认俄语)
// 响应: { result: [{ id, name, description, type, is_required, dictionary_id, ... }] }
export async function descriptionCategoryAttributes(store, { description_category_id, type_id, language = 'ZH_HANS' }) {
  const cacheKey = `attrs:${language}:${description_category_id}:${type_id}`;
  const cached = metaGet(cacheKey);
  if (cached) return cached;
  // L2: SQLite
  const l2 = metaDao.getCategoryAttributes(description_category_id, type_id, language);
  if (l2) {
    metaSet(cacheKey, l2);
    return l2;
  }
  // L3: OPI
  const r = await call(store, '/v1/description-category/attribute', {
    description_category_id,
    type_id,
    language,
  });
  const result = r?.result || r || [];
  metaDao.upsertCategoryAttributes(description_category_id, type_id, language, result);
  metaSet(cacheKey, result);
  return result;
}

// /v1/description-category/attribute/values —— 查字典属性的可选值
// language: ZH_HANS(中文) / RU(俄语) / EN(英语) / DEFAULT(默认俄语)
// 响应: { result: [{ id, value, info, picture }], has_next }
export async function descriptionCategoryAttributeValues(
  store,
  { attribute_id, description_category_id, type_id, language = 'ZH_HANS', limit = 5000 }
) {
  const cacheKey = `values:${language}:${description_category_id}:${type_id}:${attribute_id}`;
  const cached = metaGet(cacheKey);
  if (cached) return cached;
  // L2: SQLite
  const l2 = metaDao.getAttributeValues(description_category_id, type_id, attribute_id, language);
  if (l2) {
    metaSet(cacheKey, l2);
    return l2;
  }
  // L3: OPI
  const r = await call(store, '/v1/description-category/attribute/values', {
    attribute_id,
    description_category_id,
    type_id,
    language,
    limit,
  });
  const result = r?.result || r || [];
  metaDao.upsertAttributeValues(description_category_id, type_id, attribute_id, language, result);
  metaSet(cacheKey, result);
  return result;
}

// ── 商品图片更新(2026-07) ───────────────────────────────────
// /v1/product/pictures/import —— 上传或更新商品图片
// 扁平请求体(对齐 Swagger productv1ProductImportPicturesRequest):
//   { product_id: integer, images: string[], color_image?: string, images360?: string[] }
// 第一张 images 自动为主图(is_primary),无需额外指定
// 响应: { result: { pictures: [{ state, is_primary, ... }] } }
export function productPicturesImport(store, { product_id, images, color_image, images360 }) {
  const body = { product_id: Number(product_id) };
  if (Array.isArray(images)) body.images = images;
  if (color_image) body.color_image = color_image;
  if (Array.isArray(images360)) body.images360 = images360;
  return call(store, '/v1/product/pictures/import', body);
}

// /v2/product/pictures/info —— 查询商品图片状态
// 请求: { product_id: string[] }(最多 1000,Swagger schema items format int64)
// 响应: { items: [{ product_id, primary_photo[], photo[], color_photo[], photo_360[], errors[] }] }
// errors 为空表示图片无问题
export function productPicturesInfo(store, productIds) {
  const arr = (Array.isArray(productIds) ? productIds : [productIds]).map(String);
  return call(store, '/v2/product/pictures/info', { product_id: arr });
}

// ── FBS 订单 posting 系列(2026-08,订单处理)──────────────────
// 实测结构(2026-08-29,详见设计文档附录C):
//   - 响应形如 { result: { postings, cursor, has_next, count } },兼容顶层直接返回
//   - products[].price 为对象 {amount:"35.22",currency:"CNY"}(非 v3 文档的字符串)
//   - financial_data.products[].payout/commission 未妥投时恒为 0,预估佣金需自算
//   - posting_number 为主键(拆单后 -N 序号),customer.customer_id = 单号前缀
//   - unfulfilled 返回"未妥投全集"(含 delivering),不只待处理

// /v4/posting/fbs/unfulfilled/list —— 未妥投货件列表(主增量源)
// cutoff 窗口:按卖家需完成入库的时间过滤;覆盖 awaiting_packaging → delivering 全部未妥投单
// 请求: { filter: { cutoff_from, cutoff_to }, cursor, limit, with }
// 响应: { result: { postings, cursor, has_next, count } }
// 注:v4 实测 limit 上限 100(传 1000 报 Request validation error)
// 2026-10-30 扩展:deliveryMethodId/status 透传 filter(货运中心"可加入发运货件"候选查询用);
//           withData 覆盖 with(候选查询传 {} 省流量,默认保持订单同步的 analytics/financial)。
export function postingFbsUnfulfilledList(store, { cutoffFrom, cutoffTo, cursor, limit = 100, deliveryMethodId, status, withData } = {}) {
  const filter = { cutoff_from: cutoffFrom, cutoff_to: cutoffTo };
  if (deliveryMethodId != null && deliveryMethodId !== '') filter.delivery_method_id = Number(deliveryMethodId);
  if (status) filter.status = String(status);
  const body = {
    filter,
    limit,
    with: withData || { analytics_data: true, financial_data: true },
  };
  if (cursor) body.cursor = cursor;
  return call(store, '/v4/posting/fbs/unfulfilled/list', body);
}

// /v4/posting/fbs/list —— 货件列表(历史回补/状态校准,含 delivered/cancelled 终态)
// since/to 按 in_process_at(下单时间)过滤,窗口 ≤1 年
// 请求: { dir, filter: { since, to }, cursor, limit, with }
// 响应: { result: { postings, cursor, has_next } }(无 count)
export function postingFbsList(store, { since, to, cursor, limit = 100 } = {}) {
  const body = {
    dir: 'DESC',
    filter: { since, to },
    limit,
    with: { analytics_data: true, financial_data: true },
  };
  if (cursor) body.cursor = cursor;
  return call(store, '/v4/posting/fbs/list', body);
}

// /v3/posting/fbs/get —— 按单号查单订单详情(强制同步用,不受时间窗口限制)
// 请求: { posting_number: string, with: { analytics_data, financial_data } }
// 响应: { result: {...posting... } }(与 list 中的单个 posting 结构一致,可直接喂 syncPosting)
// 注:比 list 翻页精准,无需限定 since/to 窗口;适合"用户点击同步"场景
export function postingFbsGet(store, postingNumber) {
  if (!postingNumber) throw new Error('posting_number 不能为空');
  return call(store, '/v3/posting/fbs/get', {
    posting_number: postingNumber,
    with: { analytics_data: true, financial_data: true },
  });
}

// /v4/posting/fbs/ship —— 搜集订单(入库,第4方案,2026-09-15)
// 不拆分:packages 只传一个对象,包含全部商品
// 请求: { posting_number, packages: [{ products: [{ product_id, quantity }] }] }
// 响应: { result: {...} };HTTP 200 不代表入库成功,必须再调 /v3/posting/fbs/get 校验:
//   - status = awaiting_deliver → 入库成功
//   - substatus = ship_failed → 入库失败,需重新入库
// 注:products[].product_id 必须是 Ozon 系统 product_id;posting 响应里可能不带,
//     需用 /v3/product/info/list 按 offer_id 反查(items[].id)
export function postingFbsShip(store, postingNumber, products) {
  if (!postingNumber) throw new Error('posting_number 不能为空');
  const list = (Array.isArray(products) ? products : [])
    .filter((p) => p && p.product_id && Number(p.quantity) > 0)
    .map((p) => ({ product_id: Number(p.product_id), quantity: Number(p.quantity) }));
  if (!list.length) throw new Error('products 不能为空(需含 product_id 和 quantity)');
  return call(store, '/v4/posting/fbs/ship', {
    posting_number: postingNumber,
    packages: [{ products: list }],
  });
}

// ── 面单标签(2026-10-29 切换到新流程)────────────────────────
// 旧接口 /v2/posting/fbs/package-label 自 2026-11-02 起停用,已废弃。
// 新流程(异步任务):
//   ① POST /v3/posting/fbs/package-label/create 创建任务 → tasks[].task_id
//   ② POST /v2/posting/fbs/package-label/get 轮询到 status.code=completed → file_url
//   ③ 下载 file_url 得到 PDF 二进制(与旧接口响应形态一致,调用方零改动)
// 实测:create 后 ~3s 即 completed;面单未就绪/状态不符时 create 报 NO_POSTINGS_FOR_BATCH_DOWNLOAD,
//       通过实时查货件状态区分「未就绪(可稍后重试)」与「状态不允许(需人工处理)」。
// /v2/posting/fbs/act/get-container-labels —— 按货运标签 ID 取标签 PDF(2026-10-25)
// Ozon FBS 交接单的每个集装箱/包裹会生成独立货运标签;请求体 { id: <标签ID> },响应为 PDF。
export function containerLabel(store, labelId) {
  const id = Number(labelId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `货运标签 ID 必须为正整数,收到: ${labelId}`);
  }
  return callRaw(store, '/v2/posting/fbs/act/get-container-labels', { id });
}

// /v3/posting/fbs/package-label/create —— 创建标签生成任务(2026-10-29)
// 请求: { posting_numbers: string[] }(1~1000)
// 响应: { tasks: [{ task_id, task_type }] }
export function packageLabelCreate(store, postingNumbers) {
  const list = (Array.isArray(postingNumbers) ? postingNumbers : []).filter(Boolean);
  if (!list.length) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'posting_numbers 不能为空');
  return call(store, '/v3/posting/fbs/package-label/create', { posting_numbers: list });
}

// /v2/posting/fbs/package-label/get —— 获取标签文件(2026-10-29)
// 请求: { task_id: number }
// 响应: { status: { code, postings_count, printed_postings_count, unprinted_postings }, file_url, error }
export function packageLabelGet(store, taskId) {
  const id = Number(taskId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `task_id 必须为正整数,收到: ${taskId}`);
  }
  return call(store, '/v2/posting/fbs/package-label/get', { task_id: id });
}

// /v2/carriage/delivery/list —— 运输/发运清单(2026-10-25,操作 ID CarriageDeliveryListV2)
// 官方文档:运输方式和发运清单(旧 /v1 已废弃,2026-03-20 关闭)。
// 每个发运(carriage)的 id 即货运标签 ID,可直接传给 containerLabel() 拉标签 PDF。
// 请求: { cursor?, filter?: { delivery_method_id?, departure_date? }, limit }  limit 必填,最大 1000
// 响应: { cursor, has_next, methods: [{ delivery_method_id, delivery_method_name,
//        departure_date, carriages: [{ id, status, postings_count, quantum_count }] }] }
// 注:该接口不返回没有发运的配送方式。
export function carriageDeliveryList(store, { cursor = '', filter = {}, limit = 1000 } = {}) {
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `limit 必须为 1~1000 的整数,收到: ${limit}`);
  }
  return call(store, '/v2/carriage/delivery/list', {
    cursor: cursor || '',
    filter: filter && typeof filter === 'object' ? filter : {},
    limit: n,
  });
}

// ═══ FBS 货运创建(Carriage)API 封装(2026-10-29)═══════════════
// 流程:入库 → /v1/delivery-method/list 取配送方式 → /v1/carriage/create 创建发运
//      → /v1/assembly/carriage/posting/list 查看货件 → /v1/carriage/set-postings 调整
//      → /v1/carriage/courier-contact/set 设联系方式 → /v1/carriage/approve 确认
//      → 打面单(packageLabel)/货位标签(containerLabel) → 取消走 /v1/carriage/cancel
// 官方文档见 docs/ozon-api/05-FBS订单与配送.md「FBS配送」。

// /v2/delivery-method/list —— realFBS 仓库的配送方式列表(创建发运前置,取 delivery_method_id)
// 2026-10-29:原用 /v1/delivery-method/list,实测返回 400 obsolete,切换 v2。
// 请求: { cursor?, filter?: { delivery_method_ids?, provider_ids?, status?, warehouse_ids? }, limit(1~100,必填), sort_dir? }
// 响应: { cursor, has_next, delivery_methods: [{ id, name, cutoff, status, warehouse_id, provider_id, ... }] }
export function deliveryMethodList(store, { limit = 100, cursor = '', filter = {}, sortDir } = {}) {
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `limit 必须为 1~100 的整数,收到: ${limit}`);
  }
  const body = {
    limit: n,
    cursor: cursor || '',
    filter: filter && typeof filter === 'object' ? filter : {},
  };
  if (sortDir) body.sort_dir = String(sortDir);
  return call(store, '/v2/delivery-method/list', body);
}

// /v1/carriage/create —— 创建发运
// 请求: { delivery_method_id?, departure_date?, all_blr_traceable? }
// 响应: { carriage_id }
// 行为:所有状态为"已准备发运"的货件自动进入该发运,发运状态 new;
//       new 状态可再通过 set-postings 全量覆盖货件组成。
export function carriageCreate(store, { deliveryMethodId, departureDate, allBlrTraceable } = {}) {
  const body = {};
  if (deliveryMethodId != null && deliveryMethodId !== '') body.delivery_method_id = Number(deliveryMethodId);
  if (departureDate) {
    const s = String(departureDate);
    // google.protobuf.Timestamp 需要完整时间;前端 date 输入只给 YYYY-MM-DD,
    // 2026-10-29 实测报 400 invalid google.protobuf.Timestamp,补全为当天零点。
    body.departure_date = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s;
  }
  if (allBlrTraceable != null) body.all_blr_traceable = !!allBlrTraceable;
  return call(store, '/v1/carriage/create', body);
}

// /v1/carriage/get —— 运输信息
// 请求: { carriage_id }
// 响应: { carriage_id, status, first_mile_type, integration_type, warehouse_id,
//        delivery_method_id, departure_date, available_actions, cancel_availability, ... }
export function carriageGet(store, carriageId) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  return call(store, '/v1/carriage/get', { carriage_id: id });
}

// /v1/carriage/approve —— 发运确认(创建后确认,转"已生成"状态)
// 请求: { carriage_id, containers_count? }(containers_count 仅信任验收按货位发运时传)
export function carriageApprove(store, carriageId, containersCount) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  const body = { carriage_id: id };
  if (containersCount != null && containersCount !== '') body.containers_count = Number(containersCount);
  return call(store, '/v1/carriage/approve', body);
}

// /v1/carriage/set-postings —— 发运组成商品更改(全量覆盖)
// 请求: { carriage_id, posting_numbers: string[] }
// 注意:完全覆盖发运中的订单列表;被排除的货件可能进入下一次发运。暂不向独联体国家卖家开放。
export function carriageSetPostings(store, carriageId, postingNumbers) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  const list = (Array.isArray(postingNumbers) ? postingNumbers : [])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (!list.length) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, 'posting_numbers 不能为空');
  }
  return call(store, '/v1/carriage/set-postings', { carriage_id: id, posting_numbers: list });
}

// /v1/carriage/cancel —— 发运删除
// 请求: { carriage_id };响应: { error?, carriage_status }
export function carriageCancel(store, carriageId) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  return call(store, '/v1/carriage/cancel', { carriage_id: id });
}

// /v1/carriage/courier-contact/set —— 添加/更新向快递员提供的卖家联系方式
// 适用:first_mile_type = pickup 且 integration_type = ozon_outsourced 的发运(OGL 上门取件)
// 请求: { carriage_id, phone(必填,快递员联系电话),
//         comment(必填,提供给快递公司的取件地址),
//         wechat_nickname?(选填,下单人名称,前端默认以店铺名) }
export function carriageCourierContactSet(store, { carriageId, phone, wechatNickname, comment }) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  const p = String(phone || '').trim();
  if (!p) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, 'phone 必填(快递员联系电话)');
  }
  const addr = String(comment || '').trim();
  if (!addr) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, 'comment 必填(提供给快递公司的取件地址)');
  }
  const body = { carriage_id: id, phone: p, comment: addr };
  if (wechatNickname) body.wechat_nickname = String(wechatNickname);
  return call(store, '/v1/carriage/courier-contact/set', body);
}

// /v1/carriage/courier-contact/get —— 获取向快递员提供的卖家联系方式
// 请求: { carriage_id };响应: { contact: [{ carriage_id, phone, wechat_nickname, comment, updated_at }] }
export function carriageCourierContactGet(store, carriageId) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  return call(store, '/v1/carriage/courier-contact/get', { carriage_id: id });
}

// /v1/assembly/carriage/posting/list —— 获取发运中的货件列表
// 请求: { cursor?, filter: { carriage_id(必填), cutoff_from?, cutoff_to?, delivery_method_id? }, limit(必填) }
// 响应: { cursor, postings: [{ posting_number, assembly_code, can_print_label, products[] }] }
// 2026-10-29:实测文档标 cutoff_from 可选,但 Ozon 实际必填(否则 400 Request validation error),
//           未传时默认用很早的时间覆盖发运全部货件。
//           实测 limit 范围 (0,100] 而非文档的 1~1000(超限报 invalid AssemblyCarriagePostingListRequest.Limit)。
export function carriagePostingList(store, carriageId, { cursor = '', limit = 100, cutoffFrom, cutoffTo, deliveryMethodId } = {}) {
  const id = Number(carriageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `carriage_id 必须为正整数,收到: ${carriageId}`);
  }
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `limit 必须为 1~100 的整数,收到: ${limit}`);
  }
  const filter = { carriage_id: id };
  // 实测:文档标 cutoff_from/cutoff_to 可选,但 Ozon 实际均必填(依次报 CutoffFrom/CutoffTo required)。
  filter.cutoff_from = cutoffFrom || '2000-01-01T00:00:00.000Z';
  filter.cutoff_to = cutoffTo || '2999-12-31T23:59:59.999Z';
  if (deliveryMethodId != null && deliveryMethodId !== '') filter.delivery_method_id = Number(deliveryMethodId);
  return call(store, '/v1/assembly/carriage/posting/list', {
    cursor: cursor || '',
    filter,
    limit: n,
  });
}

/** 打印面单(新流程,2026-10-29):create → 轮询 get → 下载 PDF
 *  返回 { buffer, contentType },与旧接口 callRaw 形态一致,调用方无需改动。
 */
export async function packageLabel(store, postingNumbers) {
  const postingList = (Array.isArray(postingNumbers) ? postingNumbers : []).filter(Boolean);
  if (!postingList.length) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, 'postingNumbers 不能为空');
  }

  // ① 创建任务
  let createResp;
  try {
    createResp = await packageLabelCreate(store, postingList);
  } catch (e) {
    // 新接口在面单未就绪/状态不符时统一报 NO_POSTINGS_FOR_BATCH_DOWNLOAD。
    // 实时查货件状态,区分「未就绪(可稍后重试)」与「状态不允许(需人工处理)」,
    // 复用调用方已有的 409 错误分支(正则匹配 'aren't ready' / 'INVALID_ARGUMENT')。
    if (/NO_POSTINGS_FOR_BATCH_DOWNLOAD/i.test(e?.message || '')) {
      let status = '';
      try {
        const g = await postingFbsGet(store, postingList[0]);
        status = g?.result?.status || '';
      } catch { /* 状态查询失败按未就绪处理 */ }
      const notReady = status === '' || status === 'awaiting_packaging' || status === 'awaiting_registration';
      if (notReady) {
        throw new Error("The next postings aren't ready");
      }
      throw new ApiError(ErrorCode.NETWORK_ERROR, 'Ozon 拒绝生成面单: INVALID_ARGUMENT', {
        details: { httpStatus: 400, body: { code: 'INVALID_ARGUMENT', status } },
      });
    }
    throw e;
  }

  const taskId = createResp?.tasks?.[0]?.task_id;
  if (!taskId) {
    throw new ApiError(ErrorCode.NETWORK_ERROR, 'OPI /v3/posting/fbs/package-label/create 未返回 task_id', {
      details: { body: createResp },
    });
  }

  // ② 轮询 get(实测 ~3s 完成;2s × 15 次 = 30s 兜底)
  let fileUrl = null;
  let lastStatus = '';
  for (let i = 0; i < 15; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 2000));
    const getResp = await packageLabelGet(store, taskId);
    const st = getResp?.status || {};
    lastStatus = st.code || '';
    if (lastStatus === 'completed') {
      fileUrl = getResp?.file_url;
      break;
    }
    if (lastStatus === 'error') {
      const err = getResp?.error || st.unprinted_postings?.[0] || {};
      throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI 标签生成失败: ${err?.message || JSON.stringify(err)}`, {
        details: { body: getResp },
      });
    }
    // pending / in_progress → 继续轮询
  }
  if (!fileUrl) {
    throw new ApiError(ErrorCode.NETWORK_ERROR, `OPI 标签任务 ${taskId} 超时未完成(最后状态 ${lastStatus || '未知'})`);
  }

  // ③ 下载 PDF(与旧接口返回的 buffer 形态一致)
  const res = await request(fileUrl, { headersTimeout: DEFAULT_TIMEOUT_MS, bodyTimeout: DEFAULT_TIMEOUT_MS });
  if (res.statusCode >= 400) {
    throw new ApiError(ErrorCode.NETWORK_ERROR, `下载面单 PDF 失败 HTTP ${res.statusCode}`);
  }
  const contentType = res.headers['content-type'] || '';
  const buffer = Buffer.from(await res.body.arrayBuffer());
  return { buffer, contentType };
}

// /v2/posting/fbs/get-by-barcode —— 按条码获取货件信息(2026-10-25,扫描打单扫码兜底)
// 请求: { barcode: string }(面单下条码,如 551620749311000)
// 响应: { result: { posting_number, order_id, status, barcodes: { upper_barcode, lower_barcode }, ... } }
// 注:条码不存在时 Ozon 返回非 2xx,由 call 统一抛 ApiError,调用方按"未找到"处理
export function postingFbsGetByBarcode(store, barcode) {
  return call(store, '/v2/posting/fbs/get-by-barcode', { barcode });
}

// ── 财务应计(2026-09)─────────────────────────────────────────
// /v1/finance/accrual/postings —— 按货件查应计项目
// 请求: { posting_numbers: string[] }(实测单批 200 可行,~470ms)
// 响应: { posting_accruals: [{ posting_number, accruals: [{
//   type_id, accrued:{amount,currency}, seller_price:{amount,currency}|null,
//   sku, quantity, accrual_date }] }] }
// 注:
//   - 只返回 type_id,名称需 /v1/finance/accrual/types 字典翻译(124 种)
//   - 应计滞后:妥投后 2-3 周才生成;空 accruals 需留重试窗口
//   - 秒级限流(429 code=8),调用方需节流 ~300ms + 退避
export function financeAccrualPostings(store, postingNumbers) {
  const arr = (Array.isArray(postingNumbers) ? postingNumbers : [postingNumbers]).filter(Boolean);
  if (arr.length === 0) {
    throw new Error('posting_numbers 不能为空');
  }
  return call(store, '/v1/finance/accrual/postings', { posting_numbers: arr });
}

// /v1/finance/accrual/types —— 应计项目类型字典
// 请求: {} (空对象)
// 响应: { accrual_types: [{ id, name, description }] }(顶层无 result 包裹)
// 建议缓存到 app_config 复用(全店一致,跨重启有效)
export function financeAccrualTypes(store) {
  return call(store, '/v1/finance/accrual/types', {});
}

// /v1/finance/accrual/by-day —— 按日查应计(2026-09-24,定时主数据源)
// 请求: { date: 'YYYY-MM-DD', last_id?: string }(date 不带时间部分;last_id 续页)
// 响应: { accruals: [...], last_id }(顶层无 result 包裹;last_id 空=无更多页)
//   accruals[] 按 accrued_category 分三类(与 postings 接口结构完全不同):
//   - ITEM:      item_fees.fees[] → 每组 { sku, quantity, fees: [{ type_id, accrued }] }
//   - NON_ITEM:  non_item_fee: { type_id, accrued }
//   - POSTING:   posting.products[] → 每品 { sku, quantity,
//                  commission: { seller_price, sale_price, sale_amount, sale_commission,
//                                commission, coinvestment, bonus, ... }(收入侧),
//                  delivery: { total_accrued, services: [{ type_id, accrued }] }(物流服务明细) }
// 实测(2026-09-24,6 店铺 × 166 天 = 1014 次调用 0 错误):
//   - date 与 postings 接口的 accrual_date 完全一致(1588 行零差异,无时区坑)
//   - 费用类型 ⊇ postings(多 Acquiring/DefectFineModeration/Compensation 等 8 种)
//   - POSTING.commission 是 postings 完全没有的收入侧明细
//   - 秒级限流同 postings(429 code=8),调用方需节流 ~1s + 退避
export function financeAccrualByDay(store, { date, lastId } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    throw new Error('date 必须为 YYYY-MM-DD 格式');
  }
  const body = { date };
  if (lastId) body.last_id = lastId;
  return call(store, '/v1/finance/accrual/by-day', body);
}

// ── rFBS 退货(2026-09)──────────────────────────────────────────
// /v2/returns/rfbs/list —— 买家退货列表(rFBS=真实 FBS 退货,妥投后售后)
// 请求: { limit, offset }(limit ≤1000;实测 filter 不生效,全量拉取即可)
// 响应: { returns: [{ return_id, return_number, posting_number, order_number,
//   created_at, product: { sku, offer_id, name, price, currency },
//   state: { state, state_name, group_state, money_return_state_name } }] }
// 注:
//   - posting 接口(/v4/posting/fbs/*)不含退货信息,退货是独立售后域
//   - 退货不改 posting 状态(仍 delivered);财务上表现为应计负冲(sale_total 归零)
//   - 低值商品多为 UtilizedByOzon(Ozon 直接销毁不回寄)
export function rfbsReturnsList(store, { limit = 1000, offset = 0 } = {}) {
  return call(store, '/v2/returns/rfbs/list', { limit, offset });
}

// ── 价格管理(2026-09,docs/价格管理-概要设计.md)─────────────────
// /v5/product/info/prices —— 商品价格信息(手动同步,游标分页)
// 请求: { filter: { visibility: 'ALL' }, limit, cursor }
// 响应: { cursor, items: [{ product_id, offer_id, price: { price, old_price, min_price,
//   currency_code, ... }, commissions: { sales_percent_fbs, ... },
//   price_indexes: { ozon_index_data: { min_price, min_price_currency }, color_index } }], total }
// 实测(2026-09-18 YQL01):
//   - limit 1000 可用(约 2200 商品 ≈ 3 页)
//   - currency_code='CNY'(跨境结算账户),全链路无需汇率换算
//   - 无 SKU 字段,需配合 /v3/product/info/list 按 product_id 反查 sources[].sku
export function productInfoPricesV5(store, { cursor, visibility = 'ALL', limit = 1000, productIds } = {}) {
  const filter = productIds?.length ? { product_id: productIds.map(String) } : { visibility };
  const body = { filter, limit };
  if (cursor) body.cursor = cursor;
  return call(store, '/v5/product/info/prices', body);
}

// /v1/product/import/prices —— 更新价格(单品)
// 请求: { prices: [{ product_id, price, old_price, min_price, currency_code }] }
// 响应: { result: [{ product_id, updated, errors: [...] }] }
// 注:
//   - 限频:每商品每小时 ≤10 次(调用方按 op_price_change_log 自查)
//   - 同时传 offer_id/product_id 时 Ozon 优先 offer_id;offer_id 可被修改,
//     统一只传 product_id(稳定标识,用户确认 2026-09-18)
//   - HTTP 200 不代表成功,需校验 result[].updated === true
//   - 价格生效是异步的,提交后需回读 v5 校验
export function productImportPrices(store, { productId, price, oldPrice, minPrice, currencyCode = 'CNY' }) {
  if (!productId) throw new Error('product_id 不能为空');
  if (!(Number(price) > 0)) throw new Error('price 必须为正数');
  return productImportPricesBatch(store, [{ productId, price, oldPrice, minPrice, currencyCode }]);
}

/** 批量改价(2026-12-14):Ozon /v1/product/import/prices 单请求 prices ≤1000 */
export function productImportPricesBatch(store, items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new Error('prices 不能为空');
  if (list.length > 1000) throw new Error('单次改价最多 1000 条');
  const prices = list.map(({ productId, price, oldPrice, minPrice, currencyCode = 'CNY' }) => {
    if (!productId) throw new Error('product_id 不能为空');
    if (!(Number(price) > 0)) throw new Error('price 必须为正数');
    return {
      product_id: Number(productId),
      price: String(price),
      old_price: String(oldPrice ?? 0),
      min_price: String(minPrice ?? price),
      currency_code: currencyCode,
    };
  });
  return call(store, '/v1/product/import/prices', { prices });
}

// ── 商品归档任务(2026-08)─────────────────────────────────────
// /v1/product/archive —— 将商品归档(批量)
// OPI 限制:单请求 ≤100 个 product_id
// 请求: { product_id: [number] }
// 响应: { result: boolean }(true=整批成功,false=整批失败,无 item 级状态)
// 注:归档后商品在 Ozon 后台移入归档区,买家不可见,可通过 /v1/product/unarchive 恢复
export function productArchive(store, productIds) {
  const arr = (Array.isArray(productIds) ? productIds : [productIds])
    .map((id) => Number(id))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (arr.length === 0) {
    throw new Error('product_id 不能为空');
  }
  if (arr.length > 100) {
    throw new Error('单次最多归档 100 个 product_id');
  }
  return call(store, '/v1/product/archive', { product_id: arr });
}

// ── 商品信息更新任务(2026-07)─────────────────────────────────
// 统一走 /v3/product/import 全量重传:从 Ozon 实时拉完整商品数据,
// 只替换用户指定字段(FieldUpdater),其他字段保留 Ozon 当前值
// project_memory 硬约束:必须过滤 SKIP_ATTR_IDS,避免重复字段错误

const SKIP_ATTR_IDS = new Set([4194, 4195, 4497, 9454, 9455, 9456, 23536]);

// 从 Ozon 实时拉取完整商品数据,根据 updateFields 替换指定字段,构建 /v3/product/import 的 payload
// 流程:
//   1. /v3/product/info/list 拿 price/old_price/min_price/vat 等顶层字段
//   2. /v4/product/info/attributes 拿 weight/dims/images/attributes/type_id/desc_cat_id
//   3. 转换 attributes:过滤 SKIP_ATTR_IDS,用 {complex_id, id, values:[{value}]} 格式
//   4. 构建 OPI v3 item(保留 Ozon 实时值)
//   5. 根据 updateFields 逐个调用 FieldUpdater 替换字段
//   6. min_price 仅当 < price 时才传(避免"最低价格应低于价格"错误)
// 返回: opiItem(可直接塞进 {items:[opiItem]} 调 productImport)
export async function buildProductUpdatePayload(store, offerId, updateFields, newValues, applyFieldUpdaters) {
  // Step 1: /v3/product/info/list 拿顶层字段
  const pInfoResp = await productInfoList(store, [offerId]);
  const pInfo = pInfoResp?.items?.[0];
  if (!pInfo) {
    throw new ApiError(ErrorCode.RESOURCE_NOT_FOUND, `Ozon 未查到商品 offer_id=${offerId}`);
  }
  const productId = Number(pInfo.id);
  if (!productId) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `商品 ${offerId} 无 product_id,可能尚未创建`);
  }

  // Step 2: /v4/product/info/attributes 拿 weight/dims/images/attributes/type_id/desc_cat_id
  const pAttrsResp = await productInfoAttributes(store, { product_id: [productId] });
  const pAttrs = pAttrsResp?.result?.[0];
  if (!pAttrs) {
    throw new ApiError(ErrorCode.RESOURCE_NOT_FOUND, `Ozon 未查到商品属性 product_id=${productId}`);
  }

  // Step 3: 转换 attributes(过滤 SKIP_ATTR_IDS)
  const attributes = [];
  let skippedCount = 0;
  for (const a of pAttrs.attributes || []) {
    const attrId = Number(a.id);
    if (SKIP_ATTR_IDS.has(attrId)) {
      skippedCount++;
      continue;
    }
    const vals = (a.values || [])
      .filter((v) => v.value != null && v.value !== '')
      .map((v) => ({ value: String(v.value) }));
    if (vals.length === 0) continue;
    attributes.push({
      complex_id: Number(a.complex_id) || 0,
      id: attrId,
      values: vals,
    });
  }
  logger.debug(
    { offerId, productId, attrCount: attributes.length, skippedCount },
    'buildProductUpdatePayload: attributes 转换完成'
  );

  // Step 4: 构建 OPI v3 item(保留 Ozon 实时值)
  // 注意:price 必须从顶层取,不是 .price.price(否则会 undefined 触发"价格不能为负数")
  const price = String(pInfo.price || '0');
  const oldPrice = String(pInfo.old_price || pInfo.price || '0');
  const minPrice = pInfo.min_price ? String(pInfo.min_price) : null;

  const opiItem = {
    name: String(pInfo.name || ''),
    offer_id: String(pInfo.offer_id),
    price,
    old_price: oldPrice,
    currency_code: pInfo.currency_code || 'RUB',
    vat: String(pInfo.vat ?? '0'),
    weight: Number(pAttrs.weight) > 0 ? Math.round(Number(pAttrs.weight)) : 100,
    weight_unit: pAttrs.weight_unit || 'g',
    depth: Number(pAttrs.depth) > 0 ? Math.round(Number(pAttrs.depth)) : 100,
    width: Number(pAttrs.width) > 0 ? Math.round(Number(pAttrs.width)) : 100,
    height: Number(pAttrs.height) > 0 ? Math.round(Number(pAttrs.height)) : 100,
    dimension_unit: pAttrs.dimension_unit || 'mm',
    images: (pAttrs.images || []).filter(Boolean),
    attributes,
  };
  if (pAttrs.primary_image) opiItem.primary_image = String(pAttrs.primary_image);
  if (pAttrs.color_image) opiItem.color_image = String(pAttrs.color_image);
  if (Number(pAttrs.type_id) > 0) opiItem.type_id = Number(pAttrs.type_id);
  if (Number(pAttrs.description_category_id) > 0) opiItem.description_category_id = Number(pAttrs.description_category_id);
  if (pInfo.video_url) opiItem.video_url = String(pInfo.video_url);
  if (pInfo.video_cover) opiItem.video_cover = String(pInfo.video_cover);
  // min_price 仅当存在且 < price 时才传(避免"最低价格应低于价格"错误)
  if (minPrice && Number(minPrice) > 0 && Number(minPrice) < Number(price)) {
    opiItem.min_price = minPrice;
  }

  // Step 5: 应用 FieldUpdater 替换用户指定字段
  if (Array.isArray(updateFields) && updateFields.length > 0) {
    if (typeof applyFieldUpdaters !== 'function') {
      throw new ApiError(ErrorCode.VALIDATION_ERROR, 'applyFieldUpdaters 未提供');
    }
    applyFieldUpdaters(pInfo, pAttrs, opiItem, updateFields, newValues || {});
  }

  return opiItem;
}

// ═══ 卖家评级-错误指数(2026-11-03,店铺健康页)═══════════════════
// 文档:docs/ozon-api/10-卖家信息与评级.md + docs/店铺健康页面-功能设计.md
// /v1/rating/index/fbs/info —— 获取错误指数汇总(FBS/rFBS),无请求体
// 响应: { index, period_from, period_to, processing_costs_sum, currency_code,
//         defects: [{ date, index_by_date, processing_costs_sum_by_date }] }
export function ratingIndexFbsInfo(store) {
  return call(store, '/v1/rating/index/fbs/info', {});
}

// /v1/rating/index/fbs/posting/list —— 影响错误指数的货件列表(游标分页)
// 请求: { cursor?, filter: { date_from, date_to, posting_numbers? }, limit(必填) }
// 响应: { cursor, has_next, errors: [{ posting_number, posting_error_type,
//         delivery_schema, error_at, index, has_grace_status, charge_percent,
//         charge_price, charge_price_currency_code, product_price,
//         product_price_currency_code }] }
// 注意: Ozon 按 protobuf Timestamp 校验日期,纯日期(如 2026-09-26)会 400,
//       必须传 RFC3339。date_from 取当日 00:00:00Z(包含),date_to 取次日
//       00:00:00Z(排他上界,确保覆盖 dateTo 全天)。
function toOzonTimestamp(date, endExclusive = false) {
  const s = String(date);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    if (endExclusive) {
      const d = new Date(`${s}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString();
    }
    return `${s}T00:00:00Z`;
  }
  return s;
}

export function ratingIndexFbsPostingList(
  store,
  { dateFrom, dateTo, cursor, limit = 100, postingNumbers } = {}
) {
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `limit 必须为 1~1000 的整数,收到: ${limit}`);
  }
  const filter = {
    date_from: toOzonTimestamp(dateFrom),
    date_to: toOzonTimestamp(dateTo, true),
  };
  if (postingNumbers?.length) filter.posting_numbers = postingNumbers;
  const body = { filter, limit: n };
  if (cursor) body.cursor = cursor;
  return call(store, '/v1/rating/index/fbs/posting/list', body);
}
