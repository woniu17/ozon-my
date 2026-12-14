// 价格管理(2026-09,商品维度定价基准)
// 设计文档: docs/价格管理-概要设计.md
// 职责:
//   - 手动同步 Ozon 价格(本地 product_id 映射 + v5 按 id 批量并发拉取)落 op_product_price_cache
//   - 商品列表:售价/采购价/重量 → 预估利润/利润率(共享 profit-estimator,全 CNY)
//   - 维护 product_data_cache.custom_purchase_price / custom_weight_g
//   - 单品改价(/v1/product/import/prices,price + old_price×2 + min_price,限频+日志+30s回读)
import { Router } from 'express';
import config from '../config/index.js';
import { ok } from '../utils/response.js';
import logger from '../middleware/log.js';
import { db } from '../db/index.js';
import * as priceDao from '../db/dao/sqlite/price-dao.js';
import { getRubCnyRate } from '../db/dao/sqlite/accrual-dao.js';
import { enqueuePriceWatch, ensureWorker, listPriceWatchTasks } from '../services/price-watch-queue.js';
import { productInfoPricesV5, productImportPrices, productImportPricesBatch } from '../services/ozon-opi.js';
import {
  DEFAULT_COMMISSION_RATE,
  DELIVERY_BASE_CNY,
  DELIVERY_PER_G_CNY,
  estimateProfit,
  suggestPrice,
  VAT_RATE,
} from '../services/profit-estimator.js';
import { OGL_TARIFF_GROUPS } from '../services/ogl-freight.js';
import { buildPricingPreview } from '../services/pricing-preview.js';

const router = Router();

// ERP 启动时自动恢复未完成的跟卖采集任务(进程重启后 worker 不依赖手动点击入队)
ensureWorker({ profileDir: config.ozonFollowSellProfileDir });

// DAO SQL 内联公式参数(与 profit-estimator 单点一致)
// 2026-10-27:价格管理默认 OGL(后续订单均为 OGL 配送),SQL 走 OGL 分档费率,@db/@dg 仅作越界回退
const ESTIMATOR_PARAMS = {
  commissionRate: DEFAULT_COMMISSION_RATE,
  deliveryBase: DELIVERY_BASE_CNY,
  deliveryPerGram: DELIVERY_PER_G_CNY,
  oglTariffGroups: OGL_TARIFF_GROUPS,
  freightModel: 'ogl',
};

// 预览接口单次最多行数(价格管理一页 ≤100;扫描发货一次 50 个包裹可含多商品行)
const PREVIEW_MAX_ITEMS = 500;
// Ozon 限频:每商品每小时改价 ≤10 次
const PRICE_UPDATE_HOURLY_LIMIT = 10;
// 改价提交后延迟回读校验(价格生效是异步的,参考入库轮询经验)
const PRICE_REREAD_DELAY_MS = 30_000;

function resolveStore(storeId) {
  return (config.loadStores() || []).find((s) => s.id === storeId) || null;
}

// v5 批量拉取参数(实测 2026-09-18:per-item 成本恒定 ~86ms,limit=1000 单页 87s 导致同步挂起;
// 200/批 × 并发4 全店约 1 分钟,且单请求远低于 undici 60s 超时)
const SYNC_BATCH_SIZE = 200;
const SYNC_CONCURRENCY = 4;

