// 价格管理 DAO(2026-09,商品维度定价基准)
// 表结构见 schema.sql op_product_price_cache / op_price_change_log;
// 设计文档: docs/价格管理-概要设计.md
// 关键语义:
//   - op_product_price_cache 以 sku 为唯一键(Ozon SKU 全局唯一,用户确认),手动同步全量覆盖
//   - 采购价/重量存 product_data_cache.custom_purchase_price / custom_weight_g(与商品列表共用)
//   - 利润/利润率/建议价不在库里计算,由 services/profit-estimator.js 统一(排序场景在 SQL 内联同款公式)
import { db } from '../../index.js';
import { buildOglDeliverySql } from '../../../services/ogl-freight.js';
import { VAT_RATE } from '../../../services/profit-estimator.js';

function nowIso() {
  return new Date().toISOString();
}

// 价格管理 SQL 内联公式(与 services/profit-estimator.js 单点一致)
// 价格管理默认 OGL:配送走分档费率,电子服务费按售价×2%(15~200₽)折算;
// @rate = RUB→CNY 汇率,缺失时服务费按 0(与 estimateProfit 的 rubCnyRate 缺失行为一致)。
function buildPriceExpressions(includeVat = false) {
  const WEIGHT = `CAST(COALESCE(pdc.custom_weight_g, json_extract(pac.attributes_data, '$.weight')) AS REAL)`;
  // 与 estimateDeliveryCny 一致:结果保留 2 位,避免 SQL 浮点尾数进入利润
  const DELIVERY = `ROUND(${buildOglDeliverySql(WEIGHT, 'c.price', '@db', '@dg')}, 2)`;
  const SERVICE_FEE = `CASE WHEN c.price IS NOT NULL AND @rate IS NOT NULL AND @rate > 0
      THEN ROUND(MAX(15.0, MIN(200.0, (c.price / @rate) * 0.02)) * @rate, 2)
      ELSE 0 END`;
  const COMMISSION = `CASE WHEN c.price IS NOT NULL THEN ROUND(c.price * @cr, 2) END`;
  // 同时产出无 VAT / 有 VAT 两套口径(2026-12-14 用户要求页面并列展示)
  const VAT = `ROUND(c.price * ${VAT_RATE}, 2)`;
  const COST_WITH_VAT = `ROUND(pdc.custom_purchase_price + ${VAT}, 2)`;
  const NO_VAT_PROFIT = `CASE WHEN c.price IS NOT NULL AND pdc.custom_purchase_price IS NOT NULL THEN
      ROUND(c.price * (1 - @cr)
        - CASE WHEN ${WEIGHT} IS NOT NULL THEN ${DELIVERY} ELSE 0 END
        - ${SERVICE_FEE}
        - pdc.custom_purchase_price, 2)
    END`;
  const VAT_PROFIT = `CASE WHEN ${NO_VAT_PROFIT} IS NOT NULL THEN ROUND(${NO_VAT_PROFIT} - ${VAT}, 2) END`;
  const NO_VAT_RATE_COST = `CASE WHEN ${NO_VAT_PROFIT} IS NOT NULL AND pdc.custom_purchase_price > 0 THEN
      ROUND(${NO_VAT_PROFIT} / pdc.custom_purchase_price * 100, 2) END`;
  const VAT_RATE_COST = `CASE WHEN ${VAT_PROFIT} IS NOT NULL AND ${COST_WITH_VAT} > 0 THEN
      ROUND(${VAT_PROFIT} / ${COST_WITH_VAT} * 100, 2) END`;
  const PROFIT = includeVat ? VAT_PROFIT : NO_VAT_PROFIT;
  const RATE_COST = includeVat ? VAT_RATE_COST : NO_VAT_RATE_COST;
  const RATE_SALE = `CASE WHEN ${PROFIT} IS NOT NULL AND c.price > 0 THEN
      ROUND(${PROFIT} / c.price * 100, 2) END`;
  return {
    WEIGHT, DELIVERY, SERVICE_FEE, COMMISSION, VAT, COST_WITH_VAT,
    NO_VAT_PROFIT, VAT_PROFIT, NO_VAT_RATE_COST, VAT_RATE_COST,
    PROFIT, RATE_COST, RATE_SALE,
  };
}