// ── 价格同步(手动):本地 product_id 映射 → v5 按 id 批量并发拉 → 落缓存 ──
router.post('/admin/api/price-manage/prices/sync', async (req, res, next) => {
  try {
    const { storeId } = req.body || {};
    const store = resolveStore(storeId);
    if (!store) return res.status(400).json({ ok: false, message: `店铺 ${storeId} 不存在或未配置凭据` });

    const started = Date.now();
    const syncedAt = new Date().toISOString();

    // 映射源:本地 product_data_cache(data JSON 的 $.id 即 product_id),零 API 调用
    // 语义:价格管理面向本系统商品;不在本地商品缓存的商品不参与(也无采购价/重量可维护)
    const local = priceDao.getLocalProductIdMap(store.id);
    if (!local.length) {
      return res.json(ok({
        storeId, count: 0, localTotal: 0, fetched: 0, failedBatches: 0, unmapped: 0,
        durationMs: Date.now() - started,
        note: '该店铺本地无商品记录,请先在商品列表同步商品后再同步价格',
      }));
    }

    // 并发拉 v5:按本地 product_id 分批(失败批次计数,不中断整体)
    const queue = [...local];
    const v5Items = [];
    let failedBatches = 0;
    const worker = async () => {
      while (queue.length) {
        const batch = queue.splice(0, SYNC_BATCH_SIZE);
        try {
          const resp = await productInfoPricesV5(store, {
            productIds: batch.map((x) => x.pid),
            limit: batch.length,
          });
          v5Items.push(...(resp?.items || []));
        } catch (e) {
          failedBatches++;
          logger.warn({ storeId, batchSize: batch.length, err: e?.message }, '[price-sync] 批次拉取失败');
        }
      }
    };
    const workers = Array.from({ length: Math.min(SYNC_CONCURRENCY, Math.ceil(local.length / SYNC_BATCH_SIZE)) }, worker);
    await Promise.all(workers);

    // 组装落库行(仅能映射到本地 sku 的商品)
    const map = new Map(local.map((x) => [x.pid, x]));
    const rows = [];
    for (const it of v5Items) {
      const m = map.get(it.product_id);
      if (!m) continue;
      rows.push({
        sku: m.sku,
        storeId: store.id,
        productId: it.product_id,
        offerId: it.offer_id ?? null,
        price: it.price?.price ?? null,
        oldPrice: it.price?.old_price ?? null,
        minPrice: it.price?.min_price ?? null,
        currencyCode: it.price?.currency_code || 'CNY',
        salesPercentFbs: it.commissions?.sales_percent_fbs ?? null,
        marketMinPriceRub: it.price_indexes?.ozon_index_data?.min_price ?? null,
        priceIndexColor: it.price_indexes?.color_index ?? null,
        name: m.name,
        image: m.image,
        rawJson: JSON.stringify(it),
        syncedAt,
      });
    }
    const count = priceDao.upsertPriceCacheRows(rows);
    // 同步后回填:有订单的商品用"最新一个有采购的订单"填默认采购价/称重重量(只填未维护的)
    const backfill = priceDao.backfillCustomsFromOrders();
    const durationMs = Date.now() - started;
    logger.info({ storeId, localTotal: local.length, fetched: v5Items.length, mapped: rows.length, failedBatches, backfill, durationMs }, '[price-sync] 同步完成');
    res.json(ok({
      storeId, count,
      localTotal: local.length,
      fetched: v5Items.length,
      unmapped: local.length - rows.length,
      failedBatches,
      backfill,
      durationMs,
    }));
  } catch (e) {
    next(e);
  }
});

// ── 店铺分布(页面店铺 tab) ──
router.get('/admin/api/price-manage/stores', (_req, res) => {
  res.json(ok(priceDao.priceCacheStores()));
});

// ── 价格/利润统一预览(价格管理 / 采购调价 / H5 / 安卓共用) ──
// 唯一公式源:services/pricing-preview.js → profit-estimator/ogl-freight。
// 价格管理调用方必须显式传 tplIntegrationType='ozon_outsourced';采购弹窗传订单实际配送方式。
router.post('/admin/api/price-manage/preview', (req, res, next) => {
  try {
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : null;
    if (!items || items.length === 0) {
      return res.status(400).json({ ok: false, message: 'items 必填且不能为空' });
    }
    if (items.length > PREVIEW_MAX_ITEMS) {
      return res.status(400).json({ ok: false, message: `items 最多 ${PREVIEW_MAX_ITEMS} 行` });
    }
    const startedAt = Date.now();
    const rateInfo = getRubCnyRate();
    const result = buildPricingPreview({
      items,
      deliveryMethodName: b.deliveryMethodName || null,
      tplIntegrationType: b.tplIntegrationType || null,
      rubCnyRate: rateInfo?.rate || null,
      includeVat: b.includeVat === true || b.includeVat === '1',
    });
    const errors = result.items.filter((it) => it.error).length;
    logger.info(
      { items: items.length, errors, hasPackage: !!result.package, durationMs: Date.now() - startedAt },
      '[price-preview]'
    );
    res.json(ok(result));
  } catch (e) {
    logger.warn({ err: e?.message }, '[price-preview] failed');
    next(e);
  }
});

// ── 筛选批量改价(VAT 口径,2026-12-14) ──
// dryRun 默认 true;执行必须 confirm=true;单批上限 200。
const BATCH_MAX_ITEMS = 200;
const BATCH_CHUNK = 100;

function normalizePriceFilters(q = {}) {
  return {
    storeId: q.storeId || undefined,
    keyword: (q.keyword || '').trim() || undefined,
    purchaseSet: ['set', 'unset'].includes(q.purchaseSet) ? q.purchaseSet : undefined,
    weightSet: ['set', 'unset'].includes(q.weightSet) ? q.weightSet : undefined,
    profitRateMin: q.profitRateMin || undefined,
    profitRateMax: q.profitRateMax || undefined,
    hasSales: ['yes', 'no'].includes(q.hasSales) ? q.hasSales : undefined,
    lastOrderRange: ['week', '7to14', 'over14'].includes(q.lastOrderRange) ? q.lastOrderRange : undefined,
  };
}

function fetchBatchRows(filters, rate) {
  const base = {
    ...filters,
    ...ESTIMATOR_PARAMS,
    rubCnyRate: rate,
    includeVat: true,
    page: 1,
    pageSize: 100,
    sort: 'profitRateCost',
    dir: 'asc',
  };
  const first = priceDao.listPriceProducts(base);
  if (first.total > BATCH_MAX_ITEMS) return { matched: first.total, rows: [] };
  let rows = first.items || [];
  if (first.total > 100) {
    const second = priceDao.listPriceProducts({ ...base, page: 2 });
    rows = rows.concat(second.items || []);
  }
  return { matched: first.total, rows };
}

function buildBatchPlan(rows, targetRate, rate, since) {
  const items = [];
  for (const row of rows) {
    const sku = row.sku;
    const price = Number(row.price) || 0;
    const purchase = Number(row.custom_purchase_price) || 0;
    const weightG = row.weight_g != null ? Number(row.weight_g) : null;
    const productId = row.product_id;
    let skipReason = null;
    if (!(purchase > 0)) skipReason = 'no_purchase';
    else if (!(weightG > 0)) skipReason = 'no_weight';
    else if (!productId) skipReason = 'no_product_id';

    let suggestedPrice = null;
    let newProfit = null;
    let newRateCost = null;
    let newNoVatProfit = null;
    let newNoVatRateCost = null;
    let newVatProfit = null;
    let newVatRateCost = null;
    let newVat = null;
    let newCostWithVat = null;
    let increasePct = null;
    if (!skipReason) {
      const raw = suggestPrice({
        purchaseCny: purchase,
        weightG,
        targetRate,
        tplIntegrationType: 'ozon_outsourced',
        rubCnyRate: rate,
        includeVat: true,
      });
      if (raw == null) skipReason = 'no_solution';
      else {
        suggestedPrice = Math.ceil(raw);
        if (suggestedPrice === price) skipReason = 'no_change';
        else if (priceDao.countPriceChangesSince(sku, since) >= PRICE_UPDATE_HOURLY_LIMIT) skipReason = 'rate_limited';
        else {
          const est = estimateProfit({
            amountCny: suggestedPrice,
            purchaseCny: purchase,
            weightG,
            tplIntegrationType: 'ozon_outsourced',
            rubCnyRate: rate,
          });
          newVat = Math.round(suggestedPrice * VAT_RATE * 100) / 100;
          newCostWithVat = Math.round((purchase + newVat) * 100) / 100;
          newProfit = Math.round(((Number(est.profit) || 0) - newVat) * 100) / 100;
          newRateCost = newCostWithVat > 0 ? Math.round((newProfit / newCostWithVat) * 10000) / 100 : null;
          newNoVatProfit = Math.round((Number(est.profit) || 0) * 100) / 100;
          newNoVatRateCost = purchase > 0 ? Math.round((newNoVatProfit / purchase) * 10000) / 100 : null;
          newVatProfit = newProfit;
          newVatRateCost = newRateCost;
          increasePct = price > 0 ? Math.round((suggestedPrice / price - 1) * 10000) / 100 : null;
        }
      }
    }

    items.push({
      sku,
      storeId: row.store_id,
      productId,
      offerId: row.offer_id,
      currencyCode: row.currency_code || 'CNY',
      price,
      purchase,
      weightG,
      vat: row.vat_cny,
      costWithVat: row.cost_with_vat_cny,
      currentProfit: row.profit_cny,
      currentRateCost: row.profit_rate_cost,
      suggestedPrice,
      increasePct,
      newVat,
      newCostWithVat,
      newProfit,
      newRateCost,
      newNoVatProfit,
      newNoVatRateCost,
      newVatProfit,
      newVatRateCost,
      currentNoVatProfit: row.no_vat_profit_cny,
      currentNoVatRateCost: row.no_vat_profit_rate_cost,
      currentVatProfit: row.vat_profit_cny,
      currentVatRateCost: row.vat_profit_rate_cost,
      action: skipReason ? 'skip' : 'update',
      skipReason,
      _oldPrice: price,
      _oldOldPrice: row.old_price,
      _salesPercentFbs: row.sales_percent_fbs,
      _marketMinPriceRub: row.market_min_price_rub,
    });
  }
  return items;
}