// ── 价格缓存 ────────────────────────────────────────────────

// 批量 upsert(v5+v3 同步结果)
export function upsertPriceCacheRows(rows) {
  if (!rows || !rows.length) return 0;
  const stmt = db.prepare(
    `INSERT INTO op_product_price_cache (
       sku, store_id, product_id, offer_id, price, old_price, min_price, currency_code,
       sales_percent_fbs, market_min_price_rub, price_index_color, name, image, raw_json, synced_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sku) DO UPDATE SET
       store_id = excluded.store_id,
       product_id = excluded.product_id,
       offer_id = excluded.offer_id,
       price = excluded.price,
       old_price = excluded.old_price,
       min_price = excluded.min_price,
       currency_code = excluded.currency_code,
       sales_percent_fbs = excluded.sales_percent_fbs,
       market_min_price_rub = excluded.market_min_price_rub,
       price_index_color = excluded.price_index_color,
       name = CASE WHEN excluded.name IS NOT NULL THEN excluded.name ELSE op_product_price_cache.name END,
       image = CASE WHEN excluded.image IS NOT NULL THEN excluded.image ELSE op_product_price_cache.image END,
       raw_json = excluded.raw_json,
       synced_at = excluded.synced_at`
  );
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      stmt.run(
        String(r.sku), r.storeId, r.productId ?? null, r.offerId ?? null,
        r.price ?? null, r.oldPrice ?? null, r.minPrice ?? null, r.currencyCode ?? 'CNY',
        r.salesPercentFbs ?? null, r.marketMinPriceRub ?? null, r.priceIndexColor ?? null,
        r.name ?? null, r.image ?? null, r.rawJson ?? null, r.syncedAt ?? nowIso()
      );
      n++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return n;
}

export function getPriceCacheBySku(sku) {
  return db.prepare(`SELECT * FROM op_product_price_cache WHERE sku = ?`).get(String(sku)) || null;
}

// 本地 product_id → sku/name/image 映射(同步映射源,零 API 调用)
// product_data_cache.data 即 v3 商品对象:$.id = product_id
// 图片与订单页同口径:primary_image[0] 优先,images[0] 兜底(主图≠images 首图,实测有差异)
// 实测六店铺 13071 商品 100% 有 $.id,可完全替代 v3 反查
export function getLocalProductIdMap(storeId) {
  return db
    .prepare(
      `SELECT CAST(json_extract(data, '$.id') AS INTEGER) AS pid, sku,
              json_extract(data, '$.name') AS name,
              COALESCE(json_extract(data, '$.primary_image[0]'), json_extract(data, '$.images[0]')) AS image
       FROM product_data_cache
       WHERE store_id = ? AND json_extract(data, '$.id') IS NOT NULL`
    )
    .all(storeId);
}

// SKU 自定义值(改价校验用):采购价 + 重量(custom_weight_g > attributes 兜底)
export function getSkuCustoms(sku) {
  return (
    db
      .prepare(
        `SELECT pdc.sku,
                pdc.custom_purchase_price AS custom_purchase_price,
                CAST(COALESCE(pdc.custom_weight_g, json_extract(pac.attributes_data, '$.weight')) AS REAL) AS weight_g
         FROM product_data_cache pdc
         LEFT JOIN product_attributes_cache pac ON pac.sku = pdc.sku
         WHERE pdc.sku = ?`
      )
      .get(String(sku)) || null
  );
}

// 缓存内店铺分布(页面店铺 tab)
export function priceCacheStores() {
  return db
    .prepare(
      `SELECT c.store_id AS storeId, COUNT(*) AS count, MAX(c.synced_at) AS lastSyncedAt
       FROM op_product_price_cache c
       JOIN product_data_cache pdc ON pdc.sku = c.sku
       GROUP BY c.store_id ORDER BY count DESC`
    )
    .all();
}