router.post('/admin/api/price-manage/batch-price-change', async (req, res, next) => {
  try {
    const body = req.body || {};
    const filters = normalizePriceFilters(body.filters || {});
    const targetRate = Number(body.targetRate);
    const dryRun = body.dryRun !== false;
    const confirm = body.confirm === true;
    if (!Number.isFinite(targetRate) || targetRate <= 0 || targetRate >= 2.818) {
      return res.status(400).json({ ok: false, message: '目标成本利润率必须在 0~281.8% 之间' });
    }
    if (!dryRun && !confirm) {
      return res.status(400).json({ ok: false, message: '执行批量改价必须 confirm=true' });
    }
    const rate = getRubCnyRate()?.rate || null;
    if (!rate) return res.status(400).json({ ok: false, message: '缺少 RUB→CNY 汇率，无法按 VAT 口径计算' });

    const { matched, rows } = fetchBatchRows(filters, rate);
    if (matched > BATCH_MAX_ITEMS) {
      return res.status(400).json({
        ok: false,
        code: 'BATCH_TOO_LARGE',
        matched,
        message: `匹配 ${matched} 个 SKU，超过单批上限 ${BATCH_MAX_ITEMS}，请缩小筛选范围`,
      });
    }
    const since = new Date(Date.now() - 3600_000).toISOString();
    const plan = buildBatchPlan(rows, targetRate, rate, since);
    if (dryRun) {
      const items = plan.map(({ _oldPrice, _oldOldPrice, _salesPercentFbs, _marketMinPriceRub, ...rest }) => rest);
      return res.json(ok({ matched, limit: BATCH_MAX_ITEMS, dryRun: true, items }));
    }

    // ── 执行 ──
    const startedAt = Date.now();
    const resultItems = [];
    const eligible = [];
    for (const item of plan) {
      if (item.action !== 'update') {
        resultItems.push({ sku: item.sku, status: 'skipped', reason: item.skipReason, price: item.price });
        continue;
      }
      const recent = priceDao.countPriceChangesSince(item.sku, since);
      if (recent >= PRICE_UPDATE_HOURLY_LIMIT) {
        resultItems.push({ sku: item.sku, status: 'skipped', reason: 'rate_limited', price: item.price });
        continue;
      }
      eligible.push(item);
    }

    let updated = 0;
    let failed = 0;
    for (let start = 0; start < eligible.length; start += BATCH_CHUNK) {
      const chunk = eligible.slice(start, start + BATCH_CHUNK);
      const byStore = new Map();
      for (const item of chunk) {
        if (!byStore.has(item.storeId)) byStore.set(item.storeId, []);
        byStore.get(item.storeId).push(item);
      }
      for (const [storeId, storeItems] of byStore) {
        const store = resolveStore(storeId);
        if (!store) {
          for (const item of storeItems) {
            failed += 1;
            resultItems.push({ sku: item.sku, status: 'failed', reason: 'store_not_found', price: item.price });
          }
          continue;
        }
        let resp;
        try {
          resp = await productImportPricesBatch(
            store,
            storeItems.map((item) => ({
              productId: item.productId,
              price: item.suggestedPrice,
              oldPrice: Math.round(item.suggestedPrice * 2 * 100) / 100,
              minPrice: item.suggestedPrice,
              currencyCode: item.currencyCode,
            }))
          );
        } catch (e) {
          for (const item of storeItems) {
            failed += 1;
            resultItems.push({ sku: item.sku, status: 'failed', reason: e.message || 'ozon_call_failed', price: item.price });
          }
          continue;
        }
        const results = Array.isArray(resp?.result) ? resp.result : (resp?.result ? [resp.result] : []);
        const byProduct = new Map(results.map((r) => [Number(r.product_id), r]));
        const byOffer = new Map(results.filter((r) => r.offer_id).map((r) => [String(r.offer_id), r]));
        for (const item of storeItems) {
          const r = byProduct.get(Number(item.productId)) || (item.offerId ? byOffer.get(String(item.offerId)) : null);
          if (r?.updated === true) {
            const oldPrice = item._oldPrice;
            const oldOldPrice = item._oldOldPrice;
            const newPrice = item.suggestedPrice;
            priceDao.insertPriceChangeLog({
              storeId: item.storeId,
              sku: item.sku,
              productId: item.productId,
              oldPrice,
              newPrice,
              oldOldPrice,
              currencyCode: item.currencyCode,
              targetRate,
              source: 'batch',
            });
            priceDao.upsertPriceCacheRows([{
              sku: item.sku,
              storeId: item.storeId,
              productId: item.productId,
              offerId: item.offerId,
              price: newPrice,
              oldPrice: Math.round(newPrice * 2 * 100) / 100,
              minPrice: newPrice,
              currencyCode: item.currencyCode,
              salesPercentFbs: item._salesPercentFbs,
              marketMinPriceRub: item._marketMinPriceRub,
            }]);
            updated += 1;
            resultItems.push({ sku: item.sku, status: 'updated', price: newPrice, oldPrice });
          } else {
            failed += 1;
            const errMsg = r?.errors?.map((e) => `${e.code}:${e.message}`).join('; ') || 'Ozon 未确认 updated=true';
            resultItems.push({ sku: item.sku, status: 'failed', reason: errMsg, price: item.price });
          }
        }
      }
    }

    const skipped = resultItems.filter((r) => r.status === 'skipped').length;
    logger.info(
      { matched, updated, failed, skipped, targetRate, filters, durationMs: Date.now() - startedAt },
      '[batch-price]'
    );
    res.json(ok({ matched, limit: BATCH_MAX_ITEMS, dryRun: false, updated, failed, skipped, items: resultItems }));
  } catch (e) {
    logger.warn({ err: e?.message }, '[batch-price] failed');
    next(e);
  }
});

// ── 商品列表(筛选/排序/分页) ──
router.get('/admin/api/price-manage/list', (req, res) => {
  const q = req.query;
  res.json(ok(priceDao.listPriceProducts({
    storeId: q.storeId || undefined,
    keyword: (q.keyword || '').trim() || undefined,
    purchaseSet: ['set', 'unset'].includes(q.purchaseSet) ? q.purchaseSet : undefined,
    weightSet: ['set', 'unset'].includes(q.weightSet) ? q.weightSet : undefined,
    profitRateMin: q.profitRateMin || undefined,
    profitRateMax: q.profitRateMax || undefined,
    hasSales: ['yes', 'no'].includes(q.hasSales) ? q.hasSales : undefined,
    lastOrderRange: ['week', '7to14', 'over14'].includes(q.lastOrderRange) ? q.lastOrderRange : undefined,
    sort: q.sort || undefined,
    dir: q.dir || undefined,
    page: q.page || 1,
    pageSize: q.pageSize || 20,
    ...ESTIMATOR_PARAMS,
    rubCnyRate: getRubCnyRate()?.rate || null,
    includeVat: q.vat === '1' || q.vat === 'true',
  })));
});

// ── 跟卖列表信息(价格管理页) ─────────────────────────────
// 采集队列任务状态(前端轮询:pending/running/ok/failed + 失败原因)
// 注意:必须定义在 /price-watch/:sku 之前,否则 "tasks" 会被当作 :sku 参数匹配
router.get('/admin/api/price-manage/price-watch/tasks', (_req, res) => {
  try {
    return res.json(ok(listPriceWatchTasks(100)));
  } catch (e) {
    logger.warn({ err: e.message }, '[price-manage] price-watch tasks failed');
    next(e);
  }
});