// ── 商品列表(核心查询:价格缓存 × 商品自定义值 × 订单聚合) ──
// 利润公式与 services/profit-estimator.js 完全一致(佣金率/配送参数由调用方注入,单点维护)
export function listPriceProducts(params) {
  const {
    storeId, keyword, purchaseSet, weightSet,
    profitRateMin, profitRateMax,
    hasSales, lastOrderRange,
    sort = 'profitRateCost', dir = 'asc',
    page = 1, pageSize = 20,
    commissionRate = 0.16, deliveryBase = 3.37, deliveryPerGram = 0.0281,
    rubCnyRate = null, includeVat = false,
  } = params || {};

  // 权重表达式:custom_weight_g > attributes_cache.weight(与 getWeightsByPackageIds 同款优先级)
  // 单件利润(CNY):售价×(1-佣金率) − 配送(无重量按0) − 电子服务费 − VAT − 采购价
  const {
    WEIGHT, DELIVERY, SERVICE_FEE, COMMISSION, VAT, COST_WITH_VAT,
    NO_VAT_PROFIT, VAT_PROFIT, NO_VAT_RATE_COST, VAT_RATE_COST,
    PROFIT, RATE_COST, RATE_SALE,
  } = buildPriceExpressions(includeVat);

  const where = [];
  const args = { cr: commissionRate, db: deliveryBase, dg: deliveryPerGram, rate: rubCnyRate };
  if (storeId) { where.push(`c.store_id = @storeId`); args.storeId = storeId; }
  if (keyword) {
    where.push(`(c.sku LIKE @kw OR c.name LIKE @kw OR c.offer_id LIKE @kw)`);
    args.kw = `%${keyword}%`;
  }
  if (purchaseSet === 'set') where.push(`pdc.custom_purchase_price IS NOT NULL`);
  if (purchaseSet === 'unset') where.push(`pdc.custom_purchase_price IS NULL`);
  if (weightSet === 'set') where.push(`${WEIGHT} IS NOT NULL`);
  if (weightSet === 'unset') where.push(`${WEIGHT} IS NULL`);
  if (profitRateMin != null && profitRateMin !== '') {
    where.push(`${RATE_COST} >= @rmin`); args.rmin = Number(profitRateMin);
  }
  if (profitRateMax != null && profitRateMax !== '') {
    where.push(`${RATE_COST} <= @rmax`); args.rmax = Number(profitRateMax);
  }
  // 有无销量:有过非取消订单(=有 agg 行)视为有销量
  if (hasSales === 'yes') where.push(`agg.sku IS NOT NULL`);
  if (hasSales === 'no') where.push(`agg.sku IS NULL`);
  // 上一次下单时间:按最新非取消订单的下单时间落点(14天以前含从未下单的商品)
  if (lastOrderRange === 'week') {
    where.push(`agg.last_order_at >= @since7d`);
    args.since7d = new Date(Date.now() - 7 * 86400_000).toISOString();
  }
  if (lastOrderRange === '7to14') {
    where.push(`agg.last_order_at >= @since14d AND agg.last_order_at < @since7d`);
    args.since7d = new Date(Date.now() - 7 * 86400_000).toISOString();
    args.since14d = new Date(Date.now() - 14 * 86400_000).toISOString();
  }
  if (lastOrderRange === 'over14') {
    where.push(`(agg.last_order_at < @since14d OR agg.last_order_at IS NULL)`);
    args.since14d = new Date(Date.now() - 14 * 86400_000).toISOString();
  }

  // 排序白名单(表达式与上方一致);NULL 值排最后(asc/desc 均如此,避免缺数据行淹没列表)
  const SORTS = {
    profitRateCost: RATE_COST,
    profitRateSale: RATE_SALE,
    profit: PROFIT,
    price: `c.price`,
    sales90: `COALESCE(agg.sales90, 0)`,
    refPurchase: `agg.ref_purchase_price`,
    customPurchase: `pdc.custom_purchase_price`,
    weight: WEIGHT,
    syncedAt: `c.synced_at`,
    lastPurchased: `agg.last_purchased_at`,
  };
  const sortExpr = SORTS[sort] || SORTS.profitRateCost;
  const direction = dir === 'desc' ? 'DESC' : 'ASC';

  const base = `
    FROM op_product_price_cache c
    -- 价格缓存包含已归档/下架商品;商品列表只保留在售商品(product_data_cache)
    -- 价格管理对齐商品列表口径:内连接过滤掉不在商品列表的归档 SKU(2026-12-14)
    JOIN product_data_cache pdc ON pdc.sku = c.sku
    LEFT JOIN product_attributes_cache pac ON pac.sku = c.sku
    LEFT JOIN (
      -- 总销量(剔除已取消,有无销量判断)+ 90天销量 + 参考采购价(有分摊采购金额的行,采购额/数量加权)
      --   + 最新采购订单时间 + 最新订单下单时间(不论是否有采购,上次下单筛选用)
      SELECT CAST(oi.sku AS TEXT) AS sku,
             SUM(oi.quantity) AS total_sales,
             SUM(CASE WHEN o.in_process_at >= @since90 THEN oi.quantity ELSE 0 END) AS sales90,
             SUM(CASE WHEN oi.purchase_amount > 0 THEN oi.purchase_amount ELSE 0 END)
               / NULLIF(SUM(CASE WHEN oi.purchase_amount > 0 THEN oi.quantity ELSE 0 END), 0) AS ref_purchase_price,
             MAX(CASE WHEN oi.purchase_amount > 0 THEN o.in_process_at END) AS last_purchased_at,
             MAX(o.in_process_at) AS last_order_at
      FROM op_ozon_order_item oi
      JOIN op_ozon_order o ON o.id = oi.ozon_order_id
      JOIN op_package p ON p.ozon_order_id = o.id
      WHERE p.operate_status != 'cancelled'
      GROUP BY oi.sku
    ) agg ON agg.sku = c.sku
    LEFT JOIN (
      -- 跟卖列表最新快照(价格管理页"跟卖"列;数据来自 price-watch 定时/按需采集)
      SELECT s.sku,
             s.my_price, s.seller_count, s.min_price, s.median_price, s.my_rank,
             s.is_cheapest, s.gap_pct, s.vs_median, s.status, s.fetched_at
      FROM price_watch_snapshots s
      JOIN (SELECT sku, MAX(id) AS mid FROM price_watch_snapshots GROUP BY sku) t ON s.id = t.mid
    ) pw ON pw.sku = c.sku`;
  args.since90 = new Date(Date.now() - 90 * 86400_000).toISOString();

  const cols = `
      c.sku, c.store_id AS store_id, c.product_id, c.offer_id,
      c.price, c.old_price, c.min_price, c.currency_code,
      c.sales_percent_fbs, c.market_min_price_rub, c.price_index_color,
      c.name, c.image, c.synced_at,
      pdc.custom_purchase_price, pdc.custom_purchase_price_at,
      pdc.custom_weight_g AS custom_weight,
      ${WEIGHT} AS weight_g,
      agg.sales90, agg.total_sales, agg.ref_purchase_price,
      agg.last_purchased_at, agg.last_order_at,
      pw.seller_count AS pw_seller_count, pw.min_price AS pw_min_price,
      pw.my_price AS pw_my_price,
      pw.median_price AS pw_median_price, pw.my_rank AS pw_my_rank,
      pw.is_cheapest AS pw_is_cheapest, pw.gap_pct AS pw_gap_pct,
      pw.vs_median AS pw_vs_median, pw.status AS pw_status, pw.fetched_at AS pw_fetched_at,
      ${COMMISSION} AS commission_cny,
      ${DELIVERY} AS delivery_cny,
      ${SERVICE_FEE} AS service_fee_cny,
      ${VAT} AS vat_cny,
      ${COST_WITH_VAT} AS cost_with_vat_cny,
      ${NO_VAT_PROFIT} AS no_vat_profit_cny,
      ${NO_VAT_RATE_COST} AS no_vat_profit_rate_cost,
      ${VAT_PROFIT} AS vat_profit_cny,
      ${VAT_RATE_COST} AS vat_profit_rate_cost,
      ${PROFIT} AS profit_cny,
      ${RATE_COST} AS profit_rate_cost,
      ${RATE_SALE} AS profit_rate_sale`;

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db
    .prepare(`SELECT COUNT(*) AS n ${base} ${whereSql}`)
    .get(args).n;
  const limit = Math.min(Number(pageSize) || 20, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;
  const items = db
    .prepare(
      `SELECT ${cols} ${base} ${whereSql}
       ORDER BY (${sortExpr}) IS NULL ASC, ${sortExpr} ${direction}, c.sku ASC
       LIMIT ${limit} OFFSET ${offset}`
    )
    .all(args);
  return { total, items };
}

// ── SKU 维护(采购价/重量,写 product_data_cache) ──

export function setSkuCustoms(sku, { purchasePrice, weightG } = {}) {
  const sets = [];
  const args = [];
  if (purchasePrice !== undefined) {
    sets.push(`custom_purchase_price = ?`, `custom_purchase_price_at = ?`);
    const v = purchasePrice === null || purchasePrice === '' ? null : Number(purchasePrice);
    if (v != null && (!Number.isFinite(v) || v < 0)) throw new Error('采购价必须为非负数字');
    args.push(v, nowIso());
  }
  if (weightG !== undefined) {
    sets.push(`custom_weight_g = ?`);
    const w = weightG === null || weightG === '' ? null : Number(weightG);
    if (w != null && (!Number.isFinite(w) || w <= 0)) throw new Error('重量必须为正数');
    args.push(w);
  }
  if (!sets.length) return { updated: 0 };
  args.push(String(sku));
  const r = db
    .prepare(`UPDATE product_data_cache SET ${sets.join(', ')} WHERE sku = ?`)
    .run(...args);
  return { updated: r.changes };
}

// ── 订单回填(采购价/重量默认值) ─────────────────────────
// 回填未维护的 custom_purchase_price / custom_weight_g(只填 NULL,不覆盖已维护值),两值独立取源:
//   采购价 = 最新一个有采购的订单,单件参考采购(行分摊采购额/行数量 → 包裹采购总额/包裹总数量,与 skuOrderList 同口径)
//   重量   = 最近一个"单一 SKU 且有称重"的订单,包裹称重(op_package.weight,兜底 miaoshou_package.weighing_weight)÷ 包裹总数量
//            (2026-09-18 与采购价解耦:原实现两值同源"最新有采购订单",该订单未发货无称重时
//             重量回填被挡在 rn=1,旧的有称重订单永远排不上,只能一直回退 Ozon 同步重量;
//             现重量不受采购/发货状态影响,独立往前找有称重的单;多 SKU 包裹重量无法按件归属,跳过)
// 触发:每次价格同步后执行(幂等,已维护的商品不受影响)
export function backfillCustomsFromOrders() {
  // 采购价候选:最新一个有采购的订单
  const purchases = db
    .prepare(
      `WITH tq AS (
         SELECT ozon_order_id, SUM(quantity) AS total_qty
         FROM op_ozon_order_item GROUP BY ozon_order_id
       ),
       cand AS (
         SELECT oi.sku AS sku,
                ROUND(CASE WHEN oi.purchase_amount > 0 AND oi.quantity > 0
                           THEN oi.purchase_amount / oi.quantity
                           WHEN p.total_purchase_amount > 0 AND tq.total_qty > 0
                           THEN p.total_purchase_amount / tq.total_qty END, 2) AS unit_purchase,
                ROW_NUMBER() OVER (PARTITION BY oi.sku ORDER BY o.in_process_at DESC, o.id DESC, oi.id DESC) AS rn
         FROM op_ozon_order_item oi
         JOIN op_ozon_order o ON o.id = oi.ozon_order_id
         JOIN op_package p ON p.ozon_order_id = o.id
         JOIN tq ON tq.ozon_order_id = o.id
         WHERE p.operate_status != 'cancelled'
           AND (oi.purchase_amount > 0 OR p.total_purchase_amount > 0)
       )
       SELECT sku, unit_purchase FROM cand WHERE rn = 1 AND unit_purchase IS NOT NULL`
    )
    .all();
  // 重量候选:最近一个单一SKU且有称重的订单(与采购解耦,不限有采购)
  const weights = db
    .prepare(
      `WITH tq AS (
         SELECT ozon_order_id, SUM(quantity) AS total_qty, COUNT(DISTINCT sku) AS sku_kinds
         FROM op_ozon_order_item GROUP BY ozon_order_id
       ),
       cand AS (
         SELECT oi.sku AS sku,
                ROUND(COALESCE(p.weight, mp.weighing_weight) / tq.total_qty, 2) AS unit_weight,
                ROW_NUMBER() OVER (PARTITION BY oi.sku ORDER BY o.in_process_at DESC, o.id DESC, oi.id DESC) AS rn
         FROM op_ozon_order_item oi
         JOIN op_ozon_order o ON o.id = oi.ozon_order_id
         JOIN op_package p ON p.ozon_order_id = o.id
         LEFT JOIN miaoshou_package mp ON mp.posting_number = p.logistics_no
         JOIN tq ON tq.ozon_order_id = o.id
         WHERE p.operate_status != 'cancelled'
           AND tq.sku_kinds = 1 AND tq.total_qty > 0
           AND COALESCE(p.weight, mp.weighing_weight) > 0
       )
       SELECT sku, unit_weight FROM cand WHERE rn = 1`
    )
    .all();
  const rows = new Map(); // sku -> { unit_purchase?, unit_weight? }
  for (const r of purchases) rows.set(String(r.sku), { unit_purchase: r.unit_purchase });
  for (const r of weights) {
    const k = String(r.sku);
    const cur = rows.get(k) || {};
    cur.unit_weight = r.unit_weight;
    rows.set(k, cur);
  }
  let purchase = 0;
  let weight = 0;
  const now = nowIso();
  const upP = db.prepare(
    `UPDATE product_data_cache SET custom_purchase_price = ?, custom_purchase_price_at = ?
     WHERE sku = ? AND custom_purchase_price IS NULL`
  );
  const upW = db.prepare(
    `UPDATE product_data_cache SET custom_weight_g = ? WHERE sku = ? AND custom_weight_g IS NULL`
  );
  db.exec('BEGIN');
  try {
    for (const [sku, r] of rows) {
      if (r.unit_purchase != null) purchase += upP.run(r.unit_purchase, now, sku).changes;
      if (r.unit_weight != null && r.unit_weight > 0) weight += upW.run(r.unit_weight, sku).changes;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return { skus: rows.size, purchase, weight };
}

// ── SKU 历史订单(展开行) ──

export function skuOrderList(sku, limit = 20) {
  const skuNum = Number(sku);
  if (!Number.isInteger(skuNum)) return [];
  return db
    .prepare(
      `SELECT o.posting_number, o.in_process_at, o.status, o.substatus,
              p.package_no, p.operate_status, p.purchase_status, p.is_ignored,
              p.delivered_at, p.arrived_at,
              oi.quantity, oi.price AS unit_price,
              oi.purchase_amount AS item_purchase_amount,
              p.total_purchase_amount,
              tq.total_qty AS pkg_total_qty,
              -- 包裹称重重量(g):发货扫描重量,兜底妙手称重(包裹级)
              COALESCE(p.weight, mp.weighing_weight) AS pkg_weigh_weight,
              -- 单件称重重量(g):仅单一 SKU 包裹可按件拆分(包裹称重 ÷ 包裹总数量)
              CASE WHEN tq.sku_kinds = 1 AND tq.total_qty > 0 AND COALESCE(p.weight, mp.weighing_weight) > 0
                   THEN ROUND(COALESCE(p.weight, mp.weighing_weight) / tq.total_qty, 2) END AS unit_weigh_weight,
              -- 单件采购价格:行分摊采购额/行数量 → 包裹采购总额/包裹总数量 → NULL
              CASE
                WHEN oi.purchase_amount > 0 AND oi.quantity > 0 THEN ROUND(oi.purchase_amount / oi.quantity, 2)
                WHEN p.total_purchase_amount > 0 AND tq.total_qty > 0
                  THEN ROUND(p.total_purchase_amount / tq.total_qty, 2)
                ELSE NULL
              END AS unit_ref_purchase
       FROM op_ozon_order_item oi
       JOIN op_ozon_order o ON o.id = oi.ozon_order_id
       JOIN op_package p ON p.ozon_order_id = o.id
       LEFT JOIN miaoshou_package mp ON mp.posting_number = p.logistics_no
       JOIN (SELECT ozon_order_id, SUM(quantity) AS total_qty, COUNT(DISTINCT sku) AS sku_kinds
             FROM op_ozon_order_item GROUP BY ozon_order_id) tq ON tq.ozon_order_id = o.id
       WHERE oi.sku = ?
       ORDER BY o.in_process_at DESC
       LIMIT ?`
    )
    .all(skuNum, Math.min(Number(limit) || 20, 100));
}

// ── 改价日志与限频 ─────────────────────────────────────────

// Ozon 限制:每商品每小时改价 ≤10 次
export function countPriceChangesSince(sku, sinceIso) {
  return db
    .prepare(`SELECT COUNT(*) AS n FROM op_price_change_log WHERE sku = ? AND created_at >= ?`)
    .get(String(sku), sinceIso).n;
}

export function insertPriceChangeLog(entry) {
  db.prepare(
    `INSERT INTO op_price_change_log (
       store_id, sku, product_id, old_price, new_price, old_old_price,
       currency_code, target_rate, source, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.storeId, String(entry.sku), entry.productId ?? null,
    entry.oldPrice ?? null, entry.newPrice ?? null, entry.oldOldPrice ?? null,
    entry.currencyCode ?? 'CNY', entry.targetRate ?? null,
    entry.source ?? 'target', entry.createdAt ?? nowIso()
  );
}

export function lastPriceChange(sku) {
  return db
    .prepare(`SELECT * FROM op_price_change_log WHERE sku = ? ORDER BY id DESC LIMIT 1`)
    .get(String(sku)) || null;
}

// ── 顶部统计条 ──────────────────────────────────────────────

export function priceManageSummary({
  commissionRate = 0.16,
  deliveryBase = 3.37,
  deliveryPerGram = 0.0281,
  rubCnyRate = null,
  includeVat = false,
} = {}) {
  const { WEIGHT, PROFIT, RATE_COST } = buildPriceExpressions(includeVat);
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN pdc.custom_purchase_price IS NOT NULL THEN 1 ELSE 0 END) AS purchase_set,
              SUM(CASE WHEN ${WEIGHT} IS NOT NULL THEN 1 ELSE 0 END) AS weight_set,
              SUM(CASE WHEN ${RATE_COST} IS NOT NULL AND ${RATE_COST} < 20 THEN 1 ELSE 0 END) AS low_profit
       FROM op_product_price_cache c
       JOIN product_data_cache pdc ON pdc.sku = c.sku
       LEFT JOIN product_attributes_cache pac ON pac.sku = c.sku`
    )
    .get({ cr: commissionRate, db: deliveryBase, dg: deliveryPerGram, rate: rubCnyRate });
  return {
    total: row.total || 0,
    purchaseSet: row.purchase_set || 0,
    weightSet: row.weight_set || 0,
    lowProfit: row.low_profit || 0,
  };
}