// 单 SKU 最新快照 + 近 30 天历史(与 price-watch/detail 同口径,供展开行渲染)
router.get('/admin/api/price-manage/price-watch/:sku', (req, res, next) => {
  try {
    const sku = String(req.params.sku || '').trim();
    if (!/^\d+$/.test(sku)) return res.status(400).json({ ok: false, error: 'sku 非法' });
    const latest = db
      .prepare(`SELECT * FROM price_watch_snapshots WHERE sku = ? ORDER BY id DESC LIMIT 1`)
      .get(sku);
    if (latest?.sellers) {
      try { latest.sellers = JSON.parse(latest.sellers); } catch { latest.sellers = []; }
    }
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 30));
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const history = db
      .prepare(
        `SELECT id, my_price, seller_count, min_price, median_price, my_rank, is_cheapest,
                gap_abs, gap_pct, vs_median, status, fetched_at
         FROM price_watch_snapshots WHERE sku = ? AND fetched_at >= ? ORDER BY id DESC LIMIT 200`
      )
      .all(sku, since);
    return res.json(ok({ latest: latest || null, history }));
  } catch (e) {
    logger.warn({ err: e.message }, '[price-manage] price-watch detail failed');
    next(e);
  }
});

// 按需采集跟卖列表 → 入队异步处理(不再同步等待,后台 worker 串行采集,
// profile 被占用时自动重试;前端轮询 /price-watch/tasks 查看进度)
router.post('/admin/api/price-manage/price-watch/fetch', async (req, res, next) => {
  try {
    const sku = String(req.body?.sku || '').trim();
    if (!/^\d+$/.test(sku)) return res.status(400).json({ ok: false, error: 'sku 非法' });
    const r = enqueuePriceWatch(sku, { profileDir: config.ozonFollowSellProfileDir });
    if (r.status === 'error') {
      return res.status(400).json({ ok: false, error: r.error || '入队失败' });
    }
    return res.json(ok({ sku, status: r.status }));
  } catch (e) {
    logger.warn({ err: e.message }, '[price-manage] price-watch enqueue failed');
    next(e);
  }
});

// ── 顶部统计条 ──
router.get('/admin/api/price-manage/summary', (req, res) => {
  res.json(
    ok(
      priceDao.priceManageSummary({
        ...ESTIMATOR_PARAMS,
        rubCnyRate: getRubCnyRate()?.rate || null,
        includeVat: req.query.vat === '1' || req.query.vat === 'true',
      })
    )
  );
});

// ── 维护采购价/重量(写 product_data_cache 自定义列) ──
router.put('/admin/api/price-manage/sku/:sku', (req, res, next) => {
  try {
    const { sku } = req.params;
    const { purchasePrice, weightG } = req.body || {};
    if (purchasePrice === undefined && weightG === undefined) {
      return res.status(400).json({ ok: false, message: '未提供要更新的字段(purchasePrice/weightG)' });
    }
    const r = priceDao.setSkuCustoms(sku, { purchasePrice, weightG });
    if (r.updated === 0) {
      return res.status(404).json({ ok: false, message: `SKU ${sku} 无本地商品记录(需先在商品列表同步该商品)` });
    }
    res.json(ok(r));
  } catch (e) {
    if (/必须为/.test(e?.message || '')) return res.status(400).json({ ok: false, message: e.message });
    next(e);
  }
});

// ── SKU 历史订单(展开行,最新在前) ──
router.get('/admin/api/price-manage/sku/:sku/orders', (req, res) => {
  const { sku } = req.params;
  const limit = Number(req.query.limit) || 20;
  res.json(ok(priceDao.skuOrderList(sku, limit)));
});

// ── 批量 SKU 定价信息(订单处理页采购弹窗:利润预估 + 一键调价,2026-09-20)──
// GET /admin/api/price-manage/skus-info?skus=111,222
// 返回 [{ sku, inCache, price, oldPrice, minPrice, storeId, hasProductId, weightG, customPurchasePrice }]
// weightG/customPurchasePrice 取自 product_data_cache SKU 自定义值(getSkuCustoms 同口径)
router.get('/admin/api/price-manage/skus-info', (req, res, next) => {
  try {
    const skus = String(req.query.skus || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    const out = skus.map((sku) => {
      const cache = priceDao.getPriceCacheBySku(sku);
      const customs = priceDao.getSkuCustoms(sku);
      return {
        sku: Number(sku),
        inCache: !!cache,
        price: cache?.price ?? null,
        oldPrice: cache?.old_price ?? null,
        minPrice: cache?.min_price ?? null,
        storeId: cache?.store_id ?? null,
        hasProductId: !!cache?.product_id,
        weightG: customs?.weight_g ?? null,
        customPurchasePrice: customs?.custom_purchase_price ?? null,
      };
    });
    res.json(ok(out));
  } catch (e) {
    next(e);
  }
});

// ── 单品改价 ──
// body: { sku, newPrice, targetRate? }(targetRate 0.4=40% 成本利润率;缺省=手动改价)
// 改价参数(用户确认 2026-09-18):price=新价,old_price=新价×2,min_price=新价,currency_code='CNY'
router.post('/admin/api/price-manage/price-update', async (req, res, next) => {
  try {
    const { sku, newPrice, targetRate, vat } = req.body || {};
    const includeVat = vat === true || vat === '1' || vat === 'true';
    const cache = priceDao.getPriceCacheBySku(sku);
    if (!cache) return res.status(404).json({ ok: false, message: `SKU ${sku} 不在价格缓存中,请先同步价格` });
    if (!cache.product_id) return res.status(400).json({ ok: false, message: '该商品缺少 product_id,无法改价' });

    const price = Number(newPrice);
    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ ok: false, message: 'newPrice 必须为正数' });
    }

    // 服务端二次校验:目标定价场景重算建议价,偏差 >0.05 拒绝(防前端公式漂移)
    let source = 'manual';
    if (targetRate != null && targetRate !== '') {
      const pdc = priceDao.getSkuCustoms(sku);
      const rubCnyRate = getRubCnyRate()?.rate || null;
      const base = {
        purchaseCny: pdc?.custom_purchase_price,
        weightG: pdc?.weight_g,
        targetRate: Number(targetRate),
        // 价格管理默认 OGL(2026-10-27 用户确认:后续订单均为 OGL 配送)
        tplIntegrationType: 'ozon_outsourced',
        includeVat,
      };
      const suggested = suggestPrice({ ...base, rubCnyRate });
      if (suggested == null) {
        return res.status(400).json({ ok: false, message: '目标定价需先维护采购价与重量，或目标率高于可定价上限' });
      }
      // 与前端同口径:建议价向上取整到整数元
      const suggestedCeil = Math.ceil(suggested);
      if (Math.abs(price - suggestedCeil) > 0.05) {
        if (!includeVat) {
          // 硬切换(2026-12-14):旧客户端仍按不含电子服务费的旧公式算建议价。
          // 识别出来给升级提示,避免用户误以为是普通价格漂移。
          const legacySuggested = suggestPrice({ ...base, rubCnyRate: null, includeVat: false });
          const legacyCeil = legacySuggested != null ? Math.ceil(legacySuggested) : null;
          if (legacyCeil != null && Math.abs(price - legacyCeil) <= 0.05 && legacyCeil !== suggestedCeil) {
            logger.warn({ sku, targetRate, legacyCeil, suggestedCeil }, '[price-update] legacy suggestion rejected');
            return res.status(400).json({
              ok: false,
              code: 'CLIENT_OUTDATED',
              message: `客户端版本过旧(未含电子服务费),服务端建议价 ¥${suggestedCeil};请更新安卓 APP 后重试`,
            });
          }
        }
        return res.status(400).json({
          ok: false,
          message: `新价与服务端建议价不一致(建议 ¥${suggestedCeil}${includeVat ? '(含VAT)' : ''}),请刷新后重试`,
        });
      }
      source = 'target';
    }

    // Ozon 限频:每商品每小时 ≤10 次
    const since = new Date(Date.now() - 3600_000).toISOString();
    const recent = priceDao.countPriceChangesSince(sku, since);
    if (recent >= PRICE_UPDATE_HOURLY_LIMIT) {
      return res.status(429).json({ ok: false, code: 'RATE_LIMITED', message: `该商品 1 小时内已改价 ${recent} 次(Ozon 上限 10 次),请稍后再试` });
    }

    const store = resolveStore(cache.store_id);
    if (!store) return res.status(400).json({ ok: false, message: `店铺 ${cache.store_id} 不存在或未配置凭据` });

    const oldPrice = cache.price;
    const oldOldPrice = cache.old_price;
    const payload = {
      productId: cache.product_id,
      price,
      oldPrice: Math.round(price * 2 * 100) / 100,
      minPrice: price,
      currencyCode: cache.currency_code || 'CNY',
    };
    const resp = await productImportPrices(store, payload);
    // HTTP 200 不代表成功:校验 result[].updated(响应可能为 {result:[...]} 或平铺)
    const item = resp?.result?.[0] ?? resp;
    if (item?.updated !== true) {
      const errMsg = item?.errors?.map((e) => `${e.code}:${e.message}`).join('; ') || 'Ozon 未确认 updated=true';
      logger.warn({ sku, productId: cache.product_id, errors: item?.errors }, '[price-update] Ozon 拒绝改价');
      return res.status(502).json({ ok: false, code: 'OZON_REJECTED', message: `Ozon 改价未成功: ${errMsg}` });
    }

    // 落日志(限频依据+审计)
    priceDao.insertPriceChangeLog({
      storeId: cache.store_id,
      sku,
      productId: cache.product_id,
      oldPrice,
      newPrice: price,
      oldOldPrice,
      currencyCode: payload.currencyCode,
      targetRate: targetRate != null && targetRate !== '' ? Number(targetRate) : null,
      source,
    });
    // 乐观更新本地缓存(30s 后回读校准,价格生效是异步的)
    priceDao.upsertPriceCacheRows([{
      sku,
      storeId: cache.store_id,
      productId: cache.product_id,
      offerId: cache.offer_id,
      price,
      oldPrice: payload.oldPrice,
      minPrice: payload.minPrice,
      currencyCode: payload.currencyCode,
      salesPercentFbs: cache.sales_percent_fbs,
      marketMinPriceRub: cache.market_min_price_rub,
      priceIndexColor: cache.price_index_color,
      name: null, // null 保留原值
      image: null,
      rawJson: null,
      syncedAt: new Date().toISOString(),
    }]);
    schedulePriceReread(store, cache.product_id, sku, price);

    logger.info({ sku, productId: cache.product_id, oldPrice, newPrice: price, source }, '[price-update] 改价已提交');
    res.json(ok({ sku, oldPrice, newPrice: price, oldPriceNew: payload.oldPrice, submitted: true, note: '价格生效为异步,30秒后自动回读校准' }));
  } catch (e) {
    next(e);
  }
});

// 延迟回读:30s 后按 product_id 拉 v5 校验价格真正生效,并以 Ozon 值校准缓存
function schedulePriceReread(store, productId, sku, submittedPrice) {
  const timer = setTimeout(async () => {
    try {
      const resp = await productInfoPricesV5(store, { productIds: [productId] });
      const it = resp?.items?.find((x) => x.product_id === productId);
      if (!it) return;
      const actual = it.price?.price;
      const row = priceDao.getPriceCacheBySku(sku);
      if (!row) return;
      priceDao.upsertPriceCacheRows([{
        sku,
        storeId: row.store_id,
        productId: row.product_id,
        offerId: it.offer_id ?? row.offer_id,
        price: actual ?? null,
        oldPrice: it.price?.old_price ?? null,
        minPrice: it.price?.min_price ?? null,
        currencyCode: it.price?.currency_code || row.currency_code,
        salesPercentFbs: it.commissions?.sales_percent_fbs ?? null,
        marketMinPriceRub: it.price_indexes?.ozon_index_data?.min_price ?? null,
        priceIndexColor: it.price_indexes?.color_index ?? null,
        name: null,
        image: null,
        rawJson: JSON.stringify(it),
        syncedAt: new Date().toISOString(),
      }]);
      if (actual != null && Math.abs(actual - submittedPrice) > 0.01) {
        logger.warn({ sku, productId, submittedPrice, actual }, '[price-update] 回读价格与提交值不一致(可能被 Ozon 规则调整或促销改写)');
      } else {
        logger.info({ sku, productId, actual }, '[price-update] 回读校验通过');
      }
    } catch (e) {
      logger.warn({ sku, productId, err: e?.message }, '[price-update] 回读校验失败(忽略,缓存保持提交值)');
    }
  }, PRICE_REREAD_DELAY_MS);
  timer.unref?.();
}

export default router;
